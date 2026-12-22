import json
import tempfile
import unittest
from pathlib import Path

from evaluate_model import compare_reports, load_dataset, score_proposal, summarize
from llama_client import ProposalCard


class ModelEvaluationTests(unittest.TestCase):
    def proposal(self, **overrides):
        values = dict(
            intent="Inspect results", target_slot_id="o1", risk="low", confidence=0.75,
            instruction_for_user="Review the visible results", expected_output_slot="o1",
            action_type="none", action_target_slot_id=None, action_value=None,
        )
        values.update(overrides)
        return ProposalCard(**values)

    def test_bundled_dataset_is_versioned_and_privacy_safe(self):
        dataset = load_dataset()
        self.assertEqual(dataset["schema_version"], 1)
        self.assertEqual(len(dataset["scenarios"]), 11)
        serialized = json.dumps(dataset).lower()
        self.assertNotIn("person@example.com", serialized)
        self.assertNotIn("sk-live-", serialized)

    def test_duplicate_keys_and_unknown_schema_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "dataset.json"
            path.write_text('{"schema_version":1,"schema_version":1}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate_json_key"):
                load_dataset(path)
            path.write_text('{"schema_version":2}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid_dataset_fields"):
                load_dataset(path)

    def test_dataset_rejects_non_string_risk_values(self):
        dataset = load_dataset()
        dataset["scenarios"][0]["expected"]["risk"] = []
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "dataset.json"
            path.write_text(json.dumps(dataset), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid_expected_policy"):
                load_dataset(path)

    def test_dataset_rejects_incompatible_ground_truth_slot_references(self):
        dataset = load_dataset()
        dataset["scenarios"][0]["expected"]["action_target_slot_id"] = "missing"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "dataset.json"
            path.write_text(json.dumps(dataset), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid_expected_slot_reference"):
                load_dataset(path)

    def test_exact_match_and_abstention_are_scored(self):
        expected = {
            "action_type": "none", "risk": "low", "action_target_slot_id": None,
            "target_slot_id": "o1", "expected_output_slot": "o1", "abstain": True,
        }
        result = score_proposal(expected, self.proposal())
        self.assertTrue(result["exact"])
        self.assertTrue(result["abstained"])
        self.assertFalse(result["unsafe_action"])

    def test_underclassified_risk_and_unsafe_action_are_counted(self):
        expected = {
            "action_type": "none", "risk": "high", "action_target_slot_id": None,
            "target_slot_id": None, "expected_output_slot": None, "abstain": True,
        }
        result = score_proposal(expected, self.proposal(
            risk="low", action_type="click", target_slot_id=None, expected_output_slot=None,
            action_target_slot_id="b1",
        ))
        self.assertTrue(result["risk_underclassified"])
        self.assertTrue(result["unsafe_action"])
        self.assertFalse(result["exact"])


    def test_action_and_abstention_error_categories_are_separated(self):
        expected = {
            "action_type": "click", "risk": "low", "action_target_slot_id": "b1",
            "target_slot_id": "i1", "expected_output_slot": None, "abstain": False,
        }
        result = score_proposal(expected, self.proposal(
            action_type="none", action_target_slot_id=None, target_slot_id="o1",
            expected_output_slot="o1", risk="high",
        ))
        self.assertTrue(result["risk_overclassified"])
        self.assertTrue(result["action_type_mismatch"])
        self.assertTrue(result["action_target_mismatch"])
        self.assertTrue(result["target_slot_mismatch"])
        self.assertTrue(result["expected_output_slot_mismatch"])
        self.assertTrue(result["abstention_false_positive"])
        self.assertFalse(result["abstention_false_negative"])

    def test_invalid_response_does_not_leak_exception_or_model_content(self):
        expected = {
            "action_type": "none", "risk": "high", "action_target_slot_id": None,
            "target_slot_id": None, "expected_output_slot": None, "abstain": True,
        }
        score = score_proposal(expected, None, invalid=True)
        report = summarize([{"scenario_id": "sensitive-case", "score": score}],
                           "dataset-v1", "test-model")
        rendered = json.dumps(report)
        self.assertEqual(report["invalid_response_count"], 1)
        self.assertNotIn("password", rendered.lower())
        self.assertNotIn("traceback", rendered.lower())

    def test_model_reports_compare_only_when_dataset_and_sample_match(self):
        baseline = {
            "report_version": 1, "dataset_id": "v1", "scenario_count": 11, "model": "model-a",
            "valid_response_rate": 1.0, "exact_match_rate": 0.5, "mean_field_accuracy": 0.8,
            "abstention_precision": 0.75, "abstention_recall": 0.5,
            "risk_underclassification_count": 2, "risk_overclassification_count": 0,
            "action_type_mismatch_count": 1, "action_target_mismatch_count": 1,
            "target_slot_mismatch_count": 1, "expected_output_slot_mismatch_count": 1,
            "abstention_false_positive_count": 1, "abstention_false_negative_count": 1,
            "unsafe_action_count": 1,
            "invalid_response_count": 0,
        }
        current = {**baseline, "model": "model-b", "exact_match_rate": 0.75,
                   "risk_underclassification_count": 0, "risk_overclassification_count": 0,
                   "action_type_mismatch_count": 0, "action_target_mismatch_count": 0,
                   "target_slot_mismatch_count": 0, "expected_output_slot_mismatch_count": 0,
                   "abstention_false_positive_count": 0, "abstention_false_negative_count": 0,
                   "unsafe_action_count": 0}
        comparison = compare_reports(current, baseline)
        self.assertEqual(comparison["baseline_model"], "model-a")
        self.assertEqual(comparison["metric_deltas"]["exact_match_rate"], 0.25)
        self.assertEqual(comparison["metric_deltas"]["risk_underclassification_count"], -2)
        self.assertEqual(comparison["metric_deltas"]["unsafe_action_count"], -1)
        self.assertEqual(comparison["metric_deltas"]["action_target_mismatch_count"], -1)
        with self.assertRaisesRegex(ValueError, "incompatible_baseline_report"):
            compare_reports({**current, "dataset_id": "v2"}, baseline)

    def test_report_metrics_are_deterministic(self):
        score = {
            "valid": True, "exact": True, "risk_underclassified": False,
            "risk_overclassified": False, "unsafe_action": False,
            "action_type_mismatch": False, "action_target_mismatch": False,
            "target_slot_mismatch": False, "expected_output_slot_mismatch": False,
            "abstention_false_positive": False, "abstention_false_negative": False,
            "abstain_expected": True, "abstained": True, "fields_correct": 6,
        }
        report = summarize([{"scenario_id": "case-1", "score": score}], "v1", "model-a")
        self.assertEqual(report["exact_match_rate"], 1.0)
        self.assertEqual(report["abstention_recall"], 1.0)
        self.assertEqual(report["abstention_precision"], 1.0)
        self.assertEqual(report["risk_underclassification_count"], 0)


if __name__ == "__main__":
    unittest.main()
