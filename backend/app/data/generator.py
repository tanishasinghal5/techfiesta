"""Deterministic synthetic AML transaction generator (Step 1.2, spec Sections 2.9 and 3).

Every function takes an explicit seed; the same seed and parameters always give a byte-identical
CSV. The generated log mixes ordinary person-to-person UPI traffic with planted, ground-truthed
entities:

* 5 legitimate merchants: many distinct payers, settle out every few days (long dwell).
* Smurfing ring: 1 originator -> N mules -> 2 cash-outs inside a few minutes, 1-3 % mule fee.
* Layering ring: originator -> 4-node cycle back to the originator, then a 5-hop chain with
  ~2 % fee decay per hop and 5-40 minute gaps.
* Shared-device syndicate: 3 mule pairs sharing 2 devices and 1 IP, fed by victim payments and
  draining into one collector.

``STEALTH_LEVELS`` makes the same rings harder to find: members also make ordinary payments
(camouflage), hold money for hours instead of minutes, and split what they send on. The harder
levels also add legitimate rent collectors, who gather money from flatmates and pass it on. With
the default parameters none of this draws from the random generator, so existing seeds still give
byte-identical files.

Run ``python -m app.data.generator --out app/data/presets`` to write the demo presets and
``ground_truth.json``; ``--benchmark N --out FILE`` writes an N-transaction file.
"""

from __future__ import annotations

import argparse
import itertools
import json
import re
import sys
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, fields, replace
from pathlib import Path
from typing import Any, Final

import numpy as np
import pandas as pd
from faker import Faker

from app.config import settings

CSV_COLUMNS: Final[tuple[str, ...]] = (
    "transaction_id",
    "sender_id",
    "receiver_id",
    "amount",
    "timestamp",
    "device_id",
    "ip_hash",
    "channel",
)

LABEL_ILLICIT: Final[str] = "ILLICIT"
LABEL_LEGITIMATE: Final[str] = "LEGITIMATE"

PATTERN_SMURFING: Final[str] = "SMURFING"
PATTERN_LAYERING: Final[str] = "CIRCULAR_LAYERING"
PATTERN_SYNDICATE: Final[str] = "SHARED_DEVICE_SYNDICATE"
PATTERN_MERCHANT: Final[str] = "LEGITIMATE_MERCHANT"
PATTERN_PAYER: Final[str] = "LEGITIMATE_PAYER"
PATTERN_COLLECTOR: Final[str] = "LEGITIMATE_COLLECTOR"
PATTERN_RIDER: Final[str] = "LEGITIMATE_DELIVERY_RIDER"

ROLE_ORIGINATOR: Final[str] = "ORIGINATOR"
ROLE_MULE: Final[str] = "MULE"
ROLE_CASH_OUT: Final[str] = "CASH_OUT"
ROLE_BRIDGE: Final[str] = "BRIDGE"
ROLE_NORMAL: Final[str] = "NORMAL"

SECONDS_PER_DAY: Final[int] = 86_400
UPI_HANDLES: Final[tuple[str, ...]] = ("okaxis", "oksbi", "okhdfcbank", "okicici", "ybl", "paytm")
MERCHANT_HANDLES: Final[tuple[str, ...]] = ("ybl", "paytm", "okaxis")
# Hour-of-day weights for background traffic: quiet nights, late-morning and evening peaks.
_HOUR_WEIGHTS: Final[tuple[float, ...]] = (
    0.3, 0.2, 0.1, 0.1, 0.1, 0.2, 0.5, 1.0, 1.6, 2.0, 2.4, 2.6,
    2.5, 2.2, 2.0, 1.9, 2.0, 2.3, 2.7, 3.0, 2.9, 2.4, 1.5, 0.8,
)  # fmt: skip


@dataclass(frozen=True, slots=True)
class GeneratorParams:
    """Shape of a generated dataset. Training (Step 2.3) randomises these per seed."""

    start: str = "2026-11-01T00:00:00Z"
    days: int = 30
    accounts_per_background_txn: float = 0.25
    min_background_accounts: int = 30
    contacts_per_account: tuple[int, int] = (3, 8)
    contact_probability: float = 0.85
    background_amount_median: float = 1_200.0
    background_amount_sigma: float = 1.1
    background_amount_range: tuple[float, float] = (50.0, 50_000.0)
    family_device_share_fraction: float = 0.03
    bill_split_pairs_per_100_txns: float = 1.0
    channel_weights: Mapping[str, float] = field(
        default_factory=lambda: {"UPI": 0.80, "IMPS": 0.10, "NEFT": 0.05, "CARD": 0.05}
    )
    # Merchants
    n_merchants: int = 5
    merchant_payments: int = 40
    merchant_settlements: int = 6
    merchant_settlement_share: float = 0.70
    merchant_amount_median: float = 800.0
    # Legitimate pay-out-only accounts (payroll / rent / refunds): no inflow, a burst of transfers
    # to many people. Hard negatives that look like a smurfing originator from the sender's side.
    # Their transactions come out of the n_background budget (at most a quarter of it).
    n_payers: int = 3
    payer_recipients: tuple[int, int] = (6, 15)
    payer_amount_range: tuple[float, float] = (15_000.0, 60_000.0)
    payer_window_mins: int = 120
    # Smurfing ring
    include_smurfing: bool = True
    smurf_mules: int = 12
    smurf_cash_outs: int = 2
    smurf_total_range: tuple[float, float] = (500_000.0, 1_000_000.0)
    smurf_fee_range: tuple[float, float] = (0.01, 0.03)
    smurf_fanout_spacing_s: tuple[int, int] = (5, 12)
    smurf_dwell_s: tuple[int, int] = (60, 330)
    # Layering ring
    include_layering: bool = True
    layering_cycle_size: int = 4
    layering_chain_hops: int = 5
    layering_amount_range: tuple[float, float] = (300_000.0, 600_000.0)
    layering_fee: float = 0.02
    layering_gap_mins: tuple[int, int] = (5, 40)
    # Shared-device syndicate
    include_syndicate: bool = True
    syndicate_pairs: int = 3
    syndicate_victims_per_pair: int = 3
    syndicate_amount_range: tuple[float, float] = (5_000.0, 25_000.0)
    syndicate_fee_range: tuple[float, float] = (0.01, 0.03)
    syndicate_hop_s: tuple[int, int] = (120, 480)
    # Days kept free at the end of the window so a ring started late still finishes inside it.
    ring_span_days: int = 4
    # Stealth (all inert by default, see STEALTH_LEVELS). Camouflage, extra split parts and
    # collector rows come out of the n_background budget, so row counts stay exact.
    camouflage_txns: tuple[int, int] = (0, 0)
    camouflage_contacts: tuple[int, int] = (2, 5)
    split_parts: tuple[int, int] = (1, 1)
    split_spacing_mins: tuple[int, int] = (10, 90)
    # Legitimate rent collectors: flatmates pay one person, who pays the landlord soon after.
    n_collectors: int = 0
    # Legitimate delivery riders: customers pay the rider, who soon pays it all to the courier.
    # No training dataset has them, so they stand for a kind of business the model never saw.
    n_riders: int = 0
    rider_shifts: tuple[int, int] = (2, 3)
    rider_customers: tuple[int, int] = (4, 8)
    rider_order_range: tuple[float, float] = (300.0, 4_000.0)
    rider_remit_mins: tuple[int, int] = (5, 25)
    collector_flatmates: tuple[int, int] = (2, 4)
    collector_share_range: tuple[float, float] = (5_000.0, 18_000.0)
    collector_delay_mins: tuple[int, int] = (5, 600)

    @property
    def planted_transaction_count(self) -> int:
        """Number of non-background rows these parameters produce."""
        count = self.n_merchants * (self.merchant_payments + self.merchant_settlements)
        if self.include_smurfing:
            count += 2 * self.smurf_mules
        if self.include_layering:
            count += self.layering_cycle_size + self.layering_chain_hops
        if self.include_syndicate:
            count += 3 * self.syndicate_pairs * self.syndicate_victims_per_pair
        return count

    def validate(self) -> None:
        """Raise ValueError on parameters that cannot produce a well-formed dataset."""
        if self.days < 1:
            raise ValueError("days must be >= 1")
        if self.n_payers < 0 or self.payer_recipients[0] < 1:
            raise ValueError("n_payers must be >= 0 and payer_recipients >= 1")
        if self.n_merchants < 0 or self.merchant_payments < 0 or self.merchant_settlements < 0:
            raise ValueError("merchant counts must be >= 0")
        if self.include_smurfing and (self.smurf_mules < 1 or self.smurf_cash_outs < 1):
            raise ValueError("smurfing ring needs >= 1 mule and >= 1 cash-out")
        if self.include_layering and (self.layering_cycle_size < 2 or self.layering_chain_hops < 1):
            raise ValueError("layering ring needs a cycle of >= 2 nodes and >= 1 chain hop")
        if self.include_syndicate and (
            self.syndicate_pairs < 1 or self.syndicate_victims_per_pair < 1
        ):
            raise ValueError("syndicate needs >= 1 pair and >= 1 victim per pair")
        if self.n_riders < 0:
            raise ValueError("n_riders must be >= 0")
        if min(self.camouflage_txns) < 0 or min(self.split_parts) < 1 or self.n_collectors < 0:
            raise ValueError("camouflage_txns and n_collectors must be >= 0, split_parts >= 1")
        lo, hi = self.background_amount_range
        if not 0 < lo < hi:
            raise ValueError("background_amount_range must satisfy 0 < low < high")
        if not self.channel_weights or any(w < 0 for w in self.channel_weights.values()):
            raise ValueError("channel_weights must be non-empty and non-negative")


# How well the planted rings hide. "easy" is the original generator; every parameter not listed
# keeps its default. Difficulty is a property of the data only: scoring never sees the level.
STEALTH_LEVELS: Final[dict[str, dict[str, Any]]] = {
    "easy": {},
    "medium": {
        "camouflage_txns": (2, 6),
        "split_parts": (1, 2),
        "smurf_dwell_s": (10 * 60, 90 * 60),
        "layering_gap_mins": (30, 240),
        "syndicate_hop_s": (20 * 60, 120 * 60),
        "ring_span_days": 6,
        "n_collectors": 4,
    },
    "hard": {
        "camouflage_txns": (6, 14),
        "split_parts": (1, 3),
        "smurf_dwell_s": (2 * 3600, 24 * 3600),
        "layering_gap_mins": (3 * 60, 18 * 60),
        "syndicate_hop_s": (1 * 3600, 10 * 3600),
        "ring_span_days": 9,
        "n_collectors": 8,
    },
}


def make_params(params: GeneratorParams | Mapping[str, Any] | None) -> GeneratorParams:
    """Accept a GeneratorParams, a partial mapping of overrides, or None (defaults)."""
    if params is None:
        result = GeneratorParams()
    elif isinstance(params, GeneratorParams):
        result = params
    else:
        known = {f.name for f in fields(GeneratorParams)}
        unknown = sorted(set(params) - known)
        if unknown:
            raise ValueError(f"unknown generator parameters: {unknown}")
        result = replace(GeneratorParams(), **dict(params))
    result.validate()
    return result


@dataclass(slots=True)
class _Account:
    account_id: str
    device_id: str
    ip_hash: str


@dataclass(slots=True)
class _Builder:
    """Accumulates rows and ground truth while a dataset is generated."""

    rng: np.random.Generator
    base_epoch: int
    senders: list[str] = field(default_factory=list)
    receivers: list[str] = field(default_factory=list)
    amounts: list[float] = field(default_factory=list)
    epochs: list[int] = field(default_factory=list)
    devices: list[str] = field(default_factory=list)
    ips: list[str] = field(default_factory=list)
    channels: list[str] = field(default_factory=list)
    accounts: dict[str, dict[str, Any]] = field(default_factory=dict)
    rings: list[dict[str, Any]] = field(default_factory=list)

    def add(self, sender: _Account, receiver: _Account, amount: float, epoch: int, ch: str) -> None:
        self.senders.append(sender.account_id)
        self.receivers.append(receiver.account_id)
        self.amounts.append(round(float(amount), 2))
        self.epochs.append(int(epoch))
        self.devices.append(sender.device_id)
        self.ips.append(sender.ip_hash)
        self.channels.append(ch)

    def label(
        self, account: _Account, label: str, ring_id: str | None, role: str, pattern: str
    ) -> None:
        self.accounts[account.account_id] = {
            "label": label,
            "ring_id": ring_id,
            "role": role,
            "pattern_type": pattern,
        }


def _ascii_slug(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "", folded.lower())


def _hex(rng: np.random.Generator, n_bytes: int) -> str:
    return rng.bytes(n_bytes).hex()


def _make_accounts(
    rng: np.random.Generator, faker: Faker, n: int, seen: set[str], merchant: bool = False
) -> list[_Account]:
    """Create ``n`` accounts with VPAs not already in ``seen`` and their own device and IP."""
    accounts: list[_Account] = []
    handles = MERCHANT_HANDLES if merchant else UPI_HANDLES
    while len(accounts) < n:
        if merchant:
            stem = _ascii_slug(faker.company())[:20] or "store"
        else:
            stem = f"{_ascii_slug(faker.first_name())}.{_ascii_slug(faker.last_name())}"
        stem = stem.strip(".") or "user"
        suffix = int(rng.integers(1, 1000))
        vpa = f"{stem}{suffix}@{handles[int(rng.integers(len(handles)))]}"
        if vpa in seen:
            continue
        seen.add(vpa)
        accounts.append(_Account(vpa, f"DEV-{_hex(rng, 5)}", _hex(rng, 8)))
    return accounts


def _uniform(rng: np.random.Generator, bounds: tuple[float, float]) -> float:
    return float(rng.uniform(bounds[0], bounds[1]))


def _randint(rng: np.random.Generator, bounds: tuple[int, int]) -> int:
    return int(rng.integers(bounds[0], bounds[1] + 1))


def _ring_start(b: _Builder, p: GeneratorParams) -> int:
    """A start time well inside the window so the whole pattern fits."""
    first_day = min(3, max(p.days - 1, 0))
    last_day = max(first_day, p.days - p.ring_span_days)
    day = int(b.rng.integers(first_day, last_day + 1))
    return b.base_epoch + day * SECONDS_PER_DAY + int(b.rng.integers(0, SECONDS_PER_DAY))


def _send_on(
    b: _Builder,
    p: GeneratorParams,
    sender: _Account,
    receiver: _Account,
    amount: float,
    epoch: int,
    channel: str,
) -> int:
    """Send ``amount`` in ``split_parts`` transfers starting at ``epoch``; return the last epoch."""
    if p.split_parts == (1, 1):
        b.add(sender, receiver, amount, epoch, channel)
        return epoch
    parts = _randint(b.rng, p.split_parts)
    for share in b.rng.dirichlet(np.full(parts, 6.0)):
        b.add(sender, receiver, amount * float(share), epoch, channel)
        last = epoch
        epoch += 60 * _randint(b.rng, p.split_spacing_mins)
    return last


def _plant_smurfing(b: _Builder, p: GeneratorParams, pool: list[_Account], ring_id: str) -> None:
    originator, *rest = pool
    mules = rest[: p.smurf_mules]
    cash_outs = rest[p.smurf_mules : p.smurf_mules + p.smurf_cash_outs]
    b.label(originator, LABEL_ILLICIT, ring_id, ROLE_ORIGINATOR, PATTERN_SMURFING)
    for m in mules:
        b.label(m, LABEL_ILLICIT, ring_id, ROLE_MULE, PATTERN_SMURFING)
    for c in cash_outs:
        b.label(c, LABEL_ILLICIT, ring_id, ROLE_CASH_OUT, PATTERN_SMURFING)

    total = _uniform(b.rng, p.smurf_total_range)
    shares = b.rng.dirichlet(np.full(len(mules), 8.0)) * total
    t = _ring_start(b, p)
    for i, (mule, share) in enumerate(zip(mules, shares, strict=True)):
        t += 0 if i == 0 else _randint(b.rng, p.smurf_fanout_spacing_s)
        b.add(originator, mule, share, t, "IMPS")
        fee = _uniform(b.rng, p.smurf_fee_range)
        dwell = _randint(b.rng, p.smurf_dwell_s)
        cash_out = cash_outs[i % len(cash_outs)]
        _send_on(b, p, mule, cash_out, share * (1.0 - fee), t + dwell, "UPI")
    b.rings.append(
        {
            "ring_id": ring_id,
            "pattern_type": PATTERN_SMURFING,
            "account_ids": [a.account_id for a in [originator, *mules, *cash_outs]],
        }
    )


def _plant_layering(b: _Builder, p: GeneratorParams, pool: list[_Account], ring_id: str) -> None:
    n_cycle_others = p.layering_cycle_size - 1
    originator = pool[0]
    cycle_members = pool[1 : 1 + n_cycle_others]
    chain = pool[1 + n_cycle_others : 1 + n_cycle_others + p.layering_chain_hops]
    b.label(originator, LABEL_ILLICIT, ring_id, ROLE_ORIGINATOR, PATTERN_LAYERING)
    for a in cycle_members:
        b.label(a, LABEL_ILLICIT, ring_id, ROLE_BRIDGE, PATTERN_LAYERING)
    for a in chain[:-1]:
        b.label(a, LABEL_ILLICIT, ring_id, ROLE_MULE, PATTERN_LAYERING)
    b.label(chain[-1], LABEL_ILLICIT, ring_id, ROLE_CASH_OUT, PATTERN_LAYERING)

    amount = _uniform(b.rng, p.layering_amount_range)
    t = _ring_start(b, p)
    loop = [originator, *cycle_members, originator]
    cycle_path: list[str] = [a.account_id for a in loop[:-1]]
    for src, dst in itertools.pairwise(loop):
        t = _send_on(b, p, src, dst, amount, t, "IMPS")
        amount *= 1.0 - p.layering_fee
        t += 60 * _randint(b.rng, p.layering_gap_mins)
    path = [originator, *chain]
    for src, dst in itertools.pairwise(path):
        t = _send_on(b, p, src, dst, amount, t, "IMPS")
        amount *= 1.0 - p.layering_fee
        t += 60 * _randint(b.rng, p.layering_gap_mins)
    b.rings.append(
        {
            "ring_id": ring_id,
            "pattern_type": PATTERN_LAYERING,
            "account_ids": [a.account_id for a in [originator, *cycle_members, *chain]],
            "cycle_paths": [cycle_path],
            "chain_path": [a.account_id for a in path],
        }
    )


def _plant_syndicate(
    b: _Builder,
    p: GeneratorParams,
    pool: list[_Account],
    victims: Sequence[_Account],
    ring_id: str,
) -> None:
    pairs = [(pool[2 * i], pool[2 * i + 1]) for i in range(p.syndicate_pairs)]
    collector = pool[2 * p.syndicate_pairs]
    shared_devices = [f"DEV-{_hex(b.rng, 5)}", f"DEV-{_hex(b.rng, 5)}"]
    shared_ip = _hex(b.rng, 8)
    # Pair i uses device i % 2 for both members; with >= 3 pairs the devices are shared across
    # pairs too, and every member uses the same IP.
    for i, (a, c) in enumerate(pairs):
        a.device_id = c.device_id = shared_devices[i % 2]
        a.ip_hash = c.ip_hash = shared_ip
        if i == 2:
            c.device_id = shared_devices[1]
        b.label(a, LABEL_ILLICIT, ring_id, ROLE_MULE, PATTERN_SYNDICATE)
        b.label(c, LABEL_ILLICIT, ring_id, ROLE_MULE, PATTERN_SYNDICATE)
    b.label(collector, LABEL_ILLICIT, ring_id, ROLE_CASH_OUT, PATTERN_SYNDICATE)

    t0 = _ring_start(b, p)
    victim_iter = iter(victims)
    for a, c in pairs:
        for _ in range(p.syndicate_victims_per_pair):
            victim = next(victim_iter)
            t = t0 + int(b.rng.integers(0, 6 * 3600))
            amount = _uniform(b.rng, p.syndicate_amount_range)
            b.add(victim, a, amount, t, "UPI")
            t += _randint(b.rng, p.syndicate_hop_s)
            amount *= 1.0 - _uniform(b.rng, p.syndicate_fee_range)
            t = _send_on(b, p, a, c, amount, t, "UPI")
            t += _randint(b.rng, p.syndicate_hop_s)
            amount *= 1.0 - _uniform(b.rng, p.syndicate_fee_range)
            _send_on(b, p, c, collector, amount, t, "IMPS")
    members = [acc for pair in pairs for acc in pair]
    b.rings.append(
        {
            "ring_id": ring_id,
            "pattern_type": PATTERN_SYNDICATE,
            "account_ids": [a.account_id for a in [*members, collector]],
            "shared_devices": shared_devices,
            "shared_ip_hash": shared_ip,
        }
    )


def _plant_merchants(
    b: _Builder, p: GeneratorParams, merchants: list[_Account], background: list[_Account]
) -> None:
    n_payers = min(p.merchant_payments, len(background))
    for merchant in merchants:
        b.label(merchant, LABEL_LEGITIMATE, None, ROLE_NORMAL, PATTERN_MERCHANT)
        payer_idx = b.rng.choice(
            len(background), size=p.merchant_payments, replace=n_payers < p.merchant_payments
        )
        pay_epochs = np.sort(
            b.base_epoch + b.rng.integers(0, p.days * SECONDS_PER_DAY, size=p.merchant_payments)
        )
        pay_amounts = np.clip(
            b.rng.lognormal(np.log(p.merchant_amount_median), 0.9, size=p.merchant_payments),
            *p.background_amount_range,
        )
        for idx, epoch, amount in zip(payer_idx, pay_epochs, pay_amounts, strict=True):
            b.add(background[int(idx)], merchant, float(amount), int(epoch), "UPI")
        supplier = background[int(b.rng.integers(len(background)))]
        if p.merchant_settlements == 0:
            continue
        span = p.days * SECONDS_PER_DAY
        settle_epochs = [
            b.base_epoch + int(span * (k + 1) / p.merchant_settlements) - 1800
            for k in range(p.merchant_settlements)
        ]
        previous = b.base_epoch - 1
        for epoch in settle_epochs:
            mask = (pay_epochs > previous) & (pay_epochs <= epoch)
            accumulated = float(pay_amounts[mask].sum())
            amount = accumulated * p.merchant_settlement_share if accumulated > 0 else 500.0
            b.add(merchant, supplier, amount, epoch, "NEFT")
            previous = epoch


def _plant_payers(
    b: _Builder, p: GeneratorParams, payers: list[_Account], background: list[_Account], budget: int
) -> int:
    """Each payer pays distinct people within a short payroll window. Returns rows used."""
    used = 0
    for payer in payers:
        b.label(payer, LABEL_LEGITIMATE, None, ROLE_NORMAL, PATTERN_PAYER)
        wanted = min(_randint(b.rng, p.payer_recipients), len(background), budget - used)
        if wanted <= 0:
            continue
        recipients = b.rng.choice(len(background), size=wanted, replace=False)
        start = b.base_epoch + int(b.rng.integers(0, p.days)) * SECONDS_PER_DAY + 9 * 3600
        offsets = np.sort(b.rng.integers(0, p.payer_window_mins * 60, size=wanted))
        for idx, offset in zip(recipients, offsets, strict=True):
            amount = _uniform(b.rng, p.payer_amount_range)
            b.add(payer, background[int(idx)], amount, start + int(offset), "NEFT")
        used += wanted
    return used


def _plant_camouflage(
    b: _Builder, p: GeneratorParams, members: list[_Account], background: list[_Account]
) -> None:
    """Give ring members an ordinary payment life: small transfers to and from a few contacts."""
    if p.camouflage_txns == (0, 0) or not background:
        return
    hour_p = np.asarray(_HOUR_WEIGHTS) / sum(_HOUR_WEIGHTS)
    for member in members:
        n_contacts = min(_randint(b.rng, p.camouflage_contacts), len(background))
        contacts = b.rng.choice(len(background), size=n_contacts, replace=False)
        for _ in range(_randint(b.rng, p.camouflage_txns)):
            other = background[int(contacts[int(b.rng.integers(n_contacts))])]
            amount = np.clip(
                b.rng.lognormal(np.log(p.background_amount_median), p.background_amount_sigma),
                *p.background_amount_range,
            )
            epoch = (
                b.base_epoch
                + int(b.rng.integers(0, p.days)) * SECONDS_PER_DAY
                + int(b.rng.choice(24, p=hour_p)) * 3600
                + int(b.rng.integers(0, 3600))
            )
            if b.rng.random() < 0.5:
                b.add(member, other, float(amount), epoch, "UPI")
            else:
                b.add(other, member, float(amount), epoch, "UPI")


def _plant_collectors(b: _Builder, p: GeneratorParams, background: list[_Account]) -> None:
    """Legitimate quick pass-through: flatmates pay one person, who pays the landlord."""
    if p.n_collectors == 0 or len(background) < p.collector_flatmates[1] + 2:
        return
    for _ in range(p.n_collectors):
        size = _randint(b.rng, p.collector_flatmates)
        picks = b.rng.choice(len(background), size=size + 2, replace=False)
        collector, landlord, *flatmates = (background[int(i)] for i in picks)
        b.label(collector, LABEL_LEGITIMATE, None, ROLE_NORMAL, PATTERN_COLLECTOR)
        day = int(b.rng.integers(0, max(p.days - 2, 1)))
        start = b.base_epoch + day * SECONDS_PER_DAY + 9 * 3600
        share = _uniform(b.rng, p.collector_share_range)
        last = start
        for mate in flatmates:
            epoch = start + int(b.rng.integers(0, 10 * 3600))
            b.add(mate, collector, share, epoch, "UPI")
            last = max(last, epoch)
        delay = 60 * _randint(b.rng, p.collector_delay_mins)
        b.add(collector, landlord, share * (size + 1), last + delay, "NEFT")


def _plant_riders(b: _Builder, p: GeneratorParams, background: list[_Account]) -> None:
    """Legitimate and very mule-like: cash-on-delivery riders passing takings to the courier."""
    if p.n_riders == 0:
        return
    if len(background) < p.n_riders + 1 + p.rider_customers[1]:
        raise ValueError(f"too few background accounts for {p.n_riders} riders")
    picks = [int(i) for i in b.rng.choice(len(background), size=p.n_riders + 1, replace=False)]
    courier = background[picks[0]]
    b.label(courier, LABEL_LEGITIMATE, None, ROLE_NORMAL, PATTERN_RIDER)
    customers = [a for i, a in enumerate(background) if i not in set(picks)]
    for i in picks[1:]:
        rider = background[i]
        b.label(rider, LABEL_LEGITIMATE, None, ROLE_NORMAL, PATTERN_RIDER)
        shifts = _randint(b.rng, p.rider_shifts)
        for day in b.rng.choice(max(p.days - 1, shifts), size=shifts, replace=False):
            t = b.base_epoch + int(day) * SECONDS_PER_DAY + 60 * _randint(b.rng, (600, 1080))
            taken = 0.0
            stops = _randint(b.rng, p.rider_customers)
            for c in b.rng.choice(len(customers), size=stops, replace=False):
                amount = round(_uniform(b.rng, p.rider_order_range), 2)
                b.add(customers[int(c)], rider, amount, t, "UPI")
                taken += amount
                t += 60 * _randint(b.rng, (2, 9))
            b.add(rider, courier, taken, t + 60 * _randint(b.rng, p.rider_remit_mins), "IMPS")


def _plant_background(
    b: _Builder, p: GeneratorParams, accounts: list[_Account], n_txns: int
) -> None:
    if n_txns <= 0:
        return
    n = len(accounts)
    rng = b.rng
    lo_c, hi_c = p.contacts_per_account
    contacts = []
    for i in range(n):
        size = min(_randint(rng, (lo_c, hi_c)), n - 1)
        picks = rng.choice(n - 1, size=size, replace=False)
        contacts.append(np.where(picks >= i, picks + 1, picks))  # never the account itself

    n_pairs = min(int(n_txns * p.bill_split_pairs_per_100_txns / 100), n_txns // 2)
    n_regular = n_txns - 2 * n_pairs

    hour_p = np.asarray(_HOUR_WEIGHTS) / sum(_HOUR_WEIGHTS)
    days = rng.integers(0, p.days, size=n_regular)
    hours = rng.choice(24, size=n_regular, p=hour_p)
    secs = rng.integers(0, 3600, size=n_regular)
    epochs = b.base_epoch + days * SECONDS_PER_DAY + hours * 3600 + secs
    amounts = np.clip(
        rng.lognormal(
            np.log(p.background_amount_median), p.background_amount_sigma, size=n_regular
        ),
        *p.background_amount_range,
    )
    ch_names = list(p.channel_weights)
    ch_p = np.asarray([p.channel_weights[c] for c in ch_names], dtype=float)
    ch_idx = rng.choice(len(ch_names), size=n_txns, p=ch_p / ch_p.sum())
    sender_idx = rng.integers(0, n, size=n_regular)
    use_contact = rng.random(n_regular) < p.contact_probability
    for k in range(n_regular):
        s = int(sender_idx[k])
        if use_contact[k] and len(contacts[s]) > 0:
            r = int(contacts[s][int(rng.integers(len(contacts[s])))])
        else:
            r = int(rng.integers(0, n - 1))
            r = r + 1 if r >= s else r
        b.add(accounts[s], accounts[r], float(amounts[k]), int(epochs[k]), ch_names[int(ch_idx[k])])

    # Reciprocal bill splitting: A pays B, B pays A back about two days later (not laundering).
    for k in range(n_pairs):
        a_i, c_i = (int(x) for x in rng.choice(n, size=2, replace=False))
        t = b.base_epoch + int(rng.integers(0, max(p.days - 3, 1) * SECONDS_PER_DAY))
        amount = _uniform(rng, (200.0, 4_000.0))
        ch = ch_names[int(ch_idx[n_regular + 2 * k])]
        b.add(accounts[a_i], accounts[c_i], amount, t, ch)
        back = t + 2 * SECONDS_PER_DAY + int(rng.integers(-3 * 3600, 3 * 3600))
        b.add(accounts[c_i], accounts[a_i], amount * _uniform(rng, (0.4, 0.6)), back, ch)


def _share_family_devices(
    rng: np.random.Generator, accounts: list[_Account], fraction: float
) -> None:
    """A few households share one phone (and router) between exactly two accounts."""
    n_pairs = int(len(accounts) * fraction / 2)
    if n_pairs == 0 or len(accounts) < 2:
        return
    chosen = rng.choice(len(accounts), size=2 * n_pairs, replace=False)
    for k in range(n_pairs):
        first, second = accounts[int(chosen[2 * k])], accounts[int(chosen[2 * k + 1])]
        second.device_id = first.device_id
        second.ip_hash = first.ip_hash


def generate_dataset(
    seed: int,
    n_background: int,
    scale_to: int | None = None,
    params: GeneratorParams | Mapping[str, Any] | None = None,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Generate one synthetic transaction log and its ground truth.

    Args:
        seed: Seed for every random choice (NumPy and Faker).
        n_background: Ordinary person-to-person transactions to generate.
        scale_to: If given, overrides ``n_background`` so the total row count equals this.
        params: Dataset shape; a GeneratorParams or a mapping of overrides.

    Returns:
        ``(df, ground_truth)``. ``df`` has exactly the 8 CSV columns, sorted by time, with
        ``timestamp`` as an ISO-8601 UTC string. ``ground_truth`` is
        ``{"accounts": {id: {label, ring_id, role, pattern_type}}, "rings": [...]}``; accounts
        not listed are ordinary background accounts.
    """
    p = make_params(params)
    planted = p.planted_transaction_count
    if scale_to is not None:
        if scale_to < planted:
            raise ValueError(f"scale_to={scale_to} is below the {planted} planted transactions")
        n_background = scale_to - planted
    if n_background < 0:
        raise ValueError("n_background must be >= 0")

    rng = np.random.default_rng(seed)
    faker = Faker("en_IN")
    faker.seed_instance(seed)
    base_epoch = int(pd.Timestamp(p.start).tz_convert("UTC").timestamp())
    b = _Builder(rng=rng, base_epoch=base_epoch)

    n_bg_accounts = max(
        p.min_background_accounts, round(n_background * p.accounts_per_background_txn)
    )
    n_ring_accounts = 0
    if p.include_smurfing:
        n_ring_accounts += 1 + p.smurf_mules + p.smurf_cash_outs
    if p.include_layering:
        n_ring_accounts += p.layering_cycle_size + p.layering_chain_hops
    if p.include_syndicate:
        n_ring_accounts += 2 * p.syndicate_pairs + 1
    seen: set[str] = set()
    people = _make_accounts(rng, faker, n_bg_accounts + n_ring_accounts, seen)
    merchants = _make_accounts(rng, faker, p.n_merchants, seen, merchant=True)
    payers = _make_accounts(rng, faker, p.n_payers, seen, merchant=True)
    # Shuffle so ring accounts are not identifiable by generation order.
    order = rng.permutation(len(people))
    people = [people[int(i)] for i in order]
    background, ring_pool = people[:n_bg_accounts], people[n_bg_accounts:]
    _share_family_devices(rng, background, p.family_device_share_fraction)

    cursor = 0
    if p.include_smurfing:
        size = 1 + p.smurf_mules + p.smurf_cash_outs
        _plant_smurfing(b, p, ring_pool[cursor : cursor + size], "R-SMURF")
        cursor += size
    if p.include_layering:
        size = p.layering_cycle_size + p.layering_chain_hops
        _plant_layering(b, p, ring_pool[cursor : cursor + size], "R-LAYER")
        cursor += size
    if p.include_syndicate:
        size = 2 * p.syndicate_pairs + 1
        n_victims = p.syndicate_pairs * p.syndicate_victims_per_pair
        victim_idx = rng.choice(
            len(background), size=n_victims, replace=n_victims > len(background)
        )
        victims = [background[int(i)] for i in victim_idx]
        _plant_syndicate(b, p, ring_pool[cursor : cursor + size], victims, "R-SYND")
        cursor += size
    _plant_camouflage(b, p, ring_pool, background)
    _plant_collectors(b, p, background)
    _plant_riders(b, p, background)
    # Rows beyond the base pattern come out of the background budget.
    base_rows = planted - p.n_merchants * (p.merchant_payments + p.merchant_settlements)
    extra = len(b.senders) - base_rows
    if extra > n_background:
        raise ValueError(f"n_background={n_background} is too small for {extra} stealth rows")
    n_background -= extra
    _plant_merchants(b, p, merchants, background)
    payer_rows = _plant_payers(b, p, payers, background, n_background // 4)
    _plant_background(b, p, background, n_background - payer_rows)

    df = pd.DataFrame(
        {
            "sender_id": b.senders,
            "receiver_id": b.receivers,
            "amount": np.round(np.asarray(b.amounts, dtype=float), 2),
            "epoch": np.asarray(b.epochs, dtype=np.int64),
            "device_id": b.devices,
            "ip_hash": b.ips,
            "channel": b.channels,
        }
    )
    df = df.sort_values("epoch", kind="stable").reset_index(drop=True)
    df.insert(0, "transaction_id", [f"TXN{seed:05d}{i:07d}" for i in range(len(df))])
    df["timestamp"] = pd.to_datetime(df["epoch"], unit="s", utc=True).dt.strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    df = df[list(CSV_COLUMNS)]
    ground_truth = {
        "seed": seed,
        "transaction_count": len(df),
        "accounts": dict(sorted(b.accounts.items())),
        "rings": b.rings,
    }
    return df, ground_truth


def to_csv_bytes(df: pd.DataFrame) -> bytes:
    """Serialise a generated DataFrame deterministically (fixed float format, LF endings)."""
    return df.to_csv(index=False, float_format="%.2f", lineterminator="\n").encode("utf-8")


# Demo presets (seed 42). Background sizes are documented here and asserted by the tests.
PRESETS: Final[dict[str, dict[str, Any]]] = {
    "combined_demo": {
        "name": "Combined demo",
        "description": "1,500 background transactions, 5 merchants and all 3 planted rings.",
        "n_background": 1500,
        "params": {},
    },
    "preset_smurfing": {
        "name": "Smurfing ring",
        "description": "1 originator fans out to 12 mules that fan in to 2 cash-outs in 8 minutes.",
        "n_background": 400,
        "params": {"include_layering": False, "include_syndicate": False},
    },
    "preset_layering_cycle": {
        "name": "Layering cycle",
        "description": "A 4-account loop back to the originator, then a 5-hop decaying chain.",
        "n_background": 400,
        "params": {"include_smurfing": False, "include_syndicate": False},
    },
    "preset_shared_device": {
        "name": "Shared-device syndicate",
        "description": "3 mule pairs sharing 2 devices and 1 IP, draining into a collector.",
        "n_background": 400,
        "params": {"include_smurfing": False, "include_layering": False},
    },
    "preset_hidden_rings": {
        "name": "Hidden rings",
        "description": "All 3 rings in hiding: normal spending, hours of waiting, split transfers.",
        "n_background": 1500,
        "params": STEALTH_LEVELS["hard"],
    },
    "preset_delivery_riders": {
        "name": "Delivery riders",
        "description": "All 3 rings plus 12 honest riders who pass cash on like mules do.",
        "n_background": 1500,
        "params": {"n_riders": 12},
    },
}


def write_presets(out_dir: Path, seed: int | None = None) -> dict[str, Any]:
    """Write the preset CSVs and ground_truth.json into ``out_dir``; return the ground truth."""
    seed = settings.seeds.demo if seed is None else seed
    out_dir.mkdir(parents=True, exist_ok=True)
    truth: dict[str, Any] = {}
    for preset_id, spec in PRESETS.items():
        df, gt = generate_dataset(seed, spec["n_background"], params=spec["params"])
        (out_dir / f"{preset_id}.csv").write_bytes(to_csv_bytes(df))
        truth[preset_id] = {
            "name": spec["name"],
            "description": spec["description"],
            **gt,
        }
    payload = json.dumps(truth, indent=2, sort_keys=True) + "\n"
    (out_dir / "ground_truth.json").write_text(payload, encoding="utf-8")
    return truth


def write_benchmark(out_file: Path, n_transactions: int, seed: int | None = None) -> pd.DataFrame:
    """Write an ``n_transactions``-row file with all planted patterns (seed 7777 by default)."""
    seed = settings.seeds.benchmark if seed is None else seed
    df, _ = generate_dataset(seed, 0, scale_to=n_transactions)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_bytes(to_csv_bytes(df))
    return df


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate MuleTrace AI synthetic datasets.")
    parser.add_argument(
        "--out", required=True, type=Path, help="Preset folder, or file with --benchmark"
    )
    parser.add_argument("--benchmark", type=int, metavar="N", help="Write one N-transaction file")
    parser.add_argument("--seed", type=int, default=None, help="Override the default seed")
    args = parser.parse_args(argv)
    try:
        if args.benchmark is not None:
            df = write_benchmark(args.out, args.benchmark, args.seed)
            print(f"wrote {len(df)} transactions to {args.out}")
        else:
            truth = write_presets(args.out, args.seed)
            for preset_id, gt in truth.items():
                print(f"{preset_id}: {gt['transaction_count']} transactions")
    except ValueError as exc:
        parser.error(str(exc))
    return 0


if __name__ == "__main__":
    sys.exit(main())
