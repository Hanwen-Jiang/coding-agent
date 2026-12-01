// Admin Observability & Self-Evolution Console mounted cleanly on #/admin without modifying app.js.
import { lang, setLang, t } from "./i18n.js";

const CONSOLE_ID = "admin-console";
let state = {
  loading: false,
  session: null,
  overview: null,
  statusFilter: "",
  kindFilter: "",
  error: "",
  busyID: "",
  runBusy: false,
  runMode: "fixture",
  runBudget: "0.0",
  expandedRun: null,
};

function isAdminRoute() {
  const hash = (location.hash || "").toLowerCase();
  const path = (location.pathname || "").toLowerCase();
  return hash.startsWith("#/admin") || path === "/admin" || path.startsWith("/admin/");
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === "class") {
      node.className = v;
    } else if (typeof v === "boolean") {
      node.setAttribute(k, v ? "" : "false");
      if (k in node) node[k] = v;
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.append(ch instanceof Node ? ch : document.createTextNode(String(ch)));
  }
  return node;
}

async function requestJSON(method, url, body) {
  const headers = { "X-Coding-Web": "1" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    credentials: "same-origin",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function badgeClass(status) {
  if (["promoted", "ok", "true", "pending_approval"].includes(status)) {
    return status === "pending_approval" ? "admin-badge warn" : "admin-badge ok";
  }
  if (["rejected_by_gate", "err", "false", "rolled_back"].includes(status)) {
    return status === "rolled_back" ? "admin-badge warn" : "admin-badge err";
  }
  return "admin-badge";
}

function sparklineSVG(points) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "admin-spark");
  svg.setAttribute("viewBox", "0 0 200 44");
  svg.setAttribute("preserveAspectRatio", "none");
  if (!points || points.length < 2) {
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", "0");
    line.setAttribute("y1", "36");
    line.setAttribute("x2", "200");
    line.setAttribute("y2", "36");
    line.setAttribute("stroke", "#cbd5e1");
    line.setAttribute("stroke-width", "1.5");
    svg.appendChild(line);
    return svg;
  }
  const vals = points.map((p) => Number(p.value || 0));
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const coords = vals
    .map((v, i) => {
      const x = (i / (vals.length - 1)) * 196 + 2;
      const y = 38 - ((v - min) / span) * 32;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const poly = document.createElementNS(svgNS, "polyline");
  poly.setAttribute("fill", "none");
  poly.setAttribute("stroke", "#2563eb");
  poly.setAttribute("stroke-width", "2");
  poly.setAttribute("points", coords);
  svg.appendChild(poly);
  return svg;
}

function candidateContaminated(cand) {
  const m = cand.metrics_json || {};
  const gate = (cand.matrix_report || {}).gate || {};
  if (m.contaminated === true || gate.contaminated === true) return true;
  if (Array.isArray(m.contamination_hits) && m.contamination_hits.length > 0) return true;
  if (Array.isArray(gate.contamination_hits) && gate.contamination_hits.length > 0) return true;
  return Number(m.contamination_count || 0) > 0;
}

function fmtMetricVal(val, kind) {
  if (val === undefined || val === null || Number.isNaN(Number(val))) return "--";
  const n = Number(val);
  if (kind === "pct") return `${(n * 100).toFixed(1)}%`;
  if (kind === "ms") return `${Math.round(n)} ms`;
  if (kind === "usd") return `$${n.toFixed(4)}`;
  return n.toFixed(2);
}

function fmtMetricDelta(base, cand, kind) {
  if (base === undefined || base === null || cand === undefined || cand === null) return "--";
  const d = Number(cand) - Number(base);
  if (Number.isNaN(d)) return "--";
  const sign = d > 0 ? "+" : "";
  if (kind === "pct") return `${sign}${(d * 100).toFixed(1)} pp`;
  if (kind === "ms") return `${sign}${Math.round(d)} ms`;
  if (kind === "usd") return `${sign}$${d.toFixed(4)}`;
  return `${sign}${d.toFixed(2)}`;
}

function postTrainComparisonView(cand) {
  const m = cand.metrics_json || {};
  const base = m.baseline_metrics || {};
  const abl = m.ablation_metrics || {};
  const curr = m.candidate_metrics || {};
  const hasAbl = Object.keys(abl).length > 0;
  const rows = [
    { key: "pass_rate", label: t("admin.metricPassRate"), kind: "pct" },
    { key: "schema_compliance_rate", label: t("admin.metricSchemaCompliance"), kind: "pct" },
    { key: "step_success_rate", label: t("admin.metricStepSuccess"), kind: "pct" },
    { key: "obs_hallucination_rate", label: t("admin.metricObsHallucination"), kind: "pct" },
    { key: "avg_wasted_turns", label: t("admin.metricWastedTurns"), kind: "num" },
    { key: "latency_p95_ms", label: t("admin.metricLatencyP95"), kind: "ms" },
    { key: "cost_per_task_usd", label: t("admin.metricCostPerTask"), kind: "usd" },
  ].filter((r) => base[r.key] !== undefined || curr[r.key] !== undefined || abl[r.key] !== undefined);

  const contaminated = candidateContaminated(cand);
  const shortHash = cand.eval_set_hash ? String(cand.eval_set_hash).slice(0, 12) : "--";

  const metaPills = el(
    "div",
    { class: "admin-pill-row" },
    el("span", { class: "admin-badge" }, `${t("admin.baseModel")}: ${cand.base_model || "--"}`),
    el("span", { class: "admin-badge" }, `${t("admin.method")}: ${cand.method || "rft"}`),
    el("span", { class: "admin-badge" }, `${t("admin.evalHash")}: ${shortHash}`),
    cand.adapter_ref ? el("span", { class: "admin-badge" }, `${t("admin.adapterRef")}: ${cand.adapter_ref}`) : null,
    el("span", { class: badgeClass(contaminated ? "err" : "ok") }, contaminated ? t("admin.firewallBlocked") : t("admin.firewallClean"))
  );

  if (rows.length === 0) return metaPills;

  const table = el(
    "table",
    { class: "admin-table admin-posttrain-table" },
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", {}, t("admin.metricCol")),
        el("th", {}, t("admin.baselineCol")),
        hasAbl ? el("th", {}, t("admin.ablationCol")) : null,
        el("th", {}, t("admin.candidateCol")),
        el("th", {}, t("admin.deltaCol"))
      )
    ),
    el(
      "tbody",
      {},
      ...rows.map((r) =>
        el(
          "tr",
          {},
          el("td", {}, r.label),
          el("td", {}, fmtMetricVal(base[r.key], r.kind)),
          hasAbl ? el("td", {}, fmtMetricVal(abl[r.key], r.kind)) : null,
          el("td", { class: "admin-strong-cell" }, fmtMetricVal(curr[r.key], r.kind)),
          el("td", {}, fmtMetricDelta(base[r.key], curr[r.key], r.kind))
        )
      )
    )
  );
  return el("div", { class: "admin-posttrain-box" }, metaPills, table);
}

function diffView(diffText) {
  const pre = el("pre", { class: "admin-diff" });
  for (const line of String(diffText || "").split("\n")) {
    let cls = "admin-diff-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls += " add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls += " del";
    else if (line.startsWith("@@")) cls += " hunk";
    pre.appendChild(el("div", { class: cls }, line || " "));
  }
  return pre;
}

async function refreshData() {
  state.loading = true;
  state.error = "";
  render();
  try {
    state.session = await requestJSON("GET", "/api/admin/v1/session");
    if (state.session.authenticated) {
      state.overview = await requestJSON("GET", "/api/admin/v1/overview");
    } else {
      state.overview = null;
    }
  } catch (err) {
    state.error = err.message || String(err);
  } finally {
    state.loading = false;
    render();
  }
}

function renderLogin() {
  let emailInput, passInput, formErr;
  const form = el(
    "form",
    {
      class: "admin-login-card",
      onSubmit: async (e) => {
        e.preventDefault();
        formErr.textContent = "";
        formErr.hidden = true;
        try {
          await requestJSON("POST", "/api/admin/v1/login", {
            email: emailInput.value.trim(),
            password: passInput.value,
          });
          await refreshData();
        } catch (err) {
          formErr.textContent = err.message || String(err);
          formErr.hidden = false;
        }
      },
    },
    el("h2", {}, t("admin.loginTitle")),
    el("p", { class: "admin-muted" }, t("admin.loginLead")),
    (formErr = el("div", { class: "admin-alert", hidden: true })),
    el(
      "div",
      { class: "admin-field" },
      el("label", { for: "admin-email-input" }, t("admin.email")),
      (emailInput = el("input", { id: "admin-email-input", type: "email", required: true, autocomplete: "username" }))
    ),
    el(
      "div",
      { class: "admin-field" },
      el("label", { for: "admin-password-input" }, t("admin.password")),
      (passInput = el("input", { id: "admin-password-input", type: "password", required: true, autocomplete: "current-password" }))
    ),
    el("button", { class: "admin-btn primary", type: "submit" }, t("admin.signIn"))
  );
  return form;
}

function renderOverview() {
  const ov = state.overview || {};
  const tel = ov.telemetry || {};
  const vm = tel.victoria_metrics || {};
  const gf = tel.grafana || {};
  const api = tel.task_api || {};
  const cr = tel.crawler || {};
  const crM = cr.metrics || {};
  const comp = tel.companion_metrics || {};
  const reg = ov.registry || {};
  const alerts = tel.alerts || [];
  const cdInfra = tel.coding_dance_infra || null;
  const runnerState = ov.runner || {};
  const auditEntries = ov.audit || [];
  const allCandidates = ov.candidates || [];
  const filtered = allCandidates.filter((c) => {
    if (state.statusFilter && c.status !== state.statusFilter) return false;
    if (state.kindFilter && (c.target_kind || "skill") !== state.kindFilter) return false;
    return true;
  });

  const alertsCard = el(
    "div",
    { class: "admin-card" },
    el("h3", {}, `${t("admin.alertsTitle")} (${alerts.length})`),
    alerts.length === 0
      ? el("span", { class: "admin-badge ok" }, t("admin.noAlerts"))
      : el(
          "div",
          {},
          ...alerts.map((al) =>
            el(
              "div",
              { class: "admin-alert-row" },
              el(
                "div",
                { class: "admin-title-group" },
                el("span", { class: badgeClass(al.severity === "critical" || al.state === "firing" ? "err" : "warn") }, `${al.severity || "warn"} · ${al.state || "active"}`),
                el("strong", {}, al.name || "alert"),
                al.service ? el("span", { class: "admin-badge" }, al.service) : null
              ),
              el("span", { class: "admin-muted" }, al.summary || al.since || "")
            )
          )
        )
  );

  const metricCards = el(
    "div",
    { class: "admin-grid" },
    el(
      "div",
      { class: "admin-card" },
      el("h3", {}, t("admin.taskApi")),
      el("div", { class: "admin-stat-value" }, api.healthy ? "OK" : t("admin.offline")),
      el("span", { class: badgeClass(String(!!api.healthy)) }, api.latency_ms !== undefined ? `${api.latency_ms} ms` : "n/a")
    ),
    el(
      "div",
      { class: "admin-card" },
      el("h3", {}, "VictoriaMetrics"),
      el("div", { class: "admin-stat-value" }, vm.targets_up !== undefined ? String(vm.targets_up) : vm.available ? "UP" : t("admin.offline")),
      el("p", { class: "admin-muted" }, `${t("admin.targetsUp")} · OTel ${Number(vm.otel_spans_per_sec || 0).toFixed(2)} spans/s`)
    ),
    el(
      "div",
      { class: "admin-card" },
      el("h3", {}, "Grafana"),
      el("div", { class: "admin-stat-value" }, gf.available ? `v${gf.version || "ready"}` : t("admin.offline")),
      el("p", { class: "admin-muted" }, `${t("admin.dashboards")}: ${(tel.dashboards || []).length} · ${gf.database || "observability"}`)
    ),
    el(
      "div",
      { class: "admin-card" },
      el("h3", {}, t("admin.crawlerGateway")),
      el("div", { class: "admin-stat-value" }, cr.available ? `${cr.upstream_search || "ok"}` : t("admin.offline")),
      el("p", { class: "admin-muted" }, `${t("admin.cacheHits")}: ${crM.cache_hits || 0} · ${t("admin.blockedReq")}: ${crM.blocked_requests || 0}`)
    ),
    el(
      "div",
      { class: "admin-card" },
      el("h3", {}, t("admin.codingDanceMetrics")),
      el("div", { class: "admin-stat-value" }, String(comp.hint_checks || 0)),
      el(
        "p",
        { class: "admin-muted" },
        `${t("admin.prompts")}: ${comp.consent_prompts || 0} · ${t("admin.revealed")}: ${comp.hints_revealed || 0} · ${t("admin.blocked")}: ${comp.consent_blocked || 0}`
      )
    )
  );

  const seriesSection =
    (tel.series || []).length > 0
      ? el(
          "div",
          { class: "admin-grid" },
          ...(tel.series || []).map((s) =>
            el(
              "div",
              { class: "admin-card" },
              el("h3", {}, s.label || s.name),
              el("div", { class: "admin-stat-value" }, s.latest !== undefined && s.latest !== null ? `${Number(s.latest).toFixed(2)} ${s.unit || ""}` : "--"),
              sparklineSVG(s.points || [])
            )
          )
        )
      : null;

  const regSection = el(
    "div",
    { class: "admin-card" },
    el("h3", {}, t("admin.registryTitle")),
    el(
      "p",
      { class: "admin-muted" },
      `${t("admin.isolatedTenant")}: sys-evolution (${reg.sys_evolution_policy?.version || "unseeded"}) · ${t("admin.platformSkills")}: ${(reg.platform_skills || []).length} · ${t("admin.platformModels")}: ${(reg.platform_models || []).length}`
    ),
    el(
      "div",
      { class: "admin-pill-row" },
      ...(reg.platform_skills || []).map((sk) => el("span", { class: "admin-badge ok" }, `${sk.name} · ${sk.version}`)),
      ...(reg.platform_models || []).map((mp) => el("span", { class: "admin-badge ok" }, `${mp.id} · ${mp.version} (${mp.state || "default"})`)),
      ...(reg.sys_evolution_skills || []).map((sk) => el("span", { class: "admin-badge warn" }, `${sk.name} (${sk.version})`))
    )
  );

  const statuses = ["", "pending_approval", "promoted", "rolled_back", "rejected_by_gate"];
  const kinds = [
    { id: "", label: t("admin.kindAll") },
    { id: "skill", label: t("admin.kindSkill") },
    { id: "model_profile_post_train", label: t("admin.kindPostTrain") },
  ];
  const filterRow = el(
    "div",
    { class: "admin-toolbar" },
    el("h3", {}, `${t("admin.evolutionQueue")} (${filtered.length})`),
    el(
      "div",
      { class: "admin-filter-group" },
      ...kinds.map((kd) =>
        el(
          "button",
          {
            type: "button",
            class: `admin-btn${state.kindFilter === kd.id ? " active" : ""}`,
            onClick: () => {
              state.kindFilter = kd.id;
              render();
            },
          },
          kd.label
        )
      ),
      ...statuses.map((st) =>
        el(
          "button",
          {
            type: "button",
            class: `admin-btn${state.statusFilter === st ? " active" : ""}`,
            onClick: () => {
              state.statusFilter = st;
              render();
            },
          },
          st || t("admin.all")
        )
      )
    )
  );

  const candidateCards = filtered.map((cand) => {
    const gate = (cand.matrix_report || {}).gate || {};
    const busy = state.busyID === cand.candidate_id;
    const isPostTrain = cand.target_kind === "model_profile_post_train";
    const contaminated = candidateContaminated(cand);
    const canPromote = cand.status === "pending_approval" && gate.passed === true && !contaminated;
    const canRollback = cand.status === "promoted";
    return el(
      "article",
      { class: "admin-card" },
      el(
        "div",
        { class: "admin-cand-head" },
        el(
          "div",
          { class: "admin-title-group" },
          el("strong", {}, `${cand.target_name} (${cand.baseline_version || "baseline"})`),
          el("span", { class: "admin-badge" }, cand.target_kind || "skill"),
          el("span", { class: badgeClass(cand.status) }, cand.status),
          cand.staged_skill_name ? el("span", { class: "admin-badge" }, cand.staged_skill_name) : null
        ),
        el(
          "div",
          { class: "admin-actions" },
          canPromote
            ? el(
                "button",
                {
                  type: "button",
                  class: "admin-btn primary",
                  disabled: busy,
                  onClick: async () => {
                    state.busyID = cand.candidate_id;
                    render();
                    try {
                      await requestJSON("POST", `/api/admin/v1/evolution/candidates/${encodeURIComponent(cand.candidate_id)}/promote`, {});
                      await refreshData();
                    } catch (err) {
                      state.error = err.message || String(err);
                    } finally {
                      state.busyID = "";
                      render();
                    }
                  },
                },
                t("admin.promote")
              )
            : null,
          canRollback
            ? el(
                "button",
                {
                  type: "button",
                  class: "admin-btn danger",
                  disabled: busy,
                  onClick: async () => {
                    state.busyID = cand.candidate_id;
                    render();
                    try {
                      await requestJSON("POST", `/api/admin/v1/evolution/candidates/${encodeURIComponent(cand.candidate_id)}/rollback`, {
                        reason: "admin console rollback",
                      });
                      await refreshData();
                    } catch (err) {
                      state.error = err.message || String(err);
                    } finally {
                      state.busyID = "";
                      render();
                    }
                  },
                },
                t("admin.rollback")
              )
            : null
        )
      ),
      el(
        "div",
        { class: "admin-cand-metrics" },
        el("span", {}, `ID: ${cand.candidate_id}`),
        el("span", {}, `Gate: ${gate.passed ? "PASS" : "FAIL"}`),
        gate.baseline_pass_rate !== undefined
          ? el("span", {}, `Pass: ${Number(gate.baseline_pass_rate * 100).toFixed(0)}% -> ${Number(gate.candidate_pass_rate * 100).toFixed(0)}%`)
          : null,
        gate.baseline_blind_read_ratio !== undefined
          ? el("span", {}, `Blind Read: ${Number(gate.baseline_blind_read_ratio * 100).toFixed(0)}% -> ${Number(gate.candidate_blind_read_ratio * 100).toFixed(0)}%`)
          : null,
        cand.approved_by ? el("span", {}, `${t("admin.approvedBy")}: ${cand.approved_by} (${cand.promoted_version || ""})`) : null
      ),
      isPostTrain ? postTrainComparisonView(cand) : null,
      diffView(cand.unified_diff)
    );
  });

  const evolutionCard = el(
    "div",
    { class: "admin-card" },
    filterRow,
    candidateCards.length > 0 ? el("div", { class: "admin-main" }, ...candidateCards) : el("p", { class: "admin-muted" }, t("admin.noCandidates"))
  );

  const cdCard = cdInfra
    ? el(
        "div",
        { class: "admin-card" },
        el("h3", {}, t("admin.cdInfra")),
        el(
          "div",
          { class: "admin-pill-row" },
          cdInfra.cd_runner ? el("span", { class: badgeClass(String(!!cdInfra.cd_runner.available)) }, `cd-runner: ${cdInfra.cd_runner.available ? "ready" : t("admin.offline")}`) : null,
          cdInfra.cd_api ? el("span", { class: badgeClass(String(!!cdInfra.cd_api.healthy)) }, `cd-api: ${cdInfra.cd_api.healthy ? "healthy" : t("admin.offline")}`) : null
        )
      )
    : null;

  let modeSelect, budgetInput;
  const runs = runnerState.runs || [];
  const runsCard = el(
    "div",
    { class: "admin-card" },
    el(
      "div",
      { class: "admin-toolbar" },
      el("h3", {}, `${t("admin.runsTitle")} (${runs.length})`),
      runnerState.configured
        ? el(
            "form",
            {
              class: "admin-inline-form",
              onSubmit: async (e) => {
                e.preventDefault();
                state.runBusy = true;
                state.error = "";
                render();
                try {
                  state.runMode = modeSelect.value;
                  state.runBudget = budgetInput.value;
                  await requestJSON("POST", "/api/admin/v1/evolution/runs", {
                    mode: state.runMode,
                    budget_usd: Number(state.runBudget || 0),
                    min_support: 2,
                  });
                  await refreshData();
                } catch (err) {
                  state.error = err.message || String(err);
                } finally {
                  state.runBusy = false;
                  render();
                }
              },
            },
            el("label", { for: "admin-run-mode" }, t("admin.runMode")),
            (modeSelect = el(
              "select",
              { id: "admin-run-mode", value: state.runMode },
              el("option", { value: "fixture", selected: state.runMode === "fixture" }, "fixture ($0.00)"),
              el("option", { value: "gateway", selected: state.runMode === "gateway" }, "gateway")
            )),
            el("label", { for: "admin-run-budget" }, t("admin.runBudget")),
            (budgetInput = el("input", {
              id: "admin-run-budget",
              type: "number",
              step: "0.05",
              min: "0",
              max: String(runnerState.max_budget_usd || 1.0),
              value: state.runBudget,
            })),
            el("button", { type: "submit", class: "admin-btn primary", disabled: state.runBusy }, t("admin.triggerRun"))
          )
        : el("span", { class: "admin-muted" }, t("admin.runnerDisabled"))
    ),
    runs.length > 0
      ? el(
          "table",
          { class: "admin-table" },
          el(
            "thead",
            {},
            el("tr", {}, el("th", {}, "Run ID"), el("th", {}, t("admin.runMode")), el("th", {}, "Budget"), el("th", {}, "Status"), el("th", {}, "Action"))
          ),
          el(
            "tbody",
            {},
            ...runs.map((r) =>
              el(
                "tr",
                {},
                el("td", {}, r.run_id || "-"),
                el("td", {}, r.mode || "-"),
                el("td", {}, `$${Number(r.budget_usd || 0).toFixed(2)}`),
                el("td", {}, el("span", { class: badgeClass(r.status === "completed" ? "ok" : r.status === "failed" ? "err" : "warn") }, r.status || "unknown")),
                el(
                  "td",
                  {},
                  el(
                    "button",
                    {
                      type: "button",
                      class: "admin-btn",
                      onClick: async () => {
                        try {
                          state.expandedRun = await requestJSON("GET", `/api/admin/v1/evolution/runs/${encodeURIComponent(r.run_id)}`);
                          render();
                        } catch (err) {
                          state.error = err.message || String(err);
                          render();
                        }
                      },
                    },
                    t("admin.viewLogs")
                  )
                )
              )
            )
          )
        )
      : el("p", { class: "admin-muted" }, t("admin.noRuns")),
    state.expandedRun
      ? el(
          "pre",
          { class: "admin-logs" },
          `[${state.expandedRun.run_id}] ${state.expandedRun.status}\n` + (state.expandedRun.logs || []).join("\n")
        )
      : null
  );

  const auditCard = el(
    "div",
    { class: "admin-card" },
    el("h3", {}, `${t("admin.auditTitle")} (${auditEntries.length})`),
    auditEntries.length > 0
      ? el(
          "table",
          { class: "admin-table" },
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", {}, t("admin.auditTime")),
              el("th", {}, t("admin.auditAction")),
              el("th", {}, t("admin.auditActor")),
              el("th", {}, t("admin.auditTarget")),
              el("th", {}, t("admin.auditTransition")),
              el("th", {}, t("admin.auditReason"))
            )
          ),
          el(
            "tbody",
            {},
            ...auditEntries.map((ae) =>
              el(
                "tr",
                {},
                el("td", {}, ae.created_at ? new Date(ae.created_at).toISOString().replace("T", " ").slice(0, 19) : "-"),
                el("td", {}, el("span", { class: "admin-badge" }, ae.action || "-")),
                el("td", {}, ae.actor || "-"),
                el("td", {}, ae.target_name || "-"),
                el("td", {}, `${ae.before_version || "-"} -> ${ae.after_version || "-"}`),
                el("td", {}, ae.reason || "-")
              )
            )
          )
        )
      : el("p", { class: "admin-muted" }, t("admin.noAudit"))
  );

  return el("div", { class: "admin-main" }, metricCards, alertsCard, cdCard, seriesSection, regSection, runsCard, evolutionCard, auditCard);
}

function render() {
  let host = document.getElementById(CONSOLE_ID);
  if (!isAdminRoute()) {
    document.body.classList.remove("admin-active");
    if (host) host.remove();
    return;
  }
  document.body.classList.add("admin-active");
  if (!host) {
    host = el("section", { id: CONSOLE_ID, class: "admin-shell" });
    document.body.appendChild(host);
  }

  const sess = state.session || {};
  const header = el(
    "header",
    { class: "admin-header" },
    el(
      "div",
      { class: "admin-title-group" },
      el("h1", { class: "admin-title" }, t("admin.title")),
      sess.authenticated ? el("span", { class: "admin-badge ok" }, sess.email || "admin") : null
    ),
    el(
      "div",
      { class: "admin-actions" },
      el("button", { type: "button", class: "admin-btn", onClick: () => setLang(lang === "zh" ? "en" : "zh") }, lang === "zh" ? "English" : "中文"),
      el("a", { class: "admin-btn", href: "#/" }, t("admin.backWorkspace")),
      sess.authenticated ? el("button", { type: "button", class: "admin-btn", disabled: state.loading, onClick: refreshData }, t("admin.refresh")) : null,
      sess.authenticated
        ? el(
            "button",
            {
              type: "button",
              class: "admin-btn",
              onClick: async () => {
                await requestJSON("POST", "/api/admin/v1/logout", {});
                await refreshData();
              },
            },
            t("admin.signOut")
          )
        : null
    )
  );

  const errBanner = state.error ? el("div", { class: "admin-alert" }, state.error) : null;
  const body = state.loading && !state.session
    ? el("p", { class: "admin-muted" }, t("common.loading"))
    : sess.authenticated
      ? renderOverview()
      : renderLogin();

  host.replaceChildren(header, errBanner, body);
}

window.addEventListener("hashchange", () => {
  if (isAdminRoute()) refreshData();
  else render();
});

if (isAdminRoute()) {
  refreshData();
}
