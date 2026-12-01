package server

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/agentruntime/coding-agent/internal/adminops"
)

type adminIdentity struct {
	Email string
	Kind  string // "password" | "user_rbac"
}

func (s *Server) setAdminCookie(c *gin.Context, sid string) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(adminops.AdminCookieName, sid, 86400, "/", "", s.cfg.SecureCookie, true)
}

func (s *Server) clearAdminCookie(c *gin.Context) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(adminops.AdminCookieName, "", -1, "/", "", s.cfg.SecureCookie, true)
}

func (s *Server) requireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		if s.adminAuth == nil || !s.adminAuth.Enabled() {
			abortMsg(c, http.StatusServiceUnavailable, "管理员认证未配置")
			return
		}
		csrfOK := c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead || c.GetHeader(csrfHeader) != ""
		if !csrfOK {
			abortMsg(c, http.StatusForbidden, "缺少 X-Coding-Web 头")
			return
		}

		// 1. Dedicated admin credential session (cw_admin)
		if cookie, err := c.Request.Cookie(adminops.AdminCookieName); err == nil && cookie.Value != "" {
			if sess, ok := s.adminAuth.LookupSession(cookie.Value); ok {
				c.Set("coding.admin", adminIdentity{Email: sess.Email, Kind: sess.Kind})
				c.Next()
				return
			}
		}

		// 2. Normal coding-web user session matching CODING_ADMINS RBAC allowlist
		if cookie, err := c.Request.Cookie(cookieName); err == nil && cookie.Value != "" {
			if sess, ok, err := s.sessions.lookup(cookie.Value); err == nil && ok {
				email := s.adminUserEmail(sess.Tenant, sess.User)
				if s.adminAuth.IsAllowedUser(sess.User, email) {
					actor := sess.User
					if email != "" {
						actor = email
					}
					c.Set("coding.admin", adminIdentity{Email: actor, Kind: "user_rbac"})
					c.Next()
					return
				}
				abortMsg(c, http.StatusForbidden, "管理员权限不足")
				return
			}
		}

		abortMsg(c, http.StatusUnauthorized, "管理员权限不足")
	}
}

func (s *Server) adminUserEmail(tenant, user string) string {
	if acc, err := s.readAccount(tenant, user); err == nil && acc.Primary != "" {
		return acc.Connections[acc.Primary].Email
	}
	return ""
}

func getAdmin(c *gin.Context) (adminIdentity, bool) {
	v, ok := c.Get("coding.admin")
	if !ok {
		return adminIdentity{}, false
	}
	id, ok := v.(adminIdentity)
	return id, ok
}

func (s *Server) adminRoutes(pub *gin.RouterGroup, r *gin.Engine) {
	pub.POST("/admin/v1/login", s.handleAdminLogin)
	pub.POST("/admin/v1/logout", s.handleAdminLogout)
	pub.GET("/admin/v1/session", s.handleAdminSession)

	adm := r.Group("/api/admin/v1", s.requireAdmin())
	get(adm, "/overview", s.handleAdminOverview)
	get(adm, "/telemetry/summary", s.handleAdminTelemetrySummary)
	get(adm, "/audit", s.handleAdminListAudit)
	get(adm, "/evolution/runs", s.handleAdminListRuns)
	get(adm, "/evolution/runs/:id", s.handleAdminGetRun)
	adm.POST("/evolution/runs", s.handleAdminTriggerRun)
	get(adm, "/evolution/candidates", s.handleAdminListCandidates)
	get(adm, "/evolution/candidates/:id", s.handleAdminGetCandidate)
	adm.POST("/evolution/candidates/import", s.handleAdminImportCandidate)
	adm.POST("/evolution/candidates/:id/promote", s.handleAdminPromoteCandidate)
	adm.POST("/evolution/candidates/:id/rollback", s.handleAdminRollbackCandidate)
	get(adm, "/evolution/trajectories/export", s.handleAdminExportTrajectories)
}

func (s *Server) handleAdminLogin(c *gin.Context) {
	if s.adminAuth == nil || !s.adminAuth.PasswordEnabled() {
		writeMsg(c, http.StatusServiceUnavailable, "管理员认证未配置")
		return
	}
	if c.GetHeader(csrfHeader) == "" {
		writeMsg(c, http.StatusForbidden, "缺少 X-Coding-Web 头")
		return
	}
	var req struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !readJSON(c, &req) {
		return
	}
	if strings.TrimSpace(req.Email) == "" || req.Password == "" {
		writeMsg(c, http.StatusBadRequest, "请填写管理员邮箱和密码")
		return
	}
	sess, err := s.adminAuth.Login(c.ClientIP(), req.Email, req.Password)
	if err != nil {
		if err == adminops.ErrTooManyAttempts {
			writeMsg(c, http.StatusTooManyRequests, "登录失败次数过多，请 5 分钟后再试")
			return
		}
		writeMsg(c, http.StatusUnauthorized, "管理员账号或密码错误")
		return
	}
	s.setAdminCookie(c, sess.ID)
	writeJSON(c, http.StatusOK, map[string]any{
		"authenticated": true,
		"email":         sess.Email,
		"kind":          sess.Kind,
	})
}

func (s *Server) handleAdminLogout(c *gin.Context) {
	if c.GetHeader(csrfHeader) == "" {
		writeMsg(c, http.StatusForbidden, "缺少 X-Coding-Web 头")
		return
	}
	if cookie, err := c.Request.Cookie(adminops.AdminCookieName); err == nil && cookie.Value != "" && s.adminAuth != nil {
		s.adminAuth.RevokeSession(cookie.Value)
	}
	s.clearAdminCookie(c)
	writeJSON(c, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminSession(c *gin.Context) {
	enabled := s.adminAuth != nil && s.adminAuth.Enabled()
	pwEnabled := s.adminAuth != nil && s.adminAuth.PasswordEnabled()
	if s.adminAuth != nil {
		if cookie, err := c.Request.Cookie(adminops.AdminCookieName); err == nil && cookie.Value != "" {
			if sess, ok := s.adminAuth.LookupSession(cookie.Value); ok {
				writeJSON(c, http.StatusOK, map[string]any{
					"enabled":          enabled,
					"password_enabled": pwEnabled,
					"authenticated":    true,
					"email":            sess.Email,
					"kind":             sess.Kind,
				})
				return
			}
		}
		if cookie, err := c.Request.Cookie(cookieName); err == nil && cookie.Value != "" {
			if sess, ok, err := s.sessions.lookup(cookie.Value); err == nil && ok {
				email := s.adminUserEmail(sess.Tenant, sess.User)
				if s.adminAuth.IsAllowedUser(sess.User, email) {
					actor := sess.User
					if email != "" {
						actor = email
					}
					writeJSON(c, http.StatusOK, map[string]any{
						"enabled":          enabled,
						"password_enabled": pwEnabled,
						"authenticated":    true,
						"email":            actor,
						"kind":             "user_rbac",
					})
					return
				}
			}
		}
	}
	writeJSON(c, http.StatusOK, map[string]any{
		"enabled":          enabled,
		"password_enabled": pwEnabled,
		"authenticated":    false,
	})
}

func (s *Server) handleAdminTelemetrySummary(c *gin.Context) {
	ctx, cancel := ctxTimeout(c.Request, 6*time.Second)
	defer cancel()
	if s.adminTelemetry == nil {
		writeJSON(c, http.StatusOK, adminops.TelemetrySummary{})
		return
	}
	writeJSON(c, http.StatusOK, s.adminTelemetry.Summary(ctx))
}

func (s *Server) handleAdminOverview(c *gin.Context) {
	ctx, cancel := ctxTimeout(c.Request, 8*time.Second)
	defer cancel()
	admin, _ := getAdmin(c)
	var summary adminops.TelemetrySummary
	if s.adminTelemetry != nil {
		summary = s.adminTelemetry.Summary(ctx)
	}
	candidates := []adminops.CandidateRecord{}
	auditEntries := []adminops.AuditEntry{}
	var regOverview adminops.RegistryOverview
	if s.adminEvolution != nil {
		if rows, err := s.adminEvolution.List(ctx, ""); err == nil {
			candidates = rows
		}
		if entries, err := s.adminEvolution.ListAudit(ctx, 20); err == nil {
			auditEntries = entries
		}
		regOverview = s.adminEvolution.RegistryOverview(ctx)
	}
	runnerState := map[string]any{
		"configured":     s.adminRunner != nil && s.adminRunner.Configured(),
		"max_budget_usd": s.adminRunner.MaxBudgetUSD(),
		"runs":           []map[string]any{},
	}
	if s.adminRunner != nil && s.adminRunner.Configured() {
		if runs, err := s.adminRunner.ListRuns(ctx); err == nil {
			runnerState["runs"] = runs
		} else {
			runnerState["error"] = "unreachable"
		}
	}
	writeJSON(c, http.StatusOK, map[string]any{
		"admin":      map[string]any{"email": admin.Email, "kind": admin.Kind},
		"telemetry":  summary,
		"registry":   regOverview,
		"candidates": candidates,
		"audit":      auditEntries,
		"runner":     runnerState,
	})
}

func (s *Server) handleAdminListAudit(c *gin.Context) {
	ctx, cancel := ctxTimeout(c.Request, 6*time.Second)
	defer cancel()
	entries, err := s.adminEvolution.ListAudit(ctx, 50)
	if err != nil {
		writeErr(c, http.StatusInternalServerError, err)
		return
	}
	writeJSON(c, http.StatusOK, map[string]any{"entries": entries})
}

func (s *Server) handleAdminListRuns(c *gin.Context) {
	if s.adminRunner == nil || !s.adminRunner.Configured() {
		writeJSON(c, http.StatusOK, map[string]any{
			"configured":     false,
			"max_budget_usd": 1.0,
			"runs":           []map[string]any{},
		})
		return
	}
	ctx, cancel := ctxTimeout(c.Request, 8*time.Second)
	defer cancel()
	runs, err := s.adminRunner.ListRuns(ctx)
	if err != nil {
		writeMsg(c, http.StatusBadGateway, "自进化执行器不可达")
		return
	}
	writeJSON(c, http.StatusOK, map[string]any{
		"configured":     true,
		"max_budget_usd": s.adminRunner.MaxBudgetUSD(),
		"runs":           runs,
	})
}

func (s *Server) handleAdminGetRun(c *gin.Context) {
	if s.adminRunner == nil || !s.adminRunner.Configured() {
		writeMsg(c, http.StatusServiceUnavailable, "自进化执行器未配置")
		return
	}
	ctx, cancel := ctxTimeout(c.Request, 8*time.Second)
	defer cancel()
	rec, err := s.adminRunner.GetRun(ctx, c.Param("id"))
	if err != nil {
		writeMsg(c, http.StatusNotFound, "运行记录不存在")
		return
	}
	writeJSON(c, http.StatusOK, rec)
}

func (s *Server) handleAdminTriggerRun(c *gin.Context) {
	if s.adminRunner == nil || !s.adminRunner.Configured() {
		writeMsg(c, http.StatusServiceUnavailable, "自进化执行器未配置")
		return
	}
	admin, _ := getAdmin(c)
	var req struct {
		Mode       string  `json:"mode"`
		BudgetUSD  float64 `json:"budget_usd"`
		MinSupport int     `json:"min_support"`
	}
	if !readJSON(c, &req) {
		return
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = "fixture"
	}
	if mode != "fixture" && mode != "gateway" {
		writeMsg(c, http.StatusBadRequest, "自进化运行模式只能是 fixture 或 gateway")
		return
	}
	if req.BudgetUSD < 0 || req.BudgetUSD > s.adminRunner.MaxBudgetUSD() {
		writeMsg(c, http.StatusBadRequest, "预算超过单次触发上限")
		return
	}
	ctx, cancel := ctxTimeout(c.Request, 10*time.Second)
	defer cancel()
	rec, err := s.adminRunner.TriggerRun(ctx, mode, req.BudgetUSD, req.MinSupport)
	if err != nil {
		writeMsg(c, http.StatusBadGateway, "触发自进化运行失败")
		return
	}
	runID, _ := rec["run_id"].(string)
	if s.adminEvolution != nil {
		_ = s.adminEvolution.RecordAudit(ctx, adminops.AuditEntry{
			CandidateID:   runID,
			Action:        "trigger_run",
			Actor:         admin.Email,
			TargetName:    fmt.Sprintf("evolution:%s", mode),
			BeforeVersion: "manual",
			AfterVersion:  fmt.Sprintf("budget=$%.2f", req.BudgetUSD),
			Reason:        "admin console trigger",
		})
	}
	writeJSON(c, http.StatusAccepted, rec)
}

func (s *Server) handleAdminListCandidates(c *gin.Context) {
	ctx, cancel := ctxTimeout(c.Request, 6*time.Second)
	defer cancel()
	rows, err := s.adminEvolution.ListFiltered(ctx, c.Query("status"), c.Query("kind"))
	if err != nil {
		writeErr(c, http.StatusInternalServerError, err)
		return
	}
	writeJSON(c, http.StatusOK, map[string]any{"candidates": rows})
}

func (s *Server) handleAdminGetCandidate(c *gin.Context) {
	ctx, cancel := ctxTimeout(c.Request, 6*time.Second)
	defer cancel()
	rec, err := s.adminEvolution.Get(ctx, c.Param("id"))
	if err != nil {
		writeMsg(c, http.StatusNotFound, "候选不存在")
		return
	}
	writeJSON(c, http.StatusOK, rec)
}

func (s *Server) handleAdminImportCandidate(c *gin.Context) {
	var rec adminops.CandidateRecord
	if !readJSON(c, &rec) {
		return
	}
	if strings.TrimSpace(rec.TargetKind) == "" {
		rec.TargetKind = adminops.TargetKindSkill
	}
	if rec.TargetKind == adminops.TargetKindModelPostTrain {
		if strings.TrimSpace(rec.TargetName) == "" {
			writeMsg(c, http.StatusBadRequest, "候选内容不合法")
			return
		}
		if strings.TrimSpace(rec.BaseModel) == "" || strings.TrimSpace(rec.AdapterRef) == "" || strings.TrimSpace(rec.EvalSetHash) == "" {
			writeMsg(c, http.StatusBadRequest, "后训练模型候选需提供 base_model、adapter_ref 与 eval_set_hash")
			return
		}
	} else if strings.TrimSpace(rec.TargetName) == "" || strings.TrimSpace(rec.UnifiedDiff) == "" {
		writeMsg(c, http.StatusBadRequest, "候选内容不合法")
		return
	}
	if strings.TrimSpace(rec.CandidateID) == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		rec.CandidateID = "cand_" + hex.EncodeToString(b)
	}
	ctx, cancel := ctxTimeout(c.Request, 6*time.Second)
	defer cancel()
	saved, err := s.adminEvolution.Import(ctx, rec)
	if err != nil {
		writeErr(c, http.StatusInternalServerError, err)
		return
	}
	writeJSON(c, http.StatusCreated, saved)
}

func (s *Server) handleAdminPromoteCandidate(c *gin.Context) {
	admin, _ := getAdmin(c)
	ctx, cancel := ctxTimeout(c.Request, 10*time.Second)
	defer cancel()
	updated, err := s.adminEvolution.Promote(ctx, c.Param("id"), admin.Email)
	if err != nil {
		switch err {
		case adminops.ErrCandidateNotFound:
			writeMsg(c, http.StatusNotFound, "候选不存在")
		case adminops.ErrCandidateContaminated:
			writeMsg(c, http.StatusConflict, "该候选命中评测集污染红线，禁止晋升")
		case adminops.ErrCandidateNotPromotable:
			writeMsg(c, http.StatusConflict, "该候选当前不可晋升，请确认状态为待审批且评测门禁已通过")
		case adminops.ErrRegistryUnavailable:
			writeMsg(c, http.StatusBadGateway, "Runtime Registry 写服务未就绪或拒绝了发布请求")
		default:
			writeErr(c, http.StatusInternalServerError, err)
		}
		return
	}
	writeJSON(c, http.StatusOK, updated)
}

func (s *Server) handleAdminRollbackCandidate(c *gin.Context) {
	admin, _ := getAdmin(c)
	var body struct {
		Reason string `json:"reason"`
	}
	_ = readJSON(c, &body)
	ctx, cancel := ctxTimeout(c.Request, 10*time.Second)
	defer cancel()
	updated, err := s.adminEvolution.Rollback(ctx, c.Param("id"), admin.Email, body.Reason)
	if err != nil {
		switch err {
		case adminops.ErrCandidateNotFound:
			writeMsg(c, http.StatusNotFound, "候选不存在")
		case adminops.ErrCandidateNotPromoted:
			writeMsg(c, http.StatusConflict, "仅已晋升候选支持回滚")
		case adminops.ErrMissingBaseline:
			writeMsg(c, http.StatusConflict, "缺少基线快照，无法回滚")
		case adminops.ErrRegistryUnavailable:
			writeMsg(c, http.StatusBadGateway, "Runtime Registry 写服务未就绪或拒绝了发布请求")
		default:
			writeErr(c, http.StatusInternalServerError, err)
		}
		return
	}
	writeJSON(c, http.StatusOK, updated)
}

func (s *Server) handleAdminExportTrajectories(c *gin.Context) {
	admin, _ := getAdmin(c)
	vote := strings.TrimSpace(c.Query("vote"))
	if vote != "" && vote != "up" && vote != "down" {
		writeMsg(c, http.StatusBadRequest, "vote 必须是 up、down 或空字符串")
		return
	}
	limit := 500
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		if parsed, err := strconv.Atoi(rawLimit); err == nil && parsed > 0 {
			limit = parsed
		}
	}
	settledOnly := c.Query("settled_only") == "1" || strings.EqualFold(c.Query("settled_only"), "true")
	rows, err := adminops.ExportSanitizedTrajectories(s.cfg.DataDir, adminops.ExportOptions{
		Vote:        vote,
		SettledOnly: settledOnly,
		Limit:       limit,
	})
	if err != nil {
		writeErr(c, http.StatusInternalServerError, err)
		return
	}
	if s.adminEvolution != nil {
		ctx, cancel := ctxTimeout(c.Request, 3*time.Second)
		_ = s.adminEvolution.RecordAudit(ctx, adminops.AuditEntry{
			Action:       "export_trajectories",
			Actor:        admin.Email,
			TargetName:   "coding_agent_trajectories",
			AfterVersion: fmt.Sprintf("count=%d", len(rows)),
			Reason:       strings.TrimSpace(c.Query("vote")),
		})
		cancel()
	}
	if strings.EqualFold(strings.TrimSpace(c.Query("format")), "json") {
		writeJSON(c, http.StatusOK, map[string]any{"count": len(rows), "trajectories": rows})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Type", "application/x-ndjson; charset=utf-8")
	c.Status(http.StatusOK)
	if c.Request.Method != http.MethodHead {
		_ = adminops.WriteTrajectoriesJSONL(c.Writer, rows)
	}
}
