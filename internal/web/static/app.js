// Coding Agent 应用控制器；React/HeroUI Pro 对话组件由 ui/build.mjs 构建。版式参照 Claude：纸面底色、衬线体的回答、卡片式输入框（docs/plan/coding-agent-mvp.md 第 7、8 节）。
// 工作区（基线仓库）下有很多会话；每个会话一段对话加一份自己的工作副本，可以同时跑。
// 左栏：上面是新建会话、搜索、工作区、进行中，下面按工作区分组列出会话。中间：会话（每个任务一轮：你的消息、工作过程、回答，
// 输入框随阶段变化）、工作区一览或进行中的任务。右栏是当前会话的环境、上下文、输出、改动与后台任务；diff、文件与提交历史在宽抽屉里打开。
// DOM 一律用 textContent 构造，不拼 HTML。界面文字一律经 i18n.js 的 t() 取（中文与英文）。

import { abortMarkdown, doneWhenText, errorText, exitWhenText, goalText, networkPermission, questionText, reasonText, retryDetail, retryTitle } from "./codes.js";
import { LANGS, lang, locale, setLang, t } from "./i18n.js";
import { installScrollbars } from "./scrollbars.js";
import { ICONS, iconPath } from "./icons.js";
import { conversationFlow, toolGroupCounts } from "./conversation-flow.js";
import { createEntryUI } from "./entry-ui.js";

const EVENT_TYPES = [
  "task_accepted", "round_started", "stage_started", "node_started", "node_finished",
  "thinking_delta", "tool_status", "token_delta", "human_input_required", "verdict", "decision_retry", "task_finished",
  "guidance_updated", "task_message_edited", "context_usage", "plan_updated", "resnapshot_required",
];
const STATUS = {
  TASK_STATUS_QUEUED: [t("status.queued"), "run"],
  TASK_STATUS_RUNNING: [t("status.running"), "run"],
  TASK_STATUS_DONE: [t("status.done"), "ok"],
  TASK_STATUS_ABORTED: [t("status.aborted"), "err"],
  TASK_STATUS_CANCELLED: [t("status.cancelled"), "warn"],
  TASK_STATUS_FAILED: [t("status.failed"), "err"],
};
const TERMINAL = new Set(["TASK_STATUS_DONE", "TASK_STATUS_ABORTED", "TASK_STATUS_CANCELLED", "TASK_STATUS_FAILED"]);
const QUIET = new Set(["heartbeat", "token_delta", "thinking_delta", "guidance_updated", "task_message_edited", "context_usage", "plan_updated"]);
const REPLAY_LIMIT = 12;

// 沙箱等级就是 Task 的 effect 上限；模型倾向交给 Planner 选 Tier（服务端见 runsettings.go）。
const SANDBOX = [
  { id: "read", icon: "eye", label: t("sandbox.read"), desc: t("sandbox.readDesc") },
  { id: "write_reversible", icon: "edit", label: t("sandbox.write"), desc: t("sandbox.writeDesc") },
  { id: "full", icon: "globe", label: t("sandbox.full"), desc: t("sandbox.fullDesc"), disabled: true },
];
const MODELS = [
  { id: "economy", icon: "leaf", label: t("model.economy"), desc: t("model.economyDesc") },
  { id: "balanced", icon: "gauge", label: t("model.balanced"), desc: t("model.balancedDesc") },
  { id: "best", icon: "zap", label: t("model.best"), desc: t("model.bestDesc") },
];
const VERDICTS = Object.fromEntries(Object.entries({
  done: "ok", continue: "info", repair: "warn", replan: "warn", rollback: "warn", reroute: "warn", escalate: "warn", abort: "err",
}).map(([k, kind]) => [k, [t("verdict." + k), kind]]));
const SECTIONS = ["env", "context", "output", "changes", "background"];

const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 无痕窗口等：只在本次有效 */ } },
};

function setting(key, allowed, fallback) {
  const v = ls.get("cw_" + key);
  return allowed.includes(v) ? v : fallback;
}

const state = {
  config: { dev_login: false, github_login: false, sandbox_control: false },
  me: null,
  personalConfig: null,
  personalChoices: new Map(),
  projects: [], // 工作区
  sessions: [], // 全部会话，最近活动的在前
  samples: [],
  environments: null, // 自己的环境配置（与仓库无关，开会话时选用）；null 是还没读到
  draftEnvironment: "", // 草稿选的环境配置；空是默认环境
  project: null, // 当前工作区
  session: null, // 当前会话；为空时是草稿（第一条消息发出时才开会话）
  view: "session", // session、workspaces、activity 或 environments
  groupsClosed: new Set((ls.get("cw_groups_closed") || "").split(",").filter(Boolean)),
  groupsAll: new Set(), // 展开了全部会话的工作区
  tasks: [], // 旧 → 新
  runs: new Map(), // taskId → { events, done, es, promise }
  detail: new Map(), // taskId → { state, usage, cost, roundSeq }
  sourceLists: new Map(),
  collectionDrafts:new Map(),
  sourcePolicies: new Map(),
  uploadDrafts: new Map(),
  composerDrafts: new Map(),
  answerFeedback: new Map(),
  workspaceFiles: new Map(),
  scrollAutoFollow: true,
  artifacts: new Map(), // taskId → { list, failed }：任务交付的文件（N-18），结束后取一次
  revealWorklog: new Map(), // taskId → explicit reveal request version
  open: new Set(), // 展开的工作过程
  closed: new Set(), // 用户手动收起的
  replied: new Set(),
  guidance: new Map(), // taskId → 这个任务的纠偏（发出的顺序）：{ id, text, mode, state, reason, editing, draft }
  queuedEdit: null, // 正在修改的排队消息：{ taskId, draft }
  ctxToolsOpen: false, // 右栏：展开了每个工具占多少
  envOlderOpen: false, // 右栏：展开了更早的沙箱环境记录
  detailsOpen: false, // 右栏：展开了任务详情
  rawOpen: new Set(), // 展开了“原始事件”的步骤（taskId:eventId）：重画时保持展开
  shownSteps: new Map(), // taskId → 已经画过的步骤（eventId）：只给新来的步骤进场动画
  shownNow: new Map(), // taskId → “此刻”那一行对应的事件：换了才给它进场动画
  pending: null, // 正在提交的任务：{ message, phase: "session" | "submit", started, shown }
  changes: null,
  repos: [],
  repoName: "",
  env: null,
  active: [],
  filesPath: "",
  sending: false,
  drawer: null,
  settings: {
    sandbox: "write_reversible",
    model: setting("model", ["economy", "balanced", "best"], "balanced"),
  },
  statusOpen: ls.get("cw_status") ? ls.get("cw_status") === "1" : window.innerWidth > 1180,
  sideCollapsed: ls.get("cw_side") === "0",
  sideOpen: false,
  sections: new Set((ls.get("cw_sections") ?? SECTIONS.join(",")).split(",").filter((s) => SECTIONS.includes(s))),
};

const ui = {}; // 常驻的 DOM 节点（重画时只换内容）
const entryUI = createEntryUI({api,h,t,lang,icon,copy,state,openSession,ask:(message,danger=true)=>askConfirm({message,danger}),show:(d)=>showDialog(d),selectField:(o)=>selectField(o),checkField:(o)=>checkField(o),textField:(a,multiline)=>textField(a,multiline),changed:()=>{
  renderTopbar(); if(state.view === "activity") renderActivity();
}});
let entryActivityFilter = "all";

// 当前会话的接口前缀；草稿（还没开出会话）时为 null。
function sbase() {
  return state.project && state.session ? `/api/projects/${state.project.id}/sessions/${state.session.id}` : null;
}

function inSession() {
  return state.view === "session" && !!state.session;
}

function sessionURL(projectId, sessionId) {
  return `/api/projects/${projectId}/sessions/${sessionId}`;
}

// ---------------------------------------------------------------- DOM

function h(tag, attrs = {}, ...children) {
  attrs ||= {};
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  // HeroUI v3 BEM styles work with the existing semantic DOM and native events.
  if (el.classList.contains("btn")) {
    const variant = el.classList.contains("danger") ? "danger-soft" : el.classList.contains("primary") ? "primary" : el.classList.contains("ghost") ? "ghost" : "outline";
    el.classList.add("button", `button--${variant}`);
    if (el.classList.contains("sm") || el.classList.contains("xs")) el.classList.add("button--sm");
    if (el.classList.contains("icon-only")) el.classList.add("button--icon-only");
  }
  if (attrs.title && !attrs["aria-label"] && el.classList.contains("icon-only")) el.setAttribute("aria-label", attrs.title);
  if (["input", "textarea", "select"].includes(tag) && attrs.placeholder && !attrs["aria-label"]) el.setAttribute("aria-label", attrs.placeholder);
  append(el, children);
  return el;
}

// 整块重画（replaceChildren）时保住滚动位置：先清空再放新内容，区域会一下子变空，滚动位置被夹回顶上，看起来就是“自己滚了一下”。
// 区域本身与里面滚过的子区域（按在树里的位置对上，标签与 class 都一样才算同一个）都还原。
function keepScroll(root, render) {
  const top = root.scrollTop;
  const left = root.scrollLeft;
  const inner = [];
  for (const el of root.querySelectorAll("*")) {
    if (!el.scrollTop && !el.scrollLeft) continue;
    const path = [];
    for (let n = el; n && n !== root; n = n.parentElement) path.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
    inner.push({ path, tag: el.tagName, cls: el.getAttribute("class"), top: el.scrollTop, left: el.scrollLeft });
  }
  render();
  root.scrollTop = top;
  root.scrollLeft = left;
  for (const s of inner) {
    let el = root;
    for (const i of s.path) el = el && el.children[i];
    if (el && el.tagName === s.tag && el.getAttribute("class") === s.cls) { el.scrollTop = s.top; el.scrollLeft = s.left; }
  }
}

function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// 界面图标在 icons.js（由 ui/icons.mjs 从 Gravity UI 生成）。
const GITHUB_PATH = "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z";

function icon(name, cls = "") {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const github = name === "github";
  const glyph = iconPath(ICONS[name] || ICONS.box);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", `icon ${github ? "filled" : "gi"} ${cls}`);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", github ? GITHUB_PATH : glyph.d);
  if (!github) path.setAttribute("fill-rule", glyph.rule);
  svg.append(path);
  return svg;
}

// 标志：缺口朝右的环（Task Loop：规划、执行、复核）加一根光标，读作“C|”。Agent 工作时光标闪烁。
function logo(cls = "") {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `icon logo bold ${cls}`);
  svg.setAttribute("aria-hidden", "true");
  for (const [d, part] of [["M16.6 6.9A8 8 0 1 0 16.6 17.1", "ring"], ["M20 9v6", "cursor"]]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", part);
    svg.append(path);
  }
  return svg;
}

function mount(node) {
  const app = document.getElementById("app");
  app.className = "";
  app.replaceChildren(node);
}

function toast(text, isError = false) {
  const el = h("div", { class: "toast" + (isError ? " err" : "") }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), isError ? 6000 : 2600);
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => toast(t("common.copied")), () => toast(t("common.copyFailed"), true));
}

function inlineCopyButton(text, label, { iconOnly = false, extraClass = "" } = {}) {
  let timer = null;
  const reset = (btn) => {
    btn.dataset.copied = "";
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.replaceChildren(icon("copy", "xs"), ...(iconOnly ? [] : [label]));
  };
  const btn = h("button", {
    type: "button",
    class: ("btn ghost xs " + (iconOnly ? "icon-only " : "") + extraClass).trim(),
    title: label,
    "aria-label": label,
    "aria-live": "polite",
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.dataset.copied = "true";
        btn.setAttribute("aria-label", t("common.copied"));
        btn.title = t("common.copied");
        btn.replaceChildren(icon("check", "xs"), ...(iconOnly ? [] : [t("common.copied")]));
      } catch {
        toast(t("common.copyFailed"), true);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { if (btn.isConnected) reset(btn); }, 2000);
    },
  }, icon("copy", "xs"), ...(iconOnly ? [] : [label]));
  return btn;
}

function fmtTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtClock(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t("dur.s", { s });
  const m = Math.floor(s / 60);
  return s % 60 ? t("dur.ms", { m, s: s % 60 }) : t("dur.m", { m });
}

// fmtMs 是一次工具调用、沙箱启动这类短时间：不到一分钟时带一位小数（0.1 秒、8.1 秒）。
function fmtMs(ms) {
  if (ms >= 60000) return fmtDuration(ms);
  return t("dur.s", { s: (Math.max(0, ms) / 1000).toFixed(1).replace(/\.0$/, "") });
}

function fmtTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtAgo(iso) {
  const ms = Date.now() - new Date(iso);
  if (isNaN(ms)) return "";
  if (ms < 60e3) return t("ago.now");
  if (ms < 3600e3) return t("ago.min", { n: Math.floor(ms / 60e3) });
  if (ms < 86400e3) return t("ago.hour", { n: Math.floor(ms / 3600e3) });
  return fmtTime(iso);
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtUSD(x) {
  if (!x) return "$0";
  return x < 0.01 ? "<$0.01" : `$${x.toFixed(2)}`;
}

function fmtTokens(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function statusChip(status) {
  const [label, kind] = STATUS[status] || [status || t("status.unknown"), ""];
  return h("span", { class: `chip ${kind}` }, kind === "run" ? h("span", { class: "spinner" }) : null, label);
}

function verdictChip(verdict) {
  const key = String(verdict || "").replace(/^VERDICT_/, "").toLowerCase();
  const [label, kind] = VERDICTS[key] || [key || "—", ""];
  return h("span", { class: `chip ${kind}`, title: key }, label);
}

function initials(name) {
  return (name || "?").slice(0, 2).toUpperCase();
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  return undefined;
}

function isTyping(el) {
  return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
}

// ---------------------------------------------------------------- Markdown（只造 DOM）

function md(text) {
  const frag = document.createDocumentFragment();
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const para = [];
  const flush = () => {
    if (!para.length) return;
    const p = h("p");
    para.forEach((l, k) => { if (k) p.append(h("br")); inline(p, l); });
    frag.append(p);
    para.length = 0;
  };
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isRule = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flush();
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++;
      frag.append(codeBlock(body.join("\n"), fence[1]));
      continue;
    }
    if (isRow(line) && i + 1 < lines.length && isRule(lines[i + 1])) {
      flush();
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isRow(lines[i])) rows.push(cells(lines[i++]));
      frag.append(h("div", { class: "md-table" }, h("table", {},
        h("thead", {}, h("tr", {}, head.map((c) => inline(h("th"), c)))),
        h("tbody", {}, rows.map((r) => h("tr", {}, head.map((_, k) => inline(h("td"), r[k] || ""))))),
      )));
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      frag.append(h("hr"));
      i++;
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flush();
      frag.append(inline(h(`h${heading[1].length}`), heading[2]));
      i++;
      continue;
    }
    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      flush();
      const first = line.match(/^\s*(\d+)[.)]\s+/);
      const list = h(first ? "ol" : "ul", first && first[1] !== "1" ? { start: first[1] } : {});
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) {
        list.append(inline(h("li"), lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, "")));
        i++;
      }
      frag.append(list);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flush();
      const quote = h("blockquote");
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        if (quote.childNodes.length) quote.append(h("br"));
        inline(quote, lines[i].replace(/^>\s?/, ""));
        i++;
      }
      frag.append(quote);
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
  return frag;
}

function cells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function codeBlock(code, lang) {
  return h("div", { class: "codeblock" },
    h("div", { class: "cb-head" }, h("span", { class: "grow" }, lang || t("code.lang")),
      h("button", { class: "btn ghost xs", onclick: () => copy(code) }, icon("copy", "xs"), t("common.copy"))),
    h("pre", {}, h("code", {}, code)),
  );
}

function inline(el, text) {
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) el.append(text.slice(last, m.index));
    if (m[1]) el.append(h("code", {}, m[1].slice(1, -1)));
    else if (m[2]) el.append(h("strong", {}, m[2].slice(2, -2)));
    else if (m[3]) el.append(h("a", { href: m[4], target: "_blank", rel: "noopener noreferrer" }, m[3].slice(1, m[3].indexOf("]"))));
    last = re.lastIndex;
  }
  if (last < text.length) el.append(text.slice(last));
  return el;
}

// ---------------------------------------------------------------- API

async function api(method, path, body, signal) {
  const actor=state.me;
  const opts = { method, headers: { "X-Coding-Web": "1" }, credentials: "same-origin", ...(signal?{signal}:{}) };
  if (body !== undefined) {
    if(body instanceof FormData)opts.body=body;
    else {opts.headers["Content-Type"] = "application/json";opts.body = JSON.stringify(body);}
  }
  const workspace = workspaceMutation(method, path);
  if (workspace) {
    opts.headers["X-Coding-Async"] = "1";
    opts.headers["Idempotency-Key"] = crypto.randomUUID();
  }
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(path, workspace ? { ...opts, signal: AbortSignal.timeout(20000) } : opts);
      if (!workspace || ![502, 503, 504, 524].includes(res.status) || attempt >= 2) break;
    } catch (ex) { if (!workspace || attempt >= 2) throw ex; }
    await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
  }
  if (res.status === 401 && path !== "/api/me") {
    if(state.me===actor){state.me=null;renderLogin(t("api.expired"));}
    throw new Error("unauthorized");
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status === 202 && data && data.status_url) return pollWorkspaceOperation(data.status_url);
  if (!res.ok) { const ex = new Error((data && data.error) || t("api.failed", { status: res.status })); ex.code = data && data.code; throw ex; }
  return data;
}

// Polling survives connection loss; reload discovers pending server journals.
function workspaceMutation(method, path) {
  if (!["POST", "DELETE"].includes(method)) return false;
  path = path.split("?")[0];
  return /^\/api\/projects(?:\/[^/]+)?$/.test(path) ||
    /^\/api\/projects\/[^/]+\/(?:repos(?:\/[^/]+\/detach)?|sessions(?:\/[^/]+(?:\/(?:duplicate|repos(?:\/[^/]+\/detach)?|commit|discard|publish|reset-branch|sync))?)?)$/.test(path);
}

const workspacePolls = new Map();
const workspacePollDelays = [80, 150, 300, 500];
function workspaceSeen(path, remember = false) {
  const key = "coding-workspace-results";
  try {
    const seen = JSON.parse(sessionStorage.getItem(key) || "[]");
    if (remember && !seen.includes(path)) sessionStorage.setItem(key, JSON.stringify([...seen.slice(-99), path]));
    return seen.includes(path);
  } catch { return false; }
}
function pollWorkspaceOperation(path) {
  if (workspacePolls.has(path)) return workspacePolls.get(path);
  const task = (async () => {
    for (let poll = 0; ; poll++) {
      let res, data;
      try {
        res = await fetch(path, { credentials: "same-origin", headers: { "X-Coding-Web": "1" }, signal: AbortSignal.timeout(20000) });
        data = await res.json();
      } catch { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
      if (res.status === 401) {
        state.me = null; renderLogin(t("api.expired")); throw new Error("unauthorized");
      }
      if (res.status === 429 || res.status >= 500) { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
      if (!res.ok) throw new Error(data.error || t("api.failed", { status: res.status }));
      if (data.status === "COMPLETED") { workspaceSeen(path, true); return data.result; }
      if (data.status === "FAILED") {
        workspaceSeen(path, true);
        const ex = new Error(data.result?.error || t("api.failed", { status: data.http_status }));
        ex.code = data.result?.code; throw ex;
      }
      if (data.status !== "RUNNING") throw new Error(t("api.failed", { status: data.status }));
      await new Promise(resolve => setTimeout(resolve, workspacePollDelays[Math.min(poll, workspacePollDelays.length - 1)]));
    }
  })().finally(() => workspacePolls.delete(path));
  workspacePolls.set(path, task);
  return task;
}

async function resumeWorkspaceOperations() {
  const pending = await api("GET", "/api/workspace-operations");
  for (const operation of pending || []) {
    if (workspacePolls.has(operation.status_url) || workspaceSeen(operation.status_url)) continue;
    pollWorkspaceOperation(operation.status_url).then(async () => {
      [state.projects, state.sessions] = await Promise.all([api("GET", "/api/projects"), api("GET", "/api/sessions")]);
      toast(t("workspace.operationRecovered"));
      await route();
    }).catch(report);
  }
}

function report(ex) {
  if (ex && ex.message !== "unauthorized") toast(ex.message, true);
}

// ---------------------------------------------------------------- 登录方式与 Git 平台

function providerList() {
  return state.config.providers || [];
}

function providerInfo(id) {
  return providerList().find((p) => p.id === id) || { id, name: id || "Git", url: "", git: true };
}

function connection(id) {
  return ((state.me && state.me.connections) || []).find((c) => c.provider === id) || null;
}

function gitConnections() {
  return ((state.me && state.me.connections) || []).filter((c) => c.git);
}

// 各家的标志：GitHub、Gitee、GitLab、Gitea、Codeberg、Forgejo、Bitbucket 取自 Simple Icons（CC0，simple-icons@13），
// 用品牌色；Google 用它规定的四色 G。用在登录按钮、“账号与平台”、仓库与工作区旁边。
const BRANDS = {
  gitee: { color: "#C71D23", d: "M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.016 0zm6.09 5.333c.328 0 .593.266.592.593v1.482a.594.594 0 0 1-.593.592H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.15a.592.592 0 0 1-.592-.592v-1.482a.593.593 0 0 1 .593-.592h6.815c.327 0 .593.265.593.592v3.408a4 4 0 0 1-4 4H5.926a.593.593 0 0 1-.593-.593V9.778a4.444 4.444 0 0 1 4.445-4.444h8.296Z" },
  gitlab: { color: "#FC6D26", d: "m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z" },
  gitea: { color: "#609926", d: "M4.209 4.603c-.247 0-.525.02-.84.088-.333.07-1.28.283-2.054 1.027C-.403 7.25.035 9.685.089 10.052c.065.446.263 1.687 1.21 2.768 1.749 2.141 5.513 2.092 5.513 2.092s.462 1.103 1.168 2.119c.955 1.263 1.936 2.248 2.89 2.367 2.406 0 7.212-.004 7.212-.004s.458.004 1.08-.394c.535-.324 1.013-.893 1.013-.893s.492-.527 1.18-1.73c.21-.37.385-.729.538-1.068 0 0 2.107-4.471 2.107-8.823-.042-1.318-.367-1.55-.443-1.627-.156-.156-.366-.153-.366-.153s-4.475.252-6.792.306c-.508.011-1.012.023-1.512.027v4.474l-.634-.301c0-1.39-.004-4.17-.004-4.17-1.107.016-3.405-.084-3.405-.084s-5.399-.27-5.987-.324c-.187-.011-.401-.032-.648-.032zm.354 1.832h.111s.271 2.269.6 3.597C5.549 11.147 6.22 13 6.22 13s-.996-.119-1.641-.348c-.99-.324-1.409-.714-1.409-.714s-.73-.511-1.096-1.52C1.444 8.73 2.021 7.7 2.021 7.7s.32-.859 1.47-1.145c.395-.106.863-.12 1.072-.12zm8.33 2.554c.26.003.509.127.509.127l.868.422-.529 1.075a.686.686 0 0 0-.614.359.685.685 0 0 0 .072.756l-.939 1.924a.69.69 0 0 0-.66.527.687.687 0 0 0 .347.763.686.686 0 0 0 .867-.206.688.688 0 0 0-.069-.882l.916-1.874a.667.667 0 0 0 .237-.02.657.657 0 0 0 .271-.137 8.826 8.826 0 0 1 1.016.512.761.761 0 0 1 .286.282c.073.21-.073.569-.073.569-.087.29-.702 1.55-.702 1.55a.692.692 0 0 0-.676.477.681.681 0 1 0 1.157-.252c.073-.141.141-.282.214-.431.19-.397.515-1.16.515-1.16.035-.066.218-.394.103-.814-.095-.435-.48-.638-.48-.638-.467-.301-1.116-.58-1.116-.58s0-.156-.042-.27a.688.688 0 0 0-.148-.241l.516-1.062 2.89 1.401s.48.218.583.619c.073.282-.019.534-.069.657-.24.587-2.1 4.317-2.1 4.317s-.232.554-.748.588a1.065 1.065 0 0 1-.393-.045l-.202-.08-4.31-2.1s-.417-.218-.49-.596c-.083-.31.104-.691.104-.691l2.073-4.272s.183-.37.466-.497a.855.855 0 0 1 .35-.077z" },
  codeberg: { color: "#2185D0", d: "M11.955.49A12 12 0 0 0 0 12.49a12 12 0 0 0 1.832 6.373L11.838 5.928a.187.14 0 0 1 .324 0l10.006 12.935A12 12 0 0 0 24 12.49a12 12 0 0 0-12-12 12 12 0 0 0-.045 0zm.375 6.467l4.416 16.553a12 12 0 0 0 5.137-4.213z" },
  forgejo: { color: "#FB923C", d: "M16.7773 0c1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.1175a7.0759 7.0759 0 0 1 4.148-1.4205l.1176-.001 1.3385.0002c.4973-.8827 1.4434-1.4788 2.5288-1.4788 1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.319c.8827.4973 1.4788 1.4434 1.4788 2.5287 0 1.602-1.2986 2.9005-2.9005 2.9005-1.6018 0-2.9004-1.2986-2.9004-2.9005 0-1.0853.596-2.0314 1.4788-2.5287l-.0002-9.9831c0-3.887 3.1195-7.0453 6.9915-7.108l.1176-.001h1.3385C14.7458.5962 15.692 0 16.7773 0ZM7.2227 19.9052c-.6596 0-1.1943.5347-1.1943 1.1943s.5347 1.1943 1.1943 1.1943 1.1944-.5347 1.1944-1.1943-.5348-1.1943-1.1944-1.1943Zm9.5546-10.4644c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Zm0-7.7346c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Z" },
  bitbucket: { color: "#2684FF", d: "M.778 1.213a.768.768 0 00-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 00.77-.646l3.27-20.03a.768.768 0 00-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z" },
};
const GOOGLE_G = [
  ["#EA4335", "M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"],
  ["#4285F4", "M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"],
  ["#FBBC05", "M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"],
  ["#34A853", "M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"],
];

function brandSVG(viewBox, paths, size, title) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("class", `icon brand ${size}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", title);
  for (const [fill, d] of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("fill", fill);
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function badge(id, size = "sm") {
  if (id === "github") return icon("github", size);
  const info = providerInfo(id);
  if (id === "google") return brandSVG("0 0 48 48", GOOGLE_G, size, info.name);
  // Gitea 这一家指向 Codeberg 或 Forgejo 时用它们自己的标志。
  const key = id === "gitea" && /codeberg/i.test(info.name) ? "codeberg" : id === "gitea" && /forgejo/i.test(info.name) ? "forgejo" : id;
  const b = BRANDS[key];
  if (b) return brandSVG("0 0 24 24", [[b.color, b.d]], size, info.name);
  const el = h("span", { class: `pv-badge ${size}`, title: info.name }, String(id || "?").slice(0, 2));
  el.style.background = "#76736b";
  return el;
}

// 工作区的标记：Git 平台上的仓库用平台标记，示例用盒子，其余用文件夹。
function projectMark(p, size = "sm") {
  if (p.git_provider) return badge(p.git_provider, size);
  return icon(p.source && p.source.startsWith("sample:") ? "box" : "folder", size);
}

function repoURL(p) {
  const base = (providerInfo(p.git_provider).url || "").replace(/\/$/, "");
  return base && p.repo ? `${base}/${p.repo}` : "";
}

function requestName(p) {
  return providerInfo(p.git_provider).request_name || "PR";
}

// 地址里 #…?linked=gitlab 或 ?error=… 是 OAuth 回调带回来的结果。
function hashParams() {
  return new URLSearchParams(location.hash.split("?")[1] || "");
}

// openAccount 是“账号与平台”：已连接的登录方式、连接别家、断开。
async function openAccount() {
  closePop();
  if (document.querySelector("dialog.account")) return;
  const body = h("div", { class: "d-body" }, h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading")));
  const dialog = h("dialog", { class: "account" },
    h("div", { class: "d-head" }, h("h2", {}, t("account.title")), h("div", { class: "muted small" }, t("account.who", { tenant: state.me.tenant, user: state.me.user }))),
    body,
    h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))),
  );
  // 配了 GitHub App 时连接列表下面另有一段（G-05）：只取一次，断开重画时原样留着。
  const github = state.config.github_app ? h("div", { class: "github-app-slot" }) : null;
  // 服务端打开了网络密钥（WEB-SEC）时的入口；D-23 第二阶段之前默认关着。
  const secrets = state.config.network_secrets
    ? h("div", { class: "secrets-entry" }, h("button", { class: "btn sm secrets-open", onclick: () => openSecrets() }, t("secrets.open")))
    : null;
  // 我的 Skill（WEB-SKILLS）：总有入口；部署没有 Skill 时对话框里写明。
  const skills = h("div", { class: "skills-entry" }, h("button", { class: "btn sm skills-open", onclick: () => openSkills() }, t("skills.open")));
  const personal = h("div", {}, h("button", { class: "btn sm personal-open", onclick: () => openPersonalConfig() }, t("personal.title")));
  // 我的 MCP（Runtime 的 N-15）：总有入口；部署没有或账号的策略不允许时对话框里写明。
  const mcp = h("div", { class: "mcp-entry" }, h("button", { class: "btn sm mcp-open", onclick: () => openMcp() }, t("mcp.open")));
  const draw = (acct) => {
    const conns = acct.connections || [];
    const rows = providerList().filter((p) => p.configured || state.config.dev_login || conns.some((c) => c.provider === p.id)).map((p) => {
      const c = conns.find((x) => x.provider === p.id);
      const who = c && c.name && c.name !== c.login ? t("account.nameParen", { login: c.login, name: c.name }) : c && c.login;
      const status = c ? t("account.connected", { who }) : p.configured ? t("account.notConnected") : t("account.notConfigured");
      return h("div", { class: "conn-row" + (c ? " on" : "") },
        badge(p.id, "md"),
        h("div", { class: "grow" },
          h("div", { class: "t" }, p.name, p.git ? null : h("span", { class: "chip" }, t("account.loginOnly"))),
          h("div", { class: "m" }, status)),
        c ? h("button", { class: "btn sm", onclick: () => disconnect(p, draw) }, t("account.disconnect"))
          : p.configured ? h("a", { class: "btn sm primary", href: `/api/auth/${p.id}/login?link=1` }, t("account.connect")) : null);
    });
    body.replaceChildren(...[h("div", { class: "conn-list" }, rows), github, secrets, skills, mcp, personal].filter(Boolean));
  };
  dialog.addEventListener("close", () => dialog.remove());
  showDialog(dialog);
  try { draw(await api("GET", "/api/account")); } catch (ex) { report(ex); }
  if (github) drawGitHubApp(github);
}

function personalChoiceKey() {
  return `${state.me?.tenant}/${state.me?.user}/${state.project?.id}/${state.session?.id || "new"}`;
}

function draftTaskSettingsKey(environmentID=draftEnvironment()) { return `cw_task_settings:${personalChoiceKey()}/${encodeURIComponent(environmentID || "default")}`; }
function environmentTaskDefaults(environmentID) {
  const network=networkOf(findEnvironment(environmentID) || {});
  return {sandbox:"write_reversible",network_request:network.mode==="open" ? {scope:"public",hosts:[],minutes:15,reason:t("network.reason")} : network.mode==="allowlist" && network.hosts.length ? {scope:"hosts",hosts:[...network.hosts],minutes:15,reason:t("network.reason")} : null};
}
function draftSettingsForEnvironment(environmentID) {
  try {const saved=JSON.parse(ls.get(draftTaskSettingsKey(environmentID)) || "null");if(saved)return saved;} catch {}
  return environmentTaskDefaults(environmentID);
}
function selectedTaskSettings() {
  return {sandbox:state.settings.sandbox,network_request:state.networkRequest || null};
}
function installTaskSettings(value) {
  const saved=value || {};
  state.settings.sandbox=["read","write_reversible"].includes(saved.sandbox)?saved.sandbox:"write_reversible";
  state.networkRequest=saved.network_request?JSON.parse(JSON.stringify(saved.network_request)):null;
  state.networkRequestTenant=state.me?.tenant;
  state.taskSettingsContext=personalChoiceKey();
}
function installDraftSettings() {
  state.draftEnvironment=ls.get(draftEnvironmentKey()) ?? state.personalConfig?.document?.defaults?.environmentId ?? "";
  state.draftEnvironment=draftEnvironment();
  installTaskSettings(draftSettingsForEnvironment(state.draftEnvironment));
}
let taskSettingsGeneration=0;
let taskSettingsSave=null;
const pendingSettingsSubmissions=new Map();

function personalSelection() {
  return state.personalChoices.get(personalChoiceKey()) || state.session?.personal_config || undefined;
}

function personalTool() {
  return h("button", { class: "tool personal-tools", onclick: () => openPersonalConfig(true), title: t("personal.tools") }, icon("box", "sm"), t("personal.tools"));
}

function builtinSkillSummary(skill) {
  return lang === "zh" && skill.scope === "platform" && ["commit-and-pr", "deliver-files", "explore-repo", "write-tests"].includes(skill.name)
    ? t(`skills.summary.${skill.name}`) : "";
}

async function viewSkill(name) {
  const content = h("div", { class: "d-body discovery-preview-content" }, t("common.loading"));
  const dialog = h("dialog", { class: "discovery-preview skill-preview" },
    h("div", { class: "d-head" }, h("h2", {}, name)), content,
    h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))));
  dialog.addEventListener("close", () => dialog.remove());
  showDialog(dialog);
  try {
    const { skill } = await api("GET", `/api/skills/${encodeURIComponent(name)}`);
    if (!dialog.isConnected) return;
    content.replaceChildren(h("span", { class: "chip" }, t(`skills.scope.${skill.scope || "user"}`)),
      h("p", { class: "muted small" }, builtinSkillSummary(skill) || skill.description || ""),
      h("div", { class: "skill-instructions-document" }, md(skill.instructions || "")),
      skill.files?.length ? h("details", {}, h("summary", {}, t("skills.files", { n: skill.files.length })), h("ul", {}, skill.files.map((file) => h("li", { class: "mono small" }, file.path)))) : null);
  } catch (error) { content.replaceChildren(h("p", { class: "err-text", role: "alert" }, error.message)); }
}

// Tool selections keep their identity, summary and provenance separate. Search only
// changes the visible rows; selection remains attached to stable API identifiers.
function toolChoices(items, selected, key, label, inheritEmpty = false) {
  const present = new Set(items.map((item) => item.id));
  const options = [...items];
  for (const id of selected || []) if (!present.has(id)) options.push({ id, name: id, description: "", source: t("personal.missing"), missing: true });
  const checked = new Set(selected || options.map((item) => item.id));
  const search = textField({ type: "search", class: "field tool-choice-search", placeholder: t("personal.searchTools"), "aria-label": `${label} · ${t("personal.searchTools")}` });
  const count = h("span", { class: "tool-choice-count", "aria-live": "polite" });
  const list = h("div", { class: "tool-choice-list" });
  const updateCount = () => {
    const n = rows.filter((row) => row.input.checked).length;
    count.textContent = inheritEmpty && rows.length && !n ? t("personal.inheritAll") : t("personal.selectedTools", { n, total: rows.length });
  };
  const rows = options.map((item) => {
    const input = checkField({ checked: checked.has(item.id), label: item.name, attrs: { "data-reference": item.id } });
    const title = h("span", { class: "tool-choice-name" }, item.name);
    const summary = h("span", { class: "tool-choice-description" }, item.summary || item.description || t("personal.noDescription"));
    const select = h("label", { class: "tool-choice-select" },
      h("span", { class: "tool-choice-icon", "aria-hidden": "true" }, icon(key === "personal-skills" ? "sparkles" : "link", "sm")),
      h("span", { class: "tool-choice-copy" }, h("span", { class: "tool-choice-heading" }, title, item.source ? h("span", { class: "tool-choice-source" }, item.source) : null), summary),
      input);
    const row = h("div", { class: "tool-choice" + (input.checked ? " selected" : "") + (item.missing ? " unavailable" : ""), "data-tool-choice": item.id }, select,
      (item.summary || item.description?.length > 130) ? h("details", { class: "tool-choice-detail" }, h("summary", {}, t("personal.fullDescription")), h("p", {}, item.description)) : null);
    input.addEventListener("change", () => { row.classList.toggle("selected", input.checked); updateCount(); });
    return { input, row, searchText: `${item.name} ${item.summary || ""} ${item.description || ""} ${item.source || ""}`.toLowerCase() };
  });
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    const shown = rows.filter((item) => !query || item.searchText.includes(query));
    list.replaceChildren(...(shown.length ? shown.map((item) => item.row) : [h("p", { class: "tool-choice-empty" }, t(rows.length ? "personal.noMatch" : "personal.empty"))]));
    updateCount();
  };
  const selectVisible = (value) => {
    const query = search.value.trim().toLowerCase();
    for (const item of rows) if (!query || item.searchText.includes(query)) { item.input.checked = value; item.row.classList.toggle("selected", value); }
    updateCount();
  };
  search.addEventListener("input", draw);
  const el = h("fieldset", { class: `${key} tool-choice-group` }, h("legend", {}, label),
    h("div", { class: "tool-choice-toolbar" }, search, count), list,
    rows.length ? h("div", { class: "tool-choice-actions" },
      h("button", { type: "button", class: "btn ghost xs", onclick: () => selectVisible(true) }, t("personal.selectVisible")),
      h("button", { type: "button", class: "btn ghost xs", onclick: () => selectVisible(false) }, t("personal.clearVisible"))) : null);
  draw();
  return { el, values: () => rows.filter((item) => item.input.checked).map((item) => item.row.dataset.toolChoice) };
}

// settingsGroup 是设置页上的一组：标题与说明，再是控件。
function settingsGroup(title, note, ...children) {
  return h("section", { class: "settings-group" },
    h("div", { class: "settings-group-head" }, h("h3", {}, title), note ? h("p", {}, note) : null),
    h("div", { class: "settings-group-body" }, ...children));
}

async function openPersonalConfig(sessionOnly = false, container = null) {
  if (!container && document.querySelector("dialog.personal-config")) return;
  const choiceKey = personalChoiceKey();
  const body = h("div", { class: "d-body" }, t("common.loading"));
  const dialog = h(container ? "section" : "dialog", { class: "personal-config" + (container ? " personal-page" : "") },
    h("div", { class: "d-head" }, h("h2", {}, t(sessionOnly ? "personal.tools" : "personal.title"))), body,
    container ? null : h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))));
  dialog.addEventListener("close", () => dialog.remove());
  const finish = () => { if (container) renderSettings(); else dialog.close(); };
  if (container) container.replaceChildren(dialog); else showDialog(dialog);
  try {
    const [response, skills, mcp, environments] = await Promise.all([
      api("GET", "/api/personal-config"), api("GET", "/api/skills"), api("GET", "/api/mcp"), api("GET", "/api/environments"),
    ]);
    if (response.available === false) { body.replaceChildren(h("p", {}, t("personal.unavailable"))); return; }
    let config = response.config || {};
    const doc = config.document || {}, defaults = doc.defaults || {};
    const chosen = sessionOnly ? personalSelection() : null;
    const instructions = textField({ class: "personal-instructions", rows: 5, value: doc.instructions || "", "aria-label": t("personal.instructions") }, true);
    const fileList = h("div", { class: "personal-files", "data-empty": t("personal.noFiles") });
    const fileRows = [];
    const addFile = (file = {}) => {
      if (fileRows.length >= 10) return;
      const path = textField({ class: "personal-path", value: file.path || "", placeholder: ".config/ruff.toml", "aria-label": t("personal.path") });
      const content = textField({ class: "personal-content", value: file.content || "", rows: 3, "aria-label": t("personal.content"), spellcheck: "false" }, true);
      const item = { path, content };
      const row = h("div", { class: "personal-file" },
        h("div", { class: "personal-file-head" }, icon("file", "sm"), path,
          h("button", { class: "btn ghost sm icon-only personal-remove", title: t("personal.remove"), onclick: () => { fileRows.splice(fileRows.indexOf(item), 1); row.remove(); } }, icon("trash", "sm"))),
        content);
      fileRows.push(item); fileList.append(row);
    };
    (doc.files || []).forEach(addFile);
    const skillDefault = defaults.skillNames?.length ? defaults.skillNames : undefined;
    const mcpDefault = defaults.mcpConnectionIds?.length ? defaults.mcpConnectionIds : undefined;
    const skillChoices = toolChoices((skills.skills || []).filter((x) => !x.shadowed).map((x) => ({ id: x.name, name: x.name, description: x.description || "", summary: builtinSkillSummary(x), source: t(`skills.scope.${x.scope || "user"}`) })), chosen?.skill_names ?? (sessionOnly ? skillDefault : defaults.skillNames || []), "personal-skills", t("skills.open"), !sessionOnly);
    const mcpChoices = toolChoices((mcp.connections || []).filter((x) => x.tools?.some((tool) => tool.enabled)).map((x) => ({ id: x.connection_id, name: x.name, description: x.server_name || x.url || "", source: t("mcp.enabledCount", { n: (x.tools || []).filter((tool) => tool.enabled).length }) })), chosen?.mcp_connection_ids ?? (sessionOnly ? mcpDefault : defaults.mcpConnectionIds || []), "personal-mcp", t("mcp.open"), !sessionOnly);
    const environmentOptions = [{ value: "", label: t("personal.noEnvironment") }, ...environments.map((x) => ({ value: x.id, label: x.name }))];
    if (defaults.environmentId && !environments.some((x) => x.id === defaults.environmentId)) environmentOptions.push({ value: defaults.environmentId, label: `${defaults.environmentId} · ${t("personal.missing")}` });
    const environment = selectField({ options: environmentOptions, value: defaults.environmentId || "", label: t("personal.environment"), className: "personal-environment" });
    const save = h("button", { class: "btn primary personal-save", onclick: async () => {
      save.disabled = true;
      try {
        if (sessionOnly) {
          state.personalChoices.set(choiceKey, { skill_names: skillChoices.values(), mcp_connection_ids: mcpChoices.values() });
          finish(); updateComposer(true); return;
        }
        const document = { instructions: instructions.value, files: fileRows.map((x) => ({ path: x.path.value, content: x.content.value })), defaults: { skillNames: skillChoices.values(), mcpConnectionIds: mcpChoices.values(), environmentId: environment.value } };
        const updated = await api("PUT", "/api/personal-config", { document, expected_version: config.version || "" });
        config = updated.config; state.personalConfig = config;
        if (!state.session) setDraftEnvironment(environment.value);
        toast(t("personal.saved")); finish();
      } catch (ex) { report(ex); } finally { save.disabled = false; }
    } }, t(sessionOnly ? "personal.use" : "skills.save"));
    if (sessionOnly) {
      body.replaceChildren(h("p", { class: "muted" }, t("personal.sessionNote")), skillChoices.el, mcpChoices.el, save);
      return;
    }
    // 整页分成几组：标题与说明在左，控件在右（窄屏与对话框里上下排）；保存与停用在最后一条操作栏里。
    const retire = config.version ? h("button", { class: "btn danger personal-retire", onclick: async () => {
      if (!(await askConfirm({ title: t("personal.retire"), message: t("personal.retireConfirm") }))) return;
      try { await api("DELETE", "/api/personal-config"); state.personalConfig = null; finish(); } catch (ex) { report(ex); }
    } }, t("personal.retire")) : null;
    body.replaceChildren(h("p", { class: "muted personal-note" }, t("personal.note")),
      settingsGroup(t("personal.instructions"), t("personal.instructionsNote"), instructions),
      settingsGroup(t("personal.files"), t("personal.filesNote"), fileList,
        h("button", { class: "btn sm personal-add", onclick: () => addFile() }, icon("plus", "sm"), t("personal.add"))),
      settingsGroup(t("personal.defaultTools"), t("personal.defaultNote"), skillChoices.el, mcpChoices.el),
      settingsGroup(t("personal.environmentTitle"), t("personal.environmentNote"), environment),
      h("div", { class: "personal-actions" },
        h("p", { class: "muted small personal-version" }, config.version ? `${config.version} · ${config.digest}` : ""),
        h("span", { class: "grow" }), retire, save));
  } catch (ex) { body.replaceChildren(h("p", { class: "error" }, ex.message)); }
}

// openSecrets 是“网络密钥”（WEB-SEC，/api/secrets；值存在 Runtime 的 SecretStore 里）：只列名字与时间，值只进不出——
// 编辑不回显旧值，保存之后清空输入框，关掉对话框时也清空。环境现在还不能引用它们（D-23 第二阶段），页上写明。
async function openSecrets() {
  if (document.querySelector("dialog.secrets")) return;
  const list = h("div", { class: "secret-list" }, h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading")));
  const name = textField({ class: "secret-name", placeholder: t("secrets.name"), "aria-label": t("secrets.name"), maxlength: 128, autocomplete: "off", spellcheck: "false" });
  const value = textField({ class: "secret-value", type: "password", placeholder: t("secrets.value"), "aria-label": t("secrets.value"), autocomplete: "new-password", spellcheck: "false" });
  const save = h("button", { class: "btn sm primary secret-save", onclick: () => saveSecret() }, t("secrets.save"));
  const dialog = h("dialog", { class: "secrets" },
    h("div", { class: "d-head" }, h("h2", {}, t("secrets.title"))),
    h("div", { class: "d-body" },
      h("div", { class: "secrets-note" }, t("secrets.note")),
      list,
      h("div", { class: "secret-form" }, name, value, save)),
    h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))),
  );
  const draw = (items) => {
    list.replaceChildren(items.length
      ? h("div", { class: "conn-list" }, items.map((s) => h("div", { class: "conn-row secret-row", "data-name": s.name },
        h("div", { class: "grow" }, h("div", { class: "t" }, s.name), h("div", { class: "m" }, t("secrets.updated", { time: fmtTime(s.updated_at || s.created_at) }))),
        h("button", { class: "btn sm secret-delete", onclick: () => removeSecret(s.name) }, t("secrets.delete")))))
      : h("div", { class: "muted" }, t("secrets.empty")));
  };
  const reload = async () => {
    try { draw((await api("GET", "/api/secrets")).secrets || []); } catch (ex) { report(ex); }
  };
  async function saveSecret() {
    const n = name.value.trim();
    if (!n || !value.value) return;
    save.disabled = true;
    try {
      await api("PUT", `/api/secrets/${encodeURIComponent(n)}`, { value: value.value });
      value.value = "";
      name.value = "";
      toast(t("secrets.saved", { name: n }));
      await reload();
    } catch (ex) { report(ex); } finally { save.disabled = false; }
  }
  async function removeSecret(n) {
    if (!(await askConfirm({ message: t("secrets.deleteConfirm", { name: n }) }))) return;
    try {
      await api("DELETE", `/api/secrets/${encodeURIComponent(n)}`);
      toast(t("secrets.deleted", { name: n }));
      await reload();
    } catch (ex) { report(ex); }
  }
  dialog.addEventListener("close", () => { value.value = ""; dialog.remove(); });
  showDialog(dialog);
  await reload();
}

function publicSourceLink(url, label, cls = "") {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    return h("a", { class: cls, href: parsed.href, target: "_blank", rel: "noopener noreferrer" }, label, icon("external", "xs"));
  } catch { return null; }
}

function discoveryTabs(dialog, kind, onChoose) {
  const owned = dialog.querySelector(".d-body");
  const browse = h("div", { class: "discovery-body", hidden: true });
  const tabs = h("div", { class: "seg discovery-tabs", role: "tablist", "aria-label": t("explore.views") });
  const mine = h("button", { type: "button", role: "tab", class: "active", "aria-selected": "true", "data-discovery-tab": "mine" }, t("explore.mine"));
  const explore = h("button", { type: "button", role: "tab", "aria-selected": "false", "data-discovery-tab": "explore" }, t("explore.title"));
  let loaded = false;
  const show = (isExplore) => {
    owned.hidden = isExplore; browse.hidden = !isExplore;
    mine.classList.toggle("active", !isExplore); explore.classList.toggle("active", isExplore);
    mine.setAttribute("aria-selected", String(!isExplore)); explore.setAttribute("aria-selected", String(isExplore));
    if (isExplore && !loaded) { loaded = true; renderDiscovery(browse, kind, async (item) => { await onChoose(item); show(false); }); }
  };
  mine.onclick = () => show(false); explore.onclick = () => show(true);
  tabs.append(mine, explore);
  dialog.querySelector(".d-head").append(tabs);
  owned.after(browse);
}

function renderDiscovery(root, kind, onChoose) {
  const isSkill = kind === "skills";
  const query = textField({ type: "search", class: "field discovery-query", placeholder: t(isSkill ? "explore.skillSearch" : "explore.mcpSearch"), "aria-label": t("explore.search") });
  const search = h("button", { class: "btn", type: "submit" }, t("explore.search"));
  const repository = textField({ class: "field discovery-repo", value: "anthropics/skills", placeholder: "owner/repository", "aria-label": t("explore.repository") });
  const sources = selectField({ options: [{ value: "anthropics/skills", label: "Anthropic" }, { value: "custom", label: t("explore.customRepo") }], label: t("explore.source"), className: "discovery-sources" });
  const sourceRow = h("div", { class: "discovery-source-row" }, sources, repository);
  const results = h("div", { class: "discovery-results" });
  const notice = h("div", { class: "discovery-notice", role: "status", "aria-live": "polite" });
  const more = h("button", { class: "btn discovery-more", type: "button", hidden: true }, t("explore.more"));
  const warnings = h("div", { class: "discovery-warnings" });
  const searchForm = h("form", { class: "discovery-search-form" }, isSkill ? sourceRow : null, h("div", { class: "discovery-search-row" }, query, search));
  let next = "", pageItems = [], sequence = 0, lastParams = null;
  const summary = h("p", { class: "discovery-lead" }, t(isSkill ? "explore.skillLead" : "explore.mcpLead"));
  root.replaceChildren(summary, searchForm, notice, warnings, results, more);
  repository.hidden = true;
  sources.onchange = () => {
    repository.hidden = sources.value !== "custom";
    searchForm.classList.toggle("custom-repository", sources.value === "custom");
    if (sources.value !== "custom") { repository.value = sources.value; load(false); }
    else { repository.value = ""; repository.focus(); }
  };
  searchForm.onsubmit = (event) => { event.preventDefault(); load(false); };
  more.onclick = () => load(true);
  const description = (text) => text ? h("p", { class: "discovery-description" }, text) : null;
  const row = (item) => {
    const canConnect = (item.remotes || []).some((remote) => remote.connectable !== false && remote.transport === "streamable-http" && /^https:\/\//.test(remote.url));
    return h("article", { class: "discovery-card", "data-discovery-id": item.id || item.name },
      h("div", { class: "discovery-card-heading" }, h("span", { class: "discovery-icon", "aria-hidden": "true" }, icon(isSkill ? "sparkles" : "link", "sm")),
        h("div", { class: "grow" }, h("h3", {}, item.name), h("span", { class: "discovery-source" }, isSkill ? item.repository : item.version || "MCP Registry"))),
      description(item.description),
      h("div", { class: "discovery-card-foot" },
        !isSkill ? h("span", { class: "chip" }, t(canConnect ? "explore.remote" : "explore.local")) : h("span", { class: "discovery-source" }, item.path?.replace(/\/SKILL\.md$/, "") || "SKILL.md"),
        h("button", { type: "button", class: "btn sm", "data-discovery-preview": "", onclick: () => preview(item) }, t("explore.preview"))));
  };
  async function load(append) {
    const text = query.value.trim();
    if (!isSkill && text && [...text].length < 3) { notice.textContent = t("explore.minQuery"); return; }
    if (isSkill && !repository.value.trim()) { notice.textContent = t("explore.repoRequired"); repository.focus(); return; }
    const request = ++sequence;
    const params = append && lastParams ? new URLSearchParams(lastParams) : new URLSearchParams({ query: text });
    if (isSkill && !append) params.set("repo", repository.value.trim());
    if (append && next) params.set("cursor", next);
    else { lastParams = params.toString(); pageItems = []; results.replaceChildren(); warnings.replaceChildren(); }
    search.disabled = true; more.disabled = true; notice.replaceChildren(h("span", { class: "spinner" }), t("common.loading"));
    try {
      const data = await api("GET", `/api/discovery/${kind}?${params}`);
      if (request !== sequence || !root.isConnected) return;
      if (isSkill && data.sources?.length) {
        const selected = sources.value;
        sources.setOptions([...data.sources.map((source) => ({ value: source.repository, label: source.name })), { value: "custom", label: t("explore.customRepo") }]);
        sources.value = sources.options.some((option) => option.value === selected) ? selected : "custom";
      }
      const seen = new Set(pageItems.map((item) => item.id || `${item.name}:${item.version || ""}`));
      pageItems.push(...(data.items || []).filter((item) => !seen.has(item.id || `${item.name}:${item.version || ""}`)));
      next = data.next_cursor || "";
      if (isSkill && data.ref) {
        const pinned = new URLSearchParams(lastParams); pinned.set("ref", data.ref); lastParams = pinned.toString();
      }
      warnings.replaceChildren(...(data.warnings?.length ? [h("details", {}, h("summary", {}, t("explore.skipped", { n: data.warnings.length })), h("ul", {}, data.warnings.map((warning) => h("li", {}, warning))))] : []));
      notice.textContent = pageItems.length ? t("explore.resultCount", { n: pageItems.length }) : t("explore.noResults");
      results.replaceChildren(...pageItems.map(row)); more.hidden = !next;
    } catch (error) {
      if (request !== sequence) return;
      notice.replaceChildren(h("span", { class: "err-text" }, error.message), h("button", { class: "btn sm", type: "button", onclick: () => load(append) }, t("common.reload")));
    } finally {
      if (request === sequence) { search.disabled = false; more.disabled = false; }
    }
  }
  const packageDetails = (pkg) => {
    const runtime = pkg.runtime_hint || pkg.runtimeHint;
    const argumentsList = [...(pkg.runtime_arguments || pkg.runtimeArguments || []), ...(pkg.package_arguments || pkg.packageArguments || [])];
    const variables = pkg.environment_variables || pkg.environmentVariables || [];
    return h("div", { class: "discovery-package" },
      h("div", { class: "row" }, h("strong", { class: "mono" }, pkg.identifier || pkg.name), h("span", { class: "chip" }, pkg.registry_type || pkg.registryType || "package")),
      h("p", { class: "muted small" }, [pkg.version, typeof pkg.transport === "string" ? pkg.transport : pkg.transport?.type].filter(Boolean).join(" · ")),
      runtime ? h("dl", { class: "discovery-package-meta" }, h("dt", {}, t("explore.runtime")), h("dd", { class: "mono" }, runtime)) : null,
      argumentsList.length ? h("div", { class: "discovery-package-options" }, h("h4", {}, t("explore.arguments")), argumentsList.map((arg) => h("div", {},
        h("code", {}, arg.secret ? arg.name || t("explore.secretArgument") : arg.value || arg.name || ""),
        arg.description ? h("span", { class: "muted small" }, arg.description) : null))) : null,
      variables.length ? h("div", { class: "discovery-package-options" }, h("h4", {}, t("explore.environment")), variables.map((variable) => h("div", {},
        h("code", {}, variable.name), variable.required || variable.isRequired ? h("span", { class: "chip" }, t("explore.required")) : null,
        variable.description ? h("p", { class: "muted small" }, variable.description) : null))) : null);
  };
  async function preview(item) {
    const content = h("div", { class: "d-body discovery-preview-content" }, t("common.loading"));
    const close = h("button", { type: "button", class: "btn ghost", onclick: () => dialog.close() }, t("common.close"));
    const actions = h("div", { class: "d-foot" }, close);
    const dialog = h("dialog", { class: "discovery-preview" }, h("div", { class: "d-head" }, h("h2", {}, item.name)), content, actions);
    dialog.addEventListener("close", () => dialog.remove());
    showDialog(dialog);
    try {
      if (isSkill) {
        const params = new URLSearchParams({ repo: item.repository, path: item.path, ref: item.ref || "HEAD" });
        const detail = await api("GET", `/api/discovery/skills/detail?${params}`);
        if (!dialog.isConnected) return;
        content.replaceChildren(
          h("p", { class: "discovery-preview-description" }, detail.description || item.description || ""),
          publicSourceLink(detail.url || item.url, detail.repository || item.repository, "discovery-source-link"),
          detail.has_supporting_files ? h("div", { class: "discovery-supporting" }, h("strong", {}, t("explore.supportingTitle")), h("p", {}, t("explore.supportingNote")),
            h("ul", {}, (detail.reference_files || []).slice(0, 30).map((path) => h("li", { class: "mono" }, path)))) : null,
          h("details", { class: "discovery-document", open: true }, h("summary", {}, "SKILL.md"), h("pre", {}, detail.instructions || "")));
        if (detail.importable === true) {
          const importName = textField({ class: "field discovery-import-name", value: String(detail.name || item.name).toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z]+/, "").slice(0, 64), maxlength: 64, "aria-label": t("explore.importName") });
          const error = h("div", { class: "err-text", role: "alert" });
          const add = h("button", { class: "btn primary", type: "button", "data-discovery-add": "", onclick: async () => {
            if (!/^[a-z][a-z0-9_-]{0,63}$/.test(importName.value.trim())) { error.textContent = t("explore.invalidName"); importName.focus(); return; }
            add.disabled = true;
            try { await onChoose({ ...detail, name: importName.value.trim() }); dialog.close(); }
            catch (failure) { error.textContent = failure.message; }
            finally { add.disabled = false; }
          } }, t("explore.addSkill"));
          content.append(h("label", { class: "lbl" }, t("explore.importName"), importName), error);
          actions.append(add);
        } else if (!detail.has_supporting_files) content.append(h("p", { class: "muted small" }, t("explore.cannotImport")));
      } else {
        const remotes = item.remotes || [], packages = item.packages || [];
        content.replaceChildren(h("p", { class: "discovery-preview-description" }, item.description || ""),
          publicSourceLink(typeof item.repository === "string" && item.repository.startsWith("https:") ? item.repository : item.repository?.url || item.url, t("explore.sourceCode"), "discovery-source-link"),
          remotes.length ? h("section", { class: "discovery-remotes" }, h("h3", {}, t("explore.endpoints")), remotes.map((remote) => {
            const supported = remote.connectable !== false && remote.transport === "streamable-http" && /^https:\/\//.test(remote.url);
            return h("div", { class: "discovery-remote" }, h("div", { class: "grow" }, h("span", { class: "chip" }, remote.transport || "remote"),
              h("p", { class: "mono" }, remote.url), h("p", { class: "muted small" }, t(remote.auth_required ? "explore.authRequired" : "explore.authUnknown")),
              remote.headers?.length ? h("p", { class: "small" }, t("explore.authHeaders"), " ", remote.headers.map((entry) => entry.name).join(", ")) : null),
              supported ? h("button", { class: "btn sm primary", type: "button", "data-discovery-connect": "", onclick: async () => { await onChoose({ ...item, remote }); dialog.close(); } }, t("explore.configure")) : h("span", { class: "muted small" }, t("explore.transportUnsupported")));
          })) : null,
          packages.length ? h("section", { class: "discovery-packages" }, h("h3", {}, t("explore.packages")), h("p", { class: "muted small" }, t("explore.packageNote")), packages.map(packageDetails)) : null,
          !remotes.length && !packages.length ? h("p", { class: "muted" }, t("explore.noEndpoint")) : null);
      }
    } catch (error) { content.replaceChildren(h("p", { class: "err-text", role: "alert" }, error.message)); }
  }
  load(false);
}

// openSkills 是“我的 Skill”（WEB-SKILLS，/api/skills；Runtime 的 N-14）：列出看得到的 Skill（平台、团队的只读，我的可以编辑与收回，
// 被遮住的写明不会被用到），新建与编辑我的（名字、说明、做法；编辑时名字不能改，原有的文件照旧带上）。
async function openSkills(container = null) {
  if (!container && document.querySelector("dialog.skills")) return;
  const list = h("div", { class: "skill-list" }, h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading")));
  const name = textField({ class: "skill-name", placeholder: t("skills.name"), maxlength: 64, autocomplete: "off", spellcheck: "false" });
  const description = textField({ class: "skill-description", placeholder: t("skills.description"), maxlength: 1024 });
  const instructions = textField({ class: "skill-instructions", placeholder: t("skills.instructions"), rows: 8, spellcheck: "false" }, true);
  const filesNote = h("div", { class: "muted small skill-files" });
  const save = h("button", { class: "btn sm primary skill-save", onclick: () => saveSkill() }, t("skills.save"));
  const cancel = h("button", { class: "btn sm ghost skill-cancel", onclick: () => resetForm() }, t("skills.cancel"));
  const form = h("div", { class: "skill-form" }, h("h3", {}, t("skills.editor")), h("label", { class: "lbl" }, t("skills.name"), name), h("label", { class: "lbl" }, t("skills.description"), description), h("label", { class: "lbl" }, t("skills.instructions"), instructions), filesNote, h("div", { class: "row" }, save, cancel));
  const dialog = h(container ? "section" : "dialog", { class: "skills" + (container ? " page management-page" : "") },
    h("div", { class: "d-head" }, h("h2", {}, t("skills.title"))),
    h("div", { class: "d-body" }, h("div", { class: "skills-note" }, t("skills.note")), list, form),
    container ? null : h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))),
  );
  // 正在编辑的 Skill 原有的文件：页上不改它们，保存时照旧带上。
  let files = null;
  const resetForm = () => {
    name.value = ""; name.readOnly = false; description.value = ""; instructions.value = "";
    files = null; filesNote.textContent = ""; cancel.hidden = true;
  };
  const row = (s) => h("div", { class: "conn-row skill-row", "data-name": s.name, "data-scope": s.scope },
    h("div", { class: "grow" },
      h("div", { class: "t" }, s.name, h("span", { class: "chip" }, t(`skills.scope.${s.scope}`))),
      h("div", { class: "m skill-row-summary" }, builtinSkillSummary(s) || s.description || ""),
      (builtinSkillSummary(s) || s.description?.length > 130) ? h("details", { class: "skill-row-details" }, h("summary", {}, t("personal.fullDescription")), h("p", {}, s.description || "")) : null,
      s.shadowed ? h("div", { class: "m skill-shadowed" }, t("skills.shadowed")) : null),
    h("button", { class: "btn sm skill-view", onclick: () => viewSkill(s.name) }, t("skills.view")),
    s.scope === "user" ? h("button", { class: "btn sm skill-edit", onclick: () => editSkill(s.name) }, t("skills.edit")) : null,
    s.scope === "user" ? h("button", { class: "btn sm skill-retire", onclick: () => retireSkill(s.name) }, t("skills.retire")) : null);
  const search = textField({ class: "field management-search", type: "search", placeholder: t("skills.search"), "aria-label": t("skills.search") });
  let listed = null;
  search.addEventListener("input", () => { if (listed) draw(listed); });
  list.before(search);
  const draw = (data) => {
    listed = data;
    if (data.available === false) {
      list.replaceChildren(h("div", { class: "muted skills-unavailable" }, t("skills.unavailable")));
      form.remove();
      return;
    }
    const q = search.value.trim().toLowerCase();
    const items = (data.skills || []).filter((item) => !q || `${item.name} ${item.description || ""}`.toLowerCase().includes(q));
    list.replaceChildren(items.length ? h("div", { class: "conn-list" }, items.map(row)) : h("div", { class: "muted" }, t("skills.empty")));
  };
  const reload = async () => {
    try { draw(await api("GET", "/api/skills")); } catch (ex) { list.replaceChildren(h("div", { class: "error-box", role: "alert" }, ex.message), h("button", { class: "btn", onclick: reload }, t("common.reload"))); }
  };
  async function editSkill(n) {
    try {
      const { skill } = await api("GET", `/api/skills/${encodeURIComponent(n)}`);
      name.value = skill.name; name.readOnly = true;
      description.value = skill.description || "";
      instructions.value = skill.instructions || "";
      files = skill.files && skill.files.length ? skill.files : null;
      filesNote.textContent = files ? t("skills.files", { n: files.length }) : "";
      cancel.hidden = false;
      instructions.focus();
    } catch (ex) { report(ex); }
  }
  async function saveSkill() {
    const n = name.value.trim();
    if (!n || !description.value.trim() || !instructions.value.trim()) { toast(t("skills.required"), true); (!n ? name : !description.value.trim() ? description : instructions).focus(); return; }
    const body = { description: description.value, instructions: instructions.value };
    if (files) body.files = files;
    save.disabled = true;
    try {
      await api("PUT", `/api/skills/${encodeURIComponent(n)}`, body);
      toast(t("skills.saved", { name: n }));
      resetForm();
      await reload();
    } catch (ex) { report(ex); } finally { save.disabled = false; }
  }
  async function retireSkill(n) {
    if (!(await askConfirm({ message: t("skills.retireConfirm", { name: n }) }))) return;
    try {
      await api("DELETE", `/api/skills/${encodeURIComponent(n)}`);
      toast(t("skills.retired", { name: n }));
      if (name.readOnly && name.value === n) resetForm();
      await reload();
    } catch (ex) { report(ex); }
  }
  discoveryTabs(dialog, "skills", async (skill) => {
    const available = await api("GET", "/api/skills");
    if ((available.skills || []).some((item) => item.name === skill.name)) throw new Error(t("explore.nameExists"));
    await api("PUT", `/api/skills/${encodeURIComponent(skill.name)}`, { description: skill.description, instructions: skill.instructions });
    toast(t("skills.saved", { name: skill.name }));
    await reload();
  });
  resetForm();
  dialog.addEventListener("close", () => dialog.remove());
  if (container) container.replaceChildren(dialog);
  else showDialog(dialog);
  await reload();
}

// openMcp 是“我的 MCP”（/api/mcp；Runtime 的 N-15）：登记自己的远程 MCP Server（https 地址，鉴权头引用“网络密钥”页里的
// 一个名字，值不经这里），看它的工具，逐个打开并定权限：只读（远端自己说只读的才能选）或不可逆写（每次调用前要你批准）。
// 新出现与参数变了的工具先关着；删掉连接后，正在跑的任务也不能再调它。任务开始时用的是当时打开的工具。
async function openMcp(container = null) {
  if (!container && document.querySelector("dialog.mcp")) return;
  const list = h("div", { class: "mcp-list" }, h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading")));
  const name = textField({ class: "mcp-name", placeholder: t("mcp.name"), maxlength: 32, autocomplete: "off", spellcheck: "false" });
  const url = textField({ class: "mcp-url", placeholder: "https://example.com/mcp", autocomplete: "off", spellcheck: "false" });
  const secret = selectField({ options: [{ value: "", label: t("mcp.noSecret") }], label: t("mcp.auth"), className: "mcp-secret" });
  const header = textField({ class: "mcp-header", placeholder: t("mcp.header"), maxlength: 64, autocomplete: "off", spellcheck: "false" });
  const create = h("button", { class: "btn sm primary mcp-create", onclick: () => createConn() }, t("mcp.create"));
  const form = h("div", { class: "mcp-form" }, h("div", { class: "t" }, t("mcp.add")), h("label", { class: "lbl" }, t("mcp.name"), name), h("label", { class: "lbl" }, t("mcp.url"), url), h("label", { class: "lbl" }, t("mcp.auth"), secret), h("label", { class: "lbl" }, t("mcp.header"), header), state.config.network_secrets ? h("button", { class: "btn ghost sm", onclick: openSecrets }, t("secrets.open")) : null, create);
  const dialog = h(container ? "section" : "dialog", { class: "mcp" + (container ? " page management-page" : "") },
    h("div", { class: "d-head" }, h("h2", {}, t("mcp.title"))),
    h("div", { class: "d-body" }, h("div", { class: "mcp-note" }, t("mcp.note")), list, form),
    container ? null : h("div", { class: "d-foot" }, h("button", { class: "btn ghost", onclick: () => dialog.close() }, t("common.close"))),
  );
  const open = new Set();
  const stateText = (c) => c.state === "ready" ? t("mcp.ready", { n: (c.tools || []).filter((x) => x.enabled).length, total: (c.tools || []).length })
    : t("mcp.error", { why: t(`mcp.err.${c.error_code}`) === `mcp.err.${c.error_code}` ? c.error_code : t(`mcp.err.${c.error_code}`) });
  const toolRow = (c, tool, edits) => {
    const readOnly = tool.read_only_hint === true;
    const choice = selectField({ label: tool.tool, className: "mcp-effect", disabled: !!tool.unavailable_reason, value: tool.enabled ? tool.effect : "", options: [
      { value: "", label: t("mcp.off") },
      { value: "read", label: readOnly ? t("mcp.read") : t("mcp.readNotOffered"), disabled: !readOnly },
      { value: "write_irreversible", label: t("mcp.write") }] });
    const timeout = textField({ class: "mcp-timeout", type: "number", min: 1, max: 300, value: tool.timeout_s || 30, title: t("mcp.timeout"), "aria-label": `${tool.tool} · ${t("mcp.timeout")}` });
    const mark = () => edits.set(tool.tool, { tool: tool.tool, enabled: !!choice.value, effect: choice.value, timeout_s: Number(timeout.value) || 30, schema_digest: tool.schema_digest });
    choice.addEventListener("change", mark);
    timeout.addEventListener("change", mark);
    return h("div", { class: "mcp-tool", "data-tool": tool.tool },
      h("div", { class: "grow" },
        h("div", { class: "t" }, tool.tool, h("span", { class: "chip mono" }, tool.name), readOnly ? h("span", { class: "chip" }, t("mcp.readOnlyHint")) : null),
        h("div", { class: "m mcp-desc" }, tool.description || ""),
        tool.unavailable_reason ? h("div", { class: "m mcp-unavailable" }, t(`mcp.err.${tool.unavailable_reason}`)) : null),
      choice, timeout);
  };
  const connRow = (c) => {
    const edits = new Map();
    const tools = open.has(c.connection_id)
      ? h("div", { class: "mcp-tools" },
        c.tools.length ? c.tools.map((x) => toolRow(c, x, edits)) : h("div", { class: "muted" }, t("mcp.noTools")),
        c.tools.length ? h("div", { class: "row" }, h("button", { class: "btn sm primary mcp-save", onclick: () => saveTools(c, edits) }, t("mcp.save"))) : null)
      : null;
    return h("div", { class: "conn-row mcp-row" + (c.state === "ready" ? " on" : ""), "data-name": c.name },
      h("div", { class: "grow" },
        h("div", { class: "t" }, c.name, c.server_name ? h("span", { class: "chip" }, c.server_name) : null, c.secret_name ? h("span", { class: "chip" }, t("mcp.usesSecret", { name: c.secret_name })) : null),
        h("div", { class: "m mono" }, c.url),
        h("div", { class: "m mcp-state" }, stateText(c)),
        tools),
      h("div", { class: "col" },
        h("button", { class: "btn sm mcp-tools-toggle", onclick: () => toggle(c) }, open.has(c.connection_id) ? t("mcp.hideTools") : t("mcp.showTools")),
        h("button", { class: "btn sm mcp-refresh", onclick: () => refresh(c) }, t("mcp.refresh")),
        h("button", { class: "btn sm mcp-delete", onclick: () => removeConn(c) }, t("mcp.delete"))));
  };
  let items = [];
  const draw = () => {
    list.replaceChildren(items.length ? h("div", { class: "conn-list" }, items.map(connRow)) : h("div", { class: "muted" }, t("mcp.empty")));
  };
  const reload = async () => {
    try {
      const data = await api("GET", "/api/mcp");
      if (data.available === false) {
        list.replaceChildren(h("div", { class: "muted mcp-unavailable" }, t("mcp.unavailable")));
        form.hidden = true;
        return;
      }
      // 列表不带参数 schema；展开的连接另取一次全的。
      items = await Promise.all((data.connections || []).map(async (c) => open.has(c.connection_id) ? (await api("GET", `/api/mcp/${encodeURIComponent(c.connection_id)}`)).connection : c));
      draw();
    } catch (ex) { list.replaceChildren(h("div", { class: "error-box", role: "alert" }, ex.message), h("button", { class: "btn", onclick: reload }, t("common.reload"))); }
  };
  const loadSecrets = async () => {
    if (!state.config.network_secrets) return;
    try {
      const secrets = (await api("GET", "/api/secrets")).secrets || [];
      secret.setOptions([{ value: "", label: t("mcp.noSecret") }, ...secrets.map((s) => ({ value: s.name, label: s.name }))]);
    } catch { /* 网络密钥不可用时只能建不带鉴权的连接 */ }
  };
  async function toggle(c) {
    if (open.has(c.connection_id)) open.delete(c.connection_id); else open.add(c.connection_id);
    await reload();
  }
  async function createConn() {
    const n = name.value.trim(), u = url.value.trim();
    if (!n || !u) { toast(t("mcp.required"), true); (!n ? name : url).focus(); return; }
    create.disabled = true;
    try {
      const { connection, created } = await api("POST", "/api/mcp", { name: n, url: u, secret_name: secret.value, header: header.value.trim() });
      toast(created ? t("mcp.created", { name: n }) : t("mcp.exists", { name: n }));
      if (connection.state !== "ready") toast(stateText(connection), true);
      name.value = ""; url.value = ""; header.value = ""; secret.value = "";
      open.add(connection.connection_id);
      await reload();
    } catch (ex) { report(ex); } finally { create.disabled = false; }
  }
  async function refresh(c) {
    try {
      const r = await api("POST", `/api/mcp/${encodeURIComponent(c.connection_id)}/refresh`);
      toast(r.connection.state === "ready" ? t("mcp.refreshed", { added: r.added.length, disabled: r.disabled.length, removed: r.removed.length }) : stateText(r.connection), r.connection.state !== "ready");
      await reload();
    } catch (ex) { report(ex); }
  }
  async function saveTools(c, edits) {
    if (!edits.size) return;
    const changes = [...edits.values()];
    if (changes.some((x) => x.enabled && x.effect === "write_irreversible") && !(await askConfirm({ message: t("mcp.writeConfirm"), danger: false }))) return;
    try {
      await api("PUT", `/api/mcp/${encodeURIComponent(c.connection_id)}/tools`, { tools: changes });
      toast(t("mcp.saved", { name: c.name }));
      await reload();
    } catch (ex) { report(ex); }
  }
  async function removeConn(c) {
    if (!(await askConfirm({ message: t("mcp.deleteConfirm", { name: c.name }) }))) return;
    try {
      await api("DELETE", `/api/mcp/${encodeURIComponent(c.connection_id)}`);
      toast(t("mcp.deleted", { name: c.name }));
      open.delete(c.connection_id);
      await reload();
    } catch (ex) { report(ex); }
  }
  discoveryTabs(dialog, "mcp", async (item) => {
    name.value = String(item.name).split("/").pop().toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^[^a-z]+/, "").slice(0, 32);
    url.value = item.remote.url;
    const declaredHeaders = item.remote.headers || [];
    header.value = declaredHeaders.length === 1 && declaredHeaders[0].name !== "Authorization" ? declaredHeaders[0].name : "";
    secret.value = "";
    requestAnimationFrame(() => { form.scrollIntoView({ block: "nearest" }); name.focus(); });
  });
  dialog.addEventListener("close", () => dialog.remove());
  if (container) container.replaceChildren(dialog);
  else showDialog(dialog);
  await Promise.all([reload(), loadSecrets()]);
}

// drawGitHubApp 是账号页里的 GitHub App 一段（G-05，/api/github/status）：旧 OAuth 连接的提示、安装或调整的入口、
// 各仓库的远端状况（暂停、卸载、移除、删除时写明怎么办）。
async function drawGitHubApp(slot) {
  let st;
  try { st = await api("GET", "/api/github/status"); } catch (ex) { report(ex); return; }
  const external = { target: "_blank", rel: "noopener" };
  const installs = st.installations || [];
  const lines = [];
  if (!st.connected) lines.push(h("div", { class: "m" }, t("github.notConnected")));
  else if (st.legacy) lines.push(h("div", { class: "gh-note" }, h("span", {}, t("github.legacy")), h("a", { class: "btn sm gh-reconnect", href: "/api/auth/github/login?link=1" }, t("github.reconnect"))));
  lines.push(installs.length
    ? h("div", { class: "gh-line" }, h("span", { class: "m" }, t("github.installed", { n: installs.length })), h("a", { class: "btn sm gh-adjust", href: st.install_url, ...external }, t("github.adjust")))
    : h("div", { class: "gh-line" }, h("span", { class: "m" }, t("github.notInstalled")), h("a", { class: "btn sm primary gh-install", href: st.install_url, ...external }, t("github.install"))));
  const repos = (st.projects || []).map((p) => {
    const s = p.remote_state || "ok";
    return h("div", { class: "gh-repo" + (p.remote_updated ? " gh-updated" : ""), "data-repo": p.repo, "data-state": s },
      h("span", { class: "t" }, p.repo),
      h("span", { class: "m" }, t("github.state." + s), p.remote_updated ? " · " + t("github.remoteUpdated") : null));
  });
  slot.replaceChildren(h("div", { class: "github-app" },
    h("div", { class: "gh-head" }, t("github.title")),
    lines,
    h("div", { class: "gh-sub" }, t("github.repos")),
    repos.length ? h("div", { class: "gh-repos" }, repos) : h("div", { class: "m" }, t("github.noRepos"))));
}

async function disconnect(p, draw) {
  if (!(await askConfirm({ message: t("account.disconnectConfirm", { name: p.name }) }))) return;
  try {
    const r = await api("POST", `/api/account/connections/${p.id}/disconnect`);
    state.me = await api("GET", "/api/me");
    draw(r);
    renderSide();
    toast(t("account.disconnected", { name: p.name }));
  } catch (ex) { report(ex); }
}

// ---------------------------------------------------------------- 外观

// HeroUI 的深色变量只认 data-theme（不看 prefers-color-scheme），所以“跟随系统”也解析成明确的 light 或 dark。
const systemDark = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const t = ls.get("cw_theme");
  document.documentElement.dataset.theme = t === "light" || t === "dark" ? t : systemDark.matches ? "dark" : "light";
}
systemDark.addEventListener("change", applyTheme);

// ---------------------------------------------------------------- 弹出菜单

let pop = null;

function openPop(anchor, build, opts = {}) {
  if (pop && pop.anchor === anchor) return closePop();
  closePop();
  const el = h("div", { class: "pop" + (opts.className ? " " + opts.className : ""), role: opts.role || "menu", "aria-label": opts.label || null });
  append(el, build(closePop));
  if (opts.matchWidth) el.style.width = `${Math.max(anchor.getBoundingClientRect().width, 220)}px`;
  el.style.overflowY = opts.internalScroll ? "hidden" : "auto";
  document.body.append(el);
  let frame = 0;
  const viewport = window.visualViewport;
  const setStyle = (name,value) => {if (el.style[name] !== value) el.style[name]=value;};
  const position = () => {
    if (!anchor.isConnected || !el.isConnected) {if(pop?.el===el)closePop();return;}
    const margin=8,gap=6;
    const leftEdge=viewport?.offsetLeft || 0,topEdge=viewport?.offsetTop || 0;
    const width=viewport?.width || innerWidth,height=viewport?.height || innerHeight;
    const rightEdge=leftEdge+width,bottomEdge=topEdge+height;
    const r=anchor.getBoundingClientRect();
    const above=Math.max(0,r.top-topEdge-margin-gap),below=Math.max(0,bottomEdge-r.bottom-margin-gap);
    const placeAbove=above>=below;
    const available=placeAbove?above:below;
    // Constrain height to the chosen side; on cramped visual viewports use the
    // viewport itself so the settings footer remains reachable above the keyboard.
    setStyle("maxHeight",`${Math.max(1,Math.min(height-margin*2,available<180?height-margin*2:available))}px`);
    setStyle("maxWidth",`${Math.max(1,width-margin*2)}px`);
    const box=el.getBoundingClientRect();
    const left=Math.max(leftEdge+margin,Math.min(r.left,rightEdge-box.width-margin));
    const preferred=placeAbove?r.top-gap-box.height:r.bottom+gap;
    const top=Math.max(topEdge+margin,Math.min(preferred,bottomEdge-box.height-margin));
    setStyle("left",`${left}px`);setStyle("top",`${top}px`);
  };
  const schedule = () => {
    if (frame) return;
    frame=requestAnimationFrame(()=>{frame=0;if(pop?.el===el)position();});
  };
  const observer=new ResizeObserver(schedule);
  observer.observe(el);observer.observe(anchor);
  for(const child of el.querySelectorAll("textarea, .hero-text"))observer.observe(child);
  const mutations=new MutationObserver(schedule);
  mutations.observe(el,{subtree:true,childList:true,attributes:true,attributeFilter:["hidden"]});
  window.addEventListener("resize",schedule);
  window.addEventListener("scroll",schedule,true);
  viewport?.addEventListener("resize",schedule);viewport?.addEventListener("scroll",schedule);
  anchor.classList.add("open");
  pop={el,anchor,reposition:position,cleanup:()=>{
    if(frame)cancelAnimationFrame(frame);
    observer.disconnect();mutations.disconnect();
    window.removeEventListener("resize",schedule);window.removeEventListener("scroll",schedule,true);
    viewport?.removeEventListener("resize",schedule);viewport?.removeEventListener("scroll",schedule);
  }};
  position();
}

function closePop() {
  if (!pop) return;
  const previous=pop;pop=null;
  previous.cleanup?.();
  previous.el.remove();
  releaseFields(previous.el);
  previous.anchor.classList.remove("open");
  if (ui.barDirty) updateComposer(true);
}

function popItem(ic, title, desc, selected, onclick, disabled = false) {
  return h("button", { class: "pop-item", disabled, onclick },
    icon(ic, "sm"), h("div", { class: "grow" }, h("div", { class: "t" }, title), desc ? h("div", { class: "d" }, desc) : null),
    selected ? icon("check", "sm check") : null);
}

// ---------------------------------------------------------------- 登录

function renderLogin(message = "") {
  releaseSide();
  clearUploadDrafts();
  closeStreams();
  closeDrawer();
  closePop();
  const hashError = new URLSearchParams(location.hash.split("?")[1] || "").get("error");
  const err = h("div", { class: "err-text" }, message || hashError || "");
  const tenant = h("input", { class: "field", placeholder: t("login.tenantPh"), autocomplete: "organization", value: ls.get("cw_tenant") || "" });
  const user = h("input", { class: "field", placeholder: t("login.userPh"), autocomplete: "username", value: ls.get("cw_user") || "" });
  const submit = h("button", { class: "btn primary block", type: "submit" }, t("login.devSubmit"));
  const form = h("form", { class: "col", onsubmit: async (e) => {
    e.preventDefault();
    submit.disabled = true;
    err.textContent = "";
    try {
      const me = await api("POST", "/api/login", { tenant: tenant.value, user: user.value });
      ls.set("cw_tenant", me.tenant);
      ls.set("cw_user", me.user);
      state.me = await api("GET", "/api/me");
      await enterApp();
    } catch (ex) {
      if (ex.message !== "unauthorized") err.textContent = ex.message;
    } finally {
      submit.disabled = false;
    }
  } },
    h("div", {}, h("label", { class: "lbl" }, t("login.tenant")), tenant),
    h("div", {}, h("label", { class: "lbl" }, t("login.user")), user),
    submit,
  );
  // 第三方登录：GitHub 是主按钮，其余 Git 平台收在它下面的“其他 Git 平台”里，Google 单独一个。
  // 开发环境（开着开发登录）里没配置的也列出来、不可点，说明还能接哪些。
  const usable = (p) => p && (p.configured || state.config.dev_login);
  const oauthButton = (p, cls, label) => p.configured
    ? h("a", { class: `btn block ${cls}`, href: `/api/auth/${p.id}/login` }, badge(p.id), h("span", {}, label))
    : h("button", { class: `btn block ${cls}`, type: "button", disabled: true, title: t("login.notConfiguredTitle", { name: p.name, env: `CODING_${p.id.toUpperCase()}` }) },
      badge(p.id), h("span", {}, label), h("span", { class: "off" }, t("login.notConfigured")));
  const all = providerList();
  const gh = all.find((p) => p.id === "github");
  const google = all.find((p) => p.id === "google");
  const others = all.filter((p) => p.git && p.id !== "github" && usable(p));
  const otherList = h("div", { class: "other-providers" + (others.some((p) => p.configured) && !usable(gh) ? "" : " hidden") },
    others.map((p) => oauthButton(p, "provider-btn", p.name)));
  const otherToggle = others.length ? h("button", {
    class: "other-toggle", type: "button",
    onclick: () => { otherList.classList.toggle("hidden"); otherToggle.classList.toggle("open"); },
  }, h("span", {}, t("login.otherGit")), h("span", { class: "names" }, others.map((p) => p.name).join(" · ")), icon("chevDown", "xs caret")) : null;
  const thirdParty = [
    usable(gh) ? oauthButton(gh, "github-btn", t("login.with", { name: gh.name })) : null,
    otherToggle, otherList,
    usable(google) ? oauthButton(google, "google-btn", t("login.with", { name: google.name })) : null,
  ].filter(Boolean);
  const hasThirdParty = usable(gh) || others.length || usable(google);
  mount(h("div", { class: "login-page" },
    h("div", { class: "login-card" },
      h("div", { class: "hero" },
        h("div", { class: "mark big" }, logo("lg")),
        h("h1", {}, "Coding Agent"),
        h("p", {}, t("login.tagline")),
      ),
      h("div", { class: "login-box" },
        thirdParty,
        hasThirdParty && state.config.dev_login ? h("div", { class: "sep" }, t("login.or")) : null,
        state.config.dev_login ? form : null,
        !hasThirdParty && !state.config.dev_login ? h("div", { class: "note" }, t("login.none")) : null,
        err,
      ),
      langSwitch(),
    ),
  ));
}

// langSwitch 是登录页底部的语言切换：每种语言用它自己的名字。
function langSwitch() {
  return h("div", { class: "lang-switch", role: "group", "aria-label": t("menu.language") },
    icon("globe", "xs"),
    LANGS.map((l) => h("button", { class: l.id === lang ? "active" : "", lang: l.tag, "aria-pressed": String(l.id === lang), onclick: () => setLang(l.id) }, l.label)));
}

async function logout() {
  entryUI.reset(); entryActivityFilter = "all";
  await api("POST", "/api/logout").catch(() => {});
  state.me = null;
  state.project = null;
  state.session = null;
  state.personalConfig = null;
  state.personalChoices.clear();
  state.draftEnvironment = "";
  state.environments = null;
  renderLogin();
}

// ---------------------------------------------------------------- 主界面与路由

async function enterApp() {
  entryUI.reset(); entryActivityFilter = "all";
  state.personalChoices.clear();
  state.personalConfig = null;
  state.draftEnvironment = "";
  state.environments = null;
  try { state.personalConfig = (await api("GET", "/api/personal-config")).config || null; } catch { /* Older deployments have no personal packages. */ }
  const personalEnv = state.personalConfig?.document?.defaults?.environmentId;
  state.draftEnvironment = personalEnv ?? "";
  [state.projects, state.samples, state.sessions] = await Promise.all([api("GET", "/api/projects"), api("GET", "/api/samples"), api("GET", "/api/sessions")]);
  loadActive();
  entryUI.refreshIndex(true);
  await loadEnvironments();
  await route();
  resumeWorkspaceOperations().catch(report);
}

function findProject(id) {
  return state.projects.find((p) => p.id === id) || null;
}

function findSession(pid, sid) {
  return state.sessions.find((s) => s.project_id === pid && s.id === sid) || null;
}

// 地址：#/w/<工作区>/s/<会话>、#/w/<工作区>/new（新会话草稿）、#/workspaces、#/activity、#/environments。
async function route() {
  const hash = location.hash;
  let m;
  if ((m = hash.match(/^#\/w\/([^/]+)\/s\/([^/?]+)/)) && findSession(m[1], m[2])) return openSession(m[1], m[2]);
  if ((m = hash.match(/^#\/w\/([^/?]+)\/new/)) && findProject(m[1])) return openDraft(m[1]);
  if (hash.startsWith("#/workspaces")) return go("workspaces");
  if (hash.startsWith("#/activity")) return go("activity");
  if (hash.startsWith("#/environments")) return go("environments");
  if (hash.startsWith("#/skills")) return goSettings("skills");
  if (hash.startsWith("#/mcp")) return goSettings("mcp");
  if (hash.startsWith("#/settings")) return goSettings(hash.split("/")[2]);
  return landing();
}

// landing：最近的会话；没有会话时开最近工作区的草稿；什么都没有时是欢迎页。
function landing() {
  const latest = state.sessions[0];
  if (latest && findProject(latest.project_id)) return openSession(latest.project_id, latest.id);
  if (state.projects[0]) return openDraft(state.projects[0].id);
  resetSessionState();
  state.project = null;
  state.session = null;
  state.view = "session";
  setHash("");
  renderApp();
}

let routedHash = "";
function setHash(hash) {
  routedHash = hash;
  if (location.hash !== hash) location.hash = hash;
}

function saveComposerDraft() {
  if (!state.project || state.view !== "session" || !ui.input) return;
  const key = personalChoiceKey();
  const value = ui.input.value;
  if (value) state.composerDrafts.set(key, value);
  else state.composerDrafts.delete(key);
}

function restoreComposerDraft() {
  const draft = state.composerDrafts.get(personalChoiceKey());
  if (draft && ui.input) {
    ui.input.value = draft;
    autosize();
    refreshSend();
  }
}

function resetSessionState() {
  taskSettingsGeneration++;
  closePop();
  closeStreams();
  closeDrawer();
  state.tasks = [];
  state.runs = new Map();
  state.detail = new Map();
  state.artifacts = new Map();
  state.guidance = new Map();
  state.queuedEdit = null;
  state.scrollAutoFollow = true;
  state.changes = null;
  state.repos = [];
  state.repoName = "";
  state.env = null;
  state.filesPath = "";
}

async function openSession(pid, sid) {
  saveComposerDraft();
  resetSessionState();
  state.view = "session";
  state.project = findProject(pid);
  state.session = findSession(pid, sid);
  installTaskSettings(state.session?.task_settings);
  const settingsGeneration=taskSettingsGeneration;
  state.sideOpen = false;
  setHash(`#/w/${pid}/s/${sid}`);
  if (state.session) {
    const base = sbase();
    try {
      const [tasks,settings] = await Promise.all([api("GET", `${base}/tasks`),api("GET", `${base}/settings`).catch(()=>null)]);
      if (sbase() !== base) return;
      if(settings && settingsGeneration===taskSettingsGeneration){state.session.task_settings=settings;installTaskSettings(settings);}
      state.tasks = tasks.slice().reverse();
      for (const item of state.tasks) {
        if (item?.id && (item.feedback === "up" || item.feedback === "down")) state.answerFeedback.set(item.id, item.feedback);
      }
    } catch (ex) { report(ex); }
  }
  renderApp();
  restoreComposerDraft();
  if (state.session) {
    entryUI.refreshIndex();
    await loadWorkspaceRepos();
    loadChanges();
    loadEnv();
    loadSources();
    const focus = focusTask();
    if (focus) loadDetail(focus);
    replayTasks();
  }
}

// openDraft 打开工作区里的新会话草稿：第一条消息发出时才真正开会话（复制工作副本）。
function openDraft(pid, repos = null) {
  saveComposerDraft();
  resetSessionState();
  state.view = "session";
  state.project = findProject(pid);
  state.session = null;
  if (isMulti() && Array.isArray(repos)) installWorkspaceRepos(repos);
  installDraftSettings();
  state.sideOpen = false;
  setHash(`#/w/${pid}/new`);
  renderApp();
  restoreComposerDraft();
  void loadSourcePolicy();
  if (ui.input) ui.input.focus();
  if (!Array.isArray(repos)) loadWorkspaceRepos();
}

function go(view) {
  saveComposerDraft();
  if(view === "activity") entryUI.refreshIndex();
  resetSessionState();
  state.view = view;
  state.session = null;
  state.sideOpen = false;
  setHash(`#/${view}`);
  renderApp();
}

function goSettings(section = "personal") {
  saveComposerDraft();
  resetSessionState();
  state.view = "settings";
  state.settingsSection = ["personal", "skills", "mcp", "entry"].includes(section) ? section : "personal";
  state.sideOpen = false;
  setHash(`#/settings/${state.settingsSection}`);
  renderApp();
}

// 设置页的分栏是 React 的 HeroUI Tabs（ui/chat/settings.tsx）：组件管分栏、键盘与 tabpanel，栏里的内容仍由下面的 fillSettings
// 画进组件交出来的宿主（onPanel）。换栏时组件给一个新的宿主；同一栏重画（保存后、换语言）时直接重画现有的宿主。
const SETTINGS_SECTIONS = [["personal", "personal.title"], ["skills", "skills.title"], ["mcp", "mcp.title"], ["entry", "entry.title"]];
let settingsPanel = null;

function fillSettings(content, section) {
  if (section === "entry") entryUI.renderPage(content);
  else if (section === "skills") openSkills(content);
  else if (section === "mcp") openMcp(content);
  else openPersonalConfig(false, content);
}

function settingsProps(section) {
  return {
    label: t("settings.title"), selected: section,
    sections: SETTINGS_SECTIONS.map(([id, label]) => ({ id, label: t(label) })),
    onSelect: (id) => goSettings(id),
    onPanel: (element, id) => {
      settingsPanel = { element, id };
      if (state.view === "settings" && id === (state.settingsSection || "personal")) fillSettings(element, id);
    },
  };
}

function nativeSettings(section) {
  const content = h("div", { class: "settings-content", role: "tabpanel", id: "settings-panel" });
  const tabs = h("nav", { class: "settings-tabs seg", role: "tablist", "aria-label": t("settings.title") },
    SETTINGS_SECTIONS.map(([key, label]) =>
      h("button", { role: "tab", "aria-selected": String(section === key), "aria-controls": "settings-panel", class: section === key ? "active" : "", onclick: () => goSettings(key) }, t(label))));
  fillSettings(content, section);
  return h("div", { class: "settings-native" }, tabs, content);
}

function renderSettings() {
  const section = state.settingsSection || "personal";
  const ready = presentationIslands.get("settings")?.handle || (sideIsland && sideIsland.module);
  const island = proPresentation("settings", "settings-island", "mountSettings", settingsProps(section), ready ? null : nativeSettings(section));
  ui.scroll.replaceChildren(h("div", { class: "page settings-page" },
    h("div", { class: "page-head" }, h("h1", {}, t("settings.title"))),
    island));
  // 组件已经在了、栏也没换：它不会再交宿主，就地重画。换了栏或刚挂上时由 onPanel 来画。
  if (presentationIslands.get("settings")?.handle && settingsPanel?.id === section && settingsPanel.element.isConnected) fillSettings(settingsPanel.element, section);
}

// newSession 是左栏的“新建会话”：在当前工作区（没有时取最近活动的一个）开草稿；还没有工作区就先建一个。
function newSession() {
  const p = state.project || findProject((state.sessions[0] || {}).project_id) || state.projects[0];
  if (p) openDraft(p.id);
  else openNewProject();
}

function appClass() {
  const pro = proSide();
  return ["app",
    pro && "pro-side",
    state.sideCollapsed && !pro && "side-collapsed",
    state.sideOpen && !pro && "side-open",
    !(state.statusOpen && inSession()) && "status-closed",
  ].filter(Boolean).join(" ");
}

function applyLayout() {
  if (ui.root) ui.root.className = appClass();
}

function renderApp() {
  closePop();
  ui.side = h("aside", { class: "side" });
  ui.topbar = h("header", { class: "topbar" });
  ui.scroll = h("div", { class: "scroll", id: "thread" });
  ui.scroll.addEventListener("scroll", () => {
    const dist = ui.scroll.scrollHeight - ui.scroll.scrollTop - ui.scroll.clientHeight;
    if (dist <= 80) {
      if (!state.scrollAutoFollow) {
        state.scrollAutoFollow = true;
        ui.composerModel?.update({ hasNewOutput: false });
      }
    } else if (state.scrollAutoFollow) {
      state.scrollAutoFollow = false;
    }
    syncTurnMinimapActive();
  }, { passive: true });
  const composing = state.view === "session" && !!state.project;
  ui.dock = composing ? dock() : null;
  if (!composing) { ui.composer = null; ui.input = null; }
  ui.minimap = h("nav", { class: "turn-minimap hidden", "aria-label": "Turns" });
  ui.statusBody = h("div", { class: "status-body" });
  ui.root = h("div", { class: appClass() },
    ui.side,
    ui.main = h("main", { class: "main" }, ui.topbar, ui.minimap, ui.scroll, ui.dock),
    h("aside", { class: "status" },
      h("div", { class: "status-head" }, h("span", { class: "h grow" }, t("status.panel")),
        h("button", { class: "btn ghost sm icon-only", title: t("status.hide"), onclick: toggleStatus }, icon("x", "sm"))),
      ui.statusBody),
  );
  mount(ui.root);
  renderSide();
  renderTopbar();
  if (state.view === "workspaces") renderWorkspaces();
  else if (state.view === "activity") renderActivity();
  else if (state.view === "environments") renderEnvironments();
  else if (state.view === "settings") renderSettings();
  else renderThread(true);
  if (composing) updateComposer(true);
  renderStatus();
  updateTitle();
}

function toggleStatus() {
  state.statusOpen = !state.statusOpen;
  ls.set("cw_status", state.statusOpen ? "1" : "0");
  applyLayout();
  renderTopbar();
  if (state.statusOpen) renderStatus();
}

function updateTitle() {
  const live = inSession() && currentTask();
  const name = state.view === "workspaces" ? t("nav.workspaces")
    : state.view === "activity" ? t("nav.activity")
      : state.view === "environments" ? t("nav.environments")
      : state.view === "settings" ? t("settings.title")
      : state.session ? state.session.title || t("session.untitled")
        : state.project ? t("session.newIn", { name: state.project.name }) : "";
  document.title = `${live ? "● " : ""}${name ? name + " · " : ""}Coding Agent`;
}

// 事件来得密：同一帧里只重画一次输入框、右栏、左栏与进行中的列表。
let chromePending = false;
function scheduleChrome() {
  if (chromePending) return;
  chromePending = true;
  requestAnimationFrame(() => {
    chromePending = false;
    if (!state.me) return;
    renderSide();
    if (state.view === "session" && state.project) updateComposer();
    renderStatus();
    if (state.view === "activity") renderActivity();
    updateTitle();
  });
}

// ---------------------------------------------------------------- 左栏

function sourceLabel(p) {
  if (p.layout === "WORKSPACE_LAYOUT_MULTI") return t("repos.multi");
  if (p.repo) return `${providerInfo(p.git_provider).name} · ${p.repo}`;
  if (!p.source || p.source === "empty") return t("source.empty");
  if (p.source.startsWith("sample:")) return t("source.sample");
  return p.source.replace(/^https:\/\//, "");
}

function fmtShortAgo(iso) {
  const ms = Date.now() - new Date(iso);
  if (isNaN(ms)) return "";
  if (ms < 60e3) return t("ago.now");
  if (ms < 3600e3) return t("short.min", { n: Math.floor(ms / 60e3) });
  if (ms < 86400e3) return t("short.hour", { n: Math.floor(ms / 3600e3) });
  if (ms < 7 * 86400e3) return t("short.day", { n: Math.floor(ms / 86400e3) });
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// 有任务在跑的会话（<工作区>/<会话>）：来自“进行中”，再加上当前会话。
function liveSessions() {
  const live = new Set(state.active.map((a) => `${a.project_id}/${a.session_id}`));
  if (inSession() && currentTask()) live.add(`${state.project.id}/${state.session.id}`);
  return live;
}

// 工作区的顺序：按其中最近活动的会话，没有会话的按创建时间。
function orderedProjects() {
  const last = new Map();
  for (const s of state.sessions) if (!last.has(s.project_id)) last.set(s.project_id, s.updated_at);
  const at = (p) => new Date(last.get(p.id) || p.created_at).getTime() || 0;
  return state.projects.slice().sort((a, b) => at(b) - at(a));
}

// 左栏是 React 的 HeroUI Pro Sidebar（ui/chat/sidebar.tsx）：控制器给可序列化的数据与回调，组件只管呈现、键盘与浮层。
// chat-ui.js 还没到时先画原生的左栏（nativeSide），到了就换上。整个登录期间只用一个 React 根：换页时把同一个宿主接回新的布局里。
let sideIsland = null;

function proSide() {
  return !!(sideIsland && sideIsland.handle);
}

function releaseSide() {
  releaseDialogs();
  if (commandIsland) { commandIsland.handle.unmount(); commandIsland.host.remove(); commandIsland = null; }
  if (topbarMenuIsland) { topbarMenuIsland.handle?.unmount(); topbarMenuIsland = null; }
  if (repoPicker) { repoPicker.fieldUnmount?.(); repoPicker = null; }
  if (sideIsland) sideIsland.handle?.unmount();
  sideIsland = null;
}

function renderSide() {
  if (!ui.side || !state.me) return;
  const live = liveSessions();
  const entry = sideIsland ||= { element: h("div", { class: "side-island" }), handle: null, loading: false };
  if (entry.handle) entry.handle.update(sideProps(live));
  else {
    entry.element.replaceChildren(...nativeSide(live).filter(Boolean));
    if (!entry.loading) {
      entry.loading = true;
      chatComponentsPromise ||= import("./chat-ui.js");
      chatComponentsPromise.then((module) => {
        if (sideIsland !== entry || entry.handle || !entry.element.isConnected || !state.me) return;
        entry.element.replaceChildren();
        entry.module = module;
        entry.handle = module.mountSidebar(entry.element, sideProps(liveSessions()));
        applyLayout();
        renderTopbar();
      }).catch(() => { entry.element.dataset.proError = "unavailable"; }).finally(() => { entry.loading = false; });
    }
  }
  if (entry.element.parentNode !== ui.side) ui.side.replaceChildren(entry.element);
}

// markOf 把工作区或平台的标志变成可以交给 React 的数据（与 projectMark、badge 画出来的一样）。
function markOf(provider, fallbackIcon) {
  if (!provider) return { viewBox: "0 0 16 16", paths: [[null, iconPath(ICONS[fallbackIcon] || ICONS.box).d]], cls: "gi" };
  if (provider === "github") return { viewBox: "0 0 16 16", paths: [[null, GITHUB_PATH]], cls: "filled" };
  const info = providerInfo(provider);
  const key = provider === "gitea" && /codeberg/i.test(info.name) ? "codeberg" : provider === "gitea" && /forgejo/i.test(info.name) ? "forgejo" : provider;
  const b = BRANDS[key];
  return b ? { paths: [[b.color, b.d]], cls: "brand", title: info.name } : { text: String(provider).slice(0, 2), title: info.name };
}

const SIDE_ACTIONS = {
  onNav: (id) => (id === "new" ? newSession() : id === "search" ? openSearch() : go(id)),
  onOpenSession: (pid, sid) => { if (!(inSession() && state.project.id === pid && state.session.id === sid)) openSession(pid, sid); },
  onDraft: (pid) => openDraft(pid),
  onToggleGroup: (pid) => {
    if (state.groupsClosed.has(pid)) state.groupsClosed.delete(pid); else state.groupsClosed.add(pid);
    ls.set("cw_groups_closed", [...state.groupsClosed].join(","));
    renderSide();
  },
  onToggleAll: (pid) => {
    if (state.groupsAll.has(pid)) state.groupsAll.delete(pid); else state.groupsAll.add(pid);
    renderSide();
  },
  onSessionAction: (action, pid, sid) => {
    const p = findProject(pid), s = findSession(pid, sid);
    if (!p || !s) return;
    if (action === "rename") renameSession(p, s);
    else if (action === "duplicate") duplicateSession(p, s);
    else if (action === "delete") deleteSession(p, s);
  },
  onUserAction: (action, value) => {
    if (action === "settings") goSettings();
    else if (action === "account") openAccount();
    else if (action === "theme") { ls.set("cw_theme", value); applyTheme(); renderSide(); }
    else if (action === "language") setLang(value);
    else if (action === "logout") logout();
  },
  onCollapsedChange: (collapsed) => {
    state.sideCollapsed = collapsed;
    ls.set("cw_side", collapsed ? "0" : "1");
    renderSide();
  },
};

function sideProps(live) {
  const me = state.me;
  const name = me.login || me.user;
  const conns = me.connections || [];
  const groups = orderedProjects().map((p) => {
    const sessions = state.sessions.filter((s) => s.project_id === p.id);
    const all = state.groupsAll.has(p.id);
    return {
      id: p.id, name: p.name, title: `${p.name} · ${sourceLabel(p)}`,
      mark: markOf(p.git_provider, p.source && p.source.startsWith("sample:") ? "box" : "folder"),
      closed: state.groupsClosed.has(p.id),
      live: sessions.some((s) => live.has(`${p.id}/${s.id}`)),
      drafting: state.view === "session" && !state.session && !!state.project && state.project.id === p.id,
      total: sessions.length,
      addLabel: t("ws.newIn", { name: p.name }),
      moreLabel: sessions.length > GROUP_MAX ? (all ? t("ws.less") : t("ws.showAll", { n: sessions.length })) : "",
      sessions: (all ? sessions : sessions.slice(0, GROUP_MAX)).map((s) => ({
        id: s.id, title: s.title || t("session.untitled"), when: fmtShortAgo(s.updated_at),
        live: live.has(`${p.id}/${s.id}`),
        current: inSession() && state.project.id === p.id && state.session.id === s.id,
        mark: s.pr_number ? markOf(p.git_provider, "chat") : null,
      })),
    };
  });
  return {
    brand: "Coding Agent", collapsed: state.sideCollapsed, icons: ICONS, groups,
    nav: [
      { id: "new", icon: "compose", label: t("nav.newSession"), title: t("nav.newSessionTitle") },
      { id: "search", icon: "search", label: t("nav.search"), kbd: "Ctrl K" },
      { id: "workspaces", icon: "grid", label: t("nav.workspaces"), current: state.view === "workspaces", count: state.projects.length },
      { id: "activity", icon: "activity", label: t("nav.activity"), current: state.view === "activity", count: state.active.length, live: state.active.length > 0 },
      { id: "environments", icon: "server", label: t("nav.environments"), current: state.view === "environments", count: (state.environments || []).length },
    ],
    labels: {
      navigation: t("side.open"), sessions: t("side.sessions"), noWorkspaces: t("side.noWorkspaces"), draft: t("session.new"),
      noSessions: t("ws.noSessions"), live: t("session.live"), sessionMenu: t("session.menuTitle"), rename: t("session.rename"),
      duplicate: t("session.duplicate"), duplicateDesc: t("session.duplicateDesc"), remove: t("session.delete"),
      userMenu: t("menu.title"), settings: t("settings.title"), account: t("account.title"),
      accountDesc: conns.length ? t("account.connectedList", { n: conns.length, names: conns.map((c) => providerInfo(c.provider).name).join(t("list.sep")) }) : t("account.connectHint"),
      appearance: t("menu.appearance"), language: t("menu.language"), logout: t("menu.logout"),
    },
    user: { name, detail: t("side.tenant", { tenant: me.tenant }), avatarUrl: me.avatar_url || "", initials: initials(name) },
    themes: [{ id: "system", label: t("theme.system") }, { id: "light", label: t("theme.light") }, { id: "dark", label: t("theme.dark") }],
    theme: ls.get("cw_theme") || "system",
    languages: LANGS.map((l) => ({ id: l.id, label: l.label })), language: lang,
    ...SIDE_ACTIONS,
  };
}

function nativeSide(live) {
  const me = state.me;
  const name = me.login || me.user;
  const nav = (ic, label, onclick, opts = {}) => h("button", { class: "nav-item" + (opts.active ? " active" : ""), title: opts.title || label, onclick },
    icon(ic, "sm"), h("span", { class: "grow" }, label),
    opts.live ? h("span", { class: "spinner" }) : null,
    opts.count ? h("span", { class: "count" }, opts.count) : null,
    opts.kbd ? h("span", { class: "kbd" }, opts.kbd) : null);
  return [
    h("div", { class: "side-head" },
      h("div", { class: "brand grow" }, h("span", { class: "mark" }, logo()), "Coding Agent"),
      h("button", { class: "btn ghost sm icon-only only-wide", title: t("side.collapse"), onclick: () => { state.sideCollapsed = true; ls.set("cw_side", "0"); applyLayout(); renderTopbar(); } }, icon("panelLeft", "sm")),
      h("button", { class: "btn ghost sm icon-only only-narrow", title: t("common.close"), onclick: () => { state.sideOpen = false; applyLayout(); } }, icon("x", "sm"))),
    h("nav", { class: "side-nav" },
      nav("compose", t("nav.newSession"), newSession, { title: t("nav.newSessionTitle") }),
      nav("search", t("nav.search"), openSearch, { kbd: "Ctrl K" }),
      nav("grid", t("nav.workspaces"), () => go("workspaces"), { active: state.view === "workspaces", count: state.projects.length || null }),
      nav("activity", t("nav.activity"), () => go("activity"), { active: state.view === "activity", count: state.active.length || null, live: state.active.length > 0 }),
      nav("server", t("nav.environments"), () => go("environments"), { active: state.view === "environments", count: (state.environments || []).length || null }),
    ),
    h("div", { class: "side-label" }, t("side.sessions")),
    h("div", { class: "side-list" },
      state.projects.length ? orderedProjects().map((p) => workspaceGroup(p, live)) : h("div", { class: "side-empty" }, t("side.noWorkspaces"))),
    // 整个个人信息块都是按钮：点哪里都打开账号、外观与语言的菜单，菜单与这一块一样宽。
    h("div", { class: "side-foot" },
      h("button", { class: "profile", title: t("menu.title"), "aria-haspopup": "menu", onclick: (e) => openPop(e.currentTarget, userMenu, { matchWidth: true }) },
        h("span", { class: "avatar" }, me.avatar_url ? h("img", { src: me.avatar_url, alt: "" }) : initials(name)),
        h("span", { class: "grow who" }, h("span", { class: "n ellipsis" }, name), h("span", { class: "m ellipsis" }, t("side.tenant", { tenant: me.tenant }))),
        icon("more", "sm more"))),
  ];
}

const GROUP_MAX = 6;

function workspaceGroup(p, live) {
  const closed = state.groupsClosed.has(p.id);
  const sessions = state.sessions.filter((s) => s.project_id === p.id);
  const drafting = state.view === "session" && !state.session && state.project && state.project.id === p.id;
  const all = state.groupsAll.has(p.id);
  const shown = all ? sessions : sessions.slice(0, GROUP_MAX);
  const toggle = () => {
    if (closed) state.groupsClosed.delete(p.id); else state.groupsClosed.add(p.id);
    ls.set("cw_groups_closed", [...state.groupsClosed].join(","));
    renderSide();
  };
  const anyLive = sessions.some((s) => live.has(`${p.id}/${s.id}`));
  return h("div", { class: "ws-group" + (closed ? " closed" : "") },
    h("div", { class: "ws-head" },
      h("button", { class: "ws-toggle", title: `${p.name} · ${sourceLabel(p)}`, onclick: toggle },
        icon("chevron", "xs chev"), projectMark(p, "sm"), h("span", { class: "t ellipsis" }, p.name),
        closed && anyLive ? h("span", { class: "spinner" }) : null),
      h("button", { class: "btn ghost xs icon-only ws-add", title: t("ws.newIn", { name: p.name }), onclick: () => openDraft(p.id) }, icon("plus", "xs"))),
    closed ? null : h("div", { class: "ws-sessions" },
      drafting ? h("div", { class: "side-item session active draft" }, icon("compose", "xs"), h("span", { class: "t grow ellipsis" }, t("session.new"))) : null,
      shown.map((s) => sessionItem(p, s, live.has(`${p.id}/${s.id}`))),
      sessions.length > GROUP_MAX ? h("button", { class: "more-link", onclick: () => { if (all) state.groupsAll.delete(p.id); else state.groupsAll.add(p.id); renderSide(); } },
        all ? t("ws.less") : t("ws.showAll", { n: sessions.length })) : null,
      !sessions.length && !drafting ? h("button", { class: "more-link", onclick: () => openDraft(p.id) }, t("ws.noSessions")) : null,
    ),
  );
}

function sessionItem(p, s, isLive) {
  const active = inSession() && state.project.id === p.id && state.session.id === s.id;
  const open = () => { if (!active) openSession(p.id, s.id); else { state.sideOpen = false; applyLayout(); } };
  return h("div", {
    class: "side-item session" + (active ? " active" : ""),
    role: "button", tabindex: 0, title: s.title || t("session.untitled"),
    onclick: open,
    onkeydown: (e) => { if (e.key === "Enter") open(); },
  },
    isLive ? h("span", { class: "spinner", title: t("session.live") }) : s.pr_number ? badge(p.git_provider, "xs") : icon("chat", "xs"),
    h("span", { class: "t grow ellipsis" }, s.title || t("session.untitled")),
    h("span", { class: "when" }, fmtShortAgo(s.updated_at)),
    h("button", { class: "btn ghost xs icon-only item-more", title: t("session.menuTitle"), onclick: (e) => { e.stopPropagation(); openPop(e.currentTarget, (close) => sessionMenu(p, s, close)); } }, icon("more", "xs")),
  );
}

function sessionMenu(p, s, close) {
  return [
    popItem("edit", t("session.rename"), null, false, () => { close(); renameSession(p, s); }),
    popItem("copy", t("session.duplicate"), t("session.duplicateDesc"), false, () => { close(); duplicateSession(p, s); }),
    popItem("trash", t("session.delete"), s.workspace_id !== p.id ? t("session.deleteCopy") : t("session.deleteRecord"), false, () => { close(); deleteSession(p, s); }),
  ];
}

function setSession(s) {
  state.sessions = state.sessions.map((x) => (x.project_id === s.project_id && x.id === s.id ? s : x));
  if (state.session && state.session.project_id === s.project_id && state.session.id === s.id) state.session = s;
}

async function renameSession(p, s) {
  const title = await askText({ title: t("session.rename"), label: t("session.titlePrompt"), value: s.title || "" });
  if (!title) return;
  try {
    setSession(await api("POST", `${sessionURL(p.id, s.id)}/rename`, { title }));
    renderSide();
    renderTopbar();
    updateTitle();
  } catch (ex) { report(ex); }
}

// duplicateSession 复制会话：新会话的工作副本从这个会话复制（Workspace API 的 copy），环境配置沿用，对话不带过去。
async function duplicateSession(p, s) {
  toast(t("session.duplicating"));
  try {
    const dup = await api("POST", `${sessionURL(p.id, s.id)}/duplicate`, { title: t("session.copyTitle", { title: s.title || t("session.untitled") }) });
    state.sessions.unshift(dup);
    toast(t("session.duplicated"));
    openSession(p.id, dup.id);
  } catch (ex) { report(ex); }
}

async function deleteSession(p, s) {
  const title = s.title || t("session.untitled");
  if (!(await askConfirm({ title: t("session.delete"), message: t(s.workspace_id !== p.id ? "session.deleteConfirmCopy" : "session.deleteConfirm", { title }) }))) return;
  try {
    await api("DELETE", sessionURL(p.id, s.id));
    state.sessions = state.sessions.filter((x) => !(x.project_id === p.id && x.id === s.id));
    toast(t("session.deleted"));
    if (state.session && state.session.project_id === p.id && state.session.id === s.id) {
      const next = state.sessions.find((x) => x.project_id === p.id);
      if (next) openSession(p.id, next.id); else openDraft(p.id);
    } else renderSide();
  } catch (ex) { report(ex); }
}

function userMenu(close) {
  const theme = ls.get("cw_theme") || "system";
  const set = (value) => { ls.set("cw_theme", value); applyTheme(); close(); };
  const conns = state.me.connections || [];
  const names = conns.map((c) => providerInfo(c.provider).name).join(t("list.sep"));
  return [
    popItem("box", t("settings.title"), null, false, () => { close(); goSettings(); }),
    popItem("link", t("account.title"), conns.length ? t("account.connectedList", { n: conns.length, names }) : t("account.connectHint"), false, () => { close(); openAccount(); }),
    h("div", { class: "pop-sep" }),
    h("div", { class: "pop-title" }, t("menu.appearance")),
    popItem("monitor", t("theme.system"), null, theme === "system", () => set("system")),
    popItem("sun", t("theme.light"), null, theme === "light", () => set("light")),
    popItem("moon", t("theme.dark"), null, theme === "dark", () => set("dark")),
    h("div", { class: "pop-sep" }),
    h("div", { class: "pop-title" }, t("menu.language")),
    ...LANGS.map((l) => popItem("globe", l.label, null, l.id === lang, () => { close(); setLang(l.id); })),
    h("div", { class: "pop-sep" }),
    popItem("logout", t("menu.logout"), null, false, () => { close(); logout(); }),
  ];
}

// ---------------------------------------------------------------- 顶栏

function topbarMenu(project, session, close) {
  const repo = project.layout === "WORKSPACE_LAYOUT_MULTI" ? gitProject() : project;
  const git = session ? gitSessionState() : {};
  const source = repoURL(repo) || repo.source || "";
  const branch = git.branch || repo.base_branch;
  const items = [h("div", {class:"topbar-menu-context"},
    h("strong",{},project.name),
    h("span",{},session?.title || t("session.new")),
    branch ? h("span",{class:"mono muted"},branch) : null)];
  if (/^https:\/\//.test(source)) items.push(h("a", {class:"pop-item",href:source,target:"_blank",rel:"noopener noreferrer","data-topbar-source":""},icon("external","sm"),h("div",{class:"grow"},h("div",{class:"t"},t("topbar.repository")),h("div",{class:"d"},repo.repo || source))));
  if (git.pr_url) items.push(h("a", {class:"pop-item",href:git.pr_url,target:"_blank",rel:"noopener noreferrer"},icon("branch","sm"),h("div",{class:"t"},t("topbar.review",{type:requestName(repo)}))));
  if (project.layout === "WORKSPACE_LAYOUT_MULTI") {
    const manage=popItem("folder",t("repos.manage"),null,false,()=>{close();openWorkspaceRepos(project,session);});
    manage.dataset.repoManage="";items.push(manage);
  }
  if (session) {
    for (const [tab,ic,label] of [["files","file","drawer.files"],["history","clock","drawer.history"]]) {
      const action=popItem(ic,t(label),null,false,()=>{close();openDrawer(tab);});
      action.dataset.topbarDrawer=tab;items.push(action);
    }
    items.push(h("div",{class:"pop-sep"}),...sessionMenu(project,session,close));
  }
  return items;
}

// 会话顶栏的“更多操作”：chat-ui.js 到了以后是 React 的 HeroUI Dropdown（ui/chat/topbar-menu.tsx），与左栏会话菜单一致；
// 之前是原生的弹出菜单（topbarMenu）。顶栏每次重画都把同一个宿主接回去，组件只收新的 props。
let topbarMenuIsland = null;

function topbarMenuProps(project, session) {
  const repo = project.layout === "WORKSPACE_LAYOUT_MULTI" ? gitProject() : project;
  const git = session ? gitSessionState() : {};
  const source = repoURL(repo) || repo.source || "";
  const open = [], actions = [];
  if (/^https:\/\//.test(source)) open.push({ id: "source", icon: "external", label: t("topbar.repository"), description: repo.repo || source, href: source, data: { "topbar-source": "" } });
  if (git.pr_url) open.push({ id: "review", icon: "branch", label: t("topbar.review", { type: requestName(repo) }), href: git.pr_url });
  if (project.layout === "WORKSPACE_LAYOUT_MULTI") open.push({ id: "repos", icon: "folder", label: t("repos.manage"), data: { "repo-manage": "" } });
  if (session) {
    open.push({ id: "drawer:files", icon: "file", label: t("drawer.files"), data: { "topbar-drawer": "files" } },
      { id: "drawer:history", icon: "clock", label: t("drawer.history"), data: { "topbar-drawer": "history" } });
    actions.push({ id: "rename", icon: "edit", label: t("session.rename") },
      { id: "duplicate", icon: "copy", label: t("session.duplicate"), description: t("session.duplicateDesc") },
      { id: "delete", icon: "trash", label: t("session.delete"), description: t(session.workspace_id !== project.id ? "session.deleteCopy" : "session.deleteRecord"), danger: true });
  }
  return {
    icons: ICONS, label: t("topbar.actions"),
    context: { project: project.name, session: session?.title || t("session.new"), branch: git.branch || repo.base_branch || "" },
    groups: [open, actions],
    // 链接（仓库、评审）由菜单项自己打开；其余按点下去那一刻的工作区与会话来做。
    onAction: (id) => {
      const p = state.project, s = state.session;
      if (!p) return;
      if (id === "repos") openWorkspaceRepos(p, s);
      else if (id.startsWith("drawer:")) openDrawer(id.slice("drawer:".length));
      else if (s && id === "rename") renameSession(p, s);
      else if (s && id === "duplicate") duplicateSession(p, s);
      else if (s && id === "delete") deleteSession(p, s);
    },
  };
}

function topbarMenuControl(p, s) {
  const module = sideIsland?.module;
  if (!module?.mountTopbarMenu)
    return h("button",{class:"btn ghost sm icon-only",title:t("topbar.actions"),"aria-haspopup":"menu","data-topbar-menu":"",onclick:(event)=>openPop(event.currentTarget,(close)=>topbarMenu(p,s,close),{className:"topbar-menu"})},icon("more","sm"));
  const entry = topbarMenuIsland ||= { element: h("span", { class: "topbar-menu-island" }), handle: null };
  const props = topbarMenuProps(p, s);
  if (entry.handle) entry.handle.update(props);
  else entry.handle = module.mountTopbarMenu(entry.element, props);
  return entry.element;
}

// The header is rebuilt on every render; the repository picker keeps one host (and its open menu) across them.
// A new one is made only when the language changes or the HeroUI module arrives after a native fallback.
let repoPicker = null;

function repositoryPicker(options) {
  const live = !!sideIsland?.module?.mountField, label = t("repos.select");
  if (!repoPicker || repoPicker.live !== live || repoPicker.label !== label) {
    repoPicker?.fieldUnmount?.();
    const picker = selectField({ label, attrs: { "data-repo-picker": "" }, options, value: state.repoName });
    picker.addEventListener("change", () => { state.repoName = picker.value; state.changes = null; renderTopbar(); renderStatus(); loadChanges(); if (state.drawer) renderDrawer(); });
    Object.assign(picker, { live, label });
    repoPicker = picker;
  } else {
    repoPicker.setOptions(options);
    if (options.some((o) => o.value === state.repoName)) repoPicker.value = state.repoName;
  }
  return repoPicker;
}

function renderTopbar() {
  if (!ui.topbar) return;
  const p=state.project,s=state.session;
  const navigation=[
    h("button",{class:"btn ghost sm icon-only only-narrow",title:t("side.open"),onclick:()=>{if(proSide())sideIsland.handle.openMobile();else{state.sideOpen=true;applyLayout();}}},icon("menu","sm")),
    // Pro 左栏收起后是一条图标栏，自己带展开按钮；只有原生左栏（整栏收起）才需要顶栏里的这一个。
    state.sideCollapsed && !proSide() ? h("button",{class:"btn ghost sm icon-only only-wide",title:t("side.expand"),onclick:()=>{state.sideCollapsed=false;ls.set("cw_side","1");applyLayout();renderTopbar();}},icon("panelLeft","sm")) : null,
  ];
  // Page views already have an h1 in their content; keep only the navigation affordance.
  if (state.view !== "session" || !p) {
    ui.topbar.className="topbar topbar-utility"+(state.sideCollapsed&&!proSide()?" has-toggle":"");
    ui.topbar.replaceChildren(...navigation.filter(Boolean));return;
  }
  ui.topbar.className="topbar topbar-chat";
  const parts=[...navigation];
  if (p) {
    const title=s?.title || t("session.new");
    parts.push(h("div",{class:"topbar-context"},
      h("button",{class:"crumb ellipsis",title:p.name,"aria-label":t("ws.overview"),onclick:()=>go("workspaces")},p.name),
      h("span",{class:"title ellipsis",title},title)));
  } else parts.push(h("span",{class:"grow"}));
  if (p?.layout === "WORKSPACE_LAYOUT_MULTI" && s && state.repos.length) {
    const selected=selectedRepo();
    const options=state.repos.map((repo)=>({value:repo.name,label:`${repo.name}${repo.access==="REPO_ACCESS_WRITE"?"":" · "+t("repos.readOnly")}`}));
    const picker=repositoryPicker(options);
    picker.title=selected?.name || t("repos.select");
    parts.push(h("div",{class:"topbar-repository"},picker));
  }
  if(p){
    const actions=h("div",{class:"topbar-actions"});
    if(s){const badge=entryUI.sourceBadge(s.id);if(badge)actions.append(badge);}
    if(inSession())actions.append(
      h("button",{class:"btn ghost sm icon-only",title:t("drawer.title"),"data-topbar-drawer":"changes",onclick:()=>openDrawer("changes")},icon("diff","sm")),
      h("button",{class:"btn ghost sm icon-only",title:t(state.statusOpen?"status.hide":"status.show"),"aria-pressed":String(state.statusOpen),onclick:toggleStatus},icon("panelRight","sm")));
    const hasMenu = inSession() || p.layout === "WORKSPACE_LAYOUT_MULTI" || /^https:\/\//.test(repoURL(p) || p.source || "");
    if (hasMenu) actions.append(topbarMenuControl(p,s));
    if (actions.childElementCount) parts.push(actions);
  }
  ui.topbar.replaceChildren(...parts.filter(Boolean));
}

// ---------------------------------------------------------------- 工作区一览、进行中、搜索

function renderWorkspaces() {
  if (!ui.scroll) return;
  showPage("page-workspaces", "mountWorkspacesPage", workspacesProps(), nativeWorkspaces);
}

function workspacesProps() {
  const live = liveSessions();
  const sample = state.samples[0];
  const conns = gitConnections();
  return {
    icons: ICONS, title: t("nav.workspaces"), lead: t("ws.lead"),
    labels: { create: t("ws.create"), newSession: t("nav.newSession"), manage: t("repos.manage"), remove: t("ws.delete"), welcome: t("welcome.title") },
    workspaces: orderedProjects().map((p) => {
      const sessions = state.sessions.filter((s) => s.project_id === p.id);
      const running = sessions.filter((s) => live.has(`${p.id}/${s.id}`)).length;
      return {
        id: p.id, name: p.name, source: sourceLabel(p), multi: p.layout === "WORKSPACE_LAYOUT_MULTI",
        mark: markOf(p.git_provider, p.source && p.source.startsWith("sample:") ? "box" : "folder"),
        sessions: t("ws.sessions", { n: sessions.length }),
        running: running ? t("ws.running", { n: running }) : "",
        recentAgo: sessions[0] ? t("ws.recent", { ago: fmtAgo(sessions[0].updated_at) }) : "",
        recent: sessions.slice(0, 3).map((s) => ({ id: s.id, title: s.title || t("session.untitled"), when: fmtShortAgo(s.updated_at), live: live.has(`${p.id}/${s.id}`) })),
      };
    }),
    // 还没有工作区时的三个起手方式，与 welcome() 里的一样。
    starters: [
      sample ? { id: "sample", icon: "box", title: t("welcome.sample"), desc: sample.description } : null,
      { id: "git", icon: "branch", title: conns.length ? t("welcome.myRepos") : t("welcome.clone"),
        desc: conns.length ? t("welcome.myReposDesc", { names: conns.map((c) => providerInfo(c.provider).name).join(t("list.sep")) }) : t("welcome.cloneDesc") },
      { id: "empty", icon: "folder", title: t("source.empty"), desc: t("welcome.emptyDesc") },
    ].filter(Boolean),
    onCreate: () => openNewProject(),
    onNewSession: (id) => openDraft(id),
    onOpenSession: (pid, sid) => openSession(pid, sid),
    onManage: (id) => { const p = findProject(id); if (p) openWorkspaceRepos(p, null); },
    onDelete: (id) => { const p = findProject(id); if (p) deleteProject(p); },
    onStarter: (id) => (id === "sample" ? quickSample(state.samples[0]) : openNewProject(id)),
  };
}

function nativeWorkspaces() {
  const live = liveSessions();
  const cards = orderedProjects().map((p) => {
    const sessions = state.sessions.filter((s) => s.project_id === p.id);
    const running = sessions.filter((s) => live.has(`${p.id}/${s.id}`)).length;
    return h("div", { class: "ws-card" },
      h("div", { class: "row" },
        h("span", { class: "ws-icon" }, projectMark(p, "sm")),
        h("div", { class: "grow" }, h("div", { class: "name ellipsis" }, p.name), h("div", { class: "src ellipsis" }, sourceLabel(p)))),
      h("div", { class: "stats" },
        h("span", {}, t("ws.sessions", { n: sessions.length })),
        running ? h("span", { class: "chip run" }, h("span", { class: "spinner" }), t("ws.running", { n: running })) : null,
        sessions[0] ? h("span", { class: "muted" }, t("ws.recent", { ago: fmtAgo(sessions[0].updated_at) })) : null),
      sessions.length ? h("div", { class: "ws-recent" }, sessions.slice(0, 3).map((s) => h("button", { class: "link-row", onclick: () => openSession(p.id, s.id) },
        live.has(`${p.id}/${s.id}`) ? h("span", { class: "spinner" }) : icon("chat", "xs"), h("span", { class: "grow ellipsis" }, s.title || t("session.untitled")), h("span", { class: "when" }, fmtShortAgo(s.updated_at))))) : null,
      h("div", { class: "actions" },
        h("button", { class: "btn primary sm", onclick: () => openDraft(p.id) }, icon("plus", "sm"), t("nav.newSession")),
        p.layout === "WORKSPACE_LAYOUT_MULTI" ? h("button", { class: "btn sm", onclick: () => openWorkspaceRepos(p, null) }, t("repos.manage")) : null,
        h("span", { class: "grow" }),
        h("button", { class: "btn ghost sm danger icon-only", title: t("ws.delete"), onclick: () => deleteProject(p) }, icon("trash", "sm"))),
    );
  });
  return h("div", { class: "page" },
    h("div", { class: "page-head" },
      h("div", { class: "grow" }, h("h1", {}, t("nav.workspaces")), h("p", {}, t("ws.lead"))),
      h("button", { class: "btn primary", onclick: () => openNewProject() }, icon("plus", "sm"), t("ws.create"))),
    cards.length ? h("div", { class: "ws-grid" }, cards) : welcome(),
  );
}

// 工作区、进行中、环境三个列表页是 React 的（ui/chat/pages.tsx：Card、Chip、ItemCard、EmptyState）；
// chat-ui.js 还没到时先画原生的页面（native*），到了由 proPresentation 换上。同一个页面重画时只更新数据。
function showPage(id, mountName, props, native) {
  // 模块已经在了（左栏已换上）就不先画原生的那一版，免得闪一下。
  const ready = presentationIslands.get(id)?.handle || (sideIsland && sideIsland.module);
  const island = proPresentation(id, "page-island", mountName, props, ready ? null : native());
  if (island.parentNode !== ui.scroll) ui.scroll.replaceChildren(island);
}

function renderActivity() {
  if (!ui.scroll) return;
  showPage("page-activity", "mountActivityPage", activityProps(), nativeActivity);
}

function activityProps() {
  const find = (key) => state.active.find((a) => `${a.project_id}/${a.session_id}/${a.task.id}` === key);
  return {
    icons: ICONS, title: t("nav.activity"),
    filter: {
      label: t("entry.filter"), value: entryActivityFilter,
      options: [{ id: "all", label: t("entry.allSources") }, ...entryUI.filterOptions().map((kind) => ({ id: kind, label: entryUI.kindLabel(kind) }))],
    },
    rows: state.active.filter((a) => entryActivityFilter === "all" || entryUI.sourceKind(a.session_id) === entryActivityFilter).map((a) => {
      const [status, tone] = STATUS[a.task.status] || [a.task.status || t("status.unknown"), ""];
      return {
        key: `${a.project_id}/${a.session_id}/${a.task.id}`, title: a.task.message, status, tone, running: a.task.status === "TASK_STATUS_RUNNING",
        meta: `${a.project_name} / ${a.session_title || t("session.untitled")} · ${entryUI.kindLabel(entryUI.sourceKind(a.session_id))} · ${fmtAgo(a.task.created_at)}`,
      };
    }),
    labels: { stop: t("common.stop"), empty: t("activity.empty"), newSession: t("nav.newSession") },
    onFilter: (value) => { entryActivityFilter = value; renderActivity(); },
    onOpen: (key) => { const a = find(key); if (a) jumpTo(a.project_id, a.session_id, a.task.id); },
    onStop: (key) => { const a = find(key); if (a) cancelTask(a.task.id, sessionURL(a.project_id, a.session_id)); },
    onNewSession: newSession,
  };
}

function nativeActivity() {
  const sourceFilter=h("select",{class:"field entry-activity-filter","aria-label":t("entry.filter")},
    h("option",{value:"all"},t("entry.allSources")),...entryUI.filterOptions().map(kind=>h("option",{value:kind},entryUI.kindLabel(kind))));
  sourceFilter.value=entryActivityFilter;
  sourceFilter.addEventListener("change",()=>{entryActivityFilter=sourceFilter.value;renderActivity();});
  const filtered=state.active.filter(a=>entryActivityFilter==="all"||entryUI.sourceKind(a.session_id)===entryActivityFilter);
  const rows = filtered.map((a) => h("div", { class: "act-row", role: "button", tabindex: 0, onclick: () => jumpTo(a.project_id, a.session_id, a.task.id), onkeydown:e=>{if(e.key==="Enter"&&e.target===e.currentTarget)jumpTo(a.project_id,a.session_id,a.task.id);} },
    a.task.status === "TASK_STATUS_RUNNING" ? h("span", { class: "spinner" }) : icon("clock", "sm"),
    h("div", { class: "grow" },
      h("div", { class: "t" }, a.task.message),
      h("div", { class: "m" }, `${a.project_name} / ${a.session_title || t("session.untitled")} · ${entryUI.kindLabel(entryUI.sourceKind(a.session_id))} · ${fmtAgo(a.task.created_at)}`)),
    statusChip(a.task.status),
    h("button", { class: "btn sm", onclick: (e) => { e.stopPropagation(); cancelTask(a.task.id, sessionURL(a.project_id, a.session_id)); } }, icon("stop", "xs"), t("common.stop")),
  ));
  return h("div", { class: "page" },
    h("div", { class: "page-head" },
      h("div", { class: "grow" }, h("h1", {}, t("nav.activity"))),sourceFilter),
    rows.length ? h("div", { class: "act-list" }, rows)
      : h("div", { class: "empty-page" }, icon("check", "lg"), h("div", {}, t("activity.empty")),
        h("button", { class: "btn sm", onclick: newSession }, icon("compose", "sm"), t("nav.newSession"))),
  );
}

// ---------------------------------------------------------------- 环境配置

// 环境配置与仓库无关（人工验收 Q16–37）：名称、描述、安装脚本、启动命令、.env 变量与联网需求，只有自己看得到；开新会话时选用。
// 这里只编辑配置；就绪、复用、到期这类运行状态只来自 Runtime 的记录（右栏“环境”），这里不显示也不推断。
// 字节上限与服务端一致（UTF-8 字节，不是字数）：先在本地挡住，免得几十 KB 的脚本白传一趟；其余（.env 的格式、域名）由服务端说。
const ENV_LIMITS = { name: 80, description: 4096, setup_script: 65536, start_command: 65536, env: 16384 };
const ENV_LIMIT_ERRORS = { name: "envcfg.err.name", description: "envcfg.err.description", setup_script: "envcfg.err.setup", start_command: "envcfg.err.start", env: "envcfg.err.env" };
const NETWORK_MODES = [
  { id: "deny", icon: "shield" },
  { id: "allowlist", icon: "list" },
  { id: "open", icon: "globe" },
];
const MAX_HOSTS = 100;

function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}

async function loadEnvironments() {
  try {
    state.environments = await api("GET", "/api/environments");
    if (state.view === "environments") renderEnvironments();
    renderSide();
    scheduleChrome();
  } catch { /* 下次再取 */ }
  return state.environments || [];
}

function findEnvironment(id) {
  return (state.environments || []).find((e) => e.id === id) || null;
}

// draftEnvironment 是草稿要用的环境配置：记住的那份已经删掉（列表里没有）时回到默认环境。
function draftEnvironment() {
  const id = state.draftEnvironment;
  if (!id || (state.environments && !findEnvironment(id))) return "";
  return id;
}

function draftEnvironmentKey() {
  return `cw_environment:${state.me?.tenant || ""}/${state.me?.user || ""}/${state.project?.id || ""}`;
}

function setDraftEnvironment(id) {
  state.draftEnvironment = id;
  ls.set(draftEnvironmentKey(), id);
  if(!state.session)installTaskSettings(draftSettingsForEnvironment(id));
  updateComposer(true);
}

function envVarCount(env) {
  return String(env.env || "").split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).length;
}

function networkOf(env) {
  const n = env.network || {};
  return { mode: NETWORK_MODES.some((m) => m.id === n.mode) ? n.mode : "deny", hosts: n.allowed_hosts || [] };
}

function networkLabel(env) {
  const n = networkOf(env);
  return n.mode === "allowlist" ? t("envcfg.net.hosts", { n: n.hosts.length }) : t("envcfg.net." + n.mode);
}

function environmentSessions(env) {
  return state.sessions.filter((s) => s.environment_id === env.id);
}

function renderEnvironments() {
  if (!ui.scroll || state.view !== "environments") return;
  showPage("page-environments", "mountEnvironmentsPage", environmentsProps(), nativeEnvironments);
}

function nativeEnvironments() {
  const list = state.environments;
  const cards = (list || []).map((env) => {
    const n = networkOf(env);
    const used = environmentSessions(env).length;
    return h("div", { class: "ws-card env-card", "data-environment-id": env.id },
      h("div", { class: "row" },
        h("span", { class: "ws-icon" }, icon("server", "sm")),
        h("div", { class: "grow" }, h("div", { class: "name ellipsis" }, env.name), env.description ? h("div", { class: "env-desc" }, env.description) : null)),
      h("div", { class: "chip-row" },
        h("span", { class: "chip", title: t("envcfg.privacy") }, icon("user", "xs"), t("envcfg.onlyMe")),
        h("span", { class: "chip" + (n.mode === "open" ? " warn" : "") }, icon((NETWORK_MODES.find((m) => m.id === n.mode) || NETWORK_MODES[0]).icon, "xs"), networkLabel(env)),
        env.setup_script ? h("span", { class: "chip" }, icon("terminal", "xs"), t("envcfg.setupChip")) : null,
        env.start_command ? h("span", { class: "chip" }, icon("play", "xs"), t("envcfg.startChip")) : null,
        envVarCount(env) ? h("span", { class: "chip mono" }, t("envcfg.vars", { n: envVarCount(env) })) : null,
        (env.secrets || []).length ? h("span", { class: "chip" }, icon("shield", "xs"), t("envcfg.secretsCount", { n: env.secrets.length })) : null),
      h("div", { class: "stats" }, h("span", { class: "muted" }, used ? t("envcfg.used", { n: used }) : t("envcfg.unused"))),
      h("div", { class: "actions" },
        h("button", { class: "btn sm", "data-environment-edit": "", onclick: () => openEnvironmentEditor(env) }, icon("edit", "sm"), t("envcfg.edit")),
        h("span", { class: "grow" }),
        h("button", { class: "btn ghost sm danger", "data-environment-delete": "", onclick: () => deleteEnvironment(env) }, icon("trash", "sm"), t("envcfg.delete"))),
    );
  });
  return h("div", { class: "page" },
    h("div", { class: "page-head" },
      h("div", { class: "grow" }, h("h1", {}, t("nav.environments")), h("p", {}, t("envcfg.lead"))),
      h("button", { class: "btn primary", "data-environment-create": "", onclick: () => openEnvironmentEditor(null) }, icon("plus", "sm"), t("envcfg.create"))),
    list === null ? h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading"))
      : cards.length ? h("div", { class: "ws-grid" }, cards)
        : h("div", { class: "empty-page" }, icon("server", "lg"), h("div", {}, t("envcfg.empty"))),
  );
}

function environmentsProps() {
  const list = state.environments;
  const find = (id) => (state.environments || []).find((env) => env.id === id);
  return {
    icons: ICONS, title: t("nav.environments"), lead: t("envcfg.lead"), loading: list === null,
    labels: { create: t("envcfg.create"), edit: t("envcfg.edit"), remove: t("envcfg.delete"), empty: t("envcfg.empty"), loading: t("common.loading") },
    environments: (list || []).map((env) => {
      const n = networkOf(env);
      const used = environmentSessions(env).length;
      return {
        id: env.id, name: env.name, description: env.description || "", usage: used ? t("envcfg.used", { n: used }) : t("envcfg.unused"),
        chips: [
          { icon: "user", label: t("envcfg.onlyMe"), title: t("envcfg.privacy") },
          { icon: (NETWORK_MODES.find((m) => m.id === n.mode) || NETWORK_MODES[0]).icon, label: networkLabel(env), tone: n.mode === "open" ? "warn" : "" },
          env.setup_script ? { icon: "terminal", label: t("envcfg.setupChip") } : null,
          env.start_command ? { icon: "play", label: t("envcfg.startChip") } : null,
          envVarCount(env) ? { label: t("envcfg.vars", { n: envVarCount(env) }), mono: true } : null,
          (env.secrets || []).length ? { icon: "shield", label: t("envcfg.secretsCount", { n: env.secrets.length }) } : null,
        ].filter(Boolean),
      };
    }),
    onCreate: () => openEnvironmentEditor(null),
    onEdit: (id) => { const env = find(id); if (env) openEnvironmentEditor(env); },
    onDelete: (id) => { const env = find(id); if (env) deleteEnvironment(env); },
  };
}

// openEnvironmentEditor 新建（env 为空）或编辑一份环境配置。保存失败时对话框不关、填的内容都留着。
function openEnvironmentEditor(env) {
  closePop();
  for (const old of document.querySelectorAll("dialog.environment-editor")) { old.close(); old.remove(); }
  const net = env ? networkOf(env) : { mode: "deny", hosts: [] };
  let mode = net.mode;
  const counters = {};
  const field = (name, tag, value, attrs = {}) => {
    const el = textField({ class: "field" + (tag === "textarea" ? " mono" : ""), name, value: value || "", ...attrs }, tag === "textarea");
    if (ENV_LIMITS[name]) {
      counters[name] = h("span", { class: "env-bytes" });
      el.addEventListener("input", () => countBytes(name, el));
    }
    return el;
  };
  const fields = {
    name: field("name", "input", env && env.name, { placeholder: t("envcfg.namePh"), autocomplete: "off" }),
    description: field("description", "textarea", env && env.description, { rows: 2, placeholder: t("envcfg.descriptionPh") }),
    setup_script: field("setup_script", "textarea", env && env.setup_script, { rows: 5, spellcheck: "false", placeholder: "pip install -r requirements.txt" }),
    start_command: field("start_command", "textarea", env && env.start_command, { rows: 2, spellcheck: "false", placeholder: "python -m http.server 8000" }),
    env: field("env", "textarea", env && env.env, { rows: 4, spellcheck: "false", placeholder: "MODE=dev\nPORT=8080" }),
    allowed_hosts: field("allowed_hosts", "textarea", net.hosts.join("\n"), { rows: 3, spellcheck: "false", placeholder: t("envcfg.hostsPh") }),
  };
  fields.description.classList.remove("mono");
  const countBytes = (name, el) => {
    const max = ENV_LIMITS[name];
    const n = utf8Bytes(name === "name" || name === "description" ? el.value.trim() : el.value);
    const near = n > max * 0.8;
    counters[name].textContent = near ? t("envcfg.bytes", { n, max }) : "";
    counters[name].classList.toggle("over", n > max);
  };
  for (const name of Object.keys(counters)) countBytes(name, fields[name]);
  const err = h("div", { class: "err-text", role: "alert" });
  const seg = h("div", { class: "seg", role: "radiogroup", "aria-label": t("envcfg.network") });
  const netHint = h("div", { class: "muted small" });
  const hostsBox = h("div", {}, h("label", { class: "lbl" }, t("envcfg.hosts")), fields.allowed_hosts);
  const drawNetwork = () => {
    seg.replaceChildren(...NETWORK_MODES.map((m) => h("button", {
      type: "button", class: mode === m.id ? "active" : "", role: "radio", "aria-checked": String(mode === m.id), "data-network-mode": m.id,
      onclick: () => { mode = m.id; drawNetwork(); },
    }, icon(m.icon, "sm"), t("envcfg.net." + m.id))));
    netHint.textContent = t("envcfg.netHint." + mode);
    hostsBox.classList.toggle("hidden", mode !== "allowlist");
  };
  drawNetwork();
  const block = (label, hint, el, name) => h("div", {},
    h("div", { class: "env-label" }, h("label", { class: "lbl grow" }, label), name ? counters[name] : null),
    el, hint ? h("div", { class: "muted small env-hint" }, hint) : null);
  const save = h("button", { class: "btn primary", type: "submit" }, t("envcfg.save"));
  const cancel = h("button", { class: "btn ghost", type: "button", "data-editor-cancel": "" }, t("common.cancel"));
  // 密钥：只写。已有的只显示名字（值留空就保留原来的），新加的填名字与值；保存后值不再出现在页面上。
  const secretList = h("div", { class: "env-secrets" });
  const secretRows = [];
  const addSecret = (name = "", existing = false) => {
    const nameEl = textField({ class: "field mono", "data-secret-name": "", value: name, placeholder: "API_KEY", autocomplete: "off", spellcheck: "false", readonly: existing || null });
    const valueEl = textField({ class: "field mono", type: "password", "data-secret-value": "", autocomplete: "new-password",
      placeholder: existing ? t("envcfg.secretKeep") : t("envcfg.secretValuePh") });
    const item = { nameEl, valueEl };
    item.row = h("div", { class: "env-secret-row", "data-secret-row": "" }, nameEl, valueEl,
      h("button", { type: "button", class: "btn ghost xs icon-only", title: t("envcfg.secretRemove"), onclick: () => { item.row.remove(); secretRows.splice(secretRows.indexOf(item), 1); } }, icon("x", "xs")));
    secretRows.push(item);
    secretList.append(item.row);
    return item;
  };
  for (const sec of (env && env.secrets) || []) addSecret(sec.name, true);
  const secretsBlock = h("div", {},
    h("div", { class: "env-label" }, h("label", { class: "lbl grow" }, t("envcfg.secrets")),
      h("button", { type: "button", class: "btn ghost xs", "data-secret-add": "", onclick: () => addSecret().nameEl.focus() }, icon("plus", "xs"), t("envcfg.secretAdd"))),
    secretList,
    h("div", { class: "muted small env-hint" }, t("envcfg.secretsHint")));
  const form = h("form", { novalidate: true },
    h("div", { class: "d-head" }, h("h2", {}, env ? t("envcfg.editTitle") : t("envcfg.newTitle")),
      h("div", { class: "muted small" }, t("envcfg.editorNote"))),
    h("div", { class: "d-body" },
      h("div", { class: "row env-row" },
        h("div", { class: "grow" }, block(t("envcfg.name"), null, fields.name, "name")),
        h("div", {}, h("label", { class: "lbl" }, t("envcfg.privacy")), h("span", { class: "chip" }, icon("user", "xs"), t("envcfg.onlyMe")))),
      block(t("envcfg.description"), null, fields.description, "description"),
      block(t("envcfg.setup"), t("envcfg.setupHint"), fields.setup_script, "setup_script"),
      block(t("envcfg.start"), t("envcfg.startHint"), fields.start_command, "start_command"),
      block(t("envcfg.env"), t("envcfg.envHint"), fields.env, "env"),
      secretsBlock,
      h("div", { class: "col env-network" }, h("label", { class: "lbl" }, t("envcfg.network")), seg, netHint, hostsBox)),
    // 错误放在按钮旁：表单长，放在最下面时常常看不到。
    h("div", { class: "d-foot" }, h("div", { class: "grow env-err" }, err), cancel, save),
  );
  const dialog = h("dialog", { class: "environment-editor" }, form);
  // 本地先挡字节上限（与服务端同一个数）；挡下时指到那一栏。
  const tooLarge = () => {
    for (const [name, max] of Object.entries(ENV_LIMITS)) {
      const value = name === "name" || name === "description" ? fields[name].value.trim() : fields[name].value;
      const n = utf8Bytes(value);
      if (n > max || (name === "name" && !n)) return { name, text: t(ENV_LIMIT_ERRORS[name], { max, n }) };
    }
    return null;
  };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const bad = tooLarge();
    if (bad) {
      err.textContent = bad.text;
      fields[bad.name].focus();
      return;
    }
    const hosts = mode === "allowlist" ? fields.allowed_hosts.value.split(/[\s,]+/).filter(Boolean) : [];
    if (hosts.length > MAX_HOSTS) {
      err.textContent = t("envcfg.err.hosts", { max: MAX_HOSTS });
      return;
    }
    const body = {
      name: fields.name.value, description: fields.description.value, privacy: "only_me",
      setup_script: fields.setup_script.value, start_command: fields.start_command.value, env: fields.env.value,
      network: { mode, allowed_hosts: hosts },
      // 空着的新行不算；已有的值留空表示保留。
      secrets: secretRows.map((r) => ({ name: r.nameEl.value.trim(), value: r.valueEl.value })).filter((x) => x.name || x.value),
    };
    save.disabled = true;
    save.textContent = t("envcfg.saving");
    try {
      const saved = env ? await api("PUT", `/api/environments/${env.id}`, body) : await api("POST", "/api/environments", body);
      const list = (state.environments || []).filter((x) => x.id !== saved.id);
      state.environments = env ? (state.environments || []).map((x) => (x.id === saved.id ? saved : x)) : [saved, ...list];
      dialog.close();
      dialog.remove(); // close 事件要等下一轮才到：先拿掉，列表画出来时对话框已经不在了
      toast(t("envcfg.saved", { name: saved.name }));
      renderEnvironments();
      renderSide();
      scheduleChrome();
    } catch (ex) {
      if (ex.message !== "unauthorized") err.textContent = ex.message;
    } finally {
      save.disabled = false;
      save.textContent = t("envcfg.save");
    }
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  showDialog(dialog);
  fields.name.focus();
}

async function deleteEnvironment(env) {
  const n = environmentSessions(env).length;
  // 还有会话在用时说清楚：它们保留创建时的设置，但密钥立即删除（2026-11-03 人定）。
  if (!(await askConfirm({ title: t("envcfg.delete"), message: t(n ? "envcfg.deleteConfirmUsed" : "envcfg.deleteConfirm", { name: env.name, n }) }))) return;
  try {
    await api("DELETE", `/api/environments/${env.id}`);
    state.environments = (state.environments || []).filter((x) => x.id !== env.id);
    toast(t("envcfg.deleted"));
    renderEnvironments();
    renderSide();
    scheduleChrome();
  } catch (ex) { report(ex); }
}

// environmentTool 是输入框下的“环境”：草稿时可以选（默认环境或自己的一份配置），开出会话后固定为当时选的。
function environmentTool() {
  const fixed = !!state.session;
  const id = fixed ? state.session.environment_id || "" : draftEnvironment();
  const env = id ? findEnvironment(id) : null;
  const bound = fixed && state.env && state.env.environment;
  const label = !id ? t("envcfg.default") : env ? env.name : bound && bound.name ? bound.name : t("envcfg.missing");
  const open = async (anchor) => {
    if (state.environments === null) await loadEnvironments();
    openPop(anchor, (close) => {
      const option = (envId, ic, title, desc) => {
        const el = popItem(ic, title, desc, draftEnvironment() === envId, () => { close(); setDraftEnvironment(envId); });
        el.dataset.environmentOption = envId;
        return el;
      };
      return [
        h("div", { class: "pop-title" }, t("envcfg.heading")),
        option("", "box", t("envcfg.default"), t("envcfg.defaultDesc")),
        ...(state.environments || []).map((e) => option(e.id, "server", e.name, e.description || networkLabel(e))),
        h("div", { class: "pop-sep" }),
        popItem("edit", t("envcfg.manage"), null, false, () => { close(); go("environments"); }),
        h("div", { class: "pop-note" }, t("envcfg.pendingNote")),
      ];
    });
  };
  return h("button", {
    class: "tool", "data-environment-select": "", disabled: fixed,
    title: fixed ? t("envcfg.fixedTitle") : t("envcfg.selectTitle"),
    onclick: (e) => open(e.currentTarget),
  }, icon("server", "sm"), h("span", { class: "v" }, label), fixed ? null : icon("chevDown", "caret"));
}

function environmentKey() {
  const id = state.session ? state.session.environment_id || "" : draftEnvironment();
  const bound = state.env && state.env.environment ? state.env.environment.name : "";
  return [id, bound, (state.environments || []).map((e) => `${e.id}:${e.name}`).join(",")].join("/");
}

// 确认与输入一个值的对话框是 HeroUI 的 AlertDialog 与 Modal（ui/chat/dialogs.tsx）：askConfirm、askText 返回 Promise。
// chat-ui.js 还没到时退回浏览器自带的 confirm、prompt。同一种对话框同时只开一个，新的来了旧的按取消算。
let dialogIsland = null;
let dialogSeq = 0;
const dialogs = { confirm: null, prompt: null, waiting: new Map() };

function renderDialogs() {
  const props = {
    confirm: dialogs.confirm, prompt: dialogs.prompt,
    onConfirm: (id, ok) => settleDialog("confirm", id, ok),
    onPrompt: (id, value) => settleDialog("prompt", id, value),
  };
  if (dialogIsland) return dialogIsland.handle.update(props);
  const host = h("div", { class: "dialog-island" });
  document.body.append(host);
  dialogIsland = { host, handle: sideIsland.module.mountDialogs(host, props) };
}

// 应用自己的对话框（账户、新建工作区、仓库、环境配置、入口等）放进 HeroUI 的 Modal（ui/chat/modal-host.tsx）：
// 对话框照旧由这里建成 <dialog>、照旧挂处理函数，showDialog() 把它以非模态（open 属性）放进 Modal；遮罩、焦点、
// 滚动锁定、Esc 与和确认框的层叠交给 Modal。dialog.close() 照旧触发 close 事件，Modal 随之收起。
// Esc 先发 cancel 事件（可以 preventDefault 拦下，和原生的一样）。chat-ui.js 还没到时用原生的 showModal()。
let modalHostIsland = null;
let hostedSeq = 0;
const hostedDialogs = [];

function showDialog(dialog) {
  const mount = sideIsland?.module?.mountModalHost;
  if (!mount) { if (!dialog.isConnected) document.body.append(dialog); dialog.showModal(); return; }
  if (hostedDialogs.some((entry) => entry.content === dialog)) return;
  const label = dialog.getAttribute("aria-label") || dialog.querySelector("h2, h3")?.textContent || "";
  const entry = { id: ++hostedSeq, content: dialog, label };
  hostedDialogs.push(entry);
  dialog.setAttribute("open", "");
  dialog.addEventListener("close", () => releaseDialog(entry), { once: true });
  renderModalHost();
}

function releaseDialog(entry) {
  const at = hostedDialogs.indexOf(entry);
  if (at < 0) return;
  hostedDialogs.splice(at, 1);
  releaseFields(entry.content);
  renderModalHost();
}

function renderModalHost() {
  const props = {
    dialogs: hostedDialogs.map(({ id, content, label }) => ({ id, content, label })),
    onDismiss: (id) => {
      const entry = hostedDialogs.find((x) => x.id === id);
      if (entry && entry.content.dispatchEvent(new Event("cancel", { cancelable: true }))) entry.content.close();
    },
  };
  if (modalHostIsland) return modalHostIsland.handle.update(props);
  const host = h("div", { class: "modal-host-island" });
  document.body.append(host);
  modalHostIsland = { host, handle: sideIsland.module.mountModalHost(host, props) };
}

function settleDialog(kind, id, result) {
  const resolve = dialogs.waiting.get(id);
  if (!resolve) return;
  dialogs.waiting.delete(id);
  if (dialogs[kind] && dialogs[kind].id === id) dialogs[kind] = null;
  if (dialogIsland) renderDialogs();
  resolve(result);
}

function openDialog(kind, request, cancelled) {
  return new Promise((resolve) => {
    if (dialogs[kind]) settleDialog(kind, dialogs[kind].id, cancelled);
    const id = ++dialogSeq;
    dialogs.waiting.set(id, resolve);
    dialogs[kind] = { id, cancelLabel: t("common.cancel"), ...request };
    renderDialogs();
  });
}

// askConfirm：title 是这件事的名字（按钮上也用它，除非另给 action），message 是原来 confirm 里的那句话；没给 title 时用通用的。
// 原生的模态 <dialog>（chat-ui.js 还没到时才有）开着时它在顶层，body 下的浮层会被它盖住且点不到，这时仍用浏览器自带的 confirm。
// showDialog() 放进 Modal 的对话框不在顶层，确认框叠在它上面。
function askConfirm({ title, message, action, danger = true }) {
  if (!proSide() || document.querySelector("dialog:modal")) return Promise.resolve(window.confirm(message));
  return openDialog("confirm", { title: title || t("common.confirmTitle"), message, confirmLabel: action || title || t("common.confirm"), danger }, false);
}

function askText({ title, label, value = "", action }) {
  if (!proSide() || document.querySelector("dialog:modal")) {
    const text = window.prompt(label, value);
    return Promise.resolve(text && text.trim() ? text.trim() : null);
  }
  return openDialog("prompt", { title, label, value, confirmLabel: action || title }, null);
}

function releaseDialogs() {
  for (const kind of ["confirm", "prompt"]) if (dialogs[kind]) settleDialog(kind, dialogs[kind].id, kind === "confirm" ? false : null);
  for (const entry of hostedDialogs.splice(0)) { entry.content.close(); entry.content.remove(); releaseFields(entry.content); }
  if (modalHostIsland) { modalHostIsland.handle.unmount(); modalHostIsland.host.remove(); modalHostIsland = null; }
  if (dialogIsland) { dialogIsland.handle.unmount(); dialogIsland.host.remove(); dialogIsland = null; }
}

// 对话框与设置页里的下拉框、复选框与分段切换是 HeroUI 的 Select、Checkbox 与 Pro 的 Segment（ui/chat/fields.tsx）。
// 宿主元素照原生控件的样子给这里的代码用：value、checked、disabled、options 可读可写，用户改了在宿主上发 input 与 change，
// 所以别处的代码与测试照旧读写、照旧挂监听。组件里面元素自己的 input、change 不往外传，只有宿主发的那一份。
// chat-ui.js 还没到时宿主里画原生控件。离开页面的宿主不用登记：对话框关上时卸掉它里面的，别的随元素一起回收。
function fieldHost(tag, className, attrs = {}) {
  const host = h(tag, { ...attrs, class: ["hero-field", className, attrs.class].filter(Boolean).join(" ") });
  const own = (event) => { if (event.target !== host) event.stopImmediatePropagation(); };
  host.addEventListener("input", own);
  host.addEventListener("change", own);
  return host;
}

function fieldEmit(host) {
  host.dispatchEvent(new Event("input", { bubbles: true }));
  host.dispatchEvent(new Event("change", { bubbles: true }));
}

// The component once chat-ui.js is in (it renders in a microtask, before the next paint), else drawNative().
function fieldPainter(host, kind, props, drawNative) {
  const mount = sideIsland?.module?.mountField;
  if (!mount) return drawNative;
  const root = h("span", { class: "hero-field-root" });
  host.replaceChildren(root);
  const handle = mount(root, kind, props());
  host.fieldUnmount = () => handle.unmount();
  return () => handle.update(props());
}

function releaseFields(container) {
  for (const host of container.querySelectorAll(".hero-field")) host.fieldUnmount?.();
}

// selectField 换掉 <select>：options 是 [{value, label, disabled}]。和原生的一样，没给或给了不存在的 value 时选第一个能选的；
// 之后设成不存在的值则什么都不选（value 为空串）。setOptions() 换选项。
function selectField({ options = [], value, label = "", placeholder = "", className = "", attrs = {}, disabled = false } = {}) {
  const host = fieldHost("div", `hero-select ${className}`, attrs);
  const st = { options: [], value: "", disabled: !!disabled };
  const list = (items) => items.map((o) => ({ value: String(o.value ?? ""), label: String(o.label ?? o.value ?? ""), disabled: !!o.disabled }));
  const first = () => (st.options.find((o) => !o.disabled) || st.options[0])?.value ?? "";
  st.options = list(options);
  st.value = value != null && st.options.some((o) => o.value === String(value)) ? String(value) : first();
  let native = null;
  const paint = fieldPainter(host, "select", () => ({ label, placeholder, options: st.options, value: st.value, disabled: st.disabled,
    onChange: (next) => { if (next === st.value) return; st.value = next; paint(); fieldEmit(host); } }), () => {
    if (!native) {
      native = h("select", { class: "field", "aria-label": label || null });
      native.addEventListener("change", () => { st.value = native.value; fieldEmit(host); });
      host.replaceChildren(native);
    }
    native.replaceChildren(...st.options.map((o) => h("option", { value: o.value, disabled: o.disabled }, o.label)));
    native.value = st.value;
    native.disabled = st.disabled;
  });
  Object.defineProperties(host, {
    value: { get: () => st.value, set: (next) => { next = String(next ?? ""); st.value = st.options.some((o) => o.value === next) ? next : ""; paint(); } },
    disabled: { get: () => st.disabled, set: (next) => { st.disabled = !!next; paint(); } },
    options: { get: () => st.options.map((o) => ({ ...o, text: o.label, selected: o.value === st.value })) },
    setOptions: { value: (items) => { st.options = list(items); if (!st.options.some((o) => o.value === st.value)) st.value = first(); paint(); } },
    focus: { value: () => host.querySelector("button, select")?.focus() },
  });
  paint();
  return host;
}

// checkField 换掉复选框。给了 text 时它是可点的标签；没给时只有方框，名字是 label，旁边的文字由调用方排。
// click() 和原生的一样切换并发事件（测试与“整行可点”的行用它）。
function checkField({ checked = false, label = "", text = "", className = "", attrs = {}, disabled = false } = {}) {
  const host = fieldHost("span", `hero-check ${className}`, attrs);
  const st = { checked: !!checked, disabled: !!disabled };
  let native = null;
  const paint = fieldPainter(host, "check", () => ({ label, text, checked: st.checked, disabled: st.disabled,
    onChange: (next) => { if (!!next === st.checked) return; st.checked = !!next; paint(); fieldEmit(host); } }), () => {
    if (!native) {
      native = h("input", { type: "checkbox", "aria-label": text ? null : label || null });
      native.addEventListener("change", () => { st.checked = native.checked; fieldEmit(host); });
      host.replaceChildren(text ? h("label", { class: "hero-check-native" }, native, text) : native);
    }
    native.checked = st.checked;
    native.disabled = st.disabled;
  });
  Object.defineProperties(host, {
    checked: { get: () => st.checked, set: (next) => { st.checked = !!next; paint(); } },
    disabled: { get: () => st.disabled, set: (next) => { st.disabled = !!next; paint(); } },
    click: { value: () => { if (st.disabled) return; st.checked = !st.checked; paint(); fieldEmit(host); } },
    focus: { value: () => host.querySelector("input")?.focus() },
  });
  paint();
  return host;
}

// segmentField 是几个互斥选项的切换（Pro Segment）：items 是 [{id, label, icon}]，选了别的调用 onChange(id)。
// update({selected, disabled}) 由调用方在自己的状态变了时调。
function segmentField({ items = [], selected = "", label = "", size = "md", className = "", attrs = {}, disabled = false, onChange } = {}) {
  const host = fieldHost("div", `hero-segment-host ${className}`, attrs);
  const st = { items, selected, disabled: !!disabled };
  const choose = (id) => { if (id === st.selected || st.disabled) return; st.selected = id; paint(); onChange?.(id); };
  const paint = fieldPainter(host, "segment", () => ({ label, size, items: st.items, selected: st.selected, disabled: st.disabled, onChange: choose }), () => {
    host.classList.add("seg");
    host.setAttribute("role", "tablist");
    if (label) host.setAttribute("aria-label", label);
    host.replaceChildren(...st.items.map((item) => h("button", { type: "button", class: st.selected === item.id ? "active" : "", role: "tab",
      "aria-selected": String(st.selected === item.id), disabled: st.disabled, onclick: () => choose(item.id) }, item.icon ? icon(item.icon, "sm") : null, item.label)));
  });
  Object.defineProperties(host, {
    value: { get: () => st.selected },
    disabled: { get: () => st.disabled, set: (next) => { st.disabled = !!next; paint(); } },
    update: { value: (next) => { Object.assign(st, next); paint(); } },
  });
  paint();
  return host;
}

// textField 换掉 <input>，textField(attrs, true) 换掉 <textarea>：HeroUI 的 Input 或 TextArea，type=search 的是 SearchField
// （带放大镜与清除按钮）。attrs 与 h("input", attrs) 的写法一样：class（去掉 field）、hidden、autofocus、data-* 与 on* 留在宿主上，
// 别的给里面的输入框；约束（required、pattern、min、max、type）仍是浏览器自己的，form.reportValidity() 照旧。
// 宿主的 value、disabled、readOnly、required、placeholder、maxLength 可读可写，type 可读。Input 与 TextArea 不受控，字就在元素里
// （受控的会把每次输入抄进 value 属性，密码就进了页面的 HTML），宿主直接读写元素；SearchField 自己管值，宿主跟着它的 onChange。
// focus() 在组件画出来之前调用时，画出来后再聚焦。里面输入框的 input、change、keydown 等照常冒泡到宿主；SearchField 用清除按钮
// 或 Escape 清空时宿主补发一次 input。chat-ui.js 还没到时直接给原生的输入框。
const TEXT_PROPS = { maxlength: "maxLength", minlength: "minLength", autocomplete: "autoComplete", spellcheck: "spellCheck", inputmode: "inputMode",
  enterkeyhint: "enterKeyHint", autocapitalize: "autoCapitalize", autocorrect: "autoCorrect", tabindex: "tabIndex" };
function textField(attrs = {}, multiline = false) {
  if (!sideIsland?.module?.mountField) return h(multiline ? "textarea" : "input", attrs);
  const search = !multiline && attrs.type === "search";
  const own = {}, input = {};
  const st = { value: "", revision: 0, disabled: false, readOnly: false, label: "", focus: false };
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === "class") own.class = String(value).split(/\s+/).filter((name) => name && name !== "field").join(" ");
    else if (key === "hidden" || key === "autofocus" || key.startsWith("data-") || (key.startsWith("on") && typeof value === "function")) own[key] = value;
    else if (key === "value") st.value = String(value);
    else if (key === "disabled") st.disabled = true;
    else if (key === "readonly") st.readOnly = true;
    else if (key === "aria-label") st.label = String(value);
    else if (!(search && key === "type")) input[TEXT_PROPS[key] || key] = value;
  }
  const host = h("div", { ...own, class: ["hero-field", "hero-text", own.class].filter(Boolean).join(" ") });
  let element = null;
  const focusNow = () => { if (element?.isConnected) element.focus(); else requestAnimationFrame(() => { if (element?.isConnected) element.focus(); }); };
  const inputRef = (node) => {
    if (!node && element && !search) st.value = element.value; // 卸掉之后 value 仍是最后的字
    element = node;
    if (node && st.focus) { st.focus = false; focusNow(); }
  };
  const paint = fieldPainter(host, search ? "search" : "text", () => {
    host.toggleAttribute("data-disabled", st.disabled);
    return { label: st.label, multiline, disabled: st.disabled, readOnly: st.readOnly, value: st.value, revision: st.revision, input: { ...input }, inputRef,
      onChange: (next) => { st.value = next; }, onClear: () => host.dispatchEvent(new Event("input", { bubbles: true })) };
  }, () => {});
  const attr = (name) => ({ get: () => input[name], set: (next) => { if (next === null || next === undefined || next === false || next === "") delete input[name]; else input[name] = next; paint(); } });
  Object.defineProperties(host, {
    value: search
      ? { get: () => st.value, set: (next) => { st.value = String(next ?? ""); st.revision++; paint(); } }
      : { get: () => (element ? element.value : st.value), set: (next) => { st.value = String(next ?? ""); if (element) element.value = st.value; else paint(); } },
    disabled: { get: () => st.disabled, set: (next) => { st.disabled = !!next; paint(); } },
    readOnly: { get: () => st.readOnly, set: (next) => { st.readOnly = !!next; paint(); } },
    required: { get: () => !!input.required, set: (next) => { if (next) input.required = true; else delete input.required; paint(); } },
    type: { get: () => (search ? "search" : multiline ? "textarea" : input.type || "text") },
    placeholder: attr("placeholder"),
    maxLength: attr("maxLength"),
    focus: { value: () => { if (st.disabled) return; if (element) focusNow(); else st.focus = true; } },
    blur: { value: () => element?.blur() },
  });
  paint();
  return host;
}

// 搜索面板（Ctrl/⌘ K）是 HeroUI Pro 的 Command（ui/chat/command.tsx）：会话、工作区，再加几个常用的去处。
// 过滤、上下键与焦点由组件管；这里给条目，选中后关掉面板再执行。chat-ui.js 还没到时用下面原生的面板。
let commandIsland = null;

function setCommand(open) {
  if (!commandIsland) {
    if (!open) return;
    const host = h("div", { class: "command-island" });
    document.body.append(host);
    commandIsland = { host, handle: sideIsland.module.mountCommand(host, commandProps(true)) };
  } else commandIsland.handle.update(commandProps(open));
}

const COMMAND_RUN = {
  session: (id) => { const cut = id.indexOf("/"); openSession(id.slice(0, cut), id.slice(cut + 1)); },
  workspace: (id) => openDraft(id),
  go: (id) => (id === "new" ? newSession() : id === "workspace" ? openNewProject() : id === "settings" ? goSettings() : go(id)),
};

function commandProps(open) {
  const nameOf = (pid) => (findProject(pid) || {}).name || "";
  const entry = (id, icon, title) => ({ id, icon, title, text: title });
  return {
    open, icons: ICONS,
    labels: { title: t("nav.search"), placeholder: t("search.placeholder"), none: t("search.none") },
    groups: !open ? [] : [
      { id: "session", heading: t("side.sessions"), items: state.sessions.slice(0, 200).map((s) => {
        const title = s.title || t("session.untitled");
        return { id: `${s.project_id}/${s.id}`, icon: "chat", title, sub: `${nameOf(s.project_id)} · ${fmtAgo(s.updated_at)}`, text: `${title} ${nameOf(s.project_id)}` };
      }) },
      { id: "workspace", heading: t("nav.workspaces"), items: state.projects.map((p) => ({
        id: p.id, title: p.name, sub: t("search.newIn", { source: sourceLabel(p) }), text: `${p.name} ${sourceLabel(p)}`,
        mark: markOf(p.git_provider, p.source && p.source.startsWith("sample:") ? "box" : "folder"),
      })) },
      { id: "go", heading: t("search.actions"), items: [
        entry("new", "compose", t("nav.newSession")), entry("workspace", "plus", t("ws.create")),
        entry("workspaces", "grid", t("nav.workspaces")), entry("activity", "activity", t("nav.activity")),
        entry("environments", "server", t("nav.environments")), entry("settings", "box", t("settings.title")),
      ] },
    ],
    onOpenChange: (next) => { if (!next) setCommand(false); },
    onPick: (group, id) => { setCommand(false); COMMAND_RUN[group]?.(id); },
  };
}

function openSearch() {
  closePop();
  if (proSide()) return setCommand(true);
  if (document.querySelector("dialog.palette")) return;
  const input = h("input", { class: "pal-input", placeholder: t("search.placeholder"), "aria-label": t("nav.search") });
  const list = h("div", { class: "pal-list" });
  const dialog = h("dialog", { class: "palette" }, h("div", { class: "pal-head" }, icon("search", "sm"), input, h("span", { class: "kbd" }, "Esc")), list);
  let items = [];
  let sel = 0;
  const pick = (i) => { const it = items[i]; if (!it) return; dialog.close(); it.run(); };
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const has = (text) => String(text || "").toLowerCase().includes(q);
    const sessions = state.sessions.filter((s) => !q || has(s.title) || has((findProject(s.project_id) || {}).name)).slice(0, 30).map((s) => ({
      group: t("side.sessions"), mark: () => icon("chat", "sm"), title: s.title || t("session.untitled"), sub: `${(findProject(s.project_id) || {}).name || ""} · ${fmtAgo(s.updated_at)}`, run: () => openSession(s.project_id, s.id),
    }));
    const projects = state.projects.filter((p) => !q || has(p.name) || has(sourceLabel(p))).slice(0, 10).map((p) => ({
      group: t("nav.workspaces"), mark: () => projectMark(p, "sm"), title: p.name, sub: t("search.newIn", { source: sourceLabel(p) }), run: () => openDraft(p.id),
    }));
    items = [...sessions, ...projects];
    sel = Math.min(sel, Math.max(0, items.length - 1));
    const out = [];
    items.forEach((it, i) => {
      if (i === 0 || items[i - 1].group !== it.group) out.push(h("div", { class: "pal-group" }, it.group));
      out.push(h("button", { class: "pal-item" + (i === sel ? " sel" : ""), onclick: () => pick(i), onmousemove: () => { if (sel !== i) { sel = i; draw(); } } },
        it.mark(), h("span", { class: "t ellipsis" }, it.title), h("span", { class: "m ellipsis" }, it.sub)));
    });
    list.replaceChildren(...(out.length ? out : [h("div", { class: "pal-empty" }, t("search.none"))]));
    const cur = list.querySelector(".pal-item.sel");
    if (cur) cur.scrollIntoView({ block: "nearest" });
  };
  input.addEventListener("input", () => { sel = 0; draw(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); draw(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(sel - 1, 0); draw(); }
    else if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); pick(sel); }
  });
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  // 原生的命令面板只在 chat-ui.js 还没到时用（之后是 Pro 的 Command），照旧是原生的模态对话框。
  document.body.append(dialog);
  dialog.showModal();
  draw();
  input.focus();
}

// ---------------------------------------------------------------- 任务的派生状态

function statusOf(t) {
  const run = state.runs.get(t.id);
  const fin = run && run.events.find((e) => e.type === "task_finished");
  return (fin && fin.value.status) || t.status;
}

function liveTasks() {
  return state.tasks.filter((t) => !TERMINAL.has(statusOf(t)));
}

// 同一项目（Session）的任务串行：最早的那个没结束的就是正在跑的。
function currentTask() {
  return liveTasks()[0] || null;
}

function focusTask() {
  return currentTask() || state.tasks[state.tasks.length - 1] || null;
}

function lastFinished() {
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    const run = state.runs.get(state.tasks[i].id);
    const fin = run && run.events.find((e) => e.type === "task_finished");
    if (fin) return { task: state.tasks[i], result: fin.value };
  }
  return null;
}

function pendingAsk(task) {
  const run = state.runs.get(task.id);
  if (!run) return null;
  const events = run.events;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== "human_input_required") continue;
    const v = ev.value || {};
    const qid = pick(v, "question_id", "questionId");
    if (state.replied.has(qid) || events.slice(i + 1).some((e) => !QUIET.has(e.type) || interruptApplied(e))) return null;
    const raw = pick(v, "options", "choices") || ["approve", "reject"];
    const options = raw.map((o) => (typeof o === "string" ? { id: o, label: o } : { id: pick(o, "id", "value", "option"), label: pick(o, "label", "text", "id", "value") }));
    return { qid, permission: networkPermission(v), question: questionText(v) || pick(v, "question", "prompt", "summary", "message") || t("ask.default"), options };
  }
  return null;
}

// 立刻打断生效了：问题已经撤回。
function interruptApplied(e) {
  return e.type === "guidance_updated" && e.value.state === "applied" && e.value.mode === "interrupt";
}

function phase() {
  if (!state.project) return { mode: "none" };
  const live = liveTasks();
  if (live.length) {
    const current = live[0];
    const ask = pendingAsk(current);
    return { mode: ask ? "waiting" : "running", current, queued: live.slice(1), ask };
  }
  const last = state.tasks[state.tasks.length - 1];
  if (!last) return { mode: "empty" };
  return { mode: statusOf(last) === "TASK_STATUS_DONE" ? "done" : "failed", last };
}

function liveInfo(task) {
  const run = state.runs.get(task.id);
  const events = run ? run.events : [];
  let round = 0;
  for (const e of events) if (e.type === "round_started") round = num(pick(e.value, "round_seq")) || round;
  const steps = workSteps(events);
  const now = steps.length ? phaseNow(task, events).text : task.status === "TASK_STATUS_QUEUED" ? t("status.queued") : t("run.connecting");
  const elapsed = events.length ? Date.now() - new Date(events[0].time) : 0;
  return { round, now, elapsed, steps: steps.length };
}

// ---------------------------------------------------------------- 对话

function renderThread(stick = false) {
  const thread = ui.scroll;
  if (!thread || state.view !== "session") return;
  if (stick) state.scrollAutoFollow = true;
  const nearBottom = stick || state.scrollAutoFollow || (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80);
  const landing = !!state.project && !state.tasks.length && !pendingTurnShown();
  ui.main?.classList.toggle("main-landing", landing);
  // Move the existing composer, never recreate it: drafts, focus and approvals
  // belong to this native node even when its visual location changes.
  if (ui.dock && ui.dock.parentElement !== ui.main) ui.main.append(ui.dock);
  let content;
  if (!state.project) content = welcome();
  else if (landing) content = projectEmpty();
  else content = [state.tasks.map(turn), pendingTurn()];
  keepScroll(thread, () => thread.replaceChildren(h("div", { class: "thread" }, content)));
  if (landing && ui.dock) thread.querySelector(".start-composer-slot").append(ui.dock);
  renderTurnMinimap();
  if (nearBottom) {
    thread.scrollTop = thread.scrollHeight;
    ui.composerModel?.update({ hasNewOutput: false });
  }
  syncTurnMinimapActive();
}

function renderTurnMinimap() {
  const nav = ui.minimap;
  if (!nav) return;
  if (state.view !== "session" || !state.project || state.tasks.length < 2) {
    nav.className = "turn-minimap hidden";
    nav.replaceChildren();
    return;
  }
  nav.className = "turn-minimap";
  nav.replaceChildren(...state.tasks.map((task) => h("button", {
    type: "button",
    className: "turn-dot",
    "data-turn-target": task.id,
    title: String(task.pending_message || task.message || "").slice(0, 72) || task.id,
    "aria-label": String(task.pending_message || task.message || "").slice(0, 72) || task.id,
    onclick: () => scrollToTurn(task.id),
  })));
}

function syncTurnMinimapActive() {
  const nav = ui.minimap, scroller = ui.scroll;
  if (!nav || !scroller || nav.classList.contains("hidden")) return;
  const dots = [...nav.querySelectorAll(".turn-dot")];
  if (!dots.length) return;
  const targetTop = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.32;
  let activeId = dots[0].getAttribute("data-turn-target");
  for (const dot of dots) {
    const id = dot.getAttribute("data-turn-target");
    const el = document.getElementById("turn-" + id);
    if (el && el.getBoundingClientRect().top <= targetTop) activeId = id;
  }
  for (const dot of dots) dot.classList.toggle("active", dot.getAttribute("data-turn-target") === activeId);
}

function renderTurn(taskId) {
  const old = document.getElementById("turn-" + taskId);
  const t = state.tasks.find((x) => x.id === taskId);
  if (!old || !t) return renderThread();
  const thread = ui.scroll;
  const nearBottom = state.scrollAutoFollow || (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80);
  old.replaceWith(turn(t));
  if (nearBottom) {
    thread.scrollTop = thread.scrollHeight;
    ui.composerModel?.update({ hasNewOutput: false });
  }
}

function scrollToTurn(id) {
  const el = document.getElementById("turn-" + id);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function welcome() {
  const sample = state.samples[0];
  const conns = gitConnections();
  return h("div", { class: "hero-empty" },
    h("div", { class: "mark big" }, logo("lg")),
    h("h2", {}, t("welcome.title")),
    h("div", { class: "suggestions" },
      sample ? suggestion("box", t("welcome.sample"), sample.description, () => quickSample(sample)) : null,
      suggestion("branch", conns.length ? t("welcome.myRepos") : t("welcome.clone"),
        conns.length ? t("welcome.myReposDesc", { names: conns.map((c) => providerInfo(c.provider).name).join(t("list.sep")) }) : t("welcome.cloneDesc"),
        () => openNewProject("git")),
      suggestion("folder", t("source.empty"), t("welcome.emptyDesc"), () => openNewProject("empty")),
    ),
  );
}

function suggestion(ic, title, desc, onclick) {
  return h("button", { class: "suggestion", onclick }, icon(ic), h("div", {}, h("div", { class: "t" }, title), h("div", { class: "d" }, desc)));
}

async function quickSample(sample) {
  try {
    const p = await api("POST", "/api/projects", { name: sample.name, sample: sample.id });
    state.projects.unshift(p);
    openDraft(p.id);
    setComposer(sample.prompt);
  } catch (ex) { report(ex); }
}

// projectEmpty 是新会话（草稿或还没有任务的会话）的开场：给几条起手的任务。
function projectEmpty() {
  const sample = state.samples.find((s) => state.project.source === "sample:" + s.id);
  const ideas = [
    sample ? ["sparkles", t("idea.fixSample"), sample.prompt] : null,
    ["eye", t("idea.explain"), t("idea.explainPrompt")],
    ["check", t("idea.fix"), t("idea.fixPrompt")],
    ["terminal", t("idea.tests"), t("idea.testsPrompt")],
  ].filter(Boolean);
  return h("section", { class: "conversation-start", "aria-label": t("session.new") },
    h("h2", {}, t("empty.title", { name: state.project.name })),
    h("div", { class: "start-composer-slot" }),
    h("div", { class: "start-suggestions", "aria-label": t("start.suggestions") }, ideas.map(([ic, title, prompt]) =>
      h("button", { class: "start-suggestion", title: prompt, onclick: () => setComposer(prompt) }, icon(ic,"sm"), title))),
  );
}

function modelLabel(id) {
  return (MODELS.find((m) => m.id === id) || {}).label || id;
}

function turn(task) {
  const run = state.runs.get(task.id);
  const events = run ? run.events : [];
  const finished = events.find((e) => e.type === "task_finished");
  const status = statusOf(task);
  const running = !TERMINAL.has(status);
  let tail = null;
  if (finished) tail = result(task, finished.value);
  else if (running) tail = draftView(run,task.id) || waitingLine(task);
  else if (!run) tail = h("div", { class: "result-foot" }, statusChip(status), h("button", { class: "btn ghost sm", onclick: () => loadRun(task, true) }, t("turn.load")));
  // 每来一个事件整轮重画：这里不带进场动画（只有刚发出的那一轮在“提交中”时升上来一次）。
  const queued = status === "TASK_STATUS_QUEUED";
  const editing = state.queuedEdit && state.queuedEdit.taskId === task.id;
  const promptText = task.pending_message || task.message;
  return h("section", { class: "turn", id: "turn-" + task.id },
    h("div", { class: "msg-user" + (queued ? " queued-item" : ""), "data-task-id": queued ? task.id : null },
      editing ? queuedEditor(task) : h("div", { class: "bubble" }, promptText),
      taskSourceAttachments(task),
      h("div", { class: "meta" }, fmtTime(task.created_at),
        task.sandbox === "read" ? h("span", { class: "chip info" }, icon("eye", "xs"), t("sandbox.read")) : null,
        task.model && task.model !== "balanced" ? h("span", { class: "chip" }, modelLabel(task.model)) : null,
        !editing && promptText ? h("span", { class: "msg-user-actions" },
          inlineCopyButton(promptText, t("msg.copyPrompt"), { iconOnly: true, extraClass: "msg-user-action msg-copy-prompt" }),
          !queued ? h("button", { type: "button", class: "btn ghost xs icon-only msg-user-action msg-reuse-prompt", title: t("msg.reusePrompt"), "aria-label": t("msg.reusePrompt"), onclick: () => setComposer(promptText) }, icon("edit", "xs")) : null,
        ) : null,
        queued && !editing ? h("button", { class: "btn ghost xs queued-edit", onclick: () => startQueuedEdit(task) }, icon("edit", "xs"), t("queued.edit")) : null),
    ),
    h("div", { class: "msg-agent" },
      h("div", { class: "agent-mark" + (running ? " live" : ""), title: running ? t("turn.working") : null }, logo()),
      h("div", { class: "agent-body" }, worklog(task, events, running, finished), asks(events), guidanceList(task), tail, runDiagnostics(task, events)),
    ),
  );
}

// 计划区（N-04）：Runtime 在规划后、每轮结束与收尾时推 plan_updated。只看最新的一份，整份替换（不按步骤合并）；
// 没有计划的任务（fast）不画。current_step 那一步另加 current。
const PLAN_STATUSES = new Set(["pending", "active", "done", "blocked"]);

function waitingLine(task) {
  const live = liveTasks();
  const ahead = live.indexOf(task);
  if (ahead > 0) {
    return h("div", { class: "waiting-line" }, icon("clock", "sm"), t("queue.ahead", { n: ahead }),
      h("button", { class: "btn ghost xs", onclick: () => cancelTask(task.id) }, t("queue.cancel")));
  }
  const run = state.runs.get(task.id);
  if (run && run.events.length) return null; // 进度在工作过程与输入框上方
  return h("div", { class: "waiting-line" },
    h("span", { class: "spinner" }),
    run ? t("run.starting") : t("run.connecting"),
    h("span", { class: "since", "data-since": task.created_at }, fmtSince(task.created_at)),
    h("div", { class: "waiting-skeleton", "aria-hidden": "true" },
      h("span", { class: "waiting-skeleton-bar" }),
      h("span", { class: "waiting-skeleton-bar short" }),
    ),
  );
}

// draftDelta 把一条逐字增量（DELTA：node_id、offset、text）拼进这个节点的草稿。offset 是 Runtime 按字符（码点）数的位置：
// 接着末尾就追加；落在已有范围里（activity 重试从 0 重来）就从那里重写；超出末尾（连上时前面已经推过）就从这里另起，前面标省略。
function draftDelta(run, type, v) {
  const piece = String(v.text || "");
  if (!piece) return;
  const node = draftNodeKey(run, v);
  const offset = Math.max(0, Number(v.offset) || 0);
  run.drafts = run.drafts || new Map();
  const d = run.drafts.get(node) || { text: { base: 0, chars: [] }, thinking: { base: 0, chars: [] } };
  const part = type === "token_delta" ? d.text : d.thinking;
  const end = part.base + part.chars.length;
  if (offset >= part.base && offset <= end) part.chars.splice(offset - part.base, Infinity, ...piece);
  else { part.base = offset; part.chars = [...piece]; }
  // 最近更新的节点排在最后，草稿画它。
  run.drafts.delete(node);
  run.drafts.set(node, d);
}

function draftNodeKey(run, value) {
  const node=String(value.node_id||"");
  const round=value.round_seq??[...(run.events||[])].reverse().find(ev=>ev.type==="round_started")?.value?.round_seq??"";
  return `${round}:${node}`;
}

// Only ordinary answer text is public. Reasoning deltas are never a progress note.
const answerIslands = new Map();
const presentationIslands = new Map();
let chatComponentsPromise;
let answerObserver;
function releaseAnswers() {
  for (const [id,entry] of presentationIslands) {
    if (!entry.element.isConnected) {entry.handle?.unmount();presentationIslands.delete(id);}
  }
  for (const [id,entry] of answerIslands) {
    if (!entry.element.isConnected) {entry.handle?.unmount();answerIslands.delete(id);}
  }
}
function proPresentation(id, className, mountName, props, fallback) {
  if (!answerObserver) {answerObserver = new MutationObserver(releaseAnswers);answerObserver.observe(document.getElementById("app"), {childList:true,subtree:true});}
  let entry=presentationIslands.get(id);
  if(!entry){entry={element:h("div",{class:"pro-chat "+className}),handle:null,loading:false};presentationIslands.set(id,entry);}
  entry.props=props;
  if(entry.handle)entry.handle.update(props);
  else {
    if(fallback)entry.element.replaceChildren(fallback);
    if(!entry.loading){entry.loading=true;chatComponentsPromise ||= import("./chat-ui.js");
      chatComponentsPromise.then(module=>{if(entry.element.isConnected&&presentationIslands.get(id)===entry)entry.handle=module[mountName](entry.element,entry.props);}).catch(()=>{entry.element.dataset.proError="unavailable";}).finally(()=>{entry.loading=false;});
    }
  }
  return entry.element;
}
function richAnswer(text, id, streaming = false) {
  if (!answerObserver) {
    answerObserver = new MutationObserver(releaseAnswers);
    answerObserver.observe(document.getElementById("app"), {childList:true,subtree:true});
  }
  let entry = answerIslands.get(id);
  if (!entry) {
    const host = h("div", {class:"pro-chat"});
    entry = {element:h("div", {class:"answer"}, host),host,handle:null,loading:false};
    answerIslands.set(id,entry);
  }
  entry.element.className = "answer" + (streaming ? " draft" : "");
  entry.props = {id,text,streaming,copyLabel:t("common.copy"),copiedLabel:t("common.copied"),copyFailedLabel:t("common.copyFailed")};
  if (entry.handle) entry.handle.update(entry.props);
  else {
    entry.host.replaceChildren(md(text));
    if (!entry.loading) {
      entry.loading = true;
      chatComponentsPromise ||= import("./chat-ui.js");
      chatComponentsPromise.then(({mountAnswer}) => {
        if (entry.element.isConnected && answerIslands.get(id) === entry) entry.handle = mountAnswer(entry.host,entry.props);
      }).catch(() => {entry.host.dataset.proError="unavailable";}).finally(() => {entry.loading=false;});
    }
  }
  return entry.element;
}

function draftView(run,taskId) {
  if (!run || !run.drafts || !run.drafts.size) return null;
  const d = [...run.drafts.values()].pop();
  if (d.text.chars.length) return richAnswer((d.text.base ? "…" : "") + d.text.chars.join(""), taskId, true);
  return null;
}

// pendingTurn 是正在提交的那一轮：消息先出现，下面说明在做什么、等了多久（开会话要复制工作副本，借沙箱要几秒到十几秒）。
function pendingTurn() {
  const p = pendingTurnShown();
  if (!p) return null;
  const enter = p.shown ? "" : " enter";
  p.shown = true;
  return h("section", { class: "turn pending" + enter },
    h("div", { class: "msg-user" }, h("div", { class: "bubble" }, p.message)),
    h("div", { class: "msg-agent" },
      h("div", { class: "agent-mark live" }, logo()),
      h("div", { class: "agent-body" },
        h("div", { class: "waiting-line" }, h("span", { class: "spinner" }), h("span", {}, t(p.phase === "session" ? "pending.session" : "pending.submit")),
          h("span", { class: "since", "data-since": p.started }, fmtSince(p.started))),
        p.phase === "session" ? h("div", { class: "indeterminate" }) : null)),
  );
}

// pendingTurnShown 是这里该显示的“提交中”：只在发出它的那个工作区（与会话）里，提交途中切到别处不跟过去。
function pendingTurnShown() {
  const p = state.pending;
  if (!p || !state.project || p.project !== state.project.id) return null;
  if (p.session !== (state.session ? state.session.id : null)) return null;
  return p;
}

// fmtSince 是“已经等了多久”（不到 2 秒不显示，免得一闪而过）。
function fmtSince(since) {
  const ms = Date.now() - new Date(since).getTime();
  return ms >= 2000 ? fmtDuration(ms) : "";
}

function asks(events) {
  return events.filter((e) => e.type === "human_input_required").map((ev) => {
    const v = ev.value || {};
    const qid = pick(v, "question_id", "questionId");
    const q = questionText(v) || pick(v, "question", "prompt", "summary", "message") || t("ask.short");
    const answered = state.replied.has(qid) || events.some((e) => e.event_id > ev.event_id && !QUIET.has(e.type));
    return answered
      ? h("div", { class: "ask-inline done" }, icon("check", "sm"), h("span", {}, t("ask.replied", { q })))
      : h("div", { class: "ask-inline" }, icon("alert", "sm"), h("span", {}, h("strong", {}, t("ask.needs")), q));
  });
}

function conversationPlan(events) {
  const plan = [...events].reverse().find(e=>e.type === "plan_updated" && Array.isArray(e.value.steps))?.value;
  const agents = new Map();
  for (const event of events) {
    const v=event.value||{}, id=`${v.round_seq}:${v.node_id}`;
    if(event.type==="node_started"&&v.mode==="sub_agent"&&!agents.has(id))agents.set(id,{id,name:v.node_id,state:"running",steps:new Set(),last:""});
    const agent=agents.get(id);
    if(!agent)continue;
    if(event.type==="tool_status"){agent.steps.add(v.step);agent.last=v.tool+(v.target?" · "+v.target:"");}
    if(event.type==="node_finished")agent.state=v.status==="succeeded"?"succeeded":"failed";
  }
  return {title:t("plan.title"),agentsTitle:t("subagent.title"),steps:(plan?.steps||[]).map((step,index)=>({id:step.id||String(index),title:step.title||step.id,status:PLAN_STATUSES.has(step.status)?step.status:"pending",current:step.id===plan.current_step,statusLabel:t("plan.status."+(PLAN_STATUSES.has(step.status)?step.status:"pending"))})),
    agents:[...agents.values()].map(agent=>({...agent,statusLabel:t("subagent.state."+agent.state),label:t("subagent.steps",{n:agent.steps.size})}))};
}
function worklog(task, events, running, finished) {
  const parts=conversationFlow(events),plan=conversationPlan(events);
  if(!parts.length&&!plan.steps.length&&!plan.agents.length)return null;
  if(!parts.some(part=>part.kind==="tools")&&(plan.steps.length||plan.agents.length))parts.push({kind:"tools",id:"plan",calls:[]});
  let attachedPlan=false;
  const projected=parts.map(part=>{
    const id=task.id+":"+part.id;
    if(part.kind==="progress")return {...part,id};
    const active=running&&part.calls.some(call=>call.event.value.state==="running");
    const counts=toolGroupCounts(part.calls);
    const title=Object.entries(counts).filter(([,n])=>n).map(([kind,n])=>t("flow."+kind,{n})).join(" · ")||t("plan.title");
    const latest=[...part.calls].reverse().find(call=>call.event.value.state==="running");
    const groupPlan=!attachedPlan?plan:undefined;attachedPlan=true;
    return {kind:"tools",id,title,reveal:state.revealWorklog.get(task.id)||0,current:active&&latest?toolText(latest.event.value,false):"",running:active,plan:groupPlan,
      steps:part.calls.map(call=>{
        const ev=call.event,v=ev.value||{},info=stepInfo(ev);
        const rawOut=v.output_preview||v.output||v.stdout||"";
        const outText=rawOut?String(rawOut).slice(0,1200):"";
        const diffText=v.diff?String(v.diff).slice(0,2400):"";
        const rawPath=v.path||(["repo_read","repo_edit","apply_patch","write_file"].includes(String(v.tool||""))?String(v.target||"").split(":")[0].trim():"");
        return {id:call.id,label:toolText({...v,target:""},v.state!=="running"),target:String(v.target||""),detail:v.state==="failed"?info.detail.replace(errorText(v),"").trim():info.detail,error:v.state==="failed"?errorText(v):"",output:outText||undefined,diff:diffText||undefined,path:rawPath&&!rawPath.includes(" ")?rawPath:undefined,tool:String(v.tool||""),state:v.state==="failed"?"output-error":v.state==="running"?"input-available":"output-available",time:fmtClock(ev.time),duration:v.duration_ms!=null?fmtMs(num(v.duration_ms)):""};
      })};
  });
  const labels={more:t("flow.more",{n:"{n}"}),less:t("flow.less"),command:t("flow.commandDetail"),target:t("flow.target"),failed:t("flow.failed"),plan:t("plan.title"),copy:t("common.copy"),copied:t("common.copied"),copyFailed:t("common.copyFailed"),jumpFailed:t("flow.jumpFailed"),output:t("flow.output"),diff:t("flow.diff"),openFile:t("flow.openFile")};
  return proPresentation("conversation-"+task.id,"conversation-island","mountConversation",{parts:projected,labels,onOpenFile:(filePath)=>openDrawer("files",{focus:filePath})},h("div",{class:"conversation-flow"},projected.map(part=>h("p",{class:"progress-note"},part.message||part.title))));
}

// Diagnostic data stays available in one deliberate advanced entry, not in
// the reading flow or inside every visible tool action.
function runDiagnostics(task, events) {
  const rows=events.filter(ev=>!QUIET.has(ev.type)&&!["token_delta","thinking_delta","context_usage"].includes(ev.type));
  if(!rows.length)return null;
  const rounds=events.reduce((latest,ev)=>Math.max(latest,num(ev.value?.round_seq),ev.type==="task_finished"?num(ev.value?.rounds):0),0);
  const calls=conversationFlow(events).filter(part=>part.kind==="tools").reduce((total,part)=>total+part.calls.length,0);
  const props={title:t("run.details"),summary:t("run.summary",{calls,events:rows.length}),
    current:!TERMINAL.has(statusOf(task))?phaseNow(task,events).text:"",
    metrics:[{id:"rounds",label:t("run.rounds"),value:rounds},{id:"calls",label:t("run.calls"),value:calls},{id:"events",label:t("run.events"),value:rows.length}],
    entries:workSteps(events).map(ev=>{const info=stepInfo(ev);return {id:String(ev.event_id),title:info.title,detail:info.detail,time:fmtClock(ev.time),kind:info.kind};}),
    raw:JSON.stringify(rows.map(ev=>({event_id:ev.event_id,type:ev.type,time:ev.time,value:ev.value})),null,2),
    labels:{events:t("run.eventLog"),raw:t("run.rawEvents"),more:t("run.more",{n:"{n}"}),less:t("run.less"),copy:t("common.copy"),copied:t("common.copied"),copyFailed:t("common.copyFailed")}};
  return proPresentation("diagnostics-"+task.id,"diagnostics-island","mountRunDetails",props,h("span",{class:"muted small"},t("run.details")));

}

// phaseNow 是进行中的任务此刻在做什么、从什么时候开始：按最后一个事件推（规划、执行、审查、下一轮）。
function phaseNow(task, events) {
  const steps = timeline(events);
  const last = steps[steps.length - 1];
  if (!last) return { text: t("run.starting"), since: task.created_at, lastId: null };
  let text = stepInfo(last).now;
  if (last.type === "tool_status" && last.value.state === "running" && last.value.tool === "shell_run"
    && !steps.some((e) => e.type === "tool_status" && e.value.tool === "shell_run" && e.value.state !== "running")) {
    // 这个任务里第一次跑命令：可能要先借一个沙箱环境（冷启动几秒到十几秒），先说一声。
    text += " · " + t("tool.sandboxMaybe");
  }
  if (last.type === "node_finished") {
    // 这一轮的节点都结束了：Reviewer 在审查。
    const stage = [...steps].reverse().find((e) => e.type === "stage_started");
    const nodes = stage && Array.isArray(stage.value.nodes) ? stage.value.nodes.map((n) => (typeof n === "string" ? n : pick(n, "id"))) : [];
    const done = new Set(steps.filter((e) => e.type === "node_finished" && e.event_id > (stage ? stage.event_id : 0)).map((e) => pick(e.value, "node_id")));
    if (nodes.length && nodes.every((n) => done.has(n))) text = t("step.reviewNow");
  } else if (last.type === "verdict") {
    text = t("step.nextRoundNow");
  }
  return { text, since: last.time, lastId: last.event_id };
}

function workingText(steps, elapsed) {
  return t("work.live", { n: steps }) + (elapsed ? " · " + fmtDuration(elapsed) : "");
}

// timeline 是进度事件（不含心跳、问题与结局）；workSteps 是画成步骤的那些：一次工具调用有两个 tool_status（running，然后
// succeeded 或 failed），步骤里只有有了结果的那个，正在跑的那次显示在“此刻”那一行（phaseNow）。
function timeline(events) {
  return events.filter((e) => !QUIET.has(e.type) && e.type !== "task_finished" && e.type !== "human_input_required");
}

function workSteps(events) {
  return timeline(events).filter((e) => !(e.type === "tool_status" && e.value && e.value.state === "running"));
}

// toolText 是一次工具调用给人看的说法：常用的工具各有说法（正在读、读了……），其余的写工具名。
const KNOWN_TOOLS = new Set(["repo_read", "repo_list", "repo_grep", "repo_edit", "shell_run", "web_fetch"]);
function toolText(v, done) {
  const tool = String(v.tool || "");
  const target = String(v.target || "");
  const text = KNOWN_TOOLS.has(tool)
    ? t(`tool.${done ? "done" : "run"}.${tool}`, { target })
    : t(done ? "tool.done" : "tool.run", { tool, target });
  return text.trim();
}

function stepInfo(ev) {
  const v = ev.value || {};
  let ic = "box", kind = "", title = ev.type, detail = "", chips = null, now = "";
  switch (ev.type) {
    case "task_accepted": ic = "check"; kind = "ok"; title = t("step.accepted"); now = t("step.acceptedNow"); break;
    case "round_started":
      ic = "play"; kind = "run"; title = t("step.round", { n: pick(v, "round_seq") ?? "" }); now = t("step.roundNow");
      detail = v.rerun ? t("verdict.replan") : "";
      break;
    case "stage_started": {
      ic = "layers"; kind = "run";
      const goal = goalText(v) || t("step.execute");
      title = t("step.plan", { goal });
      now = t("step.planNow", { goal });
      const exitWhen = exitWhenText(v);
      detail = exitWhen ? t("step.exitWhen", { x: exitWhen }) : "";
      if (v.triage_level) detail = (detail ? detail + "\n" : "") + "Triage: " + v.triage_level;
      const nodes = Array.isArray(v.nodes) ? v.nodes : [];
      chips = nodes.length ? h("div", { class: "step-chips" }, nodes.map((n) => h("span", { class: "chip mono" }, typeof n === "string" ? n : pick(n, "id") || t("step.node")))) : null;
      break;
    }
    case "node_started": {
      const id = pick(v, "node_id") || t("step.node");
      ic = "terminal"; title = t("step.nodeStart", { id }); now = t("step.nodeRunning", { id });
      break;
    }
    case "node_finished": {
      const st = String(pick(v, "status") || "");
      const failed = /fail|denied|error/i.test(st);
      const skipped = st === "skipped"; // 上游没成功而跳过（upstream_failed）：既不是失败，也不算完成
      const id = pick(v, "node_id") || t("step.node");
      ic = failed ? "x" : skipped ? "alert" : "check"; kind = failed ? "err" : skipped ? "warn" : "ok";
      title = t(failed ? "step.nodeFailed" : skipped ? "step.nodeSkipped" : "step.nodeDone", { id });
      now = skipped ? title : t(failed ? "step.nodeFailedNow" : "step.nodeDoneNow", { id });
      detail = [[pick(v, "role"), st && st !== "succeeded" ? st : ""].filter(Boolean).join(" · "), errorText(v)].filter(Boolean).join("\n");
      break;
    }
    case "tool_status": {
      const state = String(v.state || "");
      ic = v.tool === "shell_run" ? "terminal" : v.tool === "repo_edit" ? "compose" : "eye";
      if (state === "running") {
        kind = "run";
        title = toolText(v, false);
        now = title;
      } else {
        kind = state === "failed" ? "err" : "ok";
        title = state === "failed" ? t("tool.failed", { what: toolText(v, false) }) : toolText(v, true);
        const parts = [];
        if (v.duration_ms != null) parts.push(t("tool.took", { dur: fmtMs(num(v.duration_ms)) }));
        // 本机后端几乎不花时间：不到 0.3 秒的不提，免得满屏“启动沙箱用了 0 秒”。
        if (num(v.sandbox_startup_ms) >= 300) parts.push(t("tool.sandboxStarted", { dur: fmtMs(num(v.sandbox_startup_ms)) }));
        detail = [parts.join(" · "), state === "failed" ? errorText(v) : ""].filter(Boolean).join("\n");
        now = t("step.thinkingNow");
      }
      break;
    }
    case "verdict": {
      const key = String(pick(v, "verdict") || "").replace(/^VERDICT_/, "").toLowerCase();
      const [label, k] = VERDICTS[key] || [key || "—", ""];
      ic = "shield"; kind = k === "info" ? "run" : k;
      title = t("step.verdict", { label, key });
      now = t("step.verdictNow", { label });
      detail = reasonText(v);
      break;
    }
    case "decision_retry":
      ic = "refresh"; kind = "warn";
      title = retryTitle(v);
      detail = retryDetail(v);
      break;
  }
  return { ic, kind, title, detail, chips, now: now || title };
}

function step(ev, taskId, enter) {
  const s = stepInfo(ev);
  // 展开了的“原始事件”记在 state 里：鼠标移开、来了新事件整轮重画，都保持展开。
  const key = taskId + ":" + ev.event_id;
  return h("div", { class: `step ${s.kind}` + (enter ? " enter" : "") },
    h("div", { class: "step-icon" }, icon(s.ic, "xs")),
    h("div", { class: "step-main" },
      h("div", { class: "step-title" }, s.title),
      s.detail ? h("div", { class: "step-detail" }, s.detail) : null,
      s.chips,
      h("details", {
        class: "raw", open: state.rawOpen.has(key),
        ontoggle: (e) => {
          const el = e.currentTarget;
          if (el.open) state.rawOpen.add(key); else state.rawOpen.delete(key);
          el.classList.toggle("just-opened", el.open); // 展开那一下的淡入；重画出的新元素不带它，不重放
        },
      }, h("summary", {}, t("step.raw")), h("pre", {}, JSON.stringify(ev.value || {}, null, 2))),
    ),
    h("span", { class: "step-time" }, fmtClock(ev.time)),
  );
}

function deliverableText(result) {
  const d = result.deliverable && result.deliverable.value !== undefined ? result.deliverable.value : result.deliverable;
  if (typeof d === "string") return d;
  if (!d || typeof d !== "object") return "";
  if (result.status === "TASK_STATUS_ABORTED" && Array.isArray(d.not_completed)) return abortText(d);
  const t = pick(d, "answer", "summary", "text", "content", "result", "report", "message");
  if (typeof t === "string") {
    const trimmed = t.trim();
    if (trimmed.startsWith("{")) {
      try {
        const inner = JSON.parse(trimmed);
        const s = pick(inner, "answer", "summary", "text", "content", "result");
        if (typeof s === "string") return s;
      } catch { /* 不是 JSON，原样用 */ }
    }
    return t;
  }
  return objectMarkdown(d);
}

// abort 的交付：部分结果（最近一个成功的交付节点的结果）放在说明后面。
function abortText(d) {
  const partial = d.partial === undefined ? "" : deliverableText({ deliverable: d.partial });
  return abortMarkdown(d) + (partial ? `\n\n### ${t("abort.partial")}\n${partial}` : "");
}

// 结构化的交付（没有 text、answer 这类字段）按字段排成小节，比原样的 JSON 好读。
function objectMarkdown(d) {
  const inlineValue = (v) => (v !== null && typeof v === "object" ? "`" + JSON.stringify(v) + "`" : String(v));
  const out = [];
  for (const [k, v] of Object.entries(d)) {
    out.push(`### ${k.replace(/_/g, " ")}`);
    if (Array.isArray(v)) out.push(v.map((x) => `- ${inlineValue(x)}`).join("\n"));
    else if (v !== null && typeof v === "object") out.push(Object.entries(v).map(([kk, vv]) => `- **${kk}**: ${inlineValue(vv)}`).join("\n"));
    else out.push(String(v));
    out.push("");
  }
  return out.join("\n");
}

function taskCost(t) {
  const d = state.detail.get(t.id);
  return d && d.cost !== undefined ? d.cost : t.cost_usd || 0;
}

// 任务交付的文件（N-18）：结束后取一次（同一个任务不重复取），取到了再重画；过期的标出来、不给链接。
function loadArtifacts(task) {
  const base = sbase();
  if (!base || state.artifacts.has(task.id)) return;
  state.artifacts.set(task.id, { list: null });
  api("GET", base + "/tasks/" + task.id + "/artifacts")
    .then((d) => state.artifacts.set(task.id, { list: (d && d.artifacts) || [] }))
    .catch(() => state.artifacts.set(task.id, { failed: true }))
    .finally(() => renderThread());
}

function artifactItems(task) {
  const a = state.artifacts.get(task.id);
  if (!a) {
    loadArtifacts(task);
    return null;
  }
  if (a.failed) return [h("div", { class: "muted" }, t("artifacts.loadFailed"))];
  if (!a.list || !a.list.length) return null;
  return proPresentation("files-"+task.id,"attachment-island","mountAttachments",{files:a.list,downloadLabel:t("artifacts.download"),expiredLabel:t("artifacts.expired")},a.list.map(f=>h("div",{class:"deliverable"},f.name)));

}

function result(task, r) {
  const text = deliverableText(r);
  const ok = r.status === "TASK_STATUS_DONE";
  const cost = taskCost(task);
  const rounds = r.rounds || task.rounds;
  const finishedAt = state.runs.get(task.id)?.events?.find((e) => e.type === "task_finished")?.time;
  const elapsedMs = finishedAt && task.created_at ? (new Date(finishedAt).getTime() - new Date(task.created_at).getTime()) : 0;
  const n = state.changes ? state.changes.files.length : 0;
  // 交付区先列文件，再给文字（N-18）。
  const files = artifactItems(task);
  return h("div", { class: "col" },
    files ? h("div", { class: "deliverables" }, files) : null,
    text ? richAnswer(text,task.id,false) : null,
    r.error ? h("div", { class: "error-box" }, typeof r.error === "string" ? r.error : pick(r.error, "message") || JSON.stringify(r.error)) : null,
    h("div", { class: "result-foot" },
      statusChip(r.status),
      rounds ? h("span", { class: "chip" }, t("rounds", { n: rounds })) : null,
      elapsedMs >= 1000 ? h("span", { class: "chip" }, fmtDuration(elapsedMs)) : null,
      cost ? h("span", { class: "chip" }, fmtUSD(cost)) : null,
      h("span", { class: "grow" }),
      text ? inlineCopyButton(text, t("common.copy"), { extraClass: "result-copy" }) : null,
      text ? (() => {
        const currentVote = state.answerFeedback.get(task.id) || task.feedback || "";
        const group = h("span", { class: "result-feedback-group" });
        const toggleVote = (vote) => {
          const next = (state.answerFeedback.get(task.id) || task.feedback || "") === vote ? "" : vote;
          task.feedback = next;
          if (next) state.answerFeedback.set(task.id, next);
          else state.answerFeedback.delete(task.id);
          for (const btn of group.querySelectorAll(".result-feedback")) {
            btn.setAttribute("aria-pressed", String(btn.getAttribute("data-feedback") === next));
          }
          window.dispatchEvent(new CustomEvent("coding:answer-feedback", { detail: { taskId: task.id, vote: next } }));
          if (sbase()) api("POST", `${sbase()}/tasks/${task.id}/feedback`, { vote: next }).catch(() => {});
        };
        group.append(
          h("button", { type: "button", class: "btn ghost xs icon-only result-feedback", "data-feedback": "up", "aria-pressed": String(currentVote === "up"), title: t("feedback.up"), "aria-label": t("feedback.up"), onclick: () => toggleVote("up") }, icon("thumbUp", "xs")),
          h("button", { type: "button", class: "btn ghost xs icon-only result-feedback", "data-feedback": "down", "aria-pressed": String(currentVote === "down"), title: t("feedback.down"), "aria-label": t("feedback.down"), onclick: () => toggleVote("down") }, icon("thumbDown", "xs")),
        );
        return group;
      })() : null,
      task.message ? h("button", { type: "button", class: "btn ghost xs result-reuse", title: t("msg.reusePrompt"), onclick: () => setComposer(task.message) }, icon("edit", "xs"), t("msg.reusePrompt")) : null,
      ok && n && task === state.tasks[state.tasks.length - 1] ? h("button", { class: "btn ghost xs", onclick: () => openDrawer("changes") }, icon("diff", "xs"), t("changes.review")) : null,
    ),
  );
}

// ---------------------------------------------------------------- 事件流

function closeStreams() {
  for (const run of state.runs.values()) if (run.es) run.es.close();
}

// toEvent 把事件流的一条 data（或会话快照里的一条事件，格式相同）变成 run.events 里的一项。
function toEvent(data, msgType = "message", lastEventId = 0) {
  const id = Number(data.event_id || lastEventId || 0);
  const type = msgType === "message" ? String(data.type || "").replace(/^TASK_EVENT_TYPE_/, "").toLowerCase() : msgType;
  return { event_id: id, type, time: data.emitted_at, value: (data.payload && data.payload.value) || {} };
}

// loadRun 接上一个任务的事件。seed 是会话快照里这个任务的一份（WEB-SNAP）：{ events, cursor }。快照里的事件先画出来；
// 已经结束的不再开事件流，没结束的从 cursor 续传（事件流地址带 last_event_id）。没有 seed 时从头回放。
function loadRun(t, force = false, seed = null) {
  if (state.runs.has(t.id) && !force) return state.runs.get(t.id).promise;
  const previous=state.runs.get(t.id);
  if(force)previous?.es?.close();
  const base = sbase();
  const run = { events: [], done: false, es: null, drafts: previous?.drafts };
  state.runs.set(t.id, run);
  const seen = run.seen = new Set();
  for (const data of (seed && seed.events) || []) {
    const ev = toEvent(data);
    if (ev.event_id && seen.has(ev.event_id)) continue;
    if (ev.event_id) seen.add(ev.event_id);
    run.events.push(ev);
    if (ev.type === "task_finished") {
      t.status = ev.value.status || t.status;
      if (!state.closed.has(t.id)) state.open.delete(t.id);
      guidanceTaskFinished(t);
      run.done = true;
    } else if (ev.type === "guidance_updated") {
      guidanceEvent(t, ev.value);
    }
  }
  if (seed) {
    scheduleTurn(t.id);
    scheduleChrome();
  }
  if (run.done) {
    run.promise = Promise.resolve();
    return run.promise;
  }
  run.promise = new Promise((resolve) => {
    const cursor = seed && seed.cursor ? `?last_event_id=${seed.cursor}` : "";
    historyTraffic.requests++;
    const es = new EventSource(`${base}/tasks/${t.id}/events${cursor}`);
    run.es = es;
    let timer = null;
    const finish = () => { es.close(); run.done = true; clearTimeout(timer); resolve(); };
    run.finish=finish;
    const onEvent = (msg) => {
      if (sbase() !== base) return finish();
      if (msg.type === "resnapshot_required") {
        // 游标过期（N-19）：中间的事件已经过了保留期，重新取快照。
        es.close();
        clearTimeout(timer);
        resolve();
        resnapshot(base);
        return;
      }
      let data;
      try { data = JSON.parse(msg.data); } catch { return; }
      const notifyUnread = () => {
        if (!state.scrollAutoFollow && ui.scroll && ui.scroll.scrollHeight - ui.scroll.scrollTop - ui.scroll.clientHeight > 80) {
          ui.composerModel?.update({ hasNewOutput: true });
        }
      };
      if (msg.type === "token_delta" || msg.type === "thinking_delta") {
        // 逐字增量（DELTA）没有 id：lastEventId 还是上一条持久事件的，不能拿来去重；不进 run.events，只拼草稿。
        if (!run.done) draftDelta(run, msg.type, (data.payload && data.payload.value) || {});
        if (msg.type === "token_delta" && !run.done) notifyUnread();
        scheduleTurn(t.id);
        return;
      }
      const ev = toEvent(data, msg.type, msg.lastEventId);
      const id = ev.event_id;
      if (id && seen.has(id)) return;
      if (id) seen.add(id);
      const type = ev.type;
      run.events.push(ev);
      if(type==="tool_status"&&ev.value.state==="running")run.drafts?.delete(draftNodeKey(run,ev.value));
      const replaying = TERMINAL.has(t.status) && !run.live;
      if (!replaying && !QUIET.has(type)) notifyUnread();
      if (type === "task_finished") {
        t.status = ev.value.status || t.status;
        if (!state.closed.has(t.id)) state.open.delete(t.id);
        guidanceTaskFinished(t);
        run.drafts = null;
        finish();
        if (!replaying) afterFinish(t);
      } else if (type === "node_finished" && !replaying) {
        throttledChanges();
      } else if (type === "guidance_updated") {
        guidanceEvent(t, ev.value);
      } else if (type === "task_message_edited" && !replaying) {
        queuedEdited(t, ev.value);
      } else if ((type === "verdict" || type === "round_started") && !replaying) {
        // 各轮的重要输出在 Task State 里（右栏“输出”）。
        loadDetail(t);
      }
      scheduleTurn(t.id);
      scheduleChrome();
    };
    run.live = !TERMINAL.has(t.status);
    for (const name of EVENT_TYPES) es.addEventListener(name, onEvent);
    es.onmessage = onEvent;
    es.onerror = () => {
      // 结束了的任务流关掉后浏览器会重连；已经拿到 task_finished 就不再连。
      if (run.done) es.close();
    };
    if (TERMINAL.has(t.status)) timer = setTimeout(finish, 15000);
  });
  return run.promise;
}

const pendingTurns = new Set();
function scheduleTurn(id) {
  if (pendingTurns.has(id)) return;
  pendingTurns.add(id);
  requestAnimationFrame(() => { pendingTurns.delete(id); renderTurn(id); });
}

// paintFromSnapshot 用会话快照（WEB-SNAP，Runtime 的 N-19）画首屏：快照里有的任务带着它的事件与游标接上，没有的进行中任务从头接；
// 取不到快照（老的 Runtime 没有这个端点）时返回 false，由调用方照旧逐个回放。
async function paintFromSnapshot(base) {
  const view = state.runs;
  let snap;
  historyTraffic.requests++;
  try { snap = await api("GET", base + "/snapshot"); } catch { /* fall back if the view is still active */ }
  if (sbase() !== base || state.runs !== view) return true;
  if (!snap || !Array.isArray(snap.tasks)) return false;
  const byId = new Map(snap.tasks.map((s) => [s.task_id, s]));
  const truncated=[],through=new Map();
  for (const t of state.tasks.slice(-REPLAY_LIMIT)) {
    const s = byId.get(t.id);
    if (s) {
      const events = (s.events || []).slice();
      if (s.plan && !events.some((e) => e.event_id === s.plan.event_id)) events.unshift(s.plan);
      events.sort((a, b) => Number(a.event_id || 0) - Number(b.event_id || 0));
      loadRun(t, true, { events, cursor: Number(s.last_event_id) || 0 });
      if(s.events_truncated){truncated.push(t);through.set(t.id,Number(s.last_event_id)||0);}
    } else if (!TERMINAL.has(t.status)) {
      loadRun(t, true);
    }
  }
  if(truncated.length){
    const left=await paintFromEvents(base,truncated,{merge:true,through});
    if(sbase()!==base || state.runs!==view)return true;
    // Older servers without paged history can still replay the persisted stream.
    for(const task of left||truncated)loadRun(task,true);
  }
  return true;
}

let recoveringView = null;
async function resnapshot(base) {
  // resetSessionState creates a new run map even when returning to the same URL.
  const view = state.runs;
  if (recoveringView === view || sbase() !== base) return;
  recoveringView = view;
  try {
    closeStreams();
    if (await paintFromSnapshot(base) || state.runs !== view || sbase() !== base) return;
    const recent = state.tasks.slice(-REPLAY_LIMIT);
    const remaining = await paintFromEvents(base, recent);
    if (state.runs !== view || sbase() !== base) return;
    for (const task of remaining ?? recent) loadRun(task, true);
  } finally {
    if (recoveringView === view) recoveringView = null;
  }
}

// PERF-00（Runtime 的 workspace-read 文档第 2 节）：打开会话时取历史的请求数（取快照、开事件流）。replayTasks 量这一段的耗时
// 与请求数，画完报给 coding-web 记成指标；只是计量，不改加载的方式。
const historyTraffic = { requests: 0 };

async function replayTasks() {
  const base = sbase();
  const view = state.runs;
  const started = performance.now();
  const before = historyTraffic.requests;
  const fromSnapshot = await paintFromSnapshot(base);
  if (sbase() !== base || state.runs !== view) return;
  if (fromSnapshot) return reportHistoryLoad(base, "snapshot", started, before);
  const recent = state.tasks.slice(-REPLAY_LIMIT);
  // 取不到快照时先批量取事件（HIST-01）；Runtime 给不了的任务（或整个端点用不了时全部）才逐个回放。
  const left = await paintFromEvents(base, recent);
  if (sbase() !== base || state.runs !== view) return;
  const replay = left || recent;
  // 先接上进行中的（实时），再从最新的往前一个一个重放已结束的（浏览器对同一主机的连接数有限）：打开会话先看到最后的对话，
  // 更早的在上面陆续补上；停在底部时 renderTurn 一直跟到底。
  for (const t of replay) if (!TERMINAL.has(t.status)) loadRun(t);
  for (const t of replay.slice().reverse()) {
    if (sbase() !== base || state.runs !== view) return;
    if (TERMINAL.has(t.status)) await loadRun(t);
  }
  if (state.runs === view) reportHistoryLoad(base, left ? "events" : "replay", started, before);
}

// paintFromEvents 用批量取的事件（HIST-01，Runtime 的 ListSessionEvents）画历史：每个任务从头取，有 more 的拿 next_after_event_id
// 接着取；取全了的任务带着事件与游标接上（结束的不再开事件流，没结束的从游标续传）。返回 Runtime 给不了、要逐个回放的任务
// （不存在、events_unavailable、没取完）；第一次就取不到（老的 Runtime 或 coding-web）时返回 null，由调用方全部逐个回放。
async function paintFromEvents(base, recent, {merge=false,through=null}={}) {
  if (!recent.length) return [];
  const view = state.runs;
  const cursors = new Map(recent.map((t) => [t.id, 0]));
  const events = new Map(recent.map((t) => [t.id, []]));
  const done = new Map();
  for (let round = 0; cursors.size && (through || round < 50); round++) {
    let page = null;
    historyTraffic.requests++;
    try {
      page = await api("POST", base + "/events", { cursors: [...cursors].map(([task_id, after_event_id]) => ({ task_id, after_event_id })) });
    } catch { /* 下面按取不到处理 */ }
    if (state.runs !== view || sbase() !== base) return [];
    if (!page || !Array.isArray(page.tasks)) {
      if (!round) return null;
      break; // 翻页中途取不到：没取完的逐个回放
    }
    const byId = new Map(page.tasks.map((x) => [x.task_id, x]));
    for (const id of [...cursors.keys()]) {
      const x = byId.get(id);
      if (!x || !x.found || x.events_unavailable) {
        cursors.delete(id);
        continue;
      }
      events.get(id).push(...(x.events || []));
      const next = Number(x.next_after_event_id) || 0;
      const target=through?.get(id),reached=target!=null&&next>=target;
      if (x.more && next > cursors.get(id) && !reached) cursors.set(id, next);
      else if((!x.more||reached)&&(target==null||reached)) {
        cursors.delete(id);
        done.set(id, next);
      }else cursors.delete(id); // A stalled/incomplete page is a replay fallback, not complete history.
    }
  }
  const left = [];
  for (const t of recent) {
    if (done.has(t.id)) {
      const run=merge&&state.runs.get(t.id);
      if(run){
        // Keep the live stream and draft while backfilling older persisted events.
        // Events arriving during pagination win and share the SSE dedupe set.
        const all=new Map(events.get(t.id).map(data=>{const ev=toEvent(data);return [ev.event_id,ev];}));
        for(const ev of run.events)all.set(ev.event_id,ev);
        run.events=[...all.values()].sort((a,b)=>a.event_id-b.event_id);
        for(const id of all.keys())if(id)run.seen.add(id);
        const finished=run.events.find(ev=>ev.type==="task_finished");
        if(finished){
          const newlyFinished=!run.done;
          t.status=finished.value.status||t.status;run.drafts=null;run.finish?.();run.done=true;
          if(newlyFinished){guidanceTaskFinished(t);afterFinish(t);}
        }
        scheduleTurn(t.id);scheduleChrome();
      }else loadRun(t, true, { events: events.get(t.id), cursor: done.get(t.id) });
    }
    else left.push(t);
  }
  return left;
}

// reportHistoryLoad 报一次历史加载的耗时与请求数；中途换了会话不报，报不上不影响页面。
function reportHistoryLoad(base, mode, started, before) {
  if (sbase() !== base) return;
  const report = { mode, duration_ms: Math.round(performance.now() - started), requests: historyTraffic.requests - before };
  api("POST", "/api/metrics/history-load", report).catch(() => { /* 只是计量 */ });
}

function afterFinish(t) {
  loadChanges();
  loadEnv();
  loadDetail(t);
  loadActive();
  refreshTasks();
  const next = currentTask();
  if (next) loadDetail(next);
}

// cancelTask 停止一个任务；base 是它所在会话的接口前缀，默认当前会话。
async function cancelTask(taskId, base = sbase()) {
  if (!base || !(await askConfirm({ title: t("common.stop"), message: t("task.stopConfirm") }))) return;
  try {
    await api("POST", `${base}/tasks/${taskId}/cancel`);
    toast(t("task.stopRequested"));
    loadActive();
  } catch (ex) { report(ex); }
}

// ---------------------------------------------------------------- 数据

async function loadChanges() {
  const base = sbase();
  if (!base) return;
  try {
    const selected = state.repoName;
    if (isMulti() && !selected) { state.changes = { files: [], diff: "" }; scheduleChrome(); return; }
    const c = await api("GET", gitURL("changes"));
    if (sbase() === base && state.repoName === selected) { state.changes = c; scheduleChrome(); }
  } catch { /* 下次再取 */ }
}

// 任务运行中按节点完成刷新改动，最多每 15 秒一次（读改动会动 git 的 index，别和 Agent 的命令抢）。
let lastChanges = 0;
function throttledChanges() {
  if (Date.now() - lastChanges < 15000) return;
  lastChanges = Date.now();
  loadChanges();
}

async function loadEnv() {
  const base = sbase();
  if (!base) return;
  try {
    const e = await api("GET", `${base}/env`);
    if (sbase() === base) { state.env = e; scheduleChrome(); }
  } catch { /* 下次再取 */ }
}

async function loadActive() {
  entryUI.refreshIndex();
  try {
    state.active = await api("GET", "/api/tasks/active");
    renderSide();
    scheduleChrome();
  } catch { /* 下次再取 */ }
}

async function loadDetail(t) {
  const base = sbase();
  if (!base) return;
  try {
    const data = await api("GET", `${base}/tasks/${t.id}`);
    if (sbase() !== base) return;
    const rt = data.runtime || {};
    const ts = rt.taskState && rt.taskState.value ? rt.taskState.value : null;
    const rounds = ts && Array.isArray(ts.rounds) ? ts.rounds : [];
    state.detail.set(t.id, {
      state: ts,
      usage: rt.usage || null,
      roundSeq: rt.roundSeq || 0,
      cost: rounds.length ? rounds.reduce((s, r) => s + num(r.cost_usd), 0) : undefined,
    });
    // 刷新页面后的纠偏：事件里没有文字，文字在 Task State。
    for (const g of (ts && Array.isArray(ts.guidance) ? ts.guidance : [])) {
      const list = guidanceOf(t.id);
      const item = list.find((x) => x.id === g.guidance_id);
      if (item) {
        if (!item.text) item.text = g.text;
      } else {
        list.push({ id: g.guidance_id, text: g.text, mode: g.mode, state: g.state });
      }
    }
    const rec = state.tasks.find((x) => x.id === t.id);
    if (rec && data.task) Object.assign(rec, data.task, { status: TERMINAL.has(rec.status) ? rec.status : data.task.status });
    scheduleChrome();
  } catch { /* 下次再取 */ }
}

async function refreshTasks() {
  const base = sbase();
  if (!base) return;
  try {
    const list = await api("GET", `${base}/tasks`);
    if (sbase() !== base) return;
    const byId = new Map(list.map((t) => [t.id, t]));
    for (const t of state.tasks) {
      const n = byId.get(t.id);
      if (n) Object.assign(t, n, { status: TERMINAL.has(t.status) && !TERMINAL.has(n.status) ? t.status : n.status });
    }
    scheduleChrome();
  } catch { /* 下次再取 */ }
}

// User sources are staged per account + conversation. File bytes never enter
// localStorage; a task only receives server-issued IDs from this session.
const MAX_UPLOAD_FILES=10;
const DEFAULT_SOURCE_POLICY={max_file_bytes:10*1024*1024,max_task_files:10,max_task_bytes:100*1024*1024};
function sourcePolicy(){return state.sourcePolicies.get(sbase()||projectSourcePolicyBase())||DEFAULT_SOURCE_POLICY;}
function projectSourcePolicyBase(){return state.project?`/api/projects/${state.project.id}`:"";}
function sourceBytes(item){return item.source?.size_bytes??item.file?.size??0;}
function selectedSourceBytes(items){const seen=new Set();return items.reduce((n,item)=>{const key=item.source?.id;if(key&&seen.has(key))return n;if(key)seen.add(key);return n+sourceBytes(item);},0);}
async function loadSourcePolicy(base=sbase()||projectSourcePolicyBase()){
 if(!base)return;const owner=uploadOwner(),generation=sourceGeneration;
 try{const policy=await api("GET",base+"/sources/capabilities");
 if(owner!==uploadOwner()||generation!==sourceGeneration)return;
 if(policy&&Number.isSafeInteger(policy.max_file_bytes)&&policy.max_file_bytes>0&&policy.max_file_bytes<=50*1024*1024&&policy.max_task_files===10&&Number.isSafeInteger(policy.max_task_bytes)&&policy.max_task_bytes>0&&policy.max_task_bytes<=200*1024*1024){state.sourcePolicies.set(base,policy);if((sbase()||projectSourcePolicyBase())===base)refreshUploadUI();}
 }catch{/* Old servers retain the conservative upload limit. */}
}
let sourceGeneration=0;
const uploadOwner=()=>`${state.me?.tenant}/${state.me?.user}`;
function uploadItems(key=personalChoiceKey()) {return state.uploadDrafts.get(key)||[];}
function uploadAllowed() {return !!state.project&&!state.sending&&!["running","waiting"].includes(phase().mode);}
function clearUploadDrafts() {
  sourceGeneration++;state.sending=false;state.pending=null;
  taskSettingsGeneration++;taskSettingsSave=null;pendingSettingsSubmissions.clear();
  for(const items of state.uploadDrafts.values())for(const item of items){item.controller?.abort();if(item.preview)URL.revokeObjectURL(item.preview);}
  state.uploadDrafts.clear();state.collectionDrafts.clear();state.sourceLists.clear();state.sourcePolicies.clear();state.composerDrafts.clear();
}
function refreshUploadUI() {
  const items=uploadItems();
  ui.composerModel?.update({collectionLabel:state.collectionDrafts.get(personalChoiceKey())?.label||"",attachments:items.map(item=>({id:item.id,name:item.source?.name||item.file.name,size_bytes:item.source?.size_bytes??item.file.size,mime_type:item.source?.mime_type||item.file?.type,preview_url:item.preview||item.source?.preview_url,status:item.status,error:item.error||"",version_label:item.fixedVersion?(item.source?.version_label||item.source?.version_id?.slice(-8)):undefined})),canAttach:uploadAllowed(),
    uploadLabels:{add:t("sources.add",{m:Math.floor(sourcePolicy().max_file_bytes/1024/1024)}),remove:t("sources.remove"),retry:t("common.retry"),uploading:t("sources.uploading"),ready:t("sources.ready"),pending:t("sources.pending"),drop:t("sources.drop"),unavailable:t("sources.afterTask")}});
  refreshSend();renderStatus();
}
async function loadSources(base=sbase(),force=false) {
  if(!base)return;
  void loadSourcePolicy(base);
  const owner=`${state.me?.tenant}/${state.me?.user}`;
  const cache=state.sourceLists.get(base)||{list:[],loading:false,error:""};
  if(cache.loading){if(force)cache.reload=true;return;}
  const initial=new Map(cache.list.map(source=>[source.id,source]));
  cache.loading=true;cache.error="";state.sourceLists.set(base,cache);
  if(sbase()===base)renderStatus();
  try {const data=await api("GET",base+"/sources");if(owner!==`${state.me?.tenant}/${state.me?.user}`)return;const arrived=cache.list.filter(source=>!initial.has(source.id)||initial.get(source.id)!==source);cache.list=[...new Map([...(Array.isArray(data?.sources)?data.sources:[]),...arrived].map(source=>[source.id,source])).values()];}
  catch(error){cache.error=error.message;}
  finally {cache.loading=false;if(sbase()===base){renderStatus();renderThread();}if(cache.reload){cache.reload=false;void loadSources(base);}}
}
function sourceByID(id) {return state.sourceLists.get(sbase())?.list.find(source=>source.id===id||source.alias_ids?.includes(id));}
function openSource(source) {void openFileWorkbench(source?.id,source?.version_id);}
async function openFileWorkbench(sourceID,initialVersionID) {
  const base=sbase();if(!base)return;
  const dialog=h("dialog",{class:"file-workbench-dialog"});const host=h("div",{class:"pro-chat file-workbench-host"});dialog.append(host);document.getElementById("app").append(dialog);
  let handle;const close=()=>{handle?.unmount();dialog.close();dialog.remove();};dialog.addEventListener("cancel",event=>{event.preventDefault();close();});
  dialog.showModal();host.textContent=t("sources.panel.loading");
  try {chatComponentsPromise ||= import("./chat-ui.js");const module=await chatComponentsPromise;if(!dialog.isConnected)return;
    handle=module.mountFileWorkbench(host,{base,sources:state.sourceLists.get(base)?.list||[],initialSourceID:sourceID,initialVersionID,
      onClose:close,onUse:source=>{if(sbase()!==base)return;const cache=state.sourceLists.get(base)||{list:[],loading:false,error:""};if(!cache.list.some(item=>item.id===source.id||item.file_id===source.file_id)){cache.list.push(source);state.sourceLists.set(base,cache);}close();useSource(source);},onUseCollection:collection=>{if(sbase()!==base)return;if(!uploadAllowed()){toast(t("sources.afterTask"));return;}state.collectionDrafts.set(personalChoiceKey(),{id:collection.id,label:(document.documentElement.lang.startsWith("zh")?"知识集合 · ":"Knowledge collection · ")+(collection.roots?.length||0)+(document.documentElement.lang.startsWith("zh")?" 份资料":" sources")});close();refreshUploadUI();},onChanged:()=>{void loadSources(base,true);}});
  } catch(error){close();report(error);}
}

function chooseSourceFiles() {if(uploadAllowed())document.querySelector('.composer-file-input')?.click();else toast(t("sources.afterTask"));}
async function uploadOne(item,key,base,owner=uploadOwner(),generation=sourceGeneration) {
  const valid=()=>owner===uploadOwner()&&generation===sourceGeneration;
  if(!valid())throw new DOMException('Upload cancelled','AbortError');
  if(item.source)return item.source;
  if(item.promise)return item.promise;
  item.controller=new AbortController();
  item.status="uploading";item.error="";refreshUploadUI();
  item.promise=(async()=>{
    const form=new FormData();form.append("file",item.file);
    try {
      const data=await api("POST",base+"/sources",form,item.controller.signal);
      if(!valid())throw new DOMException("Upload cancelled","AbortError");
      if(!data?.source?.id)throw Error(t("sources.invalidResponse"));
      item.source=data.source;item.status="ready";
      if(!state.me||!key.startsWith(`${state.me.tenant}/${state.me.user}/`))return data.source;
      const cache=state.sourceLists.get(base)||{list:[],loading:false,error:""};
      if(!cache.list.some(source=>source.id===data.source.id))cache.list.push(data.source);
      state.sourceLists.set(base,cache);
      return data.source;
    }catch(error){item.status="error";item.error=error.message;throw error;}
    finally {item.promise=null;item.controller=null;if(valid()&&personalChoiceKey()===key)refreshUploadUI();}
  })();
  return item.promise;
}
function addSourceFiles(files) {
  if(!uploadAllowed()){toast(t("sources.afterTask"));return;}
  const key=personalChoiceKey(),items=uploadItems(key),base=sbase();
  for(const file of files){
    if(items.length>=MAX_UPLOAD_FILES){toast(t("sources.limitCount"),true);break;}
    if(file.size>sourcePolicy().max_file_bytes){toast(t("sources.limitSize",{name:file.name,m:Math.floor(sourcePolicy().max_file_bytes/1024/1024)}),true);continue;}
    if(selectedSourceBytes(items)+file.size>sourcePolicy().max_task_bytes){toast(t("sources.limitTotal",{m:Math.floor(sourcePolicy().max_task_bytes/1024/1024)}),true);continue;}
    const item={id:crypto.randomUUID(),file,status:"pending",source:null,error:"",preview:/^image\/(png|jpeg|gif|webp)$/.test(file.type)?URL.createObjectURL(file):""};
    items.push(item);
  }
  state.uploadDrafts.set(key,items);refreshUploadUI();
  if(base)for(const item of items)if(item.status==="pending")void uploadOne(item,key,base).catch(()=>{});
}
function useSource(source) {
  if(!uploadAllowed()){toast(t("sources.afterTask"));return;}
  if(!sourceByID(source.id))return;
  const key=personalChoiceKey(),items=uploadItems(key);
  const existing=items.find(item=>item.source?.id===source.id);
  if(existing){if(source.selected_version){if(selectedSourceBytes(items.filter(item=>item!==existing))+source.size_bytes>sourcePolicy().max_task_bytes){toast(t("sources.limitTotal",{m:Math.floor(sourcePolicy().max_task_bytes/1024/1024)}),true);return;}existing.source=source;existing.fixedVersion=true;state.uploadDrafts.set(key,items);refreshUploadUI();ui.input?.focus();}return;}
  if(items.length>=MAX_UPLOAD_FILES){toast(t("sources.limitCount"),true);return;}
  if(selectedSourceBytes(items)+source.size_bytes>sourcePolicy().max_task_bytes){toast(t("sources.limitTotal",{m:Math.floor(sourcePolicy().max_task_bytes/1024/1024)}),true);return;}
  items.push({id:crypto.randomUUID(),file:null,source,fixedVersion:!!source.selected_version,status:"ready",preview:"",error:""});
  state.uploadDrafts.set(key,items);refreshUploadUI();ui.input?.focus();
}
function removeUpload(id) {
  if(state.sending)return;
  const key=personalChoiceKey(),items=uploadItems(key),item=items.find(item=>item.id===id);
  if(item?.status==="uploading")return;
  if(item?.preview)URL.revokeObjectURL(item.preview);
  state.uploadDrafts.set(key,items.filter(item=>item.id!==id));refreshUploadUI();
}
function retryUpload(id) {const key=personalChoiceKey(),item=uploadItems(key).find(item=>item.id===id);if(item&&sbase()&&!state.sending)void uploadOne(item,key,sbase()).catch(()=>{});}
function taskSourceAttachments(task) {
  const sources=(task.source_ids||[]).map(id=>{const s=sourceByID(id);return s?{...s,version_id:task.source_versions?.[id]||s.version_id}:null;}).filter(Boolean);
  return sources.length?h("div",{class:"task-source-attachments"},sources.map(source=>h("button",{class:"task-source-link",title:source.name,onclick:()=>openSource(source)},icon("file","xs"),h("span",{},source.name)))):null;
}

// ---------------------------------------------------------------- 输入框

// 单一输入面板：上层文字，底部内置模型、任务设置、用量与发送；审批沿用独立控件。
let composerInstance=0;
function dock() {
  ui.next = h("div", { class: "next-steps" });
  ui.cStatus = h("div", { class: "hidden" });
  ui.cAsk = h("div", { class: "hidden" });
  ui.cRight = h("div", { class: "c-right" });
  ui.cOpts = h("div", { class: "hidden" });
  ui.input = h("textarea", { class: "c-input", rows: 1, id: "composer", "aria-label": t("composer.aria"), "aria-describedby": "composer-help" });
  ui.input.addEventListener("input", () => { autosize(); refreshSend(); });
  ui.input.addEventListener("keydown", onComposerKey);
  ui.cHelp = h("span", {class:"composer-help",id:"composer-help"});
  ui.tools = h("div", { class: "c-tools" });
  ui.composer = h("div", { class: "composer" }, ui.cStatus, ui.cAsk, h("div", { class: "c-row" }, ui.input), ui.cOpts,
    h("div",{class:"composer-toolbar"},h("div",{class:"composer-toolbar-controls"},ui.tools),ui.cRight), ui.cHelp);
  ui.barKey = "";
  let snapshot={mode:"empty",placeholder:"",shortcuts:"",disabled:true,label:t("composer.aria"),sendLabel:t("composer.sendTitle"),menuLabel:t("composer.queueTitle"),hasNewOutput:false,newOutputLabel:t("scroll.newOutput"),scrollToBottomLabel:t("scroll.toBottom")};
  const listeners=new Set();
  const model={id:++composerInstance,mounted:false,getSnapshot:()=>snapshot,subscribe:(listener)=>{listeners.add(listener);return()=>listeners.delete(listener);},
    update:(patch)=>{const next={...snapshot,...patch};if(Object.keys(next).every(key=>next[key]===snapshot[key]))return;snapshot=next;for(const listener of listeners)listener();}};
  ui.composerModel=model;
  const props={model,input:ui.input,slots:{status:ui.cStatus,ask:ui.cAsk,options:ui.cOpts,help:ui.cHelp,tools:ui.tools},
    bind:(input,body,right,send)=>{if(ui.composerModel!==model)return;model.mounted=true;ui.input=input;ui.composer=body;ui.cRight=right;ui.send=send;autosize();updateComposer(true);},
    onInput:()=>{autosize();refreshSend();},onKeyDown:onComposerKey,onFiles:addSourceFiles,onRemoveUpload:removeUpload,onRetryUpload:retryUpload,onRemoveCollection:()=>{state.collectionDrafts.delete(personalChoiceKey());refreshUploadUI();},
    onSend:()=>{const current=phase();if(current.mode==="running")steer(current.current,"next_step");else submit();},
    onMenu:(anchor)=>{const current=phase();openPop(anchor,(close)=>sendMenu(current,close));},
    onSlashCommand:(cmdId)=>{
      if(cmdId==="/new")createSession();
      else if(cmdId==="/files")openDrawer("files");
      else if(cmdId==="/changes")openDrawer("changes");
      else if(cmdId==="/history")openDrawer("history");
      else if(cmdId==="/settings"){state.view="settings";location.hash="#/settings";render();}
    },
    onScrollToBottom:()=>{state.scrollAutoFollow=true;ui.composerModel?.update({hasNewOutput:false});}};
  const surface=proPresentation("composer", "composer-island", "mountComposer", props,ui.composer);
  return h("div", { class: "dock" }, h("div", { class: "dock-inner" }, ui.next, surface));
}

function autosize() {
  if (!ui.input) return;
  ui.input.style.height = "auto";
  ui.input.style.height = Math.min(ui.input.scrollHeight, 260) + "px";
}

function refreshSend() {
  const items=uploadItems();
  const disabled=(!ui.input?.value.trim()&&!items.length)||state.sending||items.some(item=>["uploading","error"].includes(item.status));
  ui.composerModel?.update({disabled});
  if (!ui.composerModel?.mounted && ui.send) ui.send.disabled=disabled;
}

function onComposerKey(e) {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  const ph = phase();
  const urgent = e.ctrlKey || e.metaKey;
  if (ph.mode === "waiting" && !urgent) {
    // 等确认时 Enter 在有补充说明、且有“带说明重新规划”这样的选项时是回答它；否则是纠偏（继续等，回复后带上）。
    const guided = ph.ask.options.find((o) => /guidance|replan/i.test(o.id));
    if (guided && ui.input.value.trim()) reply(ph.current, ph.ask, guided.id);
    else steer(ph.current, "next_step");
    return;
  }
  if (ph.mode === "running" || ph.mode === "waiting") {
    // 运行中：Enter 纠偏（下一个检查点生效），Ctrl+Enter 立刻打断；排队（下一个任务）在发送按钮旁的菜单里。
    steer(ph.current, urgent ? "interrupt" : "next_step");
    return;
  }
  submit();
}

// ---------------------------------------------------------------- 纠偏、立刻打断、撤回与修改

function guidanceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "g" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function guidanceOf(taskId) {
  if (!state.guidance.has(taskId)) state.guidance.set(taskId, []);
  return state.guidance.get(taskId);
}

function redrawGuidance(taskId) {
  scheduleTurn(taskId);
  scheduleChrome();
}

async function steer(task, mode) {
  const text = ui.input.value.trim();
  if (!text) return;
  const item = { id: guidanceId(), text, mode, state: "sending" };
  guidanceOf(task.id).push(item);
  ui.input.value = "";
  state.composerDrafts.delete(personalChoiceKey());
  autosize();
  refreshSend();
  redrawGuidance(task.id);
  try {
    await api("POST", `${sbase()}/tasks/${task.id}/guidance`, { guidance_id: item.id, text, mode });
  } catch (ex) {
    // 任务刚好结束或还没开始：这条没有发出去，提示可以作为新任务发送。
    item.state = "not_applied";
    redrawGuidance(task.id);
    report(ex);
  }
}

// 事件里没有文字：刷新页面后的纠偏，文字从 Task State 补（loadDetail）。
function guidanceEvent(task, v) {
  const id = pick(v, "guidance_id");
  const list = guidanceOf(task.id);
  let item = list.find((g) => g.id === id);
  if (!item) {
    if (v.state === "rejected" || v.state === "retracted") return;
    item = { id, text: "", mode: v.mode || "next_step", state: v.state };
    list.push(item);
  }
  switch (v.state) {
    case "pending":
      if (item.state !== "applied") item.state = "pending";
      item.reason = v.reason_code || "";
      break;
    case "applied":
      item.state = "applied";
      item.reason = "";
      item.editing = false;
      break;
    case "retracted":
      list.splice(list.indexOf(item), 1);
      break;
    case "rejected":
      guidanceRejected(item, list, v.reason_code || "");
      break;
  }
  redrawGuidance(task.id);
}

function guidanceRejected(item, list, reason) {
  if (reason === "already_applied") {
    item.state = "applied";
    item.editing = false;
    toast(t("guidance.rejected.already_applied"), true);
  } else if (reason === "not_found") {
    list.splice(list.indexOf(item), 1);
    toast(t("guidance.rejected.not_found"), true);
  } else if (reason === "task_finished") {
    item.state = "not_applied";
  } else {
    item.state = "not_applied";
    toast(t("guidance.rejected.too_many_pending"), true);
  }
}

// 任务结束时还没生效的：提示可以作为新任务发送。
function guidanceTaskFinished(task) {
  for (const g of guidanceOf(task.id)) {
    if (g.state === "sending" || g.state === "pending") {
      g.state = "not_applied";
      g.editing = false;
    }
  }
}

async function retractGuidance(task, item) {
  try {
    await api("POST", `${sbase()}/tasks/${task.id}/guidance/${item.id}/retract`);
  } catch (ex) { report(ex); }
}

async function saveGuidanceEdit(task, item, text) {
  if (!text || text === item.text) {
    item.editing = false;
    return redrawGuidance(task.id);
  }
  item.editing = false;
  item.text = text;
  redrawGuidance(task.id);
  try {
    await api("POST", `${sbase()}/tasks/${task.id}/guidance/${item.id}/edit`, { text });
  } catch (ex) { report(ex); }
}

function inlineEditor(wrapClass, value, onInput, onSave, onCancel) {
  const area = h("textarea", { class: "c-input", rows: 2, value });
  area.addEventListener("input", () => onInput(area.value));
  area.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSave(area.value.trim());
    } else if (e.key === "Escape") {
      e.stopPropagation();
      onCancel();
    }
  });
  requestAnimationFrame(() => { if (area.isConnected) area.focus(); });
  return h("div", { class: wrapClass }, area);
}

function guidanceList(task) {
  const items = (state.guidance.get(task.id) || []).filter((g) => g.text);
  if (!items.length) return null;
  return h("div", { class: "guidance-list" }, items.map((g) => guidanceItem(task, g)));
}

function guidanceItem(task, g) {
  const open = g.state === "sending" || g.state === "pending";
  const changeable = open && g.mode === "next_step";
  const label = g.mode === "interrupt" ? t("composer.interrupt") : t("composer.steer");
  return h("div", { class: "guidance-item" + (g.state === "applied" ? " applied" : "") + (g.state === "not_applied" ? " missed" : ""), "data-guidance-id": g.id, "data-mode": g.mode },
    h("div", { class: "guidance-head" },
      h("span", { class: "chip" + (g.mode === "interrupt" ? " warn" : "") }, label),
      g.state === "applied" ? h("span", { class: "guidance-state" }, icon("check", "xs"), t("guidance.applied")) : null,
      open ? h("span", { class: "guidance-state muted" }, g.reason === "irreversible_in_flight" ? t("guidance.waitIrreversible") : t("guidance.pending")) : null,
      g.state === "not_applied" ? h("span", { class: "guidance-state muted" }, t("guidance.notApplied")) : null,
      h("span", { class: "grow" }),
      changeable && !g.editing ? h("button", { class: "btn ghost xs guidance-edit", onclick: () => { g.editing = true; g.draft = g.text; redrawGuidance(task.id); } }, icon("edit", "xs"), t("guidance.edit")) : null,
      changeable ? h("button", { class: "btn ghost xs guidance-retract", onclick: () => retractGuidance(task, g) }, icon("x", "xs"), t("guidance.retract")) : null,
      g.state === "not_applied" ? h("button", { class: "btn xs guidance-send-as-task", onclick: () => {
        const list = guidanceOf(task.id);
        list.splice(list.indexOf(g), 1);
        setComposer(g.text);
        redrawGuidance(task.id);
      } }, icon("queue", "xs"), t("guidance.sendAsTask")) : null,
    ),
    g.editing
      ? inlineEditor("guidance-editor", g.draft ?? g.text, (v) => { g.draft = v; }, (v) => saveGuidanceEdit(task, g, v), () => { g.editing = false; redrawGuidance(task.id); })
      : h("div", { class: "guidance-text" }, g.text),
  );
}

// 修改排队中的消息：改不改由 Runtime 定（任务可能刚好开始了），结果靠事件 task_message_edited。

function startQueuedEdit(task) {
  state.queuedEdit = { taskId: task.id, draft: task.pending_message || task.message };
  scheduleTurn(task.id);
}

function queuedEditor(task) {
  return inlineEditor("queued-editor", state.queuedEdit.draft, (v) => { state.queuedEdit.draft = v; }, (v) => saveQueuedEdit(task, v), () => { state.queuedEdit = null; scheduleTurn(task.id); });
}

async function saveQueuedEdit(task, message) {
  state.queuedEdit = null;
  scheduleTurn(task.id);
  if (!message || message === task.message) return;
  const before = task.pending_message;
  task.pending_message = message;
  scheduleTurn(task.id);
  try {
    await api("POST", `${sbase()}/tasks/${task.id}/message`, { message });
  } catch (ex) {
    task.pending_message = before;
    scheduleTurn(task.id);
    report(ex);
  }
}

function queuedEdited(task, v) {
  const applied = v.state === "applied";
  if (applied && task.pending_message) task.message = task.pending_message;
  task.pending_message = "";
  if (!applied) toast(t("queued.editTooLate"), true);
  scheduleTurn(task.id);
  api("POST", `${sbase()}/tasks/${task.id}/message/result`, { applied }).catch(() => { /* 只影响这里记的消息，下次再说 */ });
}

function networkApprovalDetails(task, permission) {
  const field = (label,value) => [h("dt",{},label),h("dd",{},value)];
  return h("div",{class:"network-approval-details","data-network-task":task.id},
    h("dl",{class:"network-approval-grid"},
      field(t("networkApproval.task"),task.message || task.id),
      field(t("networkApproval.purpose"),permission.reason),
      field(t("networkApproval.scope"),permission.scope === "public" ? t("network.public") : permission.hosts.join(t("list.sep"))),
      field(t("networkApproval.ports"),permission.ports.join(t("list.sep"))),
      field(t("network.duration"),permission.minutes===0 ? t("network.unlimited") : t("network.minutes",{minutes:permission.minutes}))),
    h("p",{class:"muted small"},[permission.minutes===0?t("network.unlimitedHint"):"",t("networkApproval.limit")].filter(Boolean).join(" ")));
}

function slashCommandsList() {
  return [
    { id: "/files", label: "/files", description: t("slash.files"), insert: "/files" },
    { id: "/changes", label: "/changes", description: t("slash.changes"), insert: "/changes" },
    { id: "/history", label: "/history", description: t("slash.history"), insert: "/history" },
    { id: "/new", label: "/new", description: t("slash.new"), insert: "/new" },
    { id: "/settings", label: "/settings", description: t("slash.settings"), insert: "/settings" },
    { id: "/clear", label: "/clear", description: t("slash.clear"), insert: "/clear" },
  ];
}

function collectMentionFiles() {
  const seen = new Set();
  for (const p of changedPaths()) seen.add(p);
  const base = sbase();
  if (base) {
    const cached = state.workspaceFiles.get(base);
    if (Array.isArray(cached)) {
      for (const f of cached) seen.add(f);
    } else if (!cached) {
      state.workspaceFiles.set(base, []);
      api("GET", `${base}/tree?path=`).then((entries) => {
        if (Array.isArray(entries)) {
          state.workspaceFiles.set(base, entries.map((e) => (e.dir ? e.name + "/" : e.name)));
          ui.composerModel?.update({ mentionFiles: collectMentionFiles() });
        }
      }).catch(() => {});
    }
    const sources = state.sourceLists.get(base)?.list || [];
    for (const s of sources) if (s?.name) seen.add(s.name);
  }
  return [...seen].slice(0, 60);
}

function updateComposer(force = false) {
  if (!ui.composer || !state.project) return;
  const ph = phase();
  ui.composer.className = "composer" + (ph.mode === "waiting" ? " waiting" : "");

  if (ph.mode === "running" || ph.mode === "waiting") {
    const info = liveInfo(ph.current);
    ui.cStatus.className = "c-status";
    ui.cStatus.replaceChildren(...[
      ph.mode === "running" ? h("span", { class: "spinner" }) : icon("alert", "sm"),
      h("span", { class: "grow ellipsis" }, info.round ? t("composer.round", { n: info.round }) : "", h("span", { class: "what" }, ph.mode === "waiting" ? t("composer.waiting") : info.now)),
      ph.queued.length ? h("span", { class: "chip" }, t("composer.queued", { n: ph.queued.length })) : null,
      h("span", { class: "when", id: "c-elapsed" }, info.elapsed ? fmtTimer(info.elapsed) : ""),
      h("button", { class: "btn xs", title: t("composer.stopTitle"), onclick: () => cancelTask(ph.current.id) }, icon("stop", "xs"), t("common.stop")),
    ].filter(Boolean));
  } else {
    ui.cStatus.className = "hidden";
    ui.cStatus.replaceChildren();
  }

  if (ph.mode === "waiting") {
    ui.cAsk.className = "c-ask";
    ui.cAsk.replaceChildren(h("div", { class: "h" }, icon(ph.ask.permission ? "globe" : "alert", "xs"), t(ph.ask.permission ? "networkApproval.title" : "ask.title")),
      ph.ask.permission ? networkApprovalDetails(ph.current,ph.ask.permission) : h("div", { class: "q" }, ph.ask.question));
  } else {
    ui.cAsk.className = "hidden";
    ui.cAsk.replaceChildren();
  }

  ui.input.placeholder = ["empty", "done", "failed", "running", "waiting"].includes(ph.mode) ? t("composer.ph." + ph.mode) : "";

  // 工具条与下一步只在内容变了时重画，免得打断打开着的菜单。
  const m = meter();
  const key = [ph.mode, ph.ask && ph.ask.qid, state.settings.sandbox, state.settings.model, JSON.stringify(state.networkRequest), meterText(m),
    state.changes ? state.changes.files.length : -1, ph.mode === "failed" || ph.mode === "done" ? ph.last.id : "", ph.last ? taskEditedFiles(ph.last.id) : false,
    state.env && state.env.sandbox ? state.env.sandbox.mode : "", environmentKey()].join("|");
  if ((force || key !== ui.barKey) && pop && ui.tools.contains(pop.anchor)) {
    ui.barDirty = true; // Preserve the live anchor, including a delayed React mount; flush after close.
  } else if (force || key !== ui.barKey) {
    ui.barKey = key;
    ui.barDirty = false;
    if (ph.mode === "waiting") {
      // 等确认时，发送按钮换成问题给的选项。
      if(!ui.composerModel?.mounted)ui.cRight.replaceChildren();
      ui.cOpts.className = "c-opts";
      ui.cOpts.replaceChildren(...ph.ask.options.map((o) => h("button", {
        class: "btn sm" + (/approve|yes|continue/i.test(o.id) ? " primary" : ""),
        onclick: () => reply(ph.current, ph.ask, o.id),
        "data-network-approval": ph.ask.permission ? o.id : null,
      }, ph.ask.permission && ["approve","reject"].includes(o.id) ? t(`networkApproval.${o.id}`) : optionLabel(o.label))));
    } else {
      if(!ui.composerModel?.mounted)ui.cRight.replaceChildren(sendButton(ph));
      ui.cOpts.className = "hidden";
      ui.cOpts.replaceChildren();
    }
    ui.tools.replaceChildren(h("div", {class:"c-tools-start"}, modelTool(), taskSettingsTool()), h("div", {class:"c-tools-end"}, meterTool(m)));
    const shortcuts = hint(ph).map((item) => item.textContent).join(" · ");
    ui.cHelp.textContent = shortcuts;
    ui.input.title = shortcuts;
    if (!ui.composerModel?.mounted && ui.send?.isConnected && shortcuts) ui.send.title = shortcuts;
    ui.next.replaceChildren(...nextSteps(ph));
  }

  ui.composerModel?.update({mode:ph.mode,placeholder:ui.input.placeholder,shortcuts:ui.cHelp.textContent,
    label:t("composer.aria"),sendLabel:t(ph.mode==="running"?"hint.steer":"composer.sendTitle"),menuLabel:t("composer.queueTitle"),
    newOutputLabel:t("scroll.newOutput"),scrollToBottomLabel:t("scroll.toBottom"),
    commands:slashCommandsList(),mentionFiles:collectMentionFiles(),
    autocompleteLabels:{commandsTitle:t("composer.ac.commands"),filesTitle:t("composer.ac.files"),empty:t("composer.ac.empty")}});
  refreshUploadUI();
}

function sendButton(ph) {
  if (ph.mode !== "running") {
    ui.send = h("button", { class: "send", title: t("composer.sendTitle"), onclick: () => submit() }, icon("send", "sm"));
    return ui.send;
  }
  // 运行中：发送是纠偏，别的选择（立刻打断、下一个任务）在旁边的菜单里。
  ui.send = h("button", { class: "send", title: t("hint.steer"), onclick: () => steer(ph.current, "next_step") }, icon("send", "sm"));
  const toggle = h("button", { class: "btn ghost xs send-menu-toggle", title: t("composer.queueTitle"), onclick: () => openPop(toggle, (close) => sendMenu(ph, close)) }, icon("chevron", "xs"));
  return h("div", { class: "send-group" }, toggle, ui.send);
}

function sendMenu(ph, close) {
  const item = (action, ic, title, desc, run) => {
    const el = popItem(ic, title, desc, false, () => { close(); run(); });
    el.dataset.action = action;
    return el;
  };
  return h("div", { class: "send-menu" },
    item("steer", "send", t("composer.steer"), t("hint.steer"), () => steer(ph.current, "next_step")),
    item("interrupt", "stop", t("composer.interrupt"), t("hint.interrupt"), () => steer(ph.current, "interrupt")),
    item("queue", "queue", t("composer.queueNext"), t("composer.queueTitle"), () => submit()));
}

function hint(ph) {
  const k = (key, text) => h("span", {}, h("span", { class: "kbd" }, key), " ", text);
  if (ph.mode === "running") return [k("Enter", t("composer.steer")), k("Ctrl+Enter", t("composer.interrupt")), k("Esc", t("hint.stop")), k("Shift+Enter", t("hint.newline"))];
  if (ph.mode === "waiting") return [];
  return [k("Enter", t("hint.send")), k("Shift+Enter", t("hint.newline"))];
}

const OPTION_LABELS = {
  approve: "opt.approve", reject: "opt.reject", continue_as_is: "opt.continue", replan_with_guidance: "opt.replanGuided", stop_and_wrap_up: "opt.wrapUp",
  continue: "opt.continue", replan: "opt.replan", stop: "opt.wrapUp",
};

function optionLabel(label) {
  return OPTION_LABELS[label] ? t(OPTION_LABELS[label]) : label;
}

function taskEditedFiles(taskId) {
  return (state.runs.get(taskId)?.events || []).some(ev=>ev.type==="tool_status"&&ev.value?.state==="succeeded"&&["repo_edit","apply_patch","write_file"].includes(ev.value.tool));
}

function nextSteps(ph) {
  const chip = (ic, label, onclick, primary) => h("button", { class: "next-step" + (primary ? " primary" : ""), onclick }, icon(ic, "xs"), label);
  if (ph.mode === "done") {
    // A workspace diff may predate this answer. Never advertise it as this
    // task's work unless the task has an actual successful editing event.
    if(!taskEditedFiles(ph.last.id))return [];
    const n = state.changes ? state.changes.files.length : 0;
    const p = state.project;
    const s = state.session || {};
    const out = [];
    if (n) out.push(chip("diff", t("next.review", { n }), () => openDrawer("changes"), true));
    if (n && p.repo && connection(p.git_provider)) {
      const rn = requestName(p);
      out.push(h("button", { class: "next-step", onclick: () => openDrawer("changes", { focus: "publish" }) }, badge(p.git_provider, "xs"),
        s.pr_number ? t("publish.pushTo", { rn, n: s.pr_number }) : t("publish.pushDraft", { rn })));
    }
    else if (n) out.push(chip("commit", t("next.commit"), () => openDrawer("changes", { focus: "commit" })));
    return out;
  }
  if (ph.mode === "failed") {
    const last = ph.last;
    return [
      chip("refresh", t("next.retry"), () => submit(last.message), true),
      chip("edit", t("next.edit"), () => setComposer(last.message)),
      chip("list", t("next.where"), () => { state.revealWorklog.set(last.id,(state.revealWorklog.get(last.id)||0)+1); renderTurn(last.id); scrollToTurn(last.id); }),
    ];
  }
  return [];
}

function setSetting(key, value) {
  state.settings[key] = value;
  ls.set("cw_" + key, value);
  updateComposer(true);
  renderStatus();
}

function sandboxDesc(s) {
  if (s.id !== "write_reversible") return s.desc;
  const mode = state.env && state.env.sandbox && state.env.sandbox.mode;
  return mode === "host" ? t("sandbox.hostDesc") : s.desc;
}

function taskSettingsTool() {
  const summary = [t(state.settings.sandbox === "read" ? "sandbox.read" : "sandbox.write"), t(state.networkRequest ? state.networkRequest.scope === "public" ? "network.public" : "network.hosts" : "network.off")].join(" · ");
  return h("button", { class: "tool task-settings-trigger", title: summary, "aria-label": t("taskSettings.title"), onclick: async (event) => {
    const anchor = event.currentTarget;
    const context = personalChoiceKey();
    const owner = `${state.me?.tenant}/${state.me?.user}`;
    let policy;
    try { policy = await api("GET", "/api/network-policy"); }
    catch (error) { policy = { allowed: false, modes: [], error: error.message }; }
    if (context !== personalChoiceKey()) return;
    const currentAnchor = anchor.isConnected ? anchor : ui.tools?.querySelector(".task-settings-trigger");
    if (!currentAnchor?.isConnected) return;
    openPop(currentAnchor, (close) => {
      let mode = state.networkRequest?.scope === "public" ? "open" : state.networkRequest?.scope === "hosts" ? "allowlist" : "deny";
      const modes = policy.allowed ? policy.modes || ["deny", "allowlist"] : ["deny"];
      if (!modes.includes(mode)) mode = "deny";
      const sandbox = selectField({ label: t("sandbox.heading"), className: "task-sandbox", disabled: !state.config.sandbox_control,
        options: SANDBOX.filter((item) => !item.disabled).map((item) => ({ value: item.id, label: item.label })) });
      sandbox.value = state.settings.sandbox;
      const environmentID = state.session?.environment_id || draftEnvironment();
      const environmentOptions = [{ value: "", label: t("envcfg.default") }, ...(state.environments || []).map((item) => ({ value: item.id, label: item.name }))];
      if (environmentID && !(state.environments || []).some((item) => item.id === environmentID)) environmentOptions.push({ value: environmentID, label: state.env?.environment?.name || t("envcfg.missing") });
      const environment = selectField({ label: t("envcfg.heading"), attrs: { "data-environment-select": "" }, disabled: !!state.session, options: environmentOptions });
      environment.value = environmentID;
      const hosts = textField({ class: "field network-hosts-input", rows: 3, "aria-label": t("network.hostInput"), placeholder: "api.example.com\ndocs.example.com", value: (state.networkRequest?.hosts || policy.hosts || []).join("\n"), spellcheck: "false" }, true);
      const limit = Math.max(1, Number(policy.max_grant_minutes) || 15);
      const lengths = [15,30,60].filter((minutes) => minutes <= limit);
      if (policy.allowed && policy.supports_unlimited === true) lengths.push(0);
      const duration = selectField({ label: t("network.duration"), className: "network-duration",
        options: lengths.map((minutes) => ({ value: String(minutes), label: minutes === 0 ? t("network.unlimited") : t("network.minutes", { minutes }) })) });
      duration.value = String(lengths.includes(state.networkRequest?.minutes) ? state.networkRequest.minutes : lengths[0]);
      const hostField = h("label", { class: "lbl network-hosts-field" }, t("network.hostsLabel"), hosts);
      const durationHint = h("span", {class:"muted small network-duration-hint",hidden:duration.value!=="0"},t("network.unlimitedHint"));
      duration.addEventListener("change",()=>{durationHint.hidden=duration.value!=="0";});
      const durationField = h("label", { class: "lbl network-duration-field" }, t("network.duration"), duration, durationHint);
      const note = h("p", { class: "muted small network-policy-note" });
      const options = h("div", { class: "network-mode-options", role: "radiogroup", "aria-label": t("network.title") });
      const error = h("div", { class: "err-text", role: "alert" });
      const draw = () => {
        options.replaceChildren(...[["deny","network.off"],["allowlist","network.hosts"],["open","network.public"]].map(([id,key]) => {
          const enabled = id === "deny" || (policy.allowed && modes.includes(id));
          return h("button", { type: "button", role: "radio", "aria-checked": String(mode === id), class: "network-mode" + (mode === id ? " selected" : ""), disabled: !enabled, "data-network-mode": id, title: enabled ? t(key) : t("network.policyLimited"), onclick: () => {mode=id;draw();} }, t(key), !enabled ? icon("lock","xs") : null);
        }));
        hostField.hidden = mode !== "allowlist"; durationField.hidden = mode === "deny";
        note.textContent = policy.error || (!policy.allowed ? t("network.disabled") : !modes.includes("open") ? t("network.publicLimited") : "");
        note.hidden = !note.textContent;
      };
      let selectedEnvironment=environment.value;
      const environmentDrafts=new Map();
      const readFields=()=>({sandbox:sandbox.value,network_request:mode === "deny" ? null : {scope:mode === "open" ? "public" : "hosts",hosts:mode === "open" ? [] : [...new Set(hosts.value.split(/[,，\s]+/).map(value=>value.trim()).filter(Boolean))],minutes:Number(duration.value),...(duration.value === "0" ? {unlimited:true} : {}),reason:t("network.reason")}});
      const showFields=(saved)=>{
        sandbox.value=["read","write_reversible"].includes(saved.sandbox)?saved.sandbox:"write_reversible";
        const request=saved.network_request;
        mode=request?.scope==="public"?"open":request?.scope==="hosts"?"allowlist":"deny";
        if(!modes.includes(mode))mode="deny";
        hosts.value=(request?.hosts || []).join("\n");
        duration.value=String(lengths.includes(request?.minutes)?request.minutes:lengths.includes(15)?15:lengths[0]);
        durationHint.hidden=duration.value!=="0";
        draw();
      };
      environment.addEventListener("change",()=>{
        if(state.session)return;
        environmentDrafts.set(selectedEnvironment,readFields());
        selectedEnvironment=environment.value;
        showFields(environmentDrafts.get(selectedEnvironment) || draftSettingsForEnvironment(selectedEnvironment));
      });
      let saving=false;
      const apply = async () => {
        if(saving || context!==personalChoiceKey())return false;
        error.textContent = "";
        const selectedHosts = [...new Set(hosts.value.split(/[,，\s]+/).map((value)=>value.trim()).filter(Boolean))];
        if (mode === "allowlist" && !selectedHosts.length) {error.textContent=t("network.hostRequired");hosts.focus();return false;}
        if (mode !== "deny" && (!policy.allowed || !modes.includes(mode))) {error.textContent=t("network.policyLimited");return false;}
        if (mode !== "deny" && (!duration.value || (duration.value === "0" && policy.supports_unlimited !== true))) {error.textContent=t("network.durationUnavailable");return false;}
        const settings=readFields();
        const session=state.session,base=sbase();
        saving=true;const saveGeneration=++taskSettingsGeneration;
        let saveRecord;
        panel.querySelectorAll(".task-settings-actions button,.task-settings-tools").forEach(button=>button.disabled=true);
        try {
          saveRecord={context,sourceGeneration,promise:session?api("PUT",`${base}/settings`,settings):Promise.resolve(settings)};
          taskSettingsSave=saveRecord;
          const stored=await saveRecord.promise;
          if(owner!==`${state.me?.tenant}/${state.me?.user}`||saveRecord.sourceGeneration!==sourceGeneration)return false;
          if(session && saveGeneration===taskSettingsGeneration){
            const saved={...session,task_settings:stored};
            state.sessions=state.sessions.map(item=>item.project_id===saved.project_id&&item.id===saved.id?saved:item);
          } else if(!session) {
            environmentDrafts.set(selectedEnvironment,stored);
            for(const [environmentID,value] of environmentDrafts)ls.set(draftTaskSettingsKey(environmentID),JSON.stringify(value));
            ls.set(draftEnvironmentKey(),selectedEnvironment);
          }
          if(context!==personalChoiceKey() || saveGeneration!==taskSettingsGeneration)return false;
          if(session)state.session={...state.session,task_settings:stored};
          else state.draftEnvironment=selectedEnvironment;
          installTaskSettings(stored);
          close();updateComposer(true);renderStatus();return true;
        } catch(ex) {
          if(context===personalChoiceKey())error.textContent=ex.message;
          return false;
        } finally {
          if(taskSettingsSave===saveRecord)taskSettingsSave=null;
          saving=false;
          panel.querySelectorAll(".task-settings-actions button,.task-settings-tools").forEach(button=>button.disabled=false);
        }
      };
      const panel = h("div", { class: "task-settings-panel" },
        h("div", { class: "task-settings-heading" }, h("strong", {}, t("taskSettings.title"))),
        h("div", {class:"task-settings-scroll"},
          h("p",{class:"muted small"},t(state.session?.environment_id?"taskSettings.boundScope":"taskSettings.scope")),
          h("label", { class: "lbl" }, t("sandbox.heading"), sandbox),
          h("div", { class: "task-settings-network" }, h("div", { class: "lbl" }, t("network.title")), options, hostField, durationField, note),
          h("label", { class: "lbl" }, t("envcfg.heading"), environment),
          h("button", { class: "btn task-settings-tools personal-tools", onclick: async () => {if(await apply())openPersonalConfig(true);} }, icon("box","sm"), t("personal.tools")),
          error),
        h("div", { class: "task-settings-actions" }, h("button", { class: "btn ghost sm", onclick: close }, t("common.cancel")), h("button", { class: "btn primary sm", "data-task-settings-apply": "", onclick: apply }, t("taskSettings.apply"))));
      draw();return panel;
    }, {className:"task-settings-pop",role:"dialog",label:t("taskSettings.title"),internalScroll:true});
  } }, icon("settings","sm"), h("span",{class:"task-settings-label"},t("taskSettings.title")));
}

function sandboxTool() {
  const cur = SANDBOX.find((s) => s.id === state.settings.sandbox) || SANDBOX[1];
  const can = state.config.sandbox_control;
  return h("button", {
    class: "tool" + (cur.id === "read" ? " read-only" : ""),
    disabled: !can,
    title: can ? t("sandbox.title") : t("sandbox.fixed"),
    onclick: (e) => openPop(e.currentTarget, (close) => [
      h("div", { class: "pop-title" }, t("sandbox.heading")),
      ...SANDBOX.map((s) => popItem(s.icon, s.label, sandboxDesc(s), state.settings.sandbox === s.id, () => { setSetting("sandbox", s.id); close(); }, s.disabled)),
    ]),
  }, icon(cur.icon, "sm"), h("span", { class: "v" }, cur.label), icon("chevDown", "caret"));
}

// A network choice authorizes this Task only; environments never grant access.
function networkTool() {
  const label = state.networkRequest ? (state.networkRequest.scope === "public" ? (t("network.public")) : (t("network.hosts"))) : (t("network.off"));
  return h("button", { class: "tool", title: t("network.next"), onclick: async (e) => {
    const anchor = e.currentTarget;
    try {
      const policy = await api("GET", "/api/network-policy");
      openPop(anchor, (close) => {
        const choose = (request) => { state.networkRequest = request; state.networkRequestTenant = state.me?.tenant; close(); updateComposer(true); };
        const out = [h("div", { class: "pop-title" }, t("network.title")),
          popItem("lock", t("network.off"), "", !state.networkRequest, () => choose(null))];
        if (!policy.allowed) { out.push(h("p", { class: "muted" }, t("network.disabled"))); return out; }
        const modes = policy.modes || ["deny", "allowlist"];
        const duration = h("select", { "aria-label": t("network.duration") }, ...[15, 30, 60].filter((m) => m <= policy.max_grant_minutes).map((m) => h("option", { value: m }, t("network.minutes", { minutes: m }))));
        out.push(h("label", { class: "lbl" }, t("network.duration"), duration));
        const request = (scope, hosts) => ({ scope, hosts, minutes: Number(duration.value), reason: t("network.reason") });
        if (modes.includes("allowlist")) {
          const hosts = h("input", { type: "text", value: (policy.hosts || []).join(", "), "aria-label": t("network.hostInput"), placeholder: "api.example.com" });
          out.push(h("label", { class: "lbl" }, t("network.hostsLabel"), hosts),
            popItem("globe", t("network.hosts"), "", state.networkRequest?.scope === "hosts", () => choose(request("hosts", hosts.value.split(/[,，\s]+/).filter(Boolean)))));
        }
        if (modes.includes("open")) out.push(popItem("globe", t("network.public"), t("network.publicHint"), state.networkRequest?.scope === "public", () => choose(request("public", []))));
        return out;
      });
    } catch (ex) { toast(ex.message, true); }
  } }, icon("globe", "sm"), h("span", { class: "v" }, label), icon("chevDown", "caret"));
}

function modelTool() {
  const cur = MODELS.find((m) => m.id === state.settings.model) || MODELS[1];
  return h("button", {
    class: "tool",
    title: t("model.title"),
    onclick: (e) => openPop(e.currentTarget, (close) => [
      h("div", { class: "pop-title" }, t("model.heading")),
      ...MODELS.map((m) => popItem(m.icon, m.label, m.desc, state.settings.model === m.id, () => { setSetting("model", m.id); close(); })),
    ]),
  }, icon(cur.icon, "sm"), h("span", { class: "v" }, cur.label), icon("chevDown", "caret"));
}

function meter() {
  let cost = 0, input = 0, output = 0, cacheRead = 0, hasUsage = false;
  for (const t of state.tasks) {
    cost += taskCost(t);
    const d = state.detail.get(t.id);
    const u = (d && d.usage) || t.usage;
    if (u && typeof u === "object") {
      hasUsage = true;
      input += num(pick(u, "inputTokens", "input_tokens"));
      output += num(pick(u, "outputTokens", "output_tokens"));
      cacheRead += num(pick(u, "cacheReadTokens", "cache_read_tokens"));
    }
  }
  const cur = currentTask();
  return { cost, input, output, cacheRead, hasUsage, count: state.tasks.length, current: cur ? taskCost(cur) : null };
}

function meterText(m) {
  return m.hasUsage ? t("meter.text", { tokens: fmtTokens(m.input + m.output), cost: fmtUSD(m.cost) }) : fmtUSD(m.cost);
}

function compactCost(value) {
  if (value >= 1000000) return `$${Number((value / 1000000).toFixed(1))}M`;
  if (value >= 1000) return `$${Number((value / 1000).toFixed(1))}k`;
  return fmtUSD(value);
}

function meterTool(m) {
  return h("button", {
    class: "tool usage-tool",
    title: `${t("meter.title")} · ${meterText(m)}`,
    "aria-label": `${t("meter.title")} · ${meterText(m)}`,
    onclick: (e) => openPop(e.currentTarget, () => {
      const mm = meter();
      const row = (k, v) => [h("span", { class: "k" }, k), h("span", { class: "v" }, v)];
      return [
        h("div", { class: "pop-title" }, t("meter.title")),
        h("div", { class: "meter-grid" },
          row(t("meter.tasks"), String(mm.count)),
          row(t("meter.cost"), fmtUSD(mm.cost)),
          mm.current !== null ? row(t("meter.current"), fmtUSD(mm.current)) : null,
          mm.hasUsage ? [row(t("meter.input"), fmtTokens(mm.input)), row(t("meter.output"), fmtTokens(mm.output)), row(t("meter.cache"), fmtTokens(mm.cacheRead))] : null),
      ];
    }),
  }, h("span", { class: "v keep" }, compactCost(m.cost)));
}

// submit 发出一条任务。草稿时先开会话（复制工作副本，标题取这条消息的第一行），再提交。
async function submit(text) {
  // A popup may detach during session rendering while its save is still in
  // flight. Sending waits for that acknowledged save, never the old defaults.
  let capturedText,confirmedSettings;
  const contextBeforeSave=personalChoiceKey(),pendingSave=taskSettingsSave;
  if(pendingSave?.context===contextBeforeSave){
    if(pendingSettingsSubmissions.has(contextBeforeSave))return;
    const pendingToken={},settingsBeforeSave=taskSettingsGeneration,ownerBeforeSave=sourceGeneration;
    capturedText=ui.input?.value;pendingSettingsSubmissions.set(contextBeforeSave,pendingToken);
    try{confirmedSettings=await pendingSave.promise;}catch(error){if(ownerBeforeSave===sourceGeneration&&contextBeforeSave===personalChoiceKey())report(error);return;}
    finally{if(pendingSettingsSubmissions.get(contextBeforeSave)===pendingToken)pendingSettingsSubmissions.delete(contextBeforeSave);}
    if(contextBeforeSave!==personalChoiceKey()||settingsBeforeSave!==taskSettingsGeneration||ownerBeforeSave!==sourceGeneration)return;
    // A new send after returning to this session may be waiting on its earlier
    // save. The same-scope acknowledged settings are authoritative for it too.
    if(state.session){
      state.session={...state.session,task_settings:confirmedSettings};
      state.sessions=state.sessions.map(session=>session.id===state.session.id&&session.project_id===state.session.project_id?{...session,task_settings:confirmedSettings}:session);
    }
    installTaskSettings(confirmedSettings);
    // Editing while the save is pending cancels this send attempt; preserve the
    // new draft rather than sending the stale captured text and clearing it.
    if(text===undefined&&ui.input?.value!==capturedText)return;
  }

  const selectedUploads=[...uploadItems()];
  const uploadGeneration=sourceGeneration;
  const message = (text ?? capturedText ?? (ui.input ? ui.input.value : "")).trim() || (selectedUploads.length?t("sources.defaultPrompt"):"");
  if (!message || state.sending || !state.project || selectedUploads.some(item=>item.status==="error")) return;
  const submittedContext=personalChoiceKey();
  const selectedCollection=state.collectionDrafts.get(submittedContext);
  const taskSettings=selectedTaskSettings();
  const selectedModel=state.settings.model;
  const selectedEnvironment=draftEnvironment();
  const selectedPersonal=personalSelection();
  const targetProject=state.project;
  let targetSession=state.session;
  const owner=uploadOwner();
  const sameOwner=()=>owner===uploadOwner()&&uploadGeneration===sourceGeneration;
  const sameContext=()=>sameOwner()&&state.project?.id===targetProject.id&&(state.session?.id||"new")===(targetSession?.id||"new");
  state.sending = true;
  refreshSend();
  // 消息先出现在对话里，下面说明在做什么：草稿要先开会话（复制工作副本，借沙箱），再提交。界面不等请求回来。
  state.pending = { message, phase: state.session ? "submit" : "session", started: new Date().toISOString(), project: state.project.id, session: state.session ? state.session.id : null };
  state.composerDrafts.delete(submittedContext);
  if (text === undefined && ui.input) { ui.input.value = ""; autosize(); }
  renderThread(true);
  try {
    if (!targetSession) {
      const sess = await api("POST", `/api/projects/${targetProject.id}/sessions`, { title: message, environment_id: selectedEnvironment || undefined, personal_config: selectedPersonal, task_settings: taskSettings });
      targetSession=sess;
      if(owner!==`${state.me?.tenant}/${state.me?.user}`)return;
      state.sessions.unshift(sess);
      if(personalChoiceKey()===submittedContext){
        state.session = sess;
        installTaskSettings(sess.task_settings || taskSettings);
        state.pending = { ...state.pending, phase: "submit", session: sess.id };
        setHash(`#/w/${targetProject.id}/s/${sess.id}`);
        await loadWorkspaceRepos();
        if(sbase()===sessionURL(targetProject.id,sess.id)){renderApp();loadEnv();}
      }
    }
    if(owner!==`${state.me?.tenant}/${state.me?.user}`)return;
    const base = sessionURL(targetProject.id,targetSession.id);
    const projectPolicy=state.sourcePolicies.get(`/api/projects/${targetProject.id}`);
    if(projectPolicy&&!state.sourcePolicies.has(base))state.sourcePolicies.set(base,projectPolicy);
    const selection = selectedPersonal;
    // A new-session draft stays local until the session exists. Successfully
    // uploaded entries are retained on task submission failure for safe retry.
    const sourceIDs=[];const sourceVersions={};
    const activeKey=`${owner}/${targetProject.id}/${targetSession.id}`;
    if(selectedUploads.length){state.uploadDrafts.set(activeKey,selectedUploads);if(activeKey!==submittedContext)state.uploadDrafts.delete(submittedContext);}
    for(const item of selectedUploads){if(!sameOwner())return;const source=await uploadOne(item,activeKey,base,owner,uploadGeneration);if(!sameOwner())return;if(!sourceIDs.includes(source.id))sourceIDs.push(source.id);if(item.fixedVersion&&source.version_id)sourceVersions[source.id]=source.version_id;}
    if(owner!==`${state.me?.tenant}/${state.me?.user}`)return;
    const t = await api("POST", `${base}/tasks`, { message, sandbox: taskSettings.sandbox, model: selectedModel, personal_config: selection, network_request: taskSettings.network_request,...(sourceIDs.length?{source_ids:sourceIDs}:{}),...(Object.keys(sourceVersions).length?{source_versions:sourceVersions}:{}),...(selectedCollection?{file_collection_ids:[selectedCollection.id]}:{}) });
    if(!sameOwner())return;
    if(selectedCollection)state.collectionDrafts.delete(submittedContext);
    if(selectedUploads.length){state.uploadDrafts.delete(activeKey);for(const item of selectedUploads)if(item.preview)URL.revokeObjectURL(item.preview);}
    if (sbase() !== base) return;
    if (selection) state.session.personal_config = selection;
    state.pending = null;
    state.tasks.push(t);
    // 这个会话成了最近活动的：排到最前。
    const touched = { ...state.session, updated_at: t.created_at };
    state.sessions = [touched, ...state.sessions.filter((x) => !(x.project_id === touched.project_id && x.id === touched.id))];
    state.session = touched;
    renderThread(true);
    renderTopbar();
    loadRun(t);
    loadActive();
    scheduleChrome();
  } catch (ex) {
    if(!sameOwner())return;
    state.pending = null;
    if(sameContext()){
      renderThread();report(ex);
      if (text === undefined && ui.input && !ui.input.value) setComposer(message);
    }else toast(ex.message,true);
  } finally {
    if(sameOwner()){
      state.pending = null;state.sending = false;refreshUploadUI();
      if (sameContext()&&ui.input) ui.input.focus();
    }
  }
}

async function reply(task, ask, option) {
  try {
    await api("POST", `${sbase()}/tasks/${task.id}/reply`, { question_id: ask.qid, option, guidance: ui.input.value.trim() });
    state.replied.add(ask.qid);
    state.composerDrafts.delete(personalChoiceKey());
    ui.input.value = "";
    autosize();
    renderTurn(task.id);
    updateComposer(true);
    toast(t("ask.sent"));
  } catch (ex) { report(ex); }
}

function setComposer(text) {
  if (!ui.input) return;
  ui.input.value = text;
  autosize();
  refreshSend();
  ui.input.focus();
  ui.input.setSelectionRange(text.length, text.length);
}

// ---------------------------------------------------------------- 右栏

// 右栏各节是 HeroUI 的 Accordion（ui/chat/status-panel.tsx）：标题与摘要交给组件，节的内容仍由这里画，
// 组件给每节一个宿主元素（onPanel），每来一个事件重画展开着的节。chat-ui.js 还没到时用原生的节。
const STATUS_SECTIONS = [
  ["env", "server", "sp.env", envSummary, envBody],
  ["context", "layers", "sp.context", contextSummary, contextBody],
  ["output", "fileText", "sp.output", outputSummary, outputBody],
  ["changes", "diff", "sp.changes", changesSummary, changesBody],
  ["background", "activity", "sp.background", backgroundSummary, backgroundBody],
];
const statusHosts = new Map();

function renderStatus() {
  if (!ui.statusBody || !inSession() || !state.statusOpen) return;
  const sections = STATUS_SECTIONS.map(([id, ic, key, summary]) => ({ id, icon: ic, title: t(key), summary: summary() }));
  const ready = presentationIslands.get("status")?.handle || (sideIsland && sideIsland.module);
  // 右栏随事件整块重画：保住滚动位置，不再每来一个事件就跳回顶上。
  keepScroll(ui.statusBody, () => {
    const island = proPresentation("status", "status-island", "mountStatusPanel", statusProps(sections), ready ? null : nativeStatus(sections));
    ui.statusBody.replaceChildren(sessionContextPanel(), island);
    if (presentationIslands.get("status")?.handle) fillStatus();
  });
}

function statusProps(sections) {
  return {
    label: t("status.panel"), sections, expanded: sections.map((s) => s.id).filter((id) => state.sections.has(id)),
    onExpandedChange: (ids) => { state.sections = new Set(ids); ls.set("cw_sections", ids.join(",")); renderStatus(); },
    onPanel: (element, id) => { statusHosts.set(id, element); if (state.sections.has(id)) fillSection(element, id); },
  };
}

// 展开着的节重画内容；收起的保留原样（面板收起的动画里不闪空）。
function fillStatus() {
  for (const [id] of STATUS_SECTIONS) {
    const host = statusHosts.get(id);
    if (host && host.isConnected && state.sections.has(id)) fillSection(host, id);
  }
}

function fillSection(host, id) {
  const entry = STATUS_SECTIONS.find(([key]) => key === id);
  if (entry) host.replaceChildren(...h("div", {}, entry[4]()).childNodes);
}

function nativeStatus(sections) {
  return h("div", { class: "status-native" }, sections.map((s) => section(s.id, s.icon, s.title, summaryNodes(s.summary), STATUS_SECTIONS.find(([id]) => id === s.id)[4])));
}

// 节的摘要是可以交给 React 的数据：文字、状态点、转圈、增删行数。
function summaryNodes(s) {
  return [
    s.busy ? h("span", { class: "spinner" }) : null,
    s.tone ? h("span", { class: "dot " + s.tone }) : null,
    s.added != null ? h("span", { class: "stat-add" }, `+${s.added}`) : null,
    s.deleted != null ? h("span", { class: "stat-del" }, `−${s.deleted}`) : null,
    s.text || null,
  ];
}

function sessionContextPanel() {
  const agents=[];
  for(const task of state.tasks){
    const map=new Map();
    for(const ev of state.runs.get(task.id)?.events||[]){const value=ev.value||{},id=`${task.id}:${value.round_seq}:${value.node_id}`;
      if(ev.type==="node_started"&&value.mode==="sub_agent")map.set(id,{id,name:value.node_id,state:"running",detail:""});
      const agent=map.get(id);if(!agent)continue;
      if(ev.type==="tool_status")agent.detail=toolText(value,value.state!=="running");
      if(ev.type==="node_finished")agent.state=value.status==="succeeded"?"completed":["cancelled","skipped"].includes(value.status)?"cancelled":"failed";
    }
    for(const agent of map.values()){if(agent.state==="running"&&TERMINAL.has(statusOf(task)))agent.state=statusOf(task)==="TASK_STATUS_CANCELLED"?"cancelled":"unknown";agents.push(agent);}
  }
  const cache=state.sourceLists.get(sbase())||{list:[],loading:false,error:""};
  const keys=["agents","sources","running","completed","failed","cancelled","unknown","uploaded","addSource","viewAll","showLess","noAgents","noSources","loading","retry","readOnly","uploading","openSource","useSource","unavailable"];
  const labels=Object.fromEntries(keys.map(key=>[key,t("sources.panel."+key)]));
  const props={agents,sources:cache.list,sourcesLoading:cache.loading,sourcesError:cache.error,uploading:uploadItems().some(item=>item.status==="uploading"),readOnly:!uploadAllowed(),onAdd:chooseSourceFiles,onOpenSource:openSource,onManage:()=>openFileWorkbench(),onUseSource:useSource,onRetry:()=>loadSources(),labels};
  return proPresentation("context-"+personalChoiceKey(),"context-panel-island","mountContextPanel",props,h("span",{class:"muted small"},t("sources.panel.sources")));
}

function section(key, ic, title, summary, body) {
  const open = state.sections.has(key);
  return h("section", { class: "sp" + (open ? " open" : "") },
    h("button", { class: "sp-head", onclick: () => {
      if (state.sections.has(key)) state.sections.delete(key); else state.sections.add(key);
      ls.set("cw_sections", [...state.sections].join(","));
      renderStatus();
    } }, icon(ic, "sm"), h("span", { class: "t" }, title), h("span", { class: "sum" }, summary), icon("chevron", "xs chev")),
    open ? h("div", { class: "sp-body" }, body()) : null,
  );
}

function kv(rows) {
  return h("div", { class: "kv" }, rows.filter(Boolean).map(([k, v]) => [h("div", { class: "k" }, k), h("div", { class: "v" }, v)]));
}

function envSummary() {
  const e = state.env;
  if (!e) return { busy: true };
  return e.runtime && e.runtime.ok ? { tone: "ok", text: t("env.connected") } : { tone: "err", text: t("env.down") };
}

function envBody() {
  const e = state.env;
  if (!e) return h("div", { class: "empty-line" }, t("common.loading"));
  const p = gitProject();
  const s = gitSessionState();
  const sb = e.sandbox || {};
  // 分支、HEAD 与改动取自“改动”（/env 不调 Workspace API：那要借沙箱环境）。
  const c = state.changes || {};
  const dirty = c.files ? c.files.length : null;
  const se = e.session || {};
  const level = SANDBOX.find((x) => x.id === state.settings.sandbox) || SANDBOX[1];
  const sandboxText = sb.mode === "docker" ? t("env.docker", { image: sb.image || t("env.defaultImage") }) : sb.mode === "host" ? t("env.host") : t("env.unknown");
  const rsid = se.runtime_session_id || "";
  return [
    kv([
      ["Runtime", [h("span", { class: "dot " + (e.runtime && e.runtime.ok ? "ok" : "err") }), e.runtime && e.runtime.ok ? t("env.taskOk") : t("env.taskDown")]],
      [t("env.config"), envConfigValue(e.environment)],
      [t("env.sandbox"), sandboxText],
      [t("env.permission"), [h("span", { class: "chip" + (level.id === "read" ? " info" : "") }, icon(level.icon, "xs"), level.label), h("span", { class: "muted small" }, t("env.nextTask"))]],
      [t("env.copy"), se.own_copy ? [h("span", {}, t("env.ownCopy")), h("span", { class: "mono small muted", title: se.workspace_id }, se.workspace_id)] : t("env.sharedCopy")],
      [t("env.branch"), c.branch ? [h("span", { class: "chip mono" }, icon("branch", "xs"), c.branch), c.head ? h("span", { class: "mono small muted" }, c.head.slice(0, 7)) : null] : "—"],
      [t("sp.changes"), dirty === null ? "—" : dirty ? t("env.dirty", { n: dirty }) : t("env.clean")],
      [t("env.workspace"), [h("span", {}, p.name), p.repo ? null : h("span", { class: "muted small" }, sourceLabel(p))]],
      p.repo ? [t("env.repo"), [badge(p.git_provider, "xs"), h("a", { href: repoURL(p), target: "_blank", rel: "noopener" }, p.repo),
        connection(p.git_provider) ? null : h("span", { class: "muted small" }, t("env.notConnected", { name: providerInfo(p.git_provider).name }))]] : null,
      rsid ? ["Session", h("span", { class: "mono small", title: rsid }, rsid.slice(0, 16) + "…")] : null,
    ]),
    runtimeEnvBlock(e.runtime_environments),
    h("div", { class: "sp-actions" },
      h("button", { class: "btn xs", onclick: () => openDrawer("files") }, icon("folder", "xs"), t("env.browse")),
      s.branch ? h("button", { class: "btn xs", title: t("env.resetTitle", { base: p.base_branch }), onclick: resetBranch }, icon("refresh", "xs"), t("env.reset", { base: p.base_branch })) : null,
      canSync(p, s) ? h("button", { class: "btn xs", "data-action": "sync", title: t("sync.title", { base: p.base_branch }), onclick: syncSession }, icon("download", "xs"), t("sync.btn", { base: p.base_branch })) : null,
      h("button", { class: "btn ghost xs", title: t("common.reload"), onclick: loadEnv }, icon("refresh", "xs"))),
  ];
}

// 拉取基线分支的最新提交（Workspace API 的 sync）：只给有远端、还没推送到自己分支的会话；推送过的用“回到基线分支”。
function canSync(p, s) {
  return !!(p && s && !s.branch && p.base_branch && String(p.source || "").startsWith("https://"));
}

async function syncSession() {
  const p = gitProject();
  const base = sbase();
  toast(t("sync.running", { base: p.base_branch }));
  try {
    const r = await api("POST", gitURL("sync"));
    setSession(r.session);
    if (sbase() !== base) return;
    toast(t("sync.done", { base: p.base_branch, head: String(r.head || "").slice(0, 7) }));
    loadChanges();
    loadEnv();
    if (state.drawer) renderDrawer();
  } catch (ex) { report(ex); }
}

// envConfigValue 是会话选定的环境配置：名字（删掉的标出来）与还没交给 Runtime 的提示。
function envConfigValue(cfg) {
  if (!cfg) return h("span", { class: "muted" }, t("env.configDefault"));
  const env = findEnvironment(cfg.id);
  const name = (env && env.name) || cfg.name || t("envcfg.missing");
  return [
    env ? h("button", { class: "link-btn", onclick: () => openEnvironmentEditor(env) }, name) : h("span", {}, name),
    cfg.deleted ? h("div", { class: "muted small env-note", "data-env-config-deleted": "" }, t("env.configDeletedNote")) : null,
    !cfg.deleted && cfg.changed_since ? h("div", { class: "muted small env-note" }, t("env.configChanged")) : null,
    cfg.handoff === "pending" ? h("span", { class: "chip warn", title: t("envcfg.pendingNote") }, t("env.handoffPending")) : null,
  ];
}

// envStateChip：就绪只看 Runtime 给的 ready（ledger 为 READY、健康已确认、两个期限都没到）；READY 而 ready 为假是“未确认就绪”。
function envStateChip(r) {
  if (r.ready) return h("span", { class: "chip ok" }, h("span", { class: "dot ok" }), t("env.state.ready"));
  if (r.state === "ready") return h("span", { class: "chip warn", title: t("env.unconfirmedTitle") }, t("env.state.unconfirmed"));
  const kind = { creating: "run", destroying: "", destroyed: "", failed: "err", lost: "err" }[r.state];
  const key = ["creating", "destroying", "destroyed", "failed", "lost"].includes(r.state) ? r.state : "unknown";
  return h("span", { class: "chip" + (kind ? " " + kind : "") }, t("env.state." + key));
}

// runtimeEnvBlock 是 Runtime 记下的沙箱环境（EnvironmentService 的只读投影）：最新的一条详细列出，更早的收起来。
// 没有的时间写“未知”，不按最近活动或别的时间去推。
function runtimeEnvBlock(re) {
  const head = h("div", { class: "sp-sub" }, t("env.runtimeEnv"));
  if (!re) return [head, h("div", { class: "empty-line" }, t("env.statusUnknown", { reason: "—" }))];
  const reasonText = (code) => { const k = "env.reason." + code; const v = t(k); return v === k ? code : v; };
  if (re.status === "blocked_external") {
    return [head, h("div", { class: "env-status", "data-env-status": re.status },
      h("span", { class: "chip err mono" }, "blocked_external"), h("span", { class: "muted small" }, t("env.statusBlocked"), " · ", reasonText(re.reason || "unreachable")))];
  }
  if (re.status !== "ok") {
    return [head, h("div", { class: "env-status", "data-env-status": re.status },
      h("span", { class: "chip mono" }, "unknown"),
      h("span", { class: "muted small" }, re.reason === "no_runtime_session" ? t("env.noRuntimeSession") : t("env.statusUnknown", { reason: reasonText(re.reason || "—") })))];
  }
  const records = re.records || [];
  if (!records.length) return [head, h("div", { class: "empty-line", "data-env-status": "ok" }, t("env.noRecords"))];
  const [cur, ...older] = records;
  const when = (iso) => (iso ? fmtTime(iso) : h("span", { class: "muted" }, t("env.unknownValue")));
  const backend = [cur.backend, cur.isolation, cur.runtime].filter(Boolean).join(" · ");
  return [
    head,
    h("div", { class: "env-record", "data-env-status": "ok", "data-env-ref": cur.env_ref },
      kv([
        [t("env.state"), [envStateChip(cur), h("span", { class: "mono small muted", title: cur.env_ref }, cur.env_ref)]],
        [t("env.reused"), cur.reused ? t("env.reusedYes", { at: fmtTime(cur.reused_at) || "—" }) : t("env.reusedNo")],
        [t("env.healthAt"), when(cur.health_confirmed_at)],
        [t("env.expires"), when(cur.expires_at)],
        [t("env.maxUntil"), when(cur.max_until)],
        cur.destroyed_at ? [t("env.destroyedAt"), fmtTime(cur.destroyed_at)] : null,
        backend ? [t("env.backend"), h("span", { class: "small" }, backend)] : null,
      ])),
    older.length ? toggled("env-older", state.envOlderOpen, (v) => { state.envOlderOpen = v; }, t("env.earlier", { n: older.length }),
      h("div", { class: "env-older" }, older.map((r) => h("div", { class: "env-older-row" }, envStateChip(r),
        h("span", { class: "mono small muted ellipsis grow", title: r.env_ref }, r.env_ref), h("span", { class: "muted small" }, fmtTime(r.created_at)))))) : null,
    re.truncated ? h("div", { class: "muted small" }, t("env.truncated")) : null,
  ];
}

function contextSummary() {
  const task = focusTask();
  if (!task) return { text: "—" };
  const d = state.detail.get(task.id);
  const rounds = d && d.state && Array.isArray(d.state.rounds) ? d.state.rounds.length : task.rounds || 0;
  const cost = taskCost(task);
  const usage = latestUsage(task);
  return { text: [usage ? ctxPercent(num(usage.total_tokens), ctxUsable(usage)) : null, rounds ? t("rounds", { n: rounds }) : null, cost ? fmtUSD(cost) : null].filter(Boolean).join(" · ") || "—" };
}

// 上下文占比（Runtime 的 docs/plan/running-task-interaction.md 第 3 节，参考 Claude Code 的 /context）：这次模型调用的上下文里各类内容占多少。
const CTX_CATEGORIES = ["system_prompt", "system_tools", "mcp_tools", "memory", "task_brief", "messages"];

// 这个任务最近一次模型调用的占比；它还没调用过模型（排队中、刚开始）时看上一个任务的。
function latestUsage(task) {
  const at = state.tasks.indexOf(task);
  for (let k = at; k >= 0; k--) {
    const events = state.runs.get(state.tasks[k].id)?.events || [];
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === "context_usage") return events[i].value;
  }
  return null;
}

function ctxTokens(n) {
  if (n >= 1000000) return `${Number((n / 1000000).toFixed(1))}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function ctxPercent(tokens, total) {
  return `${(total > 0 ? (tokens / total) * 100 : 0).toFixed(1)}%`;
}

// 本次预算作为占比的统一分母，不超过模型窗口。具体清理旧工具输出和摘要压缩阈值
// 由事件提供；不能从预算本身推断压缩从何时开始。总量来自供应商，分类按估算比例分摊。
function ctxUsable(usage) {
  const windowTokens = num(usage.window_tokens);
  const line = num(usage.effective_tokens);
  if (windowTokens > 0 && line > 0) return Math.min(windowTokens, line);
  return windowTokens || line;
}

function ctxUsage(usage) {
  const windowTokens = num(usage.window_tokens);
  const usable = ctxUsable(usage);
  const total = num(usage.total_tokens);
  const full = usable || total;
  const byName = new Map((usage.categories || []).map((c) => [c.name, num(c.tokens)]));
  const rows = [...CTX_CATEGORIES.map((name) => [name, byName.get(name) || 0, t(`ctx.cat.${name}`)]), ["free", Math.max(0, usable - total), t("ctx.free")]];
  const tools = usage.tools || [];
  const segment = (name, tokens) => {
    const seg = h("span", { class: "ctx-segment", "data-cat": name, title: `${t(name === "free" ? "ctx.free" : `ctx.cat.${name}`)} ${ctxTokens(tokens)}` });
    seg.style.width = `${full > 0 ? tokens / full * 100 : 0}%`;
    return seg;
  };
  return h("div", { class: "ctx-usage" },
    h("div", { class: "ctx-budget-title" }, t("ctx.usageTitle")),
    h("div", { class: "ctx-head" },
      h("span", { class: "ctx-used" }, t("ctx.used", { used: ctxTokens(total), usable: ctxTokens(usable) })),
      h("span", { class: "ctx-pct-total" }, ctxPercent(total, full))),
    h("div", { class: "ctx-bar", role: "img", "aria-label": t("ctx.used", { used: ctxTokens(total), usable: ctxTokens(usable) }) },
      rows.filter(([,tokens]) => tokens > 0).map(([name, tokens]) => segment(name, tokens))),
    usable > 0 && total > usable ? h("div", {class:"ctx-overflow small",role:"status"},t("ctx.overBudget",{n:ctxTokens(total-usable)})) : null,
    h("div", { class: "ctx-rows" }, rows.map(([name, tokens, label]) => h("div", { class: "ctx-row", "data-cat": name },
      h("span", { class: "ctx-dot", "data-cat": name, "data-empty": tokens <= 0 ? "true" : null }),
      h("span", { class: "ctx-label" }, label),
      h("span", { class: "ctx-num" }, ctxTokens(tokens)),
      h("span", { class: "ctx-pct" }, ctxPercent(tokens, full))))),
    h("div", { class: "ctx-line muted small" },
      usage.window_source === "effective_fallback" ? t("ctx.unknownWindow", {usable:ctxTokens(usable)}) : windowTokens > 0 ? t("ctx.window", { window: ctxTokens(windowTokens), usable: ctxTokens(usable) }) : t("ctx.compactionLine", { n: ctxTokens(usable) }),
      (usage.applied || []).length ? ` · ${t("ctx.applied", { steps: usage.applied.join(t("list.sep")) })}` : ""),
    (num(usage.mask_at_tokens)>0 || num(usage.summarize_at_tokens)>0) ? h("div", {class:"ctx-thresholds muted small"},
      [num(usage.mask_at_tokens)>0 ? t("ctx.maskAt",{n:ctxTokens(num(usage.mask_at_tokens))}) : "",num(usage.summarize_at_tokens)>0 ? t("ctx.summarizeAt",{n:ctxTokens(num(usage.summarize_at_tokens))}) : ""].filter(Boolean).join(" · ")) : null,
    tools.length ? toggled("ctx-tools", state.ctxToolsOpen, (v) => { state.ctxToolsOpen = v; }, t("ctx.tools"),
      tools.map((x) => h("div", { class: "ctx-tool" }, h("span", { class: "mono small" }, x.name), x.mcp ? h("span", { class: "chip" }, "MCP") : null, h("span", { class: "grow" }), h("span", { class: "ctx-num" }, ctxTokens(num(x.tokens)))))) : null,
  );
}

// details 重画时保持展开。
function toggled(cls, open, remember, title, body) {
  const el = h("details", { class: cls, open: open || null }, h("summary", {}, title), body);
  el.addEventListener("toggle", () => remember(el.open));
  return el;
}

function contextBody() {
  const task = focusTask();
  if (!task) return h("div", { class: "empty-line" }, t("ctx.empty"));
  const usage = latestUsage(task);
  return [
    usage ? ctxUsage(usage) : h("div", { class: "empty-line" }, t("ctx.noUsage")),
    toggled("task-details", state.detailsOpen, (v) => { state.detailsOpen = v; }, t("ctx.details"), taskDetails(task)),
  ];
}

function taskDetails(task) {
  const d = state.detail.get(task.id);
  const s = d && d.state;
  if (!s) return [h("div", { class: "goal" }, task.message), h("div", { class: "empty-line" }, t("ctx.loading"))];
  const c = s.constraints || {};
  const chips = [];
  if (c.effect_ceiling) {
    const lv = SANDBOX.find((x) => x.id === c.effect_ceiling);
    chips.push(h("span", { class: "chip" + (c.effect_ceiling === "read" ? " info" : "") }, lv ? lv.label : c.effect_ceiling));
  }
  if (c.budget_usd) chips.push(h("span", { class: "chip" }, t("ctx.budget", { cost: fmtUSD(num(c.budget_usd)) })));
  if (c.model_preference) chips.push(h("span", { class: "chip" }, t("ctx.model", { label: modelLabel(c.model_preference) })));
  for (const [k, v] of Object.entries(c)) {
    if (!["effect_ceiling", "budget_usd", "model_preference"].includes(k)) chips.push(h("span", { class: "chip mono" }, `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`));
  }
  const list = (title, items, max = 6) => {
    if (!Array.isArray(items) || !items.length) return null;
    const shown = items.slice(-max);
    return [h("div", { class: "sp-sub" }, `${title} · ${items.length}`), h("ul", { class: "sp-list" }, shown.map((x) => h("li", {}, String(x)))),
      items.length > max ? h("div", { class: "empty-line" }, t("ctx.older", { n: items.length - max })) : null];
  };
  const rounds = Array.isArray(s.rounds) ? s.rounds : [];
  // stage_goal 是 Runtime 写的文字；翻译要用的代码在同一轮的 stage_started 事件里。
  const stages = (state.runs.get(task.id)?.events || []).filter((e) => e.type === "stage_started");
  const roundGoal = (r) => {
    const stage = stages.find((e) => pick(e.value, "round_seq") === r.seq);
    return (stage && goalText(stage.value)) || r.stage_goal || "—";
  };
  return [
    h("div", { class: "goal" }, s.goal || task.message),
    h("div", { class: "sp-sub" }, t("ctx.doneWhen")),
    h("div", { class: "muted done-when" }, doneWhenText(s) || "—"),
    chips.length ? [h("div", { class: "sp-sub" }, t("ctx.constraints")), h("div", { class: "chip-row" }, chips)] : null,
    list(t("ctx.milestones"), s.milestones),
    list(t("ctx.facts"), s.facts),
    list(t("ctx.assumptions"), s.assumptions),
    list(t("ctx.questions"), s.open_questions),
    rounds.length ? [h("div", { class: "sp-sub" }, t("ctx.rounds")), h("div", { class: "rounds" }, rounds.map((r) => h("div", { class: "round-row" },
      h("span", { class: "n" }, r.seq), h("span", { class: "g ellipsis", title: roundGoal(r) }, roundGoal(r)),
      r.verdict ? verdictChip(r.verdict) : r.status && r.status !== "completed" ? h("span", { class: "spinner" }) : null,
      r.cost_usd ? h("span", { class: "c" }, fmtUSD(num(r.cost_usd))) : null)))] : null,
  ];
}

// 各轮的重要输出（Runtime 的 docs/plan/running-task-interaction.md 第 4 节）：按任务、Round 分组的重要文件与重要答案；全文在对话里。
function outputRounds() {
  const out = [];
  for (const task of state.tasks) {
    const s = state.detail.get(task.id)?.state;
    for (const r of (s && Array.isArray(s.rounds) ? s.rounds : [])) {
      const hl = r.highlights;
      if (hl && ((hl.files || []).length || (hl.answers || []).length)) out.push({ task, seq: r.seq, files: hl.files || [], answers: hl.answers || [] });
    }
  }
  return out;
}

// 已结束的任务的 Task State 平时不取；右栏要汇总时才取。
const detailAsked = new Set();
function askDetails() {
  for (const task of state.tasks) {
    const key = `${sbase()}/${task.id}`;
    if (!state.detail.has(task.id) && !detailAsked.has(key)) {
      detailAsked.add(key);
      loadDetail(task);
    }
  }
}

function outputSummary() {
  const n = outputRounds().length;
  return { text: n ? t("rounds", { n }) : "—" };
}

function outputBody() {
  askDetails();
  const rounds = outputRounds();
  if (!rounds.length) return h("div", { class: "empty-line" }, t("output.empty"));
  return rounds.map((r) => h("div", { class: "out-round", "data-task": r.task.id, "data-round": r.seq },
    h("div", { class: "out-round-h" },
      h("span", { class: "grow ellipsis", title: r.task.message }, t("output.round", { n: r.seq }), " · ", r.task.message),
      h("button", { class: "btn ghost xs out-goto", title: t("output.inThread"), onclick: () => scrollToTurn(r.task.id) }, icon("chevron", "xs"))),
    r.files.length ? [h("div", { class: "sp-sub" }, t("output.files")), r.files.map((f) => h("div", { class: "out-file" },
      h("button", { class: "mono small out-path", title: t("env.browse"), onclick: () => { state.filesPath = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : ""; openDrawer("files"); } }, f.path),
      f.why ? h("div", { class: "out-why muted small" }, f.why) : null))] : null,
    r.answers.length ? [h("div", { class: "sp-sub" }, t("output.answers")), r.answers.map((a) => h("div", { class: "out-answer" }, h("div", { class: "out-text" }, a)))] : null,
  ));
}

function changeStats() {
  const files = state.changes ? state.changes.files : [];
  return { files, added: files.reduce((n, f) => n + f.added, 0), deleted: files.reduce((n, f) => n + f.deleted, 0) };
}

function changesSummary() {
  if (!state.changes) return { busy: true };
  const { files, added, deleted } = changeStats();
  if (!files.length) return { text: t("env.clean") };
  return { added, deleted, text: t("files.count", { n: files.length }) };
}

function changesBody() {
  if (!state.changes) return h("div", { class: "empty-line" }, t("common.loading"));
  const { files } = changeStats();
  const p = gitProject();
  const s = gitSessionState();
  const max = 12;
  return [
    files.length
      ? h("div", {}, files.slice(0, max).map((f) => h("button", { class: "file-row", title: f.path, onclick: () => openDrawer("changes", { focus: f.path }) },
        icon("file", "xs"), h("span", { class: "p ellipsis" }, f.path),
        f.binary ? h("span", { class: "muted small" }, t("changes.binary")) : [h("span", { class: "stat-add" }, `+${f.added}`), h("span", { class: "stat-del" }, `−${f.deleted}`)])),
      files.length > max ? h("div", { class: "empty-line" }, t("changes.more", { n: files.length - max })) : null)
      : h("div", { class: "empty-line" }, t("changes.none")),
    h("div", { class: "sp-actions" },
      files.length ? h("button", { class: "btn primary xs", onclick: () => openDrawer("changes") }, icon("diff", "xs"), t("changes.reviewCommit")) : null,
      files.length && canWriteRepo() && p.repo && connection(p.git_provider) ? h("button", { class: "btn xs", onclick: () => openDrawer("changes", { focus: "publish" }) },
        badge(p.git_provider, "xs"), s.pr_number ? t("publish.pushTo", { rn: requestName(p), n: s.pr_number }) : t("publish.pushOpen", { rn: requestName(p) })) : null,
      files.length ? h("a", { class: "btn xs", href: gitURL("patch"), download: `${s.workspace_id}.patch` }, icon("download", "xs"), t("changes.patch")) : null,
      h("button", { class: "btn ghost xs", onclick: () => openDrawer("history") }, icon("history", "xs"), t("drawer.history"))),
  ];
}

function backgroundSummary() {
  const n = state.active.length;
  return n ? { busy: true, text: t("bg.count", { n }) } : { text: t("bg.idle") };
}

function backgroundBody() {
  if (!state.active.length) return h("div", { class: "empty-line" }, t("activity.empty"));
  return h("div", {}, state.active.map((a) => h("div", { class: "bg-row", title: t("bg.open"), onclick: () => jumpTo(a.project_id, a.session_id, a.task.id) },
    a.task.status === "TASK_STATUS_RUNNING" ? h("span", { class: "spinner" }) : icon("clock", "sm"),
    h("div", { class: "grow" }, h("div", { class: "t" }, a.task.message),
      h("div", { class: "m" }, `${a.project_name} / ${a.session_title || t("session.untitled")} · ${(STATUS[a.task.status] || [a.task.status])[0]} · ${fmtAgo(a.task.created_at)}`)),
    h("button", { class: "btn ghost xs icon-only", title: t("common.stop"), onclick: (e) => { e.stopPropagation(); cancelTask(a.task.id, sessionURL(a.project_id, a.session_id)); } }, icon("x", "xs")),
  )));
}

async function jumpTo(projectId, sessionId, taskId) {
  if (!inSession() || state.project.id !== projectId || state.session.id !== sessionId) await openSession(projectId, sessionId);
  requestAnimationFrame(() => scrollToTurn(taskId));
}

// ---------------------------------------------------------------- 详情抽屉

// 抽屉是 HeroUI 的 Drawer（ui/chat/workspace-drawer.tsx），三个视图用 Tabs 切换；视图的内容仍由这里画：
// 组件给每个视图一个宿主元素（onPanel）。chat-ui.js 还没到时用原生的抽屉。
let drawerIsland = null;
let drawerView = null;

function openDrawer(tab, opts = {}) {
  if (!sbase()) return;
  closePop();
  const island = !!sideIsland?.module?.mountWorkspaceDrawer;
  if (ui.drawer && !ui.drawer.island) closeDrawer();
  state.drawer = { tab, focus: opts.focus || null };
  if (island) {
    ui.drawer = { island: true };
    renderDrawer();
    return;
  }
  const scrim = h("div", { class: "scrim", onclick: closeDrawer });
  const el = h("div", { class: "drawer", role: "dialog", "aria-label": t("drawer.title") });
  ui.drawer = { scrim, el };
  document.body.append(scrim, el);
  renderDrawer();
}

function closeDrawer() {
  if (!ui.drawer) return;
  const island = ui.drawer.island;
  if (!island) { ui.drawer.scrim.remove(); ui.drawer.el.remove(); }
  ui.drawer = null;
  state.drawer = null;
  if (island && drawerIsland) drawerIsland.handle.update(drawerProps());
}

function drawerProps() {
  const d = state.drawer;
  const n = state.changes ? state.changes.files.length : 0;
  return {
    open: !!d, label: t("drawer.title"), title: state.session?.title || t("session.untitled"), subtitle: state.project?.name || "",
    closeLabel: t("drawer.close"), tab: d ? d.tab : drawerView?.tab || "changes",
    tabs: [
      { id: "changes", icon: "diff", label: t("sp.changes"), count: n },
      { id: "files", icon: "folder", label: t("drawer.files") },
      { id: "history", icon: "history", label: t("drawer.history") },
    ],
    onTab: (id) => { if (!state.drawer) return; state.drawer.tab = id; state.drawer.focus = null; renderDrawer(); },
    onClose: closeDrawer,
    onPanel: (element, id) => { drawerView = { element, tab: id }; if (state.drawer && state.drawer.tab === id) drawView(element); },
  };
}

function drawView(body) {
  const d = state.drawer;
  if (d.tab === "changes") drawChanges(body, d.focus);
  else if (d.tab === "files") {
    const targetPath = d.focus ? (d.focus.includes("/") ? d.focus.slice(0, d.focus.lastIndexOf("/")) : "") : state.filesPath;
    loadFiles(body, targetPath, d.focus);
  } else loadHistory(body);
}

function renderDrawer() {
  const d = state.drawer;
  if (!d || !ui.drawer) return;
  if (ui.drawer.island) {
    const props = drawerProps();
    if (drawerIsland) drawerIsland.handle.update(props);
    else {
      const host = h("div", { class: "drawer-island" });
      document.body.append(host);
      drawerIsland = { host, handle: sideIsland.module.mountWorkspaceDrawer(host, props) };
    }
    // 同一个视图重画（提交、推送之后）：宿主还在，直接重画；换了视图的由 onPanel 画。
    if (drawerView && drawerView.tab === d.tab && drawerView.element.isConnected) drawView(drawerView.element);
    return;
  }
  const n = state.changes ? state.changes.files.length : 0;
  const tab = (key, ic, label, extra) => h("button", { class: "dtab" + (d.tab === key ? " active" : ""), onclick: () => { d.tab = key; d.focus = null; renderDrawer(); } }, icon(ic, "sm"), label, extra);
  const body = h("div", { class: "drawer-body" });
  ui.drawer.el.replaceChildren(
    h("div", { class: "drawer-head" },
      h("span", { class: "h ellipsis", title: state.project.name }, state.session.title || t("session.untitled")),
      tab("changes", "diff", t("sp.changes"), n ? h("span", { class: "n" }, n) : null),
      tab("files", "folder", t("drawer.files")),
      tab("history", "history", t("drawer.history")),
      h("span", { class: "grow" }),
      h("button", { class: "btn ghost sm icon-only", title: t("drawer.close"), onclick: closeDrawer }, icon("x", "sm"))),
    body,
  );
  if (d.tab === "changes") drawChanges(body, d.focus);
  else if (d.tab === "files") loadFiles(body, state.filesPath);
  else loadHistory(body);
}

async function drawChanges(body, focus) {
  body.replaceChildren(h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("changes.loading")));
  let data;
  const requestURL = gitURL("changes");
  try {
    if (isMulti() && !selectedRepo()) { body.replaceChildren(h("div", { class: "muted" }, t("repos.empty"))); return; }
    data = await api("GET", requestURL);
    if (requestURL !== gitURL("changes")) return;
    state.changes = data;
    scheduleChrome();
  } catch (ex) {
    body.replaceChildren(h("div", { class: "error-box" }, ex.message));
    return;
  }
  const busy = !!currentTask();
  const parts = [];
  if (!canWriteRepo()) parts.push(h("div", { class: "chip", "data-repo-readonly": "" }, t("repos.readOnly")));
  let commitInput = null;
  if (!data.files.length) {
    parts.push(h("div", { class: "card" },
      h("div", { class: "card-title" }, icon("check", "sm"), t("changes.cleanTitle")),
      h("div", { class: "muted" }, t("changes.branch"), h("span", { class: "mono" }, data.branch || "—"), " · HEAD ", h("span", { class: "mono" }, (data.head || "").slice(0, 10)))));
  } else {
    const added = data.files.reduce((n, f) => n + f.added, 0);
    const deleted = data.files.reduce((n, f) => n + f.deleted, 0);
    commitInput = textField({ class: "field", placeholder: t("commit.ph"), "aria-label": t("commit.ph"), value: lastMessage() });
    const commit = h("button", { class: "btn primary sm", "data-git-commit": "", disabled: busy || !canWriteRepo(), onclick: async () => {
      commit.disabled = true;
      try {
        const r = await api("POST", gitURL("commit"), { message: commitInput.value });
        toast(t("commit.done", { hash: r.head.slice(0, 8) }));
        await loadChanges();
        loadEnv();
        renderDrawer();
      } catch (ex) { commit.disabled = false; report(ex); }
    } }, icon("commit", "sm"), t("commit.btn"));
    parts.push(h("div", { class: "card" },
      h("div", { class: "card-title" }, t("changes.title", { n: data.files.length }), h("span", { class: "stat-add" }, `+${added}`), h("span", { class: "stat-del" }, `−${deleted}`),
        busy ? h("span", { class: "chip run" }, h("span", { class: "spinner" }), t("changes.busy")) : null),
      h("div", { class: "actions" }, h("div", { class: "grow" }, commitInput), commit,
        h("a", { class: "btn sm", href: gitURL("patch"), download: `${state.session.workspace_id}.patch` }, icon("download", "sm"), t("changes.patch")),
        h("button", { class: "btn sm danger", disabled: busy, onclick: discard }, icon("trash", "sm"), t("changes.discard"))),
    ));
  }
  const pub = publishCard(busy, data.files.length > 0);
  if (pub) parts.push(pub.card);
  parts.push(...renderDiff(data.diff));
  if (data.truncated) parts.push(h("div", { class: "muted" }, t("changes.truncated")));
  body.replaceChildren(...parts);
  if (focus === "commit" && commitInput) commitInput.focus();
  else if (focus === "publish" && pub) pub.title.focus();
  else if (focus) {
    const el = [...body.querySelectorAll(".diff-file")].find((x) => x.getAttribute("data-path") === focus);
    if (el) { el.scrollIntoView({ block: "start" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1600); }
  }
}

async function discard() {
  if (!(await askConfirm({ message: t("changes.discardConfirm") }))) return;
  try {
    await api("POST", gitURL("discard"));
    toast(t("changes.discarded"));
    await loadChanges();
    loadEnv();
    renderDrawer();
  } catch (ex) { report(ex); }
}

function lastMessage() {
  // 默认提交说明：最近一条像样的任务描述（跳过“-”这类过短的）。
  const task = [...state.tasks].reverse().find((x) => x.message.trim().length > 3);
  return task ? task.message.trim().split("\n")[0].slice(0, 72) : "";
}

// publishCard 是“推送并开草稿 PR/MR”：一个会话一个 agent/* 分支、一个 PR（GitLab 叫 Merge Request）。
function publishCard(busy, dirty) {
  const p = gitProject();
  const s = gitSessionState();
  if (!p.repo || !canWriteRepo()) return null;
  const info = providerInfo(p.git_provider);
  const rn = requestName(p);
  if (!connection(p.git_provider)) {
    return {
      card: h("div", { class: "card" },
        h("div", { class: "card-title" }, badge(p.git_provider, "sm"), h("span", { class: "mono grow ellipsis" }, p.repo)),
        h("div", { class: "muted" }, t("publish.connectFirst", { name: info.name, rn })),
        info.configured ? h("div", { class: "actions" }, h("a", { class: "btn sm primary", href: `/api/auth/${p.git_provider}/login?link=1` }, t("account.connectTo", { name: info.name }))) : null),
      title: null,
    };
  }
  const title = textField({ class: "field", placeholder: t("publish.titlePh", { rn }), "aria-label": t("publish.titlePh", { rn }), value: s.title || lastMessage() });
  const out = h("div", {});
  const label = s.pr_number ? t("publish.pushTo", { rn, n: s.pr_number }) : t("publish.pushDraft", { rn });
  const push = h("button", { class: "btn primary sm", disabled: busy, onclick: async () => {
    push.disabled = true;
    push.lastChild.textContent = t("publish.pushing");
    try {
      const r = await api("POST", gitURL("publish"), { title: title.value });
      setSession(r.session);
      toast(r.created ? t("publish.opened", { rn, n: r.pr_number }) : t("publish.pushed", { branch: r.branch }));
      renderTopbar();
      renderSide();
      await loadChanges();
      loadEnv();
      renderDrawer();
    } catch (ex) {
      push.disabled = false;
      push.lastChild.textContent = label;
      if (ex.message !== "unauthorized") out.replaceChildren(h("div", { class: "error-box" }, ex.message));
    }
  } }, badge(p.git_provider, "sm"), h("span", {}, label));
  const card = h("div", { class: "card" },
    h("div", { class: "card-title" }, badge(p.git_provider, "sm"), h("a", { class: "mono grow ellipsis", href: repoURL(p), target: "_blank", rel: "noopener" }, p.repo),
      s.pr_url ? h("a", { class: "chip ok", href: s.pr_url, target: "_blank", rel: "noopener" }, `${rn} #${s.pr_number}`, icon("external", "xs")) : null),
    h("div", { class: "muted" }, s.branch
      ? t(dirty ? "publish.updateDirty" : "publish.update", { branch: s.branch, rn })
      : t("publish.new", { base: p.base_branch || t("publish.baseBranch"), rn })),
    h("div", { class: "actions" }, h("div", { class: "grow" }, title), push),
    out,
  );
  return { card, title };
}

function renderDiff(text) {
  const files = [];
  let cur = null;
  let oldNo = 0, newNo = 0;
  for (const line of String(text || "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/ b\/(.*)$/);
      cur = { path: m ? m[1] : line, rows: [], added: 0, deleted: 0 };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode|Binary files)/.test(line)) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]); newNo = Number(hunk[2]);
      cur.rows.push(h("tr", { class: "hunk" }, h("td", { class: "ln" }), h("td", { class: "ln" }), h("td", { class: "code" }, line)));
    } else if (line.startsWith("+")) {
      cur.added++;
      cur.rows.push(h("tr", { class: "add" }, h("td", { class: "ln" }), h("td", { class: "ln" }, newNo++), h("td", { class: "code" }, line)));
    } else if (line.startsWith("-")) {
      cur.deleted++;
      cur.rows.push(h("tr", { class: "del" }, h("td", { class: "ln" }, oldNo++), h("td", { class: "ln" }), h("td", { class: "code" }, line)));
    } else if (line.startsWith(" ") || line === "") {
      if (line === "" && !cur.rows.length) continue;
      cur.rows.push(h("tr", {}, h("td", { class: "ln" }, oldNo++), h("td", { class: "ln" }, newNo++), h("td", { class: "code" }, line || " ")));
    }
  }
  return files.map((f) => {
    const box = h("div", { class: "diff-file", "data-path": f.path });
    box.append(
      h("button", { class: "diff-head", onclick: () => box.classList.toggle("collapsed") }, icon("file", "sm"), h("span", { class: "grow ellipsis" }, f.path),
        h("span", { class: "stat-add" }, `+${f.added}`), h("span", { class: "stat-del" }, `−${f.deleted}`)),
      h("div", { class: "diff-body" }, h("table", { class: "diff-table" }, h("tbody", {}, f.rows))),
    );
    return box;
  });
}

// changedPaths 是“改动”里列出的文件（文件树上标出来；改名的按新路径）。
function changedPaths() {
  const prefix = isMulti() ? selectedRepo()?.path || "" : "";
  return new Set((state.changes ? state.changes.files : []).map((f) => join(prefix, String(f.path).replace(/^.* => /, ""))));
}

async function loadFiles(body, path, focusFile = null) {
  state.filesPath = path;
  let entries;
  try {
    entries = await api("GET", `${sbase()}/tree?path=${encodeURIComponent(path)}`);
  } catch (ex) {
    body.replaceChildren(h("div", { class: "error-box" }, ex.message));
    return;
  }
  const parts = path ? path.split("/") : [];
  const viewer = h("div", {});
  const changes = changedPaths();
  body.replaceChildren(
    h("div", { class: "card" },
      h("div", { class: "crumbs" }, h("button", { onclick: () => loadFiles(body, "") }, state.session.workspace_id),
        parts.map((p, i) => [h("span", {}, "/"), h("button", { onclick: () => loadFiles(body, parts.slice(0, i + 1).join("/")) }, p)])),
      entries.length ? h("div", {}, entries.map((e) => {
        const full = join(path, e.name);
        const changed = e.dir ? [...changes].some((c) => c.startsWith(full + "/")) : changes.has(full);
        return h("button", {
          class: "tree-item" + (changed ? " changed" : ""), "data-path": full,
          onclick: () => (e.dir ? loadFiles(body, full) : showFile(viewer, full)),
        }, icon(e.dir ? "folder" : "file", "sm"), e.name,
        changed ? h("span", { class: "chip run tree-mark", title: t("files.changedTitle") }, e.dir ? "•" : t("files.changed")) : null,
        e.dir ? null : h("span", { class: "size" }, fmtSize(e.size)));
      })) : h("div", { class: "muted" }, t("files.empty")),
    ),
    viewer,
  );
  if (focusFile) showFile(viewer, focusFile);
}

function join(a, b) {
  return a ? `${a}/${b}` : b;
}

async function showFile(viewer, path) {
  viewer.replaceChildren(h("div", { class: "row muted" }, h("span", { class: "spinner" }), t("common.loading")));
  try {
    const f = await api("GET", `${sbase()}/file?path=${encodeURIComponent(path)}`);
    const head = h("div", { class: "row" }, icon("file", "sm"), h("strong", { class: "mono grow ellipsis" }, path),
      changedPaths().has(path) ? h("button", { class: "btn xs", "data-action": "file-diff", onclick: () => openDrawer("changes", { focus: isMulti() ? path.slice((selectedRepo()?.path.length || 0) + 1) : path }) }, icon("diff", "xs"), t("files.viewDiff")) : null,
      h("span", { class: "muted" }, fmtSize(f.size || 0)));
    const content = f.binary ? h("div", { class: "muted" }, t("files.binary"))
      : f.too_large ? h("div", { class: "muted" }, t("files.tooLarge"))
        : h("pre", { class: "code-view" }, f.content.replace(/\n$/, "").split("\n").map((l) => h("span", {}, l || " ")));
    viewer.replaceChildren(h("div", { class: "col" }, head, content));
  } catch (ex) {
    viewer.replaceChildren(h("div", { class: "error-box" }, ex.message));
  }
}

// 提交记录：最近的 limit 个（Workspace API 的 GetLog 最多 200 个，没有游标），“显示更早的”时多取。会话开始时的提交标为“会话起点”，
// 在它之后的是这个会话自己的提交（起点不在这一页里时不标，免得猜错）。
const HISTORY_STEP = 30;
const HISTORY_MAX = 200;

async function loadHistory(body, limit = HISTORY_STEP) {
  try {
    const commits = await api("GET", gitURL("log", { limit }));
    const start = gitSessionState().base_commit || "";
    const at = start ? commits.findIndex((c) => c.hash === start) : -1;
    const rows = commits.map((c, i) => h("div", { class: "commit-row", "data-hash": c.hash },
      h("span", { class: "hash" }, c.hash.slice(0, 7)),
      h("div", { class: "grow" }, h("div", {}, c.subject), h("div", { class: "muted small" }, `${c.author} · ${fmtTime(c.date)}`)),
      i < at ? h("span", { class: "chip run", "data-own": "" }, t("history.own")) : i === at ? h("span", { class: "chip", "data-start": "" }, t("history.start")) : null,
    ));
    const more = commits.length >= limit && limit < HISTORY_MAX
      ? h("button", { class: "btn ghost sm", "data-action": "history-more", onclick: () => loadHistory(body, Math.min(limit + HISTORY_STEP, HISTORY_MAX)) }, t("history.more"))
      : commits.length >= HISTORY_MAX ? h("div", { class: "muted small" }, t("history.capped", { n: HISTORY_MAX })) : null;
    body.replaceChildren(h("div", { class: "card" }, commits.length ? rows : h("div", { class: "muted" }, t("history.none")), more));
  } catch (ex) {
    body.replaceChildren(h("div", { class: "error-box" }, ex.message));
  }
}

async function resetBranch() {
  const p = gitProject();
  const s = gitSessionState();
  if (!(await askConfirm({ message: t("env.resetConfirm", { base: p.base_branch, branch: s.branch }) }))) return;
  try {
    const r = await api("POST", gitURL("reset-branch"));
    setSession(r.session);
    toast(t("env.resetDone", { base: p.base_branch }));
    renderTopbar();
    loadChanges();
    loadEnv();
  } catch (ex) { report(ex); }
}

// A selection scopes Git operations only. File browsing and agent tasks see the whole workspace.
function isMulti() { return state.project?.layout === "WORKSPACE_LAYOUT_MULTI"; }
function selectedRepo() { return state.repos.find((repo) => repo.name === state.repoName); }
function canWriteRepo() { return !isMulti() || selectedRepo()?.access === "REPO_ACCESS_WRITE"; }
function gitURL(endpoint, params = {}) {
  const query = new URLSearchParams(params);
  if (isMulti()) query.set("repo", state.repoName);
  return `${sbase()}/${endpoint}${query.size ? "?" + query : ""}`;
}
function gitProject() {
  if (!isMulti()) return state.project;
  const repo = selectedRepo();
  return { ...state.project, source: repo?.url || "", repo: repo?.remote_repo || "", git_provider: repo?.git_provider || "", base_branch: repo?.state?.base_branch || "" };
}
function gitSessionState() {
  if (!isMulti()) return state.session;
  return { ...state.session, branch: "", pr_url: "", pr_number: 0, base_commit: "", ...selectedRepo()?.state, ...state.session?.repo_states?.[state.repoName] };
}
function workspaceRepoBase(p = state.project, session = state.session) {
  return session ? sessionURL(p.id, session.id) : `/api/projects/${p.id}`;
}
function installWorkspaceRepos(repos) {
  state.repos = repos;
  if (!repos.some((r) => r.name === state.repoName)) state.repoName = (repos.find((r) => r.primary) || repos[0])?.name || "";
}
async function loadWorkspaceRepos() {
  if (!isMulti()) return;
  const base = workspaceRepoBase();
  try {
    const data = await api("GET", `${base}/repos`);
    if (!state.project || workspaceRepoBase() !== base) return;
    installWorkspaceRepos(data.repos || []);
    renderTopbar();
  } catch (ex) { report(ex); }
}

function openWorkspaceRepos(project, session) {
  const base = workspaceRepoBase(project, session);
  const list = h("div", { class: "col", "data-workspace-repos": "" });
  const error = h("div", { class: "err-text", role: "alert" });
  const name = textField({ class: "field", "aria-label": t("repos.name"), maxlength: 64 });
  const path = textField({ class: "field", "aria-label": t("repos.path"), maxlength: 64 });
  const url = textField({ class: "field", "aria-label": t("new.url"), placeholder: "https://github.com/owner/repo.git" });
  const ref = textField({ class: "field", "aria-label": t("env.branch"), placeholder: t("new.branchPh") });
  const access = selectField({ label: t("repos.access"), attrs: { "data-repo-access": "" },
    options: [{ value: "REPO_ACCESS_READ", label: t("repos.readOnly") }, { value: "REPO_ACCESS_WRITE", label: t("repos.writable") }] });
  const primary = checkField({ text: t("repos.primary") });
  const attach = h("button", { class: "btn primary", "data-repo-attach": "" }, t("repos.attach"));
  const close = h("button", { class: "btn ghost" }, t("common.close"));
  let running = false;
  const dialog = h("dialog", {},
    h("div", { class: "d-head" }, h("h2", {}, t("repos.manage"))),
    h("div", { class: "d-body col" }, h("div", { class: "muted" }, t(session ? "repos.sessionHint" : "repos.baselineHint")), list,
      h("label", { class: "lbl" }, t("new.url")), url,
      h("div", { class: "row" }, h("label", { class: "grow lbl" }, t("repos.name"), name), h("label", { class: "grow lbl" }, t("repos.path"), path)),
      h("label", { class: "lbl" }, t("env.branch")), ref,
      h("label", { class: "lbl" }, t("repos.access")), access,
      primary, error),
    h("div", { class: "d-foot" }, close, attach));
  close.onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove());
  url.addEventListener("change", () => {
    const guess = url.value.trim().split("/").pop().replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
    if (!name.value) name.value = guess;
    if (!path.value) path.value = guess;
  });
  const busy = () => running || (session && !!state.tasks.find((task) => !TERMINAL.has(statusOf(task)) && state.session?.id === session.id));
  async function refresh() {
    const data = await api("GET", `${base}/repos`);
    list.replaceChildren(...(data.repos.length ? data.repos.map((repo) => h("div", { class: "card row", "data-repo-name": repo.name },
      h("div", { class: "grow" }, h("strong", {}, repo.name), " ", h("span", { class: "mono muted" }, repo.path),
        h("div", { class: "small muted" }, repo.url),
        h("span", { class: "chip" }, t(repo.access === "REPO_ACCESS_WRITE" ? "repos.writable" : "repos.readOnly")),
        repo.primary ? h("span", { class: "chip" }, t("repos.primary")) : null),
      h("button", { class: "btn danger sm", disabled: busy(), onclick: () => detach(repo) }, t("repos.detach")))) : [h("div", { class: "muted" }, t("repos.empty"))]));
    if (state.project?.id === project.id && workspaceRepoBase() === base) {
      installWorkspaceRepos(data.repos); renderTopbar(); loadChanges(); if (state.drawer) renderDrawer();
    }
    attach.disabled = busy();
  }
  async function detach(repo) {
    if (busy() || !(await askConfirm({ message: t("repos.detachConfirm", { name: repo.name }) }))) return;
    running = true; attach.disabled = true; error.textContent = "";
    try {
      let result;
      try { result = await api("POST", `${base}/repos/${encodeURIComponent(repo.name)}/detach`, { discard_changes: false }); }
      catch (ex) {
        if (ex.code !== "repo_dirty" || !(await askConfirm({ message: t("repos.discardConfirm", { name: repo.name }) }))) throw ex;
        result = await api("POST", `${base}/repos/${encodeURIComponent(repo.name)}/detach`, { discard_changes: true });
      }
      toast(t("repos.detached", { files: result.discardedFiles || 0, commits: result.discardedCommits || 0 }));
    } catch (ex) { error.textContent = ex.message; }
    finally { running = false; await refresh().catch((ex) => { error.textContent = ex.message; }); }
  }
  attach.onclick = async () => {
    if (busy()) return;
    running = true; attach.disabled = true; attach.textContent = t("repos.attaching"); error.textContent = "";
    try {
      await api("POST", `${base}/repos`, { repo: { name: name.value.trim(), url: url.value.trim(), ref: ref.value.trim(), path: path.value.trim(), access: access.value, primary: primary.checked } });
      name.value = path.value = url.value = ref.value = ""; primary.checked = false;
    } catch (ex) { error.textContent = ex.message; }
    finally { running = false; attach.textContent = t("repos.attach"); await refresh().catch((ex) => { error.textContent = ex.message; }); }
  };
  showDialog(dialog);
  refresh().catch((ex) => { error.textContent = ex.message; });
}

// ---------------------------------------------------------------- 项目

function openNewProject(initial) {
  closePop();
  if (document.querySelector("dialog.new-workspace")) return;
  const conns = gitConnections();
  let mode = initial === "multi" ? "git" : initial || "git";
  let sample = state.samples[0]?.id || "";
  let provider = conns[0]?.provider || "";
  const repoCache = new Map();
  const repoRequests = new AbortController();
  const selected = new Map();
  const completed = new Set();
  let filter = "", created = null, running = false;
  const name = textField({ class: "field", placeholder: t("new.name"), "aria-label": t("new.name"), maxlength: 80 });
  const gitUrl = textField({ class: "field", placeholder: "https://github.com/owner/repo.git", "aria-label": t("new.url") });
  const branch = textField({ class: "field", placeholder: t("new.branchPh"), "aria-label": t("env.branch") });
  const err = h("div", { class: "err-text", role: "alert" });
  const progress = h("div", { class: "workspace-progress", role: "status", "aria-live": "polite" });
  const seg = segmentField({ label: t("new.source"), className: "workspace-source-tabs", size: "lg", selected: mode, onChange: (key) => { mode = key; draw(); },
    items: [["git", "branch", conns.length ? t("new.myRepos") : t("new.gitUrl")], ["sample", "box", t("new.sample")], ["empty", "folder", t("source.empty")]].map(([id, ic, label]) => ({ id, icon: ic, label })) });
  // Inputs, selects, buttons and textareas, plus the HeroUI fields as a whole (never the elements inside them).
  const formControls = "input:not(.hero-field *),select:not(.hero-field *),button:not(.hero-field *),textarea:not(.hero-field *),.hero-field";
  const body = h("div", { class: "col" });
  const create = h("button", { class: "btn primary", "data-workspace-create": "" }, t("new.create"));
  const cancel = h("button", { class: "btn ghost" }, t("common.cancel"));
  const dialog = h("dialog", { class: "new-workspace" },
    h("div", { class: "d-head" }, h("h2", {}, t("new.title")), h("p", { class: "muted small" }, t("new.selectHint"))),
    h("div", { class: "d-body" }, seg, body, err, progress),
    h("div", { class: "d-foot" }, cancel, create));
  const repoList = h("div", { class: "pick-list", "aria-label": t("new.myRepos") });
  const selection = h("div", { class: "repo-selection" });
  const nextPath = (fullName) => {
    const base = fullName.split("/").pop().replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9_]+/, "").slice(0, 54) || "repo";
    const paths = new Set([...selected.values()].map((r) => r.path));
    let candidate = base, suffix = 2;
    while (paths.has(candidate)) candidate = `${base}-${suffix++}`;
    return candidate;
  };
  const summarize = () => {
    selection.replaceChildren(
      h("div", { class: "selection-head" }, h("strong", {}, t("new.selected", { n: selected.size })), h("span", { class: "muted small" }, t("new.selectionHint"))),
      ...[...selected.entries()].map(([key, r]) => {
        const ref = textField({ class: "field repo-ref", value: r.ref, placeholder: t("new.branchPh"), "aria-label": `${r.full_name} · ${t("env.branch")}`, disabled: !!created });
        ref.addEventListener("input", () => { r.ref = ref.value; });
        const mount = textField({ class: "field repo-path", value: r.path, "aria-label": `${r.full_name} · ${t("repos.path")}`, title: t("repos.path"), maxlength: 64, disabled: !!created });
        mount.addEventListener("input", () => { r.path = mount.value; });
        return h("div", { class: "selected-repo", "data-selected-repo": key },
          icon("branch", "sm"), h("span", { class: "grow ellipsis", title: r.full_name }, r.full_name),
          r.can_push === false ? h("span", { class: "chip" }, t("repos.readOnly")) : null,
          ref, mount, h("button", { class: "btn ghost sm icon-only", title: t("new.removeRepo"), disabled: !!created, onclick: () => { selected.delete(key); drawRepos(); summarize(); } }, icon("x", "sm")));
      }));
    selection.hidden = !selected.size;
  };
  const addRepo = (r) => {
    if (created || running) return;
    const key = r.clone_url;
    if (selected.has(key)) selected.delete(key);
    else selected.set(key, { ...r, ref: r.default_branch || "", path: nextPath(r.full_name) });
    if (!name.value && selected.size) name.value = [...selected.values()][0].full_name.split("/").pop();
    drawRepos(); summarize();
  };
  const loadRepoPage = async (p, cache) => {
    if (!cache.next || cache.loading || running || created || repoRequests.signal.aborted) return;
    const page = cache.next;
    cache.loading = true;
    cache.error = "";
    try {
      const data = await api("GET", `/api/git/${p}/repos?page=${page}`, undefined, repoRequests.signal);
      // An older web replica may return the complete array during a rollout.
      const rows = Array.isArray(data) ? data : data.repos;
      for (const repo of rows) cache.repos.set(repo.clone_url, repo);
      cache.next = data.next_page === page + 1 ? data.next_page : 0;
    } catch (ex) {
      cache.error = ex.message;
    } finally {
      cache.loading = false;
      if (!repoRequests.signal.aborted && provider === p && mode === "git") drawRepos();
    }
  };
  const drawRepos = () => {
    const p = provider;
    if (!p) return repoList.replaceChildren();
    if (!repoCache.has(p)) repoCache.set(p, { repos: new Map(), next: 1, loading: false, error: "" });
    const cache = repoCache.get(p);
    const q = filter.trim().toLowerCase();
    // Searching covers all pages, but simply opening the picker only needs page one.
    if (!cache.error && (cache.next === 1 || q)) void loadRepoPage(p, cache);
    const rank = (r) => r.mine ? 0 : r.can_push ? 1 : 2;
    const shown = [...cache.repos.values()].filter((r) => !q || r.full_name.toLowerCase().includes(q))
      .sort((a, b) => rank(a) - rank(b));
    const rows = shown.map((r) => {
      const checked = selected.has(r.clone_url);
      const check = checkField({ checked, label: r.full_name, disabled: !!created || running, attrs: { "data-repository": r.clone_url } });
      check.addEventListener("change", () => addRepo(r));
      return h("label", { class: "pick repo-choice" + (checked ? " active" : "") }, check, badge(r.provider || p, "sm"),
        h("span", { class: "grow ellipsis", title: r.full_name }, r.full_name),
        r.private ? h("span", { class: "chip" }, t("new.private")) : null,
        r.can_push ? null : h("span", { class: "chip" }, t("new.readOnly")));
    });
    if (cache.loading) {
      rows.push(h("div", { class: "row muted", role: "status" }, h("span", { class: "spinner" }), t("new.loadingRepos", { name: providerInfo(p).name })));
    } else if (cache.next) {
      if (cache.error) rows.push(h("div", { class: "err-text", role: "alert" }, cache.error));
      rows.push(h("button", { class: "btn sm", "data-more-repos": "", disabled: running || !!created,
        onclick: () => { void loadRepoPage(p, cache); drawRepos(); } }, t(cache.error ? "common.reload" : "new.moreRepos")));
    }
    repoList.replaceChildren(...(rows.length ? rows : [h("div", { class: "muted" }, t("new.noRepos"))]));
  };
  const addURL = () => {
    const value = gitUrl.value.trim();
    try { const u = new URL(value); if (u.protocol !== "https:" || u.username || u.password) throw Error(); }
    catch { err.textContent = t("new.invalidURL"); gitUrl.focus(); return false; }
    if (!selected.has(value)) selected.set(value, { clone_url: value, full_name: value.replace(/^https:\/\//, "").replace(/\.git$/, ""), ref: branch.value.trim(), path: nextPath(value), can_push: true });
    if (!name.value) name.value = value.split("/").pop().replace(/\.git$/, "");
    gitUrl.value = ""; branch.value = ""; err.textContent = "";
    drawRepos(); summarize(); return true;
  };
  const draw = () => {
    seg.update({ selected: mode, disabled: !!created || running });
    const parts = [];
    if (mode === "git") {
      if (conns.length) {
        parts.push(h("div", { class: "pv-tabs" }, conns.map((c) => h("button", { class: "pv-tab" + (c.provider === provider ? " active" : ""), onclick: () => { provider = c.provider; filter = ""; draw(); } }, badge(c.provider, "xs"), providerInfo(c.provider).name))));
        const search = textField({ class: "field repo-search", type: "search", placeholder: t("new.searchPh", { name: providerInfo(provider).name }), "aria-label": t("new.searchPh", { name: providerInfo(provider).name }), value: filter });
        search.addEventListener("input", () => { filter = search.value; drawRepos(); });
        parts.push(search, repoList); drawRepos();
      }
      const connectable = providerList().filter((p) => p.git && p.configured && !connection(p.id));
      if (connectable.length) parts.push(h("div", { class: "connect-row" }, h("span", { class: "muted small" }, t("new.connect")), connectable.map((p) => h("a", { class: "btn xs", href: `/api/auth/${p.id}/login?link=1` }, badge(p.id, "xs"), p.name))));
      parts.push(selection);
      const urlFields = h("div", { class: "col url-fields" }, h("label", { class: "lbl" }, t("new.url"), gitUrl),
        h("div", { class: "row" }, branch, h("button", { class: "btn sm", disabled: !!created, onclick: addURL }, t("new.addURL"))));
      parts.push(conns.length ? h("details", { class: "repo-url-disclosure" }, h("summary", {}, t("new.orUrl")), urlFields) : urlFields);
      parts.push(h("label", { class: "lbl" }, t("new.name"), name)); summarize();
    } else if (mode === "sample") {
      parts.push(...state.samples.map((item) => h("button", { class: "sample-card" + (sample === item.id ? " active" : ""), onclick: () => { sample = item.id; name.value = item.name; draw(); } }, h("strong", {}, item.name), h("div", { class: "muted" }, item.description))));
      if (!name.value && state.samples[0]) name.value = state.samples[0].name;
      parts.push(h("label", { class: "lbl" }, t("new.name"), name));
    } else parts.push(h("p", { class: "muted" }, t("new.emptyDesc")), h("label", { class: "lbl" }, t("new.name"), name));
    body.replaceChildren(...parts);
  };
  draw();
  cancel.addEventListener("click", () => { if (running) return; dialog.close(); if (created) openDraft(created.id); });
  dialog.addEventListener("cancel", (event) => { if (running) event.preventDefault(); });
  dialog.addEventListener("close", () => { repoRequests.abort(); dialog.remove(); });
  create.addEventListener("click", async () => {
    if (running) return;
    err.textContent = "";
    if (mode === "git" && gitUrl.value.trim() && !addURL()) return;
    if (mode === "git" && !selected.size) { err.textContent = t("new.chooseRepo"); return; }
    if (!name.value.trim()) { err.textContent = t("new.nameRequired"); name.focus(); return; }
    const submittedMode = mode;
    const submittedName = name.value.trim();
    const submittedSample = sample;
    const entries = [...selected.entries()].map(([key, repo]) => [key, { ...repo, ref: repo.ref.trim(), path: repo.path.trim() }]);
    const paths = entries.map(([, repo]) => repo.path);
    if (submittedMode === "git" && (new Set(paths).size !== paths.length || paths.some((path) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(path)))) { err.textContent = t("new.invalidPath"); return; }
    running = true; create.disabled = true; cancel.disabled = true; name.disabled = true;
    body.inert = true; seg.inert = true; seg.disabled = true;
    for (const control of body.querySelectorAll(formControls)) control.disabled = true;
    create.textContent = t("new.creating");
    try {
      const retry = !!created;
      let draftRepos = null;
      if (!created) {
        const req = { name: submittedName };
        if (submittedMode === "git") req.layout = "WORKSPACE_LAYOUT_MULTI";
        if (submittedMode === "sample") req.sample = submittedSample;
        created = await api("POST", "/api/projects", req);
        state.projects.unshift(created); renderSide();
      }
      if (submittedMode === "git") {
        // A new multi workspace is empty by contract. Only a retry needs to
        // reconcile a possibly successful attachment whose response was lost.
        const current = retry ? (await api("GET", `/api/projects/${created.id}/repos`)).repos || [] : [];
        if (retry) draftRepos = current;
        const normalizedURL = (url) => url.replace(/\/$/, "").replace(/\.git$/, "");
        for (let i = 0; i < entries.length; i++) {
          const [key, repo] = entries[i];
          if (completed.has(key) || current.some((r) => normalizedURL(r.url) === normalizedURL(repo.clone_url) && r.path === repo.path)) { completed.add(key); continue; }
          const repoName = repo.path;
          progress.textContent = t("new.attachProgress", { n: i + 1, total: entries.length, name: repo.full_name });
          const attached = await api("POST", `/api/projects/${created.id}/repos`, { repo: { name: repoName, path: repoName, url: repo.clone_url, ref: repo.ref, access: repo.can_push === false ? "REPO_ACCESS_READ" : "REPO_ACCESS_WRITE", primary: current.length === 0 && i === 0 } });
          draftRepos = attached?.repos;
          completed.add(key);
        }
      }
      dialog.close(); openDraft(created.id, draftRepos);
      const chosenSample = submittedMode === "sample" ? state.samples.find((item) => item.id === submittedSample) : null;
      if (chosenSample) setComposer(chosenSample.prompt);
    } catch (ex) {
      err.textContent = created ? t("new.partial", { n: completed.size, error: ex.message }) : ex.message;
      progress.textContent = "";
      create.textContent = created ? t("new.retryRemaining") : t("new.create");
      if (created) cancel.textContent = t("new.openCreated");
    } finally {
      running = false; create.disabled = false; cancel.disabled = false; body.inert = false; seg.inert = false;
      for (const control of body.querySelectorAll(formControls)) control.disabled = false;
      name.disabled = !!created;
      if (dialog.isConnected) draw();
    }
  });
  showDialog(dialog);
}

async function deleteProject(p) {
  const n = state.sessions.filter((s) => s.project_id === p.id).length;
  if (!(await askConfirm({ title: t("ws.delete"), message: t(n ? "ws.deleteConfirmSessions" : "ws.deleteConfirm", { name: p.name, n }) }))) return;
  try {
    await api("DELETE", `/api/projects/${p.id}`);
    state.projects = state.projects.filter((x) => x.id !== p.id);
    state.sessions = state.sessions.filter((s) => s.project_id !== p.id);
    toast(t("ws.deleted"));
    if (state.project && state.project.id === p.id) state.project = null;
    if (state.view === "workspaces") renderApp();
    else landing();
  } catch (ex) { report(ex); }
}

// ---------------------------------------------------------------- 计时、轮询与快捷键

let tick = 0;
setInterval(() => {
  tick++;
  // 进行中的任务：只改用时那段文字，不重画整轮（不打断正在输入的内容）。
  for (const t of state.tasks) {
    const run = state.runs.get(t.id);
    const el = document.getElementById("wl-" + t.id);
    if (!run || !el || !run.events.length) continue;
    el.textContent = workingText(workSteps(run.events).length, Date.now() - new Date(run.events[0].time));
  }
  // “已经等了多久”（提交中、正在规划、Reviewer 在审查……）：只改文字。
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = fmtSince(el.dataset.since);
  const cur = inSession() && currentTask();
  const timer = document.getElementById("c-elapsed");
  if (timer && cur) {
    const run = state.runs.get(cur.id);
    if (run && run.events.length) timer.textContent = fmtTimer(Date.now() - new Date(run.events[0].time));
  }
  if (!state.me) return;
  if (cur && tick % 4 === 0) loadDetail(cur);
  if (tick % (state.active.length ? 5 : 30) === 0) loadActive();
}, 1000);

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k" && state.me) {
    e.preventDefault();
    openSearch();
    return;
  }
  if (e.key === "Escape") {
    // 组件自己处理掉的 Escape（关菜单、关抽屉、关对话框）不再往下算，免得顺手取消了任务。
    if (e.defaultPrevented) return;
    if (pop) { closePop(); return; }
    if (ui.drawer) { closeDrawer(); return; }
    if (document.querySelector("dialog[open]") || !state.me || !inSession()) return;
    const cur = currentTask();
    if (cur) { e.preventDefault(); cancelTask(cur.id); }
    return;
  }
  if (e.key === "/" && !isTyping(e.target) && ui.input && !ui.drawer && !document.querySelector("dialog[open]")) {
    e.preventDefault();
    ui.input.focus();
  }
});

// A select's menu inside a popover (task settings) renders under <body>, outside the popover; choosing from it keeps the popover open.
document.addEventListener("mousedown", (e) => {
  if (pop && !pop.el.contains(e.target) && !pop.anchor.contains(e.target) && !e.target.closest?.(".hero-select-popover")) closePop();
});
// Open popovers observe their anchor, content and visual viewport until closed.

// 浏览器的前进、后退：地址变了而且不是自己刚设的，就按地址重新打开。
window.addEventListener("hashchange", () => {
  if (!state.me || location.hash === routedHash) return;
  routedHash = location.hash;
  route();
});

async function boot() {
  document.documentElement.lang = locale;
  applyTheme();
  installScrollbars();
  // OAuth 回调带回来的结果：连接成功（?linked=<平台>）或失败（?error=…）。进主界面会改地址，先记下来。
  const params = hashParams();
  const linked = params.get("linked");
  const failed = params.get("error");
  try { state.config = await api("GET", "/api/config"); } catch { /* 用默认 */ }
  try { state.me = await api("GET", "/api/me"); } catch { state.me = null; }
  if (state.me) {
    await enterApp().catch(report);
    if (linked) { toast(t("account.linked", { name: providerInfo(linked).name })); openAccount(); }
    if (failed) toast(failed, true);
  } else renderLogin();
}

boot();
