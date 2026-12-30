"""Step 1.2 tests: deterministic generator and hardened CSV loader (FR-01, NFR-02, AC-6, AC-7)."""

from __future__ import annotations

import hashlib
import io
import itertools
import json
import statistics
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from app.config import Limits, settings
from app.data import generator as gen
from app.services.csv_loader import (
    OUTPUT_COLUMNS,
    REQUIRED_COLUMNS,
    CSVValidationError,
    load_transactions,
)

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
PRESET_IDS = (
    "combined_demo",
    "preset_smurfing",
    "preset_layering_cycle",
    "preset_shared_device",
    "preset_hidden_rings",
    "preset_delivery_riders",
)
HEADER = ",".join(REQUIRED_COLUMNS)


def _row(i: int, **overrides: object) -> str:
    values: dict[str, object] = {
        "transaction_id": f"T{i}",
        "sender_id": f"alice{i % 3}@upi",
        "receiver_id": f"bob{i % 4}@upi",
        "amount": 100 + i,
        "timestamp": f"2026-11-01T10:{i % 60:02d}:00Z",
        "device_id": f"D{i % 5}",
        "ip_hash": f"ip{i % 2}",
        "channel": "UPI",
    }
    values.update(overrides)
    return ",".join(str(values[c]) for c in REQUIRED_COLUMNS)


def _csv(rows: list[str], header: str = HEADER) -> bytes:
    return ("\n".join([header, *rows]) + "\n").encode("utf-8")


def _valid(n: int = 12) -> list[str]:
    return [_row(i) for i in range(n)]


def _expect_error(data: bytes, code: str, limits: Limits | None = None) -> CSVValidationError:
    with pytest.raises(CSVValidationError) as info:
        load_transactions(data, limits)
    assert info.value.code == code, info.value.details
    return info.value


# --------------------------------------------------------------------------- generator


def test_ac7_generator_same_seed_gives_identical_bytes() -> None:
    df1, gt1 = gen.generate_dataset(42, 300)
    df2, gt2 = gen.generate_dataset(42, 300)
    h1 = hashlib.sha256(gen.to_csv_bytes(df1)).hexdigest()
    h2 = hashlib.sha256(gen.to_csv_bytes(df2)).hexdigest()
    assert h1 == h2
    assert json.dumps(gt1, sort_keys=True) == json.dumps(gt2, sort_keys=True)
    df3, _ = gen.generate_dataset(43, 300)
    assert hashlib.sha256(gen.to_csv_bytes(df3)).hexdigest() != h1


def test_ac7_committed_presets_match_regeneration(tmp_path: Path) -> None:
    gen.write_presets(tmp_path)
    for name in [*(f"{p}.csv" for p in PRESET_IDS), "ground_truth.json"]:
        assert (tmp_path / name).read_bytes() == (PRESET_DIR / name).read_bytes(), name


def test_fr01_preset_row_counts_and_ground_truth() -> None:
    truth = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
    assert set(truth) == set(PRESET_IDS)
    expected_rings = {
        "combined_demo": {"R-SMURF": 15, "R-LAYER": 9, "R-SYND": 7},
        "preset_smurfing": {"R-SMURF": 15},
        "preset_layering_cycle": {"R-LAYER": 9},
        "preset_shared_device": {"R-SYND": 7},
        "preset_hidden_rings": {"R-SMURF": 15, "R-LAYER": 9, "R-SYND": 7},
        "preset_delivery_riders": {"R-SMURF": 15, "R-LAYER": 9, "R-SYND": 7},
    }
    for preset_id, spec in gen.PRESETS.items():
        params = gen.make_params(spec["params"])
        expected_rows = spec["n_background"] + params.planted_transaction_count
        df = pd.read_csv(PRESET_DIR / f"{preset_id}.csv")
        assert len(df) == expected_rows == truth[preset_id]["transaction_count"]
        assert tuple(df.columns) == REQUIRED_COLUMNS
        rings = {r["ring_id"]: r["account_ids"] for r in truth[preset_id]["rings"]}
        assert {k: len(v) for k, v in rings.items()} == expected_rings[preset_id]
        accounts = truth[preset_id]["accounts"]
        merchants = [a for a, v in accounts.items() if v["pattern_type"] == "LEGITIMATE_MERCHANT"]
        assert len(merchants) == 5
        assert all(accounts[m]["label"] == "LEGITIMATE" for m in merchants)
        for ring_id, members in rings.items():
            assert all(accounts[m]["ring_id"] == ring_id for m in members)
            assert all(accounts[m]["label"] == "ILLICIT" for m in members)
            in_data = set(df["sender_id"]) | set(df["receiver_id"])
            assert set(members) <= in_data
    combined = pd.read_csv(PRESET_DIR / "combined_demo.csv")
    assert len(combined) == 1500 + 5 * 46 + 24 + 9 + 27


def test_fr01_smurfing_ring_shape() -> None:
    df, gt = gen.generate_dataset(
        42, 200, params={"include_layering": False, "include_syndicate": False}
    )
    ring = gt["rings"][0]
    roles = {a: gt["accounts"][a]["role"] for a in ring["account_ids"]}
    (originator,) = [a for a, r in roles.items() if r == "ORIGINATOR"]
    mules = [a for a, r in roles.items() if r == "MULE"]
    cash_outs = [a for a, r in roles.items() if r == "CASH_OUT"]
    assert len(mules) == 12 and len(cash_outs) == 2
    ring_txns = df[df["sender_id"].isin(ring["account_ids"])]
    t = pd.to_datetime(ring_txns["timestamp"])
    assert (t.max() - t.min()) <= pd.Timedelta(minutes=8)
    for mule in mules:
        inbound = df[df["receiver_id"] == mule]
        outbound = df[df["sender_id"] == mule]
        assert len(inbound) == 1 and len(outbound) == 1
        assert inbound.iloc[0]["sender_id"] == originator
        assert outbound.iloc[0]["receiver_id"] in cash_outs
        dwell = pd.Timestamp(outbound.iloc[0]["timestamp"]) - pd.Timestamp(
            inbound.iloc[0]["timestamp"]
        )
        assert pd.Timedelta(0) < dwell < pd.Timedelta(minutes=10)
        ratio = outbound.iloc[0]["amount"] / inbound.iloc[0]["amount"]
        assert 0.96 <= ratio <= 0.995  # 1-3 % fee, pass-through ~0.97 (> 0.85 threshold)


def test_fr01_layering_ring_shape() -> None:
    df, gt = gen.generate_dataset(
        42, 200, params={"include_smurfing": False, "include_syndicate": False}
    )
    ring = gt["rings"][0]
    cycle = ring["cycle_paths"][0]
    chain = ring["chain_path"]
    assert len(cycle) == 4 and len(chain) == 6  # 4-node cycle, 5-hop chain
    hops = [
        *zip(cycle, [*cycle[1:], cycle[0]], strict=True),
        *itertools.pairwise(chain),
    ]
    rows = [df[(df["sender_id"] == s) & (df["receiver_id"] == r)].iloc[0] for s, r in hops]
    times = [pd.Timestamp(r["timestamp"]) for r in rows]
    gaps = [(b - a).total_seconds() / 60 for a, b in itertools.pairwise(times)]
    assert all(5 <= g <= 40 for g in gaps)
    ratios = [b["amount"] / a["amount"] for a, b in itertools.pairwise(rows)]
    assert all(abs(r - 0.98) < 0.001 for r in ratios)


def test_fr01_syndicate_shares_two_devices_and_one_ip() -> None:
    df, gt = gen.generate_dataset(
        42, 200, params={"include_smurfing": False, "include_layering": False}
    )
    ring = gt["rings"][0]
    members = [a for a in ring["account_ids"] if gt["accounts"][a]["role"] == "MULE"]
    assert len(members) == 6
    sent = df[df["sender_id"].isin(members)]
    assert set(sent["device_id"]) == set(ring["shared_devices"])
    assert set(sent["ip_hash"]) == {ring["shared_ip_hash"]}
    # Outside the syndicate a device is never shared by more than 2 accounts.
    others = df[~df["sender_id"].isin(members)]
    assert others.groupby("device_id")["sender_id"].nunique().max() <= 2


def test_fr01_merchants_have_many_payers_and_long_dwell() -> None:
    df, gt = gen.generate_dataset(42, 600)
    merchants = [a for a, v in gt["accounts"].items() if v["pattern_type"] == "LEGITIMATE_MERCHANT"]
    for m in merchants:
        inbound = df[df["receiver_id"] == m]
        outbound = df[df["sender_id"] == m]
        assert inbound["sender_id"].nunique() >= 25
        assert len(outbound) == 6
        first_settlement = pd.Timestamp(outbound["timestamp"].min())
        first_payment = pd.Timestamp(inbound["timestamp"].min())
        assert first_settlement - first_payment > pd.Timedelta(hours=1)


def test_fr01_background_is_plausible_upi_traffic() -> None:
    df, gt = gen.generate_dataset(42, 1000)
    background = df[~df["sender_id"].isin(gt["accounts"]) & ~df["receiver_id"].isin(gt["accounts"])]
    assert background["amount"].between(50, 50_000).all()
    assert (df["sender_id"] != df["receiver_id"]).all()
    assert df["sender_id"].str.fullmatch(r"[a-z0-9.]+@[a-z]+").all()
    span = pd.to_datetime(df["timestamp"]).agg(["min", "max"])
    assert span["max"] - span["min"] <= pd.Timedelta(days=30)
    assert df["transaction_id"].is_unique


def test_generator_scale_to_and_bad_params() -> None:
    df, _ = gen.generate_dataset(settings.seeds.benchmark, 0, scale_to=5000)
    assert len(df) == 5000
    with pytest.raises(ValueError, match="below"):
        gen.generate_dataset(1, 0, scale_to=10)
    with pytest.raises(ValueError, match="unknown"):
        gen.generate_dataset(1, 10, params={"not_a_param": 1})
    with pytest.raises(ValueError):
        gen.generate_dataset(1, 10, params={"smurf_mules": 0})
    with pytest.raises(ValueError):
        gen.generate_dataset(1, -1)


def test_generator_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out = tmp_path / "bench.csv"
    assert gen.main(["--benchmark", "1200", "--out", str(out)]) == 0
    assert len(pd.read_csv(out)) == 1200
    assert gen.main(["--out", str(tmp_path / "presets")]) == 0
    assert (tmp_path / "presets" / "ground_truth.json").exists()
    assert "combined_demo" in capsys.readouterr().out
    with pytest.raises(SystemExit):
        gen.main(["--benchmark", "5", "--out", str(out)])


# --------------------------------------------------------------------------- loader: happy path


@pytest.mark.parametrize("preset_id", PRESET_IDS)
def test_fr01_loader_accepts_all_presets(preset_id: str) -> None:
    result = load_transactions(PRESET_DIR / f"{preset_id}.csv")
    assert result.warnings == []
    assert tuple(result.df.columns) == OUTPUT_COLUMNS
    assert result.df["amount"].dtype == np.float64
    assert result.df["epoch"].dtype == np.int64
    assert result.df["epoch"].is_monotonic_increasing
    assert str(result.df["timestamp"].dt.tz) == "UTC"


def test_loader_accepts_bytes_stream_bom_and_messy_header() -> None:
    header = " Transaction_ID ,SENDER_ID,receiver_id,Amount,timestamp,device_id,ip_hash,channel"
    data = "\ufeff".encode() + _csv(_valid(), header=header)
    result = load_transactions(io.BytesIO(data))
    assert len(result.df) == 12
    first = result.df.iloc[0]
    assert first["epoch"] == int(pd.Timestamp("2026-11-01T10:00:00Z").timestamp())


def test_loader_parses_timezones_naive_as_utc_and_commas_in_amounts() -> None:
    rows = [
        *_valid(10),
        _row(10, timestamp="2026-11-01T15:30:00+05:30", amount='"1,250.50"'),
        _row(11, timestamp="2026-11-01 10:00:00"),
    ]
    df = load_transactions(_csv(rows)).df.set_index("transaction_id")
    assert df.loc["T10", "epoch"] == int(pd.Timestamp("2026-11-01T10:00:00Z").timestamp())
    assert df.loc["T10", "amount"] == 1250.50
    assert df.loc["T11", "epoch"] == int(pd.Timestamp("2026-11-01T10:00:00Z").timestamp())


def test_ac6_formula_injection_neutralised() -> None:
    payload = "=cmd|' /C calc'!A0"
    rows = [
        *_valid(10),
        _row(10, sender_id=payload),
        _row(11, device_id="+SUM(A1:A2)", ip_hash="@evil", channel="-upi"),
        _row(12, receiver_id="\t=HYPERLINK(x)"),
    ]
    df = load_transactions(_csv(rows)).df.set_index("transaction_id")
    assert df.loc["T10", "sender_id"] == "cmd|' /C calc'!A0"
    assert df.loc["T11", "device_id"] == "SUM(A1:A2)"
    assert df.loc["T11", "ip_hash"] == "evil"
    assert df.loc["T11", "channel"] == "UPI"
    assert df.loc["T12", "receiver_id"] == "HYPERLINK(x)"
    for col in ("transaction_id", "sender_id", "receiver_id", "device_id", "ip_hash", "channel"):
        assert not df.reset_index()[col].str.match(r"^[=+\-@\t\r]").any()


def test_ac6_negative_amount_is_not_rescued_by_injection_rule() -> None:
    err = _expect_error(_csv([*_valid(10), _row(10, amount="-500")]), "CSV_INVALID")
    assert err.details == [{"row": 12, "column": "amount", "problem": "must be greater than 0"}]


def test_loader_drops_self_loops_and_duplicates_with_warnings() -> None:
    rows = [*_valid(12), _row(12, sender_id="x@upi", receiver_id="x@upi"), _row(3), _row(4)]
    result = load_transactions(_csv(rows))
    assert len(result.df) == 12
    assert any("1 self-loop" in w for w in result.warnings)
    assert any("2 duplicate transaction_id" in w for w in result.warnings)
    assert result.df["transaction_id"].is_unique


def test_loader_maps_unknown_channel_to_other_and_allows_blank_device() -> None:
    rows = [*_valid(10), _row(10, channel="CRYPTO"), _row(11, channel="", device_id="", ip_hash="")]
    result = load_transactions(_csv(rows))
    df = result.df.set_index("transaction_id")
    assert df.loc["T10", "channel"] == "OTHER"
    assert df.loc["T11", "channel"] == "OTHER"
    assert df.loc["T11", "device_id"] == ""
    assert any("unknown channel" in w for w in result.warnings)


def test_loader_strips_control_characters() -> None:
    rows = [*_valid(10), _row(10, sender_id="ali\x07ce@upi")]
    df = load_transactions(_csv(rows)).df.set_index("transaction_id")
    assert df.loc["T10", "sender_id"] == "alice@upi"


# --------------------------------------------------------------------------- loader: rejections


def test_ac6_rejects_empty_file() -> None:
    _expect_error(b"", "CSV_EMPTY")
    _expect_error(b"  \n\n", "CSV_EMPTY")


def test_ac6_rejects_header_only() -> None:
    _expect_error((HEADER + "\n").encode(), "CSV_EMPTY")


def test_ac6_rejects_missing_column() -> None:
    header = HEADER.replace(",channel", "")
    rows = [r.rsplit(",", 1)[0] for r in _valid()]
    err = _expect_error(_csv(rows, header=header), "CSV_HEADER")
    assert err.details[0]["columns"] == ["channel"]


def test_ac6_rejects_extra_and_duplicate_columns() -> None:
    err = _expect_error(_csv([r + ",x" for r in _valid()], header=HEADER + ",note"), "CSV_HEADER")
    assert err.details[0]["columns"] == ["note"]
    err = _expect_error(_csv(_valid(), header=HEADER.replace("channel", "amount")), "CSV_HEADER")
    problems = {d["problem"] for d in err.details}
    assert {"missing columns", "duplicate columns"} <= problems


def test_ac6_rejects_invalid_utf8_and_nul() -> None:
    data = _csv(_valid()).replace(b"alice0", b"al\xffice0", 1)
    err = _expect_error(data, "CSV_ENCODING")
    assert err.details[0]["problem"] == "invalid UTF-8 byte sequence"
    _expect_error(_csv(_valid()).replace(b"bob1", b"bo\x00b1"), "CSV_ENCODING")


@pytest.mark.parametrize(
    ("amount", "problem"),
    [
        ("0", "must be greater than 0"),
        ("-5", "must be greater than 0"),
        ("NaN", "not a number"),
        ("abc", "not a number"),
        ("", "not a number"),
        ("inf", "infinite value"),
        ("-inf", "infinite value"),
        ("20000000000", "exceeds 10,000,000,000"),
    ],
)
def test_ac6_rejects_bad_amounts(amount: str, problem: str) -> None:
    err = _expect_error(_csv([*_valid(10), _row(10, amount=amount)]), "CSV_INVALID")
    assert err.details == [{"row": 12, "column": "amount", "problem": problem}]


@pytest.mark.parametrize("ts", ["yesterday", "2026-13-45T00:00:00Z", "", "1700000000"])
def test_ac6_rejects_bad_timestamp(ts: str) -> None:
    err = _expect_error(_csv([*_valid(10), _row(10, timestamp=ts)]), "CSV_INVALID")
    assert err.details == [
        {"row": 12, "column": "timestamp", "problem": "not an ISO-8601 timestamp"}
    ]


def test_ac6_rejects_missing_and_overlong_ids() -> None:
    long_id = "x" * 65
    rows = [
        *_valid(10),
        _row(10, sender_id=""),
        _row(11, receiver_id=long_id),
        _row(12, device_id=long_id),
    ]
    err = _expect_error(_csv(rows), "CSV_INVALID")
    assert [(d["row"], d["column"]) for d in err.details] == [
        (12, "sender_id"),
        (13, "receiver_id"),
        (14, "device_id"),
    ]
    assert len(_row(0, sender_id="y" * 64)) > 0
    load_transactions(_csv([*_valid(10), _row(10, sender_id="y" * 64)]))


def test_ac6_error_details_capped_at_20_and_sorted_by_row() -> None:
    rows = [_row(i, amount="bad", timestamp="bad") for i in range(30)]
    err = _expect_error(_csv(rows), "CSV_INVALID")
    assert len(err.details) == 20
    assert [d["row"] for d in err.details] == sorted(d["row"] for d in err.details)
    assert err.details[0]["row"] == 2
    assert "60 problem(s) in 30 row(s)" in err.message


def test_ac6_rejects_short_and_long_rows() -> None:
    err = _expect_error(_csv([*_valid(10), "T99,a@upi,b@upi,10"]), "CSV_INVALID")
    assert err.details == [
        {"row": 12, "column": "timestamp", "problem": "not an ISO-8601 timestamp"}
    ]
    # A row without its trailing optional fields is accepted as blank device/IP/channel.
    rows = [*_valid(10), "T98,a@upi,b@upi,10,2026-11-01T00:00:00Z"]
    assert (
        load_transactions(_csv(rows)).df.set_index("transaction_id").loc["T98", "channel"]
        == "OTHER"
    )
    _expect_error(_csv([*_valid(10), _row(10) + ",extra"]), "CSV_MALFORMED")


def test_ac6_rejects_over_10mb_before_parsing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def _no_parse(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("pandas must not parse an oversized file")

    monkeypatch.setattr(pd, "read_csv", _no_parse)
    big = b"x" * (settings.limits.max_upload_bytes + 1)
    err = _expect_error(big, "CSV_TOO_LARGE")
    assert err.status_code == 413
    _expect_error(io.BytesIO(big), "CSV_TOO_LARGE")
    path = tmp_path / "big.csv"
    path.write_bytes(big)
    _expect_error(path, "CSV_TOO_LARGE")
    # Exactly at the cap is not "too large" (it fails later for other reasons).
    with pytest.raises(CSVValidationError) as info:
        load_transactions(b"x" * settings.limits.max_upload_bytes)
    assert info.value.code != "CSV_TOO_LARGE"


def test_ac6_rejects_over_50000_rows() -> None:
    rows = [
        f"T{i},a{i % 7}@upi,b{i % 11}@upi,10,2026-11-01T00:00:00Z,d,i,UPI" for i in range(50_001)
    ]
    err = _expect_error(_csv(rows), "CSV_TOO_MANY_ROWS")
    assert "50,001" in err.message


def test_ac6_rejects_fewer_than_10_rows() -> None:
    _expect_error(_csv(_valid(9)), "CSV_TOO_FEW_ROWS")
    # 10 rows that shrink below 10 after self-loop removal are rejected too.
    rows = [*_valid(9), _row(9, sender_id="s@upi", receiver_id="s@upi")]
    _expect_error(_csv(rows), "CSV_TOO_FEW_ROWS")


def test_loader_custom_limits_and_missing_path(tmp_path: Path) -> None:
    tight = Limits(max_rows=11)
    _expect_error(_csv(_valid(12)), "CSV_TOO_MANY_ROWS", tight)
    _expect_error(tmp_path / "missing.csv", "CSV_NOT_FOUND")


def test_loader_rejects_text_mode_stream() -> None:
    _expect_error(io.StringIO(HEADER), "CSV_INVALID")  # type: ignore[arg-type]


def test_nfr01_loads_50000_rows_under_1s_warm() -> None:
    df, _ = gen.generate_dataset(settings.seeds.benchmark, 0, scale_to=50_000)
    data = gen.to_csv_bytes(df)
    assert len(data) <= settings.limits.max_upload_bytes
    load_transactions(data)  # warm-up
    timings = []
    for _ in range(3):
        start = time.perf_counter()
        result = load_transactions(data)
        timings.append(time.perf_counter() - start)
    assert len(result.df) == 50_000
    assert statistics.median(timings) < 1.0, timings


def test_loader_accepts_crlf_and_rejects_garbled_header() -> None:
    crlf = _csv(_valid()).replace(b"\n", b"\r\n")
    assert len(load_transactions(crlf).df) == 12
    _expect_error(_csv(_valid(), header="transaction_id,sender\rid,x"), "CSV_HEADER")
    _expect_error(_csv(_valid(), header="a" * 2000), "CSV_HEADER")
