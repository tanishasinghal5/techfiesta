"""The RBI Innovation Hub mule dataset: the one place where amounts and channels can be learned.

kaggle.com/datasets/abhyudayrbih/rbih-nfpc-phase-2, CC BY-NC-SA 4.0, about 400 million
transactions of 160,000 accounts. Its publisher describes it as synthetic, "based on Real-world Mule
patterns". It is 16 GB and not in this repository. ``rbih_training.npz`` holds what XGBoost is
trained on: the 21 signals and the label of each training account, without account ids. It is
derived from that dataset, so the same licence applies to it: credit, non-commercial, share alike.

Download it, install ``requirements-rbih.txt``, then from ``backend/``::

    python -m app.data.rbih --data /path/to/dataset --work /path/to/scratch

This writes the graphs to the scratch folder (used by ``train_gnn`` and ``scripts.benchmark_rbih``)
and ``rbih_training.npz``. Only ``accounts.parquet``, ``train_labels.parquet`` and
``transactions/`` are read.

How accounts are judged:

* A mule is judged on its history up to the day before its flag date, so nothing recorded because of
  the investigation is used. Other accounts get a cut-off drawn from the mules' flag dates.
* Each account keeps the last 30 days before its last transaction, like the bundled datasets.
* Accounts are grouped by the file that holds them, about 370 to a graph. The last file only adds
  transactions for accounts of the other files, so those first move to the account's own file.
* Whole groups go to training (70%), validation (15%) or test (15%).
"""

from __future__ import annotations

import argparse
import pickle
from collections import defaultdict
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Final, TypeVar

import numpy as np
import pandas as pd

from app.services.gnn import GraphInput, graph_input
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import featurise
from app.services.pattern_detector import PatternResults

_T = TypeVar("_T")
# A group's own file, and which of its accounts each file holds.
Home = tuple[str, dict[str, set[str]]]
TRAINING_PATH: Final[Path] = Path(__file__).resolve().parent / "rbih_training.npz"
HISTORY_DAYS: Final[int] = 30
DATA_END: Final[pd.Timestamp] = pd.Timestamp("2025-06-30")
CUTOFF_SEED: Final[int] = 20261227
SPLIT_SEED: Final[int] = 42
BANK_ITSELF: Final[str] = "BANK_INTEREST"
COLUMNS: Final[list[str]] = [
    "transaction_id",
    "account_id",
    "transaction_timestamp",
    "channel",
    "amount",
    "txn_type",
    "counterparty_id",
]
# The bank's channel codes as MuleTrace names them. Everything else, cash included, is OTHER.
CHANNELS: Final[dict[str, str]] = {
    "UPC": "UPI",
    "UPD": "UPI",
    "IPM": "IMPS",
    "NTD": "NEFT",
    "END": "CARD",
    "PCA": "CARD",
}


@dataclass(frozen=True, slots=True)
class Group:
    """One graph of accounts. ``y``: 1 mule, 0 not a mule, -1 no label (never used)."""

    graph: GraphInput
    y: np.ndarray
    features: np.ndarray


def cutoffs(accounts: pd.Series, labels: pd.DataFrame) -> pd.Series:
    """Last moment each account may be judged on."""
    flagged = pd.to_datetime(labels["mule_flag_date"].where(labels["is_mule"] == 1)).dropna()
    rng = np.random.default_rng(CUTOFF_SEED)
    drawn = rng.choice(np.sort(flagged.to_numpy()), len(accounts))
    cut = pd.Series(drawn, index=pd.Index(accounts))
    cut.loc[flagged.index] = flagged.to_numpy()
    return (cut - pd.Timedelta(days=1)).clip(upper=DATA_END)


def last_days(d: pd.DataFrame, days: int) -> pd.DataFrame:
    last = d.groupby("account_id")["ts"].transform("max")
    return d[(last - d["ts"]) <= pd.Timedelta(days=days)]


def trim(path: Path, cut: pd.Series, out: Path) -> tuple[str, list[str]]:
    d = pd.read_parquet(path, columns=COLUMNS)
    d["ts"] = pd.to_datetime(d.pop("transaction_timestamp"), format="ISO8601")
    d = d[(d["amount"] > 0) & (d["counterparty_id"] != BANK_ITSELF)]  # reversals are negative
    d = last_days(d[d["ts"] < d["account_id"].map(cut)], HISTORY_DAYS)
    d.to_parquet(out / path.name, index=False)
    return path.name, sorted(d["account_id"].unique())


def assign_homes(found: Sequence[tuple[str, list[str]]]) -> dict[str, dict[str, set[str]]]:
    """home file -> {file: accounts of that home it holds}. The last file is nobody's home."""
    ordered = sorted(found)
    extra = ordered[-1][0]
    starts = [(accounts[0], name) for name, accounts in ordered[:-1] if accounts]
    first: dict[str, str] = {}
    holds: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for name, accounts in ordered:
        for account in accounts:
            if account not in first:
                # Files are sorted by account: one seen only in the last file joins its neighbours.
                earlier = [n for a, n in starts if a <= account] or [starts[0][1]]
                first[account] = earlier[-1] if name == extra else name
            holds[first[account]][name].add(account)
    return holds


def to_transfers(d: pd.DataFrame) -> pd.DataFrame:
    """The bank's one-sided records as sender -> receiver rows, the shape MuleTrace reads."""
    credit = d["txn_type"].eq("C")
    ts = pd.DatetimeIndex(d["ts"])
    out = pd.DataFrame(
        {
            "transaction_id": d["transaction_id"],
            "sender_id": d["counterparty_id"].where(credit, d["account_id"]),
            "receiver_id": d["account_id"].where(credit, d["counterparty_id"]),
            "amount": d["amount"].astype(float),
            "timestamp": ts.tz_localize("UTC"),
            "device_id": "",
            "ip_hash": "",
            "channel": d["channel"].map(CHANNELS).fillna("OTHER"),
            "epoch": ts.as_unit("s").asi8,
        }
    )
    return out.sort_values("epoch", kind="stable").reset_index(drop=True)


def group_patterns(job: Home, trimmed: Path) -> tuple[PatternResults, set[str]]:
    """The analysed graph of one group, and which of its nodes are the bank's own accounts."""
    _, holds = job
    parts = [pd.read_parquet(trimmed / f) for f in sorted(holds)]
    own = [p[p["account_id"].isin(holds[f])] for f, p in zip(sorted(holds), parts, strict=True)]
    d = last_days(pd.concat(own, ignore_index=True), HISTORY_DAYS)
    return featurise(to_transfers(d)), set(d["account_id"])


def known_labels(accounts: Sequence[str], bank: set[str], labels: pd.Series) -> np.ndarray:
    index = pd.Index(accounts)
    known = labels.reindex(index).where(index.isin(list(bank)))
    return known.fillna(-1).to_numpy(dtype=np.int64)


def build_group(job: Home, trimmed: Path, out: Path, labels: pd.Series) -> Path:
    patterns, bank = group_patterns(job, trimmed)
    graph = graph_input(patterns)
    group = Group(
        graph=graph,
        y=known_labels(graph.accounts, bank, labels),
        features=patterns.artifacts.node_features[list(FEATURE_COLUMNS)].to_numpy(),
    )
    path = out / f"{Path(job[0]).stem}.pkl"
    path.write_bytes(pickle.dumps(group))
    return path


def split(groups: Sequence[_T]) -> tuple[list[_T], list[_T], list[_T]]:
    order = np.random.default_rng(SPLIT_SEED).permutation(len(groups))
    a, b = int(0.70 * len(groups)), int(0.85 * len(groups))
    train, val, test = ([groups[i] for i in part] for part in (order[:a], order[a:b], order[b:]))
    return train, val, test


def stack(groups: Sequence[Group], field: str) -> np.ndarray:
    return np.concatenate([getattr(g, field)[g.y >= 0] for g in groups])


def load_groups(work: Path) -> tuple[list[Group], list[Group], list[Group]]:
    """Training, validation and test groups written by :func:`main`."""
    paths = sorted((work / "groups").glob("*.pkl"))
    if not paths:
        raise SystemExit(f"no graphs under {work / 'groups'}: run python -m app.data.rbih first")
    train, val, test = split(paths)
    return tuple([pickle.loads(p.read_bytes()) for p in part] for part in (train, val, test))  # type: ignore[return-value]  # noqa: S301 - our own files


def load_training(path: Path = TRAINING_PATH) -> tuple[np.ndarray, np.ndarray]:
    """Signals and labels of the training accounts, as shipped."""
    with np.load(path) as data:
        return data["x"], data["y"].astype(np.int64)


def prepare(data: Path, work: Path, jobs: int) -> tuple[list[Home], pd.Series]:
    """Trim every history and work out which accounts form a group."""
    trimmed = work / "trimmed"
    trimmed.mkdir(parents=True, exist_ok=True)
    labels = pd.read_parquet(data / "train_labels.parquet").set_index("account_id")
    accounts = pd.read_parquet(data / "accounts.parquet", columns=["account_id"])
    cut = cutoffs(accounts["account_id"], labels)
    files = sorted(data.glob("transactions/batch-*/part_*.parquet"), key=lambda f: f.name)
    if not files:
        raise SystemExit(f"no transaction files under {data / 'transactions'}")
    with ProcessPoolExecutor(jobs) as pool:
        found = list(pool.map(partial(trim, cut=cut, out=trimmed), files))
    homes = assign_homes(found)
    return [(h, dict(holds)) for h, holds in sorted(homes.items())], labels["is_mule"]


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Prepare the RBI Innovation Hub dataset.")
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True, help="scratch folder, about 1 GB")
    parser.add_argument("--jobs", type=int, default=3)
    args = parser.parse_args(argv)
    homes, labels = prepare(args.data, args.work, args.jobs)
    (args.work / "homes.pkl").write_bytes(pickle.dumps((homes, labels)))
    built = args.work / "groups"
    built.mkdir(exist_ok=True)
    with ProcessPoolExecutor(args.jobs) as pool:
        build = partial(build_group, trimmed=args.work / "trimmed", out=built, labels=labels)
        list(pool.map(build, homes))
    train, _, _ = load_groups(args.work)
    x, y = stack(train, "features").astype(np.float32), stack(train, "y")
    np.savez_compressed(TRAINING_PATH, x=x, y=y.astype(np.int8))
    print(f"{len(homes)} groups; training: {len(y)} accounts, {int(y.sum())} mules")


if __name__ == "__main__":
    # Run as a module, the classes above belong to "__main__" and would be pickled under that name.
    from app.data.rbih import main as run

    run()
