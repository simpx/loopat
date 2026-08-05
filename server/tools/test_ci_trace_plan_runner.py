import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ci_trace_plan_runner import MODELCTL, run


IDS = [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222",
    "33333333-3333-3333-3333-333333333333",
    "44444444-4444-4444-4444-444444444444",
]


class CiTracePlanRunnerTest(unittest.TestCase):
    def test_executes_all_batches_and_builds_complete_family_ledger(self):
        with tempfile.TemporaryDirectory() as temporary:
            previous = Path.cwd()
            os.chdir(temporary)
            try:
                output_dir = Path(".loopat-ci")
                output_dir.mkdir()
                summary_path = output_dir / "parser_output.json"
                summary_path.write_text(
                    json.dumps(
                        {
                            "diagnostic_families": [
                                {"stage": "func_test", "diagnostic_key": "empty response", "count": 3},
                                {"stage": "func_test", "diagnostic_key": "bad arguments", "count": 2},
                                {"stage": "effective_test", "diagnostic_key": "score below baseline", "count": 1},
                            ],
                            "trace_plan": [
                                {
                                    "priority": index + 1,
                                    "batch": 1 if index < 4 else 2,
                                    "stage": "func_test",
                                    "diagnostic_key": "empty response" if index == 0 else "bad arguments",
                                    "request_id": request_id,
                                }
                                for index, request_id in enumerate([IDS[0], IDS[1], IDS[2], "resp", IDS[3]])
                            ],
                        }
                    ),
                    encoding="utf-8",
                )

                def fake_run(command, **kwargs):
                    request_id = command[2]
                    status = "ClientDisconnect" if request_id == IDS[0] else "InternalError.Algo"
                    body = "\n".join(
                        [
                            f"REQUEST_ID: {request_id}",
                            "#  DEPLOYMENT  INSTANCE  STATUS  DURATION  FIRST  LAST  LOGS",
                            "1  gateway  -  Success  10ms  -  -  1",
                            f"2  chat  -  {status}  20ms  -  -  1",
                            "RESULT: INTERRUPTED — disconnect/cancellation detected" if status == "ClientDisconnect" else "RESULT: FAILED — 1 failed node(s)",
                            f"DETAIL: {status}",
                        ]
                    )
                    return subprocess.CompletedProcess(command, 0, body, "")

                stdout = io.StringIO()
                with patch("ci_trace_plan_runner.subprocess.run", side_effect=fake_run) as mocked:
                    with contextlib.redirect_stdout(stdout):
                        ledger = run(summary_path, "670185ef", output_dir)

                self.assertEqual(mocked.call_count, 4)
                for call in mocked.call_args_list:
                    command = call.args[0]
                    self.assertEqual(command[0:2], [MODELCTL, "trace"])
                    self.assertEqual(command[3:], ["--workspace", "670185ef", "--fast", "--merge-log"])
                emitted = stdout.getvalue()
                self.assertIn("DIAGNOSTIC_FAMILY_META: total=3", emitted)
                self.assertIn("TRACE_PLAN_META: planned=5; batches=2; untraceable=1", emitted)
                self.assertIn("TRACE_BATCH_RESULT: batch=1; executed=3; failed=0", emitted)
                self.assertIn("TRACE_BATCH_RESULT: batch=2; executed=1; failed=0", emitted)
                self.assertIn("TRACE_RUN_SUMMARY: executed=4; planned=5; untraceable=1; failed=0; batches=2", emitted)
                self.assertEqual(ledger["coverage"]["executed"], 4)
                self.assertEqual([row["classification"] for row in ledger["families"]], [
                    "boundary_only",
                    "unknown",
                    "untraced",
                ])
                matrix = (output_dir / "evidence_matrix.md").read_text(encoding="utf-8")
                self.assertEqual(matrix.count("| DF-"), 3)
                self.assertIn("| DF-003 |", matrix)
                family_ledger = json.loads((output_dir / "family_ledger.json").read_text(encoding="utf-8"))
                self.assertEqual(family_ledger["coverage"], ledger["coverage"])
            finally:
                os.chdir(previous)

    def test_rejects_output_outside_current_loop_artifact_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            previous = Path.cwd()
            os.chdir(temporary)
            try:
                summary = Path("summary.json")
                summary.write_text('{"diagnostic_families": [], "trace_plan": []}', encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "output directory"):
                    run(summary, "670185ef", Path("artifacts"))
            finally:
                os.chdir(previous)


if __name__ == "__main__":
    unittest.main()
