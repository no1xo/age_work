from __future__ import annotations

import os
import threading
import urllib.error
import urllib.request

from agents import AgentOrchestrator
from llama_client import LlamaSlotClient
from models import Delta


def assert_api_key_enforced(base_url: str) -> None:
    endpoint = base_url.rstrip("/") + "/v1/chat/completions"
    for label, token in (("missing", None), ("invalid", "definitely-not-the-test-key")):
        headers = {"Content-Type": "application/json"}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(endpoint, data=b"{}", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=10):
                raise AssertionError(f"llama-server accepted {label} API key")
        except urllib.error.HTTPError as exc:
            if exc.code != 401:
                raise AssertionError(
                    f"llama-server rejected {label} API key with unexpected HTTP {exc.code}"
                ) from exc


def main() -> None:
    base_url = os.environ.get("LLAMA_SERVER_URL", "http://127.0.0.1:8080")
    model = os.environ.get("LLAMA_MODEL", "tinyllama-2")
    api_key = os.environ.get("LLAMA_API_KEY")
    if not api_key:
        raise RuntimeError("LLAMA_API_KEY is required for the authenticated integration test")
    assert_api_key_enforced(base_url)
    delta = Delta(
        origin="https://example.test",
        reasons=["OUTCOME_OBSERVED"],
        changed=[{
            "slot_id": "s1",
            "kind": "output",
            "role": "status",
            "label": "Results",
            "text": "Three products were found.",
        }],
        inputs=[],
        lost=[],
    )
    client = LlamaSlotClient(base_url=base_url, model=model, timeout_s=60.0,
                             api_key=api_key)
    card = client.propose(
        "Summarize the observed results and suggest one safe next step.",
        delta,
        threading.Event(),
    )
    assert card.intent.strip()
    assert card.instruction_for_user.strip()
    assert card.target_slot_id in (None, "s1")
    assert card.expected_output_slot in (None, "s1")
    assert card.confidence in (0.0, 0.25, 0.5, 0.75, 1.0)
    assert card.risk in ("low", "medium", "high")
    assert card.action_type == "none"
    assert card.action_target_slot_id is None
    assert card.action_value is None

    # Exercise the actual two-agent orchestration against llama-server, not only
    # the single-turn provider adapter contract above.
    agent_result = AgentOrchestrator(client).run(
        "Summarize the observed results and suggest one safe next step.",
        delta,
        threading.Event(),
    )
    assert agent_result.intent.strip()
    assert agent_result.instruction_for_user.strip()
    assert agent_result.target_slot_id in (None, "s1")
    assert agent_result.expected_output_slot in (None, "s1")
    assert agent_result.confidence in (0.0, 0.25, 0.5, 0.75, 1.0)
    assert agent_result.risk in ("low", "medium", "high")
    assert agent_result.action_type == "none"
    assert agent_result.action_target_slot_id is None
    assert agent_result.action_value is None
    print(
        "Real llama-server Planner/Worker contract passed: "
        f"model={model} risk={agent_result.risk} "
        f"confidence={agent_result.confidence:.2f}"
    )


if __name__ == "__main__":
    main()
