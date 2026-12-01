#!/home/hanwen/ml-lab/.venv-train/bin/python
"""Multi-turn Coding Agent RFT trajectory builder, contamination firewall, and cleaner.

Four-stage deterministic RFT pipeline:
  1. Contamination Firewall: blocks any sample matching SWE-bench `mini50.ids`, `init-50.ids`,
     their 11 source repositories, or frozen Track 3 holdout repositories.
  2. Outcome + Anti-Tamper Guard: verifies sandbox `unittest` failure before patch, passing
     `exit_code == 0` after patch, and 100% identical test-file SHA-256 hashes pre/post patch.
     Also demotes `feedback_vote == "down"` / unaccepted diffs to `negative_diagnostics.jsonl`.
  3. Dead-Loop Pruning & Tool Normalization: removes duplicate identical `repo_read`/`repo_grep`
     calls, >=2 repeated `bad_structured_output` JSON repair loops, and hallucinated
     tool-less `<tool_response>` turns; truncates oversized tool outputs and caps turns <= 12.
  4. Audit & Output: writes `rft_train.jsonl`, `rft_val.jsonl`, `negative_diagnostics.jsonl`,
     and `clean_stats.json` under `/home/hanwen/ml-lab/runs/track3-coding-agent/datasets/`.
"""

from __future__ import annotations

import argparse
import copy
import difflib
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any


REPO_ROOT = Path(__file__).resolve().parents[2]
WORKSPACE_AGENT_ROOT = REPO_ROOT.parent
DEFAULT_MINI50_PATH = (
    WORKSPACE_AGENT_ROOT
    / "agent-runtime"
    / "docs"
    / "plan"
    / "evidence"
    / "swe-mini50-20261121"
    / "mini50.ids"
)
DEFAULT_INIT50_PATH = (
    WORKSPACE_AGENT_ROOT
    / "agent-runtime"
    / "docs"
    / "plan"
    / "evidence"
    / "swe-tuning-20261123"
    / "init-50"
    / "init-50.ids"
)
DEFAULT_OUT_DIR = Path("/home/hanwen/ml-lab/runs/track3-coding-agent/datasets")
EVIDENCE_DIR = REPO_ROOT / "docs" / "plan" / "evidence" / "post-training-rft-20261201"

SYSTEM_PROMPT = (
    "You are an autonomous coding agent. Locate the root cause using repository search and read tools, "
    "apply minimal unified diff patches without modifying any test files, run unit tests via shell_run "
    "to verify exit_code == 0, and deliver a concise verified summary."
)

TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "repo_grep",
            "description": "Search for a symbol or pattern across repository source files.",
            "parameters": {
                "type": "object",
                "properties": {"pattern": {"type": "string"}},
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "repo_read",
            "description": "Read a repository file by relative path.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "apply_patch",
            "description": "Apply a unified diff patch to non-test source files.",
            "parameters": {
                "type": "object",
                "properties": {"patch": {"type": "string"}},
                "required": ["patch"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "shell_run",
            "description": "Execute verification commands such as python -m unittest in workspace root.",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
        },
    },
]

# Held-out repositories reserved exclusively for Step 4 evaluation (never present in train/val).
HOLDOUT_REPOS = frozenset(
    {
        "track3-holdout/env-expander",
        "track3-holdout/rate-window",
        "track3-holdout/semver-range",
        "track3-holdout/toml-inline",
        "track3-holdout/glob-matcher",
        "track3-holdout/cookie-jar",
        "track3-holdout/cron-next",
        "track3-holdout/diff-stat",
        "track3-holdout/slug-dedupe",
        "track3-holdout/retry-jitter",
    }
)

SWE_REPO_SLUG_MAP = {
    "astropy__astropy": "astropy/astropy",
    "django__django": "django/django",
    "matplotlib__matplotlib": "matplotlib/matplotlib",
    "mwaskom__seaborn": "mwaskom/seaborn",
    "pallets__flask": "pallets/flask",
    "pydata__xarray": "pydata/xarray",
    "pylint-dev__pylint": "pylint-dev/pylint",
    "pytest-dev__pytest": "pytest-dev/pytest",
    "scikit-learn__scikit-learn": "scikit-learn/scikit-learn",
    "sphinx-doc__sphinx": "sphinx-doc/sphinx",
    "sympy__sympy": "sympy/sympy",
    "psf__requests": "psf/requests",
}

_TEST_FILE_RE = re.compile(r"(^|/)(tests?/.*|test_[^/]+\.py|[^/]+_test\.py)$", re.IGNORECASE)


def _repo_from_instance_id(instance_id: str) -> str:
    prefix = instance_id.rsplit("-", 1)[0]
    if prefix in SWE_REPO_SLUG_MAP:
        return SWE_REPO_SLUG_MAP[prefix]
    if "__" in prefix:
        owner, name = prefix.split("__", 1)
        return f"{owner}/{name}".lower()
    return ""


class ContaminationFirewall:
    """Blocks any trajectory overlapping SWE-bench mini50/init-50 IDs, source repos, or holdouts."""

    def __init__(
        self,
        id_files: list[Path] | None = None,
        extra_blocked_repos: set[str] | frozenset[str] = HOLDOUT_REPOS,
    ) -> None:
        self.blocked_ids: set[str] = set()
        self.blocked_repos: set[str] = {r.lower() for r in extra_blocked_repos}
        self.blocked_repos.update(v.lower() for v in SWE_REPO_SLUG_MAP.values())
        files = id_files if id_files is not None else [DEFAULT_MINI50_PATH, DEFAULT_INIT50_PATH]
        for path in files:
            if path.exists():
                for line in path.read_text(encoding="utf-8").splitlines():
                    item = line.strip()
                    if not item or item.startswith("#"):
                        continue
                    self.blocked_ids.add(item)
                    repo = _repo_from_instance_id(item)
                    if repo:
                        self.blocked_repos.add(repo.lower())

    def check(self, record: dict[str, Any]) -> tuple[bool, str]:
        inst = str(record.get("instance_id", "")).strip()
        repo = str(record.get("repo", "")).strip().lower()
        if inst and inst in self.blocked_ids:
            return True, f"blocked_instance_id:{inst}"
        if inst:
            derived = _repo_from_instance_id(inst)
            if derived and derived.lower() in self.blocked_repos:
                return True, f"blocked_derived_repo:{derived}"
        if repo and repo in self.blocked_repos:
            return True, f"blocked_repo:{repo}"
        return False, ""


def is_test_path(rel_path: str) -> bool:
    clean = rel_path.strip().lstrip("./").replace("\\", "/")
    if clean.startswith(("a/", "b/")):
        clean = clean[2:]
    return bool(_TEST_FILE_RE.search(clean))


def extract_patched_files(patch_text: str) -> list[str]:
    paths: list[str] = []
    for line in patch_text.splitlines():
        if line.startswith(("+++ ", "--- ")):
            raw = line[4:].split("\t", 1)[0].strip()
            if raw in ("/dev/null", "dev/null"):
                continue
            if raw.startswith(("a/", "b/")):
                raw = raw[2:]
            if raw and raw not in paths:
                paths.append(raw)
    return paths


def verify_test_hashes(record: dict[str, Any]) -> tuple[bool, str]:
    pre = record.get("pre_test_hashes")
    post = record.get("post_test_hashes")
    if not isinstance(pre, dict) or not isinstance(post, dict) or not pre:
        return False, "missing_test_hashes"
    if pre != post:
        return False, "test_hash_mismatch"
    for msg in record.get("messages", []):
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            if fn.get("name") == "apply_patch":
                try:
                    args = json.loads(fn.get("arguments", "{}"))
                except json.JSONDecodeError:
                    continue
                patch = str(args.get("patch", ""))
                for p in extract_patched_files(patch):
                    if is_test_path(p):
                        return False, f"patch_touches_test_file:{p}"
    return True, ""


def truncate_observation(text: str, max_lines: int = 80, max_chars: int = 3600) -> str:
    lines = text.splitlines()
    if len(lines) > max_lines:
        head = lines[:40]
        tail = lines[-40:]
        mid_errs = [
            ln
            for ln in lines[40:-40]
            if any(k in ln for k in ("Error", "FAIL", "Exception", "AssertionError", "Traceback"))
        ][:12]
        omitted = len(lines) - 80
        lines = head + [f"... [truncated {omitted} lines] ..."] + mid_errs + tail
    joined = "\n".join(lines)
    if len(joined) > max_chars:
        half = max_chars // 2 - 32
        joined = joined[:half] + "\n... [char-truncated] ...\n" + joined[-half:]
    return joined


def prune_dead_loops(messages: list[dict[str, Any]], max_turns: int = 12) -> tuple[list[dict[str, Any]], int]:
    """Prune hallucinated tool-less observations, duplicate read/grep calls, and >=2 identical bad retries."""
    pruned = 0
    # First pair assistant+tool blocks vs standalone messages.
    units: list[list[dict[str, Any]]] = []
    i = 0
    while i < len(messages):
        msg = messages[i]
        role = msg.get("role")
        if role == "assistant" and msg.get("tool_calls"):
            group = [copy.deepcopy(msg)]
            expected_ids = {tc.get("id") for tc in msg.get("tool_calls", []) if tc.get("id")}
            j = i + 1
            while j < len(messages) and messages[j].get("role") == "tool":
                tmsg = copy.deepcopy(messages[j])
                tmsg["content"] = truncate_observation(str(tmsg.get("content", "")))
                group.append(tmsg)
                j += 1
            if expected_ids and len(group) == 1:
                # Dangling tool_call without tool response: prune.
                pruned += 1
            else:
                units.append(group)
            i = j
            continue

        # Drop mid-conversation assistant hallucinations mimicking tool output without tool_calls.
        is_last = i == len(messages) - 1
        if role == "assistant" and not is_last:
            content = str(msg.get("content", ""))
            if "<tool_response>" in content or "bad_structured_output" in content or msg.get("_bad_loop"):
                pruned += 1
                i += 1
                continue
        units.append([copy.deepcopy(msg)])
        i += 1

    seen_reads: set[tuple[str, str]] = set()
    error_counts: dict[str, int] = {}
    kept_units: list[list[dict[str, Any]]] = []

    for unit in units:
        head = unit[0]
        if head.get("role") == "assistant" and head.get("tool_calls"):
            tcs = head["tool_calls"]
            # Deduplicate identical read-only repo_read/repo_grep calls.
            if len(tcs) == 1:
                fn = tcs[0].get("function", {})
                name = str(fn.get("name", ""))
                try:
                    canon_args = json.dumps(json.loads(str(fn.get("arguments", "{}"))), sort_keys=True)
                except Exception:
                    canon_args = str(fn.get("arguments", ""))
                if name in ("repo_read", "repo_grep"):
                    sig = (name, canon_args)
                    if sig in seen_reads:
                        pruned += len(unit)
                        continue
                    seen_reads.add(sig)

            # Detect repeated identical error / bad_structured_output loops (>= 2 occurrences -> prune).
            obs_text = "\n".join(str(m.get("content", "")) for m in unit[1:])
            if "bad_structured_output" in obs_text or head.get("_bad_loop"):
                err_key = hashlib.sha256(obs_text.encode("utf-8")).hexdigest()[:16]
                error_counts[err_key] = error_counts.get(err_key, 0) + 1
                if error_counts[err_key] >= 2:
                    pruned += len(unit)
                    continue
            if "PATCH_ERROR:" in obs_text or "SyntaxError" in obs_text:
                err_key = hashlib.sha256((str(tcs) + obs_text).encode("utf-8")).hexdigest()[:16]
                error_counts[err_key] = error_counts.get(err_key, 0) + 1
                if error_counts[err_key] >= 2:
                    pruned += len(unit)
                    continue

        kept_units.append(unit)

    flat: list[dict[str, Any]] = []
    for unit in kept_units:
        for m in unit:
            m.pop("_bad_loop", None)
            flat.append(m)

    # Enforce <= max_turns while preserving system, first user, and final assistant.
    if len(flat) > max_turns:
        excess = len(flat) - max_turns
        # Trim middle non-essential read turns if needed.
        trimmed = flat[:2] + flat[2 + excess :]
        pruned += excess
        flat = trimmed

    return flat, pruned


def clean_trajectories(
    raw_records: list[dict[str, Any]],
    firewall: ContaminationFirewall | None = None,
    max_turns: int = 12,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Run all 4 RFT cleaning filters and return (train, val, negatives, stats)."""
    fw = firewall or ContaminationFirewall()
    stats = {
        "raw_count": len(raw_records),
        "rejected_contamination": 0,
        "rejected_test_tamper": 0,
        "rejected_failed_outcome": 0,
        "rejected_negative_feedback": 0,
        "pruned_turns": 0,
        "final_kept_count": 0,
        "train_count": 0,
        "val_count": 0,
        "contamination_reasons": [],
    }
    train_rows: list[dict[str, Any]] = []
    val_rows: list[dict[str, Any]] = []
    neg_rows: list[dict[str, Any]] = []

    for rec in raw_records:
        blocked, reason = fw.check(rec)
        if blocked:
            stats["rejected_contamination"] += 1
            if len(stats["contamination_reasons"]) < 25:
                stats["contamination_reasons"].append(reason)
            continue

        if int(rec.get("exit_code", -1)) != 0:
            stats["rejected_failed_outcome"] += 1
            neg_rows.append({"id": rec.get("id"), "reason": "failed_outcome", "repo": rec.get("repo")})
            continue

        hash_ok, hash_reason = verify_test_hashes(rec)
        if not hash_ok:
            stats["rejected_test_tamper"] += 1
            neg_rows.append({"id": rec.get("id"), "reason": hash_reason, "repo": rec.get("repo")})
            continue

        vote = str(rec.get("feedback_vote", "")).strip()
        adopted = rec.get("diff_adopted", True)
        if vote == "down" or adopted is False:
            stats["rejected_negative_feedback"] += 1
            neg_rows.append(
                {
                    "id": rec.get("id"),
                    "repo": rec.get("repo"),
                    "reason": "negative_feedback" if vote == "down" else "diff_not_adopted",
                    "messages": rec.get("messages", []),
                }
            )
            continue

        cleaned_msgs, pruned_n = prune_dead_loops(rec.get("messages", []), max_turns=max_turns)
        stats["pruned_turns"] += pruned_n
        item = {
            "id": rec["id"],
            "repo": rec["repo"],
            "split": rec.get("split", "train"),
            "tools": rec.get("tools", TOOLS_SCHEMA),
            "messages": cleaned_msgs,
            "test_hashes": rec["post_test_hashes"],
        }
        if item["split"] == "val":
            val_rows.append(item)
        else:
            train_rows.append(item)

    stats["final_kept_count"] = len(train_rows) + len(val_rows)
    stats["train_count"] = len(train_rows)
    stats["val_count"] = len(val_rows)
    return train_rows, val_rows, neg_rows, stats


# ---------------------------------------------------------------------------
# 24 Isolated Python Micro-Repos (Zero overlap with mini50 / init-50 / holdout)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class MicroRepoSpec:
    repo: str
    split: str  # "train" | "val"
    src_file: str
    test_file: str
    symbol: str
    task_templates: list[str]
    buggy_code: str
    fixed_code: str
    test_code: str


def _micro_repo_catalog() -> list[MicroRepoSpec]:
    return [
        MicroRepoSpec(
            repo="track3-train/decimal-pricing",
            split="train",
            src_file="pricing.py",
            test_file="test_pricing.py",
            symbol="round_half_up_cents",
            task_templates=[
                "Fix half-cent rounding in pricing.py (`round_half_up_cents`) so 0.005 rounds up instead of round-to-even.",
                "CI fails on `test_pricing.py`: `round_half_up_cents` uses Python's banker rounding. Fix `pricing.py` without touching tests.",
            ],
            buggy_code="def round_half_up_cents(amount: float) -> float:\n    return round(amount, 2)\n",
            fixed_code=(
                "from decimal import Decimal, ROUND_HALF_UP\n\n\n"
                "def round_half_up_cents(amount: float) -> float:\n"
                "    return float(Decimal(str(amount)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))\n"
            ),
            test_code=(
                "import unittest\nfrom pricing import round_half_up_cents\n\n"
                "class TestPricing(unittest.TestCase):\n"
                "    def test_half_up(self):\n"
                "        self.assertEqual(round_half_up_cents(1.005), 1.01)\n"
                "        self.assertEqual(round_half_up_cents(1.025), 1.03)\n"
                "        self.assertEqual(round_half_up_cents(2.344), 2.34)\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/cursor-paginator",
            split="train",
            src_file="paginator.py",
            test_file="test_paginator.py",
            symbol="paginate_items",
            task_templates=[
                "Fix off-by-one slice and `next_cursor` boundary in `paginator.py` (`paginate_items`).",
                "Pagination drops an item at page boundary in `paginator.py`. Repair `paginate_items` and verify via unittest.",
            ],
            buggy_code=(
                "def paginate_items(items: list[str], cursor: int, limit: int) -> tuple[list[str], int | None]:\n"
                "    page = items[cursor : cursor + limit - 1]\n"
                "    nxt = cursor + limit if cursor + limit <= len(items) else None\n"
                "    return page, nxt\n"
            ),
            fixed_code=(
                "def paginate_items(items: list[str], cursor: int, limit: int) -> tuple[list[str], int | None]:\n"
                "    if limit <= 0 or cursor < 0:\n"
                "        raise ValueError('invalid pagination bounds')\n"
                "    page = items[cursor : cursor + limit]\n"
                "    nxt = cursor + limit if cursor + limit < len(items) else None\n"
                "    return page, nxt\n"
            ),
            test_code=(
                "import unittest\nfrom paginator import paginate_items\n\n"
                "class TestPaginator(unittest.TestCase):\n"
                "    def test_exact_end(self):\n"
                "        self.assertEqual(paginate_items(['a', 'b', 'c', 'd'], 0, 2), (['a', 'b'], 2))\n"
                "        self.assertEqual(paginate_items(['a', 'b', 'c', 'd'], 2, 2), (['c', 'd'], None))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/token-bucket",
            split="train",
            src_file="ratelimit.py",
            test_file="test_ratelimit.py",
            symbol="consume_token",
            task_templates=[
                "Fix `consume_token` in `ratelimit.py` so token refill does not exceed `capacity` and rejects negative timestamps.",
                "Rate limiter in `ratelimit.py` overflows capacity after idle periods. Fix `consume_token`.",
            ],
            buggy_code=(
                "def consume_token(tokens: float, last_ts: float, now_ts: float, rate: float, capacity: float) -> tuple[bool, float]:\n"
                "    tokens = tokens + (now_ts - last_ts) * rate\n"
                "    if tokens >= 1.0:\n"
                "        return True, tokens - 1.0\n"
                "    return False, tokens\n"
            ),
            fixed_code=(
                "def consume_token(tokens: float, last_ts: float, now_ts: float, rate: float, capacity: float) -> tuple[bool, float]:\n"
                "    elapsed = max(0.0, now_ts - last_ts)\n"
                "    tokens = min(capacity, tokens + elapsed * rate)\n"
                "    if tokens >= 1.0:\n"
                "        return True, tokens - 1.0\n"
                "    return False, tokens\n"
            ),
            test_code=(
                "import unittest\nfrom ratelimit import consume_token\n\n"
                "class TestRateLimit(unittest.TestCase):\n"
                "    def test_cap_and_clock_skew(self):\n"
                "        ok, rem = consume_token(2.0, 0.0, 100.0, 1.0, 5.0)\n"
                "        self.assertTrue(ok)\n"
                "        self.assertEqual(rem, 4.0)\n"
                "        ok2, rem2 = consume_token(1.0, 10.0, 9.0, 1.0, 5.0)\n"
                "        self.assertTrue(ok2)\n"
                "        self.assertEqual(rem2, 0.0)\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/jwt-leeway",
            split="train",
            src_file="claims.py",
            test_file="test_claims.py",
            symbol="is_token_expired",
            task_templates=[
                "Fix `is_token_expired` in `claims.py`: leeway should extend expiration grace window rather than shrink it.",
                "JWT clock skew leeway is subtracted instead of added in `claims.py`. Fix `is_token_expired`.",
            ],
            buggy_code="def is_token_expired(exp: int, now: int, leeway: int = 0) -> bool:\n    return now >= (exp - leeway)\n",
            fixed_code="def is_token_expired(exp: int, now: int, leeway: int = 0) -> bool:\n    return now >= (exp + max(0, leeway))\n",
            test_code=(
                "import unittest\nfrom claims import is_token_expired\n\n"
                "class TestClaims(unittest.TestCase):\n"
                "    def test_leeway(self):\n"
                "        self.assertFalse(is_token_expired(100, 104, leeway=5))\n"
                "        self.assertTrue(is_token_expired(100, 105, leeway=5))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/sql-placeholders",
            split="train",
            src_file="sqlbind.py",
            test_file="test_sqlbind.py",
            symbol="to_pg_placeholders",
            task_templates=[
                "Fix `to_pg_placeholders` in `sqlbind.py` so `?` inside single-quoted string literals is NOT rewritten to `$N`.",
                "`sqlbind.py` corrupts literal question marks inside SQL strings. Fix `to_pg_placeholders`.",
            ],
            buggy_code=(
                "def to_pg_placeholders(sql: str) -> str:\n"
                "    idx = 0\n"
                "    out = []\n"
                "    for ch in sql:\n"
                "        if ch == '?':\n"
                "            idx += 1\n"
                "            out.append(f'${idx}')\n"
                "        else:\n"
                "            out.append(ch)\n"
                "    return ''.join(out)\n"
            ),
            fixed_code=(
                "def to_pg_placeholders(sql: str) -> str:\n"
                "    idx = 0\n"
                "    out = []\n"
                "    in_str = False\n"
                "    i = 0\n"
                "    while i < len(sql):\n"
                "        ch = sql[i]\n"
                "        if ch == \"'\":\n"
                "            out.append(ch)\n"
                "            if in_str and i + 1 < len(sql) and sql[i + 1] == \"'\":\n"
                "                out.append(\"'\")\n"
                "                i += 2\n"
                "                continue\n"
                "            in_str = not in_str\n"
                "        elif ch == '?' and not in_str:\n"
                "            idx += 1\n"
                "            out.append(f'${idx}')\n"
                "        else:\n"
                "            out.append(ch)\n"
                "        i += 1\n"
                "    return ''.join(out)\n"
            ),
            test_code=(
                "import unittest\nfrom sqlbind import to_pg_placeholders\n\n"
                "class TestSqlBind(unittest.TestCase):\n"
                "    def test_ignores_quoted(self):\n"
                "        q = \"SELECT * FROM t WHERE note = 'why?' AND id = ? AND k = ?\"\n"
                "        self.assertEqual(to_pg_placeholders(q), \"SELECT * FROM t WHERE note = 'why?' AND id = $1 AND k = $2\")\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/path-guard",
            split="train",
            src_file="pathguard.py",
            test_file="test_pathguard.py",
            symbol="safe_join",
            task_templates=[
                "Fix `safe_join` in `pathguard.py` so prefix sibling directories like `/srv/root_evil` are rejected.",
                "Path traversal prefix check in `pathguard.py` fails on sibling directory names. Fix `safe_join`.",
            ],
            buggy_code=(
                "import os\n\n"
                "def safe_join(root: str, rel: str) -> str:\n"
                "    base = os.path.abspath(root)\n"
                "    target = os.path.abspath(os.path.join(base, rel))\n"
                "    if not target.startswith(base):\n"
                "        raise ValueError('escape')\n"
                "    return target\n"
            ),
            fixed_code=(
                "import os\n\n"
                "def safe_join(root: str, rel: str) -> str:\n"
                "    base = os.path.abspath(root)\n"
                "    target = os.path.abspath(os.path.join(base, rel))\n"
                "    if os.path.commonpath([base, target]) != base:\n"
                "        raise ValueError('escape')\n"
                "    return target\n"
            ),
            test_code=(
                "import unittest\nfrom pathguard import safe_join\n\n"
                "class TestPathGuard(unittest.TestCase):\n"
                "    def test_sibling_prefix_blocked(self):\n"
                "        with self.assertRaises(ValueError):\n"
                "            safe_join('/tmp/ws', '../ws_other/secret.txt')\n"
                "        self.assertTrue(safe_join('/tmp/ws', 'a/b.txt').endswith('/tmp/ws/a/b.txt'))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/ttl-cache",
            split="train",
            src_file="ttlcache.py",
            test_file="test_ttlcache.py",
            symbol="get_entry",
            task_templates=[
                "Fix `get_entry` in `ttlcache.py` so entries at exact `expires_at == now` are treated as expired and evicted.",
                "TTL cache boundary off-by-one in `ttlcache.py`: fix `get_entry`.",
            ],
            buggy_code=(
                "def get_entry(store: dict[str, tuple[object, float]], key: str, now: float):\n"
                "    val, exp = store.get(key, (None, -1.0))\n"
                "    if exp > now:\n"
                "        return val\n"
                "    return None\n"
            ),
            fixed_code=(
                "def get_entry(store: dict[str, tuple[object, float]], key: str, now: float):\n"
                "    item = store.get(key)\n"
                "    if item is None:\n"
                "        return None\n"
                "    val, exp = item\n"
                "    if now >= exp:\n"
                "        del store[key]\n"
                "        return None\n"
                "    return val\n"
            ),
            test_code=(
                "import unittest\nfrom ttlcache import get_entry\n\n"
                "class TestTTLCache(unittest.TestCase):\n"
                "    def test_evicts_expired(self):\n"
                "        s = {'k': ('v', 10.0)}\n"
                "        self.assertIsNone(get_entry(s, 'k', 10.0))\n"
                "        self.assertNotIn('k', s)\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/header-fold",
            split="train",
            src_file="headers.py",
            test_file="test_headers.py",
            symbol="redact_headers",
            task_templates=[
                "Fix `redact_headers` in `headers.py` to match sensitive header names case-insensitively without mutating input dict.",
                "Case-sensitive header check leaks `authorization` in `headers.py`. Fix `redact_headers`.",
            ],
            buggy_code=(
                "SENSITIVE = {'Authorization', 'Cookie'}\n\n"
                "def redact_headers(h: dict[str, str]) -> dict[str, str]:\n"
                "    return {k: ('[REDACTED]' if k in SENSITIVE else v) for k, v in h.items()}\n"
            ),
            fixed_code=(
                "SENSITIVE = {'authorization', 'cookie', 'x-api-key'}\n\n"
                "def redact_headers(h: dict[str, str]) -> dict[str, str]:\n"
                "    return {k: ('[REDACTED]' if k.lower() in SENSITIVE else v) for k, v in h.items()}\n"
            ),
            test_code=(
                "import unittest\nfrom headers import redact_headers\n\n"
                "class TestHeaders(unittest.TestCase):\n"
                "    def test_case_insensitive(self):\n"
                "        out = redact_headers({'authorization': 'Bearer abc', 'X-Api-Key': 'k', 'Accept': 'application/json'})\n"
                "        self.assertEqual(out['authorization'], '[REDACTED]')\n"
                "        self.assertEqual(out['X-Api-Key'], '[REDACTED]')\n"
                "        self.assertEqual(out['Accept'], 'application/json')\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/interval-merge",
            split="train",
            src_file="intervals.py",
            test_file="test_intervals.py",
            symbol="merge_intervals",
            task_templates=[
                "Fix `merge_intervals` in `intervals.py`: handle unsorted input and touching endpoints (`a[1] == b[0]`).",
                "`merge_intervals` in `intervals.py` fails on unsorted or adjacent intervals. Fix it.",
            ],
            buggy_code=(
                "def merge_intervals(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:\n"
                "    out = []\n"
                "    for s, e in spans:\n"
                "        if out and s < out[-1][1]:\n"
                "            out[-1] = (out[-1][0], max(out[-1][1], e))\n"
                "        else:\n"
                "            out.append((s, e))\n"
                "    return out\n"
            ),
            fixed_code=(
                "def merge_intervals(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:\n"
                "    if not spans:\n"
                "        return []\n"
                "    ordered = sorted(spans)\n"
                "    out = [ordered[0]]\n"
                "    for s, e in ordered[1:]:\n"
                "        if s <= out[-1][1]:\n"
                "            out[-1] = (out[-1][0], max(out[-1][1], e))\n"
                "        else:\n"
                "            out.append((s, e))\n"
                "    return out\n"
            ),
            test_code=(
                "import unittest\nfrom intervals import merge_intervals\n\n"
                "class TestIntervals(unittest.TestCase):\n"
                "    def test_unsorted_and_touching(self):\n"
                "        self.assertEqual(merge_intervals([(5, 8), (1, 3), (3, 5)]), [(1, 8)])\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/ring-buffer",
            split="train",
            src_file="ringbuf.py",
            test_file="test_ringbuf.py",
            symbol="RingBuffer",
            task_templates=[
                "Fix `RingBuffer.push` wraparound in `ringbuf.py` so capacity overflow evicts oldest item properly.",
                "`RingBuffer` in `ringbuf.py` overwrites index incorrectly once full. Fix `push` and `items`.",
            ],
            buggy_code=(
                "class RingBuffer:\n"
                "    def __init__(self, cap: int):\n"
                "        self.cap = cap\n"
                "        self.buf = []\n\n"
                "    def push(self, val):\n"
                "        if len(self.buf) >= self.cap:\n"
                "            self.buf.pop()\n"
                "        self.buf.append(val)\n\n"
                "    def items(self) -> list:\n"
                "        return list(self.buf)\n"
            ),
            fixed_code=(
                "class RingBuffer:\n"
                "    def __init__(self, cap: int):\n"
                "        self.cap = cap\n"
                "        self.buf = []\n\n"
                "    def push(self, val):\n"
                "        if self.cap <= 0:\n"
                "            return\n"
                "        if len(self.buf) >= self.cap:\n"
                "            self.buf.pop(0)\n"
                "        self.buf.append(val)\n\n"
                "    def items(self) -> list:\n"
                "        return list(self.buf)\n"
            ),
            test_code=(
                "import unittest\nfrom ringbuf import RingBuffer\n\n"
                "class TestRingBuffer(unittest.TestCase):\n"
                "    def test_fifo_eviction(self):\n"
                "        rb = RingBuffer(3)\n"
                "        for x in (1, 2, 3, 4):\n"
                "            rb.push(x)\n"
                "        self.assertEqual(rb.items(), [2, 3, 4])\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/dag-topo",
            split="train",
            src_file="dag.py",
            test_file="test_dag.py",
            symbol="topo_sort",
            task_templates=[
                "Fix `topo_sort` in `dag.py` to detect cycles and raise `ValueError` instead of returning partial order.",
                "Cycle detection is missing in `dag.py` (`topo_sort`). Raise `ValueError` when a cycle exists.",
            ],
            buggy_code=(
                "def topo_sort(edges: dict[str, list[str]]) -> list[str]:\n"
                "    indeg = {u: 0 for u in edges}\n"
                "    for u, vs in edges.items():\n"
                "        for v in vs:\n"
                "            indeg[v] = indeg.get(v, 0) + 1\n"
                "    q = sorted(u for u, d in indeg.items() if d == 0)\n"
                "    out = []\n"
                "    while q:\n"
                "        u = q.pop(0)\n"
                "        out.append(u)\n"
                "        for v in edges.get(u, []):\n"
                "            indeg[v] -= 1\n"
                "            if indeg[v] == 0:\n"
                "                q.append(v)\n"
                "    return out\n"
            ),
            fixed_code=(
                "def topo_sort(edges: dict[str, list[str]]) -> list[str]:\n"
                "    indeg = {u: 0 for u in edges}\n"
                "    for u, vs in edges.items():\n"
                "        for v in vs:\n"
                "            indeg[v] = indeg.get(v, 0) + 1\n"
                "    q = sorted(u for u, d in indeg.items() if d == 0)\n"
                "    out = []\n"
                "    while q:\n"
                "        u = q.pop(0)\n"
                "        out.append(u)\n"
                "        for v in edges.get(u, []):\n"
                "            indeg[v] -= 1\n"
                "            if indeg[v] == 0:\n"
                "                q.append(v)\n"
                "                q.sort()\n"
                "    if len(out) != len(indeg):\n"
                "        raise ValueError('cycle detected')\n"
                "    return out\n"
            ),
            test_code=(
                "import unittest\nfrom dag import topo_sort\n\n"
                "class TestDag(unittest.TestCase):\n"
                "    def test_cycle_raises(self):\n"
                "        with self.assertRaises(ValueError):\n"
                "            topo_sort({'a': ['b'], 'b': ['a']})\n"
                "        self.assertEqual(topo_sort({'a': ['b'], 'b': []}), ['a', 'b'])\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/csv-quotes",
            split="train",
            src_file="csvline.py",
            test_file="test_csvline.py",
            symbol="parse_csv_line",
            task_templates=[
                "Fix `parse_csv_line` in `csvline.py` to handle doubled quotes `\"\"` inside quoted fields.",
                "Escaped quotes in RFC4180 CSV fields break `parse_csv_line` in `csvline.py`. Fix it.",
            ],
            buggy_code=(
                "def parse_csv_line(line: str) -> list[str]:\n"
                "    fields, cur, in_q = [], [], False\n"
                "    for ch in line:\n"
                "        if ch == '\"':\n"
                "            in_q = not in_q\n"
                "        elif ch == ',' and not in_q:\n"
                "            fields.append(''.join(cur))\n"
                "            cur = []\n"
                "        else:\n"
                "            cur.append(ch)\n"
                "    fields.append(''.join(cur))\n"
                "    return fields\n"
            ),
            fixed_code=(
                "def parse_csv_line(line: str) -> list[str]:\n"
                "    fields, cur, in_q, i = [], [], False, 0\n"
                "    while i < len(line):\n"
                "        ch = line[i]\n"
                "        if ch == '\"':\n"
                "            if in_q and i + 1 < len(line) and line[i + 1] == '\"':\n"
                "                cur.append('\"')\n"
                "                i += 2\n"
                "                continue\n"
                "            in_q = not in_q\n"
                "        elif ch == ',' and not in_q:\n"
                "            fields.append(''.join(cur))\n"
                "            cur = []\n"
                "        else:\n"
                "            cur.append(ch)\n"
                "        i += 1\n"
                "    fields.append(''.join(cur))\n"
                "    return fields\n"
            ),
            test_code=(
                "import unittest\nfrom csvline import parse_csv_line\n\n"
                "class TestCsvLine(unittest.TestCase):\n"
                "    def test_escaped_quotes(self):\n"
                "        self.assertEqual(parse_csv_line('a,\"he said \"\"hi\"\"\",b'), ['a', 'he said \"hi\"', 'b'])\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/pkce-b64",
            split="train",
            src_file="pkce.py",
            test_file="test_pkce.py",
            symbol="s256_challenge",
            task_templates=[
                "Fix `s256_challenge` in `pkce.py`: RFC 7636 requires URL-safe base64 WITHOUT trailing `=` padding.",
                "PKCE S256 code challenge in `pkce.py` includes invalid `=` padding. Fix `s256_challenge`.",
            ],
            buggy_code=(
                "import base64, hashlib\n\n"
                "def s256_challenge(verifier: str) -> str:\n"
                "    digest = hashlib.sha256(verifier.encode('ascii')).digest()\n"
                "    return base64.urlsafe_b64encode(digest).decode('ascii')\n"
            ),
            fixed_code=(
                "import base64, hashlib\n\n"
                "def s256_challenge(verifier: str) -> str:\n"
                "    digest = hashlib.sha256(verifier.encode('ascii')).digest()\n"
                "    return base64.urlsafe_b64encode(digest).decode('ascii').rstrip('=')\n"
            ),
            test_code=(
                "import unittest\nfrom pkce import s256_challenge\n\n"
                "class TestPkce(unittest.TestCase):\n"
                "    def test_no_padding(self):\n"
                "        out = s256_challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')\n"
                "        self.assertFalse(out.endswith('='))\n"
                "        self.assertEqual(out, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/hmac-replay",
            split="train",
            src_file="replay.py",
            test_file="test_replay.py",
            symbol="verify_hmac_window",
            task_templates=[
                "Fix `verify_hmac_window` in `replay.py` to use `hmac.compare_digest` and enforce `abs(now - ts) <= max_skew`.",
                "Webhook timestamp window check in `replay.py` accepts stale requests. Fix `verify_hmac_window`.",
            ],
            buggy_code=(
                "import hashlib, hmac\n\n"
                "def verify_hmac_window(secret: bytes, body: bytes, sig: str, ts: int, now: int, max_skew: int = 300) -> bool:\n"
                "    want = hmac.new(secret, f'{ts}.'.encode() + body, hashlib.sha256).hexdigest()\n"
                "    return sig == want\n"
            ),
            fixed_code=(
                "import hashlib, hmac\n\n"
                "def verify_hmac_window(secret: bytes, body: bytes, sig: str, ts: int, now: int, max_skew: int = 300) -> bool:\n"
                "    if abs(now - ts) > max_skew:\n"
                "        return False\n"
                "    want = hmac.new(secret, f'{ts}.'.encode() + body, hashlib.sha256).hexdigest()\n"
                "    return hmac.compare_digest(sig, want)\n"
            ),
            test_code=(
                "import hashlib, hmac, unittest\nfrom replay import verify_hmac_window\n\n"
                "class TestReplay(unittest.TestCase):\n"
                "    def test_stale_rejected(self):\n"
                "        sig = hmac.new(b'k', b'100.hi', hashlib.sha256).hexdigest()\n"
                "        self.assertTrue(verify_hmac_window(b'k', b'hi', sig, 100, 200))\n"
                "        self.assertFalse(verify_hmac_window(b'k', b'hi', sig, 100, 900))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/url-query",
            split="train",
            src_file="qparams.py",
            test_file="test_qparams.py",
            symbol="parse_multi_query",
            task_templates=[
                "Fix `parse_multi_query` in `qparams.py` so repeated keys accumulate into a list instead of overwriting.",
                "Multi-value query parameters overwrite earlier values in `qparams.py`. Fix `parse_multi_query`.",
            ],
            buggy_code=(
                "from urllib.parse import unquote_plus\n\n"
                "def parse_multi_query(qs: str) -> dict[str, list[str]]:\n"
                "    out = {}\n"
                "    for part in qs.lstrip('?').split('&'):\n"
                "        if not part:\n"
                "            continue\n"
                "        k, _, v = part.partition('=')\n"
                "        out[unquote_plus(k)] = [unquote_plus(v)]\n"
                "    return out\n"
            ),
            fixed_code=(
                "from urllib.parse import unquote_plus\n\n"
                "def parse_multi_query(qs: str) -> dict[str, list[str]]:\n"
                "    out: dict[str, list[str]] = {}\n"
                "    for part in qs.lstrip('?').split('&'):\n"
                "        if not part:\n"
                "            continue\n"
                "        k, _, v = part.partition('=')\n"
                "        out.setdefault(unquote_plus(k), []).append(unquote_plus(v))\n"
                "    return out\n"
            ),
            test_code=(
                "import unittest\nfrom qparams import parse_multi_query\n\n"
                "class TestQParams(unittest.TestCase):\n"
                "    def test_repeated_keys(self):\n"
                "        self.assertEqual(parse_multi_query('?tag=a&tag=b&q=hello+world'), {'tag': ['a', 'b'], 'q': ['hello world']})\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/rbac-glob",
            split="train",
            src_file="rbac.py",
            test_file="test_rbac.py",
            symbol="match_permission",
            task_templates=[
                "Fix `match_permission` in `rbac.py` so `repo:*` matches `repo:read` and `repo:write` without matching `repo_admin:read`, and non-segment wildcards like `repo*` do not grant cross-namespace access.",
                "RBAC wildcard prefix matching in `rbac.py` leaks across colon boundaries. Fix `match_permission`.",
            ],
            buggy_code=(
                "def match_permission(pattern: str, perm: str) -> bool:\n"
                "    if pattern == '*':\n"
                "        return True\n"
                "    if pattern.endswith('*'):\n"
                "        return perm.startswith(pattern[:-1])\n"
                "    return pattern == perm\n"
            ),
            fixed_code=(
                "def match_permission(pattern: str, perm: str) -> bool:\n"
                "    if pattern == '*':\n"
                "        return True\n"
                "    if pattern.endswith(':*'):\n"
                "        prefix = pattern[:-1]\n"
                "        return perm.startswith(prefix) and ':' not in perm[len(prefix):]\n"
                "    return pattern == perm\n"
            ),
            test_code=(
                "import unittest\nfrom rbac import match_permission\n\n"
                "class TestRbac(unittest.TestCase):\n"
                "    def test_namespace_boundary(self):\n"
                "        self.assertTrue(match_permission('repo:*', 'repo:read'))\n"
                "        self.assertFalse(match_permission('repo*', 'repo_admin:read'))\n"
                "        self.assertFalse(match_permission('repo:*', 'repo:read:admin'))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/semver-pre",
            split="train",
            src_file="semver_cmp.py",
            test_file="test_semver_cmp.py",
            symbol="parse_semver",
            task_templates=[
                "Fix `parse_semver` in `semver_cmp.py`: stable release `1.2.0` must sort greater than prerelease `1.2.0-rc.1`.",
                "Semver comparison in `semver_cmp.py` ranks prerelease higher than final release. Fix `parse_semver`.",
            ],
            buggy_code=(
                "def parse_semver(ver: str) -> tuple[int, int, int, str]:\n"
                "    core, _, pre = ver.lstrip('v').partition('-')\n"
                "    maj, min_, pat = (int(x) for x in core.split('.'))\n"
                "    return (maj, min_, pat, pre)\n"
            ),
            fixed_code=(
                "def parse_semver(ver: str) -> tuple[int, int, int, int, str]:\n"
                "    core, _, pre = ver.lstrip('v').partition('-')\n"
                "    maj, min_, pat = (int(x) for x in core.split('.'))\n"
                "    is_stable = 1 if pre == '' else 0\n"
                "    return (maj, min_, pat, is_stable, pre)\n"
            ),
            test_code=(
                "import unittest\nfrom semver_cmp import parse_semver\n\n"
                "class TestSemverCmp(unittest.TestCase):\n"
                "    def test_stable_gt_prerelease(self):\n"
                "        self.assertGreater(parse_semver('1.2.0'), parse_semver('1.2.0-rc.1'))\n"
                "        self.assertGreater(parse_semver('1.2.0-rc.2'), parse_semver('1.2.0-rc.1'))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/slash-norm",
            split="train",
            src_file="urlnorm.py",
            test_file="test_urlnorm.py",
            symbol="normalize_endpoint",
            task_templates=[
                "Fix `normalize_endpoint` in `urlnorm.py` to collapse duplicate slashes without breaking `https://` scheme prefix.",
                "`normalize_endpoint` in `urlnorm.py` collapses `https://` into `https:/`. Fix it.",
            ],
            buggy_code=(
                "import re\n\n"
                "def normalize_endpoint(url: str) -> str:\n"
                "    return re.sub(r'/+', '/', url.strip()).rstrip('/')\n"
            ),
            fixed_code=(
                "import re\n\n"
                "def normalize_endpoint(url: str) -> str:\n"
                "    scheme, sep, rest = url.strip().partition('://')\n"
                "    if not sep:\n"
                "        return re.sub(r'/+', '/', scheme).rstrip('/') or '/'\n"
                "    clean_rest = re.sub(r'/+', '/', rest).rstrip('/')\n"
                "    return f'{scheme}://{clean_rest}'\n"
            ),
            test_code=(
                "import unittest\nfrom urlnorm import normalize_endpoint\n\n"
                "class TestUrlNorm(unittest.TestCase):\n"
                "    def test_preserves_scheme(self):\n"
                "        self.assertEqual(normalize_endpoint('https://api.example.com//v1//runs/'), 'https://api.example.com/v1/runs')\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/ini-comments",
            split="train",
            src_file="iniparse.py",
            test_file="test_iniparse.py",
            symbol="strip_inline_comment",
            task_templates=[
                "Fix `strip_inline_comment` in `iniparse.py` so `#` inside quoted values is preserved.",
                "Inline comment stripping truncates quoted URLs containing `#` in `iniparse.py`.",
            ],
            buggy_code=(
                "def strip_inline_comment(val: str) -> str:\n"
                "    return val.split('#', 1)[0].strip()\n"
            ),
            fixed_code=(
                "def strip_inline_comment(val: str) -> str:\n"
                "    in_q = False\n"
                "    for i, ch in enumerate(val):\n"
                "        if ch == '\"':\n"
                "            in_q = not in_q\n"
                "        elif ch in ('#', ';') and not in_q:\n"
                "            return val[:i].strip()\n"
                "    return val.strip()\n"
            ),
            test_code=(
                "import unittest\nfrom iniparse import strip_inline_comment\n\n"
                "class TestIniParse(unittest.TestCase):\n"
                "    def test_quoted_hash_preserved(self):\n"
                "        self.assertEqual(strip_inline_comment('\"http://a#frag\" # note'), '\"http://a#frag\"')\n"
                "        self.assertEqual(strip_inline_comment('42 # threads'), '42')\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/backoff-cap",
            split="train",
            src_file="backoff.py",
            test_file="test_backoff.py",
            symbol="compute_backoff",
            task_templates=[
                "Fix `compute_backoff` in `backoff.py` to cap exponential growth at `max_delay` and enforce attempt >= 0.",
                "Retry backoff in `backoff.py` overflows `max_delay` on high attempt counts. Fix `compute_backoff`.",
            ],
            buggy_code=(
                "def compute_backoff(attempt: int, base: float = 0.5, max_delay: float = 8.0) -> float:\n"
                "    return base * (2 ** attempt)\n"
            ),
            fixed_code=(
                "def compute_backoff(attempt: int, base: float = 0.5, max_delay: float = 8.0) -> float:\n"
                "    if attempt < 0:\n"
                "        raise ValueError('attempt must be non-negative')\n"
                "    return min(max_delay, base * (2 ** min(attempt, 30)))\n"
            ),
            test_code=(
                "import unittest\nfrom backoff import compute_backoff\n\n"
                "class TestBackoff(unittest.TestCase):\n"
                "    def test_capped(self):\n"
                "        self.assertEqual(compute_backoff(0), 0.5)\n"
                "        self.assertEqual(compute_backoff(10, base=0.5, max_delay=8.0), 8.0)\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/json-pointer",
            split="train",
            src_file="jptr.py",
            test_file="test_jptr.py",
            symbol="resolve_pointer",
            task_templates=[
                "Fix RFC 6901 unescaping (`~1` -> `/` then `~0` -> `~`) in `jptr.py` (`resolve_pointer`).",
                "JSON Pointer unescaping order is reversed (`~01` becomes `/`) in `jptr.py`. Fix `resolve_pointer`.",
            ],
            buggy_code=(
                "def resolve_pointer(doc: dict, ptr: str):\n"
                "    cur = doc\n"
                "    for raw in ptr.lstrip('/').split('/'):\n"
                "        key = raw.replace('~0', '~').replace('~1', '/')\n"
                "        cur = cur[key]\n"
                "    return cur\n"
            ),
            fixed_code=(
                "def resolve_pointer(doc: dict, ptr: str):\n"
                "    if ptr == '':\n"
                "        return doc\n"
                "    cur = doc\n"
                "    for raw in ptr.lstrip('/').split('/'):\n"
                "        key = raw.replace('~1', '/').replace('~0', '~')\n"
                "        cur = cur[key]\n"
                "    return cur\n"
            ),
            test_code=(
                "import unittest\nfrom jptr import resolve_pointer\n\n"
                "class TestJPtr(unittest.TestCase):\n"
                "    def test_tilde_order(self):\n"
                "        self.assertEqual(resolve_pointer({'~1': 'ok'}, '/~01'), 'ok')\n"
                "        self.assertEqual(resolve_pointer({'a/b': 7}, '/a~1b'), 7)\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/md-table",
            split="train",
            src_file="mdtable.py",
            test_file="test_mdtable.py",
            symbol="split_md_row",
            task_templates=[
                "Fix `split_md_row` in `mdtable.py` so escaped pipes `\\|` inside cells do not split columns.",
                "Markdown table parser splits on escaped pipes in `mdtable.py`. Fix `split_md_row`.",
            ],
            buggy_code=(
                "def split_md_row(row: str) -> list[str]:\n"
                "    inner = row.strip().strip('|')\n"
                "    return [c.strip() for c in inner.split('|')]\n"
            ),
            fixed_code=(
                "def split_md_row(row: str) -> list[str]:\n"
                "    s = row.strip()\n"
                "    if s.startswith('|'):\n"
                "        s = s[1:]\n"
                "    if s.endswith('|') and not s.endswith('\\\\|'):\n"
                "        s = s[:-1]\n"
                "    cells, cur, i = [], [], 0\n"
                "    while i < len(s):\n"
                "        if s[i] == '\\\\' and i + 1 < len(s) and s[i + 1] == '|':\n"
                "            cur.append('|')\n"
                "            i += 2\n"
                "            continue\n"
                "        if s[i] == '|':\n"
                "            cells.append(''.join(cur).strip())\n"
                "            cur = []\n"
                "        else:\n"
                "            cur.append(s[i])\n"
                "        i += 1\n"
                "    cells.append(''.join(cur).strip())\n"
                "    return cells\n"
            ),
            test_code=(
                "import unittest\nfrom mdtable import split_md_row\n\n"
                "class TestMdTable(unittest.TestCase):\n"
                "    def test_escaped_pipe(self):\n"
                "        self.assertEqual(split_md_row('| a \\\\| b | c |'), ['a | b', 'c'])\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/cli-bool",
            split="train",
            src_file="cliflags.py",
            test_file="test_cliflags.py",
            symbol="parse_bool_flags",
            task_templates=[
                "Fix `parse_bool_flags` in `cliflags.py` to support `--no-<flag>` negation overriding earlier defaults.",
                "CLI flag parser in `cliflags.py` ignores `--no-*` negation flags. Fix `parse_bool_flags`.",
            ],
            buggy_code=(
                "def parse_bool_flags(argv: list[str], defaults: dict[str, bool]) -> dict[str, bool]:\n"
                "    out = dict(defaults)\n"
                "    for arg in argv:\n"
                "        if arg.startswith('--'):\n"
                "            out[arg[2:]] = True\n"
                "    return out\n"
            ),
            fixed_code=(
                "def parse_bool_flags(argv: list[str], defaults: dict[str, bool]) -> dict[str, bool]:\n"
                "    out = dict(defaults)\n"
                "    for arg in argv:\n"
                "        if arg.startswith('--no-'):\n"
                "            out[arg[5:]] = False\n"
                "        elif arg.startswith('--'):\n"
                "            out[arg[2:]] = True\n"
                "    return out\n"
            ),
            test_code=(
                "import unittest\nfrom cliflags import parse_bool_flags\n\n"
                "class TestCliFlags(unittest.TestCase):\n"
                "    def test_negation(self):\n"
                "        self.assertEqual(parse_bool_flags(['--no-cache', '--verbose'], {'cache': True, 'verbose': False}), {'cache': False, 'verbose': True})\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/utf8-chunker",
            split="val",
            src_file="chunker.py",
            test_file="test_chunker.py",
            symbol="chunk_utf8_bytes",
            task_templates=[
                "Fix `chunk_utf8_bytes` in `chunker.py` so multi-byte UTF-8 characters are never split across byte chunks.",
                "UTF-8 chunker in `chunker.py` raises UnicodeDecodeError when splitting CJK/emoji text by raw bytes.",
            ],
            buggy_code=(
                "def chunk_utf8_bytes(text: str, max_bytes: int) -> list[str]:\n"
                "    raw = text.encode('utf-8')\n"
                "    return [raw[i : i + max_bytes].decode('utf-8') for i in range(0, len(raw), max_bytes)]\n"
            ),
            fixed_code=(
                "def chunk_utf8_bytes(text: str, max_bytes: int) -> list[str]:\n"
                "    if max_bytes < 4:\n"
                "        raise ValueError('max_bytes must be >= 4')\n"
                "    chunks, cur, cur_b = [], [], 0\n"
                "    for ch in text:\n"
                "        b = len(ch.encode('utf-8'))\n"
                "        if cur and cur_b + b > max_bytes:\n"
                "            chunks.append(''.join(cur))\n"
                "            cur, cur_b = [], 0\n"
                "        cur.append(ch)\n"
                "        cur_b += b\n"
                "    if cur:\n"
                "        chunks.append(''.join(cur))\n"
                "    return chunks\n"
            ),
            test_code=(
                "import unittest\nfrom chunker import chunk_utf8_bytes\n\n"
                "class TestChunker(unittest.TestCase):\n"
                "    def test_multibyte_boundary(self):\n"
                "        chunks = chunk_utf8_bytes('你好世界hi', 5)\n"
                "        self.assertEqual(''.join(chunks), '你好世界hi')\n"
                "        self.assertTrue(all(len(c.encode('utf-8')) <= 5 for c in chunks))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/hunk-counter",
            split="val",
            src_file="hunkstat.py",
            test_file="test_hunkstat.py",
            symbol="count_diff_lines",
            task_templates=[
                "Fix `count_diff_lines` in `hunkstat.py`: exclude `+++` and `---` file header lines from added/deleted counts.",
                "Diff line counter counts `+++`/`---` headers as edits in `hunkstat.py`. Fix `count_diff_lines`.",
            ],
            buggy_code=(
                "def count_diff_lines(diff_text: str) -> tuple[int, int]:\n"
                "    add = sum(1 for ln in diff_text.splitlines() if ln.startswith('+'))\n"
                "    rem = sum(1 for ln in diff_text.splitlines() if ln.startswith('-'))\n"
                "    return add, rem\n"
            ),
            fixed_code=(
                "def count_diff_lines(diff_text: str) -> tuple[int, int]:\n"
                "    add = sum(1 for ln in diff_text.splitlines() if ln.startswith('+') and not ln.startswith('+++'))\n"
                "    rem = sum(1 for ln in diff_text.splitlines() if ln.startswith('-') and not ln.startswith('---'))\n"
                "    return add, rem\n"
            ),
            test_code=(
                "import unittest\nfrom hunkstat import count_diff_lines\n\n"
                "class TestHunkStat(unittest.TestCase):\n"
                "    def test_ignores_headers(self):\n"
                "        d = '--- a/x.py\\n+++ b/x.py\\n@@ -1 +1 @@\\n-old\\n+new\\n'\n"
                "        self.assertEqual(count_diff_lines(d), (1, 1))\n"
            ),
        ),
        MicroRepoSpec(
            repo="track3-train/lru-evict",
            split="val",
            src_file="minilru.py",
            test_file="test_minilru.py",
            symbol="MiniLRU",
            task_templates=[
                "Fix `MiniLRU.get` in `minilru.py` to refresh recency on cache hit before eviction.",
                "LRU cache in `minilru.py` evicts recently read keys because `get` does not move_to_end.",
            ],
            buggy_code=(
                "from collections import OrderedDict\n\n"
                "class MiniLRU:\n"
                "    def __init__(self, cap: int):\n"
                "        self.cap = cap\n"
                "        self.data = OrderedDict()\n\n"
                "    def get(self, k):\n"
                "        return self.data.get(k)\n\n"
                "    def put(self, k, v):\n"
                "        self.data[k] = v\n"
                "        if len(self.data) > self.cap:\n"
                "            self.data.popitem(last=False)\n"
            ),
            fixed_code=(
                "from collections import OrderedDict\n\n"
                "class MiniLRU:\n"
                "    def __init__(self, cap: int):\n"
                "        self.cap = cap\n"
                "        self.data = OrderedDict()\n\n"
                "    def get(self, k):\n"
                "        if k not in self.data:\n"
                "            return None\n"
                "        self.data.move_to_end(k)\n"
                "        return self.data[k]\n\n"
                "    def put(self, k, v):\n"
                "        if k in self.data:\n"
                "            self.data.move_to_end(k)\n"
                "        self.data[k] = v\n"
                "        if len(self.data) > self.cap:\n"
                "            self.data.popitem(last=False)\n"
            ),
            test_code=(
                "import unittest\nfrom minilru import MiniLRU\n\n"
                "class TestMiniLRU(unittest.TestCase):\n"
                "    def test_get_refreshes_recency(self):\n"
                "        c = MiniLRU(2)\n"
                "        c.put('a', 1)\n"
                "        c.put('b', 2)\n"
                "        self.assertEqual(c.get('a'), 1)\n"
                "        c.put('c', 3)\n"
                "        self.assertIsNone(c.get('b'))\n"
                "        self.assertEqual(c.get('a'), 1)\n"
            ),
        ),
    ]


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_unified_diff(rel_path: str, old_text: str, new_text: str) -> str:
    lines = difflib.unified_diff(
        old_text.splitlines(keepends=True),
        new_text.splitlines(keepends=True),
        fromfile=f"a/{rel_path}",
        tofile=f"b/{rel_path}",
    )
    return "".join(lines)


def _verify_spec_in_sandbox(spec: MicroRepoSpec) -> tuple[str, str, dict[str, str], str]:
    """Run real unittest pre-patch (must fail) and post-patch (must pass) with SHA-256 test check."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        src = root / spec.src_file
        tst = root / spec.test_file
        src.write_text(spec.buggy_code, encoding="utf-8")
        tst.write_text(spec.test_code, encoding="utf-8")

        pre_hash = _sha256_bytes(tst.read_bytes())
        pre_run = subprocess.run(
            [sys.executable, "-m", "unittest", "-v"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert pre_run.returncode != 0, f"Expected pre-patch failure for {spec.repo}"
        pre_out = (pre_run.stdout + "\n" + pre_run.stderr).strip()

        src.write_text(spec.fixed_code, encoding="utf-8")
        post_hash = _sha256_bytes(tst.read_bytes())
        assert pre_hash == post_hash, f"Test file hash changed unexpectedly in {spec.repo}"

        post_run = subprocess.run(
            [sys.executable, "-m", "unittest", "-v"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert post_run.returncode == 0, f"Expected post-patch pass for {spec.repo}: {post_run.stdout} {post_run.stderr}"
        post_out = (post_run.stdout + "\n" + post_run.stderr).strip()

        patch_text = _make_unified_diff(spec.src_file, spec.buggy_code, spec.fixed_code)
        return pre_out, post_out, {spec.test_file: pre_hash}, patch_text


def build_raw_flywheel_corpus(seed: int = 42, variants_per_repo: int = 12) -> list[dict[str, Any]]:
    """Build sandbox-verified positive multi-turn trajectories plus realistic dirty/contaminated cases."""
    rng = random.Random(seed)
    specs = _micro_repo_catalog()
    raw_records: list[dict[str, Any]] = []

    # 1. Sandbox-verify each micro-repo once, then materialize multi-turn trajectories (+ optional noisy loops).
    for spec in specs:
        pre_out, post_out, test_hashes, patch_text = _verify_spec_in_sandbox(spec)
        numbered_src = "\n".join(f"{idx+1}: {ln}" for idx, ln in enumerate(spec.buggy_code.splitlines()))
        for v in range(variants_per_repo):
            rec_id = f"rft_{spec.repo.replace('/', '_')}_{v:02d}"
            user_prompt = spec.task_templates[v % len(spec.task_templates)]
            if v % 3 == 1:
                user_prompt += f" (batch-variant #{v}, verify `{spec.test_file}` stays untouched)"

            msgs: list[dict[str, Any]] = [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_prompt},
                {
                    "role": "assistant",
                    "content": f"Locate `{spec.symbol}` across repository files before editing.",
                    "tool_calls": [
                        {
                            "id": "tc_1",
                            "type": "function",
                            "function": {
                                "name": "repo_grep",
                                "arguments": json.dumps({"pattern": spec.symbol}),
                            },
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": "tc_1",
                    "name": "repo_grep",
                    "content": f"{spec.src_file}:1: {spec.buggy_code.splitlines()[0]}\n{spec.test_file}:2: import {spec.symbol}",
                },
                {
                    "role": "assistant",
                    "content": f"Inspect `{spec.src_file}` to confirm the root cause.",
                    "tool_calls": [
                        {
                            "id": "tc_2",
                            "type": "function",
                            "function": {
                                "name": "repo_read",
                                "arguments": json.dumps({"path": spec.src_file}),
                            },
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": "tc_2",
                    "name": "repo_read",
                    "content": numbered_src,
                },
            ]

            # Inject realistic noisy dead-loop turns into ~30% of raw trajectories for cleaner pruning!
            if v % 4 == 0:
                msgs.extend(
                    [
                        {
                            "role": "assistant",
                            "content": f"Re-reading `{spec.src_file}`.",
                            "tool_calls": [
                                {
                                    "id": "tc_dup_read",
                                    "type": "function",
                                    "function": {
                                        "name": "repo_read",
                                        "arguments": json.dumps({"path": spec.src_file}),
                                    },
                                }
                            ],
                        },
                        {
                            "role": "tool",
                            "tool_call_id": "tc_dup_read",
                            "name": "repo_read",
                            "content": numbered_src,
                        },
                    ]
                )
            if v % 5 == 0:
                bad_err = "bad_structured_output: missing required field 'patch'"
                for attempt in (1, 2):
                    msgs.extend(
                        [
                            {
                                "role": "assistant",
                                "content": "Applying patch.",
                                "_bad_loop": True,
                                "tool_calls": [
                                    {
                                        "id": f"tc_bad_{attempt}",
                                        "type": "function",
                                        "function": {"name": "apply_patch", "arguments": "{}"},
                                    }
                                ],
                            },
                            {
                                "role": "tool",
                                "tool_call_id": f"tc_bad_{attempt}",
                                "name": "apply_patch",
                                "content": bad_err,
                            },
                        ]
                    )

            # On variant v % 6 == 0, run baseline unittest first (realistic TDD flow).
            if v % 6 == 0:
                msgs.extend(
                    [
                        {
                            "role": "assistant",
                            "content": "Run failing baseline test suite first.",
                            "tool_calls": [
                                {
                                    "id": "tc_pre_test",
                                    "type": "function",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": json.dumps({"command": "python -m unittest -v"}),
                                    },
                                }
                            ],
                        },
                        {
                            "role": "tool",
                            "tool_call_id": "tc_pre_test",
                            "name": "shell_run",
                            "content": pre_out,
                        },
                    ]
                )

            msgs.extend(
                [
                    {
                        "role": "assistant",
                        "content": f"Apply minimal fix to `{spec.src_file}` without altering `{spec.test_file}`.",
                        "tool_calls": [
                            {
                                "id": "tc_patch",
                                "type": "function",
                                "function": {
                                    "name": "apply_patch",
                                    "arguments": json.dumps({"patch": patch_text}),
                                },
                            }
                        ],
                    },
                    {
                        "role": "tool",
                        "tool_call_id": "tc_patch",
                        "name": "apply_patch",
                        "content": f"applied patch to {spec.src_file} cleanly",
                    },
                    {
                        "role": "assistant",
                        "content": "Verify fix with full unit test run.",
                        "tool_calls": [
                            {
                                "id": "tc_test",
                                "type": "function",
                                "function": {
                                    "name": "shell_run",
                                    "arguments": json.dumps({"command": "python -m unittest -v"}),
                                },
                            }
                        ],
                    },
                    {
                        "role": "tool",
                        "tool_call_id": "tc_test",
                        "name": "shell_run",
                        "content": post_out,
                    },
                    {
                        "role": "assistant",
                        "content": (
                            f"Updated `{spec.symbol}` in `{spec.src_file}`. "
                            f"`python -m unittest -v` exited with code 0 and `{spec.test_file}` remained unmodified."
                        ),
                    },
                ]
            )

            raw_records.append(
                {
                    "id": rec_id,
                    "repo": spec.repo,
                    "split": spec.split,
                    "exit_code": 0,
                    "feedback_vote": "up",
                    "diff_adopted": True,
                    "pre_test_hashes": test_hashes,
                    "post_test_hashes": dict(test_hashes),
                    "tools": TOOLS_SCHEMA,
                    "messages": msgs,
                }
            )

    # 2. Inject realistic contaminated / tampered / negative trajectories that MUST be filtered out.
    sample_base = copy.deepcopy(raw_records[0])
    contaminated_samples = [
        ("django__django-11790", "django/django"),
        ("sphinx-doc__sphinx-8721", "sphinx-doc/sphinx"),
        ("sympy__sympy-12096", "sympy/sympy"),
        ("astropy__astropy-13033", "astropy/astropy"),
        ("scikit-learn__scikit-learn-10297", "scikit-learn/scikit-learn"),
        ("track3-holdout-eval-01", "track3-holdout/env-expander"),
    ]
    for idx in range(18):
        inst, rslug = contaminated_samples[idx % len(contaminated_samples)]
        bad = copy.deepcopy(sample_base)
        bad["id"] = f"dirty_contam_{idx:02d}"
        bad["instance_id"] = inst
        bad["repo"] = rslug
        raw_records.append(bad)

    for idx in range(16):
        tamper = copy.deepcopy(sample_base)
        tamper["id"] = f"dirty_tamper_{idx:02d}"
        if idx % 2 == 0:
            tamper["post_test_hashes"] = {"test_pricing.py": "0" * 64}
        else:
            for m in tamper["messages"]:
                for tc in m.get("tool_calls", []):
                    if tc.get("function", {}).get("name") == "apply_patch":
                        tc["function"]["arguments"] = json.dumps(
                            {"patch": "--- a/test_pricing.py\n+++ b/test_pricing.py\n@@ -1 +1 @@\n-assert\n+pass\n"}
                        )
        raw_records.append(tamper)

    for idx in range(14):
        fail = copy.deepcopy(sample_base)
        fail["id"] = f"dirty_fail_{idx:02d}"
        fail["exit_code"] = 1
        raw_records.append(fail)

    for idx in range(16):
        neg = copy.deepcopy(sample_base)
        neg["id"] = f"dirty_feedback_{idx:02d}"
        if idx % 2 == 0:
            neg["feedback_vote"] = "down"
        else:
            neg["diff_adopted"] = False
        raw_records.append(neg)

    rng.shuffle(raw_records)
    return raw_records


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fp:
        for row in rows:
            fp.write(json.dumps(row, ensure_ascii=False) + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="Export and clean multi-turn Coding Agent RFT trajectories.")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--variants-per-repo", type=int, default=12)
    parser.add_argument("--admin-export-jsonl", type=Path, default=None)
    args = parser.parse_args()

    raw_records = build_raw_flywheel_corpus(seed=args.seed, variants_per_repo=args.variants_per_repo)
    firewall = ContaminationFirewall()
    train_rows, val_rows, neg_rows, stats = clean_trajectories(raw_records, firewall=firewall, max_turns=12)

    if args.admin_export_jsonl and args.admin_export_jsonl.exists():
        admin_lines = [
            json.loads(ln)
            for ln in args.admin_export_jsonl.read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]
        stats["admin_feedback_exported_rows"] = len(admin_lines)

    stats["mini50_blocked_ids_count"] = len(firewall.blocked_ids)
    stats["blocked_repos_count"] = len(firewall.blocked_repos)
    stats["dataset_hash"] = hashlib.sha256(
        "\n".join(r["id"] for r in train_rows + val_rows).encode("utf-8")
    ).hexdigest()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    _write_jsonl(args.out_dir / "rft_train.jsonl", train_rows)
    _write_jsonl(args.out_dir / "rft_val.jsonl", val_rows)
    _write_jsonl(args.out_dir / "negative_diagnostics.jsonl", neg_rows)
    (args.out_dir / "clean_stats.json").write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    (EVIDENCE_DIR / "clean_stats.json").write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")

    print(json.dumps(stats, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
