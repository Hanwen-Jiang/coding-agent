package adminops

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newPostTrainTestRegistry(t *testing.T, published *[]map[string]any, promoted *[]map[string]any) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
			if r.Header.Get("Authorization") != "Bearer reg-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			*published = append(*published, body)
			ver := "v1"
			if len(*published) == 2 {
				ver = "v2"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"name": body["name"], "version": ver, "state": "RELEASE_STATE_SHADOW"})
		case strings.HasSuffix(r.URL.Path, "/Promote"):
			if r.Header.Get("Authorization") != "Bearer reg-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			*promoted = append(*promoted, body)
			_ = json.NewEncoder(w).Encode(map[string]any{"previousDefaultVersion": "v1"})
		default:
			http.NotFound(w, r)
		}
	}))
}

func sampleModelProfileDoc(id string) map[string]any {
	return map[string]any{
		"id":           id,
		"vendor":       "qwen",
		"model":        "Qwen/Qwen2.5-Coder-7B-Instruct",
		"class":        "small",
		"tiers":        []map[string]any{{"name": "low", "effort": "", "thinking_budget": 0}},
		"capabilities": []string{"generate", "structured", "tools", "stream"},
		"cost":         map[string]any{"in_per_m": 0.05, "out_per_m": 0.12, "cache_read_per_m": 0.01},
		"constraints":  map[string]any{"context_window": 8192, "max_output": 2048},
		"freshness":    map[string]any{"price_at": "2026-12-01"},
	}
}

func TestPostTrainModelCandidateLifecycleAndStateMachine(t *testing.T) {
	var published, promoted []map[string]any
	regSrv := newPostTrainTestRegistry(t, &published, &promoted)
	defer regSrv.Close()

	repo, err := OpenFileRepo(filepath.Join(t.TempDir(), "evolution.json"))
	if err != nil {
		t.Fatal(err)
	}
	mgr := NewEvolutionManager(repo, NewRegistryAdminClient(regSrv.URL, "reg-secret"))
	ctx := context.Background()

	cand, err := mgr.Import(ctx, CandidateRecord{
		CandidateID:       "cand_coder_rft_v1",
		TargetKind:        TargetKindModelPostTrain,
		TargetName:        "local/qwen2.5-coder-7b-rft@2026-12",
		BaselineVersion:   "zero-shot",
		BaselineDocument:  sampleModelProfileDoc("local/qwen2.5-coder-7b-base@2026-12"),
		CandidateDocument: sampleModelProfileDoc("local/qwen2.5-coder-7b-rft@2026-12"),
		BaseModel:         "Qwen/Qwen2.5-Coder-7B-Instruct",
		Method:            "rft",
		AdapterRef:        "/home/hanwen/ml-lab/runs/track3-coding-agent/coder-rft-merged",
		EvalSetHash:       "sha256:abcdef1234567890",
		MetricsJSON: map[string]any{
			"eval_set_name": "coding-agent-holdout-50",
			"samples":       50,
			"contaminated":  false,
			"baseline_metrics": map[string]any{
				"pass_rate":              0.40,
				"schema_compliance_rate": 0.85,
				"step_success_rate":      0.50,
				"cost_per_task_usd":      0.008,
			},
			"candidate_metrics": map[string]any{
				"pass_rate":              0.73,
				"schema_compliance_rate": 0.96,
				"step_success_rate":      0.78,
				"cost_per_task_usd":      0.004,
			},
		},
		MatrixReport: map[string]any{"gate": map[string]any{"passed": true}},
	})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if cand.Status != "pending_approval" || cand.UnifiedDiff == "" {
		t.Fatalf("unexpected imported candidate: status=%s diffLen=%d", cand.Status, len(cand.UnifiedDiff))
	}

	// Cannot rollback before promoting.
	if _, err := mgr.Rollback(ctx, cand.CandidateID, "ops@example.com", "early"); err != ErrCandidateNotPromoted {
		t.Fatalf("expected ErrCandidateNotPromoted, got %v", err)
	}

	// Promote publishes MODEL_PROFILE + promotes with registry_evaluation payload.
	promotedRec, err := mgr.Promote(ctx, cand.CandidateID, "ops@example.com")
	if err != nil {
		t.Fatalf("Promote failed: %v", err)
	}
	if promotedRec.Status != "promoted" || promotedRec.PromotedVersion != "v1" {
		t.Fatalf("unexpected promoted record: %+v", promotedRec)
	}
	if len(published) != 1 || published[0]["kind"] != "REGISTRY_KIND_MODEL_PROFILE" {
		t.Fatalf("expected REGISTRY_KIND_MODEL_PROFILE publish, got %+v", published)
	}
	if len(promoted) != 1 || promoted[0]["kind"] != "REGISTRY_KIND_MODEL_PROFILE" {
		t.Fatalf("expected REGISTRY_KIND_MODEL_PROFILE promote, got %+v", promoted)
	}

	// Cannot promote twice.
	if _, err := mgr.Promote(ctx, cand.CandidateID, "ops@example.com"); err != ErrCandidateNotPromotable {
		t.Fatalf("expected ErrCandidateNotPromotable on second promote, got %v", err)
	}

	// Rollback republishes baseline with waiver.
	rolledRec, err := mgr.Rollback(ctx, cand.CandidateID, "ops@example.com", "latency spike")
	if err != nil {
		t.Fatalf("Rollback failed: %v", err)
	}
	if rolledRec.Status != "rolled_back" || rolledRec.RollbackVersion != "v2" {
		t.Fatalf("unexpected rolled back record: %+v", rolledRec)
	}
	if len(published) != 2 || len(promoted) != 2 {
		t.Fatalf("expected 2 publish + 2 promote calls, got pub=%d prom=%d", len(published), len(promoted))
	}

	// RegistryOverview picks up PlatformModels.
	ov := mgr.RegistryOverview(ctx)
	if len(ov.PlatformModels) != 1 || ov.PlatformModels[0].ID != "local/qwen2.5-coder-7b-rft@2026-12" {
		t.Fatalf("unexpected platform models in overview: %+v", ov.PlatformModels)
	}

	// ListFiltered filters cleanly by kind.
	modelsOnly, err := mgr.ListFiltered(ctx, "", TargetKindModelPostTrain)
	if err != nil || len(modelsOnly) != 1 {
		t.Fatalf("ListFiltered model_profile_post_train failed: err=%v len=%d", err, len(modelsOnly))
	}
	skillsOnly, err := mgr.ListFiltered(ctx, "", TargetKindSkill)
	if err != nil || len(skillsOnly) != 0 {
		t.Fatalf("ListFiltered skill expected 0, got err=%v len=%d", err, len(skillsOnly))
	}
}

func TestPostTrainContaminationAndMetricGateRejection(t *testing.T) {
	var published, promoted []map[string]any
	regSrv := newPostTrainTestRegistry(t, &published, &promoted)
	defer regSrv.Close()

	repo, err := OpenFileRepo(filepath.Join(t.TempDir(), "evolution.json"))
	if err != nil {
		t.Fatal(err)
	}
	mgr := NewEvolutionManager(repo, NewRegistryAdminClient(regSrv.URL, "reg-secret"))
	ctx := context.Background()

	// 1. Contaminated candidate is forced to rejected_by_gate and blocked from Promote.
	contam, err := mgr.Import(ctx, CandidateRecord{
		CandidateID: "cand_contaminated",
		TargetKind:  TargetKindModelPostTrain,
		TargetName:  "local/bad-contaminated@2026-12",
		BaseModel:   "Qwen/Qwen2.5-Coder-7B-Instruct",
		Method:      "rft",
		AdapterRef:  "/tmp/bad",
		EvalSetHash: "sha256:bad",
		MetricsJSON: map[string]any{
			"contaminated":       true,
			"contamination_hits": []string{"django__django-11790"},
		},
		MatrixReport: map[string]any{"gate": map[string]any{"passed": true}},
	})
	if err != nil {
		t.Fatalf("Import contaminated: %v", err)
	}
	if contam.Status != "rejected_by_gate" {
		t.Fatalf("expected contaminated candidate status rejected_by_gate, got %s", contam.Status)
	}
	// Even if someone manually flips status back to pending_approval, Promote refuses contaminated record.
	contam.Status = "pending_approval"
	_, _ = repo.Upsert(ctx, contam)
	if _, err := mgr.Promote(ctx, contam.CandidateID, "ops@example.com"); err != ErrCandidateContaminated {
		t.Fatalf("expected ErrCandidateContaminated, got %v", err)
	}

	// 2. Regression on step_success_rate fails GatePassed even if gate.passed claims true.
	regressed, err := mgr.Import(ctx, CandidateRecord{
		CandidateID: "cand_regressed",
		TargetKind:  TargetKindModelPostTrain,
		TargetName:  "local/regressed@2026-12",
		BaseModel:   "Qwen/Qwen2.5-Coder-7B-Instruct",
		Method:      "full_loss_sft",
		AdapterRef:  "/tmp/reg",
		EvalSetHash: "sha256:reg",
		MetricsJSON: map[string]any{
			"contaminated": false,
			"baseline_metrics": map[string]any{
				"pass_rate":              0.50,
				"schema_compliance_rate": 0.90,
				"step_success_rate":      0.65,
			},
			"candidate_metrics": map[string]any{
				"pass_rate":              0.45,
				"schema_compliance_rate": 0.80,
				"step_success_rate":      0.55,
			},
		},
		MatrixReport: map[string]any{"gate": map[string]any{"passed": true}},
	})
	if err != nil {
		t.Fatalf("Import regressed: %v", err)
	}
	if regressed.Status != "rejected_by_gate" || regressed.GatePassed() {
		t.Fatalf("expected regressed candidate rejected_by_gate, got status=%s", regressed.Status)
	}
	if _, err := mgr.Promote(ctx, regressed.CandidateID, "ops@example.com"); err != ErrCandidateNotPromotable {
		t.Fatalf("expected ErrCandidateNotPromotable, got %v", err)
	}
	if len(published) != 0 || len(promoted) != 0 {
		t.Fatalf("expected zero Registry writes for rejected candidates, got pub=%d prom=%d", len(published), len(promoted))
	}
}

func TestExportSanitizedTrajectoriesRedactsSecretsAndTenants(t *testing.T) {
	dataDir := t.TempDir()
	tenantDir := filepath.Join(dataDir, "gh-alice-secret-org")
	if err := os.MkdirAll(tenantDir, 0o755); err != nil {
		t.Fatal(err)
	}

	projectsJSON, _ := json.Marshal([]map[string]any{
		{"id": "proj1", "repo": "acme/demo-repo"},
	})
	sessionsJSON, _ := json.Marshal([]map[string]any{
		{
			"id":           "s1",
			"project_id":   "proj1",
			"workspace_id": "proj1--s1",
			"pr_state":     "merged",
			"pr_number":    42,
			"ci":           map[string]any{"conclusion": "success"},
		},
	})
	tasksJSON, _ := json.Marshal([]map[string]any{
		{
			"id":         "tsk_1",
			"message":    "Fix auth with GH_TEST_ALL_KEY=supersecret123 and ghp_abcdefghijklmnopqrstuvwxyz123456 plus Bearer tok_1234567890 and https://alice:mypass@github.com/org/repo.git",
			"created_at": time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC),
			"status":     "TASK_STATUS_DONE",
			"sandbox":    "write_reversible",
			"model":      "balanced",
			"cost_usd":   0.04,
			"rounds":     3,
			"settled":    true,
			"feedback":   "up",
		},
		{
			"id":         "tsk_2",
			"message":    "Negative feedback run with sk-1234567890abcdefghij",
			"created_at": time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
			"status":     "TASK_STATUS_DONE",
			"settled":    true,
			"feedback":   "down",
		},
	})
	// Secrets in environments.json must never be read or leaked.
	envsJSON := `[{"id":"env1","secrets":[{"name":"API_KEY","sealed":"super-secret-env-value"}]}]`

	_ = os.WriteFile(filepath.Join(tenantDir, "projects.json"), projectsJSON, 0o600)
	_ = os.WriteFile(filepath.Join(tenantDir, "sessions.json"), sessionsJSON, 0o600)
	_ = os.WriteFile(filepath.Join(tenantDir, "tasks-proj1--s1.json"), tasksJSON, 0o600)
	_ = os.WriteFile(filepath.Join(tenantDir, "environments.json"), []byte(envsJSON), 0o600)

	rows, err := ExportSanitizedTrajectories(dataDir, ExportOptions{SettledOnly: true})
	if err != nil {
		t.Fatalf("ExportSanitizedTrajectories: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("expected 2 exported trajectories, got %d", len(rows))
	}
	var buf strings.Builder
	if err := WriteTrajectoriesJSONL(&buf, rows); err != nil {
		t.Fatalf("WriteTrajectoriesJSONL: %v", err)
	}
	out := buf.String()
	for _, forbidden := range []string{
		"gh-alice-secret-org",
		"supersecret123",
		"ghp_abcdefghijklmnopqrstuvwxyz123456",
		"tok_1234567890",
		"alice:mypass",
		"sk-1234567890abcdefghij",
		"super-secret-env-value",
	} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("exported JSONL leaked sensitive string %q: %s", forbidden, out)
		}
	}
	if !strings.HasPrefix(rows[0].TenantHash, "ten_") || !strings.HasPrefix(rows[0].SessionHash, "ses_") {
		t.Fatalf("expected anonymized tenant/session hashes, got %+v", rows[0])
	}
	if !rows[0].PRAdopted || rows[0].FeedbackVote != "up" {
		t.Fatalf("expected PRAdopted=true and FeedbackVote=up on first row, got %+v", rows[0])
	}

	// Vote filter
	upOnly, err := ExportSanitizedTrajectories(dataDir, ExportOptions{Vote: "up"})
	if err != nil || len(upOnly) != 1 || upOnly[0].TaskID != "tsk_1" {
		t.Fatalf("expected 1 up-voted trajectory, got err=%v rows=%+v", err, upOnly)
	}
}
