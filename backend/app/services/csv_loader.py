"""Hardened loader for untrusted transaction CSVs (Step 1.2, NFR-02, AC-6).

Order of defences: byte cap before anything is parsed -> strict UTF-8 (BOM tolerated) -> exact
8-column header -> row caps -> vectorised type checks -> formula-injection neutralisation ->
self-loop and duplicate removal with warnings. Every rejection raises CSVValidationError with at
most ``max_error_details`` problems, each carrying its 1-based CSV line number.
"""

from __future__ import annotations

import csv
import io
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO, Final

import numpy as np
import pandas as pd

from app.config import Limits, settings

REQUIRED_COLUMNS: Final[tuple[str, ...]] = (
    "transaction_id",
    "sender_id",
    "receiver_id",
    "amount",
    "timestamp",
    "device_id",
    "ip_hash",
    "channel",
)
ID_COLUMNS: Final[tuple[str, ...]] = ("transaction_id", "sender_id", "receiver_id")
OPTIONAL_STRING_COLUMNS: Final[tuple[str, ...]] = ("device_id", "ip_hash")
STRING_COLUMNS: Final[tuple[str, ...]] = (*ID_COLUMNS, *OPTIONAL_STRING_COLUMNS, "channel")
OUTPUT_COLUMNS: Final[tuple[str, ...]] = (*REQUIRED_COLUMNS[:5], "epoch", *REQUIRED_COLUMNS[5:])
_HEADER_LINE: Final[int] = 1  # data row i (0-based) sits on CSV line i + 2
_MAX_HEADER_CHARS: Final[int] = 1024
_EPOCH_ZERO: Final[pd.Timestamp] = pd.Timestamp(0, tz="UTC")

Source = bytes | bytearray | str | Path | BinaryIO


class CSVValidationError(ValueError):
    """A CSV was rejected. ``status_code`` is 413 for size overflow, otherwise 422."""

    def __init__(
        self,
        code: str,
        message: str,
        details: list[dict[str, object]] | None = None,
        status_code: int = 422,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or []
        self.status_code = status_code


@dataclass(frozen=True, slots=True)
class LoadResult:
    """Validated transactions plus non-fatal warnings (dropped rows, remapped channels)."""

    df: pd.DataFrame
    warnings: list[str] = field(default_factory=list)
    # Structured data-quality counts (frontend redesign): rows_received, rows_kept,
    # self_transfers_dropped, duplicates_dropped, unknown_channel_remapped.
    quality: dict[str, int] = field(default_factory=dict)


def _read_capped(source: Source, max_bytes: int) -> bytes:
    """Read at most ``max_bytes + 1`` bytes so an oversized file is never fully loaded."""
    if isinstance(source, bytes | bytearray):
        data = bytes(source)
    elif isinstance(source, str | Path):
        path = Path(source)
        try:
            size = path.stat().st_size
        except OSError as exc:
            raise CSVValidationError("CSV_NOT_FOUND", f"Cannot read file: {path.name}") from exc
        if size > max_bytes:
            raise _too_large(max_bytes)
        with path.open("rb") as handle:
            data = handle.read(max_bytes + 1)
    else:
        data = source.read(max_bytes + 1)
        if not isinstance(data, bytes | bytearray):
            raise CSVValidationError("CSV_INVALID", "Upload must be opened in binary mode")
        data = bytes(data)
    if len(data) > max_bytes:
        raise _too_large(max_bytes)
    return data


def _too_large(max_bytes: int) -> CSVValidationError:
    return CSVValidationError(
        "CSV_TOO_LARGE",
        f"File exceeds the {max_bytes // (1024 * 1024)} MB limit",
        status_code=413,
    )


def _decode(data: bytes) -> str:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise CSVValidationError(
            "CSV_ENCODING",
            "File is not valid UTF-8",
            [{"byte_offset": exc.start, "problem": "invalid UTF-8 byte sequence"}],
        ) from exc
    if "\x00" in text:
        raise CSVValidationError("CSV_ENCODING", "File contains NUL bytes; is it really a CSV?")
    return text


def _check_header(raw_header: list[str]) -> list[str]:
    header = [h.strip().lower() for h in raw_header]
    details: list[dict[str, object]] = []
    missing = [c for c in REQUIRED_COLUMNS if c not in header]
    extra = [h for h in header if h not in REQUIRED_COLUMNS]
    duplicated = sorted({h for h in header if header.count(h) > 1})
    if missing:
        details.append({"row": _HEADER_LINE, "problem": "missing columns", "columns": missing})
    if extra:
        details.append({"row": _HEADER_LINE, "problem": "unexpected columns", "columns": extra})
    if duplicated:
        details.append({"row": _HEADER_LINE, "problem": "duplicate columns", "columns": duplicated})
    if details:
        raise CSVValidationError(
            "CSV_HEADER",
            f"Header must contain exactly these {len(REQUIRED_COLUMNS)} columns: "
            + ", ".join(REQUIRED_COLUMNS),
            details,
        )
    return header


def _parse(text: str, limits: Limits) -> pd.DataFrame:
    if not text.strip():
        raise CSVValidationError("CSV_EMPTY", "File is empty")
    first_line = text.split("\n", 1)[0]
    if len(first_line) > _MAX_HEADER_CHARS:
        raise CSVValidationError("CSV_HEADER", "First line is too long to be a CSV header")
    try:
        raw_header = next(csv.reader([first_line]), [])
    except csv.Error as exc:
        raise CSVValidationError("CSV_HEADER", "Header line could not be parsed") from exc
    header = _check_header(raw_header)
    try:
        df = pd.read_csv(
            io.StringIO(text),
            dtype=str,
            keep_default_na=False,
            na_filter=False,
            skip_blank_lines=True,
            engine="c",
        )
    except pd.errors.ParserError as exc:
        raise CSVValidationError(
            "CSV_MALFORMED", "Rows have the wrong number of fields", [{"problem": str(exc)[:200]}]
        ) from exc
    df.columns = header
    if len(df) == 0:
        raise CSVValidationError("CSV_EMPTY", "File has a header but no data rows")
    if len(df) > limits.max_rows:
        raise CSVValidationError(
            "CSV_TOO_MANY_ROWS",
            f"File has {len(df):,} rows; the limit is {limits.max_rows:,}",
        )
    if len(df) < limits.min_rows:
        raise CSVValidationError(
            "CSV_TOO_FEW_ROWS",
            f"File has {len(df)} rows; at least {limits.min_rows} are needed for analysis",
        )
    return df


def _neutralise(series: pd.Series, prefixes: str) -> pd.Series:
    """Trim whitespace and strip leading spreadsheet-formula characters (strings only)."""
    stripped = series.str.strip().str.lstrip(prefixes).str.strip()
    return stripped.str.replace(r"[\x00-\x1f\x7f]", "", regex=True)


def _collect(
    problems: list[tuple[int, str, str]], mask: np.ndarray, column: str, message: str
) -> None:
    for idx in np.flatnonzero(mask):
        problems.append((int(idx), column, message))


def load_transactions(source: Source, limits: Limits | None = None) -> LoadResult:
    """Validate and load an untrusted transaction CSV.

    Args:
        source: Raw bytes, a filesystem path, or a binary file-like object.
        limits: Caps to enforce; defaults to ``settings.limits``.

    Returns:
        LoadResult whose ``df`` has columns ``OUTPUT_COLUMNS`` (``amount`` float64 INR,
        ``timestamp`` UTC datetime64, ``epoch`` int64 seconds), sorted by time.

    Raises:
        CSVValidationError: on any size, encoding, header or row problem.
    """
    lim = limits or settings.limits
    text = _decode(_read_capped(source, lim.max_upload_bytes))
    df = _parse(text, lim)

    # pandas pads a short row with empty strings, so a row missing any required field is caught
    # by the per-column checks below; trailing optional fields (device, IP, channel) may be blank.
    problems: list[tuple[int, str, str]] = []

    for col in STRING_COLUMNS:
        df[col] = _neutralise(df[col], lim.formula_prefixes)

    for col in ID_COLUMNS:
        values = df[col]
        _collect(problems, (values == "").to_numpy(), col, "missing value")
        _collect(
            problems,
            (values.str.len() > lim.max_id_length).to_numpy(),
            col,
            f"longer than {lim.max_id_length} characters",
        )
    for col in OPTIONAL_STRING_COLUMNS:
        _collect(
            problems,
            (df[col].str.len() > lim.max_id_length).to_numpy(),
            col,
            f"longer than {lim.max_id_length} characters",
        )

    amount_raw = df["amount"].str.strip().str.replace(",", "", regex=False)
    amount = pd.to_numeric(amount_raw, errors="coerce").astype("float64")
    amount_values = amount.to_numpy()
    not_number = np.isnan(amount_values)
    non_finite = np.isinf(amount_values)
    finite = ~not_number & ~non_finite
    _collect(problems, not_number, "amount", "not a number")
    _collect(problems, non_finite, "amount", "infinite value")
    _collect(problems, finite & (amount_values <= 0), "amount", "must be greater than 0")
    _collect(
        problems,
        finite & (amount_values > lim.max_amount),
        "amount",
        f"exceeds {lim.max_amount:,.0f}",
    )

    timestamps = pd.to_datetime(
        df["timestamp"].str.strip(), utc=True, errors="coerce", format="ISO8601"
    )
    _collect(problems, timestamps.isna().to_numpy(), "timestamp", "not an ISO-8601 timestamp")

    if problems:
        problems.sort()
        details: list[dict[str, object]] = [
            {"row": idx + _HEADER_LINE + 1, "column": col, "problem": msg}
            for idx, col, msg in problems[: lim.max_error_details]
        ]
        n_rows = len({p[0] for p in problems})
        raise CSVValidationError(
            "CSV_INVALID",
            f"{len(problems)} problem(s) in {n_rows} row(s); showing the first {len(details)}",
            details,
        )

    warnings: list[str] = []
    channel = df["channel"].str.upper()
    unknown_channel = ~channel.isin(lim.allowed_channels)
    if unknown_channel.any():
        warnings.append(f"{int(unknown_channel.sum())} row(s) had an unknown channel; set to OTHER")
    channel = channel.where(~unknown_channel, "OTHER")

    out = pd.DataFrame(
        {
            "transaction_id": df["transaction_id"],
            "sender_id": df["sender_id"],
            "receiver_id": df["receiver_id"],
            "amount": amount,
            "timestamp": timestamps,
            "epoch": ((timestamps - _EPOCH_ZERO) // pd.Timedelta(seconds=1)).astype("int64"),
            "device_id": df["device_id"],
            "ip_hash": df["ip_hash"],
            "channel": channel,
        }
    )

    self_loop = (out["sender_id"] == out["receiver_id"]).to_numpy()
    if self_loop.any():
        warnings.append(f"{int(self_loop.sum())} self-loop transaction(s) dropped")
        out = out.loc[~self_loop]
    duplicate = out["transaction_id"].duplicated(keep="first").to_numpy()
    if duplicate.any():
        warnings.append(
            f"{int(duplicate.sum())} duplicate transaction_id row(s) dropped (first kept)"
        )
        out = out.loc[~duplicate]
    quality = {
        "rows_received": len(df),
        "rows_kept": len(out),
        "self_transfers_dropped": int(self_loop.sum()),
        "duplicates_dropped": int(duplicate.sum()),
        "unknown_channel_remapped": int(unknown_channel.sum()),
    }
    if len(out) < lim.min_rows:
        raise CSVValidationError(
            "CSV_TOO_FEW_ROWS",
            f"Only {len(out)} valid rows remain after dropping self-loops and duplicates; "
            f"at least {lim.min_rows} are needed",
        )

    out = out.sort_values("epoch", kind="stable").reset_index(drop=True)
    return LoadResult(df=out[list(OUTPUT_COLUMNS)], warnings=warnings, quality=quality)
