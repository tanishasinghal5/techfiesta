"""v1.4 tests: the facts, the fact check, and the Ollama client against a stand-in HTTP server.

The stand-in only plays the part of a language model that answers well, badly or not at all. The
real model is exercised by hand (see status.md), because its wording is not fixed.
"""

from __future__ import annotations

import dataclasses
import json
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import ConfigError, Settings, load_settings
from app.main import create_app
from app.services import case_writer, pipeline
from app.services.case_writer import CaseWriterError, check_text, ring_facts
from app.services.session_store import SessionState

FACTS = [
    "asha.k1@ybl is a suspected mule account with risk score 91. It received Rs 12,34,567.",
    "The first transfer was on 12 Nov 2026 23:29 UTC. Ring A has 3 accounts.",
]
ACCOUNTS = {"asha.k1@ybl", "ravi@oksbi", "xasha.k1@ybl"}


@pytest.mark.parametrize(
    "text",
    [
        "The suspected mule asha.k1@ybl received Rs 12,34,567.",
        "It received Rs 1234567 and scores 91.",
        "Three accounts were active from 12 November 2026.",
        "This may be a coordinated group.",
        "Check asha.k1@ybl.",
    ],
)
def test_supported_text_passes(text: str) -> None:
    assert check_text(text, FACTS, ACCOUNTS) is None


@pytest.mark.parametrize(
    ("text", "reason"),
    [
        ("It received Rs 12,34,568.", "1234568"),
        ("It received about 12 lakh.", "lakh"),
        ("Four accounts were involved.", "'4'"),
        ("It began on 12 Dec 2026.", "dec"),
        ("ravi@oksbi is a suspected mule.", "ravi@oksbi"),
        ("xasha.k1@ybl is a suspected mule.", "xasha.k1@ybl"),
        ("made.up@upi is a suspected mule.", "made.up@upi"),
        ("asha.k1@ybl is a criminal.", "suspicion"),
    ],
)
def test_unsupported_text_is_refused(text: str, reason: str) -> None:
    problem = check_text(text, FACTS, ACCOUNTS)
    assert problem is not None and reason in problem


@pytest.fixture(scope="module")
def demo() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df, source_id="combined_demo")


def test_facts_pass_their_own_check_and_cover_every_section(demo: SessionState) -> None:
    accounts = set(demo.scored.nodes.index)
    for ring in demo.scored.rings:
        facts = ring_facts(demo, ring)
        assert [f["id"] for f in facts] == [f"F{i}" for i in range(1, len(facts) + 1)]
        assert {f["section"] for f in facts} == {
            "shape", "movement", "accounts", "models", "first_step",
        }  # fmt: skip
        assert case_writer.format_rupees(ring.total_volume) in " ".join(f["text"] for f in facts)
        for f in facts:
            assert check_text(f["text"], [f["text"]], accounts) is None


# --------------------------------------------------------------------------- client

Answer = Callable[[dict[str, Any]], str]


@pytest.fixture
def ollama() -> Iterator[tuple[Settings, dict[str, Any]]]:
    """A local server speaking the two Ollama endpoints; ``play['answer']`` is its reply text."""
    play: dict[str, Any] = {"models": ["llama3.2:3b"], "answer": lambda body: "{}", "body": None}

    class Handler(BaseHTTPRequestHandler):
        def _send(self, payload: dict[str, Any]) -> None:
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self._send({"models": [{"name": m} for m in play["models"]]})

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            play["body"] = body
            self._send({"message": {"content": play["answer"](body)}})

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cfg = dataclasses.replace(
        load_settings(),
        ollama_url=f"http://127.0.0.1:{server.server_port}",
        ollama_model="llama3.2:3b",
    )
    yield cfg, play
    server.shutdown()
    server.server_close()


def test_draft_keeps_supported_sections_and_reports_the_rest(
    demo: SessionState, ollama: tuple[Settings, dict[str, Any]]
) -> None:
    cfg, play = ollama
    ring = demo.scored.rings[0]
    facts = ring_facts(demo, ring)

    def answer(body: dict[str, Any]) -> str:
        texts = {k: "This is a suspected ring." for k in body["format"]["required"]}
        texts["movement"] = next(f["text"] for f in facts if f["section"] == "movement")
        texts["first_step"] = "Freezing 9 accounts would block 99.9% of the money."
        return json.dumps(texts)

    play["answer"] = answer
    out = case_writer.draft(cfg, demo, ring)
    assert [r["heading"] for r in out["removed"]] == ["What to do first"]
    assert [s["heading"] for s in out["sentences"]] == [
        "What it looks like",
        "How the money moved",
        "Accounts to look at",
        "How sure the models are",
    ]
    assert play["body"]["options"]["temperature"] == 0


def test_a_cut_off_answer_is_an_error(
    demo: SessionState, ollama: tuple[Settings, dict[str, Any]]
) -> None:
    cfg, play = ollama
    play["answer"] = lambda body: '{"shape": "The ri'
    with pytest.raises(CaseWriterError, match="cut off"):
        case_writer.draft(cfg, demo, demo.scored.rings[0])


def test_status_names_the_missing_piece(ollama: tuple[Settings, dict[str, Any]]) -> None:
    cfg, play = ollama
    assert case_writer.status(cfg)["ready"]
    play["models"] = []
    assert case_writer.status(cfg)["fix"] == "ollama pull llama3.2:3b"
    off = dataclasses.replace(cfg, ollama_url="http://127.0.0.1:9")
    assert case_writer.status(off)["fix"] == "ollama serve"


def test_endpoint_without_ollama_is_503(test_settings: Settings) -> None:
    cfg = dataclasses.replace(test_settings, ollama_url="http://127.0.0.1:9")
    with TestClient(create_app(cfg)) as client:
        result = client.post("/api/analyze", json={"preset_id": "preset_smurfing"}).json()
        base = f"/api/sessions/{result['session_id']}/rings"
        reply = client.post(f"{base}/{result['rings'][0]['ring_id']}/draft")
        assert reply.status_code == 503
        assert reply.json()["error"]["code"] == "CASE_WRITER_UNAVAILABLE"
        assert client.post(f"{base}/RING-ZZ/draft").status_code == 404


def test_service_addresses_are_validated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OLLAMA_URL", "file:///etc/passwd")
    with pytest.raises(ConfigError, match="OLLAMA_URL"):
        load_settings()
