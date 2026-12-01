package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/agentruntime/coding-agent/internal/adminops"
)

func TestAdminPostTrainGovernanceRBACAndTrajectoryExport(t *testing.T) {
	regSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/ListSkills"):
			_ = json.NewEncoder(w).Encode(map[string]any{"skills": []any{}})
		case strings.HasSuffix(r.URL.Path, "/ListModelProfiles"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"modelProfiles": []map[string]any{
					{"id": "local/qwen2.5-coder-7b-rft@2026-12", "version": "v1", "state": "RELEASE_STATE_DEFAULT"},
				},
			})
		case strings.HasSuffix(r.URL.Path, "/GetTenantPolicy"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenantPolicy": map[string]any{"version": "1", "document": map[string]any{"value": map[string]any{"isolated": true}}},
			})
		case strings.HasSuffix(r.URL.Path, "/Publish"):
			if r.Header.Get("Authorization") != "Bearer reg-pub-secret" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"name": body["name"], "version": "v2", "state": "RELEASE_STATE_SHADOW"})
		case strings.HasSuffix(r.URL.Path, "/Promote"):
			if r.Header.Get("Authorization") != "Bearer reg-pub-secret" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"previousDefaultVersion": "v1"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer regSrv.Close()

	hash, err := adminops.HashPassword("post-train-admin-01")
	if err != nil {
		t.Fatal(err)
	}

	ts, _, _, srv := newServerWith(t, func(c *Config) {
		c.Admin = AdminConfig{
			Email:         "ops-posttrain@example.com",
			PasswordHash:  hash,
			AllowedUsers:  []string{"admin-user"},
			RegistryURL:   regSrv.URL,
			RegistryToken: "reg-pub-secret",
		}
	})

	// Seed a tenant trajectory with sensitive tokens that must be scrubbed on export.
	tenantDir := filepath.Join(srv.cfg.DataDir, "acme")
	_ = os.MkdirAll(tenantDir, 0o755)
	_ = os.WriteFile(filepath.Join(tenantDir, "projects.json"), []byte(`[{"id":"p1","repo":"acme/service"}]`), 0o600)
	_ = os.WriteFile(filepath.Join(tenantDir, "sessions.json"), []byte(`[{"id":"s1","project_id":"p1","workspace_id":"p1--s1","pr_state":"merged"}]`), 0o600)
	tasksRaw, _ := json.Marshal([]map[string]any{
		{
			"id":         "tsk_export_1",
			"message":    "Fix token bug ghp_1234567890abcdef1234567890abcdef and Bearer secret_bearer_token_999",
			"created_at": time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC),
			"status":     "TASK_STATUS_DONE",
			"settled":    true,
			"feedback":   "up",
			"rounds":     4,
			"cost_usd":   0.02,
		},
	})
	_ = os.WriteFile(filepath.Join(tenantDir, "tasks-p1--s1.json"), tasksRaw, 0o600)

	// 1. Unauthenticated requests -> 401
	anon := newClient(t, ts.URL)
	if code, _, _ := anon.do(http.MethodGet, "/api/admin/v1/evolution/candidates", nil); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated candidates expected 401, got %d", code)
	}
	if code, _, _ := anon.do(http.MethodGet, "/api/admin/v1/evolution/trajectories/export", nil); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated export expected 401, got %d", code)
	}

	// 2. Non-admin workspace user -> 403 Forbidden
	regular := newClient(t, ts.URL)
	if code, _, raw := regular.do(http.MethodPost, "/api/login", map[string]string{"tenant": "acme", "user": "non-admin-bob"}); code != http.StatusOK {
		t.Fatalf("regular user login failed (%d): %s", code, raw)
	}
	if code, _, _ := regular.do(http.MethodGet, "/api/admin/v1/evolution/candidates", nil); code != http.StatusForbidden {
		t.Fatalf("non-admin candidates expected 403, got %d", code)
	}
	if code, _, _ := regular.do(http.MethodGet, "/api/admin/v1/evolution/trajectories/export", nil); code != http.StatusForbidden {
		t.Fatalf("non-admin export expected 403, got %d", code)
	}

	// 3. Authenticated admin can import, filter, promote, rollback model_profile_post_train, and export trajectories.
	adm := newClient(t, ts.URL)
	if code, _, raw := adm.do(http.MethodPost, "/api/admin/v1/login", map[string]any{
		"email":    "ops-posttrain@example.com",
		"password": "post-train-admin-01",
	}); code != http.StatusOK {
		t.Fatalf("admin login failed (%d): %s", code, raw)
	}

	// Missing base_model/adapter_ref/eval_set_hash -> 400
	if code, _, _ := adm.do(http.MethodPost, "/api/admin/v1/evolution/candidates/import", map[string]any{
		"target_kind": adminops.TargetKindModelPostTrain,
		"target_name": "local/incomplete@2026-12",
	}); code != http.StatusBadRequest {
		t.Fatalf("incomplete post-train import expected 400, got %d", code)
	}

	profileDoc := func(id string) map[string]any {
		return map[string]any{
			"id":           id,
			"vendor":       "qwen",
			"model":        "Qwen/Qwen2.5-Coder-7B-Instruct",
			"class":        "small",
			"tiers":        []map[string]any{{"name": "low"}},
			"capabilities": []string{"generate", "structured", "tools", "stream"},
			"cost":         map[string]any{"in_per_m": 0.05, "out_per_m": 0.12, "cache_read_per_m": 0.01},
			"freshness":    map[string]any{"price_at": "2026-12-01"},
		}
	}

	code, imported, raw := adm.do(http.MethodPost, "/api/admin/v1/evolution/candidates/import", map[string]any{
		"candidate_id":       "cand_http_posttrain",
		"target_kind":        adminops.TargetKindModelPostTrain,
		"target_name":        "local/qwen2.5-coder-7b-rft@2026-12",
		"baseline_version":   "zero-shot",
		"baseline_document":  profileDoc("local/qwen2.5-coder-7b-base@2026-12"),
		"candidate_document": profileDoc("local/qwen2.5-coder-7b-rft@2026-12"),
		"base_model":         "Qwen/Qwen2.5-Coder-7B-Instruct",
		"method":             "rft",
		"adapter_ref":        "/home/hanwen/ml-lab/runs/track3-coding-agent/coder-rft-merged",
		"eval_set_hash":      "sha256:clean50",
		"metrics_json": map[string]any{
			"contaminated": false,
			"samples":      50,
			"baseline_metrics": map[string]any{
				"pass_rate": 0.42, "schema_compliance_rate": 0.86, "step_success_rate": 0.50, "cost_per_task_usd": 0.008,
			},
			"candidate_metrics": map[string]any{
				"pass_rate": 0.76, "schema_compliance_rate": 0.96, "step_success_rate": 0.80, "cost_per_task_usd": 0.004,
			},
		},
		"matrix_report": map[string]any{"gate": map[string]any{"passed": true}},
	})
	if code != http.StatusCreated || imported["status"] != "pending_approval" {
		t.Fatalf("import failed (%d): %s", code, raw)
	}

	code, filtered, raw := adm.do(http.MethodGet, "/api/admin/v1/evolution/candidates?kind=model_profile_post_train", nil)
	cands, _ := filtered["candidates"].([]any)
	if code != http.StatusOK || len(cands) != 1 {
		t.Fatalf("filtered list failed (%d): %s", code, raw)
	}

	code, promoted, raw := adm.do(http.MethodPost, "/api/admin/v1/evolution/candidates/cand_http_posttrain/promote", map[string]any{})
	if code != http.StatusOK || promoted["status"] != "promoted" {
		t.Fatalf("promote failed (%d): %s", code, raw)
	}

	code, rolled, raw := adm.do(http.MethodPost, "/api/admin/v1/evolution/candidates/cand_http_posttrain/rollback", map[string]any{"reason": "canary check"})
	if code != http.StatusOK || rolled["status"] != "rolled_back" {
		t.Fatalf("rollback failed (%d): %s", code, raw)
	}

	// Trajectory export returns NDJSON with no-store and scrubbed secrets.
	reqExp, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/admin/v1/evolution/trajectories/export?vote=up&settled_only=true", nil)
	resExp, err := adm.http.Do(reqExp)
	if err != nil {
		t.Fatal(err)
	}
	defer resExp.Body.Close()
	if resExp.StatusCode != http.StatusOK || resExp.Header.Get("Cache-Control") != "no-store" || resExp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected export headers/status: %d %+v", resExp.StatusCode, resExp.Header)
	}
	var exportRawBuf [4096]byte
	n, _ := resExp.Body.Read(exportRawBuf[:])
	exportText := string(exportRawBuf[:n])
	if !strings.Contains(exportText, "tsk_export_1") || !strings.Contains(exportText, "[REDACTED_SECRET]") {
		t.Fatalf("unexpected export payload: %s", exportText)
	}
	if strings.Contains(exportText, "ghp_1234567890") || strings.Contains(exportText, "secret_bearer_token_999") {
		t.Fatalf("export payload leaked secrets: %s", exportText)
	}
}

func TestAdminUIStaticCSPConsistencyAndI18nParity(t *testing.T) {
	staticDir := filepath.Join("..", "web", "static")
	indexHTML, err := os.ReadFile(filepath.Join(staticDir, "index.html"))
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	adminJS, err := os.ReadFile(filepath.Join(staticDir, "admin-ui.js"))
	if err != nil {
		t.Fatalf("read admin-ui.js: %v", err)
	}
	i18nJS, err := os.ReadFile(filepath.Join(staticDir, "i18n.js"))
	if err != nil {
		t.Fatalf("read i18n.js: %v", err)
	}

	// CSP checks: no inline styles or external script/stylesheet origins.
	htmlStr := string(indexHTML)
	if strings.Contains(htmlStr, "<style") || strings.Contains(htmlStr, "style=") || strings.Contains(htmlStr, "http://") || strings.Contains(htmlStr, "https://") {
		t.Fatalf("index.html violates strict self-origin CSP: %s", htmlStr)
	}
	jsStr := string(adminJS)
	if strings.Contains(jsStr, "innerHTML") || strings.Contains(jsStr, "insertAdjacentHTML") {
		t.Fatalf("admin-ui.js should build DOM safely without innerHTML")
	}
	if regexp.MustCompile(`\bstyle\s*:`).MatchString(jsStr) || strings.Contains(jsStr, `setAttribute("style"`) {
		t.Fatalf("admin-ui.js must not set inline style attributes under style-src 'self'")
	}

	// Bilingual parity check for all admin.* keys referenced in admin-ui.js or defined in i18n.js.
	i18nStr := string(i18nJS)
	zhIdx := strings.Index(i18nStr, "const ZH = {")
	enIdx := strings.Index(i18nStr, "const EN = {")
	langsIdx := strings.Index(i18nStr, "export const LANGS")
	if zhIdx < 0 || enIdx <= zhIdx || langsIdx <= enIdx {
		t.Fatalf("unexpected i18n.js dictionary layout")
	}
	zhBlock := i18nStr[zhIdx:enIdx]
	enBlock := i18nStr[enIdx:langsIdx]

	keyRe := regexp.MustCompile(`"(admin\.[a-zA-Z0-9_.-]+)"\s*:`)
	zhKeys := map[string]bool{}
	for _, m := range keyRe.FindAllStringSubmatch(zhBlock, -1) {
		zhKeys[m[1]] = true
	}
	enKeys := map[string]bool{}
	for _, m := range keyRe.FindAllStringSubmatch(enBlock, -1) {
		enKeys[m[1]] = true
	}
	if len(zhKeys) < 30 {
		t.Fatalf("expected >= 30 admin.* keys in ZH, got %d", len(zhKeys))
	}
	for k := range zhKeys {
		if !enKeys[k] {
			t.Errorf("i18n.js missing EN key %q", k)
		}
	}
	for k := range enKeys {
		if !zhKeys[k] {
			t.Errorf("i18n.js missing ZH key %q", k)
		}
	}
	usedRe := regexp.MustCompile(`\bt\("(admin\.[a-zA-Z0-9_.-]+)"`)
	for _, m := range usedRe.FindAllStringSubmatch(jsStr, -1) {
		if !zhKeys[m[1]] || !enKeys[m[1]] {
			t.Errorf("admin-ui.js uses undefined i18n key %q", m[1])
		}
	}
}
