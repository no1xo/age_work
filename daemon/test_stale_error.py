import tempfile
import unittest
from pathlib import Path

from orchestrator import SlotOrchestrator


class FailingLLM:
    def propose(self, goal, delta, cancel):
        raise TimeoutError


class StaleErrorTests(unittest.TestCase):
    def test_error_is_not_repeated_without_a_new_attempt(self):
        now = [100.0]
        with tempfile.TemporaryDirectory() as folder:
            orch = SlotOrchestrator("goal", FailingLLM(), Path(folder) / "a.jsonl",
                                    clock=lambda: now[0])
            orch.observe("https://example.com", [{"kind": "input", "role_hint": "input",
                         "name": "q", "ax_ref": "slot-1", "value": "x"}], force_refresh=True)
            self.assertIsNone(orch.advise())
            self.assertEqual(orch.last_error, "llm_timeout")
            now[0] += 1
            self.assertIsNone(orch.advise())
            self.assertIsNone(orch.last_error)
