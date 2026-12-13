"""Local application acceptance. Run in agent-runtime with coding-agent as argv[1].
Uses the repository's dev login and mock decisions. Makes no model calls.
"""

import hashlib
import http.cookiejar
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from e2e_support.devstack import DevStack, run_script
from e2e_support.stack import free_port
from test_workspace_api import Api

web = Path(sys.argv[1]).resolve()
delays = [0.5] if "--legacy" in sys.argv[2:] else [0.08, 0.15, 0.3, 0.5]
samples = web / "internal/samples/ci_rounding"


def run(directory):
    root = directory / "runtime"
    runtime = None
    proc = None
    try:
        runtime = DevStack.up(
            root,
            "--provider",
            "mock",
            "--decisions",
            "stub",
            "--sandbox",
            "local",
            "--workspace",
            "archive",
            "--allow-local-remotes",
        )
        binary = directory / "coding-web"
        subprocess.run(["go", "build", "-o", str(binary), "./cmd/coding-web"], check=True, cwd=web)
        addr = f"127.0.0.1:{free_port()}"
        base = "http://" + addr
        env = {
            "PATH": os.environ["PATH"],
            "CODING_ADDR": addr,
            "CODING_PUBLIC_URL": base,
            "CODING_TASK_API": runtime.task_api,
            "CODING_WORKSPACES": "runtime",
            "CODING_DEV_LOGIN": "1",
            "CODING_DATA_DIR": str(directory / "coding"),
            "CODING_TENANT_POLICIES_FILE": runtime.info["policies_file"],
            "AR_DEV_SIGNING_KEY": Path(runtime.info["signing_key_file"]).read_text().strip(),
        }
        proc = subprocess.Popen([str(binary)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        client = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

        def call(path, payload=None, key=None):
            headers = {"Content-Type": "application/json", "X-Coding-Web": "1", "Accept-Language": "zh-CN"}
            if key:
                headers.update({"X-Coding-Async": "1", "Idempotency-Key": key})
            request = urllib.request.Request(
                base + path, headers=headers, data=json.dumps(payload).encode() if payload is not None else None
            )
            try:
                resp = client.open(request, timeout=30)
            except urllib.error.HTTPError as err:
                resp = err
            with resp:
                raw = resp.read()
                return resp.status, json.loads(raw) if raw.startswith((b"{", b"[")) else None

        for _ in range(100):
            try:
                if call("/healthz")[0] == 200:
                    break
            except urllib.error.URLError:
                time.sleep(0.05)
        else:
            raise RuntimeError("local web process did not become ready")

        def mutate(path, payload):
            key = secrets.token_hex(16)
            t0 = time.perf_counter()
            status, first = call(path, payload, key)
            if status != 202:
                raise RuntimeError(f"admission status {status}")
            duplicate_status, duplicate = call(path, payload, key)
            if duplicate_status != 202 or first != duplicate:
                raise RuntimeError("duplicate admission lost identity")
            polls = 0
            while time.perf_counter() - t0 < 30:
                status, job = call(first["status_url"])
                polls += 1
                if status != 200 or job["status"] not in ("RUNNING", "COMPLETED"):
                    raise RuntimeError(f"operation failed: {status}, {job.get('http_status')}, {job.get('status')}")
                if job["status"] == "COMPLETED":
                    return job["result"], {
                        "http": job["http_status"],
                        "polls": polls,
                        "wall_ms": round((time.perf_counter() - t0) * 1000, 2),
                        "duplicate_same_id": True,
                    }
                time.sleep(delays[min(polls - 1, len(delays) - 1)])
            raise RuntimeError("operation did not finish")

        results = []
        for i in range(5):
            tenant = f"devws{i}"
            status, _ = call("/api/login", {"tenant": tenant, "user": "alice"})
            if status != 200:
                raise RuntimeError("local dev login failed")
            project, first = mutate("/api/projects", {"name": "CI 修复示例（Python）", "sample": "ci_rounding"})
            path = "/api/projects/" + project["id"] + "/sessions"
            session, second = mutate(path, {"title": "Verify a sample copy"})
            checks = {}
            for name in ("pricing.py", "test_pricing.py"):
                status, file = call(path + "/" + session["id"] + "/file?path=" + name)
                checks[name] = (
                    status == 200
                    and hashlib.sha256(file["content"].encode()).digest()
                    == hashlib.sha256((samples / name).read_bytes()).digest()
                )
            api = Api(runtime.task_api, runtime.token(tenant, "alice"))
            denied = Api(runtime.task_api, runtime.token("other", "alice"))
            code_root, err_root = api.call("ListRepos", {"workspaceId": project["id"]})
            code_cross, _ = denied.call("ListRepos", {"workspaceId": project["id"]})
            multi, third = mutate("/api/projects", {"name": "Multi", "layout": "WORKSPACE_LAYOUT_MULTI"})
            multi_path = "/api/projects/" + multi["id"]
            empty = call(multi_path + "/repos")
            duplicate_multi, fourth = mutate(multi_path + "/sessions", {"title": "Empty multi"})
            empty_copy = call(multi_path + "/sessions/" + duplicate_multi["id"] + "/repos")
            code_foreign, _ = denied.call("ListRepos", {"workspaceId": multi["id"]})
            status, count = call("/api/sessions")
            info = {
                "sample": first,
                "open": second,
                "files_match": checks,
                "multi": third,
                "open_empty_multi": fourth,
                "empty_lists": [x[0] == 200 and x[1]["repos"] == [] for x in (empty, empty_copy)],
                "sessions": len(count),
                "root_error": err_root.get("code"),
                "foreign_status": [code_cross, code_foreign],
            }
            if (
                not all(checks.values())
                or not all(info["empty_lists"])
                or code_cross != 404
                or code_foreign != 404
                or code_root != 400
                or status != 200
                or len(count) != 2
            ):
                raise RuntimeError(repr(info))
            results.append(info)
        return results
    finally:
        if proc is not None:
            proc.terminate()
            proc.wait(timeout=20)
        if runtime is not None:
            runtime.down()
        else:
            run_script("down", "--root", str(root))


with tempfile.TemporaryDirectory(prefix="web-ws-e2e-") as temp:
    print(json.dumps(run(Path(temp)), indent=2))
