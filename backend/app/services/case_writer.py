"""Drafts a ring's case summary with a small language model on this machine (Ollama).

The model never sees raw transactions. The app computes short facts, grouped by the section they
belong to, and the model writes one or two sentences per section. Each section is then checked in
code against its own facts only:

* every number, date and account id in it appears in one of those facts;
* it does not state guilt (this is a suspicion until an investigator decides).

A section that fails is removed from the summary and shown separately with the reason. The check
covers figures, dates and names. It cannot tell whether a section misreads a fact, so an analyst
still has to read the draft.

Nothing leaves the machine: the only address contacted is ``OLLAMA_URL``.
"""

from __future__ import annotations

import http.client
import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, Final

from app.config import Settings
from app.services.gnn import get_gnn
from app.services.ml_scorer import Ring, format_rupees
from app.services.pipeline import freeze
from app.services.second_opinion import probabilities
from app.services.session_store import SessionState

_STATUS_TIMEOUT_S: Final[float] = 2.0
_WRITE_TIMEOUT_S: Final[float] = 240.0
_CONTEXT_TOKENS: Final[int] = 4096
_MAX_OUTPUT_TOKENS: Final[int] = 700
_KEY_ACCOUNTS: Final[int] = 3

_PATTERN_TEXT: Final[dict[str, str]] = {
    "SMURFING": "smurfing: one account splits money across several mules, who pay a common account",
    "CIRCULAR_LAYERING": "circular layering: money returns to where it started through a loop",
    "SHARED_DEVICE_SYNDICATE": "shared-device syndicate: several accounts run from the same device",
    "MIXED": "mixed: no single known shape",
}
_ROLE_TEXT: Final[dict[str, str]] = {
    "ORIGINATOR": "originator",
    "MULE": "mule",
    "CASH_OUT": "cash-out",
    "BRIDGE": "bridge",
    "NORMAL": "normal",
}

SHAPE, MOVEMENT, ACCOUNTS, MODELS, FIRST_STEP = (
    "shape",
    "movement",
    "accounts",
    "models",
    "first_step",
)
# Reading order: key, heading, what the model is asked for.
_SECTIONS: Final[tuple[tuple[str, str, str], ...]] = (
    (SHAPE, "What it looks like", "how many accounts there are and what shape the ring has"),
    (
        MOVEMENT,
        "How the money moved",
        "how much moved, in how many transfers, when it began and ended",
    ),
    (ACCOUNTS, "Accounts to look at", "the one or two accounts that matter most, and why"),
    (MODELS, "How sure the models are", "the risk score and what the second model says"),
    (FIRST_STEP, "What to do first", "which accounts to freeze first and what that would block"),
)
_SYSTEM: Final[str] = (
    "You draft case summaries for a bank's fraud investigation team. You get facts grouped by "
    "section. For each section write one or two plain sentences, at most 40 words, using only the "
    "facts listed under that section. Copy numbers, dates and account names exactly as written; "
    "never calculate, round or add new ones. These are suspicions, not findings: write "
    "'suspected' and never say anyone is guilty."
)


class CaseWriterError(RuntimeError):
    """The local model could not produce a draft; the message says why."""


# --------------------------------------------------------------------------- facts


def _when(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, tz=UTC).strftime("%d %b %Y %H:%M UTC")


def ring_facts(state: SessionState, ring: Ring) -> list[dict[str, str]]:
    """Everything the model may use: short sentences computed from the analysis, by section."""
    nodes = state.scored.nodes
    tx = state.patterns.artifacts.transactions
    members = set(ring.account_ids)
    inside = tx[tx["sender_id"].isin(members) & tx["receiver_id"].isin(members)]
    high = int((nodes.loc[list(ring.account_ids), "risk_tier"] == "HIGH").sum())
    facts: list[tuple[str, str]] = [
        (
            SHAPE,
            f"{ring.label} is a suspected ring of {len(members)} accounts. "
            f"Its shape is {_PATTERN_TEXT[ring.pattern_type]}.",
        ),
        (
            MOVEMENT,
            f"The accounts moved {format_rupees(ring.total_volume)} between themselves "
            f"in {len(inside)} transfers.",
        ),
        (
            MODELS,
            f"The average risk score of the ring is {ring.avg_risk_score:.0f} out of 100, and "
            f"{high} of the {len(members)} accounts are rated high risk.",
        ),
    ]
    if ring.cycle_paths:
        loop = min(ring.cycle_paths, key=lambda c: (-len(c), c))
        facts.append((SHAPE, f"Money travelled in a loop: {' to '.join([*loop, loop[0]])}."))
    if len(inside):
        first, last = int(inside["epoch"].min()), int(inside["epoch"].max())
        facts.append(
            (MOVEMENT, f"The first transfer was on {_when(first)} and the last on {_when(last)}.")
        )
        top = inside.sort_values(["amount", "epoch"], ascending=[False, True], kind="stable").iloc[
            0
        ]
        facts.append(
            (
                MOVEMENT,
                f"The largest transfer was {format_rupees(float(top['amount']))} "
                f"from {top['sender_id']} to {top['receiver_id']}.",
            )
        )
    handled = {
        a: float(inside.loc[inside["sender_id"] == a, "amount"].sum())
        + float(inside.loc[inside["receiver_id"] == a, "amount"].sum())
        for a in ring.account_ids
    }
    for account in sorted(ring.account_ids, key=lambda a: (-handled[a], a))[:_KEY_ACCOUNTS]:
        row = nodes.loc[account]
        received = float(inside.loc[inside["receiver_id"] == account, "amount"].sum())
        sent = float(inside.loc[inside["sender_id"] == account, "amount"].sum())
        reason = next((r["label"] for r in row["shap_reasons"] if r["impact"] > 0), None)
        facts.append(
            (
                ACCOUNTS,
                f"{account} is a suspected {_ROLE_TEXT[str(row['role'])]} account with risk score "
                f"{float(row['risk_score']):.0f}. Inside the ring it received "
                f"{format_rupees(received)} and sent {format_rupees(sent)}."
                + (f" Main signal: {reason}." if reason else ""),
            )
        )
    position = {a: i for i, a in enumerate(nodes.index)}
    p = probabilities(state)
    agreed = sum(p[position[a]] >= get_gnn().threshold for a in ring.account_ids)
    facts.append(
        (
            MODELS,
            f"The graph neural network, a second model, flags {agreed} of the "
            f"{len(members)} accounts.",
        )
    )
    if ring.choke_point_ids:
        result = freeze(state, list(ring.choke_point_ids), None)
        effect = next(r for r in result.per_ring if r.ring_id == ring.ring_id)
        facts.append(
            (
                FIRST_STEP,
                f"Freezing {' and '.join(ring.choke_point_ids)} first would have blocked "
                f"{effect.flow_blocked_pct:.0f}% of the money the ring moved.",
            )
        )
    order = [key for key, _, _ in _SECTIONS]
    facts.sort(key=lambda f: order.index(f[0]))
    return [
        {"id": f"F{i}", "section": section, "text": text}
        for i, (section, text) in enumerate(facts, start=1)
    ]


# --------------------------------------------------------------------------- fact check

_ACCOUNT = re.compile(r"[\w.+-]+@[\w-]+")
_NUMBER = re.compile(r"\d+(?:[.,:]\d+)*")
_WORDS: Final[dict[str, str]] = {
    w: str(i)
    for i, w in enumerate(
        (
            "two",
            "three",
            "four",
            "five",
            "six",
            "seven",
            "eight",
            "nine",
            "ten",
            "eleven",
            "twelve",
        ),
        start=2,
    )
}
_MONTHS: Final[str] = "jan feb mar apr may jun jul aug sep oct nov dec"
_MONTH_NAMES: Final[str] = _MONTHS.replace(" ", "|")
# A month only counts next to a number, so "may" in "it may be" is left alone.
_MONTH = re.compile(rf"\b({_MONTH_NAMES})[a-z]*\W+(?=\d)|(?<=\d )({_MONTH_NAMES})[a-z]*\b")
_SCALE = re.compile(r"\b(hundred|thousand|lakh|crore|million|billion|dozen|half|twice|double)s?\b")
_GUILT = re.compile(
    r"\b(guilty|criminals?|proven|proved|convicted|fraudsters?|definitely|certainly)\b",
    re.IGNORECASE,
)


def _figures(text: str) -> set[str]:
    """Numbers, months and scale words of a text in one comparable form."""
    lowered = text.lower()
    out = {n.replace(",", "") for n in _NUMBER.findall(lowered)}
    out |= {_WORDS[w] for w in re.findall(r"[a-z]+", lowered) if w in _WORDS}
    out |= {(a or b)[:3].lower() for a, b in _MONTH.findall(lowered)}
    return out | set(_SCALE.findall(lowered))


def check_text(text: str, facts: Sequence[str], accounts: set[str]) -> str | None:
    """Why this text cannot be used, or None when everything in it is backed by ``facts``."""
    source = " ".join(facts)
    named = {a.rstrip(".") for a in _ACCOUNT.findall(text)}
    named |= {a for a in accounts if a in text}
    # Compared as whole ids: "a1@bank" is not supported by a fact about "xa1@bank".
    allowed = {a.rstrip(".") for a in _ACCOUNT.findall(source)} | {
        a for a in accounts if re.search(rf"(?<![\w.@-]){re.escape(a)}(?![\w@-])", source)
    }
    stray = sorted(named - allowed)
    if stray:
        return f"names {stray[0]}, which is not in the facts for this section"
    rest, source_rest = text, source
    for account in sorted(named | allowed, key=len, reverse=True):
        rest = rest.replace(account, " ")
        source_rest = source_rest.replace(account, " ")
    extra = sorted(_figures(rest) - _figures(source_rest))
    if extra:
        return f"says '{extra[0]}', which is not in the facts for this section"
    guilt = _GUILT.search(text)
    if guilt:
        return f"says '{guilt.group(0)}', but this is only a suspicion"
    return None


# --------------------------------------------------------------------------- Ollama


def _call(cfg: Settings, path: str, body: dict[str, Any] | None, timeout: float) -> Any:
    request = urllib.request.Request(  # noqa: S310 - scheme checked when settings are loaded
        cfg.ollama_url + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    # A system-wide proxy must not see case facts or break calls to this machine.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        return json.load(response)


def status(cfg: Settings) -> dict[str, Any]:
    """Whether Ollama answers and has the model, with the command that fixes what is missing."""
    try:
        tags = _call(cfg, "/api/tags", None, _STATUS_TIMEOUT_S)
        installed = sorted(str(m["name"]) for m in tags["models"])
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
        return {
            "ready": False,
            "model": cfg.ollama_model,
            "problem": "Ollama is not running on this machine.",
            "fix": "ollama serve",
        }
    wanted = cfg.ollama_model if ":" in cfg.ollama_model else f"{cfg.ollama_model}:latest"
    if wanted not in installed:
        return {
            "ready": False,
            "model": cfg.ollama_model,
            "problem": f"Ollama is running, but the model {cfg.ollama_model} is not downloaded.",
            "fix": f"ollama pull {cfg.ollama_model}",
        }
    return {"ready": True, "model": cfg.ollama_model, "problem": None, "fix": None}


def _generate(cfg: Settings, facts: Sequence[dict[str, str]]) -> dict[str, str]:
    """One text per section that has facts."""
    parts = []
    sections = [s for s in _SECTIONS if any(f["section"] == s[0] for f in facts)]
    for key, _, ask in sections:
        listing = "\n".join(f"- {f['text']}" for f in facts if f["section"] == key)
        parts.append(f"Section '{key}': say {ask}.\n{listing}")
    keys = [key for key, _, _ in sections]
    body = {
        "model": cfg.ollama_model,
        "stream": False,
        "format": {
            "type": "object",
            "properties": {key: {"type": "string"} for key in keys},
            "required": keys,
        },
        "messages": [
            {"role": "system", "content": _SYSTEM},
            {"role": "user", "content": "\n\n".join(parts) + "\n\nAnswer as JSON."},
        ],
        "options": {
            "temperature": 0,
            "seed": cfg.seeds.global_seed,
            "num_ctx": _CONTEXT_TOKENS,
            "num_predict": _MAX_OUTPUT_TOKENS,
        },
    }
    try:
        reply = _call(cfg, "/api/chat", body, _WRITE_TIMEOUT_S)
    except TimeoutError:
        raise CaseWriterError("The local model took too long. Try a smaller one.") from None
    except urllib.error.HTTPError as exc:
        raise CaseWriterError(f"Ollama refused the request (HTTP {exc.code}).") from None
    except (OSError, http.client.HTTPException, ValueError):
        raise CaseWriterError("Lost the connection to Ollama.") from None
    try:
        answer = json.loads(reply["message"]["content"])
        return {key: " ".join(str(answer[key]).split()) for key in keys}
    except (ValueError, KeyError, TypeError):
        raise CaseWriterError("The local model's answer was cut off or malformed.") from None


def draft(cfg: Settings, state: SessionState, ring: Ring) -> dict[str, Any]:
    """A checked summary of ``ring``. Raises CaseWriterError when there is nothing usable."""
    ready = status(cfg)
    if not ready["ready"]:
        raise CaseWriterError(f"{ready['problem']} Run: {ready['fix']}")
    facts = ring_facts(state, ring)
    start = time.perf_counter()
    texts = _generate(cfg, facts)
    seconds = time.perf_counter() - start
    accounts = set(state.scored.nodes.index)
    kept, removed = [], []
    for key, heading, _ in _SECTIONS:
        text = texts.get(key)
        if not text:
            continue
        used = [f for f in facts if f["section"] == key]
        problem = check_text(text, [f["text"] for f in used], accounts)
        if problem is None:
            kept.append({"heading": heading, "text": text, "facts": [f["id"] for f in used]})
        else:
            removed.append({"heading": heading, "text": text, "reason": problem})
    return {
        "ring_id": ring.ring_id,
        "label": ring.label,
        "model": cfg.ollama_model,
        "seconds": round(seconds, 1),
        "sentences": kept,
        "removed": removed,
        "facts": [{"id": f["id"], "text": f["text"]} for f in facts],
    }


__all__ = ["CaseWriterError", "check_text", "draft", "ring_facts", "status"]
