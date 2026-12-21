from __future__ import annotations

import os
import threading

from llama_client import LlamaSlotClient
from models import Delta


def main() -> None:
    base_url = os.environ.get("LLAMA_SERVER_URL", "http://127.0.0.1:8080")
    model = os.environ.get("LLAMA_MODEL", "tinyllama-2")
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
                             api_key=os.environ.get("LLAMA_API_KEY"))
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
    print(
        "Real llama-server contract passed: "
        f"model={model} risk={card.risk} confidence={card.confidence:.2f}"
    )


if __name__ == "__main__":
    main()
