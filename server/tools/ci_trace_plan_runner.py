#!/usr/bin/env python3
"""Execute a parser-produced CI trace plan without model-driven early exits.

The runner is mounted only in routed CI-report sandboxes.  It keeps every
batch at four or fewer concurrent modelctl processes, stores the compact trace
tables in the current loop workdir, and emits the machine-readable coverage
records consumed by Loopat's evidence gate.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any


MODELCTL = "/usr/local/bin/modelctl"
WORKSPACE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$")
REQUEST_ID_RE = re.compile(
    r"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-"
    r"[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"
)
FAILURE_STATUS_RE = re.compile(
    r"(?:error|failed|failure|disconnect|interrupted|abort|timeout|cancel|invalid)",
    re.IGNORECASE,
)
DIRECT_EVIDENCE_RE = re.compile(
    r"(?:^RESULT:|^DETAIL:|error(?:_code|_message)?\s*[:=]|"
    r"InternalError|ClientDisconnect|LastPacketFailure|Exception|Traceback|"
    r"Receive batching backend response failed)",
    re.IGNORECASE,
)


def _within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _validate_paths(summary_path: Path, output_dir: Path) -> tuple[Path, Path]:
    cwd = Path.cwd().resolve()
    output = output_dir.resolve()
    summary = summary_path.resolve()
    if output.parent != cwd or output.name != ".loopat-ci":
        raise ValueError("output directory must be the current loop workdir's .loopat-ci")
    if not _within(summary, output):
        raise ValueError("parser summary must be stored under the current .loopat-ci directory")
    return summary, output


def _table_layers(body: str) -> tuple[str, str]:
    last_normal = "unknown"
    first_abnormal = "unknown"
    for line in body.splitlines():
        parts = re.split(r"\s{2,}", line.strip())
        if len(parts) < 4 or not parts[0].isdigit():
            continue
        deployment, status = parts[1], parts[3]
        if FAILURE_STATUS_RE.search(status):
            if first_abnormal == "unknown":
                first_abnormal = deployment
        elif first_abnormal == "unknown" and status.lower() in {"success", "succeeded", "ok", "-"}:
            last_normal = deployment
    return last_normal, first_abnormal


def _compact_trace(body: str) -> dict[str, Any]:
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    result = next((line for line in lines if line.startswith("RESULT:")), "RESULT: unavailable")
    evidence: list[str] = []
    for line in lines:
        if DIRECT_EVIDENCE_RE.search(line) and line not in evidence:
            evidence.append(line[:300])
        if len(evidence) >= 6:
            break
    last_normal, first_abnormal = _table_layers(body)
    return {
        "result": result[:300],
        "direct_evidence": evidence,
        "last_normal_layer": last_normal,
        "first_abnormal_layer": first_abnormal,
    }


def _artifact_name(batch: int, priority: int, request_id: str) -> str:
    return f"batch-{batch:03d}-trace-{priority:03d}-{request_id}.txt"


def _execute_trace(entry: dict[str, Any], workspace: str, traces_dir: Path) -> dict[str, Any]:
    request_id = str(entry.get("request_id") or "")
    batch = int(entry.get("batch") or 0)
    priority = int(entry.get("priority") or 0)
    artifact = traces_dir / _artifact_name(batch, priority, request_id)
    env = dict(os.environ)
    env["MODELCTL_GATEWAY"] = "direct"
    command = [
        MODELCTL,
        "trace",
        request_id,
        "--workspace",
        workspace,
        "--fast",
        "--merge-log",
    ]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=240,
            env=env,
            check=False,
        )
        body = completed.stdout
        if completed.stderr:
            body += ("\n" if body else "") + completed.stderr
        artifact.write_text(body, encoding="utf-8")
        executed = completed.returncode == 0 and bool(body.strip())
        return {
            "request_id": request_id,
            "batch": batch,
            "priority": priority,
            "status": "executed" if executed else "failed",
            "returncode": completed.returncode,
            "artifact": str(artifact.relative_to(Path.cwd())),
            "trace": _compact_trace(body),
            "plan": entry,
        }
    except subprocess.TimeoutExpired as error:
        body = (error.stdout or "") + ("\n" if error.stdout and error.stderr else "") + (error.stderr or "")
        body += "\nTRACE_RUNNER_ERROR: modelctl trace timed out after 240 seconds\n"
        artifact.write_text(body, encoding="utf-8")
        return {
            "request_id": request_id,
            "batch": batch,
            "priority": priority,
            "status": "failed",
            "returncode": None,
            "artifact": str(artifact.relative_to(Path.cwd())),
            "trace": _compact_trace(body),
            "plan": entry,
        }


def _sanitize_cell(value: Any, limit: int = 180) -> str:
    text = re.sub(r"\s+", " ", str(value or "-")).replace("|", "/").strip()
    # The evidence gate requires exactly one classification token per row.
    text = re.sub(r"\b(?:confirmed_root|boundary_only|unknown|untraced)\b", "unclear", text, flags=re.I)
    return text[:limit] or "-"


def _family_ledger(summary: dict[str, Any], results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result_by_request = {item["request_id"]: item for item in results}
    plans = [item for item in summary.get("trace_plan") or [] if isinstance(item, dict)]
    rows: list[dict[str, Any]] = []
    for index, family in enumerate(summary.get("diagnostic_families") or [], start=1):
        stage = str(family.get("stage") or "")
        diagnostic_key = str(family.get("diagnostic_key") or "")
        matching_plans = [
            plan
            for plan in plans
            if str(plan.get("stage") or "") == stage
            and str(plan.get("diagnostic_key") or "") == diagnostic_key
        ]
        matching_results = [
            result_by_request[str(plan.get("request_id"))]
            for plan in matching_plans
            if str(plan.get("request_id")) in result_by_request
        ]
        representative = next((item for item in matching_results if item["status"] == "executed"), None)
        if representative is None and matching_results:
            representative = matching_results[0]
        if representative is None:
            classification = "untraced"
            trace = {
                "result": "no current-turn trace",
                "direct_evidence": [],
                "last_normal_layer": "unknown",
                "first_abnormal_layer": "unknown",
            }
            request_id = "none"
        else:
            trace = representative["trace"]
            request_id = representative["request_id"]
            combined = " ".join([trace.get("result", ""), *(trace.get("direct_evidence") or [])])
            classification = "boundary_only" if re.search(
                r"ClientDisconnect|LastPacketFailure|RESULT:\s*INTERRUPTED",
                combined,
                re.IGNORECASE,
            ) else "unknown"
            if representative["status"] != "executed":
                classification = "untraced"
        rows.append(
            {
                "id": f"DF-{index:03d}",
                "stage": stage,
                "count": int(family.get("count") or 0),
                "diagnostic_key": diagnostic_key,
                "representative_request_id": request_id,
                "last_normal_layer": trace.get("last_normal_layer") or "unknown",
                "first_abnormal_layer": trace.get("first_abnormal_layer") or "unknown",
                "direct_evidence": trace.get("direct_evidence") or [trace.get("result") or "no current-turn trace"],
                "classification": classification,
            }
        )
    return rows


def _write_matrix(path: Path, families: list[dict[str, Any]]) -> None:
    lines = [
        "| family | pattern | count | request_id | last normal | first abnormal | direct evidence | classification |",
        "|---|---|---:|---|---|---|---|---|",
    ]
    for family in families:
        evidence = "; ".join(family.get("direct_evidence") or []) or "no current-turn trace"
        lines.append(
            "| {id} | {pattern} | {count} | {request_id} | {last_normal} | {first_abnormal} | {evidence} | {classification} |".format(
                id=family["id"],
                pattern=_sanitize_cell(family["diagnostic_key"]),
                count=family["count"],
                request_id=_sanitize_cell(family["representative_request_id"], 80),
                last_normal=_sanitize_cell(family["last_normal_layer"], 100),
                first_abnormal=_sanitize_cell(family["first_abnormal_layer"], 100),
                evidence=_sanitize_cell(evidence, 260),
                classification=family["classification"],
            )
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def run(summary_path: Path, workspace: str, output_dir: Path) -> dict[str, Any]:
    if not WORKSPACE_RE.fullmatch(workspace):
        raise ValueError("workspace must be the raw wid parsed from the report URL")
    summary_path, output_dir = _validate_paths(summary_path, output_dir)
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    families = summary.get("diagnostic_families") or []
    plan = summary.get("trace_plan") or []
    if not isinstance(families, list) or not isinstance(plan, list):
        raise ValueError("parser summary is missing diagnostic_families or trace_plan")

    output_dir.mkdir(parents=True, exist_ok=True)
    traces_dir = output_dir / "traces"
    traces_dir.mkdir(parents=True, exist_ok=True)
    batch_count = max((int(item.get("batch") or 0) for item in plan if isinstance(item, dict)), default=0)
    invalid = [item for item in plan if not REQUEST_ID_RE.fullmatch(str(item.get("request_id") or ""))]

    print(f"DIAGNOSTIC_FAMILY_META: total={len(families)}", flush=True)
    print(
        f"TRACE_PLAN_META: planned={len(plan)}; batches={batch_count}; untraceable={len(invalid)}",
        flush=True,
    )

    results: list[dict[str, Any]] = []
    for batch in range(1, batch_count + 1):
        entries = [item for item in plan if isinstance(item, dict) and int(item.get("batch") or 0) == batch]
        valid_entries = [item for item in entries if REQUEST_ID_RE.fullmatch(str(item.get("request_id") or ""))]
        batch_results: list[dict[str, Any]] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, len(valid_entries)))) as executor:
            futures = [executor.submit(_execute_trace, item, workspace, traces_dir) for item in valid_entries]
            for future in futures:
                batch_results.append(future.result())
        batch_results.sort(key=lambda item: item["priority"])
        results.extend(batch_results)
        executed_ids = [item["request_id"] for item in batch_results if item["status"] == "executed"]
        failed = sum(item["status"] == "failed" for item in batch_results)
        for item in batch_results:
            print(
                f"TRACE_REQUEST_RESULT: request_id={item['request_id']}; status={item['status']}; artifact={item['artifact']}",
                flush=True,
            )
        print(
            f"TRACE_BATCH_RESULT: batch={batch}; executed={len(executed_ids)}; failed={failed}; "
            f"ids={','.join(executed_ids) if executed_ids else 'none'}",
            flush=True,
        )

    invalid_results = [
        {
            "request_id": str(item.get("request_id") or ""),
            "batch": int(item.get("batch") or 0),
            "priority": int(item.get("priority") or 0),
            "status": "untraceable",
            "returncode": None,
            "artifact": None,
            "trace": {
                "result": "invalid request_id in parser trace plan",
                "direct_evidence": [],
                "last_normal_layer": "unknown",
                "first_abnormal_layer": "unknown",
            },
            "plan": item,
        }
        for item in invalid
    ]
    all_results = sorted(results + invalid_results, key=lambda item: item["priority"])
    family_rows = _family_ledger(summary, all_results)
    executed = sum(item["status"] == "executed" for item in all_results)
    failed = sum(item["status"] == "failed" for item in all_results)
    ledger = {
        "coverage": {
            "executed": executed,
            "planned": len(plan),
            "untraceable": len(invalid),
            "failed": failed,
            "batches": batch_count,
        },
        "traces": all_results,
        "families": family_rows,
    }
    (output_dir / "trace_runner_ledger.json").write_text(
        json.dumps(ledger, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (output_dir / "family_ledger.json").write_text(
        json.dumps({"coverage": ledger["coverage"], "families": family_rows}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    _write_matrix(output_dir / "evidence_matrix.md", family_rows)
    print(
        f"TRACE_RUN_SUMMARY: executed={executed}; planned={len(plan)}; "
        f"untraceable={len(invalid)}; failed={failed}; batches={batch_count}",
        flush=True,
    )
    print("TRACE_FAMILY_LEDGER: .loopat-ci/family_ledger.json", flush=True)
    print("TRACE_EVIDENCE_MATRIX: .loopat-ci/evidence_matrix.md", flush=True)
    return ledger


def main() -> int:
    parser = argparse.ArgumentParser(description="Execute every batch in a Spectrum CI parser trace plan")
    parser.add_argument("--summary", required=True, type=Path, help="parser JSON under the current .loopat-ci directory")
    parser.add_argument("--workspace", required=True, help="raw wid parsed from the CI report URL")
    parser.add_argument("--output-dir", default=Path(".loopat-ci"), type=Path)
    args = parser.parse_args()
    try:
        run(args.summary, args.workspace, args.output_dir)
        return 0
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"TRACE_RUNNER_FATAL: {error}")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
