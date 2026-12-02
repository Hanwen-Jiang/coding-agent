#!/home/hanwen/ml-lab/.venv-train/bin/python
"""End-to-end #/admin governance verification against a real coding-web binary.

Starts a local mock Registry/TaskAPI HTTP server + real `coding-web` binary on :8095
(or fallback free port if :8095 is already bound), imports the real post-training candidate
from `docs/plan/evidence/post-training-rft-20261201/admin_candidate_payload.json`,
verifies `#/admin` HTML + API overview, executes Approve & Promote + Rollback, checks the
operator audit trail + anonymized trajectory export, and writes
`docs/plan/evidence/post-training-rft-20261201/admin_governance_verification.json`.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import urllib.error
import urllib.request

REPO_ROOT = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = REPO_ROOT / "docs" / "plan" / "evidence" / "post-training-rft-20261201"
DEFAULT_CANDIDATE_PATH = EVIDENCE_DIR / "admin_candidate_payload.json"
DEFAULT_OUT_PATH = EVIDENCE_DIR / "admin_governance_verification.json"


def _free_port(preferred: int = 0) -> int:
    if preferred > 0:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", preferred)) != 0:
                return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _go_env() -> dict[str, str]:
    env = os.environ.copy()
    go_bin = str(Path.home() / ".local" / "go1.26.5" / "bin")
    local_bin = str(Path.home() / ".local" / "bin")
    env["PATH"] = f"{go_bin}:{local_bin}:{env.get('PATH', '')}"
    env.setdefault("GOPROXY", "https://goproxy.cn,direct")
    return env


class _MockRegistryState:
    def __init__(self) -> None:
        self.published: list[dict[str, Any]] = []
        self.promoted: list[dict[str, Any]] = []


def _start_mock_registry(state: _MockRegistryState, target_name: str) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/healthz":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            self._send_json(404, {"error": "not found"})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
            if self.path.endswith("/ListSkills"):
                self._send_json(200, {"skills": []})
            elif self.path.endswith("/ListModelProfiles"):
                self._send_json(
                    200,
                    {
                        "modelProfiles": [
                            {
                                "id": target_name,
                                "version": f"v{len(state.promoted)}" if state.promoted else "v0",
                                "state": "RELEASE_STATE_DEFAULT",
                            }
                        ]
                    },
                )
            elif self.path.endswith("/GetTenantPolicy"):
                self._send_json(200, {"tenantPolicy": {"version": "1", "document": {"value": {"isolated": True}}}})
            elif self.path.endswith("/Publish"):
                state.published.append(body)
                self._send_json(
                    200,
                    {"name": body.get("name", ""), "version": f"v{len(state.published)}", "state": "RELEASE_STATE_SHADOW"},
                )
            elif self.path.endswith("/Promote"):
                state.promoted.append(body)
                self._send_json(200, {"previousDefaultVersion": "v1"})
            else:
                self._send_json(404, {"error": "unknown rpc"})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class _SessionHTTP:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())

    def request(self, method: str, path: str, body: Any = None) -> tuple[int, dict[str, str], str]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"X-Coding-Web": "1"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=10) as resp:
                return resp.status, dict(resp.headers), resp.read().decode("utf-8")
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read().decode("utf-8")


def main() -> int:
    assert DEFAULT_CANDIDATE_PATH.exists(), f"Missing {DEFAULT_CANDIDATE_PATH}; run eval_subtask_routing.py first"
    cand_payload = json.loads(DEFAULT_CANDIDATE_PATH.read_text(encoding="utf-8"))

    env = _go_env()
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        bin_path = tmp_dir / "coding-web"
        subprocess.run(
            ["go", "build", "-o", str(bin_path), "./cmd/coding-web"],
            cwd=REPO_ROOT,
            env=env,
            check=True,
        )

        pw = "track3-admin-verify-2026!"
        pw_hash = subprocess.check_output(
            [str(bin_path), "admin-hash"],
            input=pw + "\n",
            text=True,
        ).strip()

        reg_state = _MockRegistryState()
        mock_srv = _start_mock_registry(reg_state, cand_payload["target_name"])
        mock_url = f"http://127.0.0.1:{mock_srv.server_address[1]}"
        web_port = _free_port(8095)
        web_url = f"http://127.0.0.1:{web_port}"

        data_dir = tmp_dir / "data"
        ws_dir = tmp_dir / "ws"
        # Seed a sample tenant task with a synthetic secret to verify redaction on export.
        sample_tenant = data_dir / "sys-evolution"
        sample_tenant.mkdir(parents=True, exist_ok=True)
        (sample_tenant / "projects.json").write_text(json.dumps([{"id": "p1", "repo": "track3-train/decimal-pricing"}]), encoding="utf-8")
        (sample_tenant / "sessions.json").write_text(
            json.dumps([{"id": "s1", "project_id": "p1", "workspace_id": "p1--s1", "pr_state": "merged"}]),
            encoding="utf-8",
        )
        (sample_tenant / "tasks-p1--s1.json").write_text(
            json.dumps(
                [
                    {
                        "id": "tsk_flywheel_1",
                        "message": "Fix rounding with ghp_1234567890abcdef1234567890abcdef",
                        "created_at": "2026-12-01T10:00:00Z",
                        "status": "TASK_STATUS_DONE",
                        "settled": True,
                        "feedback": "up",
                        "rounds": 4,
                        "cost_usd": 0.004,
                    }
                ]
            ),
            encoding="utf-8",
        )

        web_env = env.copy()
        web_env.update(
            {
                "CODING_ADDR": f"127.0.0.1:{web_port}",
                "CODING_TASK_API": mock_url,
                "CODING_WORKSPACES": "local",
                "CODING_WORKSPACE_ROOT": str(ws_dir),
                "CODING_DATA_DIR": str(data_dir),
                "CODING_DEV_LOGIN": "1",
                "AR_DEV_SIGNING_KEY": "track3-dev-signing-key-not-prod",
                "CODING_ADMIN_EMAIL": "ops-track3@example.com",
                "CODING_ADMIN_PASSWORD_HASH": pw_hash,
                "CODING_ADMIN_REGISTRY_URL": mock_url,
                "CODING_ADMIN_REGISTRY_TOKEN": "reg-e2e-token",
            }
        )
        proc = subprocess.Popen([str(bin_path)], env=web_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            http = _SessionHTTP(web_url)
            for _ in range(40):
                try:
                    st, _, body = http.request("GET", "/healthz")
                    if st == 200 and body.strip() == "ok":
                        break
                except Exception:
                    pass
                time.sleep(0.25)
            else:
                raise RuntimeError("coding-web failed healthz")

            # Verify #/admin static HTML loads with strict self-origin CSP
            st_html, hdr_html, html_body = http.request("GET", "/")
            assert st_html == 200 and "admin-ui.js" in html_body
            csp = hdr_html.get("Content-Security-Policy", "")
            assert "script-src 'self'" in csp and "style-src 'self'" in csp

            # Login as admin
            st_login, _, raw_login = http.request(
                "POST", "/api/admin/v1/login", {"email": "ops-track3@example.com", "password": pw}
            )
            assert st_login == 200, f"Login failed: {st_login} {raw_login}"

            # Import post-training candidate
            st_imp, _, raw_imp = http.request("POST", "/api/admin/v1/evolution/candidates/import", cand_payload)
            assert st_imp == 201, f"Import failed: {st_imp} {raw_imp}"
            imported = json.loads(raw_imp)
            assert imported["status"] == "pending_approval"
            cid = imported["candidate_id"]

            # Overview check
            st_ov, _, raw_ov = http.request("GET", "/api/admin/v1/overview")
            assert st_ov == 200
            ov = json.loads(raw_ov)
            assert any(c["candidate_id"] == cid for c in ov["candidates"])

            # Promote
            st_prom, _, raw_prom = http.request("POST", f"/api/admin/v1/evolution/candidates/{cid}/promote", {})
            assert st_prom == 200, f"Promote failed: {st_prom} {raw_prom}"
            promoted = json.loads(raw_prom)
            assert promoted["status"] == "promoted"

            # Rollback
            st_rb, _, raw_rb = http.request(
                "POST",
                f"/api/admin/v1/evolution/candidates/{cid}/rollback",
                {"reason": "e2e governance rollback verification"},
            )
            assert st_rb == 200, f"Rollback failed: {st_rb} {raw_rb}"
            rolled = json.loads(raw_rb)
            assert rolled["status"] == "rolled_back"

            # Export sanitized trajectories
            st_exp, hdr_exp, raw_exp = http.request("GET", "/api/admin/v1/evolution/trajectories/export?vote=up")
            assert st_exp == 200 and hdr_exp.get("Cache-Control") == "no-store"
            assert "[REDACTED_SECRET]" in raw_exp and "ghp_1234567890" not in raw_exp

            # Audit trail
            st_aud, _, raw_aud = http.request("GET", "/api/admin/v1/audit")
            assert st_aud == 200
            audit_entries = json.loads(raw_aud)["entries"]

            result = {
                "coding_web_port": web_port,
                "csp_header": csp,
                "candidate_id": cid,
                "target_name": imported["target_name"],
                "import_status": imported["status"],
                "promoted_status": promoted["status"],
                "promoted_version": promoted["promoted_version"],
                "rolled_back_status": rolled["status"],
                "rollback_version": rolled["rollback_version"],
                "registry_publish_calls": len(reg_state.published),
                "registry_promote_calls": len(reg_state.promoted),
                "trajectory_export_redacted": "[REDACTED_SECRET]" in raw_exp and "ghp_1234567890" not in raw_exp,
                "audit_actions": [e["action"] for e in audit_entries],
            }
            DEFAULT_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
            DEFAULT_OUT_PATH.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
            print(json.dumps(result, indent=2))
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            mock_srv.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
