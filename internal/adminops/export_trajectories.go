package adminops

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9_]{16,}\b`),
	regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{16,}\b`),
	regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}\b`),
	regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`),
	regexp.MustCompile(`https?://[^\s:/@]+:[^\s/@]+@`),
	regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`),
	regexp.MustCompile(`\bGH_[A-Z0-9_]*KEY\s*=\s*\S+`),
}

// SanitizeTrajectoryText strips GitHub PATs, API keys, Bearer tokens, JWTs,
// and embedded URL credentials before any prompt/feedback metadata leaves coding-web.
func SanitizeTrajectoryText(s string) string {
	out := s
	for i, re := range secretPatterns {
		if i == 5 {
			out = re.ReplaceAllString(out, "https://[REDACTED_CREDENTIAL]@")
			continue
		}
		out = re.ReplaceAllString(out, "[REDACTED_SECRET]")
	}
	return out
}

func anonymizeID(prefix, raw string) string {
	sum := sha256.Sum256([]byte(prefix + ":" + strings.TrimSpace(raw)))
	return prefix + "_" + hex.EncodeToString(sum[:6])
}

// ExportOptions filters anonymized trajectory metadata exports.
type ExportOptions struct {
	Vote        string // "", "up", "down"
	SettledOnly bool
	Limit       int
}

// ExportedTrajectoryMeta summarizes a coding-web task trajectory + feedback signal
// with anonymized tenant/session hashes and scrubbed prompts.
type ExportedTrajectoryMeta struct {
	TrajectoryID    string  `json:"trajectory_id"`
	TenantHash      string  `json:"tenant_hash"`
	SessionHash     string  `json:"session_hash"`
	RepoSlug        string  `json:"repo_slug,omitempty"`
	TaskID          string  `json:"task_id"`
	Status          string  `json:"status"`
	Settled         bool    `json:"settled"`
	FeedbackVote    string  `json:"feedback_vote,omitempty"`
	PRAdopted       bool    `json:"pr_adopted"`
	PRState         string  `json:"pr_state,omitempty"`
	CIConclusion    string  `json:"ci_conclusion,omitempty"`
	Rounds          int     `json:"rounds"`
	CostUSD         float64 `json:"cost_usd"`
	Sandbox         string  `json:"sandbox,omitempty"`
	ModelPreference string  `json:"model_preference,omitempty"`
	PromptRedacted  string  `json:"prompt_redacted"`
	CreatedAt       string  `json:"created_at"`
	CreatedAtUnix   int64   `json:"created_at_unix"`
}

type exportProject struct {
	ID   string `json:"id"`
	Repo string `json:"repo"`
}

type exportSession struct {
	ID          string `json:"id"`
	ProjectID   string `json:"project_id"`
	WorkspaceID string `json:"workspace_id"`
	PRState     string `json:"pr_state"`
	PRNumber    int    `json:"pr_number"`
	CI          *struct {
		Conclusion string `json:"conclusion"`
	} `json:"ci"`
}

type exportTask struct {
	ID        string    `json:"id"`
	Message   string    `json:"message"`
	CreatedAt time.Time `json:"created_at"`
	Status    string    `json:"status"`
	Sandbox   string    `json:"sandbox"`
	Model     string    `json:"model"`
	CostUSD   float64   `json:"cost_usd"`
	Rounds    int       `json:"rounds"`
	Settled   bool      `json:"settled"`
	Feedback  string    `json:"feedback"`
}

// ExportSanitizedTrajectories scans coding-web's local metadata directory (never secrets/OAuth/environments)
// and returns anonymized trajectory + feedback records sorted newest-first.
func ExportSanitizedTrajectories(dataDir string, opts ExportOptions) ([]ExportedTrajectoryMeta, error) {
	if strings.TrimSpace(dataDir) == "" {
		return []ExportedTrajectoryMeta{}, nil
	}
	entries, err := os.ReadDir(dataDir)
	if errors.Is(err, os.ErrNotExist) {
		return []ExportedTrajectoryMeta{}, nil
	}
	if err != nil {
		return nil, err
	}

	limit := opts.Limit
	if limit <= 0 || limit > 2000 {
		limit = 500
	}
	wantVote := strings.TrimSpace(opts.Vote)

	out := make([]ExportedTrajectoryMeta, 0)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		tenant := entry.Name()
		if tenant == "admin" || tenant == "empty-hooks" || strings.HasPrefix(tenant, ".") {
			continue
		}
		tenantDir := filepath.Join(dataDir, tenant)

		var projects []exportProject
		_ = readJSONIfExists(filepath.Join(tenantDir, "projects.json"), &projects)
		projRepo := make(map[string]string, len(projects))
		for _, p := range projects {
			if p.Repo != "" {
				projRepo[p.ID] = p.Repo
			}
		}

		var sessions []exportSession
		_ = readJSONIfExists(filepath.Join(tenantDir, "sessions.json"), &sessions)
		if len(sessions) == 0 {
			continue
		}

		tHash := anonymizeID("ten", tenant)
		for _, sess := range sessions {
			if sess.WorkspaceID == "" {
				continue
			}
			var tasks []exportTask
			if err := readJSONIfExists(filepath.Join(tenantDir, "tasks-"+sess.WorkspaceID+".json"), &tasks); err != nil {
				continue
			}
			if len(tasks) == 0 {
				continue
			}
			sHash := anonymizeID("ses", tenant+"/"+sess.ID)
			repoSlug := projRepo[sess.ProjectID]
			prState := strings.ToLower(strings.TrimSpace(sess.PRState))
			prAdopted := prState == "merged"
			ciConclusion := ""
			if sess.CI != nil {
				ciConclusion = strings.ToLower(strings.TrimSpace(sess.CI.Conclusion))
			}

			for _, t := range tasks {
				if opts.SettledOnly && !t.Settled {
					continue
				}
				if wantVote != "" && t.Feedback != wantVote {
					continue
				}
				prompt := SanitizeTrajectoryText(strings.TrimSpace(t.Message))
				if len(prompt) > 600 {
					prompt = prompt[:600] + "..."
				}
				out = append(out, ExportedTrajectoryMeta{
					TrajectoryID:    anonymizeID("traj", tenant+"/"+sess.WorkspaceID+"/"+t.ID),
					TenantHash:      tHash,
					SessionHash:     sHash,
					RepoSlug:        repoSlug,
					TaskID:          t.ID,
					Status:          t.Status,
					Settled:         t.Settled,
					FeedbackVote:    t.Feedback,
					PRAdopted:       prAdopted,
					PRState:         prState,
					CIConclusion:    ciConclusion,
					Rounds:          t.Rounds,
					CostUSD:         t.CostUSD,
					Sandbox:         t.Sandbox,
					ModelPreference: t.Model,
					PromptRedacted:  prompt,
					CreatedAt:       t.CreatedAt.UTC().Format(time.RFC3339),
					CreatedAtUnix:   t.CreatedAt.UTC().UnixMilli(),
				})
			}
		}
	}

	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAtUnix != out[j].CreatedAtUnix {
			return out[i].CreatedAtUnix > out[j].CreatedAtUnix
		}
		return out[i].TrajectoryID < out[j].TrajectoryID
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// WriteTrajectoriesJSONL writes anonymized trajectory records as newline-delimited JSON.
func WriteTrajectoriesJSONL(w io.Writer, rows []ExportedTrajectoryMeta) error {
	for _, row := range rows {
		line, err := json.Marshal(row)
		if err != nil {
			return err
		}
		if _, err := w.Write(append(line, '\n')); err != nil {
			return err
		}
	}
	return nil
}

func readJSONIfExists(path string, dst any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	return json.Unmarshal(data, dst)
}
