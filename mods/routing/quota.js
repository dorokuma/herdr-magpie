import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { exec, notify } from "herdr";
import {
  QUOTA_POLL_MS, QUOTA_POLL_BG_MS, CURL_STATUS_MARKER, ICON_PATTERNS, HTTP_REASONS,
  hashCreate, hashNum, hashStr, hashVal, parseCurlJsonResponse, parseDirectGatewayUrl,
  winLeftValue, quotaWindowBarSpec, nonLoopbackGatewayHost, redactDiagnosticText, redactDisplayText,
  iconNamed, iconEl, provLabel, safeProviderName, titleCase, agentLabel, shortQuotaError,
  statusPalette, surfaceTokens, resolveEffectivePlan, planTierSpec, renderPlanBadge,
  USAGE_PERIODS, usageDayKey, FALLBACK_AGENT_KEY,
  fmtShortDate, fmtUsageTok, fmtUsageCost, fmtIntCommas, rgba,
} from "./utils.js";
import { extraRedactHosts, gatewayRedactHosts } from "./requests.js";

/**
 * Collapsed-state multi-account "xN" badge metrics in the folded summary:
 * horizontal padding per side (px(2)) and the estimate slack reserved for the
 * count segment beyond its status segment.
 */
const QUOTA_CHIP_COUNT_PAD_X = 2;
const QUOTA_CHIP_COUNT_EST_EXTRA = 2;
// Fixed reserve for the "+N" overflow badge's estimated width slack.
const QUOTA_MORE_BADGE_RESERVE = 16;

// Optional usage endpoint scheduling: minimum gap between attempts
// (per attempt, not per success), the backoff once a gateway has confirmed
// /v1/magpie/usage is unsupported (404/405/501), and the JS-side race
// deadline for a host exec that never settles (20s > the 15s curl budget).
const USAGE_ATTEMPT_MIN_MS = 15000;
const USAGE_UNSUPPORTED_BACKOFF_MS = 300000;
const USAGE_FETCH_RACE_MS = 20000;
const USAGE_UNSUPPORTED_STATUSES = [404, 405, 501];
const QUOTA_REFRESH_FALLBACK_STATUSES = [403, 404, 405, 501];
const HISTORY_BUCKET_MS = 5 * 60 * 1000;
const HISTORY_HOLD_MAX_MS = 15 * 60 * 1000;

/**
 * Parse a quota history point timestamp (RFC3339 string or Unix sec/ms) into epoch ms.
 * @param {any} rawAt
 * @returns {number}
 */
function parseHistoryTimestamp(rawAt) {
  if (rawAt == null) return NaN;
  if (typeof rawAt === "number") {
    if (!Number.isFinite(rawAt) || rawAt <= 0) return NaN;
    return rawAt < 1e11 ? Math.round(rawAt * 1000) : Math.round(rawAt);
  }
  const s = String(rawAt).trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * Filter out pure-`aside` accounts when at least one sibling account carries primary quota windows.
 * @param {any[]} accts
 */
function primaryQuotaAccounts(accts) {
  if (!Array.isArray(accts) || accts.length <= 1) return accts || [];
  const anyRealPrimary = accts.some((/** @type {any} */ a) =>
    (a?.windows || []).some((/** @type {any} */ w) => !w?.text && !w?.aside));
  if (!anyRealPrimary) return accts;
  const hasPrimary = (/** @type {any} */ a) => {
    const wins = (a?.windows || []).filter((/** @type {any} */ w) => !w?.text);
    return !wins.length || wins.some((/** @type {any} */ w) => !w?.aside);
  };
  const filtered = accts.filter(hasPrimary);
  return filtered.length ? filtered : accts;
}

/**
 * Format an unexpected quotaPanel render error safely under `masked`.
 * @param {import("./main.js").RoutingInstance} app
 * @param {any} e
 */
function formatQuotaPanelError(app, e) {
  const rawMsg = e?.message ?? String(e);
  if (!app.masked) return rawMsg;
  const extraHost = [
    nonLoopbackGatewayHost(app.effectiveGatewayBaseUrl?.() || app.baseUrl),
    app.remote,
  ];
  return redactDiagnosticText(rawMsg, extraHost, app.gatewayApiKey || null);
}

/**
 * Epoch ms of an ISO timestamp, or Infinity when absent/unparseable, so
 * mixed-offset or malformed values order by time, never as raw strings.
 * @param {any} iso
 */
function tsOrInf(iso) {
  const t = iso ? Date.parse(String(iso)) : NaN;
  return Number.isFinite(t) ? t : Infinity;
}

const MIN_VALID_RESET_MS = 946684800000; // 2000-01-01T00:00:00Z

/**
 * Keep only >=2000 ISO/YYYY-MM-DD reset timestamps; malformed strings ("TBD",
 * "error 429"), numeric strings ("0") and Go/Unix zero times ("0001-01-01...",
 * "1970-01-01...") normalize to "".
 * @param {any} raw
 * @returns {string}
 */
export function validResetsAt(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return "";
  const t = Date.parse(s);
  return Number.isFinite(t) && t >= MIN_VALID_RESET_MS ? s : "";
}

/**
 * Chronological copy of an ISO timestamp list (earliest first).
 * @param {any[]} list
 */
function sortIso(list) {
  return [...list].sort((a, b) => {
    const ta = tsOrInf(a), tb = tsOrInf(b);
    return ta === tb ? 0 : ta < tb ? -1 : 1;
  });
}

/**
 * A finite number from a number or a non-empty numeric string; everything
 * else ("", false, null, NaN, Infinity) is unknown, never 0.
 * @param {any} v
 * @returns {number | null}
 */
function finiteOrNull(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const WIN_SPAN_WORDS = Object.assign(Object.create(null), { hourly: 1, daily: 24, weekly: 168, monthly: 720 });

/**
 * Pure side-effect-free burn-rate computation over a provider's sample array.
 * @param {any[] | undefined} raw
 * @param {number} now
 */
export function computeBurnRate(raw, now) {
  if (!raw?.length) return null;
  const cutoff = now - 60 * 60 * 1000;
  let pts = raw.filter((/** @type {any} */ p) => p.ts >= cutoff && p.ts <= now);
  // A quota that reset upward mid-window starts a new draw-down: measure only
  // from the latest reset, or the earlier (higher) readings hide the burn.
  for (let i = pts.length - 1; i > 0; i--) {
    if (pts[i].left > pts[i - 1].left + 5) { pts = pts.slice(i); break; }
  }
  if (pts.length < 2) return null;
  const first = pts[0], last = pts[pts.length - 1];
  const dtMs = last.ts - first.ts;
  const drop = first.left - last.left;
  if (dtMs < 5 * 60 * 1000 || drop < 1) return null;
  const pctPerHr = Math.round((drop / (dtMs / 3600000)) * 10) / 10;
  if (!(pctPerHr > 0)) return null;
  const estHoursLeft = last.left > 0 ? Math.round((last.left / pctPerHr) * 10) / 10 : 0;
  return { pctPerHr, estHoursLeft };
}

/**
 * Compute a zero-allocation dual-32bit structural signature over all consumed quota inputs.
 * Keep hashed fields in sync with quotaPanelModel() (quotas/accounts/windows/allow, providerOrder, accountOrder).
 * @param {any} quotas
 * @param {any} providerOrder
 * @param {any} accountOrder
 */
function hashQuotaInputs(quotas, providerOrder, accountOrder) {
  const st = hashCreate();
  let qCount = 0;
  if (quotas) {
    for (const id in quotas) {
      if (!Object.hasOwn(quotas, id)) continue;
      qCount++;
      const g = quotas[id];
      hashStr(st, id);
      hashVal(st, g?.provider);
      hashVal(st, g?.name);
      const accts = g?.accounts;
      const aLen = accts ? accts.length : 0;
      hashNum(st, aLen);
      for (let ai = 0; ai < aLen; ai++) {
        const a = accts[ai];
        hashVal(st, a?.key);
        hashVal(st, a?.alias);
        hashVal(st, a?.user);
        hashVal(st, a?.num);
        hashVal(st, a?.plan);
        hashVal(st, a?.kind);
        hashVal(st, a?.left);
        hashVal(st, a?.balance);
        hashVal(st, a?.balanceError);
        hashVal(st, a?.error);
        hashVal(st, a?.leftResetsAt);
        hashVal(st, a?.until);
        hashVal(st, a?.renew);
        hashVal(st, a?.resets?.count);
        hashVal(st, a?.resets?.until);
        hashVal(st, a?.maxHoldsCost);
        const wins = a?.windows;
        const wLen = wins ? wins.length : 0;
        hashNum(st, wLen);
        for (let wi = 0; wi < wLen; wi++) {
          const w = wins[wi];
          hashVal(st, w?.name);
          hashVal(st, w?.used);
          hashVal(st, w?.remaining);
          hashVal(st, w?.resetsAt);
          hashVal(st, w?.pool);
          hashVal(st, w?.text);
          hashVal(st, w?.display);
          hashVal(st, w?.unit);
          hashVal(st, w?.unlimited);
          hashVal(st, w?.aside);
          hashVal(st, w?.holds?.cost);
        }
        const allows = a?.allow;
        const alLen = allows ? allows.length : 0;
        hashNum(st, alLen);
        for (let hi = 0; hi < alLen; hi++) {
          const h = allows[hi];
          hashVal(st, h?.label);
          hashVal(st, h?.left);
          hashVal(st, h?.resetsAt);
          hashVal(st, h?.state);
          hashVal(st, h?.long?.left);
          hashVal(st, h?.long?.resetsAt);
          hashVal(st, h?.pace?.left);
          hashVal(st, h?.pace?.resetsAt);
          hashVal(st, h?.pace?.text);
          hashVal(st, h?.pace?.status);
        }
      }
    }
  }
  hashNum(st, qCount);

  const poLen = providerOrder ? providerOrder.length : 0;
  hashNum(st, poLen);
  for (let i = 0; i < poLen; i++) hashVal(st, providerOrder[i]);

  let aoCount = 0;
  if (accountOrder) {
    for (const prov in accountOrder) {
      if (!Object.hasOwn(accountOrder, prov)) continue;
      aoCount++;
      hashStr(st, prov);
      const arr = accountOrder[prov];
      const len = arr ? arr.length : 0;
      hashNum(st, len);
      for (let j = 0; j < len; j++) hashVal(st, arr[j]);
    }
  }
  hashNum(st, aoCount);
  return st;
}

/**
 * Quota parsing, allowance math, drag-reordering, telemetry/alerts, and quotaPanel rendering.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
export const quotaMethods = {
  safeAcctAlias(q) {
    const alias = String(q?.alias || "").trim();
    if (!alias) return "";
    if (!this.masked) return alias;
    if (alias.includes("@")) return "";
    if (alias.includes("://") || redactDisplayText(alias, gatewayRedactHosts(this), this.gatewayApiKey || null) !== alias) return "";
    if (alias.toLowerCase() === String(q?.user || "").trim().toLowerCase()) return "";
    return alias;
  },

  winLeft(w) {
    return winLeftValue(w);
  },

  winSpan(name) {
    const tail = String(name || "").split("·").pop().trim().toLowerCase();
    const word = WIN_SPAN_WORDS[tail];
    if (word) return word;
    const m = /^(\d+(?:\.\d+)?)\s*(min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|month|months)$/.exec(tail);
    if (!m) return null;
    const unit = m[2][0] === "h" ? 1 : m[2][0] === "d" ? 24 : m[2][0] === "w" ? 168 : m[2].startsWith("mo") ? 720 : 1 / 60;
    return Number(m[1]) * unit;
  },

  allowances(windows) {
    const stacks = new Map(), out = [], unknownMaxSpan = new Map();
    for (const w of windows) {
      const left = this.winLeft(w);
      // A window whose usage is not a finite number is unknown, never spent:
      // it leaves the allowance math instead of reading as 0%.
      if (left == null) {
        // An unknown window with a known span still guards its pool: while it
        // may outlast every known window, a spent known window alone cannot
        // declare the pool exhausted.
        const span = this.winSpan(w.name);
        if (span != null) {
          const key = (w.pool || (w.name.includes("·") ? w.name.split("·")[0] : "")).trim().toLowerCase();
          unknownMaxSpan.set(key, Math.max(unknownMaxSpan.get(key) || 0, span));
        }
        continue;
      }
      const span = this.winSpan(w.name);
      if (span == null) {
        out.push({ label: `w:${String(w.name || "").toLowerCase()}`, left, resetsAt: validResetsAt(w.resetsAt),
          long: null, pace: null, state: !w.unlimited && Math.round(left) <= 0 ? "spent" : "ok" });
        continue;
      }
      const key = (w.pool || (w.name.includes("·") ? w.name.split("·")[0] : "")).trim().toLowerCase();
      if (!stacks.has(key)) stacks.set(key, []);
      stacks.get(key).push({ w, span });
    }
    for (const [key, stack] of stacks) {
      const longest = stack.reduce((/** @type {any} */ a, /** @type {any} */ b) => (b.span > a.span ? b : a));
      const shortest = stack.reduce((/** @type {any} */ a, /** @type {any} */ b) => (b.span < a.span ? b : a));
      /** @param {any} s */
      const part = (s) => ({ left: this.winLeft(s.w), resetsAt: validResetsAt(s.w.resetsAt) });
      /** @param {any} s */
      const isSpent = (s) => !s.w.unlimited && Math.round(this.winLeft(s.w)) <= 0;
      const spent = stack.filter(isSpent);
      const resets = sortIso(spent.map((/** @type {any} */ s) => validResetsAt(s.w.resetsAt)).filter(Boolean));
      // An unknown window may outlast the longest known one: then a spent
      // known window pauses the pool instead of exhausting it, and the 0 is
      // never handed to maybeAlertQuota as an Exhausted reading.
      const hasUnknownLonger = (unknownMaxSpan.get(key) || 0) > longest.span;
      out.push({
        label: `s:${key}`,
        left: spent.length ? (hasUnknownLonger ? null : 0) : this.winLeft(longest.w),
        resetsAt: spent.length ? (resets[resets.length - 1] || "") : validResetsAt(longest.w.resetsAt),
        long: part(longest),
        pace: shortest === longest ? null : part(shortest),
        state: isSpent(longest) && !hasUnknownLonger ? "spent" : spent.length ? "paused" : "ok",
      });
    }
    return out;
  },

  quotaRead(allows, compact = false, t = null) {
    const pal = statusPalette(t);
    const RED = pal.err, GOLD = pal.warn, GREEN = pal.ok;
    /** @param {number} v */
    const tone = (v) => (v < 10 ? RED : v < 30 ? GOLD : GREEN);
    /** @param {number} v */
    const pct = (v) => Math.max(0, Math.round(v));
    if (!allows?.length) return null;
    if (allows.every((/** @type {any} */ a) => a.state === "spent")) {
      return { segs: [{ text: compact ? "0%" : "Exhausted", color: RED, strong: true }] };
    }
    const long = Math.min(...allows.map((/** @type {any} */ a) => pct(a.long ? a.long.left : a.left)));
    const paces = allows.filter((/** @type {any} */ a) => a.pace).map((/** @type {any} */ a) => pct(a.pace.left));
    const pace = paces.length ? Math.min(...paces) : null;
    if (pace == null || compact) {
      const v = pace === 0 ? 0 : long;
      return { segs: [{ text: `${v}%`, color: tone(v), strong: true }] };
    }
    return { segs: [
      { text: `${pace}%`, color: tone(pace), strong: true },
      { text: "·", color: null, sep: true },
      { text: `${long}%`, color: tone(long), strong: true },
    ] };
  },

  quotaFamilies(allows) {
    if (!allows || allows.length < 2) return null;
    if (allows.every((/** @type {any} */ a) => a.state === "spent")) return null;
    const fams = new Map();
    for (const a of allows) {
      const pool = String(a.label || "").startsWith("s:") ? a.label.slice(2) : "";
      const hit = pool ? ICON_PATTERNS.find(([re]) => re.test(pool)) : null;
      if (!hit) return null;
      if (!fams.has(hit[1])) fams.set(hit[1], []);
      fams.get(hit[1]).push(a);
    }
    if (fams.size < 2) return null;
    /** @param {string} icon */
    const rank = (icon) => (/gemini/.test(icon) ? 0 : /claude/.test(icon) ? 1 : 2);
    return [...fams].map(([icon, list]) => ({ icon, allows: list }))
      .sort((a, b) => rank(a.icon) - rank(b.icon) || a.icon.localeCompare(b.icon));
  },

  normalizeQuotaItem(p, now = Date.now()) {
    const provider = String(p?.provider || p?.id || "unknown");
    const baseProvider = provider.replace(/^remote-magpie\//, "");
    const windows = (p?.windows || []).map((/** @type {any} */ w) => {
      // resetsIn / resetSecs counts seconds from now: only a finite number is a
      // time, so a bad value can neither throw (Invalid Date) nor invent a "resets now".
      const resetsIn = finiteOrNull(w.resetsIn ?? w.resetSecs);
      const resetsDate = resetsIn != null ? new Date(now + resetsIn * 1000) : null;
      const resetsFromIn = resetsDate && Number.isFinite(resetsDate.getTime()) ? resetsDate.toISOString() : "";
      const hObj = (w.holds && typeof w.holds === "object")
        ? {
            cost: finiteOrNull(w.holds.cost),
            tokens: finiteOrNull(w.holds.tokens),
            calls: finiteOrNull(w.holds.routed?.calls),
          }
        : null;
      return {
        name: w.name || "",
        remaining: w.remaining,
        used: w.used,
        resetsAt: resetsFromIn || validResetsAt(w.resetsAt),
        pool: w.pool || "",
        text: Boolean(w.text),
        display: w.display || "",
        amount: w.amount,
        limit: w.limit,
        unit: w.unit || "",
        unlimited: Boolean(w.unlimited),
        aside: Boolean(w.aside),
        credits: Boolean(w.credits),
        holds: hObj,
        holdsWhy: String(w.holdsWhy || ""),
      };
    });
    const totalExact = windows.find((/** @type {any} */ w) => !w.aside && w.name === "Total" && !w.text);
    const totalCredits = windows.find((/** @type {any} */ w) => !w.aside && /^total\s+credits$/i.test(w.name) && !w.text);
    const total = totalExact || totalCredits;
    const groups = new Map();
    for (const w of windows) {
      if ((!w.aside && w.name === "Total") || w.text) continue;
      const cleanName = w.pool ? w.name : w.name.replace(/\s*\((high|medium|low)\)|-tiered$/i, "");
      const flags = `|${w.aside ? 1 : 0}|${w.unlimited ? 1 : 0}`;
      let key;
      if (w.pool) {
        key = `pool:${w.pool}|${w.resetsAt || cleanName}${flags}`;
      } else if (w.amount != null || w.limit != null || w.unit) {
        key = `meter:${cleanName.toLowerCase()}${flags}`;
      } else if (cleanName.includes("·")) {
        const prefix = cleanName.split("·")[0].trim().toLowerCase();
        key = `group:${prefix}|${w.resetsAt || cleanName}${flags}`;
      } else {
        const pctLeft = this.winLeft(w);
        const pctKey = pctLeft == null ? "u" : Math.round(pctLeft * 10);
        key = (w.resetsAt ? `at:${w.resetsAt}|${pctKey}` : `no:${cleanName}`) + flags;
      }
      const cur = groups.get(key);
      if (!cur) { groups.set(key, { ...w, name: cleanName }); continue; }
      if (w.pool && !cur.pool) groups.set(key, { ...w, name: cleanName });
    }
    let shown = [...groups.values()];
    if (baseProvider === "cursor" && shown.some((w) => /grok/i.test(w.name))) {
      shown = shown.filter((w) => /grok/i.test(w.name));
    }
    const hadText = Boolean(p?.hadText) || windows.some((/** @type {any} */ w) => w.text);
    const nonTotal = shown.filter((w) => w.aside || !/^total\s+credits$/i.test(w.name));
    // Secondary `aside` unlimited meters (e.g. Copilot Chat/Completions) must
    // not mask exhaustion on the account's primary quota windows.
    const primary = nonTotal.filter((w) => !w.aside);
    const avgSource = primary.length ? primary : (nonTotal.length ? nonTotal : shown);
    const reported = p?.left !== undefined && p?.left !== null && !(p?.windows || []).length;
    const byTotal = !reported && baseProvider !== "cursor" && Boolean(total);
    /**
     * @param {number} left
     * @param {string} [resetsAt]
     */
    const single = (left, resetsAt) => [/** @type {any} */ ({ label: "s:", left, resetsAt: validResetsAt(resetsAt), long: null, pace: null,
      state: Math.round(left) <= 0 ? "spent" : "ok" })];
    const held = reported || byTotal ? [] : this.allowances(avgSource);
    // A non-finite reading is unknown: no spent/0 entry, the panel shows
    // nothing rather than a false Exhausted.
    const reportedLeft = finiteOrNull(p?.left);
    const totalLeft = byTotal ? this.winLeft(total) : null;
    const allow = reported
      ? (reportedLeft != null ? single(Math.max(0, Math.min(100, reportedLeft))) : [])
      : byTotal
        ? (totalLeft != null && Number.isFinite(totalLeft) ? single(totalLeft, total.resetsAt) : [])
        : held;
    // Only finite readings feed the shown number: an unknown-guarded pool
    // carries left null, and Math.min(..., null) would coerce it to 0.
    const finiteLefts = allow.map((/** @type {any} */ h) => h.left).filter((v) => typeof v === "number" && Number.isFinite(v));
    const shownLeft = finiteLefts.length ? Math.min(...finiteLefts) : null;
    // byTotal keeps its single allowance (and reset time) in `allow`, not `held`.
    const resetSrc = byTotal ? allow : held;
    const heldResets = sortIso(resetSrc.map((/** @type {any} */ h) => validResetsAt(h.resetsAt)).filter(Boolean));
    const blockedResets = sortIso(resetSrc.filter((/** @type {any} */ h) => typeof h.left === "number" && Math.round(h.left) <= 0).map((/** @type {any} */ h) => validResetsAt(h.resetsAt)).filter(Boolean));
    const leftResetsAt = resetSrc.length === 1 ? validResetsAt(resetSrc[0].resetsAt) : (blockedResets[0] || heldResets[0] || "");
    const rawResetCnt = finiteOrNull(p?.resets?.count);
    const resets = (rawResetCnt != null && rawResetCnt > 0)
      ? { count: Math.round(rawResetCnt), until: validResetsAt(p?.resets?.until) }
      : null;
    let maxHoldsCost = 0;
    for (const w of shown) {
      const hc = w?.holds?.cost;
      if (typeof hc === "number" && Number.isFinite(hc) && hc > maxHoldsCost) maxHoldsCost = hc;
    }
    return {
      provider,
      baseProvider,
      left: shownLeft,
      allow,
      leftResetsAt,
      name: p?.name || provider,
      plan: p?.plan || "",
      alias: p?.alias || "",
      user: p?.user || "",
      from: p?.from || "",
      until: p?.until || "",
      renew: p?.renew || "",
      resets,
      maxHoldsCost,
      pin: String(p?.pin || ""),
      lastServedAt: String(p?.lastServedAt || ""),
      windows: shown,
      hadText,
      kind: p?.kind || ((p?.balance || (p?.error && !(p?.windows || []).length)) ? "balance" : "subscription"),
      balance: p?.balance || "",
      error: p?.error || "",
      balanceError: "",
    };
  },

  loadQuotaPrefs() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem("routing.quotaPrefs") : null;
      if (!raw) return;
      const d = JSON.parse(raw);
      if (typeof d?.quotaOpen === "boolean") this.quotaOpen = d.quotaOpen;
      if (Array.isArray(d?.expandedProviders)) this.expandedProviders = new Set(d.expandedProviders.map(String));
      if (Array.isArray(d?.expandedAccounts)) this.expandedAccounts = new Set(d.expandedAccounts.map(String));
      if (Array.isArray(d?.providerOrder)) this.providerOrder = d.providerOrder.map(String);
      if (d?.accountOrder && typeof d.accountOrder === "object" && !Array.isArray(d.accountOrder)) {
        // Prototype-free and string-only: a stored "__proto__"/"constructor"
        // key or a non-array value must not reach the ordering code.
        const ao = Object.create(null);
        for (const k of Object.keys(d.accountOrder)) {
          if (k === "__proto__" || !Array.isArray(d.accountOrder[k])) continue;
          ao[k] = d.accountOrder[k].map(String);
        }
        this.accountOrder = ao;
      }
    } catch (_) { /* ignore storage errors */ }
  },

  saveQuotaPrefs() {
    try {
      if (this.demo || typeof localStorage === "undefined") return;
      localStorage.setItem("routing.quotaPrefs", JSON.stringify({
        quotaOpen: Boolean(this.quotaOpen),
        expandedProviders: [...this.expandedProviders],
        expandedAccounts: [...this.expandedAccounts],
        providerOrder: this.providerOrder,
        accountOrder: this.accountOrder,
      }));
    } catch (_) { /* ignore storage errors */ }
  },

  orderedProviders() {
    const entries = Object.entries(this.quotas || {});
    if (!this.providerOrder?.length) return entries;
    const rank = new Map(this.providerOrder.map((id, i) => [id, i]));
    return [...entries].sort(([a], [b]) => {
      const ra = rank.has(a) ? rank.get(a) : 1e9;
      const rb = rank.has(b) ? rank.get(b) : 1e9;
      return ra - rb;
    });
  },

  /**
   * Build memoized pure data for the quota panel and summary chips.
   * Uses a zero-allocation structural signature so in-place mutations invalidate
   * reliably while hover/busy/drag/quotasAt churn still hits cache.
   */
  quotaPanelModel(t, W, now = Date.now()) {
    const pal = statusPalette(t);
    const sig = hashQuotaInputs(this.quotas, this.providerOrder, this.accountOrder);
    const quotaHistVer = this.quotaHistory?._ver ?? 0;
    const redactHosts = this.masked ? gatewayRedactHosts(this) : [];
    const redactHostsKey = this.masked ? redactHosts.join("\0") : "";
    const redactKey = this.masked ? String(this.gatewayApiKey || "") : "";
    const memo = this._quotaModelCache;
    if (memo
      && memo.h1 === sig.h1
      && memo.h2 === sig.h2
      && memo.quotaHistVer === quotaHistVer
      && memo.quotaHistory === this.quotaHistory
      && now >= memo.builtAt && now <= memo.nextHistoryExpiry
      && memo.masked === this.masked
      && memo.redactHostsKey === redactHostsKey
      && memo.redactKey === redactKey
      && memo.light === pal.light
      && memo.muted === t?.muted
      && memo.dim === t?.dim
      && memo.W === W) {
      return memo.model;
    }

    const providers = this.orderedProviders();
    const provIds = providers.map((/** @type {any} */ [id]) => id);
    const nameW = Math.max(68, Math.min(118, W - 196));
    const barW = Math.max(40, Math.min(84, W - 220));
    const tightFams = W < 300;
    /** @param {any} w */
    const poolOf = (w) => {
      if (w.pool) return w.pool;
      const n = w.name.toLowerCase();
      if (/claude|gpt/.test(n)) return "claude & gpt";
      const m = n.match(/^([a-z0-9 .&-]+?)(?:\s*·|$)/);
      return m ? m[1].trim() : n;
    };
    /** @param {string} name */
    const creditRank = (name) => /^credits$/i.test(name) ? 0
      : /^extra\s+credits$/i.test(name) ? 1
      : /^total\s+credits$/i.test(name) ? 2 : -1;
    /** @param {any} group */
    const summarizeGroup = (group) => {
      const allAccts = group.accounts || [];
      const accts = primaryQuotaAccounts(allAccts);
      const best = new Map();
      const oneEach = accts.every((/** @type {any} */ a) => (a.allow || []).length <= 1);
      for (const a of accts) for (const h of a.allow || []) {
        const label = oneEach ? "" : h.label;
        const cur = best.get(label);
        // A null left (an unknown long window guarding a spent short one) must
        // not win or lose on coercion: compare through ?? 0, and when left and
        // the long window tie, a paused pool outranks a spent one.
        const hLeft = h.left ?? 0, curLeft = cur?.left ?? 0;
        const hLong = h.long?.left ?? 0, curLong = cur?.long?.left ?? 0;
        const better = !cur || hLeft > curLeft
          || (hLeft === curLeft && (hLong > curLong || (hLong === curLong && h.state !== "spent" && cur.state === "spent")));
        if (better) best.set(label, h);
      }
      const allow = [...best.values()];
      const rawBestBalance = allow.length ? "" : (allAccts.find((/** @type {any} */ a) => a.balance)?.balance || "");
      const bestBalance = this.masked ? "" : rawBestBalance;
      const allErr = !allow.length && !rawBestBalance && allAccts.length > 0 && allAccts.every((/** @type {any} */ a) => Boolean(a.error));
      return { allow, bestBalance, allErr, count: allAccts.length };
    };
    /**
     * @param {string} id
     * @param {string} [name]
     */
    const shortName = (id, name) => {
      const base = safeProviderName(id, name, this.masked, redactHosts, redactKey || null);
      const clean = base
        .replace(/\s*·\s*Remote magpie$/i, "")
        .replace(/\s*\((China|International)\)$/i, "")
        .replace(/^Google\s+/i, "");
      return clean || base || (this.masked && String(id || "").includes("@") ? "Provider" : String(id));
    };
    /** @param {any} q */
    const accountBarsModel = (q) => {
      const wins = (q.windows || []).filter((/** @type {any} */ w) => !w.text)
        .map((/** @type {any} */ w) => ({ w, pool: poolOf(w), cr: creditRank(w.name) }))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => {
          if (Boolean(a.w.aside) !== Boolean(b.w.aside)) return a.w.aside ? 1 : -1;
          if (a.cr >= 0 && b.cr >= 0) return a.cr - b.cr;
          if (a.pool !== b.pool) {
            const rank = /gemini/i.test(a.pool) ? 0 : /claude|gpt/.test(a.pool) ? 1 : 2;
            const rankB = /gemini/i.test(b.pool) ? 0 : /claude|gpt/.test(b.pool) ? 1 : 2;
            if (rank !== rankB) return rank - rankB;
            return a.pool.localeCompare(b.pool);
          }
          const ta = tsOrInf(a.w.resetsAt), tb = tsOrInf(b.w.resetsAt);
          return ta === tb ? 0 : ta < tb ? -1 : 1;
        })
        .slice(0, 10);
      const nextReset = validResetsAt(q.leftResetsAt) || sortIso(wins.map((/** @type {any} */ x) => validResetsAt(x.w.resetsAt)).filter(Boolean))[0] || "";
      const bars = wins.map((/** @type {any} */ { w }) => {
        const label = titleCase(w.name);
        const { frac, color, barColor, valText } = quotaWindowBarSpec(w, pal);
        const tipParts = [];
        if (w.display && w.display !== valText) tipParts.push(String(w.display));
        if (!this.masked && typeof w.holds?.cost === "number" && w.holds.cost > 0) {
          tipParts.push(`~${fmtUsageCost(w.holds.cost)} routed${w.holds.calls ? ` (${fmtIntCommas(w.holds.calls)} calls)` : ""}`);
        }
        const validWReset = validResetsAt(w.resetsAt);
        if (validWReset) {
          const untilTxt = this.fmtUntil(validWReset);
          if (untilTxt) tipParts.push(`Resets ${untilTxt}`);
        }
        return { label, frac, color, barColor, valText, aside: Boolean(w.aside), tooltip: tipParts.join(" · ") };
      });
      let foot = null;
      const shownBal = this.masked ? "" : q.balance;
      if (wins.length && shownBal) foot = { text: `Balance: ${shownBal}`, color: t.muted, size: 8.5 };
      else if (wins.length && q.balanceError) foot = { text: `Balance: ${shortQuotaError(q.balanceError, this.masked)}`, color: t.dim, size: 8.5 };
      else if (!wins.length && shownBal) foot = { text: `${shownBal} left`, color: pal.ok, size: 9.5 };
      else if (!wins.length && q.error && !q.balance) foot = { text: `Balance: ${shortQuotaError(q.error, this.masked)}`, color: t.dim, size: 8.5 };
      else if (!wins.length && !q.balance && typeof q.left === "number" && Number.isFinite(q.left) && Math.round(q.left) <= 0) foot = { text: "Exhausted", color: pal.err, size: 9, dot: true, bold: true };
      else if (!wins.length) foot = { text: "Plenty Of Juice — Build On.", color: pal.ok, dotColor: pal.okDot, size: 9, dot: true };
      let meta = null;
      if (!this.masked) {
        const resetsBadge = q.resets?.count > 0
          ? {
              count: q.resets.count,
              text: `${q.resets.count} reset ${q.resets.count === 1 ? "credit" : "credits"}`,
              tip: q.resets.until ? `Reset credit until ${fmtShortDate(q.resets.until) || q.resets.until}` : "Available rate-limit reset credit",
            }
          : null;
        const metaItems = [];
        if (q.until) {
          const dTxt = fmtShortDate(q.until);
          if (dTxt) metaItems.push(`${q.renew === "auto" ? "Renews" : "Expires"} ${dTxt}`);
        }
        if (q.maxHoldsCost >= 1) {
          metaItems.push(`~${fmtUsageCost(q.maxHoldsCost, true)} routed`);
        }
        if (resetsBadge || metaItems.length) {
          meta = { resets: resetsBadge, items: metaItems };
        }
      }
      return { bars, foot, nextReset, meta };
    };
    const provModels = providers.map((/** @type {any} */ [id, group]) => {
      const rawAccounts = group.accounts || [];
      const accounts = this.orderedAccounts(id, rawAccounts);
      const summary = summarizeGroup(group);
      const fmtEffPlan = (/** @type {any} */ q) => {
        if (this.masked) return "";
        const eff = resolveEffectivePlan(q?.plan, q?.kind, Boolean(String(q?.user || "").trim()));
        return !eff ? "" : (/^api$/i.test(eff) ? "API" : titleCase(eff));
      };
      const plans = accounts.map((/** @type {any} */ a) => fmtEffPlan(a)).filter(Boolean);
      const sharedPlan = plans.length === accounts.length && new Set(plans).size === 1 ? plans[0] : "";
      const baseLabels = accounts.map((/** @type {any} */ q, /** @type {number} */ idx) => this.safeAcctAlias(q)
        ? (!this.masked && q.user ? `${q.alias} · ${q.user}` : q.alias)
        : (!this.masked && q.user ? q.user : `Account ${q.num || idx + 1}`));
      const labelCounts = new Map();
      for (const lbl of baseLabels) labelCounts.set(lbl, (labelCounts.get(lbl) || 0) + 1);
      const labelSeen = new Map();
      const acctPlans = accounts.map((/** @type {any} */ q, /** @type {number} */ idx) => {
        const acctPlanRaw = fmtEffPlan(q);
        const acctPlan = acctPlanRaw && acctPlanRaw !== sharedPlan && acctPlanRaw.toLowerCase() !== String(q.alias || "").toLowerCase()
          ? acctPlanRaw : "";
        const baseLbl = baseLabels[idx];
        const seenIdx = (labelSeen.get(baseLbl) || 0) + 1;
        labelSeen.set(baseLbl, seenIdx);
        const qPct = typeof q.left === "number" && Number.isFinite(q.left) ? Math.max(0, Math.round(q.left)) : null;
        return {
          acctPlan,
          acctPlanSpec: acctPlan ? planTierSpec(acctPlan, pal.light) : null,
          acctLabel: (labelCounts.get(baseLbl) || 0) > 1 ? `${baseLbl} #${seenIdx}` : baseLbl,
          dotColor: qPct != null
            ? (qPct < 10 ? pal.err : qPct < 30 ? pal.warn : pal.okDot)
            : (q.error && !q.balance ? pal.err : pal.okDot),
          safeAlias: this.safeAcctAlias(q),
          badge: (() => {
            const parts = [];
            const safe = this.safeAcctAlias(q);
            if (safe) parts.push(safe);
            if (acctPlanRaw && acctPlanRaw.toLowerCase() !== safe.toLowerCase()) parts.push(acctPlanRaw);
            return parts.join(" · ");
          })(),
          who: !this.masked && q.user ? q.user : "",
          subNameW: Math.max(64, nameW - 6),
        };
      });
      const singleSafe = this.safeAcctAlias(accounts[0] || null);
      const singlePlanRaw = fmtEffPlan(accounts[0]);
      const singlePlanTxt = (singlePlanRaw && singlePlanRaw.toLowerCase() !== singleSafe.toLowerCase())
        ? singlePlanRaw
        : "";
      return {
        id, group, rawAccounts, accounts,
        acctKeys: accounts.map((/** @type {any} */ a) => a.key),
        name: safeProviderName(id, group.name, this.masked, redactHosts, redactKey || null),
        shortName: shortName(id, group.name),
        count: accounts.length,
        summary,
        rate: computeBurnRate(this.quotaHistory.get(id), now),
        bars: accounts.map((/** @type {any} */ q) => accountBarsModel(q)),
        sharedPlan,
        sharedPlanSpec: sharedPlan ? planTierSpec(sharedPlan, pal.light) : null,
        acctPlans,
        singleAlias: singleSafe,
        singlePlanSpec: singlePlanTxt ? planTierSpec(singlePlanTxt, pal.light) : null,
        badge: (() => {
          const parts = [];
          if (singleSafe) parts.push(singleSafe);
          if (singlePlanTxt) parts.push(singlePlanTxt);
          return parts.join(" · ");
        })(),
        who: !this.masked && accounts[0]?.user ? accounts[0].user : "",
      };
    });
    const chipNames = new Map(provModels.map((/** @type {any} */ p) => [p.id, this.fitText(p.shortName, 9, p.summary.count > 1 ? 62 : 76, false)]));
    /** @type {Array<[string, any, any]>} */
    const withMetrics = provModels.map((/** @type {any} */ p) => [p.id, p.group, p.summary]);
    const orderedWithMetrics = withMetrics
      .filter(([, , s]) => s.allow.length || s.bestBalance)
      .concat(withMetrics.filter(([, , s]) => !s.allow.length && !s.bestBalance && !s.allErr))
      .concat(withMetrics.filter(([, , s]) => s.allErr));
    const availW = Math.max(96, (W || 336) - 8);
    const estChipW = orderedWithMetrics.map(([id, , s]) => {
      const nameTxt = chipNames.get(id) || "";
      const read = this.quotaRead(s.allow, true, t);
      const statusTxt = read ? read.segs.map((/** @type {any} */ g) => g.text).join("") : (s.bestBalance ? String(s.bestBalance) : (s.allErr ? "Error" : "Ready"));
      return 11 + 4 + Math.round(this.estTextW(nameTxt, 9, false) * 0.74)
        + (s.count > 1 ? 4 + QUOTA_CHIP_COUNT_EST_EXTRA + Math.round(this.estTextW("x" + s.count, 8, false) * 0.74) : 0)
        + 4 + Math.round(this.estTextW(statusTxt, 9, true) * 0.74);
    });
    const totalChipsW = estChipW.reduce((acc, w, i) => acc + (i > 0 ? 8 : 0) + w, 0);
    /** @type {string[]} */
    let chipIds;
    if (totalChipsW <= availW) {
      chipIds = orderedWithMetrics.map(([id]) => id);
    } else {
      // Fixed slack reserved for the "+N" overflow badge estimate.
      const badgeReserve = Math.ceil(this.estTextW("+" + orderedWithMetrics.length, 8, false) + QUOTA_MORE_BADGE_RESERVE);
      const picked = [];
      let usedW = 0;
      for (let i = 0; i < orderedWithMetrics.length; i++) {
        const add = (picked.length > 0 ? 8 : 0) + estChipW[i];
        if (picked.length === 0 || usedW + add <= availW - badgeReserve) {
          picked.push(orderedWithMetrics[i][0]);
          usedW += add;
        } else {
          break;
        }
      }
      chipIds = picked;
    }
    const overflowCount = Math.max(0, orderedWithMetrics.length - chipIds.length);
    // Compute the earliest active 60m sample expiry read-only without mutating `quotaHistory` during render.
    const cutoff = now - 60 * 60 * 1000;
    let minTs = Infinity;
    if (this.quotaHistory && this.quotaHistory.size) {
      for (const pts of this.quotaHistory.values()) {
        if (!pts || !pts.length) continue;
        const fresh = pts.filter((/** @type {any} */ p) => p.ts >= cutoff && p.ts <= now);
        if (fresh.length >= 2) {
          for (let i = 0; i < fresh.length; i++) {
            const ts = fresh[i]?.ts;
            if (typeof ts === "number" && ts < minTs) minTs = ts;
          }
        }
      }
    }
    const nextHistoryExpiry = minTs < Infinity ? minTs + 60 * 60 * 1000 : Infinity;
    const model = {
      providers, provIds, provModels,
      provById: new Map(provModels.map((/** @type {any} */ p) => [p.id, p])),
      nameW, barW, tightFams, chipIds, overflowCount, chipNames,
    };
    this._quotaModelCache = {
      h1: sig.h1,
      h2: sig.h2,
      quotaHistVer,
      builtAt: now,
      nextHistoryExpiry,
      quotaHistory: this.quotaHistory,
      masked: this.masked,
      redactHostsKey,
      redactKey,
      light: pal.light,
      muted: t?.muted,
      dim: t?.dim,
      W,
      model,
    };
    return model;
  },

  orderedAccounts(provId, accounts) {
    const list = accounts || [];
    const order = /** @type {Record<string, any>} */ (this.accountOrder)?.[provId];
    if (!Array.isArray(order) || !order.length) return list;
    const rank = new Map(order.map((k, i) => [k, i]));
    return [...list].sort((a, b) => {
      const ra = rank.has(a.key) ? rank.get(a.key) : 1e9;
      const rb = rank.has(b.key) ? rank.get(b.key) : 1e9;
      return ra - rb;
    });
  },

  clearDragState(cx) {
    this._quotaDragTag = false;
    if (this.dragProvider === null && this.dragAcct === null) return false;
    this.dragProvider = null;
    this.overProvider = null;
    this.dragAcct = null;
    this.overAcct = null;
    cx?.notify?.();
    return true;
  },

  finishProviderDrag(clickedId, provIds) {
    this._quotaDragTag = false;
    const from = this.dragProvider;
    const over = this.overProvider;
    this.dragProvider = null;
    this.overProvider = null;
    if (!from) return false;
    if (over && from !== over) {
      const list = [...provIds];
      const fromIdx = list.indexOf(from);
      const toIdx = list.indexOf(over);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        list.splice(fromIdx, 1);
        list.splice(toIdx, 0, from);
        // Keep the saved rank of providers this gateway does not list.
        this.providerOrder = [...list, ...(this.providerOrder || []).filter((id) => !list.includes(id))];
        this.saveQuotaPrefs();
        return true;
      }
    } else if (clickedId === from) {
      if (this.expandedProviders.has(from)) this.expandedProviders.delete(from);
      else this.expandedProviders.add(from);
      this.saveQuotaPrefs();
    }
    return false;
  },

  finishAcctDrag(provId, clickedKey, acctKeys) {
    this._quotaDragTag = false;
    if (!this.dragAcct || this.dragAcct.prov !== provId) return false;
    const from = this.dragAcct.key;
    const over = this.overAcct;
    this.dragAcct = null;
    this.overAcct = null;
    if (!from) return false;
    if (over && from !== over) {
      const list = [...acctKeys];
      const fromIdx = list.indexOf(from);
      const toIdx = list.indexOf(over);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        list.splice(fromIdx, 1);
        list.splice(toIdx, 0, from);
        const prevOrder = /** @type {any} */ (this.accountOrder)?.[provId];
        const keep = Array.isArray(prevOrder) ? prevOrder.filter((/** @type {string} */ k) => !list.includes(k)) : [];
        this.accountOrder = Object.assign(Object.create(null), this.accountOrder, { [provId]: [...list, ...keep] });
        this.saveQuotaPrefs();
        return true;
      }
    } else if (clickedKey === from) {
      const foldKey = `${provId}::${from}`;
      if (this.expandedAccounts.has(foldKey)) this.expandedAccounts.delete(foldKey);
      else this.expandedAccounts.add(foldKey);
      this.saveQuotaPrefs();
    }
    return false;
  },

  groupQuotaEntries(items, now = Date.now()) {
    /** @type {Record<string, any>} */
    const grouped = Object.create(null);
    /**
     * @param {any} target
     * @param {any} balEntry
     */
    const mergeBalance = (target, balEntry) => {
      if (balEntry.balance && !target.balance) target.balance = balEntry.balance;
      else if (balEntry.error && !target.balance && !target.balanceError) target.balanceError = balEntry.error;
    };
    const normalized = [];
    /** @type {Record<string, { nonBal: number, bal: number }>} */
    const provStats = Object.create(null);
    for (const raw of items || []) {
      if (raw?.provider && raw?.icon && !String(raw.icon).startsWith("file:")) {
        this.providerIcons.set(String(raw.provider).toLowerCase(), String(raw.icon));
      }
      const entry = this.normalizeQuotaItem(raw, now);
      normalized.push(entry);
      const st = (provStats[entry.provider] ??= { nonBal: 0, bal: 0 });
      if (entry.kind === "balance") st.bal += 1;
      else st.nonBal += 1;
    }
    for (const entry of normalized) {
      const prov = entry.provider;
      const stats = provStats[prov];
      if (!grouped[prov]) {
        grouped[prov] = { provider: prov, baseProvider: entry.baseProvider, name: entry.name, accounts: [] };
      } else if (grouped[prov].name === prov && entry.name && entry.name !== prov) {
        grouped[prov].name = entry.name;
      }
      const accounts = grouped[prov].accounts;
      const u = entry.user.trim().toLowerCase();
      const al = entry.alias.trim().toLowerCase();
      const isBal = entry.kind === "balance";
      const matchIdx = accounts.findIndex((/** @type {any} */ cur) => {
        const curIsBal = cur.kind === "balance";
        if (isBal === curIsBal) return false;
        const target = isBal ? cur : entry;
        if (target.balance || target.balanceError) return false;
        const cu = cur.user.trim().toLowerCase();
        const cal = cur.alias.trim().toLowerCase();
        // Same account when both sides name the same user, or — with no user
        // on either side — the same alias. Anonymous fallback merges only when
        // neither side carries identity and the provider has one plan + one balance.
        if (u && cu) return u === cu;
        if (!u && !cu && al && cal) return al === cal;
        if (u || al || cu || cal) return false;
        return stats.nonBal === 1 && stats.bal === 1;
      });
      if (matchIdx >= 0) {
        const cur = accounts[matchIdx];
        if (isBal) mergeBalance(cur, entry);
        else {
          mergeBalance(entry, cur);
          accounts[matchIdx] = entry;
        }
      } else {
        accounts.push(entry);
      }
    }

    for (const group of Object.values(grouped)) {
      /** @type {any[]} */
      const accts = group.accounts;
      const seenKeys = new Map();
      accts.forEach((a, i) => {
        a.num = i + 1;
        const u = a.user.trim().toLowerCase();
        const al = a.alias.trim().toLowerCase();
        const baseKey = u ? `u:${u}` : al ? `a:${al}` : `n:${a.num}`;
        const cnt = (seenKeys.get(baseKey) || 0) + 1;
        seenKeys.set(baseKey, cnt);
        a.key = cnt > 1 ? `${baseKey}#${cnt}` : baseKey;
      });

      if (accts.length > 1) {
        const hasCreditBreakdown = accts.some((a) =>
          a.windows.some((/** @type {any} */ w) => /^extra\s+credits$/i.test(w.name)) &&
          a.windows.some((/** @type {any} */ w) => /^total\s+credits$/i.test(w.name)));
        if (hasCreditBreakdown) {
          for (const a of accts) {
            const cred = a.windows.find((/** @type {any} */ w) => /^credits$/i.test(w.name));
            if (!cred) continue;
            if (!a.windows.some((/** @type {any} */ w) => /^extra\s+credits$/i.test(w.name))) {
              a.windows.push({
                name: "Extra credits", used: 100, remaining: 0, resetsAt: "",
                pool: "", text: false, display: "0 / 0", unit: cred.unit || "credits", unlimited: false,
              });
            }
            if (!a.windows.some((/** @type {any} */ w) => /^total\s+credits$/i.test(w.name))) {
              a.windows.push({
                name: "Total credits", used: cred.used, remaining: cred.remaining, resetsAt: cred.resetsAt || "",
                pool: "", text: false, display: cred.display || "", unit: cred.unit || "credits", unlimited: false,
              });
            }
          }
        }

        const fiveHourByPrefix = new Map();
        for (const a of accts) {
          for (const w of a.windows) {
            if (w.name.includes("·") && /5\s*h/i.test(w.name)) {
              const prefix = w.name.split("·")[0].trim().toLowerCase();
              if (!fiveHourByPrefix.has(prefix)) fiveHourByPrefix.set(prefix, w);
            }
          }
        }
        if (fiveHourByPrefix.size) {
          for (const a of accts) {
            for (const [prefix, tpl] of fiveHourByPrefix) {
              const has5h = a.windows.some((/** @type {any} */ w) =>
                w.name.includes("·") && w.name.split("·")[0].trim().toLowerCase() === prefix && /5\s*h/i.test(w.name));
              if (has5h) continue;
              const w7d = a.windows.find((/** @type {any} */ w) =>
                w.name.includes("·") && w.name.split("·")[0].trim().toLowerCase() === prefix && /7\s*d/i.test(w.name));
              const w7dLeft = w7d ? this.winLeft(w7d) : null;
              if (w7d && w7dLeft != null && w7dLeft <= 0) {
                a.windows.push({
                  name: tpl.name, used: 100, remaining: 0, resetsAt: w7d.resetsAt || "",
                  pool: w7d.pool || tpl.pool || "", text: false, display: "", unit: "", unlimited: false,
                });
              }
            }
          }
        }
      }
    }
    return grouped;
  },

  async fetchQuotas(cx, opts = null) {
    if (this._closed || this.demo || this.configError || !parseDirectGatewayUrl(this.baseUrl).ok) return;
    const startEpoch = this.targetEpoch;
    const wantRefreshReq = Boolean(opts?.refresh) && !this._quotaRefreshUnsupported;
    if (this.quotaInFlight) {
      if (wantRefreshReq && !this._quotaInFlightIsRefresh) {
        try { await this.quotaInFlight; } catch (_) {}
        if (this._closed || this.demo || this.configError || startEpoch !== this.targetEpoch || !parseDirectGatewayUrl(this.baseUrl).ok) return;
        if (this.quotaInFlight) return this.quotaInFlight;
      } else {
        return this.quotaInFlight;
      }
    }
    const startBaseUrl = this.baseUrl;
    const startApiKey = this.remote ? "" : this.gatewayApiKey;
    const startGwId = this.activeGatewayId;
    const startExecOpts = this.execOpts(25000);
    const wantRefresh = Boolean(opts?.refresh) && !this._quotaRefreshUnsupported;
    const silent = Boolean(opts?.silent) && !wantRefresh;
    const mySeq = ++this.quotaFetchSeq;
    const myBusySeq = silent ? 0 : (this._quotaBusySeq = (this._quotaBusySeq || 0) + 1);
    const startedVisible = this.isPanelVisible();
    if (!silent) {
      this.quotaBusy = true;
      if (startedVisible) {
        try { cx?.notify?.(); } catch (_) {}
      }
    }
    const t0 = Date.now();
    this._quotaInFlightIsRefresh = wantRefresh;
    this.quotaInFlight = (async () => {
      try {
        const maybeAuth = this.prepareCurlAuthArgs ? this.prepareCurlAuthArgs(startApiKey, startGwId) : [];
        const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
        if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return;
        const fetchQuotaUrl = async (url, isRefreshPost) => {
          const r = await this._runGuardedExec(
            cx,
            "curl",
            ["-g", "--proto", "=http,https", "-sS", ...authArgs, ...(isRefreshPost ? ["-X", "POST"] : []), "--connect-timeout", "5", "--max-time", "20", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
            startExecOpts,
            30000,
            "quota fetch",
            "quota",
          );
          if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return null;
          return parseCurlJsonResponse(r);
        };
        let d = null;
        if (wantRefresh) {
          try {
            const postRes = await fetchQuotaUrl(`${startBaseUrl}/v1/magpie/quotas/refresh`, true);
            if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return;
            if (!Array.isArray(postRes?.data)) {
              this._quotaRefreshUnsupported = true;
            } else {
              // Upstream POST /quotas/refresh writes {object:"list", data: [...]} containing
              // only SubscriptionQuota entries (no `kind`, and `data: []` when only API-key
              // accounts exist); follow up with ?kept=1 to preserve the full []Quota view.
              const needsKept = postRes.data.length === 0
                || postRes.data.some((/** @type {any} */ x) => !x?.kind);
              if (needsKept) {
                const keptRes = await fetchQuotaUrl(`${startBaseUrl}/v1/magpie/quotas?kept=1`, false).catch(() => null);
                if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return;
                d = Array.isArray(keptRes?.data) ? keptRes : postRes;
              } else {
                d = postRes;
              }
            }
          } catch (err) {
            if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return;
            const st = Number(/** @type {any} */ (err)?.httpStatus);
            if (QUOTA_REFRESH_FALLBACK_STATUSES.includes(st)) {
              this._quotaRefreshUnsupported = true;
              d = null;
            } else {
              throw err;
            }
          }
        }
        if (!d && !this._closed && mySeq === this.quotaFetchSeq && startEpoch === this.targetEpoch) {
          d = await fetchQuotaUrl(`${startBaseUrl}/v1/magpie/quotas`, false);
        }
        if (this._closed || mySeq !== this.quotaFetchSeq || startEpoch !== this.targetEpoch) return;
        if (!Array.isArray(d?.data)) {
          throw new Error(d?.error?.message || "invalid quota payload");
        }
        const qNow = Date.now();
        const hadQuotasAt = this.quotasAt > 0;
        const sigBefore = hashQuotaInputs(this.quotas, this.providerOrder, this.accountOrder);
        const iconsVerBefore = this.providerIcons?._hmVer ?? 0;
        const plansSig = (/** @type {any} */ q) => Object.keys(q || {}).sort().map((p) => {
          const accts = Array.isArray(q[p]?.accounts) ? q[p].accounts : (Array.isArray(q[p]) ? q[p] : []);
          return `${p}:${accts.map((/** @type {any} */ a) => `${a.key || a.alias || a.user || ""}=${a.plan || ""}/${a.kind || ""}`).join(",")}`;
        }).join("|");
        const plansBefore = plansSig(this.quotas);
        this.quotas = this.groupQuotaEntries(d.data, qNow);
        this.quotasAt = qNow;
        this.recordQuotaTelemetry(qNow);
        const sigAfter = hashQuotaInputs(this.quotas, this.providerOrder, this.accountOrder);
        const quotasChanged = !hadQuotasAt || sigAfter.h1 !== sigBefore.h1 || sigAfter.h2 !== sigBefore.h2;
        const iconsChanged = (this.providerIcons?._hmVer ?? 0) !== iconsVerBefore;
        const plansChanged = plansSig(this.quotas) !== plansBefore;
        if (this.isPanelVisible()) {
          if ((iconsChanged || plansChanged) && this.notifyAll) {
            this.notifyAll(cx);
          } else if (!silent || quotasChanged) {
            try { cx?.notify?.(); } catch (_) {}
          }
        } else if (quotasChanged || iconsChanged || plansChanged || !silent) {
          this._stageDirtyOnShow = true;
        }
      } catch (err) {
        if (this._closed && /** @type {any} */ (err)?.aborted) return;
        throw err;
      } finally {
        if (mySeq === this.quotaFetchSeq) {
          this.quotaInFlight = null;
          this._quotaInFlightIsRefresh = false;
        }
      }
    })().finally(async () => {
      if (silent) return;
      try {
        const held = Date.now() - t0;
        if (!this._closed && myBusySeq === this._quotaBusySeq && held >= 0 && held < 800 && cx?.sleep && this.isPanelVisible()) {
          try {
            await cx.sleep(Math.min(800, 800 - held));
          } catch (e) {
            if (!this._closed) throw e;
          }
        }
      } finally {
        if (myBusySeq === this._quotaBusySeq) {
          this.quotaBusy = false;
          if (!this._closed) {
            if (this.isPanelVisible()) {
              try { cx?.notify?.(); } catch (_) {}
            } else if (startedVisible) {
              this._stageDirtyOnShow = true;
            }
          }
        }
      }
    });
    return this.quotaInFlight;
  },

  clearUsageCache() {
    this.usageByPeriod = Object.create(null);
    this.usageDetailByPeriod = Object.create(null);
    this.usageSupported = false;
    // Dropping the cache retires every in-flight probe with it: none of them
    // may commit into a cache that no longer exists.
    this.retireInFlightProbes();
  },

  // Deactivate and forget every period-keyed in-flight probe reference.
  // Called by all lifecycle teardown paths (clearUsageCache, retireUsageFetch,
  // hence switchTarget / loadDemo / close / _restartLiveLoops); switching the
  // selected period never calls it, so a parked probe stays reusable.
  retireInFlightProbes() {
    for (const key of Object.keys(this.usageInFlightByPeriod)) this.usageInFlightByPeriod[key].active = false;
    this.usageInFlightByPeriod = Object.create(null);
  },

  retireUsageFetch() {
    this.usageFetchSeq += 1;
    this.usageInFlight = null;
    this.usageInFlightPeriod = null;
    this.retireInFlightProbes();
  },

  resetUsage() {
    this.retireUsageFetch();
    this.clearUsageCache();
    this.usageLastAttemptAt = 0;
    this.usageUnsupportedUntil = 0;
  },

  // The legacy direct Today probe skips the polling interval, not gateway backoff.
  async fetchTodayUsage(cx) {
    return this.fetchUsage(cx, "today", { force: true });
  },

  /**
   * @param {any} cx
   * @param {import("./utils.js").UsagePeriod} [period]
   * @param {{force?: boolean}} [opts]
   */
  fetchUsage(cx, period = this.usagePeriod, { force = false } = {}) {
    if (this._closed || this.demo || this.configError || !USAGE_PERIODS.includes(period) || !parseDirectGatewayUrl(this.baseUrl).ok) return null;
    const now = Date.now();
    if (this.usageBackoffActive(now) || (!force && now >= this.usageLastAttemptAt && now - this.usageLastAttemptAt < USAGE_ATTEMPT_MIN_MS)) return null;
    // P3: historical windows (7d/30d/All) can be 80-388KB; avoid re-fetching them on every poll tick when fresh (<5m).
    const existingCached = this.usageByPeriod?.[period];
    if (!force && period !== "today" && existingCached && now >= existingCached.fetchedAt && (now - existingCached.fetchedAt) < 300000) {
      return null;
    }
    // Deduplicate the real in-flight probes per period: switching away and
    // back (7d -> 30d -> 7d) reuses the still-parked probe instead of firing a
    // second curl for the same period. Only Today is day-keyed; the other
    // periods stay reusable while their target epoch is unchanged, and their
    // cache freshness is kept current by the polling loop refreshing the
    // selected period on every tick.
    const pending = this.usageInFlightByPeriod[period];
    if (pending && pending.targetEpoch === this.targetEpoch
      && (period !== "today" || pending.reqDayKey === usageDayKey())) {
      // Rebind the active slot to the reused probe: it becomes the only
      // committable generation again, so its reply commits when it lands.
      for (const key of Object.keys(this.usageInFlightByPeriod)) this.usageInFlightByPeriod[key].active = false;
      pending.active = true;
      this.usageInFlight = pending.promise;
      this.usageInFlightPeriod = period;
      return pending.promise;
    }
    if (this.usageInFlight) {
      if (this.usageInFlightPeriod === period) {
        // A Today probe from before midnight can never commit: start a fresh
        // one for the new day instead of handing its doomed promise back.
        const cur = this.usageInFlightByPeriod[period];
        const staleDay = period === "today" && Boolean(cur) && cur.reqDayKey !== usageDayKey();
        if (!staleDay) return this.usageInFlight;
      } else if (!force) return null;
    }
    const reqDayKey = period === "today" ? usageDayKey() : null;
    // Only Today has a local-day boundary. Never show yesterday as Today.
    if (reqDayKey && this.todayUsage?.dayKey && this.todayUsage.dayKey !== reqDayKey) this.todayUsage = null;

    // A different explicitly requested period retires the previous probe.
    // Its host exec may still finish, but its reply and finally are obsolete.
    const mySeq = ++this.usageFetchSeq;
    const startEpoch = this.targetEpoch;
    const startBaseUrl = this.baseUrl;
    const startApiKey = this.remote ? "" : this.gatewayApiKey;
    const startGwId = this.activeGatewayId;
    const startExecOpts = this.execOpts(15000);
    const entry = { seq: mySeq, targetEpoch: startEpoch, reqDayKey, period, active: true, promise: null };
    // The new probe is the only committable generation. Parked probes of other
    // periods stay referenced for later reuse but can no longer commit.
    for (const key of Object.keys(this.usageInFlightByPeriod)) this.usageInFlightByPeriod[key].active = false;
    this.usageInFlightByPeriod[period] = entry;
    const canCommit = () => !this._closed && entry.active && startEpoch === this.targetEpoch
      && (!reqDayKey || usageDayKey() === reqDayKey);
    this.usageLastAttemptAt = now;
    this.usageInFlightPeriod = period;
    const myProbe = (async () => {
      try {
        const usageUrl = `${startBaseUrl}/v1/magpie/usage?period=${encodeURIComponent(period)}`;
        const maybeAuth = this.prepareCurlAuthArgs ? this.prepareCurlAuthArgs(startApiKey, startGwId) : [];
        const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
        if (!canCommit()) return null;
        // A host exec that never settles must not pin usageInFlight forever.
        const r = await this._runGuardedExec(
          cx,
          "curl",
          ["-g", "--proto", "=http,https", "-sS", ...authArgs, "--connect-timeout", "5", "--max-time", "12", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", usageUrl],
          startExecOpts,
          USAGE_FETCH_RACE_MS,
          "usage fetch",
          "other",
        );
        if (!canCommit()) return null;
        const d = parseCurlJsonResponse(r);
        // Require the requested period and at least one numeric core metric:
        // a bare {period:"today"} or calls:null is not a real zero total.
        if (!d || typeof d !== "object" || Array.isArray(d)) return null;
        /** @param {any} v */
        const isCoreNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
        if (d.period !== period || !(isCoreNum(d.calls) || isCoreNum(d.input) || isCoreNum(d.output) || isCoreNum(d.cost))) return null;
        /** @param {any} v */
        const safeNum = (v) => (isCoreNum(v) ? v : 0);
        const input = safeNum(d.input);
        const output = safeNum(d.output);
        const cacheRead = safeNum(d.cache_read);
        const cacheWrite = safeNum(d.cache_write);
        const totalTokens = input + output + cacheRead + cacheWrite;
        const cost = safeNum(d.cost);
        const calls = safeNum(d.calls);
        // Finite fields can still overflow the aggregate.
        if (!Number.isFinite(totalTokens) || !Number.isFinite(cost) || !Number.isFinite(calls)) return null;
        // Parsing can cross midnight after the initial Today check.
        if (!canCommit()) return null;
        const usage = { calls, input, output, cacheRead, cacheWrite, totalTokens, cost, dayKey: reqDayKey, fetchedAt: Date.now() };
        this.usageByPeriod[period] = usage;
        // Store compact breakdown metadata separately (dropping bulky `rates` histograms) so todayUsage keeps its exact 9-key shape.
        if (!this.usageDetailByPeriod || typeof this.usageDetailByPeriod !== "object") {
          this.usageDetailByPeriod = Object.create(null);
        }
        const mapRows = (arr, kind) => {
          const seenAcctKeys = new Set();
          return (Array.isArray(arr) ? arr : [])
            .filter((x) => x && typeof x === "object")
            .map((x) => {
              const rIn = safeNum(x.input), rOut = safeNum(x.output), rCr = safeNum(x.cache_read), rCw = safeNum(x.cache_write);
              const rSum = rIn + rOut + rCr + rCw;
              const rTok = Math.max(Number.isFinite(rSum) ? rSum : 0, safeNum(x.tokens));
              const acctField = String(x.name ?? x.account ?? x.providerKeyName ?? x.providerKeyId ?? "").trim();
              const provStr = String(x.provider || "").trim();
              const idStr = String(x.id || x.providerKeyId || acctField || x.model || provStr || "");
              const rawName = kind === "models"
                ? String(x.model || x.name || idStr)
                : kind === "accounts"
                  ? String(acctField || provStr || idStr)
                  : String(x.agent || x.name || idStr);
              return {
                id: idStr,
                name: rawName,
                account: acctField,
                provider: provStr,
                calls: safeNum(x.calls ?? x.requests),
                errors: safeNum(x.errors),
                input: rIn,
                output: rOut,
                cacheRead: rCr,
                tokens: Number.isFinite(rTok) ? rTok : 0,
                cost: safeNum(x.cost),
              };
            })
            .filter((row) => {
              if (kind !== "accounts") return true;
              const dedupeKey = `${row.provider.toLowerCase()}\u0000${row.account.toLowerCase()}\u0000${row.id.toLowerCase()}`;
              if (seenAcctKeys.has(dedupeKey)) return false;
              seenAcctKeys.add(dedupeKey);
              return true;
            })
            .sort((a, b) => (b.cost - a.cost) || (b.tokens - a.tokens) || (b.calls - a.calls))
            .slice(0, 6);
        };
        const rawAccts = Array.isArray(d.by_account || d.accounts) ? (d.by_account || d.accounts) : [];
        const rawProvKeys = Array.isArray(d.providerKeys) ? d.providerKeys : [];
        const acctProviders = new Set(
          rawAccts
            .filter((x) => x && typeof x === "object")
            .map((x) => String(x.provider || "").trim().toLowerCase())
            .filter(Boolean),
        );
        const validProvKeys = rawProvKeys.filter((x) => {
          if (!x || typeof x !== "object") return false;
          const noKeyMeta = !String(x.providerKeyId ?? "").trim() && !String(x.providerKeyName ?? "").trim();
          if (noKeyMeta && String(x.id || "").endsWith("#") && acctProviders.has(String(x.provider || "").trim().toLowerCase())) {
            return false;
          }
          return true;
        });
        const pkCountByProv = new Map();
        for (const x of validProvKeys) {
          const pk = String(x.provider || "").trim().toLowerCase();
          pkCountByProv.set(pk, (pkCountByProv.get(pk) || 0) + 1);
        }
        const normProvKeys = validProvKeys.map((x) => {
          const pk = String(x.provider || "").trim().toLowerCase();
          const explicitName = String(x.name ?? x.account ?? "").trim() || String(x.providerKeyName ?? "").trim();
          const resolvedAcct = explicitName || ((pkCountByProv.get(pk) || 0) > 1 ? String(x.providerKeyId ?? "").trim() : "");
          return {
            ...x,
            id: String(x.id || x.providerKeyId || explicitName || x.provider || ""),
            name: resolvedAcct,
            account: resolvedAcct,
          };
        });
        const mergedAccts = normProvKeys.length ? [...rawAccts, ...normProvKeys] : rawAccts;
        const timed = safeNum(d.timed);
        const ttftMs = safeNum(d.ttft_ms);
        const decMs = safeNum(d.decode_ms);
        const decOut = safeNum(d.decode_out);
        const rawSeries = Array.isArray(d.series) ? d.series.slice(-31) : [];
        this.usageDetailByPeriod[period] = {
          errors: safeNum(d.errors),
          retried: safeNum(d.retried),
          canceled: safeNum(d.canceled),
          reasoning: safeNum(d.reasoning),
          credits: safeNum(d.credits),
          sessionCount: safeNum(d.sessionCount),
          avgTtftMs: timed > 0 && ttftMs > 0 ? Math.round(ttftMs / timed) : null,
          avgTokPerS: decMs > 0 && decOut > 0 ? Math.round(decOut / (decMs / 1000)) : null,
          models: mapRows(d.by_model || d.models, "models"),
          agents: mapRows(d.by_agent || d.agents, "agents"),
          accounts: mapRows(mergedAccts, "accounts"),
          series: rawSeries.map((s) => ({
            label: String(s?.label || ""),
            calls: safeNum(s?.calls),
            tokens: (typeof s?.tokens === "number" && Number.isFinite(s.tokens) && s.tokens >= 0)
              ? s.tokens
              : safeNum(s?.input) + safeNum(s?.output) + safeNum(s?.cache_read) + safeNum(s?.cache_write),
            cost: safeNum(s?.cost),
            errors: safeNum(s?.errors),
          })),
        };
        this.usageSupported = true;
        this.notifyUsageFooter(cx);
        return usage;
      } catch (err) {
        // Only the current request can declare this optional gateway endpoint
        // unsupported. Drop all hot periods and do not probe again for 5min.
        if (!canCommit()) return null;
        const status = Number(/** @type {any} */ (err)?.httpStatus);
        if (USAGE_UNSUPPORTED_STATUSES.includes(status)) {
          this.usageUnsupportedUntil = Date.now() + USAGE_UNSUPPORTED_BACKOFF_MS;
          const hadUsage = this.usageSupported || Object.keys(this.usageByPeriod).length > 0;
          this.clearUsageCache();
          if (hadUsage) this.notifyUsageFooter(cx);
        }
        return null;
      }
    })().finally(() => {
      if (this.usageInFlightByPeriod[period] === entry) delete this.usageInFlightByPeriod[period];
      // Clear the active slot only while it still points at this probe: a
      // rebound (reused) or replaced slot belongs to another generation.
      if (this.usageInFlight === myProbe) {
        this.usageInFlight = null;
        this.usageInFlightPeriod = null;
      }
    });
    entry.promise = myProbe;
    this.usageInFlight = myProbe;
    return myProbe;
  },

  /**
   * Whether the gateway's unsupported-usage backoff still holds. A wall clock
   * that stepped back would otherwise stretch it past its 5 minutes.
   * @param {number} now
   */
  usageBackoffActive(now) {
    if (this.usageUnsupportedUntil - now > USAGE_UNSUPPORTED_BACKOFF_MS) {
      this.usageUnsupportedUntil = now + USAGE_UNSUPPORTED_BACKOFF_MS;
    }
    return now < this.usageUnsupportedUntil;
  },

  // The 250ms cache can still say "visible" right after a panel switch.
  isPanelLiveVisible() {
    const vis = typeof this.readVisibility === "function" ? this.readVisibility(true) : null;
    return vis ? Boolean(vis.panelVisible) : this.isPanelVisible();
  },

  notifyUsageFooter(cx) {
    if (!this.isPanelLiveVisible() || !this.notifyRoot?.(cx)) this._stageDirtyOnShow = true;
  },

  /**
   * Shared trace/quota scheduling entry (legacy name). Refresh the selected
   * period with the per-attempt limit; when hidden with alerts muted or
   * background polling off, issue no new probe at all.
   * @param {any} cx
   */
  maybeFetchTodayUsage(cx) {
    if (this._closed || this.demo || this.configError || this.usageBackoffActive(Date.now())) return null;
    if (!this.isPanelLiveVisible() && (!this.alertsEnabled || this.backgroundPolling === "off")) return null;
    return this.fetchUsage(cx);
  },

  async pollQuota(cx, opts = {}) {
    const myQuotaEpoch = Number.isInteger(opts?.epoch)
      ? opts.epoch
      : (this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1);
    this.quotaPaused = false;
    this._quotaPolling = true;
    try {
      while (!this._closed && myQuotaEpoch === this.quotaPollEpoch) {
        if (!this.wantsQuotaPolling()) {
          this.quotaPaused = true;
          await this.waitForQuotaResume();
          if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
          this.quotaPaused = false;
          continue;
        }
        try {
        if (this.configError || this.targetDiscovering || !parseDirectGatewayUrl(this.baseUrl).ok) {
          await new Promise((r) => { this._quotaSleepWaiters.add(r); });
          if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
          continue;
        }
        const fetchEpoch = this.targetEpoch;
        try { await this.fetchQuotas(cx, { silent: true }); } catch (_) { /* keep the last numbers */ }
        if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
        if (this.targetEpoch !== fetchEpoch) continue;
        const histNow = Date.now();
        if (this.isPanelVisible() && this.quotas && Object.keys(this.quotas).length > 0 && !this._quotaHistoryUnsupported && (!this._quotaHistoryAt || histNow < this._quotaHistoryAt || (histNow - this._quotaHistoryAt) >= 15 * 60 * 1000)) {
          const histP = this.fetchQuotaHistory?.(cx);
          if (histP && typeof histP.catch === "function") histP.catch(() => {});
        }
        const usageP = this.maybeFetchTodayUsage?.(cx);
        if (usageP && typeof usageP.catch === "function") usageP.catch(() => {});
        let sleepBase = 0;
        const panelVisible = this.isPanelVisible();
        let isBg = !panelVisible;
        let nextWait = panelVisible ? QUOTA_POLL_MS : QUOTA_POLL_BG_MS;
        while (!this._closed && myQuotaEpoch === this.quotaPollEpoch) {
          if (nextWait <= 0 || this.targetEpoch !== fetchEpoch) break;
          sleepBase = Date.now();
          this._quotaSleepIsBg = isBg;
          this._quotaSleepShortened = false;
          try {
            await this.sleepWithWaiters(cx, nextWait, this._quotaSleepWaiters);
          } finally {
            this._quotaSleepIsBg = false;
          }
          if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
          if (this.targetEpoch !== fetchEpoch) break;
          if (!this.wantsQuotaPolling()) break;
          if (this._quotaSleepShortened && this.isPanelVisible()) {
            const nowW = Date.now();
            nextWait = nowW < sleepBase ? 0 : Math.min(QUOTA_POLL_MS, Math.max(0, sleepBase + QUOTA_POLL_MS - nowW));
            isBg = false;
            continue;
          }
          break;
        }
        } catch (e) {
          // Like poll(): back off and retry instead of leaving the quota loop
          // (and the usage refresh riding on it) dead until the next restart.
          if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
          try { console?.error?.("[routing] quota loop error", this.masked ? redactDiagnosticText(/** @type {any} */ (e)?.message ?? e, gatewayRedactHosts(this), this.gatewayApiKey || null) : e); } catch (_) {}
          await this.sleepWithWaiters(cx, 4000, this._quotaSleepWaiters);
          if (this._closed || myQuotaEpoch !== this.quotaPollEpoch) return;
        }
      }
    } finally {
      if (myQuotaEpoch === this.quotaPollEpoch) {
        this._quotaPolling = false;
      }
    }
  },

  tightestQuotaLeft(group) {
    const accts = primaryQuotaAccounts(group?.accounts || []);
    if (!accts.length) return null;
    const oneEach = accts.every((/** @type {any} */ a) => (a.allow || []).length <= 1);
    const bestByPool = new Map();
    for (const a of accts) {
      for (const h of a.allow || []) {
        if (typeof h?.left !== "number" || !Number.isFinite(h.left)) continue;
        const label = oneEach ? "" : String(h.label || "");
        const cur = bestByPool.get(label);
        if (cur === undefined || h.left > cur) bestByPool.set(label, h.left);
      }
    }
    if (!bestByPool.size) {
      let bestDirect = null;
      for (const a of accts) {
        if (typeof a?.left === "number" && Number.isFinite(a.left)) {
          bestDirect = bestDirect == null ? a.left : Math.max(bestDirect, a.left);
        }
      }
      return bestDirect;
    }
    let maxPool = -Infinity;
    for (const v of bestByPool.values()) {
      if (v > maxPool) maxPool = v;
    }
    return Number.isFinite(maxPool) ? maxPool : null;
  },

  /** Compute burn rate for a provider and prune expired samples from `quotaHistory`. */
  burnRateOf(provId, now = Date.now()) {
    const raw = this.quotaHistory.get(provId);
    if (!raw?.length) return null;
    const cutoff = now - 60 * 60 * 1000;
    const pts = raw.filter((/** @type {any} */ p) => p.ts >= cutoff && p.ts <= now);
    if (pts.length !== raw.length) {
      if (pts.length) this.quotaHistory.set(provId, pts);
      else this.quotaHistory.delete(provId);
    }
    return computeBurnRate(pts, now);
  },

  async fetchQuotaHistory(cx, { force = false } = {}) {
    if (this._closed || this.demo || this.configError || this._quotaHistoryUnsupported || !parseDirectGatewayUrl(this.baseUrl).ok) return null;
    if (this._quotaHistoryInFlight) return this._quotaHistoryInFlight;
    const now = Date.now();
    if (!force && this._quotaHistoryAt && now >= this._quotaHistoryAt && (now - this._quotaHistoryAt) < 15 * 60 * 1000) {
      return null;
    }
    const startEpoch = this.targetEpoch;
    const startBaseUrl = this.baseUrl;
    const startApiKey = this.remote ? "" : this.gatewayApiKey;
    const startGwId = this.activeGatewayId;
    const startExecOpts = this.execOpts(20000);
    const p = (async () => {
      try {
        const url = `${startBaseUrl}/v1/magpie/quotas/history`;
        const maybeAuth = this.prepareCurlAuthArgs ? this.prepareCurlAuthArgs(startApiKey, startGwId) : [];
        const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
        if (this._closed || startEpoch !== this.targetEpoch) return null;
        const r = await this._runGuardedExec(
          cx,
          "curl",
          ["-g", "--proto", "=http,https", "-sS", ...authArgs, "--connect-timeout", "5", "--max-time", "15", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
          startExecOpts,
          22000,
          "quota history fetch",
          "other",
        );
        if (this._closed || startEpoch !== this.targetEpoch) return null;
        const d = parseCurlJsonResponse(r);
        if (!Array.isArray(d?.data)) return null;
        const fetchNow = Date.now();
        this._quotaHistoryAt = fetchNow;
        const cutoff = fetchNow - 60 * 60 * 1000;
        /** @type {Map<string, Array<{ buckets: Map<number, number>, raw: Array<{ ts: number, left: number }> }>>} */
        const acctsByProv = new Map();
        const quotaKeys = Object.keys(this.quotas || {});
        for (const item of d.data) {
          const rawProv = String(item?.provider || "").trim();
          if (!rawProv || !Array.isArray(item?.lines) || !item.lines.length) continue;
          const prov = (this.quotas && Object.hasOwn(this.quotas, rawProv))
            ? rawProv
            : (quotaKeys.find((k) => k.toLowerCase() === rawProv.toLowerCase()) || rawProv);
          const groupAccts = this.quotas?.[prov]?.accounts || [];
          const groupHasPrimaryWin = groupAccts.some((/** @type {any} */ a) =>
            (a?.windows || []).some((/** @type {any} */ w) => !w?.text && !w?.aside));
          const nonAsideLines = item.lines.filter((/** @type {any} */ ln) => !ln?.aside);
          if (!nonAsideLines.length && groupHasPrimaryWin) continue;
          const candidateLines = nonAsideLines.length ? nonAsideLines : item.lines;
          const buckets = new Map();
          const rawPts = [];
          for (const ln of candidateLines) {
            const pts = Array.isArray(ln?.points) ? ln.points : [];
            for (const pt of pts) {
              const rawTs = parseHistoryTimestamp(pt?.at);
              const left = finiteOrNull(pt?.left);
              if (!Number.isFinite(rawTs) || left == null) continue;
              if (rawTs < cutoff || rawTs > fetchNow + 5000) continue;
              const ts = Math.min(rawTs, fetchNow);
              const clamped = Math.max(0, Math.min(100, left));
              rawPts.push({ ts, left: clamped });
              const b = Math.floor(ts / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
              const prevB = buckets.get(b);
              if (prevB === undefined || clamped < prevB) buckets.set(b, clamped);
            }
          }
          if (!buckets.size) continue;
          rawPts.sort((a, b) => a.ts - b.ts);
          if (!acctsByProv.has(prov)) acctsByProv.set(prov, []);
          acctsByProv.get(prov).push({ buckets, raw: rawPts });
        }
        let seededAny = false;
        for (const [prov, acctSeries] of acctsByProv) {
          /** @type {Array<{ ts: number, left: number }>} */
          let histPts = [];
          if (acctSeries.length === 1) {
            const only = acctSeries[0];
            if (only.buckets.size >= 2) {
              histPts = [...only.buckets.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([ts, left]) => ({ ts: Math.min(fetchNow, ts), left }));
            } else {
              histPts = only.raw;
            }
          } else {
            const allBucketKeys = new Set();
            for (const s of acctSeries) {
              for (const b of s.buckets.keys()) allBucketKeys.add(b);
            }
            const sortedBuckets = [...allBucketKeys].sort((a, b) => a - b);
            const perAcctSorted = acctSeries.map((s) => [...s.buckets.entries()].sort((a, b) => a[0] - b[0]));
            for (const b of sortedBuckets) {
              let complete = true;
              let maxLeft = -Infinity;
              for (const entries of perAcctSorted) {
                let val = null;
                for (let i = entries.length - 1; i >= 0; i--) {
                  if (entries[i][0] <= b && (b - entries[i][0]) <= HISTORY_HOLD_MAX_MS) {
                    val = entries[i][1];
                    break;
                  }
                }
                if (val === null && entries.length && entries[0][0] > b && (entries[0][0] - b) <= HISTORY_BUCKET_MS) {
                  val = entries[0][1];
                }
                if (val === null) {
                  complete = false;
                  break;
                }
                if (val > maxLeft) maxLeft = val;
              }
              if (complete && Number.isFinite(maxLeft)) {
                histPts.push({ ts: Math.min(fetchNow, b), left: maxLeft });
              }
            }
          }
          if (histPts.length < 2) continue;
          const existing = (this.quotaHistory.get(prov) || []).filter((/** @type {any} */ pt) => pt.ts >= cutoff && pt.ts <= fetchNow);
          const merged = existing.length
            ? [...histPts.filter((pt) => pt.ts < existing[0].ts - 30000), ...existing]
            : histPts;
          merged.sort((a, b) => a.ts - b.ts);
          const deduped = [];
          for (const pt of merged) {
            const prev = deduped[deduped.length - 1];
            if (prev && Math.abs(pt.ts - prev.ts) < 5000 && pt.left === prev.left) continue;
            deduped.push(pt);
          }
          if (deduped.length >= 2) {
            this.quotaHistory.set(prov, deduped.slice(-60));
            seededAny = true;
          }
        }
        if (seededAny && this.isPanelVisible?.()) {
          try { cx?.notify?.(); } catch (_) {}
        }
        return d.data;
      } catch (err) {
        if (this._closed || startEpoch !== this.targetEpoch) return null;
        const st = Number(/** @type {any} */ (err)?.httpStatus);
        if (USAGE_UNSUPPORTED_STATUSES.includes(st)) {
          this._quotaHistoryUnsupported = true;
        }
        return null;
      } finally {
        if (this._quotaHistoryInFlight === p) this._quotaHistoryInFlight = null;
      }
    })();
    this._quotaHistoryInFlight = p;
    return p;
  },

  recordQuotaTelemetry(now = Date.now()) {
    const cutoff = now - 60 * 60 * 1000;
    const quotas = this.quotas || {};
    for (const [provId, group] of Object.entries(quotas)) {
      const left = this.tightestQuotaLeft(group);
      if (left == null) {
        // The burn-rate samples are void, but the alert tier is kept: dropping
        // it would let the next real 0% read as a fresh escalation and skip
        // the 15 minute cooldown of the Exhausted alert already shown.
        this.quotaHistory.delete(provId);
        continue;
      }
      let hist = (this.quotaHistory.get(provId) || []).filter((/** @type {any} */ p) => p.ts >= cutoff && p.ts <= now);
      hist.push({ ts: now, left });
      if (hist.length > 120) hist = hist.slice(-120);
      this.quotaHistory.set(provId, hist);
      const displayName = safeProviderName(provId, group.name, this.masked, this.masked ? gatewayRedactHosts(this) : "", this.masked ? (this.gatewayApiKey || null) : null);
      this.maybeAlertQuota(provId, displayName, left, now);
    }
    const staleKeys = new Set([
      ...this.quotaHistory.keys(),
      ...this.prevQuotaLeft.keys(),
      ...this.prevQuotaTier.keys(),
    ]);
    for (const provId of staleKeys) {
      if (!Object.hasOwn(quotas, provId)) {
        this.quotaHistory.delete(provId);
        this.prevQuotaLeft.delete(provId);
        this.prevQuotaTier.delete(provId);
      }
    }
  },

  rememberAlertCooldown(key, now) {
    this.alertCooldowns.delete(key);
    if (this.alertCooldowns.size >= 256) {
      for (const [k, at] of this.alertCooldowns) {
        if (now - at >= 24 * 60 * 60 * 1000) this.alertCooldowns.delete(k);
      }
    }
    if (this.alertCooldowns.size >= 256) {
      const oldest = this.alertCooldowns.entries().next();
      if (!oldest.done) this.alertCooldowns.delete(oldest.value[0]);
    }
    this.alertCooldowns.set(key, now);
  },

  maybeAlertQuota(provId, label, left, now = Date.now()) {
    // An unknown (non-finite) reading is not a quota state: never record it,
    // never alert on it, never spend the cooldown a real alert needs.
    if (left == null || !Number.isFinite(left)) return;
    const prev = this.prevQuotaLeft.get(provId);
    // The panel draws Math.round(left) <= 0 as Exhausted: alert on the same line.
    const outOf = (/** @type {number} */ v) => Math.round(v) <= 0;
    const prevTier = this.prevQuotaTier.get(provId)
      || (prev === undefined ? "ok" : outOf(prev) ? "exhausted" : prev <= 15 ? "low" : "ok");
    const tier = outOf(left) ? "exhausted" : left <= 15 ? "low" : "ok";
    this.prevQuotaLeft.set(provId, left);
    this.prevQuotaTier.set(provId, tier);
    if (!this.alertsEnabled || this.demo || tier === "ok") return;
    if (prev !== undefined && prev <= 15 && left >= prev && tier === prevTier) return;
    const escalated = tier === "exhausted" && prevTier !== "exhausted";
    const key = `q:${provId}`;
    const lastAt = this.alertCooldowns.get(key) || 0;
    if (!escalated && lastAt <= now && now - lastAt < 15 * 60 * 1000) return;
    this.rememberAlertCooldown(key, now);
    const rate = this.burnRateOf(provId, now);
    const tail = rate ? ` · ~${rate.pctPerHr}%/h` : "";
    notify({
      title: tier === "exhausted" ? `Quota Exhausted: ${label}` : `Low Quota: ${label}`,
      level: tier === "exhausted" ? "error" : "warning",
      timeout: 7000,
      body: tier === "exhausted" ? `0% remaining${tail}` : `${Math.round(left)}% remaining${tail}`,
    });
  },

  maybeAlertError(r, now = Date.now()) {
    if (!this.alertsEnabled || this.demo || !r?.done || !(r.status >= 400)) return;
    if (this.notifiedErrors.has(r.id)) return;
    this.notifiedErrors.add(r.id);
    if (this.notifiedErrors.size > 200) {
      const first = this.notifiedErrors.values().next().value;
      this.notifiedErrors.delete(first);
    }
    const lastTry = r.tries?.length ? r.tries[r.tries.length - 1] : null;
    const tryMeta = lastTry ? (r.order || []).find((/** @type {any} */ o) =>
      (lastTry.id && (o.id === lastTry.id || o.who === lastTry.id)) ||
      (!lastTry.id && lastTry.who && o.who === lastTry.who)) : null;
    const seat = lastTry ? this.seatEntry(r, lastTry) : null;
    const acctRow = seat?.key ? this.acctOf(seat.key) : null;
    const safeProvider = provLabel(r.provider || lastTry?.provider || tryMeta?.provider || "");
    const tryNameLc = String(lastTry?.name || "").toLowerCase();
    const tryWhoLc = String(lastTry?.who || "").toLowerCase();
    const spLc = safeProvider.toLowerCase();
    const isAcctName = Boolean(spLc) && (spLc === tryNameLc || spLc === tryWhoLc);
    const maskedProvider = (safeProvider.includes("@") || isAcctName)
      ? provLabel(lastTry?.provider || tryMeta?.provider || "")
      : safeProvider;
    const acct = this.masked
      ? ((safeProviderName(maskedProvider, maskedProvider, true, extraRedactHosts(this, r), this.gatewayApiKey || null) === "Provider" && maskedProvider !== "Provider")
          ? "provider"
          : (maskedProvider || "provider"))
      : (acctRow?.name || seat?.name || safeProvider || "provider");
    const key = `err:${seat?.key || safeProvider || "provider"}`;
    const lastAt = this.alertCooldowns.get(key) || 0;
    if (lastAt <= now && now - lastAt < 2 * 60 * 1000) return;
    this.rememberAlertCooldown(key, now);
    const reason = HTTP_REASONS[r.status] ? ` ${HTTP_REASONS[r.status]}` : "";
    const errBody = `${agentLabel(r.agent || FALLBACK_AGENT_KEY)} → ${acct} (${r.status}${reason})`;
    notify({
      title: "Magpie Request Failed",
      level: "error",
      timeout: 6000,
      body: this.masked
        ? redactDisplayText(errBody, [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote], this.gatewayApiKey || null)
        : errBody,
    });
  },

  /**
   * Commit any active provider or account reorder drag gesture.
   * @param {string[]} provIds
   * @param {Map<string, string[]> | null} acctKeysByProv
   * @param {any} cx2
   */
  commitQuotaDrag(provIds, acctKeysByProv, cx2) {
    this._quotaDragTag = false;
    let hadDrag = false;
    let reordered = false;
    if (this.dragAcct) {
      hadDrag = true;
      const pId = this.dragAcct.prov;
      const keys = acctKeysByProv?.get(pId) || [];
      reordered = this.finishAcctDrag(pId, null, keys) || reordered;
    }
    if (this.dragProvider) {
      hadDrag = true;
      reordered = this.finishProviderDrag(null, provIds) || reordered;
    }
    if (reordered) this.lastDragEndAt = Date.now();
    if (hadDrag) cx2?.notify?.();
    return reordered;
  },

  quotaPanel(t, sf = surfaceTokens(t, false)) {
    const W = this.stageWidth() || 336;
    const pal = statusPalette(t);
    const now = Date.now();
    const M = this.quotaPanelModel(t, W, now);
    const providers = M.providers;
    const provIds = M.provIds;
    const nameW = M.nameW, barW = M.barW, tightFams = M.tightFams;
    const fromProvIdx = this.dragProvider ? provIds.indexOf(this.dragProvider) : -1;
    const acctKeysByProv = new Map();
    /** @param {any} cx2 */
    const commitAnyDrag = (cx2) => this.commitQuotaDrag(provIds, acctKeysByProv, cx2);
    try {
      /** @type {import("gpui-kit").Element[]} */
      const rows = [];
      /**
       * @param {any} read
       * @param {number} size
       */
      const readEl = (read, size) => h_flex().items_center().flex_none()
        .children(read.segs.map((/** @type {any} */ g) => div().text_size(size).flex_none()
          .when(Boolean(g.sep), (el) => el.px(3))
          .text_color(g.color || (g.sep ? t.dim : t.muted))
          .when(Boolean(g.strong), (el) => el.font_semibold())
          .child(g.text)));
      /**
       * @param {string} text
       * @param {any} color
       * @param {number} size
       */
      const plainEl = (text, color, size) => div().text_size(size).font_semibold().text_color(color).flex_none().child(text);
      /**
       * @param {any} allow
       * @param {any} balance
       * @param {any} error
       * @param {number} size
       * @param {boolean} [compact]
       */
      const statusEl = (allow, balance, error, size, compact = false) => {
        const fams = compact ? null : this.quotaFamilies(allow);
        if (fams) {
          const one = tightFams || fams.length > 2;
          return h_flex().items_center().flex_none().gap(8)
            .children(fams.map((/** @type {any} */ f) => h_flex().items_center().flex_none().gap(3)
              .child(iconNamed(f.icon, size + 1.5, t.muted))
              .child(h_flex().items_center().flex_none().min_w(Math.round(size * (one ? 3 : 6)))
                .child(readEl(this.quotaRead(f.allows, one, t), size)))));
        }
        const read = this.quotaRead(allow, compact, t);
        if (read) return readEl(read, size);
        if (balance) return plainEl(String(balance), pal.ok, size);
        if (error) return plainEl("Error", pal.err, size);
        return plainEl("Ready", pal.ok, size);
      };
      /** @param {any} q */
      const acctStatusBadge = (q) => statusEl(q.allow, this.masked ? "" : q.balance, q.balance ? "" : q.error, 8.5);
      /**
       * @param {any} q
       * @param {number} idx
       * @param {number} wName
       */
      const buildAccountBars = (q, idx, wName) => {
        const pm = M.provModels[idx];
        const data = pm.bars[pm.accounts.indexOf(q)];
        const { bars, foot, nextReset } = data;
        const pId = providers[idx]?.[0] ?? idx;
        const barRows = bars.map((/** @type {any} */ b) => h_flex().items_center().gap(5)
          .when(Boolean(b.aside), (el) => el.opacity(0.68))
          .when(Boolean(b.tooltip), (el) => el.tooltip(b.tooltip))
          .child(div().w(wName).text_size(8.5).text_color(t.muted).flex_none().truncate().child(b.label))
          .child(div().w(barW).h(3).rounded(2).bg(t.border).flex_none()
            .when(b.frac > 0, (el) => el.child(div().h_full().rounded(2).w(Math.max(2, Math.round(barW * b.frac))).bg(b.barColor || b.color))))
          .child(div().text_size(8.5).text_color(b.color).flex_none().child(b.valText)));
        if (foot) {
          if (foot.dot) {
            barRows.push(h_flex().items_center().gap(6)
              .child(div().size(5).rounded(2.5).bg(foot.dotColor || foot.color).flex_none())
              .child(div().text_size(foot.size).when(Boolean(foot.bold), (el) => el.font_semibold()).text_color(foot.color).child(foot.text)));
          } else {
            barRows.push(div().text_size(foot.size).text_color(foot.color).child(foot.text));
          }
        }
        if (data.meta) {
          const meta = data.meta;
          barRows.push(h_flex().id(`quota-acct-meta-${pId}-${q.key}`).items_center().gap(5).flex_wrap()
            .when(Boolean(meta.resets), (el) => el.child(
              div().id(`quota-resets-${pId}-${q.key}`).px(4).py(0.5).rounded(4).text_size(8)
                .bg(rgba(t.accent, pal.light ? 0.10 : 0.16)).border(1).border_color(rgba(t.accent, 0.35))
                .text_color(t.accent).flex_none()
                .when(Boolean(meta.resets.tip), (b) => b.tooltip(meta.resets.tip))
                .child(meta.resets.text)))
            .when(meta.items.length > 0, (el) => el.child(
              div().text_size(8).text_color(t.dim).child(meta.items.join(" · ")))));
        }
        return { barRows, nextReset };
      };
      if (!this.quotaOpen && !this.dragProvider && !this.dragAcct
        && !this._quotaDragTag) {
        return this.renderQuotaSummary(t, pal, M, providers, provIds, statusEl, now, null, commitAnyDrag, sf);
      }

      for (let provIdx = 0; provIdx < providers.length; provIdx++) {
        const [id, group] = providers[provIdx];
        const pm = M.provById.get(id);
        const rawAccounts = pm.rawAccounts;
        if (!rawAccounts.length) continue;
        const accounts = pm.accounts;
        const acctKeys = pm.acctKeys;
        acctKeysByProv.set(id, acctKeys);
        const provFolded = !this.expandedProviders.has(id);
        const provDragging = this.dragProvider === id && this.overProvider !== id;
        const provDropTarget = this.dragProvider !== null && this.overProvider === id && this.dragProvider !== id;
        const provRate = pm.rate;

        const canAct = !this.masked && !this.demo && Boolean(this.cliControlState?.().writable);
        const showCheckin = canAct && (id === "workbuddy" || id === "workbuddy-ai");
        const showSwitchNext = canAct && accounts.length > 1 && (id === "codex" || id === "claude");

        if (accounts.length === 1) {
          const q = accounts[0];
          const { barRows, nextReset } = buildAccountBars(q, provIdx, nameW);
          const resetUntil = nextReset ? this.fmtUntil(nextReset) : "";
          if (showCheckin) {
            const busy = Boolean(this._quotaActionBusy);
            barRows.push(h_flex().pt(1).child(
              div().id(`quota-checkin-${id}`).px(5).py(1).rounded(4).text_size(8).font_medium()
                .bg(sf.innerChipBg).border(1).border_color(t.border).text_color(t.muted)
                .when(busy, (el) => el.opacity(0.55))
                .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_, cx2) => {
                    cx2.stop_propagation();
                    this.spawnAction(cx2, (/** @type {any} */ cx3) => this.runWorkbuddyCheckin(cx3));
                  }))
                .tooltip("Run WorkBuddy daily check-in")
                .child(this._quotaActionBusy === "checkin" ? "Checking in…" : "Check-in")));
          }
          const badge = pm.badge;
          const who = pm.who;
          const foldedStatus = provFolded ? acctStatusBadge(q) : null;
          rows.push(v_flex().relative().id(`quota-prov-${id}`).gap(2)
            .when(provDragging, (el) => el.opacity(0.45))
            .on_mouse_move((_e, cx2) => {
              if (this.dragProvider !== null && this.overProvider !== id) {
                this.overProvider = id;
                cx2.notify();
              }
            })
            .on_mouse_up("left", (_e, cx2) => {
              if (this.dragProvider !== null) {
                cx2.stop_propagation();
                this.finishProviderDrag(id, provIds);
                cx2.notify();
              }
            })
            .child(h_flex().id(`quota-prov-hdr-${id}`).px(4).py(2).rounded(5).items_center().gap(5)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx2) => {
                cx2.stop_propagation();
                this.dragSeq = (this.dragSeq || 0) + 1;
                this.dragProvider = id;
                this.overProvider = id;
                this.dragAcct = null;
                this.overAcct = null;
                this._quotaDragTag = true;
              })
              .child(div().w(8).text_size(9).text_color(t.dim).flex_none().child(provFolded ? "▸" : "▾"))
              .child(iconEl(id, 14, t.muted, this.providerIcons))
              .child(div().text_size(10.5).font_semibold().truncate().flex_1().min_w(0).child(pm.name))
              .when(Boolean(pm.singleAlias), (el) => el.child(div().text_size(8.5).text_color(t.dim).flex_none().child(`· ${pm.singleAlias}`)))
              .when(Boolean(pm.singlePlanSpec), (el) => el
                .child(div().text_size(8.5).text_color(t.dim).flex_none().child("·"))
                .child(renderPlanBadge(pm.singlePlanSpec, { mini: true, id: `quota-plan-badge-prov-${id}` })))
              .when(Boolean(who), (el) => el.child(div().text_size(8.5).text_color(t.muted).flex_none().max_w(90).truncate().child(`· ${who}`)))
              .when(Boolean(provRate), (el) => el.child(div().px(4).py(0.5).rounded(4).bg(sf.innerChipBg).border(1).border_color(t.border)
                .text_size(8).text_color(provRate.estHoursLeft < 4 ? pal.warn : t.accent).flex_none().child(`~${provRate.pctPerHr}%/h`)))
              .when(Boolean(foldedStatus), (el) => el.child(foldedStatus))
              .child(div().text_size(9).text_color(t.dim).flex_none()
                .child(resetUntil ? `Resets ${resetUntil}` : "")))
            .when(!provFolded, (el) => el.child(v_flex().pl(24).pr(4).gap(2).children(barRows)))
            .when(provDropTarget, (el) => el.child(
              div().absolute().left(2).right(2).h(2).rounded(1).bg(t.accent)
                .when(fromProvIdx < provIdx, (line) => line.bottom(0))
                .when(fromProvIdx > provIdx, (line) => line.top(0))
            )));
          continue;
        }

        const sharedPlan = pm.sharedPlan;
        const fromAcctIdx = this.dragAcct?.prov === id ? acctKeys.indexOf(this.dragAcct.key) : -1;

        const subBlocks = accounts.map((/** @type {any} */ q, /** @type {number} */ idx) => {
          const info = pm.acctPlans[idx];
          const subNameW = info.subNameW;
          const { barRows, nextReset } = buildAccountBars(q, provIdx, subNameW);
          const resetUntil = nextReset ? this.fmtUntil(nextReset) : "";
          const acctLabel = info.acctLabel;
          const acctPlan = info.acctPlan;
          const dotColor = info.dotColor;
          const acctFolded = !this.expandedAccounts.has(`${id}::${q.key}`);
          const acctStatus = acctFolded ? acctStatusBadge(q) : null;
          const acctDragging = this.dragAcct?.prov === id && this.dragAcct.key === q.key && this.overAcct !== q.key;
          const acctDropTarget = this.dragAcct?.prov === id && this.overAcct === q.key && this.dragAcct.key !== q.key;

          return v_flex().relative().id(`quota-acct-${id}-${q.key}`).gap(2)
            .when(acctDragging, (el) => el.opacity(0.45))
            .on_mouse_move((_e, cx2) => {
              if (this.dragAcct?.prov === id && this.overAcct !== q.key) {
                this.overAcct = q.key;
                cx2.notify();
              }
            })
            .on_mouse_up("left", (_e, cx2) => {
              if (this.dragAcct?.prov === id) {
                cx2.stop_propagation();
                this.finishAcctDrag(id, q.key, acctKeys);
                cx2.notify();
              }
            })
            .child(h_flex().id(`quota-acct-hdr-${id}-${q.key}`).px(4).py(1.5).rounded(5).items_center().gap(5)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx2) => {
                cx2.stop_propagation();
                this.dragSeq = (this.dragSeq || 0) + 1;
                this.dragAcct = { prov: id, key: q.key };
                this.overAcct = q.key;
                this.dragProvider = null;
                this.overProvider = null;
                this._quotaDragTag = true;
              })
              .child(div().w(7).text_size(8.5).text_color(t.dim).flex_none().child(acctFolded ? "▸" : "▾"))
              .child(div().size(5).rounded(2.5).bg(dotColor).flex_none())
              .child(div().text_size(9.5).font_semibold().text_color(t.foreground).truncate().flex_1().min_w(0).child(acctLabel))
              .when(Boolean(info.acctPlanSpec), (el) => el
                .child(div().text_size(8.5).text_color(t.dim).flex_none().child("·"))
                .child(renderPlanBadge(info.acctPlanSpec, { mini: true, id: `quota-plan-badge-acct-${id}-${q.key}` })))
              .when(Boolean(acctStatus), (el) => el.child(acctStatus))
              .child(div().text_size(8.5).text_color(t.dim).flex_none()
                .child(resetUntil ? `Resets ${resetUntil}` : "")))
            .when(!acctFolded, (el) => el.child(v_flex().pl(16).pr(4).gap(2).children(barRows)))
            .when(acctDropTarget, (el) => el.child(
              div().absolute().left(4).right(2).h(2).rounded(1).bg(t.accent)
                .when(fromAcctIdx < idx, (line) => line.bottom(0))
                .when(fromAcctIdx > idx, (line) => line.top(0))
            ));
        });

        const grpSummary = provFolded ? pm.summary : null;
        const grpEl = grpSummary
          ? statusEl(grpSummary.allow, grpSummary.bestBalance, grpSummary.allErr, 8.5) : null;

        rows.push(v_flex().relative().id(`quota-prov-${id}`).gap(3)
          .when(provDragging, (el) => el.opacity(0.45))
          .on_mouse_move((_e, cx2) => {
            if (this.dragProvider !== null && this.overProvider !== id) {
              this.overProvider = id;
              cx2.notify();
            }
          })
          .on_mouse_up("left", (_e, cx2) => {
            if (this.dragAcct?.prov === id) {
              cx2.stop_propagation();
              this.finishAcctDrag(id, null, acctKeys);
              cx2.notify();
              return;
            }
            if (this.dragProvider !== null) {
              cx2.stop_propagation();
              this.finishProviderDrag(id, provIds);
              cx2.notify();
            }
          })
          .child(h_flex().id(`quota-prov-hdr-${id}`).px(4).py(2).rounded(5).items_center().gap(5)
            .cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_move((_e, cx2) => {
              if (this.dragAcct?.prov === id && acctKeys.length && this.overAcct !== acctKeys[0]) {
                this.overAcct = acctKeys[0];
                cx2.notify();
              }
            })
            .on_mouse_down("left", (_e, cx2) => {
              cx2.stop_propagation();
              this.dragSeq = (this.dragSeq || 0) + 1;
              this.dragProvider = id;
              this.overProvider = id;
              this.dragAcct = null;
              this.overAcct = null;
              this._quotaDragTag = true;
            })
            .child(div().w(8).text_size(9).text_color(t.dim).flex_none().child(provFolded ? "▸" : "▾"))
            .child(iconEl(id, 14, t.muted, this.providerIcons))
            .child(div().text_size(10.5).font_semibold().truncate().flex_1().min_w(0).child(pm.name))
            .when(Boolean(pm.sharedPlanSpec), (el) => el
              .child(div().text_size(8.5).text_color(t.dim).flex_none().child("·"))
              .child(renderPlanBadge(pm.sharedPlanSpec, { mini: true, id: `quota-plan-badge-prov-${id}` })))
            .when(Boolean(provRate), (el) => el.child(div().px(4).py(0.5).rounded(4).bg(sf.innerChipBg).border(1).border_color(t.border)
              .text_size(8).text_color(provRate.estHoursLeft < 4 ? pal.warn : t.accent).flex_none().child(`~${provRate.pctPerHr}%/h`)))
            .when(Boolean(grpEl), (el) => el.child(grpEl))
            .child(div().text_size(8.5).text_color(t.dim).flex_none().child(`${accounts.length} Accounts`)))
          .when(!provFolded, (el) => el.child(v_flex().pl(14).gap(5)
            .when(showCheckin || showSwitchNext, (box) => box.child(
              h_flex().gap(5).items_center()
                .when(showCheckin, (r) => r.child(
                  div().id(`quota-checkin-${id}`).px(5).py(1).rounded(4).text_size(8).font_medium()
                    .bg(sf.innerChipBg).border(1).border_color(t.border).text_color(t.muted)
                    .when(Boolean(this._quotaActionBusy), (b) => b.opacity(0.55))
                    .when(!this._quotaActionBusy, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_, cx2) => {
                        cx2.stop_propagation();
                        this.spawnAction(cx2, (/** @type {any} */ cx3) => this.runWorkbuddyCheckin(cx3));
                      }))
                    .tooltip("Run WorkBuddy daily check-in")
                    .child(this._quotaActionBusy === "checkin" ? "Checking in…" : "Check-in")))
                .when(showSwitchNext, (r) => r.child(
                  div().id(`quota-switch-next-${id}`).px(5).py(1).rounded(4).text_size(8).font_medium()
                    .bg(sf.innerChipBg).border(1).border_color(t.border).text_color(t.muted)
                    .when(Boolean(this._quotaActionBusy), (b) => b.opacity(0.55))
                    .when(!this._quotaActionBusy, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_, cx2) => {
                        cx2.stop_propagation();
                        this.spawnAction(cx2, (/** @type {any} */ cx3) => this.switchProviderAccount(id, "next", cx3));
                      }))
                    .tooltip(`Switch ${pm.name} to next account with room`)
                    .child(this._quotaActionBusy === `switch:${id}` ? "Switching…" : "Next acct")))))
            .children(subBlocks)))
          .when(provDropTarget, (el) => el.child(
            div().absolute().left(2).right(2).h(2).rounded(1).bg(t.accent)
              .when(fromProvIdx < provIdx, (line) => line.bottom(0))
              .when(fromProvIdx > provIdx, (line) => line.top(0))
          )));
      }
      if (!rows.length) rows.push(div().text_size(10).text_color(t.dim).child("No quota reported yet."));
      const panelH = this.viewportHeight?.() || 0;
      const stageH = this.geometry().H;
      const minReqH = 96;
      const avail = panelH > 0
        ? Math.min(panelH - stageH - 148 - minReqH, Math.floor((panelH - stageH - 180) * 0.55))
        : 360;
      const quotaBodyMaxH = panelH > 0
        ? Math.max(56, Math.min(360, avail))
        : 360;
      const body = div().relative().max_h(quotaBodyMaxH).min_h(0).flex_shrink(1)
        .child(v_flex().id("quota-body").max_h(quotaBodyMaxH).min_h(0).flex_shrink(1)
          .overflow_y_scroll().px(6).pt(4).pb(10).gap(6)
          .on_mouse_up("left", (_e, cx2) => { commitAnyDrag(cx2); })
          .children(rows))
        .child(Scrollbar.vertical("quota-body").absolute().inset_0());
      return this.renderQuotaSummary(t, pal, M, providers, provIds, statusEl, now, body, commitAnyDrag, sf);

    } catch (e) {
      return div().mx(10).mb(6).p(8).rounded(10).bg(sf.cardBg).border(1).border_color(t.border)
        .text_size(9).text_color(t.blocked)
        .child(`quotaPanel: ${formatQuotaPanelError(this, e)}`);
    }
  },

  renderQuotaSummary(t, pal, M, providers, provIds, statusEl, now, body = null, commitAnyDrag = null, sf = surfaceTokens(t, false)) {
    try {
      const commitDrag = typeof commitAnyDrag === "function"
        ? commitAnyDrag
        : (/** @type {any} */ cx2) => this.commitQuotaDrag(provIds, null, cx2);
      const summaryRow = body ? null : (() => {
        const summaryChips = M.chipIds.map((/** @type {string} */ id) => {
          const pm = M.provById.get(id);
          const s = pm.summary;
          const nameTxt = M.chipNames.get(id);
          return h_flex().id(`quota-chip-${id}`).items_center().gap(4).flex_none()
            .on_hover((isOn, cx2) => {
              const prev = this.hoveredQuotaProv;
              if (isOn) this.hoveredQuotaProv = id;
              else if (prev === id) this.hoveredQuotaProv = null;
              if (prev !== this.hoveredQuotaProv) cx2.notify();
            })
            .child(iconEl(id, 11, t.muted, this.providerIcons))
            .child(div().text_size(9).text_color(t.muted).overflow_hidden().whitespace_nowrap().child(nameTxt))
            .when(s.count > 1, (el) => el.child(h_flex().items_center().justify_center().flex_none()
              .px(QUOTA_CHIP_COUNT_PAD_X).rounded(3).bg(sf.innerChipBg)
              .text_size(8).text_color(t.dim).whitespace_nowrap().child(`x${s.count}`)))
            .child(statusEl(s.allow, s.bestBalance, s.allErr, 9, true));
        });
        return h_flex().id("quota-summary").px(10).pt(4).pb(6).gap(6).rounded_b(9).items_center().cursor_pointer()
          .hover(s => s.bg(t.hover))
          .on_click((_, cx2) => { this.quotaOpen = true; this.hoveredQuotaProv = null; this.saveQuotaPrefs(); cx2.notify(); })
          .child(h_flex().id("quota-summary-clip").flex_1().min_w(0).gap(8).items_center().overflow_hidden()
            .when(summaryChips.length > 0, el => el.children(summaryChips))
            .when(!summaryChips.length, el => el.child(div().text_size(9).text_color(t.dim)
              .child(this.quotasAt > 0 ? "No quota reported yet." : "Loading provider quotas…"))))
          .when(M.overflowCount > 0, el => el.child(div().id("quota-summary-more")
            .px(4).py(0.5).rounded(4).bg(sf.innerChipBg).border(1).border_color(t.border)
            .text_size(8).text_color(t.dim).flex_none()
            .child(`+${M.overflowCount}`)));
      })();
      return v_flex().id("quota-panel").mx(10).mb(8).rounded(10).bg(sf.cardBg).border(1).border_color(t.border).overflow_hidden()
        .on_hover((isOn, cx2) => {
          if (!isOn && this.hoveredQuotaProv !== null) {
            this.hoveredQuotaProv = null;
            cx2.notify();
          }
        })
        .on_mouse_up("left", (_e, cx2) => { commitDrag(cx2); })
        .child(h_flex().id("quota-header").px(10).pt(6).pb(4).rounded_t(9).items_center().cursor_pointer()
          .hover(s => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx2) => { this.clearDragState(cx2); })
          .on_mouse_move((_e, cx2) => {
            if (this.dragProvider !== null && provIds.length && this.overProvider !== provIds[0]) {
              this.overProvider = provIds[0];
              cx2.notify();
            }
          })
          .on_mouse_up("left", (_e, cx2) => {
            if (commitDrag(cx2)) cx2.stop_propagation();
          })
          .on_click((_, cx2) => {
            const clickNow = Date.now();
            const dragAt = this.lastDragEndAt || 0;
            if (this.dragProvider || this.dragAcct || (clickNow >= dragAt && clickNow - dragAt < 300)) return;
            this.quotaOpen = !this.quotaOpen;
            this.hoveredQuotaProv = null;
            this.saveQuotaPrefs();
            cx2.notify();
          })
          .child(div().text_size(10).text_color(t.muted).pr(5).child(this.quotaOpen ? "▾" : "▸"))
          .child(div().text_size(11).font_semibold().child("Agent Quota"))
          .child(div().text_size(9.5).text_color(t.dim).pl(6)
            .child(this.quotasAt ? `Updated ${this.fmtAgo(now - this.quotasAt)}` : ""))
          .child(div().flex_1())
          .child(h_flex().id("quota-refresh").size(18).rounded(4).items_center().justify_center().flex_none()
            .cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(this.quotaBusy ? "Refreshing quotas…" : "Refresh quotas")
            .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
            .on_click((_, cx2) => {
              cx2.stop_propagation();
              this.spawnAction(cx2, (/** @type {any} */ cx3) => this.fetchQuotas(cx3, { refresh: true }).catch(() => {}));
            })
            .child(svg("mods/routing/icons/refresh.svg").size(10.5).flex_none()
              .text_color(this.quotaBusy ? t.accent : t.dim)
              .when(this.quotaBusy, ic => ic.loop("opacity", { from: 0.4, to: 1.0, period: 800 })))))
        .child(body || summaryRow);
    } catch (e) {
      return div().mx(10).mb(6).p(8).rounded(10).bg(sf.cardBg).border(1).border_color(t.border)
        .text_size(9).text_color(t.blocked)
        .child(`quotaPanel: ${formatQuotaPanelError(this, e)}`);
    }
  },
};
