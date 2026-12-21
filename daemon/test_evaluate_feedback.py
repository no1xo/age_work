import json
import tempfile
import unittest
from pathlib import Path

from evaluate_feedback import summarize_feedback


class FeedbackEvaluationTests(unittest.TestCase):
    def test_aggregates_only_valid_feedback_and_never_emits_raw_fields(self):
        events = [
            {"event": "PROPOSAL", "risk": "low"},
            {
                "event": "USER_FEEDBACK", "advice_id": "a" * 32,
                "sequence": 1, "rating": "helpful", "risk": "medium",
                "confidence": 0.75, "target_present": True,
                "expected_output_present": False,
            },
            {
                "event": "USER_FEEDBACK", "advice_id": "b" * 32,
                "sequence": 2, "rating": "not_helpful", "risk": "high",
                "confidence": 0.5, "target_present": False,
                "expected_output_present": False, "page_text": "must never be emitted",
            },
            {"event": "USER_FEEDBACK", "advice_id": "c" * 32,
             "sequence": 3, "rating": "helpful"},
            {
                "event": "USER_FEEDBACK", "advice_id": "a" * 32,
                "sequence": 4, "rating": "helpful", "risk": "low",
                "confidence": 1, "target_present": False,
                "expected_output_present": False,
            },
            {
                "event": "USER_FEEDBACK", "advice_id": "d" * 32,
                "sequence": 5, "rating": "helpful", "risk": "low",
                "confidence": True, "target_present": False,
                "expected_output_present": False,
            },
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "audit.jsonl"
            path.write_text("".join(json.dumps(item) + "\n" for item in events), encoding="utf-8")
            result = summarize_feedback(path)

        self.assertEqual(result["total_feedback"], 3)
        self.assertEqual(result["helpful"], 2)
        self.assertEqual(result["not_helpful"], 1)
        self.assertEqual(result["helpful_rate"], 0.6667)
        self.assertEqual(result["legacy_unclassified"], 1)
        self.assertEqual(result["invalid_or_duplicate"], 2)
        self.assertEqual(result["by_risk"], {"high": 1, "medium": 1})
        self.assertEqual(result["by_confidence"], {"0.5": 1, "0.75": 1})
        self.assertNotIn("page_text", json.dumps(result))

    def test_empty_audit_has_no_fabricated_rate(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "empty.jsonl"
            path.write_text("", encoding="utf-8")
            result = summarize_feedback(path)
        self.assertEqual(result["total_feedback"], 0)
        self.assertIsNone(result["helpful_rate"])


if __name__ == "__main__":
    unittest.main()
