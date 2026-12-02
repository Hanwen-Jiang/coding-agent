"""Unit tests for Track 3 trajectory cleaner, contamination firewall, and loop pruning."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from export_rft_trajectories import (
    DEFAULT_INIT50_PATH,
    DEFAULT_MINI50_PATH,
    TOOLS_SCHEMA,
    ContaminationFirewall,
    clean_trajectories,
    prune_dead_loops,
    verify_test_hashes,
)


def _valid_record(rec_id: str = "clean_1", repo: str = "track3-train/sample-repo") -> dict:
    return {
        "id": rec_id,
        "repo": repo,
        "split": "train",
        "exit_code": 0,
        "feedback_vote": "up",
        "diff_adopted": True,
        "pre_test_hashes": {"test_app.py": "abc123"},
        "post_test_hashes": {"test_app.py": "abc123"},
        "tools": TOOLS_SCHEMA,
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "fix app.py"},
            {
                "role": "assistant",
                "content": "Read app.py",
                "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "repo_read", "arguments": '{"path": "app.py"}'}}
                ],
            },
            {"role": "tool", "tool_call_id": "c1", "name": "repo_read", "content": "def f(): return 1"},
            {
                "role": "assistant",
                "content": "Patch app.py",
                "tool_calls": [
                    {
                        "id": "c2",
                        "type": "function",
                        "function": {
                            "name": "apply_patch",
                            "arguments": json.dumps({"patch": "--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-def f(): return 1\n+def f(): return 2\n"}),
                        },
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "c2", "name": "apply_patch", "content": "applied"},
            {"role": "assistant", "content": "Done."},
        ],
    }


def test_contamination_firewall_blocks_mini50_and_init50_and_holdout() -> None:
    fw = ContaminationFirewall()
    assert DEFAULT_MINI50_PATH.exists(), "mini50.ids must exist in sibling agent-runtime repo"
    assert DEFAULT_INIT50_PATH.exists(), "init-50.ids must exist in sibling agent-runtime repo"
    assert len(fw.blocked_ids) >= 90

    # Exact mini50 & init-50 instance IDs blocked
    for inst in ("django__django-11790", "sphinx-doc__sphinx-8721", "sympy__sympy-12096", "pallets__flask-5014"):
        blocked, reason = fw.check({"instance_id": inst, "repo": "unrelated/fork"})
        assert blocked, f"Expected {inst} to be blocked"
        assert "blocked_" in reason

    # Same source repo blocked even with a brand-new synthetic instance ID
    for repo in ("django/django", "matplotlib/matplotlib", "sphinx-doc/sphinx", "track3-holdout/env-expander"):
        blocked, _ = fw.check({"instance_id": "brand_new_synthetic_999", "repo": repo})
        assert blocked, f"Expected repo {repo} to be blocked"

    # Isolated train repo passes cleanly
    blocked, reason = fw.check({"instance_id": "rft_01", "repo": "track3-train/decimal-pricing"})
    assert not blocked and reason == ""


def test_anti_tamper_rejects_test_hash_mismatch_and_test_file_patches() -> None:
    rec_hash_changed = _valid_record("tamper_hash")
    rec_hash_changed["post_test_hashes"] = {"test_app.py": "deadbeef"}
    ok, reason = verify_test_hashes(rec_hash_changed)
    assert not ok and reason == "test_hash_mismatch"

    rec_patch_tests = _valid_record("tamper_patch")
    rec_patch_tests["messages"][4]["tool_calls"][0]["function"]["arguments"] = json.dumps(
        {"patch": "--- a/tests/test_app.py\n+++ b/tests/test_app.py\n@@ -1 +1 @@\n-fail\n+pass\n"}
    )
    ok2, reason2 = verify_test_hashes(rec_patch_tests)
    assert not ok2 and "patch_touches_test_file" in reason2


def test_dead_loop_pruning_removes_duplicate_reads_and_bad_retries() -> None:
    rec = _valid_record("noisy")
    noisy_msgs = copy.deepcopy(rec["messages"])
    # Insert duplicate repo_read + 2 repeated bad_structured_output loops + hallucinated <tool_response>
    noisy_msgs.insert(
        4,
        {
            "role": "assistant",
            "content": "Read app.py again",
            "tool_calls": [
                {"id": "c_dup", "type": "function", "function": {"name": "repo_read", "arguments": '{"path":"app.py"}'}}
            ],
        },
    )
    noisy_msgs.insert(5, {"role": "tool", "tool_call_id": "c_dup", "name": "repo_read", "content": "def f(): return 1"})
    noisy_msgs.insert(
        6,
        {
            "role": "assistant",
            "content": "bad1",
            "_bad_loop": True,
            "tool_calls": [{"id": "b1", "type": "function", "function": {"name": "apply_patch", "arguments": "{}"}}],
        },
    )
    noisy_msgs.insert(7, {"role": "tool", "tool_call_id": "b1", "name": "apply_patch", "content": "bad_structured_output"})
    noisy_msgs.insert(
        8,
        {
            "role": "assistant",
            "content": "bad2",
            "_bad_loop": True,
            "tool_calls": [{"id": "b2", "type": "function", "function": {"name": "apply_patch", "arguments": "{}"}}],
        },
    )
    noisy_msgs.insert(9, {"role": "tool", "tool_call_id": "b2", "name": "apply_patch", "content": "bad_structured_output"})
    noisy_msgs.insert(10, {"role": "assistant", "content": "<tool_response>\nfake pass\n</tool_response>"})

    cleaned, pruned = prune_dead_loops(noisy_msgs, max_turns=16)
    assert pruned >= 6
    # Duplicate repo_read + ALL bad_structured_output loops + hallucinated <tool_response> must be gone.
    read_calls = [
        m for m in cleaned if m.get("role") == "assistant" and any(tc["function"]["name"] == "repo_read" for tc in m.get("tool_calls", []))
    ]
    assert len(read_calls) == 1
    assert not any("bad_structured_output" in str(m.get("content", "")) for m in cleaned)
    assert not any("<tool_response>" in str(m.get("content", "")) for m in cleaned if m.get("role") == "assistant")

    # Strict turn cap trimming must drop whole units and never orphan a tool response.
    capped, cap_pruned = prune_dead_loops(noisy_msgs, max_turns=6)
    assert cap_pruned >= 6
    for idx_m, m in enumerate(capped):
        if m.get("role") == "tool":
            assert idx_m > 0 and (
                (capped[idx_m - 1].get("role") == "assistant" and capped[idx_m - 1].get("tool_calls"))
                or capped[idx_m - 1].get("role") == "tool"
            )


def test_clean_trajectories_end_to_end_gates() -> None:
    clean = _valid_record("good_1")
    contam = _valid_record("contam_1", repo="django/django")
    contam["instance_id"] = "django__django-11790"
    tamper = _valid_record("tamper_1")
    tamper["post_test_hashes"] = {"test_app.py": "changed"}
    down = _valid_record("down_1")
    down["feedback_vote"] = "down"
    failed = _valid_record("fail_1")
    failed["exit_code"] = 1

    train, val, negs, stats = clean_trajectories([clean, contam, tamper, down, failed])
    assert stats["raw_count"] == 5
    assert stats["rejected_contamination"] == 1
    assert stats["rejected_test_tamper"] == 1
    assert stats["rejected_negative_feedback"] == 1
    assert stats["rejected_failed_outcome"] == 1
    assert stats["final_kept_count"] == 1
    assert len(train) == 1 and len(val) == 0 and len(negs) == 3
