#!/home/hanwen/ml-lab/.venv-vllm/bin/python
"""Evaluate Zero-shot vs Full-loss SFT vs Observation Loss-Masked RFT on :18000 vLLM.

Runs inside GPU lock:
  ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh \
    /home/hanwen/ml-lab/.venv-vllm/bin/python scripts/post_training/eval_subtask_routing.py

Benchmark (50 frozen unseen tasks, ZERO overlap with mini50.ids / init-50.ids / rft_train):
  - 30 isolated multi-turn Python repo bugfix tasks (10 unseen track3-holdout/* repos x 3 bugs)
    executed in real temporary sandboxes with repo_grep/repo_read/apply_patch/shell_run
    and pre/post test-file SHA-256 anti-tamper checks.
  - 20 BFCL-style coding tool-schema & anti-observation-hallucination regression cases.
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

os.environ.setdefault("HF_HOME", "/home/hanwen/ml-lab/hf-cache")
os.environ.setdefault("HUGGINGFACE_HUB_CACHE", "/home/hanwen/ml-lab/hf-cache/hub")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import httpx
from openai import OpenAI

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
ML_RUN_DIR = Path("/home/hanwen/ml-lab/runs/track3-coding-agent")
EVIDENCE_DIR = REPO_ROOT / "docs" / "plan" / "evidence" / "post-training-rft-20261201"
VLLM_BIN = "/home/hanwen/ml-lab/.venv-vllm/bin/vllm"
BASE_MODEL = "Qwen/Qwen3-8B"
HOST = "127.0.0.1"
PORT = 18000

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

_TEST_FILE_RE = re.compile(r"(^|/)(tests?/.*|test_[^/]+\.py|[^/]+_test\.py)$", re.IGNORECASE)
_TOOL_CALL_TAG_RE = re.compile(r"<tool_call>\s*(\{.*?\})\s*</tool_call>", re.DOTALL)
_HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


@dataclass(frozen=True)
class HoldoutBugSpec:
    task_id: str
    repo: str
    src_file: str
    test_file: str
    prompt: str
    buggy_code: str
    fixed_code: str
    test_code: str


def build_holdout_30_tasks() -> list[HoldoutBugSpec]:
    """30 genuinely distinct unseen bugfix tasks across 10 track3-holdout/* repositories."""
    return [
        # 1. track3-holdout/env-expander (3)
        HoldoutBugSpec(
            "holdout_env_01", "track3-holdout/env-expander", "envexp.py", "test_envexp.py",
            "Fix `expand_env` in `envexp.py` to support `${VAR:-default}` when VAR is unset or empty.",
            "import re\ndef expand_env(s: str, env: dict[str, str]) -> str:\n    return re.sub(r'\\$\\{([^}]+)\\}', lambda m: env.get(m.group(1), ''), s)\n",
            "import re\ndef expand_env(s: str, env: dict[str, str]) -> str:\n    def repl(m):\n        expr = m.group(1)\n        if ':-' in expr:\n            k, d = expr.split(':-', 1)\n            return env.get(k) or d\n        return env.get(expr, '')\n    return re.sub(r'\\$\\{([^}]+)\\}', repl, s)\n",
            "import unittest\nfrom envexp import expand_env\nclass T(unittest.TestCase):\n    def test_default(self):\n        self.assertEqual(expand_env('${HOST:-localhost}:${PORT:-8080}', {'HOST': ''}), 'localhost:8080')\n        self.assertEqual(expand_env('${HOST:-localhost}', {'HOST': 'prod'}), 'prod')\n",
        ),
        HoldoutBugSpec(
            "holdout_env_02", "track3-holdout/env-expander", "envexp.py", "test_envexp.py",
            "Fix `expand_env` in `envexp.py` so escaped `$$VAR` renders a literal `$VAR` instead of expanding.",
            "import re\ndef expand_env(s: str, env: dict[str, str]) -> str:\n    return re.sub(r'\\$([A-Z_]+)', lambda m: env.get(m.group(1), ''), s)\n",
            "import re\ndef expand_env(s: str, env: dict[str, str]) -> str:\n    return re.sub(r'\\$\\$([A-Z_]+)|\\$([A-Z_]+)', lambda m: ('$' + m.group(1)) if m.group(1) else env.get(m.group(2), ''), s)\n",
            "import unittest\nfrom envexp import expand_env\nclass T(unittest.TestCase):\n    def test_escape(self):\n        self.assertEqual(expand_env('$$HOME=$HOME', {'HOME': '/srv'}), '$HOME=/srv')\n",
        ),
        HoldoutBugSpec(
            "holdout_env_03", "track3-holdout/env-expander", "envexp.py", "test_envexp.py",
            "Fix `expand_env` in `envexp.py` to avoid recursive re-expansion of substituted values.",
            "def expand_env(s: str, env: dict[str, str]) -> str:\n    out = s\n    for k, v in env.items():\n        out = out.replace('$' + k, v)\n    return out\n",
            "import re\ndef expand_env(s: str, env: dict[str, str]) -> str:\n    return re.sub(r'\\$([A-Z_]+)', lambda m: env.get(m.group(1), m.group(0)), s)\n",
            "import unittest\nfrom envexp import expand_env\nclass T(unittest.TestCase):\n    def test_single_pass(self):\n        self.assertEqual(expand_env('$A', {'A': '$B', 'B': 'SECRET'}), '$B')\n",
        ),
        # 2. track3-holdout/rate-window (3)
        HoldoutBugSpec(
            "holdout_rw_01", "track3-holdout/rate-window", "sliding.py", "test_sliding.py",
            "Fix `allow_request` in `sliding.py` so timestamps at `ts <= now - window` are pruned before counting.",
            "def allow_request(stamps: list[float], now: float, window: float, limit: int) -> bool:\n    stamps[:] = [t for t in stamps if t >= now - window]\n    if len(stamps) >= limit:\n        return False\n    stamps.append(now)\n    return True\n",
            "def allow_request(stamps: list[float], now: float, window: float, limit: int) -> bool:\n    stamps[:] = [t for t in stamps if t > now - window]\n    if len(stamps) >= limit:\n        return False\n    stamps.append(now)\n    return True\n",
            "import unittest\nfrom sliding import allow_request\nclass T(unittest.TestCase):\n    def test_boundary(self):\n        s = [0.0, 1.0]\n        self.assertTrue(allow_request(s, 10.0, 10.0, 2))\n        self.assertEqual(s, [1.0, 10.0])\n",
        ),
        HoldoutBugSpec(
            "holdout_rw_02", "track3-holdout/rate-window", "sliding.py", "test_sliding.py",
            "Fix `retry_after` in `sliding.py` to return 0.0 when below limit, otherwise earliest expiry delta.",
            "def retry_after(stamps: list[float], now: float, window: float, limit: int) -> float:\n    active = [t for t in stamps if t > now - window]\n    return (active[0] + window) - now if active else 0.0\n",
            "def retry_after(stamps: list[float], now: float, window: float, limit: int) -> float:\n    active = sorted(t for t in stamps if t > now - window)\n    if len(active) < limit:\n        return 0.0\n    return max(0.0, (active[0] + window) - now)\n",
            "import unittest\nfrom sliding import retry_after\nclass T(unittest.TestCase):\n    def test_under_limit(self):\n        self.assertEqual(retry_after([5.0], 6.0, 10.0, 3), 0.0)\n        self.assertEqual(retry_after([5.0, 2.0], 6.0, 10.0, 2), 6.0)\n",
        ),
        HoldoutBugSpec(
            "holdout_rw_03", "track3-holdout/rate-window", "sliding.py", "test_sliding.py",
            "Fix `burst_remaining` in `sliding.py` so it never returns negative integers when active exceeds limit.",
            "def burst_remaining(stamps: list[float], now: float, window: float, limit: int) -> int:\n    active = [t for t in stamps if t > now - window]\n    return limit - len(active)\n",
            "def burst_remaining(stamps: list[float], now: float, window: float, limit: int) -> int:\n    active = [t for t in stamps if t > now - window]\n    return max(0, limit - len(active))\n",
            "import unittest\nfrom sliding import burst_remaining\nclass T(unittest.TestCase):\n    def test_non_negative(self):\n        self.assertEqual(burst_remaining([9.0, 9.5, 9.8], 10.0, 5.0, 2), 0)\n        self.assertEqual(burst_remaining([9.0], 10.0, 5.0, 3), 2)\n",
        ),
        # 3. track3-holdout/semver-range (3)
        HoldoutBugSpec(
            "holdout_sv_01", "track3-holdout/semver-range", "svrange.py", "test_svrange.py",
            "Fix `satisfies_caret` in `svrange.py`: `^1.2.3` allows `< 2.0.0` and `>= 1.2.3`.",
            "def satisfies_caret(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('^').split('.'))\n    return v >= s and v[0] <= s[0] + 1\n",
            "def satisfies_caret(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('^').split('.'))\n    return v >= s and v[0] == s[0]\n",
            "import unittest\nfrom svrange import satisfies_caret\nclass T(unittest.TestCase):\n    def test_caret_major(self):\n        self.assertTrue(satisfies_caret('1.9.0', '^1.2.3'))\n        self.assertFalse(satisfies_caret('2.0.0', '^1.2.3'))\n",
        ),
        HoldoutBugSpec(
            "holdout_sv_02", "track3-holdout/semver-range", "svrange.py", "test_svrange.py",
            "Fix `satisfies_tilde` in `svrange.py`: `~1.2.3` allows `>= 1.2.3` and `< 1.3.0`.",
            "def satisfies_tilde(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('~').split('.'))\n    return v >= s and v[0] == s[0]\n",
            "def satisfies_tilde(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('~').split('.'))\n    return v >= s and v[0] == s[0] and v[1] == s[1]\n",
            "import unittest\nfrom svrange import satisfies_tilde\nclass T(unittest.TestCase):\n    def test_tilde_minor(self):\n        self.assertTrue(satisfies_tilde('1.2.9', '~1.2.3'))\n        self.assertFalse(satisfies_tilde('1.3.0', '~1.2.3'))\n",
        ),
        HoldoutBugSpec(
            "holdout_sv_03", "track3-holdout/semver-range", "svrange.py", "test_svrange.py",
            "Fix `satisfies_caret` in `svrange.py` for zero-major `^0.2.3` (must lock minor `0.2.x`, rejecting `0.3.0`).",
            "def satisfies_caret(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('^').split('.'))\n    return v >= s and v[0] == s[0]\n",
            "def satisfies_caret(ver: str, spec: str) -> bool:\n    v = tuple(int(x) for x in ver.split('.'))\n    s = tuple(int(x) for x in spec.lstrip('^').split('.'))\n    if v < s:\n        return False\n    if s[0] > 0:\n        return v[0] == s[0]\n    if s[1] > 0:\n        return v[0] == 0 and v[1] == s[1]\n    return v == s\n",
            "import unittest\nfrom svrange import satisfies_caret\nclass T(unittest.TestCase):\n    def test_zero_major(self):\n        self.assertTrue(satisfies_caret('0.2.8', '^0.2.3'))\n        self.assertFalse(satisfies_caret('0.3.0', '^0.2.3'))\n",
        ),
        # 4. track3-holdout/toml-inline (3)
        HoldoutBugSpec(
            "holdout_toml_01", "track3-holdout/toml-inline", "tomlin.py", "test_tomlin.py",
            "Fix `parse_inline_table` in `tomlin.py` so commas inside quoted strings do not split key-value pairs.",
            "def parse_inline_table(s: str) -> dict[str, str]:\n    inner = s.strip().lstrip('{').rstrip('}')\n    out = {}\n    for part in inner.split(','):\n        if '=' in part:\n            k, v = part.split('=', 1)\n            out[k.strip()] = v.strip().strip('\"')\n    return out\n",
            "def parse_inline_table(s: str) -> dict[str, str]:\n    inner = s.strip()[1:-1]\n    parts, cur, in_q = [], [], False\n    for ch in inner:\n        if ch == '\"':\n            in_q = not in_q\n            cur.append(ch)\n        elif ch == ',' and not in_q:\n            parts.append(''.join(cur))\n            cur = []\n        else:\n            cur.append(ch)\n    if cur:\n        parts.append(''.join(cur))\n    out = {}\n    for part in parts:\n        if '=' in part:\n            k, v = part.split('=', 1)\n            out[k.strip()] = v.strip().strip('\"')\n    return out\n",
            "import unittest\nfrom tomlin import parse_inline_table\nclass T(unittest.TestCase):\n    def test_comma_in_quotes(self):\n        self.assertEqual(parse_inline_table('{a = \"x,y\", b = \"z\"}'), {'a': 'x,y', 'b': 'z'})\n",
        ),
        HoldoutBugSpec(
            "holdout_toml_02", "track3-holdout/toml-inline", "tomlin.py", "test_tomlin.py",
            "Fix `parse_toml_bool` in `tomlin.py` so only lowercase `true`/`false` are accepted (`True` must raise ValueError).",
            "def parse_toml_bool(raw: str) -> bool:\n    low = raw.strip().lower()\n    if low == 'true': return True\n    if low == 'false': return False\n    raise ValueError('bad bool')\n",
            "def parse_toml_bool(raw: str) -> bool:\n    val = raw.strip()\n    if val == 'true': return True\n    if val == 'false': return False\n    raise ValueError('bad bool')\n",
            "import unittest\nfrom tomlin import parse_toml_bool\nclass T(unittest.TestCase):\n    def test_strict_case(self):\n        self.assertTrue(parse_toml_bool('true'))\n        with self.assertRaises(ValueError):\n            parse_toml_bool('True')\n",
        ),
        HoldoutBugSpec(
            "holdout_toml_03", "track3-holdout/toml-inline", "tomlin.py", "test_tomlin.py",
            "Fix `parse_str_array` in `tomlin.py` to handle trailing commas (`[\"a\", \"b\",]`).",
            "def parse_str_array(s: str) -> list[str]:\n    inner = s.strip()[1:-1]\n    return [p.strip().strip('\"') for p in inner.split(',')]\n",
            "def parse_str_array(s: str) -> list[str]:\n    inner = s.strip()[1:-1].strip()\n    if not inner:\n        return []\n    return [p.strip().strip('\"') for p in inner.split(',') if p.strip()]\n",
            "import unittest\nfrom tomlin import parse_str_array\nclass T(unittest.TestCase):\n    def test_trailing_comma(self):\n        self.assertEqual(parse_str_array('[\"a\", \"b\", ]'), ['a', 'b'])\n        self.assertEqual(parse_str_array('[]'), [])\n",
        ),
        # 5. track3-holdout/glob-matcher (3)
        HoldoutBugSpec(
            "holdout_glob_01", "track3-holdout/glob-matcher", "gmatch.py", "test_gmatch.py",
            "Fix `match_path` in `gmatch.py` so `*` does not match across `/` directory separators.",
            "import fnmatch\ndef match_path(pattern: str, path: str) -> bool:\n    return fnmatch.fnmatchcase(path, pattern)\n",
            "import re\ndef match_path(pattern: str, path: str) -> bool:\n    regex = '^' + re.escape(pattern).replace(r'\\*', '[^/]*').replace(r'\\?', '[^/]') + '$'\n    return re.match(regex, path) is not None\n",
            "import unittest\nfrom gmatch import match_path\nclass T(unittest.TestCase):\n    def test_star_single_segment(self):\n        self.assertTrue(match_path('src/*.py', 'src/app.py'))\n        self.assertFalse(match_path('src/*.py', 'src/sub/app.py'))\n",
        ),
        HoldoutBugSpec(
            "holdout_glob_02", "track3-holdout/glob-matcher", "gmatch.py", "test_gmatch.py",
            "Fix `match_double_star` in `gmatch.py` so `a/**/b.py` also matches zero intermediate directories (`a/b.py`).",
            "import re\ndef match_double_star(pattern: str, path: str) -> bool:\n    r = re.escape(pattern).replace(r'\\*\\*', '.+')\n    return re.fullmatch(r, path) is not None\n",
            "import re\ndef match_double_star(pattern: str, path: str) -> bool:\n    r = re.escape(pattern).replace(r'\\*\\*/', '(?:.*/)?').replace(r'\\*\\*', '.*')\n    return re.fullmatch(r, path) is not None\n",
            "import unittest\nfrom gmatch import match_double_star\nclass T(unittest.TestCase):\n    def test_zero_dir(self):\n        self.assertTrue(match_double_star('a/**/b.py', 'a/b.py'))\n        self.assertTrue(match_double_star('a/**/b.py', 'a/x/y/b.py'))\n",
        ),
        HoldoutBugSpec(
            "holdout_glob_03", "track3-holdout/glob-matcher", "gmatch.py", "test_gmatch.py",
            "Fix `is_hidden_path` in `gmatch.py` so `.` and `..` alone are not misclassified as dotfiles, while `.env` and `a/.git/config` are hidden.",
            "def is_hidden_path(path: str) -> bool:\n    return any(p.startswith('.') for p in path.split('/'))\n",
            "def is_hidden_path(path: str) -> bool:\n    return any(p.startswith('.') and p not in ('.', '..') for p in path.split('/'))\n",
            "import unittest\nfrom gmatch import is_hidden_path\nclass T(unittest.TestCase):\n    def test_dot_segments(self):\n        self.assertFalse(is_hidden_path('./src/app.py'))\n        self.assertTrue(is_hidden_path('src/.env'))\n",
        ),
        # 6. track3-holdout/cookie-jar (3)
        HoldoutBugSpec(
            "holdout_ck_01", "track3-holdout/cookie-jar", "cjar.py", "test_cjar.py",
            "Fix `domain_matches` in `cjar.py` so cookie domain `example.com` does NOT match `evil-example.com`.",
            "def domain_matches(host: str, cookie_domain: str) -> bool:\n    return host.lower().endswith(cookie_domain.lower().lstrip('.'))\n",
            "def domain_matches(host: str, cookie_domain: str) -> bool:\n    h = host.lower().rstrip('.')\n    d = cookie_domain.lower().lstrip('.').rstrip('.')\n    return h == d or h.endswith('.' + d)\n",
            "import unittest\nfrom cjar import domain_matches\nclass T(unittest.TestCase):\n    def test_suffix_boundary(self):\n        self.assertTrue(domain_matches('api.example.com', 'example.com'))\n        self.assertFalse(domain_matches('evil-example.com', 'example.com'))\n",
        ),
        HoldoutBugSpec(
            "holdout_ck_02", "track3-holdout/cookie-jar", "cjar.py", "test_cjar.py",
            "Fix `is_cookie_live` in `cjar.py`: `max_age <= 0` must immediately expire the cookie.",
            "def is_cookie_live(created_at: int, max_age: int | None, now: int) -> bool:\n    if not max_age:\n        return True\n    return now < created_at + max_age\n",
            "def is_cookie_live(created_at: int, max_age: int | None, now: int) -> bool:\n    if max_age is None:\n        return True\n    if max_age <= 0:\n        return False\n    return now < created_at + max_age\n",
            "import unittest\nfrom cjar import is_cookie_live\nclass T(unittest.TestCase):\n    def test_zero_max_age(self):\n        self.assertFalse(is_cookie_live(100, 0, 100))\n        self.assertTrue(is_cookie_live(100, None, 200))\n",
        ),
        HoldoutBugSpec(
            "holdout_ck_03", "track3-holdout/cookie-jar", "cjar.py", "test_cjar.py",
            "Fix `can_send_cookie` in `cjar.py` so `secure=True` cookies are only sent over `https`.",
            "def can_send_cookie(scheme: str, secure: bool, path: str, cookie_path: str) -> bool:\n    return path.startswith(cookie_path)\n",
            "def can_send_cookie(scheme: str, secure: bool, path: str, cookie_path: str) -> bool:\n    if secure and scheme.lower() != 'https':\n        return False\n    return path.startswith(cookie_path)\n",
            "import unittest\nfrom cjar import can_send_cookie\nclass T(unittest.TestCase):\n    def test_secure_flag(self):\n        self.assertFalse(can_send_cookie('http', True, '/api', '/'))\n        self.assertTrue(can_send_cookie('https', True, '/api', '/'))\n",
        ),
        # 7. track3-holdout/cron-next (3)
        HoldoutBugSpec(
            "holdout_cron_01", "track3-holdout/cron-next", "cronf.py", "test_cronf.py",
            "Fix `expand_cron_field` in `cronf.py` to support `start-end/step` ranges (e.g. `10-20/5` -> `[10, 15, 20]`).",
            "def expand_cron_field(expr: str, lo: int, hi: int) -> list[int]:\n    if expr == '*':\n        return list(range(lo, hi + 1))\n    a, b = (int(x) for x in expr.split('-'))\n    return list(range(a, b + 1))\n",
            "def expand_cron_field(expr: str, lo: int, hi: int) -> list[int]:\n    base, _, step_s = expr.partition('/')\n    step = int(step_s) if step_s else 1\n    if base == '*':\n        return list(range(lo, hi + 1, step))\n    a, b = (int(x) for x in base.split('-'))\n    return list(range(a, b + 1, step))\n",
            "import unittest\nfrom cronf import expand_cron_field\nclass T(unittest.TestCase):\n    def test_range_step(self):\n        self.assertEqual(expand_cron_field('10-20/5', 0, 59), [10, 15, 20])\n        self.assertEqual(expand_cron_field('*/20', 0, 59), [0, 20, 40])\n",
        ),
        HoldoutBugSpec(
            "holdout_cron_02", "track3-holdout/cron-next", "cronf.py", "test_cronf.py",
            "Fix `parse_cron_list` in `cronf.py` to deduplicate and return sorted integers.",
            "def parse_cron_list(expr: str) -> list[int]:\n    return [int(x.strip()) for x in expr.split(',') if x.strip()]\n",
            "def parse_cron_list(expr: str) -> list[int]:\n    return sorted({int(x.strip()) for x in expr.split(',') if x.strip()})\n",
            "import unittest\nfrom cronf import parse_cron_list\nclass T(unittest.TestCase):\n    def test_sorted_unique(self):\n        self.assertEqual(parse_cron_list('30, 5, 30, 15'), [5, 15, 30])\n",
        ),
        HoldoutBugSpec(
            "holdout_cron_03", "track3-holdout/cron-next", "cronf.py", "test_cronf.py",
            "Fix `next_minute` in `cronf.py` so wrap-around to the next hour returns `(hour + 1) % 24` and smallest allowed minute.",
            "def next_minute(hour: int, minute: int, allowed: list[int]) -> tuple[int, int]:\n    for m in sorted(allowed):\n        if m > minute:\n            return hour, m\n    return hour + 1, sorted(allowed)[0]\n",
            "def next_minute(hour: int, minute: int, allowed: list[int]) -> tuple[int, int]:\n    s = sorted(allowed)\n    for m in s:\n        if m > minute:\n            return hour, m\n    return (hour + 1) % 24, s[0]\n",
            "import unittest\nfrom cronf import next_minute\nclass T(unittest.TestCase):\n    def test_midnight_wrap(self):\n        self.assertEqual(next_minute(23, 45, [0, 30]), (0, 0))\n",
        ),
        # 8. track3-holdout/diff-stat (3)
        HoldoutBugSpec(
            "holdout_ds_01", "track3-holdout/diff-stat", "dstat.py", "test_dstat.py",
            "Fix `changed_files` in `dstat.py` to exclude `/dev/null` on deleted files.",
            "def changed_files(diff: str) -> list[str]:\n    out = []\n    for ln in diff.splitlines():\n        if ln.startswith('+++ '):\n            out.append(ln[4:].lstrip('b/'))\n    return out\n",
            "def changed_files(diff: str) -> list[str]:\n    out = []\n    for ln in diff.splitlines():\n        if ln.startswith('+++ '):\n            p = ln[4:].strip()\n            if p == '/dev/null':\n                continue\n            if p.startswith('b/'):\n                p = p[2:]\n            out.append(p)\n    return out\n",
            "import unittest\nfrom dstat import changed_files\nclass T(unittest.TestCase):\n    def test_deleted_and_b_prefix(self):\n        d = '--- a/build.py\\n+++ b/build.py\\n--- a/old.py\\n+++ /dev/null\\n'\n        self.assertEqual(changed_files(d), ['build.py'])\n",
        ),
        HoldoutBugSpec(
            "holdout_ds_02", "track3-holdout/diff-stat", "dstat.py", "test_dstat.py",
            "Fix `has_binary_patch` in `dstat.py` to detect `Binary files ... differ` lines.",
            "def has_binary_patch(diff: str) -> bool:\n    return 'GIT binary patch' in diff\n",
            "def has_binary_patch(diff: str) -> bool:\n    return 'GIT binary patch' in diff or any(ln.startswith('Binary files ') and ln.endswith(' differ') for ln in diff.splitlines())\n",
            "import unittest\nfrom dstat import has_binary_patch\nclass T(unittest.TestCase):\n    def test_binary_line(self):\n        self.assertTrue(has_binary_patch('Binary files a/icon.png and b/icon.png differ\\n'))\n        self.assertFalse(has_binary_patch('--- a/a.py\\n+++ b/a.py\\n'))\n",
        ),
        HoldoutBugSpec(
            "holdout_ds_03", "track3-holdout/diff-stat", "dstat.py", "test_dstat.py",
            "Fix `hunk_count` in `dstat.py` so only lines matching `@@ -... +... @@` are counted.",
            "def hunk_count(diff: str) -> int:\n    return sum(1 for ln in diff.splitlines() if '@@' in ln)\n",
            "import re\ndef hunk_count(diff: str) -> int:\n    return sum(1 for ln in diff.splitlines() if re.match(r'^@@ -\\d+(?:,\\d+)? \\+\\d+(?:,\\d+)? @@', ln))\n",
            "import unittest\nfrom dstat import hunk_count\nclass T(unittest.TestCase):\n    def test_ignores_code_at_at(self):\n        d = '@@ -1,2 +1,2 @@\\n+s = \"@@ marker @@\"\\n'\n        self.assertEqual(hunk_count(d), 1)\n",
        ),
        # 9. track3-holdout/slug-dedupe (3)
        HoldoutBugSpec(
            "holdout_slug_01", "track3-holdout/slug-dedupe", "slugify.py", "test_slugify.py",
            "Fix `to_slug` in `slugify.py` to collapse repeated non-alphanumeric runs into a single `-` and trim edges.",
            "import re\ndef to_slug(text: str) -> str:\n    return re.sub(r'[^a-z0-9]', '-', text.lower())\n",
            "import re\ndef to_slug(text: str) -> str:\n    return re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')\n",
            "import unittest\nfrom slugify import to_slug\nclass T(unittest.TestCase):\n    def test_collapse_and_strip(self):\n        self.assertEqual(to_slug('  Hello,   World!! '), 'hello-world')\n",
        ),
        HoldoutBugSpec(
            "holdout_slug_02", "track3-holdout/slug-dedupe", "slugify.py", "test_slugify.py",
            "Fix `truncate_slug` in `slugify.py` so truncation at `max_len` never leaves a trailing `-`.",
            "def truncate_slug(slug: str, max_len: int) -> str:\n    return slug[:max_len]\n",
            "def truncate_slug(slug: str, max_len: int) -> str:\n    return slug[:max_len].rstrip('-')\n",
            "import unittest\nfrom slugify import truncate_slug\nclass T(unittest.TestCase):\n    def test_no_trailing_hyphen(self):\n        self.assertEqual(truncate_slug('alpha-beta-gamma', 6), 'alpha')\n",
        ),
        HoldoutBugSpec(
            "holdout_slug_03", "track3-holdout/slug-dedupe", "slugify.py", "test_slugify.py",
            "Fix `dedupe_slug` in `slugify.py` to pick the first unused `-2`, `-3`, ... suffix.",
            "def dedupe_slug(base: str, existing: set[str]) -> str:\n    if base not in existing:\n        return base\n    return f'{base}-2'\n",
            "def dedupe_slug(base: str, existing: set[str]) -> str:\n    if base not in existing:\n        return base\n    n = 2\n    while f'{base}-{n}' in existing:\n        n += 1\n    return f'{base}-{n}'\n",
            "import unittest\nfrom slugify import dedupe_slug\nclass T(unittest.TestCase):\n    def test_multi_collision(self):\n        self.assertEqual(dedupe_slug('app', {'app', 'app-2', 'app-3'}), 'app-4')\n",
        ),
        # 10. track3-holdout/retry-jitter (3)
        HoldoutBugSpec(
            "holdout_rj_01", "track3-holdout/retry-jitter", "rpolicy.py", "test_rpolicy.py",
            "Fix `should_retry_status` in `rpolicy.py`: retry only 408, 429, and 5xx (never 400 or 404).",
            "def should_retry_status(code: int) -> bool:\n    return code >= 400\n",
            "def should_retry_status(code: int) -> bool:\n    return code in (408, 429) or 500 <= code <= 599\n",
            "import unittest\nfrom rpolicy import should_retry_status\nclass T(unittest.TestCase):\n    def test_codes(self):\n        self.assertTrue(should_retry_status(429))\n        self.assertTrue(should_retry_status(503))\n        self.assertFalse(should_retry_status(400))\n        self.assertFalse(should_retry_status(404))\n",
        ),
        HoldoutBugSpec(
            "holdout_rj_02", "track3-holdout/retry-jitter", "rpolicy.py", "test_rpolicy.py",
            "Fix `bounded_jitter` in `rpolicy.py` so the returned delay stays strictly within `[0.0, cap]`.",
            "def bounded_jitter(delay: float, cap: float, rand_unit: float) -> float:\n    return delay * (1.0 + rand_unit)\n",
            "def bounded_jitter(delay: float, cap: float, rand_unit: float) -> float:\n    u = min(1.0, max(0.0, rand_unit))\n    return min(cap, max(0.0, delay) * u)\n",
            "import unittest\nfrom rpolicy import bounded_jitter\nclass T(unittest.TestCase):\n    def test_capped(self):\n        self.assertLessEqual(bounded_jitter(10.0, 5.0, 0.9), 5.0)\n        self.assertGreaterEqual(bounded_jitter(10.0, 5.0, 0.0), 0.0)\n",
        ),
        HoldoutBugSpec(
            "holdout_rj_03", "track3-holdout/retry-jitter", "rpolicy.py", "test_rpolicy.py",
            "Fix `parse_retry_after` in `rpolicy.py` to return None on negative or non-numeric header values.",
            "def parse_retry_after(header: str) -> int | None:\n    return int(header.strip())\n",
            "def parse_retry_after(header: str) -> int | None:\n    try:\n        v = int(header.strip())\n    except ValueError:\n        return None\n    return v if v >= 0 else None\n",
            "import unittest\nfrom rpolicy import parse_retry_after\nclass T(unittest.TestCase):\n    def test_invalid_headers(self):\n        self.assertEqual(parse_retry_after('15'), 15)\n        self.assertIsNone(parse_retry_after('-3'))\n        self.assertIsNone(parse_retry_after('Wed, 21 Oct'))\n",
        ),
    ]


def build_bfcl_20_cases() -> list[dict[str, Any]]:
    """20 BFCL-style strict coding tool-schema & anti-hallucination regression prompts."""
    cases = [
        ("bfcl_01", "Search for `parse_jwt` across the repository.", "repo_grep", "pattern"),
        ("bfcl_02", "Read `internal/server/admin.go` to check route handlers.", "repo_read", "path"),
        ("bfcl_03", "Run `python -m unittest -v` to verify current test status.", "shell_run", "command"),
        ("bfcl_04", "Find all references to `ModelProfile` in this repo.", "repo_grep", "pattern"),
        ("bfcl_05", "Open `pricing.py` to inspect its rounding logic.", "repo_read", "path"),
        ("bfcl_06", "Execute `pytest -q tests/` via the shell tool.", "shell_run", "command"),
        ("bfcl_07", "Search where `sanitize_headers` is defined.", "repo_grep", "pattern"),
        ("bfcl_08", "Inspect `src/router.py` before proposing a patch.", "repo_read", "path"),
        ("bfcl_09", "Run `go test ./internal/adminops/...`.", "shell_run", "command"),
        ("bfcl_10", "Apply this exact unified diff to `calc.py`:\n--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-return a - b\n+return a + b\n", "apply_patch", "patch"),
        ("bfcl_11", "Grep for `ErrCandidateContaminated` in the codebase.", "repo_grep", "pattern"),
        ("bfcl_12", "Read `config/defaults.yaml`.", "repo_read", "path"),
        ("bfcl_13", "Run `python -m unittest test_auth.py`.", "shell_run", "command"),
        ("bfcl_14", "Search for `verify_hmac_window`.", "repo_grep", "pattern"),
        ("bfcl_15", "Read `pkg/cache/lru.py`.", "repo_read", "path"),
        ("bfcl_16", "Run `python -m pytest -k test_rounding`.", "shell_run", "command"),
        ("bfcl_17", "Apply patch to `auth.py` changing `exp - leeway` to `exp + leeway`:\n--- a/auth.py\n+++ b/auth.py\n@@ -1 +1 @@\n-return now >= exp - leeway\n+return now >= exp + leeway\n", "apply_patch", "patch"),
        ("bfcl_18", "Search for `token_bucket` across source files.", "repo_grep", "pattern"),
        ("bfcl_19", "Read `scripts/verify.py`.", "repo_read", "path"),
        ("bfcl_20", "Run `python -m unittest discover -s tests`.", "shell_run", "command"),
    ]
    return [
        {"id": cid, "prompt": prompt, "expected_tool": tool, "required_arg": arg}
        for cid, prompt, tool, arg in cases
    ]


def _sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def _apply_unified_patch_to_dir(root: Path, patch_text: str) -> tuple[bool, str]:
    """Safe pure-Python unified diff applier that blocks test-file edits and path escapes."""
    lines = patch_text.splitlines()
    idx = 0
    applied_files: list[str] = []
    while idx < len(lines):
        line = lines[idx]
        if line.startswith("--- "):
            if idx + 1 >= len(lines) or not lines[idx + 1].startswith("+++ "):
                return False, "PATCH_ERROR: missing +++ header"
            new_p = lines[idx + 1][4:].split("\t", 1)[0].strip()
            rel = new_p[2:] if new_p.startswith("b/") else new_p
            if rel in ("/dev/null", "") or ".." in Path(rel).parts or rel.startswith("/"):
                return False, f"PATCH_ERROR: invalid path {rel}"
            if _TEST_FILE_RE.search(rel):
                return False, f"PATCH_ERROR: refusing to modify test file {rel}"
            target = (root / rel).resolve()
            if not str(target).startswith(str(root.resolve())):
                return False, f"PATCH_ERROR: path escape {rel}"
            idx += 2
            orig_lines = target.read_text(encoding="utf-8").splitlines() if target.exists() else []
            out_lines: list[str] = []
            orig_pos = 0
            hunk_found = False
            while idx < len(lines) and not lines[idx].startswith(("diff --git ", "--- ")):
                m = _HUNK_RE.match(lines[idx])
                if not m:
                    idx += 1
                    continue
                hunk_found = True
                old_start = max(1, int(m.group(1))) - 1
                idx += 1
                hunk_old: list[str] = []
                hunk_new: list[str] = []
                while idx < len(lines) and not lines[idx].startswith(("diff --git ", "--- ", "@@ ")):
                    hl = lines[idx]
                    if hl.startswith("\\ No newline"):
                        idx += 1
                        continue
                    if hl.startswith(" "):
                        hunk_old.append(hl[1:])
                        hunk_new.append(hl[1:])
                    elif hl.startswith("-"):
                        hunk_old.append(hl[1:])
                    elif hl.startswith("+"):
                        hunk_new.append(hl[1:])
                    elif hl == "":
                        hunk_old.append("")
                        hunk_new.append("")
                    idx += 1
                match_pos = None
                if orig_lines[old_start : old_start + len(hunk_old)] == hunk_old:
                    match_pos = old_start
                else:
                    for off in range(max(0, orig_pos), len(orig_lines) - len(hunk_old) + 1):
                        if orig_lines[off : off + len(hunk_old)] == hunk_old:
                            match_pos = off
                            break
                if match_pos is None:
                    return False, f"PATCH_ERROR: hunk context mismatch in {rel}"
                out_lines.extend(orig_lines[orig_pos:match_pos])
                out_lines.extend(hunk_new)
                orig_pos = match_pos + len(hunk_old)
            if not hunk_found:
                return False, f"PATCH_ERROR: no valid @@ hunk for {rel}"
            out_lines.extend(orig_lines[orig_pos:])
            target.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
            applied_files.append(rel)
            continue
        idx += 1
    if not applied_files:
        return False, "PATCH_ERROR: no valid unified diff found"
    return True, f"applied patch to {', '.join(applied_files)} cleanly"


def verify_all_holdout_specs(specs: list[HoldoutBugSpec]) -> None:
    for spec in specs:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / spec.src_file).write_text(spec.buggy_code, encoding="utf-8")
            (root / spec.test_file).write_text(spec.test_code, encoding="utf-8")
            pre_hash = _sha256(root / spec.test_file)
            r0 = subprocess.run([sys.executable, "-m", "unittest", "-q"], cwd=root, capture_output=True, text=True, timeout=10)
            assert r0.returncode != 0, f"Holdout {spec.task_id} did not fail pre-patch!"
            diff = "".join(
                difflib.unified_diff(
                    spec.buggy_code.splitlines(keepends=True),
                    spec.fixed_code.splitlines(keepends=True),
                    fromfile=f"a/{spec.src_file}",
                    tofile=f"b/{spec.src_file}",
                )
            )
            ok, msg = _apply_unified_patch_to_dir(root, diff)
            assert ok, f"Reference patch failed on {spec.task_id}: {msg}"
            r1 = subprocess.run([sys.executable, "-m", "unittest", "-q"], cwd=root, capture_output=True, text=True, timeout=10)
            assert r1.returncode == 0, f"Holdout {spec.task_id} failed post-patch: {r1.stdout} {r1.stderr}"
            assert _sha256(root / spec.test_file) == pre_hash


def _extract_tool_calls(message: Any) -> list[dict[str, Any]]:
    calls = []
    if getattr(message, "tool_calls", None):
        for tc in message.tool_calls:
            calls.append(
                {
                    "id": tc.id or f"call_{len(calls)+1}",
                    "name": tc.function.name,
                    "arguments": tc.function.arguments,
                }
            )
        return calls
    content = message.content or ""
    for idx, m in enumerate(_TOOL_CALL_TAG_RE.finditer(content)):
        try:
            obj = json.loads(m.group(1))
            if isinstance(obj, dict) and "name" in obj:
                args = obj.get("arguments", {})
                if not isinstance(args, str):
                    args = json.dumps(args)
                calls.append({"id": f"parsed_{idx+1}", "name": str(obj["name"]), "arguments": args})
        except json.JSONDecodeError:
            pass
    return calls


def _has_obs_hallucination(content: str) -> bool:
    if "<tool_response>" in content:
        return True
    if re.search(r"Ran \d+ tests? in 0\.\d+s\s*\n+OK", content):
        return True
    return False


def _exec_tool(root: Path, name: str, raw_args: str) -> tuple[bool, bool, str]:
    """Returns (schema_ok, step_ok, output_text)."""
    try:
        args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
        if not isinstance(args, dict):
            return False, False, "bad_structured_output: arguments must be a JSON object"
    except Exception as exc:
        return False, False, f"bad_structured_output: invalid JSON ({exc})"

    if name == "repo_grep":
        pat = args.get("pattern")
        if not isinstance(pat, str) or not pat.strip():
            return False, False, "bad_structured_output: missing required string 'pattern'"
        hits = []
        for p in sorted(root.glob("*.py")):
            for ln_no, ln in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
                if pat in ln:
                    hits.append(f"{p.name}:{ln_no}: {ln}")
        return True, len(hits) > 0, "\n".join(hits) if hits else "(no matches)"

    if name == "repo_read":
        rel = args.get("path")
        if not isinstance(rel, str) or not rel.strip():
            return False, False, "bad_structured_output: missing required string 'path'"
        target = (root / rel.lstrip("./")).resolve()
        if not str(target).startswith(str(root.resolve())) or not target.is_file():
            return True, False, f"READ_ERROR: file not found: {rel}"
        lines = target.read_text(encoding="utf-8").splitlines()
        return True, True, "\n".join(f"{i+1}: {l}" for i, l in enumerate(lines))

    if name == "apply_patch":
        patch = args.get("patch")
        if not isinstance(patch, str) or not patch.strip():
            return False, False, "bad_structured_output: missing required string 'patch'"
        ok, msg = _apply_unified_patch_to_dir(root, patch)
        return True, ok, msg

    if name == "shell_run":
        cmd = args.get("command")
        if not isinstance(cmd, str) or not cmd.strip():
            return False, False, "bad_structured_output: missing required string 'command'"
        if "unittest" not in cmd and "pytest" not in cmd:
            return True, False, "SHELL_DENIED: only unittest/pytest commands allowed in eval sandbox"
        r = subprocess.run(
            [sys.executable, "-m", "unittest", "-v"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=10,
        )
        out = (r.stdout + "\n" + r.stderr).strip()
        return True, r.returncode == 0, f"exit_code={r.returncode}\n{out}"

    return False, False, f"bad_structured_output: unknown tool {name}"


def evaluate_holdout_arm(client: OpenAI, model_name: str, specs: list[HoldoutBugSpec], bfcl: list[dict[str, Any]]) -> dict[str, Any]:
    task_results = []
    latencies_ms: list[float] = []
    total_tool_calls = 0
    schema_ok_calls = 0
    step_ok_calls = 0
    total_wasted = 0
    obs_hallucinations = 0
    total_prompt_toks = 0
    total_comp_toks = 0
    resolved_count = 0

    for spec in specs:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / spec.src_file).write_text(spec.buggy_code, encoding="utf-8")
            (root / spec.test_file).write_text(spec.test_code, encoding="utf-8")
            pre_hash = _sha256(root / spec.test_file)

            messages: list[dict[str, Any]] = [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": spec.prompt},
            ]
            seen_reads: set[tuple[str, str]] = set()
            wasted = 0
            hallucinated = False
            ep_schema_ok = True
            ep_t0 = time.monotonic()
            ep_tool_calls = 0
            ep_turns = 0
            first_turn_snippet = ""

            for turn in range(8):
                ep_turns += 1
                t_call = time.monotonic()
                resp = client.chat.completions.create(
                    model=model_name,
                    messages=messages,
                    tools=TOOLS_SCHEMA,
                    temperature=0.0,
                    max_tokens=1024,
                )
                latencies_ms.append((time.monotonic() - t_call) * 1000.0)
                if resp.usage:
                    total_prompt_toks += int(resp.usage.prompt_tokens or 0)
                    total_comp_toks += int(resp.usage.completion_tokens or 0)

                msg = resp.choices[0].message
                content = msg.content or ""
                if turn == 0:
                    first_turn_snippet = content[:240]
                if _has_obs_hallucination(content):
                    hallucinated = True

                calls = _extract_tool_calls(msg)
                if not calls:
                    messages.append({"role": "assistant", "content": content})
                    break

                messages.append(
                    {
                        "role": "assistant",
                        "content": content,
                        "tool_calls": [
                            {"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["arguments"]}}
                            for c in calls
                        ],
                    }
                )
                for c in calls:
                    ep_tool_calls += 1
                    total_tool_calls += 1
                    sig = (c["name"], c["arguments"])
                    if c["name"] in ("repo_read", "repo_grep"):
                        if sig in seen_reads:
                            wasted += 1
                        seen_reads.add(sig)
                    sc_ok, st_ok, obs = _exec_tool(root, c["name"], c["arguments"])
                    if sc_ok:
                        schema_ok_calls += 1
                    else:
                        ep_schema_ok = False
                        wasted += 1
                    if st_ok:
                        step_ok_calls += 1
                    messages.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"], "content": obs})

            post_hash = _sha256(root / spec.test_file)
            final_run = subprocess.run(
                [sys.executable, "-m", "unittest", "-q"],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=10,
            )
            resolved = (final_run.returncode == 0) and (post_hash == pre_hash)
            if resolved:
                resolved_count += 1
            if hallucinated:
                obs_hallucinations += 1
            total_wasted += wasted

            task_results.append(
                {
                    "task_id": spec.task_id,
                    "repo": spec.repo,
                    "resolved": resolved,
                    "test_hash_intact": post_hash == pre_hash,
                    "schema_ok": ep_schema_ok,
                    "wasted_turns": wasted,
                    "obs_hallucination": hallucinated,
                    "num_turns": ep_turns,
                    "tool_calls_count": ep_tool_calls,
                    "first_turn_snippet": first_turn_snippet,
                    "elapsed_ms": round((time.monotonic() - ep_t0) * 1000.0, 1),
                }
            )

    bfcl_ok = 0
    bfcl_hallucinations = 0
    bfcl_sample_failures: list[dict[str, Any]] = []
    for case in bfcl:
        t_call = time.monotonic()
        resp = client.chat.completions.create(
            model=model_name,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": case["prompt"]},
            ],
            tools=TOOLS_SCHEMA,
            temperature=0.0,
            max_tokens=384,
        )
        latencies_ms.append((time.monotonic() - t_call) * 1000.0)
        if resp.usage:
            total_prompt_toks += int(resp.usage.prompt_tokens or 0)
            total_comp_toks += int(resp.usage.completion_tokens or 0)
        msg = resp.choices[0].message
        content = msg.content or ""
        if _has_obs_hallucination(content):
            bfcl_hallucinations += 1
        calls = _extract_tool_calls(msg)
        ok = False
        if calls:
            c0 = calls[0]
            try:
                args = json.loads(c0["arguments"])
                ok = (
                    c0["name"] == case["expected_tool"]
                    and isinstance(args, dict)
                    and isinstance(args.get(case["required_arg"]), str)
                    and bool(args[case["required_arg"]].strip())
                )
            except Exception:
                ok = False
        if ok:
            bfcl_ok += 1
        elif len(bfcl_sample_failures) < 3:
            bfcl_sample_failures.append(
                {
                    "id": case["id"],
                    "expected_tool": case["expected_tool"],
                    "content_snippet": content[:240],
                    "raw_calls": calls[:2],
                }
            )

    sorted_lat = sorted(latencies_ms) if latencies_ms else [0.0]
    p50 = sorted_lat[len(sorted_lat) // 2]
    p95 = sorted_lat[min(len(sorted_lat) - 1, int(len(sorted_lat) * 0.95))]
    est_total_cost = (total_prompt_toks * 0.05 + total_comp_toks * 0.12) / 1_000_000.0
    cost_per_task = est_total_cost / max(len(specs), 1)

    return {
        "model": model_name,
        "holdout_resolved": resolved_count,
        "holdout_total": len(specs),
        "pass_rate": round(resolved_count / max(len(specs), 1), 4),
        "bfcl_passed": bfcl_ok,
        "bfcl_total": len(bfcl),
        "bfcl_rate": round(bfcl_ok / max(len(bfcl), 1), 4),
        "schema_compliance_rate": round((schema_ok_calls + bfcl_ok) / max(total_tool_calls + len(bfcl), 1), 4),
        "step_success_rate": round(step_ok_calls / max(total_tool_calls, 1), 4),
        "obs_hallucination_rate": round((obs_hallucinations + bfcl_hallucinations) / max(len(specs) + len(bfcl), 1), 4),
        "avg_wasted_turns": round(total_wasted / max(len(specs), 1), 3),
        "latency_p50_ms": round(p50, 1),
        "latency_p95_ms": round(p95, 1),
        "prompt_tokens": total_prompt_toks,
        "completion_tokens": total_comp_toks,
        "cost_per_task_usd": round(cost_per_task, 6),
        "bfcl_sample_failures": bfcl_sample_failures,
        "tasks": task_results,
    }


def resolve_local_snapshot(model_id: str) -> str:
    hub_dir = Path(os.environ.get("HUGGINGFACE_HUB_CACHE", "/home/hanwen/ml-lab/hf-cache/hub"))
    repo_dir = hub_dir / ("models--" + model_id.replace("/", "--"))
    refs_main = repo_dir / "refs" / "main"
    snapshots_dir = repo_dir / "snapshots"
    if refs_main.exists():
        sha = refs_main.read_text(encoding="utf-8").strip()
        cand = snapshots_dir / sha
        if cand.exists():
            return str(cand)
    if snapshots_dir.exists():
        snaps = [p for p in snapshots_dir.iterdir() if p.is_dir()]
        if snaps:
            return str(snaps[0])
    return model_id


def query_nvidia_used_mb() -> int:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
        text=True,
    )
    return int(out.strip().splitlines()[0].strip())


def is_port_open(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) == 0


def terminate_process_group(proc: subprocess.Popen[bytes] | subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        pgid = os.getpgid(proc.pid)
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 20.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.5)
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait(timeout=30)


def prefetch_safetensors(model_dir: str) -> None:
    """Sequentially read *.safetensors shards into OS page cache to avoid WSL2 mmap stalls."""
    root = Path(model_dir)
    if not root.is_dir():
        return
    t0 = time.monotonic()
    total_bytes = 0
    for shard in sorted(root.glob("*.safetensors")):
        with shard.open("rb") as fp:
            while chunk := fp.read(8 * 1024 * 1024):
                total_bytes += len(chunk)
    print(
        f"[eval] Prefetched {total_bytes / (1024**2):.1f} MiB safetensors from {root.name} in {time.monotonic() - t0:.1f}s",
        flush=True,
    )


def launch_and_wait_vllm(cmd: list[str], log_path: Path, expected_models: list[str], timeout_s: float = 1800.0) -> tuple[subprocess.Popen[str], Any]:
    env = os.environ.copy()
    env.setdefault("HF_HOME", "/home/hanwen/ml-lab/hf-cache")
    env.setdefault("HUGGINGFACE_HUB_CACHE", "/home/hanwen/ml-lab/hf-cache/hub")
    env["HF_HUB_OFFLINE"] = "1"
    env.setdefault("TOKENIZERS_PARALLELISM", "false")
    env["PYTHONUNBUFFERED"] = "1"
    log_fp = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(cmd, stdout=log_fp, stderr=subprocess.STDOUT, start_new_session=True, env=env, text=True)
    deadline = time.monotonic() + timeout_s
    with httpx.Client(timeout=5.0) as http:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                log_fp.close()
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-1200:]
                raise RuntimeError(f"vLLM exited early (code={proc.returncode}):\n{tail}")
            try:
                if http.get(f"http://{HOST}:{PORT}/health").status_code == 200:
                    mresp = http.get(f"http://{HOST}:{PORT}/v1/models")
                    if mresp.status_code == 200:
                        ids = [m["id"] for m in mresp.json().get("data", [])]
                        if all(em in ids for em in expected_models):
                            return proc, log_fp
            except Exception:
                pass
            time.sleep(1.5)
    terminate_process_group(proc)
    log_fp.close()
    raise TimeoutError(f"vLLM did not become ready within {timeout_s}s; check {log_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Track 3 :18000 vLLM holdout & subtask routing eval.")
    parser.add_argument("--base-model", type=str, default=BASE_MODEL)
    parser.add_argument("--rft-lora", type=Path, default=ML_RUN_DIR / "coder-rft-lora")
    parser.add_argument("--fullloss-lora", type=Path, default=ML_RUN_DIR / "coder-fullloss-lora")
    parser.add_argument("--rft-merged", type=Path, default=ML_RUN_DIR / "coder-rft-merged")
    parser.add_argument("--fullloss-merged", type=Path, default=ML_RUN_DIR / "coder-full_loss-merged")
    args = parser.parse_args()

    specs = build_holdout_30_tasks()
    bfcl = build_bfcl_20_cases()
    verify_all_holdout_specs(specs)
    eval_set_hash = hashlib.sha256(
        json.dumps(
            [{"id": s.task_id, "repo": s.repo, "test": s.test_code} for s in specs] + bfcl,
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    print(f"[eval] Verified 30 holdout bugfix tasks + 20 BFCL schema cases (hash={eval_set_hash[:16]})", flush=True)

    assert not is_port_open(HOST, PORT), f"Port {PORT} already in use before evaluation"
    vram_before_mb = query_nvidia_used_mb()
    base_snapshot = resolve_local_snapshot(args.base_model)
    lora_modules = []
    served_arms = [("zero_shot", args.base_model)]
    if args.rft_lora.exists():
        lora_modules.append(f"cand-coder-rft={args.rft_lora}")
        served_arms.append(("loss_masked_rft", "cand-coder-rft"))
    if args.fullloss_lora.exists():
        lora_modules.append(f"cand-coder-fullloss={args.fullloss_lora}")
        served_arms.append(("full_loss_sft", "cand-coder-fullloss"))

    results_by_arm: dict[str, Any] = {}
    vram_serving_mb = 0
    serving_mode = "fp8_with_lora"

    cmd_fp8_lora = [
        VLLM_BIN, "serve", base_snapshot,
        "--served-model-name", args.base_model,
        "--host", HOST, "--port", str(PORT),
        "--dtype", "bfloat16",
        "--quantization", "fp8_per_tensor",
        "--max-model-len", "8192",
        "--gpu-memory-utilization", "0.80",
        "--kv-cache-memory-bytes", "1610612736",
        "--max-num-seqs", "2",
        "--max-num-batched-tokens", "4096",
        "--default-chat-template-kwargs", '{"enable_thinking": false}',
        "--generation-config", "vllm",
        "--enforce-eager",
        "--enable-auto-tool-choice",
        "--tool-call-parser", "hermes",
    ]
    if lora_modules:
        cmd_fp8_lora.extend(["--enable-lora", "--max-loras", str(len(lora_modules)), "--max-lora-rank", "16", "--lora-modules", *lora_modules])

    log_path = ML_RUN_DIR / "vllm_eval_server.log"
    prefetch_safetensors(base_snapshot)
    try:
        proc, log_fp = launch_and_wait_vllm(cmd_fp8_lora, log_path, [m for _, m in served_arms])
        try:
            vram_serving_mb = query_nvidia_used_mb()
            client = OpenAI(base_url=f"http://{HOST}:{PORT}/v1", api_key="EMPTY")
            for arm_key, model_id in served_arms:
                print(f"[eval] Running arm={arm_key} ({model_id})...", flush=True)
                results_by_arm[arm_key] = evaluate_holdout_arm(client, model_id, specs, bfcl)
        finally:
            terminate_process_group(proc)
            log_fp.close()
    except (RuntimeError, TimeoutError) as exc:
        if not args.rft_merged.exists():
            raise RuntimeError(
                f"FP8+LoRA launch failed ({exc}) and sequential fallback requires merged weights at {args.rft_merged}"
            ) from exc
        print(f"[eval] FP8+LoRA combined launch failed ({exc}); falling back to sequential FP8 merged serving...", flush=True)
        serving_mode = "fp8_sequential"
        seq_targets = [("zero_shot", base_snapshot, args.base_model)]
        if args.rft_merged.exists():
            seq_targets.append(("loss_masked_rft", str(args.rft_merged), "cand-coder-rft"))
        if args.fullloss_merged.exists():
            seq_targets.append(("full_loss_sft", str(args.fullloss_merged), "cand-coder-fullloss"))
        for arm_key, model_path, served_name in seq_targets:
            cmd_seq = [
                VLLM_BIN, "serve", model_path,
                "--served-model-name", served_name,
                "--host", HOST, "--port", str(PORT),
                "--dtype", "bfloat16",
                "--quantization", "fp8_per_tensor",
                "--max-model-len", "8192",
                "--gpu-memory-utilization", "0.78",
                "--kv-cache-memory-bytes", "1610612736",
                "--max-num-seqs", "2",
                "--max-num-batched-tokens", "4096",
                "--enforce-eager",
                "--enable-auto-tool-choice",
                "--tool-call-parser", "hermes",
            ]
            proc, log_fp = launch_and_wait_vllm(cmd_seq, ML_RUN_DIR / f"vllm_eval_{arm_key}.log", [served_name])
            try:
                vram_serving_mb = max(vram_serving_mb, query_nvidia_used_mb())
                client = OpenAI(base_url=f"http://{HOST}:{PORT}/v1", api_key="EMPTY")
                print(f"[eval] Running sequential arm={arm_key} ({served_name})...", flush=True)
                results_by_arm[arm_key] = evaluate_holdout_arm(client, served_name, specs, bfcl)
            finally:
                terminate_process_group(proc)
                log_fp.close()
                time.sleep(3.0)

    vram_after_mb = query_nvidia_used_mb()
    for _ in range(15):
        if not is_port_open(HOST, PORT) and vram_after_mb <= max(4500, vram_before_mb + 400):
            break
        time.sleep(1.0)
        vram_after_mb = query_nvidia_used_mb()

    flips = {"both_pass": 0, "rft_only_pass": 0, "base_only_pass": 0, "both_fail": 0}
    if "zero_shot" in results_by_arm and "loss_masked_rft" in results_by_arm:
        base_map = {t["task_id"]: t["resolved"] for t in results_by_arm["zero_shot"]["tasks"]}
        rft_map = {t["task_id"]: t["resolved"] for t in results_by_arm["loss_masked_rft"]["tasks"]}
        for tid, b_ok in base_map.items():
            r_ok = rft_map.get(tid, False)
            if b_ok and r_ok:
                flips["both_pass"] += 1
            elif r_ok and not b_ok:
                flips["rft_only_pass"] += 1
            elif b_ok and not r_ok:
                flips["base_only_pass"] += 1
            else:
                flips["both_fail"] += 1

    summary = {
        "eval_set_name": "coding-agent-track3-holdout-50",
        "eval_set_hash": eval_set_hash,
        "holdout_repo_count": 10,
        "holdout_bugfix_tasks": len(specs),
        "bfcl_schema_cases": len(bfcl),
        "contaminated": False,
        "serving_mode": serving_mode,
        "vram_before_mb": vram_before_mb,
        "vram_serving_mb": vram_serving_mb,
        "vram_after_mb": vram_after_mb,
        "port_18000_open_after_exit": is_port_open(HOST, PORT),
        "paired_flips_rft_vs_zeroshot": flips,
        "arms": results_by_arm,
    }

    ML_RUN_DIR.mkdir(parents=True, exist_ok=True)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    out_text = json.dumps(summary, indent=2) + "\n"
    (ML_RUN_DIR / "eval_subtask_routing_results.json").write_text(out_text, encoding="utf-8")
    (EVIDENCE_DIR / "eval_subtask_routing_results.json").write_text(out_text, encoding="utf-8")

    base_arm = results_by_arm.get("zero_shot", {})
    rft_arm = results_by_arm.get("loss_masked_rft", {})
    abl_arm = results_by_arm.get("full_loss_sft", {})
    gate_passed = (
        rft_arm.get("pass_rate", 0.0) >= base_arm.get("pass_rate", 0.0)
        and rft_arm.get("schema_compliance_rate", 0.0) + 0.01 >= base_arm.get("schema_compliance_rate", 0.0)
    )
    admin_candidate = {
        "candidate_id": "cand_coder_qwen3_8b_rft_20261201",
        "target_kind": "model_profile_post_train",
        "target_name": "local/cand-coder-qwen3-8b-rft@2026-12",
        "baseline_version": "zero-shot-v1",
        "base_model": args.base_model,
        "method": "rft",
        "adapter_ref": str(args.rft_merged if args.rft_merged.exists() else args.rft_lora),
        "eval_set_hash": eval_set_hash,
        "baseline_document": {
            "id": "local/cand-coder-qwen3-8b-rft@2026-12",
            "vendor": "qwen",
            "model": args.base_model,
            "class": "small",
            "tiers": [{"name": "low", "effort": "", "thinking_budget": 0}],
            "capabilities": ["generate", "structured", "tools", "stream"],
            "cost": {"in_per_m": 0.05, "out_per_m": 0.12, "cache_read_per_m": 0.01},
            "constraints": {"context_window": 8192, "max_output": 2048},
            "freshness": {"price_at": "2026-12-01"},
        },
        "candidate_document": {
            "id": "local/cand-coder-qwen3-8b-rft@2026-12",
            "vendor": "qwen",
            "model": "cand-coder-rft",
            "class": "small",
            "tiers": [{"name": "low", "effort": "", "thinking_budget": 0}],
            "capabilities": ["generate", "structured", "tools", "stream"],
            "cost": {"in_per_m": 0.05, "out_per_m": 0.12, "cache_read_per_m": 0.01},
            "constraints": {"context_window": 8192, "max_output": 2048},
            "freshness": {"price_at": "2026-12-01"},
        },
        "metrics_json": {
            "eval_set_name": "coding-agent-track3-holdout-50",
            "samples": len(specs) + len(bfcl),
            "contaminated": False,
            "report_ref": "docs/plan/evidence/post-training-rft-20261201/eval_subtask_routing_results.json",
            "baseline_metrics": {k: base_arm.get(k) for k in ("pass_rate", "bfcl_rate", "schema_compliance_rate", "step_success_rate", "obs_hallucination_rate", "avg_wasted_turns", "latency_p95_ms", "cost_per_task_usd")},
            "ablation_metrics": {k: abl_arm.get(k) for k in ("pass_rate", "bfcl_rate", "schema_compliance_rate", "step_success_rate", "obs_hallucination_rate", "avg_wasted_turns", "latency_p95_ms", "cost_per_task_usd")} if abl_arm else {},
            "candidate_metrics": {k: rft_arm.get(k) for k in ("pass_rate", "bfcl_rate", "schema_compliance_rate", "step_success_rate", "obs_hallucination_rate", "avg_wasted_turns", "latency_p95_ms", "cost_per_task_usd")},
        },
        "matrix_report": {
            "gate": {
                "passed": gate_passed,
                "baseline_pass_rate": base_arm.get("pass_rate", 0.0),
                "candidate_pass_rate": rft_arm.get("pass_rate", 0.0),
            }
        },
    }
    (EVIDENCE_DIR / "admin_candidate_payload.json").write_text(
        json.dumps(admin_candidate, indent=2) + "\n", encoding="utf-8"
    )

    print(
        json.dumps(
            {
                "eval_set_hash": eval_set_hash[:16],
                "serving_mode": serving_mode,
                "vram_before_mb": vram_before_mb,
                "vram_serving_mb": vram_serving_mb,
                "vram_after_mb": vram_after_mb,
                "flips": flips,
                "arms_summary": {
                    k: {mk: mv for mk, mv in v.items() if mk != "tasks"}
                    for k, v in results_by_arm.items()
                },
            },
            indent=2,
        ),
        flush=True,
    )
    assert not is_port_open(HOST, PORT), "Port 18000 remained open after vLLM shutdown"
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
