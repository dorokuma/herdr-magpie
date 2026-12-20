import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";
import {
  HTTP_REASONS, PROMPT_PART_COLORS, PROMPT_PART_NAMES,
  iconEl, agentLabel, shortModelName, hueOf,
  computeTimingPhases, rgba, effortTone, normEffortKey, routeSourceInfo, routeSourceColor, describeRouteKind, rawKindKey, kindHasShortLabel, provLabel,
  routeAffinityTag,
  fmtRouteTime, elapsedSinceIso, redactDiagnosticText, nonLoopbackGatewayHost, nonLoopbackProviderHost,
  KIND_SHORT_LABELS, planTierSpec, renderPlanBadge, FALLBACK_AGENT_KEY, redactDisplayText,
  routeUsageTotals, routeFolderLabel,
} from "./utils.js";

const LIVE_ROW_GAP = 5;
const LIVE_STAT_SPACER_MIN = 6;

// The display label a kind filter carries: a known kind's short label, else
// the raw kind text with its original casing preserved (never the lowercased
// filter key), so #clear-filter shows what the chip itself draws.
const kindFilterRawLabel = (kindRaw) => {
  const k = String(kindRaw || "").trim();
  const low = k.toLowerCase();
  return low && low !== "routing" && Object.prototype.hasOwnProperty.call(KIND_SHORT_LABELS, low)
    ? KIND_SHORT_LABELS[low]
    : k;
};

// One key for a missing agent everywhere on the stage and the request list,
// so both never hash "" and "agent" into two different colour slots.
export { FALLBACK_AGENT_KEY };

/**
 * The extra-host list a Masked redaction runs against: the gateway's own
 * non-loopback host plus the request's provider upstream, so a custom kind/
 * why/effort string that names either is redacted too.
 * @param {import("./main.js").RoutingInstance} app
 * @param {any} r
 * @returns {string[]}
 */
export function extraRedactHosts(app, r) {
  const hosts = [];
  const gw = nonLoopbackGatewayHost(app?.effectiveGatewayBaseUrl?.() || app?.baseUrl);
  if (gw) hosts.push(gw);
  const prov = nonLoopbackProviderHost(r?.provider);
  if (prov) hosts.push(prov);
  const rem = String(app?.remote || "").trim();
  if (rem) hosts.push(rem);
  return hosts;
}

/**
 * The extra-host list for text that belongs to no single request — the
 * #clear-filter chip label, for instance. Only the gateway's own non-loopback
 * host and active remote host are known there, so a custom kind that names
 * either is redacted in the filter chip too.
 * @param {import("./main.js").RoutingInstance} app
 * @returns {string[]}
 */
export function gatewayRedactHosts(app) {
  const hosts = [];
  const gw = nonLoopbackGatewayHost(app?.effectiveGatewayBaseUrl?.() || app?.baseUrl);
  if (gw) hosts.push(gw);
  const rem = String(app?.remote || "").trim();
  if (rem) hosts.push(rem);
  return hosts;
}

/**
 * Lay out the header row (agent, account, model/group badge) within `rowInnerW`.
 * Shared between cached done rows and live in-flight rows.
 * @param {import("./main.js").RoutingInstance} app
 * @param {number} rowInnerW
 * @param {string} time
 * @param {string} agentDisp
 * @param {string} acct
 * @param {string} cleanModel
 * @param {string} group
 * @param {string} badgeRaw
 */
function layoutRowHeader(app, rowInnerW, time, agentDisp, acct, cleanModel, group, badgeRaw) {
  const timeW = typeof app.timeTextW === "function" ? app.timeTextW(time) : app.estTextW(time, 10, false);
  const topAvail = Math.max(80, rowInnerW - 48 - timeW);
  const agentMax = Math.min(84, Math.max(32, Math.floor(topAvail * 0.34)));
  const agentTxt = app.fitText(agentDisp, 11.5, agentMax, true);
  const afterAgent = Math.max(24, topAvail - app.estTextW(agentTxt, 11.5, true));
  const acctNeed = app.estTextW(acct, 11, true);
  const minBadgeTotal = badgeRaw ? 64 : 0;
  const acctMax = acctNeed + minBadgeTotal <= afterAgent
    ? acctNeed
    : Math.max(28, Math.min(110, afterAgent - minBadgeTotal));
  const acctTxt = app.fitText(acct, 11, acctMax, true);
  const badgeRem = afterAgent - app.estTextW(acctTxt, 11, true) - 13;
  const groupPrefixW = (group && cleanModel && group !== cleanModel)
    ? app.estTextW(`${group} · `, 9.5, false)
    : 0;
  const preferModelOnly = Boolean(
    group && cleanModel && group !== cleanModel
      && badgeRem - groupPrefixW < Math.min(app.estTextW(cleanModel, 9.5, false), 26),
  );
  const badgeChosen = preferModelOnly ? cleanModel : badgeRaw;
  const badgeTxt = (badgeChosen && badgeRem >= 20) ? app.fitText(badgeChosen, 9.5, badgeRem, false) : "";
  return { agentTxt, acctTxt, badgeTxt, groupPrefixW };
}

/**
 * Compute shared route display fields used by both `doneRowModel` and active rows.
 * @param {import("./main.js").RoutingInstance} app
 * @param {any} r
 * @param {any} acctRow
 */
function buildRouteDisplayFields(app, r, acctRow) {
  const agent = r.agent || "?";
  const agentDisp = agentLabel(agent);
  const hosts = app.masked ? extraRedactHosts(app, r) : [];
  const redactKey = app.masked ? (app.gatewayApiKey || null) : null;
  const displayText = (text) => app.masked ? redactDisplayText(text, hosts, redactKey) : text;
  const rawGroup = r.group?.ref || r.group?.id || "";
  const group = displayText(rawGroup);
  const seat = acctRow || app.seatEntry(r, r.tries?.at(-1));
  const acct = seat ? app.seatDisplayName(seat) : app.seatDisplayName(null, r.provider || "?");
  const rawModel = r.served || r.model || "";
  const displayModel = (rawModel && rawModel !== rawGroup) ? rawModel : ((acctRow || seat)?.model || "");
  const model = displayText(displayModel || rawModel || "?");
  const cleanModel = displayText(shortModelName(displayModel, r.provider, (acctRow || seat)?.name || r.provider));
  const badgeRaw = (group && cleanModel && group !== cleanModel)
    ? `${group} · ${cleanModel}`
    : (cleanModel || group || "");
  const time = fmtRouteTime(r.time);
  const tries = r.tries?.length || 0;
  const retry = tries > 1 ? `${tries} try · ` : "";
  const tps = r.done ? app.toksPerS(r) : "";
  const cacheHit = r.done ? app.cacheHit(r) : null;
  const src = routeSourceInfo(r);
  const failed = Boolean(r.done && r.status && r.status >= 400);
  const errLabel = failed
    ? `${r.status}${HTTP_REASONS[r.status] ? ` ${HTTP_REASONS[r.status]}` : ""}`
    : "";
  const whoSrc = acctRow || seat;
  const shown = !app.masked && whoSrc?.who && whoSrc.who !== whoSrc.name
    ? whoSrc.who : null;
  const modelDiff = Boolean(r.model && r.served && r.served !== r.model && !r.model.endsWith(`/${r.served}`));
  const modelLabel = modelDiff ? displayText(`${r.model} → ${r.served}`) : model;
  // The redacted display label of a collapsed-row kind chip: an unknown custom
  // kind has no short label, so the chip draws the raw text and Masked mode
  // must draw its redacted form. Known kinds draw their safe short label and
  // are left alone, so the row-cache key stays stable.
  const kindChipRaw = rawKindKey(r);
  const maskedKindLabel = (app.masked && src.kindLabel && kindChipRaw && !kindHasShortLabel(kindChipRaw))
    ? redactDisplayText(kindChipRaw, extraRedactHosts(app, r), redactKey)
    : "";
  const uTot = routeUsageTotals(r);
  const inMetric = uTot.input > 0
    ? `in ${app.fmtTok(uTot.input)}`
    : (uTot.cacheRead > 0 ? `cached ${app.fmtTok(uTot.cacheRead)}` : null);
  const validTtft = r.ttft != null && r.ttft !== "" && typeof r.ttft !== "boolean"
    && Number.isFinite(Number(r.ttft)) && Number(r.ttft) >= 0;
  const metrics = [
    validTtft ? `TTFT ${app.fmtMs(Number(r.ttft))}` : null,
    inMetric,
    uTot.output ? `out ${app.fmtTok(uTot.output)}` : null,
    uTot.reasoning ? `reason ${app.fmtTok(uTot.reasoning)}` : null,
    cacheHit != null ? `cache hit ${cacheHit}%` : null,
  ].filter(Boolean).join(" · ");
  let rawError = String(r.error || "").trim();
  if (!rawError && Array.isArray(r.tries)) {
    for (let i = r.tries.length - 1; i >= 0; i--) {
      const te = String(r.tries[i]?.error || "").trim();
      if (te) { rawError = te; break; }
    }
  }
  const errorText = rawError
    ? (app.masked ? redactDiagnosticText(rawError, hosts, app.gatewayApiKey || null) : rawError)
    : "";
  const ruleIntent = r.rule?.classified?.intent ? String(r.rule.classified.intent).trim() : "";
  const ruleNum = (r.rule && r.rule.n != null && r.rule.n !== "" && Number.isFinite(Number(r.rule.n)))
    ? Number(r.rule.n)
    : null;
  const detailRuleText = (!app.masked && ruleIntent)
    ? `Rule: ${ruleIntent}`
    : ((app.masked && ruleIntent && ruleNum != null) ? `Rule #${ruleNum}` : "");
  const detailRuleTooltip = (!app.masked && ruleIntent) ? ruleIntent : "";
  const statDone = failed
    ? `${retry}${errLabel}${r.tokens ? ` · ${app.fmtTok(r.tokens)} tok` : ""} · ${app.fmtMs(r.ms)}`
    : `${retry}${app.fmtTok(r.tokens)} tok · ${app.fmtMs(r.ms)}${tps && tps !== "—" ? ` · ${tps}` : ""}${cacheHit != null ? ` · ${cacheHit}% cached` : ""}`;
  return {
    agent, agentDisp, group, acct, model, cleanModel, badgeRaw, time, tries, retry,
    src, failed, shown, modelLabel, metrics, errorText, rawError, detailRuleText, detailRuleTooltip, statDone,
    maskedKindLabel,
  };
}

/**
 * Render a horizontal multi-segment progress bar inside an expanded route drawer.
 * @param {Record<string, import("gpui-kit").Color>} t
 * @param {number} detailBarW
 * @param {any[]} segs
 * @param {number} totalVal
 * @param {number} hPx
 */
function buildDetailSegBar(t, detailBarW, segs, totalVal, hPx) {
  if (!segs.length || totalVal <= 0) return null;
  const segSum = segs.reduce((s, x) => s + x.val, 0);
  if (segSum <= 0) return null;
  const targetFillW = segSum >= totalVal
    ? detailBarW
    : Math.min(detailBarW, Math.max(segs.length * 2, Math.round((segSum / totalVal) * detailBarW)));
  let usedW = 0;
  const bars = segs.map((seg, idx) => {
    const remaining = Math.max(0, targetFillW - usedW);
    const minReserve = (segs.length - 1 - idx) * 2;
    let wPx;
    if (idx === segs.length - 1) {
      wPx = remaining;
    } else {
      const rawW = Math.max(2, Math.round((seg.val / totalVal) * detailBarW));
      wPx = Math.min(rawW, Math.max(2, remaining - minReserve));
    }
    usedW += wPx;
    return div().w(wPx).h(hPx).bg(seg.color).flex_none();
  });
  return h_flex().w(detailBarW).h(hPx).rounded(hPx / 2).overflow_hidden().bg(t.border).children(bars);
}

/**
 * Build a plain-text diagnostic summary for an expanded request row.
 * Redacts private source IDs, credentials, emails, and user home paths when `app.masked` is enabled.
 * @param {import("./main.js").RoutingInstance} app
 * @param {any} r
 * @param {{
 *   src: ReturnType<typeof routeSourceInfo>,
 *   agent: string,
 *   acct: string,
 *   time: string,
 *   stat: string,
 *   modelLabel: string,
 *   metrics: string,
 *   detailRuleText: string,
 * }} state
 * @param {any[]} phases
 */
function formatRouteDiagnostic(app, r, state, phases) {
  const { src, agent, acct, time, stat, modelLabel, metrics, detailRuleText } = state;
  const lines = [
    [
      time || null,
      `${agentLabel(agent)} -> ${acct}`,
      modelLabel || null,
      r.status ? `HTTP ${r.status}` : (r.done ? "done" : "active"),
      stat || null,
    ].filter(Boolean).join(" | "),
  ];
  if (metrics) lines.push(metrics);
  if (r.prompt?.tokens > 0) {
    const ctxWin = r.prompt.window > 0 ? ` / ${app.fmtTok(r.prompt.window)}` : "";
    const ctxTurns = r.prompt.turns ? ` (${r.prompt.turns}t)` : "";
    lines.push(`Context: ${app.fmtTok(r.prompt.tokens)}${ctxWin}${ctxTurns}`);
  }
  if (phases.length > 0) {
    lines.push(`Timing: ${phases.map((p) => `${p.label} ${app.fmtMs(p.ms)}`).join(", ")} (total ${app.fmtMs(Math.round(r.ms || 0))})`);
  }
  if (detailRuleText) lines.push(detailRuleText);
  if (state.rawError) lines.push(`Error: ${state.rawError}`);
  if (src.rawId) {
    const srcKind = src.isSession ? "session" : "conv";
    lines.push(app.masked ? `Source: ${srcKind}` : `Source: ${srcKind} ${src.rawId}`);
  }
  if (r.tries?.length > 0) {
    const triesTxt = r.tries.map((/** @type {any} */ tr, /** @type {number} */ idx) => {
      const entry = app.seatEntry(r, tr);
      const tSeat = (entry?.key ? app.acctOf(entry.key) : app.acctOf(tr.id)) || entry;
      const tName = tSeat ? app.seatDisplayName(tSeat) : app.seatDisplayName(null, provLabel(tr.name || tr.id || "?"));
      const tStat = !tr.done ? "active" : `${tr.status || "ok"}${tr.ms ? ` (${app.fmtMs(tr.ms)})` : ""}`;
      return `#${idx + 1} ${tName} ${tStat}`;
    }).join(", ");
    lines.push(`Tries: ${triesTxt}`);
  }
  const text = lines.join("\n");
  if (!app.masked) return text;
  // Diagnostic (not display) redaction: the summary carries durations like "6.4s"
  // that the bare-domain display pass would mistake for hosts.
  return redactDiagnosticText(text, extraRedactHosts(app, r), app.gatewayApiKey || null);
}

/**
 * Render the expanded breakdown drawer (prompt context, timing phases, affinity/source badges, try rows).
 * @param {import("./main.js").RoutingInstance} app
 * @param {any} r
 * @param {{
 *   t: Record<string, import("gpui-kit").Color>,
 *   pal: any,
 *   sf: any,
 *   rowInnerW: number,
 *   src: ReturnType<typeof routeSourceInfo>,
 *   agent: string,
 *   acct: string,
 *   time: string,
 *   stat: string,
 *   modelLabel: string,
 *   metrics: string,
 *   errorText?: string,
 *   rawError?: string,
 *   detailRuleText: string,
 *   detailRuleTooltip: string,
 *   fromChild?: boolean,
 * }} state
 */
function renderExpandedDetail(app, r, state) {
  const { t, pal, sf, rowInnerW, src, modelLabel, metrics, errorText = "", detailRuleText, detailRuleTooltip, fromChild = false } = state;
  const detailBarW = Math.max(120, Math.round(rowInnerW - 22));
  const tf = typeof app.timeFontSpec === "function" ? app.timeFontSpec() : { family: "JetBrains Mono", size: 9.5 };
  const copied = app._copiedRouteId === r.id;

  /** @type {any} */
  let ctxBlock = null;
  if (r.prompt?.tokens > 0) {
    const pTok = r.prompt.tokens;
    const pWin = r.prompt.window || 0;
    const pPct = pWin > 0 ? Math.min(100, Math.round((pTok / pWin) * 100)) : null;
    const pCol = pPct == null ? t.muted : pPct >= 85 ? pal.err : pPct >= 60 ? pal.warn : pal.ok;
    const parts = (r.prompt.parts || []).filter((/** @type {any} */ p) => p?.tokens > 0);
    const partSum = parts.reduce((/** @type {number} */ s, /** @type {any} */ p) => s + p.tokens, 0);
    const ctxDenom = Math.max(pTok, partSum);
    const partSegs = parts.map((/** @type {any} */ p) => ({
      val: p.tokens,
      color: PROMPT_PART_COLORS[p.kind] || "#94a3b8",
      kind: PROMPT_PART_NAMES[p.kind] || p.kind,
      pct: Math.max(1, Math.round((p.tokens / ctxDenom) * 100)),
    }));
    const topLegend = [...partSegs].sort((a, b) => b.val - a.val).slice(0, 3);
    const barEl = buildDetailSegBar(t, detailBarW, partSegs, ctxDenom, 5);
    const showTurns = Boolean(r.prompt.turns) && detailBarW >= 150;
    ctxBlock = v_flex().gap(4).mt(2).pt(5).border_t(1).border_color(t.border)
      .child(h_flex().items_center().justify_between().text_size(9.5).min_w(0).gap(6)
        .child(div().font_semibold().text_color(t.foreground).flex_none().child(pWin > 0 ? "Context" : "Prompt"))
        .child(h_flex().items_center().justify_end().flex_1().min_w(0).overflow_hidden()
          .child(div().text_color(t.dim).min_w(0).truncate().font_family(tf.family).child(pWin > 0
            ? `${app.fmtTok(pTok)} / ${app.fmtTok(pWin)}`
            : app.fmtTok(pTok)))
          .when(pPct != null, el => el
            .child(div().text_color(t.dim).flex_none().font_family(tf.family).child(" · "))
            .child(div().text_color(pCol).font_semibold().flex_none().font_family(tf.family).child(`${pPct}%`)))
          .when(showTurns, el => el
            .child(div().text_color(t.dim).flex_none().font_family(tf.family).child(` · ${r.prompt.turns}t`)))))
      .when(Boolean(barEl), (el) => el.child(barEl))
      .when(topLegend.length > 0, (el) => el.child(h_flex().gap(8).items_center().flex_wrap()
        .children(topLegend.map((lg) => h_flex().gap(3).items_center().text_size(8.5).text_color(t.dim)
          .child(div().size(5).rounded(2.5).bg(lg.color).flex_none())
          .child(div().font_family(tf.family).child(`${lg.kind} ${lg.pct}%`))))));
  }

  /** @type {any} */
  let timingBlock = null;
  const phases = computeTimingPhases(r, pal.light);
  if (phases.length > 0) {
    const pSegs = phases.map((p) => ({ val: p.ms, color: p.color, label: p.label, ms: p.ms }));
    const tDenom = Math.max(Math.round(r.ms || 0), pSegs.reduce((s, x) => s + x.val, 0));
    const tBar = buildDetailSegBar(t, detailBarW, pSegs, tDenom, 5);
    timingBlock = v_flex().gap(4).mt(2).pt(5).border_t(1).border_color(t.border)
      .child(h_flex().items_center().justify_between().text_size(9.5).min_w(0).gap(6)
        .child(div().font_semibold().text_color(t.foreground).flex_none().child("Timing"))
        .child(div().text_color(t.dim).flex_none().font_family(tf.family).child(`${app.fmtMs(Math.round(r.ms))} total`)))
      .when(Boolean(tBar), (el) => el.child(tBar))
      .child(h_flex().gap(8).items_center().flex_wrap()
        .children(phases.map((p) => h_flex().gap(3).items_center().text_size(8.5).text_color(t.dim)
          .child(div().size(5).rounded(2.5).bg(p.color).flex_none())
          .child(div().font_family(tf.family).child(`${p.label} ${app.fmtMs(p.ms)}`)))));
  }

  const bList = [];
  if (r.affinity) {
    // Keep the original casing for display and redaction (the case-sensitive
    // username-path rule must see `/Users/Alice/work` as written); the
    // normalised key is only for tag matching and table lookups.
    const affWhyRaw = String(r.affinity.why || "").trim();
    const affWhy = affWhyRaw.toLowerCase();
    const affTag = routeAffinityTag(r);
    const affSel = app.selectedTag === affTag;
    const affCol = r.affinity.kept ? pal.ok : pal.warn;
    const affText = r.affinity.kept
      ? `Affinity kept${r.affinity.cacheRead > 0 ? ` (${app.fmtTok(r.affinity.cacheRead)})` : ""}`
      : `Affinity: ${app.masked ? redactDisplayText(affWhyRaw || "rerouted", extraRedactHosts(app, r), app.gatewayApiKey || null) : (affWhyRaw || "rerouted")}`;
    const affExplain = r.affinity.kept
      ? `Sticky seat preserved for prompt cache${r.affinity.cacheRead > 0 ? ` (${app.fmtTok(r.affinity.cacheRead)} read)` : ""}`
      : (affWhy === "first"
        ? "First turn in session — initial seat assignment"
        : `Sticky seat rerouted (${affWhyRaw || "rerouted"})`);
    // Masked: custom why/effort/kind text is diagnostic, so it goes through the
    // same redaction as every other diagnostic string; the filter key keeps the
    // raw value for exact matching.
    const affExplainTxt = app.masked ? redactDisplayText(affExplain, extraRedactHosts(app, r), app.gatewayApiKey || null) : affExplain;
    const affTip = `${affExplainTxt} (${affSel ? "click to clear filter" : "click to filter"})`;
    bList.push(div().id(`detail-affinity-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .bg(affSel ? rgba(affCol, pal.light ? 0.16 : 0.22) : sf.innerChipBg)
      .border(1).border_color(affSel ? rgba(affCol, 0.80) : t.border)
      .text_color(affCol)
      .when(affSel, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(affTip)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(affTag, cx2, {
          // Original casing preserved: the why text as written, never the
          // lowercased filter key, so the chip shows and redacts the real text.
          rawLabel: r.affinity.kept
            ? "Affinity kept"
            : `Affinity: ${(affWhyRaw || "rerouted")}`,
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child(affText));
  }
  if (r.masked?.n > 0) {
    const kinds = Object.entries(r.masked.kinds || {})
      .sort((a, b) => b[1] - a[1]).slice(0, 2)
      .map(([k, v]) => `${v} ${k}`).join(" · ");
    const maskTag = "masked:true";
    const maskSel = app.selectedTag === maskTag;
    const maskTip = `${r.masked.n} sensitive ${r.masked.n === 1 ? "entity" : "entities"} redacted before upstream send (${maskSel ? "click to clear filter" : "click to filter"})`;
    bList.push(div().id(`detail-masked-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .bg(maskSel ? rgba(t.accent, pal.light ? 0.16 : 0.22) : sf.innerChipBg)
      .border(1).border_color(maskSel ? rgba(t.accent, 0.80) : t.border)
      .text_color(t.accent)
      .when(maskSel, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(maskTip)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(maskTag, cx2, {
          rawLabel: "masked",
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child(`${r.masked.n} masked${kinds ? ` (${kinds})` : ""}`));
  }
  if (String(r.effort || "").trim()) {
    const eff = effortTone(r.effort, pal.light);
    const effNorm = normEffortKey(r.effort);
    const effTag = `effort:${effNorm}`;
    const effSel = app.selectedTag === effTag;
    const effRaw = app.masked ? redactDisplayText(String(r.effort), extraRedactHosts(app, r), app.gatewayApiKey || null) : String(r.effort);
    const effTip = `Reasoning effort: ${effRaw} (${effSel ? "click to clear filter" : "click to filter"})`;
    bList.push(div().id(`detail-effort-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .bg(rgba(eff.color, effSel ? (pal.light ? 0.18 : 0.26) : (pal.light ? 0.08 : 0.14)))
      .border(1).border_color(rgba(eff.color, effSel ? 0.82 : (pal.light ? 0.34 : 0.44)))
      .text_color(eff.color)
      .when(eff.bold || effSel, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(effTip)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(effTag, cx2, {
          // The effort as written under the "effort " category prefix, never
          // the lowercased filter key — matching what formatRouteTagLabel draws.
          rawLabel: `effort ${String(r.effort).trim()}`,
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child(`effort ${effRaw}`));
  }
  if (src.isFast) {
    /** @type {import("gpui-kit").Color} */
    const fastCol = pal.light ? "#0891B2" : "#22D3EE";
    const fastTag = "tier:fast";
    const fastSel = app.selectedTag === fastTag;
    const fastTip = `Priority / fast service tier (${String(r.tier || "fast")}) (${fastSel ? "click to clear filter" : "click to filter"})`;
    bList.push(div().id(`detail-fast-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).font_semibold().cursor_pointer()
      .bg(rgba(fastCol, fastSel ? (pal.light ? 0.18 : 0.26) : (pal.light ? 0.08 : 0.14)))
      .border(1).border_color(rgba(fastCol, fastSel ? 0.82 : (pal.light ? 0.34 : 0.44)))
      .text_color(fastCol)
      .hover(s => s.opacity(0.85))
      .tooltip(fastTip)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(fastTag, cx2, {
          rawLabel: "Fast",
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child("Fast"));
  }
  if (src.kind) {
    const kindTag = `kind:${src.kind}`;
    const kindSel = app.selectedTag === kindTag;
    const kindDesc = describeRouteKind(src.kind);
    // The display label of the kind filter: a known kind's short label, else the
    // raw kind text with its original casing preserved (never the lowercased
    // filter key), so #clear-filter shows what the chip itself draws.
    const kindFilterMeta = () => ({
      rawLabel: kindFilterRawLabel(rawKindKey(r)),
      redactHosts: extraRedactHosts(app, r),
    });
    // Masked: kind text on chips and tooltips goes through redaction like every
    // other diagnostic string; the `kind:<raw>` filter key stays exact.
    const kindDescTxt = app.masked && kindDesc ? redactDisplayText(kindDesc, extraRedactHosts(app, r), app.gatewayApiKey || null) : kindDesc;
    // The raw key keeps its original case, so the username-path redaction (which
    // is case-sensitive) sees the text as written; only the filter key and the
    // description lookup use the normalised one.
    const kindRawTxt = app.masked ? redactDisplayText(rawKindKey(r), extraRedactHosts(app, r), app.gatewayApiKey || null) : rawKindKey(r);
    const kindTip = `${kindDescTxt ? `${kindDescTxt} [${kindRawTxt}]` : `Kind: ${kindRawTxt}`} (${kindSel ? "click to clear filter" : "click to filter"})`;
    if (src.kindLabel) {
      /** @type {import("gpui-kit").Color} */
      const kindCol = pal.light ? "#4338CA" : "#A5B4FC";
      bList.push(div().id(`detail-kind-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).font_medium().cursor_pointer()
        .bg(rgba(kindCol, kindSel ? (pal.light ? 0.20 : 0.26) : (pal.light ? 0.10 : 0.14)))
        .border(1).border_color(rgba(kindCol, kindSel ? 0.82 : (pal.light ? 0.32 : 0.38)))
        .text_color(kindCol)
        .when(kindSel, el => el.font_semibold())
        .hover(s => s.opacity(0.85))
        .tooltip(kindTip)
        .on_click((_e, cx2) => {
          cx2.stop_propagation();
          app.toggleTagFilter(kindTag, cx2, kindFilterMeta(), fromChild);
        })
        .child(kindRawTxt));
    } else {
      bList.push(div().id(`detail-kind-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
        .bg(kindSel ? rgba(t.accent, pal.light ? 0.14 : 0.20) : sf.innerChipBg)
        .border(1).border_color(kindSel ? rgba(t.accent, 0.75) : t.border)
        .text_color(kindSel ? t.accent : t.foreground)
        .when(kindSel, el => el.font_semibold())
        .hover(s => s.opacity(0.85))
        .tooltip(kindTip)
        .on_click((_e, cx2) => {
          cx2.stop_propagation();
          app.toggleTagFilter(kindTag, cx2, kindFilterMeta(), fromChild);
        })
        .child(kindRawTxt));
    }
  }
  if (src.rawId) {
    const srcFiltered = app.selectedSource === src.rawId;
    const srcTxt = `${src.isSession ? "session" : "conv"}${src.turn > 1 ? ` · T${src.turn}` : ""}`;
    const detailSrcTip = app.masked
      ? `${src.isSession ? "Session" : "Conv"} (${srcFiltered ? "click to clear filter" : "click to filter"})`
      : `${src.rawId} (${srcFiltered ? "click to clear filter" : "click to filter"})`;
    // The row cache stores no colours, so the bar's hue follows the theme.
    const srcCol = routeSourceColor(src, pal.light);
    bList.push(h_flex().id(`detail-src-${r.id}`).gap(4).items_center().px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .bg(rgba(srcCol, srcFiltered ? 0.20 : 0.08))
      .border(1).border_color(rgba(srcCol, srcFiltered ? 0.85 : 0.35))
      .text_color(srcCol)
      .when(srcFiltered, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(detailSrcTip)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.selectedSource = srcFiltered ? null : src.rawId;
        app.selectedAgent = null;
        app.selectedAcct = null;
        app.selectedTag = null;
        app.selectedTagMeta = null;
        app.notifyAll(cx2, fromChild);
      })
      .child(div().w(3).h(9).rounded(2).bg(srcCol).flex_none())
      .child(srcTxt));
  }
  const rawRouting = String(r.group?.routing || "").trim();
  if (rawRouting) {
    const rtNorm = rawRouting.toLowerCase();
    const rtTag = `routing:${rtNorm}`;
    const rtSel = app.selectedTag === rtTag;
    const routingShown = app.masked ? redactDisplayText(rawRouting, extraRedactHosts(app, r), app.gatewayApiKey || null) : rawRouting;
    bList.push(div().id(`detail-routing-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .bg(rtSel ? rgba(t.accent, pal.light ? 0.16 : 0.22) : sf.innerChipBg)
      .border(1).border_color(rtSel ? rgba(t.accent, 0.80) : t.border)
      .text_color(rtSel ? t.accent : t.muted)
      .when(rtSel, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(`Group routing policy: ${routingShown} (${rtSel ? "click to clear filter" : "click to filter"})`)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(rtTag, cx2, {
          rawLabel: `route ${rawRouting}`,
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child(`route: ${routingShown}`));
  }
  const rawFolder = !app.masked ? String(r.folder || "").trim() : "";
  if (rawFolder) {
    const fLabel = routeFolderLabel(rawFolder);
    const fTag = `folder:${rawFolder.toLowerCase()}`;
    const fSel = app.selectedTag === fTag;
    bList.push(div().id(`detail-folder-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).cursor_pointer()
      .max_w(120).truncate()
      .bg(fSel ? rgba(t.accent, pal.light ? 0.16 : 0.22) : sf.innerChipBg)
      .border(1).border_color(fSel ? rgba(t.accent, 0.80) : t.border)
      .text_color(fSel ? t.accent : t.muted)
      .when(fSel, el => el.font_semibold())
      .hover(s => s.opacity(0.85))
      .tooltip(`${rawFolder} (${fSel ? "click to clear filter" : "click to filter"})`)
      .on_click((_e, cx2) => {
        cx2.stop_propagation();
        app.toggleTagFilter(fTag, cx2, {
          rawLabel: fLabel,
          redactHosts: extraRedactHosts(app, r),
        }, fromChild);
      })
      .child(fLabel));
  }

  const diagBadges = bList.length ? h_flex().gap(4).items_center().flex_wrap().pt(1).children(bList) : null;
  const tryRows = (r.tries || []).map((/** @type {any} */ tr, /** @type {number} */ idx) => {
    const entry = app.seatEntry(r, tr);
    const tSeat = (entry?.key ? app.acctOf(entry.key) : app.acctOf(tr.id)) || entry;
    const tName = tSeat ? app.seatDisplayName(tSeat) : app.seatDisplayName(null, provLabel(tr.name || tr.id || "?"));
    // Prefer the try/entry's own snapshot: a historical try must never wear
    // a newer plan resolved from a seat that may have since changed.
    const rawTryPlan = !app.masked
      ? String(tr?.plan || entry?.plan || app.resolveSeatPlan?.(tSeat || entry) || "").trim()
      : "";
    const tryPlanSpec = rawTryPlan ? planTierSpec(rawTryPlan, pal.light) : null;
    const showTryPlan = Boolean(tryPlanSpec && tryPlanSpec.corner && tryPlanSpec.label.toLowerCase() !== tName.toLowerCase());
    const tFail = tr.done && tr.status && tr.status >= 400;
    const tCol = !tr.done ? pal.pulse : tFail ? pal.err : pal.okDot;
    const rawTryFail = String(tr.fail || "").trim();
    const safeTryFail = (app.masked && rawTryFail)
      ? redactDiagnosticText(rawTryFail, extraRedactHosts(app, r), app.gatewayApiKey || null)
      : rawTryFail;
    const failSuffix = (tFail && safeTryFail && rawTryFail !== "other") ? ` · ${safeTryFail}` : "";
    const rawTryErr = String(tr.error || "").trim();
    const tryTip = rawTryErr
      ? (app.masked ? redactDiagnosticText(rawTryErr, extraRedactHosts(app, r), app.gatewayApiKey || null) : rawTryErr)
      : (safeTryFail || "");
    const tStat = !tr.done ? "active" : `${tr.status || "ok"}${tr.ms ? ` · ${app.fmtMs(tr.ms)}` : ""}${failSuffix}`;
    return h_flex().gap(5).items_center().text_size(9.5).min_w(0)
      .when(Boolean(tryTip), el => el.tooltip(tryTip))
      .child(div().text_color(t.dim).flex_none().font_family(tf.family).child(`#${idx + 1}`))
      .child(div().size(4).rounded(2).bg(tCol).flex_none())
      .child(div().text_color(t.foreground).truncate().min_w(0).when(!showTryPlan, el => el.flex_1()).child(tName))
      .when(showTryPlan, el => el
        .child(renderPlanBadge(/** @type {any} */ (tryPlanSpec), { mini: true, id: `detail-try-plan-${r.id}-${idx}` }))
        .child(div().flex_1().min_w(4)))
      .child(div().text_color(tFail ? pal.err : t.dim).flex_none().font_family(tf.family).child(tStat));
  });
  const orderBlock = (Array.isArray(r.order) && r.order.length > 1)
    ? v_flex().id(`detail-order-${r.id}`).gap(2).pt(3).border_t(1).border_color(t.border)
      .child(div().text_size(8.5).font_semibold().text_color(t.dim).child("Routing candidates"))
      .children(r.order.slice(0, 4).map((/** @type {any} */ ord, /** @type {number} */ oIdx) => {
        const oSeat = app.seatEntry(r, ord);
        const oName = oSeat
          ? app.seatDisplayName(oSeat)
          : app.seatDisplayName(ord, provLabel(ord.name || ord.provider || ord.id || "?"));
        const usedPct = Number.isFinite(ord.used) ? `${Math.round(ord.used)}% used` : "";
        const winLbl = ord.usedWindow ? `(${String(ord.usedWindow)})` : "";
        const paceTxt = Number.isFinite(ord.pace) && ord.pace > 0 ? `${Number(ord.pace).toFixed(2)}x` : "";
        const infoTxt = [usedPct && winLbl ? `${usedPct} ${winLbl}` : usedPct, paceTxt].filter(Boolean).join(" · ")
          || (ord.known === false ? "quota unknown" : "");
        return h_flex().gap(5).items_center().text_size(8.5).min_w(0)
          .child(div().text_color(t.dim).flex_none().font_family(tf.family).child(`#${oIdx + 1}`))
          .child(div().text_color(oIdx === 0 ? t.foreground : t.muted).truncate().flex_1().min_w(0).child(oName))
          .when(Boolean(infoTxt), el => el.child(div().text_color(t.dim).flex_none().font_family(tf.family).child(infoTxt)));
      }))
    : null;
  const diagFooter = (diagBadges || tryRows.length || orderBlock)
    ? v_flex().gap(3)
      .when(Boolean(ctxBlock || timingBlock), el => el.mt(2).pt(5).border_t(1).border_color(t.border))
      .when(Boolean(diagBadges), el => el.child(diagBadges))
      .children(tryRows)
      .when(Boolean(orderBlock), el => el.child(orderBlock))
    : null;

  return v_flex().id(`req-detail-${r.id}`).mt(5).px(8).py(6).gap(3).rounded(6).min_w(0).overflow_hidden()
    .bg(sf.cardBg).border(1).border_color(t.border)
    .child(h_flex().items_center().justify_between().gap(6).min_w(0)
      .child(div().text_size(9.5).text_color(t.muted).min_w(0).flex_1().truncate().child(modelLabel))
      .child(div().id(`detail-copy-${r.id}`).px(5).py(1).rounded(4).text_size(8.5).flex_none()
        .cursor_pointer()
        .bg(copied ? rgba(pal.ok, 0.14) : sf.innerChipBg)
        .border(1).border_color(copied ? pal.ok : t.border)
        .text_color(copied ? pal.ok : t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(copied ? "Copied to clipboard" : "Copy diagnostic summary")
        .on_click((_e, cx2) => {
          cx2.stop_propagation();
          const clipCx = typeof cx2?.write_to_clipboard === "function"
            ? cx2
            : app.rootCx?.(cx2);
          if (typeof clipCx?.write_to_clipboard !== "function") return;
          const summary = formatRouteDiagnostic(app, r, state, phases);
          try {
            clipCx.write_to_clipboard(summary);
          } catch (_) {
            return;
          }
          if (typeof app.clearCopiedState === "function") {
            app.clearCopiedState();
          } else if (typeof app._copiedTimer?.cancel === "function") {
            try { app._copiedTimer.cancel(); } catch (_) {}
          }
          app._copiedRouteId = r.id;
          const timerCx = app.rootCx?.(cx2) || cx2;
          const onExpire = (/** @type {any} */ cx3) => {
            if (app._closed) return;
            if (app._copiedRouteId === r.id) app._copiedRouteId = null;
            app._copiedTimer = null;
            if (!app.notifyRequests?.(cx3)) {
              try { (app.rootCx?.(cx3) || cx3)?.notify?.(); } catch (_) {}
            }
          };
          let timer = null;
          if (typeof timerCx?.timer?.after === "function") {
            try {
              timer = timerCx.timer.after(1500, onExpire, { owner: app });
            } catch (_) {
              try {
                timer = timerCx.timer.after(1500, onExpire);
              } catch (_) {}
            }
          }
          app._copiedTimer = timer || null;
          try { cx2?.notify?.(); } catch (_) {}
          if (app._requestsEntity && cx2 === app.rootCx?.()) {
            app.notifyRequests?.(cx2);
          }
        })
        .child(copied ? "Copied" : "Copy")))
    .when(Boolean(metrics), el => el.child(div().id(`detail-metrics-${r.id}`).font_family(tf.family).text_size(9.5).text_color(t.dim).min_w(0).truncate().child(metrics)))
    .when(Boolean(errorText), el => el.child(div().id(`detail-error-${r.id}`).px(6).py(4).rounded(4)
      .bg(rgba(pal.err, pal.light ? 0.08 : 0.14)).border(1).border_color(rgba(pal.err, pal.light ? 0.28 : 0.38))
      .text_size(8.5).line_height(1.3).text_color(pal.err).tooltip(errorText)
      .child(errorText.length > 220 ? `${errorText.slice(0, 219)}\u2026` : errorText)))
    .when(Boolean(detailRuleText), el => el.child(div().id(`detail-rule-${r.id}`).text_size(8.5).text_color(t.dim).min_w(0).truncate()
      .when(Boolean(detailRuleTooltip), rEl => rEl.tooltip(detailRuleTooltip))
      .child(detailRuleText)))
    .when(Boolean(ctxBlock), el => el.child(ctxBlock))
    .when(Boolean(timingBlock), el => el.child(timingBlock))
    .when(Boolean(diagFooter), el => el.child(diagFooter));
}

/** @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>} */
export const requestMethods = {
  /**
   * Compute and WeakMap-cache layout & labels for completed request rows.
   * @param {any} r
   * @param {any} acctRow
   * @param {number} gW
   * @param {number} rowInnerW
   * @param {boolean} showRowSourceBar
   */
  doneRowModel(r, acctRow, gW, rowInnerW, showRowSourceBar) {
    const masked = this.masked;
    // The redact-host context of this route: the cached done labels (kind chip,
    // masked kind label) go through it, so a gateway switch that keeps the same
    // route object must invalidate the cache key and repaint at once.
    const redactHostsKey = masked ? extraRedactHosts(this, r).join("\0") : "";
    const redactKey = masked ? String(this.gatewayApiKey || "") : "";
    const hasAcctRow = Boolean(acctRow);
    const acctKey = acctRow?.key;
    const acctName = acctRow?.name;
    const acctWho = acctRow?.who;
    const acctModel = acctRow?.model;
    const acctProvider = acctRow?.provider;
    const acctNameIsId = acctRow?.nameIsIdentity;
    const timeFont = typeof this.timeFontSpec === "function" ? this.timeFontSpec().family : "";
    const cache = this._rowModelCache;
    const hit = cache.get(r);
    if (hit
      && hit.rowInnerW === rowInnerW
      && hit.gW === gW
      && hit.masked === masked
      && hit.redactHostsKey === redactHostsKey
      && hit.redactKey === redactKey
      && hit.srcBar === showRowSourceBar
      && hit.selectedSource === this.selectedSource
      && hit.selectedTag === this.selectedTag
      && hit.timeFont === timeFont
      && hit.expanded === (this.expandedRouteId === r.id)
      && (hit.acctRow === acctRow || (
        hit.hasAcctRow === hasAcctRow
        && hit.acctKey === acctKey
        && hit.acctName === acctName
        && hit.acctWho === acctWho
        && hit.acctModel === acctModel
        && hit.acctProvider === acctProvider
        && hit.acctNameIsId === acctNameIsId
      ))
      && hit.status === r.status
      && hit.ms === r.ms
      && hit.out === r.out
      && hit.in === r.in
      && hit.cached === r.cached
      && hit.tokens === r.tokens
      && hit.ttft === r.ttft
      && hit.routeTime === r.time
      && hit.routeAgent === r.agent
      && hit.provider === r.provider
      && hit.routeModel === r.model
      && hit.served === r.served
      && hit.routeGroup === r.group
      && hit.routeTries === r.tries
      && hit.usage === r.usage
      && hit.reasoning === r.reasoning
      && hit.error === r.error
      && hit.folder === r.folder
      && hit.routing === r.group?.routing
      && hit.rule === r.rule
      && hit.ruleN === r.rule?.n
      && hit.ruleIntent === r.rule?.classified?.intent
      && hit.srcSession === r.session
      && hit.srcConv === r.conv
      && hit.srcKind === r.kind
      && hit.srcTier === r.tier
      && hit.srcTurn === r.affinity?.turn
      && hit.affinity === r.affinity
      && hit.effort === r.effort
      && hit.maskedN === r.masked?.n
      && hit.routeOrder === r.order
      && hit.routeOrderLen === (r.order ? r.order.length : 0)
      && hit.triesLen === (r.tries ? r.tries.length : 0)
      && hit.usageLen === (r.usage ? r.usage.length : 0)) {
      return hit;
    }

    const base = buildRouteDisplayFields(this, r, acctRow);
    const expanded = this.expandedRouteId === r.id;
    const hdr = layoutRowHeader(
      this, rowInnerW, base.time, base.agentDisp, base.acct, base.cleanModel, base.group, base.badgeRaw,
    );

    const plW = gW < 270 ? 15 : 17;
    const kindMaxW = gW < 270 ? 64 : 80;
    const srcFilteredRow = Boolean(base.src.rawId && this.selectedSource === base.src.rawId);
    const showSrcBar = showRowSourceBar && Boolean(base.src.rawId);
    // Source badge row width, counted from the outer container gap through the
    // actual children: 5px gap to the badge group, src bar (3px inner bar /
    // 4px when selected + px(2) padding = 7/8px), kind chip (capped at
    // kindMaxW, with text + px(3)*2 + 2px border = textW + 8), and 3px
    // group gap when both are present. The chip's width is measured from the
    // redacted display label it actually draws, so an unknown custom kind
    // reserves the width of what is on screen, never the raw text.
    const kindChipLabel = base.maskedKindLabel || base.src.kindLabel;
    const kindChipW = kindChipLabel ? Math.min(kindMaxW, this.estTextW(kindChipLabel, 8, true) + 8) : 0;
    const srcTagW = (!showSrcBar && !kindChipLabel) ? 0
      : 5 + (showSrcBar ? (srcFilteredRow ? 8 : 7) : 0)
        + kindChipW
        + (showSrcBar && kindChipLabel ? 3 : 0);
    const line2AvailW = Math.max(0, (rowInnerW - plW) - srcTagW);
    const statW = typeof this.timeTextW === "function" ? this.timeTextW(base.statDone) : this.estTextW(base.statDone, 10, false);
    const remShown = (!masked && base.shown) ? (line2AvailW - statW - 14) : 0;
    const shownDoneTxt = remShown >= 28 ? this.fitText(base.shown, 10, Math.min(120, remShown), false) : "";
    const rowSrcTip = masked
      ? `${base.src.isSession ? "Session" : "Conversation"} (${srcFilteredRow ? "click to clear filter" : "click to filter"})`
      : `${base.src.isSession ? "Session" : "Conv"}: ${base.src.rawId} (${srcFilteredRow ? "click to clear filter" : "click to filter"})`;

    const out2 = {
      rowInnerW, gW, masked, redactHostsKey, redactKey, srcBar: showRowSourceBar, expanded,
      acctRow, hasAcctRow, acctKey, acctName, acctWho, acctModel, acctProvider, acctNameIsId,
      selectedSource: this.selectedSource,
      selectedTag: this.selectedTag,
      timeFont,
      status: r.status, ms: r.ms, out: r.out, in: r.in, cached: r.cached,
      tokens: r.tokens, ttft: r.ttft, routeTime: r.time,
      agent: base.agent, routeAgent: r.agent,
      provider: r.provider, routeModel: r.model, served: r.served,
      routeGroup: r.group, routeTries: r.tries, usage: r.usage,
      reasoning: r.reasoning, error: r.error, folder: r.folder, routing: r.group?.routing,
      rule: r.rule, ruleN: r.rule?.n, ruleIntent: r.rule?.classified?.intent,
      srcSession: r.session, srcConv: r.conv, srcKind: r.kind, srcTier: r.tier,
      srcTurn: r.affinity?.turn, affinity: r.affinity, effort: r.effort, maskedN: r.masked?.n,
      routeOrder: r.order,
      routeOrderLen: r.order ? r.order.length : 0,
      triesLen: r.tries ? r.tries.length : 0,
      usageLen: r.usage ? r.usage.length : 0,
      maskedKindLabel: base.maskedKindLabel,
      kindChipLabel: base.maskedKindLabel || base.src.kindLabel,
      agentDisp: base.agentDisp, group: base.group, acct: base.acct, model: base.model,
      cleanModel: base.cleanModel, badgeRaw: base.badgeRaw, time: base.time, tries: base.tries,
      retry: base.retry, src: base.src, failed: base.failed, stat: base.statDone, shown: base.shown,
      modelLabel: base.modelLabel, metrics: base.metrics, errorText: base.errorText, rawError: base.rawError,
      detailRuleText: base.detailRuleText, detailRuleTooltip: base.detailRuleTooltip, plW,
      agentTxt: hdr.agentTxt, acctTxt: hdr.acctTxt, badgeTxt: hdr.badgeTxt,
      shownDoneTxt, rowSrcTip, srcFilteredRow, showSrcBar,
    };
    cache.set(r, out2);
    return out2;
  },

  /**
   * Render one request list item (active or completed).
   * @param {any} r
   * @param {{
   *   t: Record<string, import("gpui-kit").Color>,
   *   pal: any,
   *   sf: any,
   *   g: { W: number, H: number },
   *   now: number,
   *   showRowSourceBar: boolean,
   *   fromChild?: boolean,
   * }} ctx
   */
  renderRequestRow(r, ctx) {
    const { t, pal, sf, g, now, showRowSourceBar, fromChild = false } = ctx;
    const seatKey = r.tries?.length ? this.resolveSeatKey(r, r.tries.length - 1) : null;
    const acctRow = seatKey ? this.acctOf(seatKey) : null;
    const expanded = this.expandedRouteId === r.id;
    const rowInnerW = Math.max(160, (g.W + 14) - 4);
    const doneModel = r.done ? this.doneRowModel(r, acctRow, g.W, rowInnerW, showRowSourceBar) : null;
    const liveBase = doneModel ? null : buildRouteDisplayFields(this, r, acctRow);

    const agent = doneModel ? doneModel.agent : liveBase.agent;
    const group = doneModel ? doneModel.group : liveBase.group;
    const cleanModel = doneModel ? doneModel.cleanModel : liveBase.cleanModel;
    const badgeRaw = doneModel ? doneModel.badgeRaw : liveBase.badgeRaw;
    const time = doneModel ? doneModel.time : liveBase.time;
    const retry = doneModel ? doneModel.retry : liveBase.retry;
    const src = doneModel ? doneModel.src : liveBase.src;
    const failed = doneModel ? doneModel.failed : liveBase.failed;
    const stat = doneModel
      ? doneModel.stat
      : (r.done ? liveBase.statDone : `${retry}${this.fmtElapsed(elapsedSinceIso(now, r.time))}`);
    const whoColor = !r.done ? pal.warn : failed ? pal.err : pal.ok;
    const dotColor = !r.done ? pal.pulse : failed ? pal.err : pal.okDot;
    const modelLabel = doneModel ? doneModel.modelLabel : liveBase.modelLabel;
    const metrics = doneModel ? doneModel.metrics : liveBase.metrics;
    const errorText = doneModel ? doneModel.errorText : liveBase.errorText;
    const rawError = doneModel ? doneModel.rawError : liveBase.rawError;
    const detailRuleText = doneModel ? doneModel.detailRuleText : liveBase.detailRuleText;
    const detailRuleTooltip = doneModel ? doneModel.detailRuleTooltip : liveBase.detailRuleTooltip;

    const detailBlock = expanded
      ? renderExpandedDetail(this, r, {
        t, pal, sf, rowInnerW, src, agent, fromChild,
        acct: doneModel ? doneModel.acct : liveBase.acct,
        time, stat, modelLabel, metrics, errorText, rawError, detailRuleText, detailRuleTooltip,
      })
      : null;

    let agentTxt = "", acctTxt = "", badgeTxt = "", shownDoneTxt = "", plW = 0;
    let rowSrcTip = "", srcFilteredRow = false, showSrcBar = false;
    let fallbackBadge = "", showPhase = false, activePhase = "", activeMetaTxt = "";
    let kindChipLabel = "";
    if (doneModel) {
      agentTxt = doneModel.agentTxt;
      acctTxt = doneModel.acctTxt;
      badgeTxt = doneModel.badgeTxt;
      shownDoneTxt = doneModel.shownDoneTxt;
      plW = doneModel.plW;
      rowSrcTip = doneModel.rowSrcTip;
      srcFilteredRow = doneModel.srcFilteredRow;
      showSrcBar = doneModel.showSrcBar;
    } else {
      const hdr = layoutRowHeader(
        this, rowInnerW, time, liveBase.agentDisp, liveBase.acct, cleanModel, group, badgeRaw,
      );
      agentTxt = hdr.agentTxt;
      acctTxt = hdr.acctTxt;
      badgeTxt = hdr.badgeTxt;

      plW = g.W < 270 ? 15 : 17;
      const kindMaxW = g.W < 270 ? 64 : 80;
      const line2W = Math.max(0, rowInnerW - plW);
      srcFilteredRow = Boolean(src.rawId && this.selectedSource === src.rawId);
      showSrcBar = showRowSourceBar && Boolean(src.rawId);
      // Same per-combination badge-row width as doneRowModel (5px outer gap,
      // src bar 7/8px, kind chip capped at kindMaxW, 3px group gap), measured
      // from the redacted display label the chip actually draws.
      const kindRaw = rawKindKey(r);
      kindChipLabel = (this.masked && src.kindLabel && kindRaw && !kindHasShortLabel(kindRaw))
        ? redactDisplayText(kindRaw, extraRedactHosts(this, r), this.gatewayApiKey || null)
        : src.kindLabel;
      const kindChipW = kindChipLabel ? Math.min(kindMaxW, this.estTextW(kindChipLabel, 8, true) + 8) : 0;
      const srcTagW = (!showSrcBar && !kindChipLabel) ? 0
        : LIVE_ROW_GAP + (showSrcBar ? (srcFilteredRow ? 8 : 7) : 0)
          + kindChipW
          + (showSrcBar && kindChipLabel ? 3 : 0);
      const line2AvailW = Math.max(0, line2W - srcTagW);
      const statW = typeof this.timeTextW === "function" ? this.timeTextW(stat) : this.estTextW(stat, 10, false);
      // Beside the elapsed stat the badge costs its own chrome (px 4 + 1px border,
      // both sides = 10) plus the two row gaps and the minimum spacer.
      const fbRem = line2AvailW - statW - 10 - 2 * LIVE_ROW_GAP - LIVE_STAT_SPACER_MIN;
      const fbPreferModelOnly = Boolean(group && cleanModel && group !== cleanModel
        && fbRem - hdr.groupPrefixW < Math.min(this.estTextW(cleanModel, 9.5, false), 26));
      const fbChosen = fbPreferModelOnly ? cleanModel : badgeRaw;
      fallbackBadge = (!badgeTxt && fbChosen && fbRem >= 20)
        ? this.fitText(fbChosen, 9.5, Math.max(20, fbRem), false) : "";

      activePhase = (r.firstReasoning && !r.firstText)
        ? "Thinking"
        : ((r.estTok > 0 || r.firstText || r.bytes > 0) ? "Streaming" : "Waiting");
      const promptTok = r.prompt?.tokens || r.in || 0;
      const estOut = r.estTok || r.out || 0;
      /** @param {number} n */
      const fmtEstOut = (n) => n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
      const activeMetaParts = [];
      if (promptTok > 0) activeMetaParts.push(`${this.fmtTok(promptTok)} in`);
      if (estOut > 0) activeMetaParts.push(`~${fmtEstOut(estOut)} out`);
      if (!this.masked && liveBase.shown) activeMetaParts.push(liveBase.shown);
      const activeMetaRaw = activeMetaParts.length ? `· ${activeMetaParts.join(" · ")}` : "";

      const activeLeftW = Math.max(0, line2AvailW - statW - 2 * LIVE_ROW_GAP - LIVE_STAT_SPACER_MIN);
      const phaseW = activePhase ? this.estTextW(activePhase, 10, true) : 0;
      showPhase = !fallbackBadge && activeLeftW >= phaseW;
      // The meta renders in the timestamp mono font (tf below), so fit it with
      // the same mono metric — never the proportional fitText cache.
      const activeMetaBudget = showPhase ? Math.max(0, activeLeftW - phaseW - 4) : 0;
      if (activeMetaRaw && activeMetaBudget >= 24) {
        const wMono = typeof this.timeTextW === "function"
          ? (/** @param {string} s */ (s) => this.timeTextW(s))
          : (/** @param {string} s */ (s) => this.estTextW(s, 10, false));
        let txt = activeMetaRaw;
        if (wMono(txt) > activeMetaBudget) {
          const ell = "\u2026";
          if (wMono(ell) <= activeMetaBudget) {
            let lo = 0, hi = activeMetaRaw.length;
            while (hi - lo > 1) {
              const mid = (lo + hi) >> 1;
              if (wMono(`${activeMetaRaw.slice(0, mid)}${ell}`) <= activeMetaBudget) lo = mid; else hi = mid;
            }
            if (lo > 0 && activeMetaRaw.charCodeAt(lo - 1) >= 0xd800 && activeMetaRaw.charCodeAt(lo - 1) <= 0xdbff) lo -= 1;
            txt = lo > 0 ? `${activeMetaRaw.slice(0, lo)}${ell}` : "";
          } else {
            txt = "";
          }
        }
        activeMetaTxt = txt;
      } else {
        activeMetaTxt = "";
      }

      rowSrcTip = this.masked
        ? `${src.isSession ? "Session" : "Conversation"} (${srcFilteredRow ? "click to clear filter" : "click to filter"})`
        : `${src.isSession ? "Session" : "Conv"}: ${src.rawId} (${srcFilteredRow ? "click to clear filter" : "click to filter"})`;
    }

    const kindMaxW = g.W < 270 ? 64 : 80;
    const tf = typeof this.timeFontSpec === "function"
      ? this.timeFontSpec()
      : { family: "JetBrains Mono", size: 9.5 };
    const rowSrcColor = routeSourceColor(src, pal.light);
    const rowKindChipLabel = doneModel ? doneModel.kindChipLabel : kindChipLabel;
    const rowSrcBadges = (showSrcBar || Boolean(rowKindChipLabel))
      ? h_flex().gap(3).items_center().flex_none()
        .when(showSrcBar, el => el.child(
          div().id(`req-src-${r.id}`).px(2).py(1).cursor_pointer().flex_none()
            .hover(s => s.opacity(0.8))
            .tooltip(rowSrcTip)
            .on_click((_e, cx2) => {
              cx2.stop_propagation();
              this.selectedSource = srcFilteredRow ? null : src.rawId;
              this.selectedAgent = null;
              this.selectedAcct = null;
              this.selectedTag = null;
              this.selectedTagMeta = null;
              this.notifyAll(cx2, fromChild);
            })
            .child(div().w(srcFilteredRow ? 4 : 3).h(10).rounded(2).bg(rowSrcColor).flex_none())))
        .when(Boolean(rowKindChipLabel), el => {
          /** @type {import("gpui-kit").Color} */
          const kindCol = pal.light ? "#4338CA" : "#A5B4FC";
          const kindTag = `kind:${src.kind}`;
          const kindFiltered = this.selectedTag === kindTag;
          const kindDesc = describeRouteKind(src.kind);
          const kindDescTxt = this.masked && kindDesc ? redactDisplayText(kindDesc, extraRedactHosts(this, r), this.gatewayApiKey || null) : kindDesc;
          // The chip body draws the redacted display label, matching the width
          // budget and the tooltip; the filter key stays the raw one.
          const kindRawTxt = this.masked ? redactDisplayText(rawKindKey(r), extraRedactHosts(this, r), this.gatewayApiKey || null) : rawKindKey(r);
          const kindTip = `${kindDescTxt ? `${kindDescTxt} [${kindRawTxt}]` : `Kind: ${kindRawTxt}`} (${kindFiltered ? "click to clear filter" : "click to filter"})`;
          return el.child(
            div().id(`req-kind-${r.id}`).px(3).py(0.5).rounded(3).text_size(8).line_height(1.3).font_medium().flex_none()
              .max_w(kindMaxW).min_w(0).truncate()
              .cursor_pointer()
              .bg(rgba(kindCol, kindFiltered ? (pal.light ? 0.20 : 0.26) : (pal.light ? 0.10 : 0.14)))
              .border(1).border_color(rgba(kindCol, kindFiltered ? 0.82 : (pal.light ? 0.32 : 0.38)))
              .text_color(kindCol)
              .when(kindFiltered, el2 => el2.font_semibold())
              .hover(s => s.opacity(0.85))
              .tooltip(kindTip)
              .on_click((_e, cx2) => {
                cx2.stop_propagation();
                this.toggleTagFilter(kindTag, cx2, {
                  rawLabel: kindFilterRawLabel(rawKindKey(r)),
                  redactHosts: extraRedactHosts(this, r),
                }, fromChild);
              })
              .child(rowKindChipLabel));
        })
      : null;

    return v_flex().id(`req-row-${r.id}`).flex_none().w_full().gap(3).px(2).pt(6).pb(5).min_w(0).overflow_hidden().border_b(1).border_color(t.border)
      .cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_, cx2) => {
        this.expandedRouteId = expanded ? null : r.id;
        cx2.notify();
      })
      .child(h_flex().items_center().gap(3).line_height(1.3).min_w(0).overflow_hidden()
        // The row icon hashes under the row's own agent key (the shared
        // FALLBACK_AGENT_KEY only when the agent is missing), so a monochrome
        // SVG icon lands in exactly the Stage's slot for that agent, in both
        // themes; a brand PNG keeps its own colours regardless.
        .child(iconEl(agent, 13, hueOf(r.agent || FALLBACK_AGENT_KEY, pal.light), this.providerIcons))
        .child(div().text_size(11.5).line_height(1.3).font_semibold().text_color(t.foreground).flex_none().whitespace_nowrap().child(agentTxt))
        .child(div().text_size(10).line_height(1.3).text_color(t.dim).flex_none().child("→"))
        .when(Boolean(acctTxt), row => row.child(
          div().text_size(11).line_height(1.3).font_semibold().text_color(whoColor).flex_none().whitespace_nowrap().child(acctTxt)))
        .when(Boolean(badgeTxt), row => row.child(
          div().px(4).py(1).rounded(5).flex_none()
            .bg(sf.chipBg).border(1).border_color(t.border)
            .text_size(9.5).line_height(1.3).text_color(t.foreground)
            .overflow_hidden().whitespace_nowrap()
            .when(badgeTxt !== badgeRaw, el => el.tooltip(badgeRaw))
            .child(badgeTxt)))
        .child(div().flex_1().min_w(2))
        .child(div().id(`req-dot-${r.id}`).size(5).rounded(3).bg(dotColor).flex_none()
          .when(!r.done && this.isPanelVisible() && this.isWindowActive(), el => el.loop("opacity", { from: 1, to: .35, period: 1100 })))
        .child(div().id(`req-time-${r.id}`).font_family(tf.family).text_size(tf.size).line_height(1.3).text_color(t.dim).flex_none().whitespace_nowrap().child(time)))
      .when(r.done, el => el.child(h_flex().items_center().gap(5).line_height(1.3).pl(plW).min_w(0).overflow_hidden()
        .when(Boolean(rowSrcBadges), row => row.child(rowSrcBadges))
        .child(div().id(`req-stat-${r.id}`).font_family(tf.family).text_size(tf.size).line_height(1.3).text_color(failed ? pal.err : t.dim).min_w(0).truncate().child(stat))
        .when(Boolean(shownDoneTxt), row => row
          .child(div().flex_1().min_w(4))
          .child(div().text_size(10).line_height(1.3).text_color(t.dim).flex_none().whitespace_nowrap().child(shownDoneTxt)))))
      .when(!r.done, el => el.child(h_flex().items_center().gap(LIVE_ROW_GAP).line_height(1.3).pl(plW).min_w(0).overflow_hidden()
        .when(Boolean(rowSrcBadges), row => row.child(rowSrcBadges))
        .when(Boolean(fallbackBadge), row => row.child(
          div().px(4).py(1).rounded(5).flex_none()
            .bg(sf.chipBg).border(1).border_color(t.border)
            .text_size(9.5).line_height(1.3).text_color(t.foreground)
            .overflow_hidden().whitespace_nowrap()
            .when(fallbackBadge !== badgeRaw, el => el.tooltip(badgeRaw))
            .child(fallbackBadge)))
        .when(showPhase, row => row.child(h_flex().items_center().gap(4).min_w(0).overflow_hidden()
          .child(div().text_size(10).line_height(1.3).font_medium().text_color(pal.warn).flex_none().whitespace_nowrap().child(activePhase))
          .when(Boolean(activeMetaTxt), meta => meta.child(
            div().font_family(tf.family).text_size(tf.size).line_height(1.3).text_color(t.dim).flex_none().whitespace_nowrap().child(activeMetaTxt)))))
        .child(div().flex_1().min_w(LIVE_STAT_SPACER_MIN))
        .child(div().id(`req-stat-${r.id}`).font_family(tf.family).text_size(tf.size).line_height(1.3).text_color(t.dim).flex_none().whitespace_nowrap().child(stat))))
      .when(Boolean(detailBlock), el => el.child(detailBlock));
  },
};
