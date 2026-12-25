import { div, svg, PathBuilder } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme } from "herdr";
import {
  STAGE_PILL_H, STAGE_EDGE_TOP, STAGE_EDGE_BOTTOM, STAGE_MIN_H, STAGE_GAP_MIN, STAGE_GAP_MAX,
  MAX_AGENTS, MAX_ACCOUNTS, PNG_ICONS, MONO_SVGS,
  provLabel, resolveIconName, iconNamed, agentLabel, resolveCliAgent,
  shortModelName, hueOf, easeIO, rgba, isLightTheme, resolveEffectivePlan, planTierSpec,
  FALLBACK_AGENT_KEY, safeProviderName, redactDisplayText, nonLoopbackGatewayHost, routeOrderKey,
} from "./utils.js";
import { extraRedactHosts } from "./requests.js";

// The key a missing agent hashes under, shared with the request list so both
// never land in two different colour slots.
export { FALLBACK_AGENT_KEY };
export const WIRE_ENTER_MS = 380;
export const WIRE_EXIT_MS = 520;
export const PILL_DIM_MS = 280;
// Upstream hive's sky capacity (client.js ALOFT = 8): at most this many live
// wires carry a visible magpie at once. Past it every request still flies its
// dot the whole way; only the bird is left out of the sky.
export const MAGPIE_ALOFT_MAX = 8;

/**
 * Stage layout, flight animation physics, wire geometry, and stage element builder.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
const AGENT_CHROME = 29;
const AGENT_MENU_BTN_RESERVE = 22;
/** @type {Record<string, string>} */
const KIND_LABELS = Object.assign(Object.create(null), {
  oauth: "OAuth", api: "API key", api_key: "API key", apikey: "API key",
  subscription: "Subscription", local: "Local CLI", cli: "Local CLI",
});

/**
 * Calibrated CoreText width estimate for stage seat pills. Keeps `estTextW()`
 * untouched for quota/request budgets while trimming bold ASCII overestimation
 * so pill boxes hug content without trailing whitespace.
 * @param {any} s
 * @param {number} px
 * @param {boolean} [bold]
 */
function pillTextW(s, px, bold = false) {
  const str = String(s || "");
  if (!str) return 0;
  let asciiW = 0, wideW = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) { wideW += px * 1.00; i++; continue; }
    }
    if (c === 0x2026) { asciiW += px * 0.56; continue; }
    if (c > 255) { wideW += px * 1.00; continue; }
    const ch = str[i];
    if (ch === "m" || ch === "w") asciiW += px * 0.80;
    else if (ch === "M" || ch === "W" || ch === "G" || ch === "O" || ch === "Q" || ch === "D" || ch === "%") asciiW += px * 0.78;
    else if (c >= 65 && c <= 90) asciiW += px * 0.67;
    else if (c >= 48 && c <= 57) asciiW += px * 0.56;
    else if (ch === "-") asciiW += px * 0.38;
    else if (
      ch === "i" || ch === "I" || ch === "l" || ch === "." || ch === "," ||
      ch === ":" || ch === ";" || ch === "|" || ch === "!" || ch === "(" ||
      ch === ")" || ch === "[" || ch === "]" || ch === " " || ch === "t" ||
      ch === "f" || ch === "r" || ch === "j"
    ) asciiW += px * 0.33;
    else asciiW += px * 0.53;
  }
  const total = (bold ? asciiW * 0.96 : asciiW) + wideW;
  return total > 0 ? Math.ceil(total) + 1 : 0;
}

/** Cubic ease-in-out for a filament's travel: the sparks accelerate and settle softer than easeIO. */
const easeIO3 = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

// The flier's render box and its two clocks. The 36x32 viewBox is drawn at
// 27 x 24 — the same ratio — so the beak anchors, (34.9, 18.7) facing
// right and (1.1, 18.7) facing left, land at (26.175, 14.025) and (0.825,
// 14.025) inside the box: the exact point the frame pins to the request dot.
// 396ms per wingbeat cycle makes each of the four wingbeat frames last 99ms,
// exactly three 33ms timer ticks; upstream routing.css rtflap .42s is 420ms.
// 2400ms per out-and-back shuttle is this mod's own, now named.
const FLYER_W = 27, FLYER_H = 24;
const FLYER_BEAK_X_R = (34.9 / 36) * FLYER_W;
const FLYER_BEAK_X_L = (1.1 / 36) * FLYER_W;
const FLYER_BEAK_Y = (18.7 / 32) * FLYER_H;
const MAGPIE_FLAP_MS = 396;
const MAGPIE_SHUTTLE_MS = 2400;
const FLIER_PATHS_R = [
  "mods/routing/icons/flier-r-0.svg",
  "mods/routing/icons/flier-r-1.svg",
  "mods/routing/icons/flier-r-2.svg",
  "mods/routing/icons/flier-r-3.svg",
];
const FLIER_PATHS_L = [
  "mods/routing/icons/flier-l-0.svg",
  "mods/routing/icons/flier-l-1.svg",
  "mods/routing/icons/flier-l-2.svg",
  "mods/routing/icons/flier-l-3.svg",
];

/**
 * Element-wise comparison of two derived-cache signatures: references for the
 * collections, values for the scalars.
 * @param {any[]} a
 * @param {any[]} b
 */
function sameStageSig(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/**
 * Stable signature of the Stage topology: agent IDs and seat keys only, so a
 * route update that leaves both untouched keeps the geometry revision.
 * @param {any[]} agents
 * @param {any[]} accounts
 */
function stageTopologySig(agents, accounts) {
  return JSON.stringify([
    (agents || []).map((a) => a.id),
    (accounts || []).map((a) => a.key),
  ]);
}

export const stageMethods = {
  recompute() {
    // Every rebuild drops the derived wire/live cache so no frame can paint a
    // stale filament set after routes, agents or seats moved. The geometry
    // revision only moves when the Stage topology itself changed: streaming
    // polls that merely update route fields keep the whole _wireGeoCache.
    const prevTopo = stageTopologySig(this.agents, this.accounts);
    this._stageDerived = null;
    this._stageWires = null;
    const all = [...this.routes.values()].sort((a, b) => routeOrderKey(b) - routeOrderKey(a));
    /** @param {any} r */
    const isLive = (r) => {
      if (!r.done) return true;
      const f = this.flights.get(r.id);
      return Boolean(f && f.state !== "gone");
    };
    const liveRoutes = all.filter(isLive);
    const doneRoutes = all.filter((r) => !isLive(r)).slice(0, 40);
    const ordered = [...liveRoutes, ...doneRoutes];
    const agents = [], seenA = new Set();
    for (const r of ordered) {
      const id = r.agent || FALLBACK_AGENT_KEY;
      if (!seenA.has(id)) { seenA.add(id); agents.push({ id, color: hueOf(id) }); }
      if (agents.length >= MAX_AGENTS) break;
    }
    const onStageAgents = new Set(agents.map((a) => a.id));
    const accounts = [], seen = new Map();
    for (const r of ordered) {
      if (!onStageAgents.has(r.agent || FALLBACK_AGENT_KEY)) continue;
      const tries = r.tries || [];
      for (let i = tries.length - 1; i >= 0; i--) {
        const seat = this.seatEntry(r, tries[i]);
        if (!seat || seen.has(seat.key)) continue;
        seen.set(seat.key, true);
        accounts.push(seat);
        if (accounts.length >= MAX_ACCOUNTS) break;
      }
      if (accounts.length >= MAX_ACCOUNTS) break;
    }
    agents.reverse();
    accounts.reverse();
    const prevAgents = this.agents;
    const prevAccounts = this.accounts;
    this.agents = this.stable(prevAgents, agents, "id", MAX_AGENTS);
    this.accounts = this.stable(prevAccounts, accounts, "key", MAX_ACCOUNTS);
    if (this.agents !== prevAgents) {
      this._agentIdxCache = null;
      if (this.agentMenu) {
        const li = this.agentIndex(this.agentMenu.agent);
        if (li >= 0) this.agentMenu.rowIndex = li;
      }
    }
    if (this.accounts !== prevAccounts) this._acctIdxCache = null;
    if (stageTopologySig(this.agents, this.accounts) !== prevTopo) {
      this._topoRev = (this._topoRev | 0) + 1;
    }
    if (this.agents !== prevAgents || this.accounts !== prevAccounts) {
      this._geoCache = null;
      this._wireGeoCache = null;
    }
  },

  stable(oldRows, freshRows, k, max) {
    // Keep compared fields aligned with seatEntryRaw() output (accounts) and { id, color } (agents).
    const byKey = new Map();
    for (let i = 0; i < freshRows.length; i++) byKey.set(freshRows[i][k], freshRows[i]);
    const rows = [];
    const isAgent = k === "id";
    for (let i = 0; i < oldRows.length; i++) {
      const o = oldRows[i];
      const f = byKey.get(o[k]);
      if (f) {
        byKey.delete(o[k]);
        const same = isAgent
          ? (Object.is(o.id, f.id) && Object.is(o.color, f.color))
          : (Object.is(o.key, f.key)
            && Object.is(o.name, f.name)
            && Object.is(o.nameIsIdentity, f.nameIsIdentity)
            && Object.is(o.provider, f.provider)
            && Object.is(o.icon, f.icon)
            && Object.is(o.who, f.who)
            && Object.is(o.plan, f.plan)
            && Object.is(o.kind, f.kind)
            && Object.is(o.model, f.model));
        rows.push(same ? o : { ...o, ...f });
      }
    }
    for (let i = 0; i < freshRows.length; i++) {
      const r = freshRows[i];
      if (byKey.has(r[k])) rows.push(r);
    }
    while (rows.length > max) rows.shift();
    if (rows.length === oldRows.length) {
      let allSame = true;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i] !== oldRows[i]) { allSame = false; break; }
      }
      if (allSame) return oldRows;
    }
    return rows;
  },

  resolveSeatIcon(a) {
    const direct = String(a?.icon || "").trim();
    if (direct && !direct.startsWith("file:") && (PNG_ICONS.has(direct) || MONO_SVGS.has(direct))) {
      return direct;
    }
    for (const cand of [a?.provider, a?.key, a?.name]) {
      const resolved = resolveIconName(cand, this.providerIcons);
      if (resolved && resolved !== "generic") return resolved;
    }
    return "generic";
  },

  acctPillLayout(W, agentW = null) {
    if (W === undefined) W = this.stageWidth();
    const ax = W < 280 ? 2 : 5;
    if (agentW == null) {
      const agentNeed = (this.agents || []).reduce(
        (m, a) => Math.max(m, AGENT_CHROME + this.estTextW(agentLabel(a?.id), 11, true)), 56);
      const agentMax = Math.min(104, Math.max(76, Math.round(W * 0.28)));
      agentW = Math.max(56, Math.min(agentMax, agentNeed));
    }
    const BORDER = 2, PAD_X = 5, SEP_GAP = 4, SEP_W = 1, DIVIDER_W = SEP_GAP * 2 + SEP_W;
    const rows = (this.accounts || []).map((a) => {
      const rawModel = shortModelName(a?.model, a?.provider || a?.key, a?.name);
      // Masked mode: the pill's model text is display text, so a private host
      // it may carry is redacted here exactly as the hover card does.
      const model = this.masked ? redactDisplayText(rawModel, extraRedactHosts(this, a), this.gatewayApiKey || null) : rawModel;
      const name = this.seatDisplayName(a);
      const nameW = this.estTextW(name, 11, true);
      const modelW = model ? this.estTextW(model, 9.5, false) : 0;
      const pillNameW = pillTextW(name, 11, true);
      const pillModelW = model ? pillTextW(model, 9.5, false) : 0;
      const fullNeed = BORDER + PAD_X * 2 + pillNameW + (model ? DIVIDER_W + pillModelW : 0);
      return { a, name, model, nameW, modelW, pillNameW, pillModelW, fullNeed };
    });

    const minSky = Math.max(48, Math.round(W * 0.18));
    const maxAcctW = Math.min(280, Math.max(92, W - 2 * ax - agentW - minSky));
    const maxFullNeed = Math.max(0, ...rows.map((r) => r.fullNeed));
    const pillW = Math.max(64, Math.min(maxAcctW, Math.round(maxFullNeed)));
    const sx = Math.max(ax + agentW + minSky, W - ax - pillW);
    const acctW = Math.max(64, Math.min(pillW, W - ax - sx));
    for (const spec of rows) {
      let rowNameMax = 0, rowModelMax = 0;
      if (!spec.model) {
        rowNameMax = Math.max(0, acctW - BORDER - PAD_X * 2);
      } else {
        const rowInnerW = Math.max(0, acctW - BORDER - PAD_X * 2 - DIVIDER_W);
        if (spec.pillNameW + spec.pillModelW <= rowInnerW) {
          rowModelMax = spec.pillModelW;
          rowNameMax = Math.max(0, rowInnerW - rowModelMax);
        } else {
          const halfModel = Math.ceil(rowInnerW * 0.50);
          const halfName = Math.max(0, rowInnerW - halfModel);
          if (spec.pillNameW <= halfName) {
            rowNameMax = spec.pillNameW;
            rowModelMax = Math.max(0, rowInnerW - rowNameMax);
          } else if (spec.pillModelW <= halfModel) {
            rowModelMax = spec.pillModelW;
            rowNameMax = Math.max(0, rowInnerW - rowModelMax);
          } else {
            rowNameMax = halfName;
            rowModelMax = halfModel;
          }
        }
      }
      spec.rowNameMax = rowNameMax;
      spec.rowModelMax = rowModelMax;
      spec.nameTxt = spec.name;
      spec.modelTxt = spec.model;
    }
    return {
      BORDER, PAD_X, SEP_GAP, SEP_W, DIVIDER_W,
      ax, agentW, minSky, maxAcctW, pillW: acctW, sx, acctW,
      sky: sx - (ax + agentW),
      rows,
    };
  },

  seatProviderLabel(provider, seat) {
    const label = provLabel(provider);
    if (!this.masked) return label;
    const normalized = label.trim().toLowerCase();
    const who = provLabel(seat?.who).trim().toLowerCase();
    const fallback = seat?.nameIsIdentity ? String(seat.name || "").trim().toLowerCase() : "";
    if (safeProviderName(provider, label, true, extraRedactHosts(this, seat || { provider }), this.gatewayApiKey || null) !== label || normalized === who || normalized === fallback) return "";
    return label;
  },

  seatDisplayName(seat, provider = seat?.provider) {
    const name = String(seat?.name || seat?.key || provider || "");
    if (!this.masked) return name;
    const who = provLabel(seat?.who).trim().toLowerCase();
    const identity = seat?.nameIsIdentity || (!seat?.name && Boolean(seat?.key)) || (who && name.trim().toLowerCase() === who);
    return identity || safeProviderName(provider, name, true, extraRedactHosts(this, seat || { provider }), this.gatewayApiKey || null) !== name
      ? (this.seatProviderLabel(provider, seat) || "Provider") : name;
  },

  resolveSeatQuotaAcct(a) {
    if (!a) return null;
    const provKey = String(a.provider || "").trim().toLowerCase();
    const quotasMap = /** @type {Record<string, any>} */ (this.quotas);
    let qGroup = (provKey && quotasMap && Object.hasOwn(quotasMap, provKey)) ? quotasMap[provKey] : null;
    if (!qGroup && provKey && quotasMap) {
      qGroup = Object.values(quotasMap).find((g) =>
        String(g?.provider || "").toLowerCase() === provKey ||
        String(g?.baseProvider || "").toLowerCase() === provKey
      ) || null;
    }
    const qAccounts = qGroup?.accounts || [];
    if (!qAccounts.length) return null;
    const whoLower = String(a.who || "").trim().toLowerCase();
    if (whoLower) {
      const hit = qAccounts.find((/** @type {any} */ q) =>
        String(q.user || "").trim().toLowerCase() === whoLower ||
        String(q.alias || "").trim().toLowerCase() === whoLower
      );
      // A seat with a known identity that matches no quota account must never
      // borrow the group's only account: its plan is unknown, not theirs.
      return hit || null;
    }
    // Only an identity-less seat may fall back to a single-account group.
    return qAccounts.length === 1 ? qAccounts[0] : null;
  },

  resolveSeatPlan(a, qAcct = undefined) {
    if (!a) return "";
    const direct = String(a.plan || "").trim();
    if (direct) return direct;
    // An explicitly API-key-configured seat is an API plan no matter which
    // subscription quota its provider/user matches: borrowing that quota's
    // tier would mislabel a key seat as a subscription.
    const seatKind = String(a.kind || "").trim().toLowerCase();
    if (seatKind === "key" || seatKind === "api" || seatKind === "api_key" || seatKind === "apikey") return "API";
    const resolvedQ = qAcct !== undefined ? qAcct : this.resolveSeatQuotaAcct(a);
    const qPlan = String(resolvedQ?.plan || "").trim();
    if (qPlan) return qPlan;
    const hasUser = Boolean(String(a.who || resolvedQ?.user || "").trim());
    return resolveEffectivePlan("", a.kind || resolvedQ?.kind, hasUser);
  },

  seatHoverInfo(a, pal = null) {
    if (!a) return null;
    const safeProv = this.seatProviderLabel(a.provider, a);
    const safeName = this.seatDisplayName(a);
    const showProv = Boolean(safeProv && safeProv.toLowerCase() !== safeName.toLowerCase());
    const seatIcon = this.resolveSeatIcon(a);

    const rawWho = String(a.who || "").trim();
    const qAcct = this.resolveSeatQuotaAcct(a);

    /** @param {string} s */
    const titleWords = (s) => s.replace(/\b([a-z])([a-z]*)\b/g, (_, ch, rest) => ch.toUpperCase() + rest);
    const rawPlan = !this.masked ? this.resolveSeatPlan(a, qAcct) : "";
    const planCand = rawPlan ? (/^api$/i.test(rawPlan) ? "API" : titleWords(rawPlan)) : "";
    const planTxt = (planCand && planCand.toLowerCase() !== safeName.toLowerCase()) ? planCand : "";
    const planSpec = planTxt ? planTierSpec(planTxt, Boolean(pal?.light)) : null;

    const rawKind = String(a.kind || "").trim();
    const kindKey = rawKind.toLowerCase();
    const knownKind = KIND_LABELS[kindKey];
    let kindTxt = "";
    if (rawKind && !(this.masked && rawKind.includes("@"))) {
      kindTxt = knownKind || titleWords(rawKind);
      // A custom kind is display text: under Masked mode it may carry a
      // private hostname, so it goes through the display redaction.
      if (this.masked && !knownKind) {
        kindTxt = redactDisplayText(rawKind, extraRedactHosts(this, a), this.gatewayApiKey || null);
      }
      if (
        kindTxt.toLowerCase() === safeName.toLowerCase() ||
        (planTxt && kindTxt.toLowerCase() === planTxt.toLowerCase()) ||
        (planTxt === "API" && /^(provider|api)/i.test(kindKey))
      ) {
        kindTxt = "";
      }
    }
    // Masked mode must never leak that a seat is API-key configured (the
    // "API key" label itself is a tell); non-API kinds (OAuth, Local CLI, …)
    // stay visible.
    if (this.masked && /^(key|api|api_key|apikey|provider)$/i.test(kindKey)) kindTxt = "";

    const safeAlias = qAcct ? this.safeAcctAlias(qAcct) : "";
    const hasIdentity = Boolean(rawWho || qAcct?.user);
    let acctDisplay = "";
    let acctIsHidden = false;
    if (!this.masked) {
      acctDisplay = rawWho || String(qAcct?.user || "").trim() || safeAlias || "";
    } else if (safeAlias) {
      acctDisplay = safeAlias;
    } else if (hasIdentity) {
      acctDisplay = "Hidden (Masked)";
      acctIsHidden = true;
    }

    const model = String(a.model || "").trim();
    const rawModel = this.masked ? redactDisplayText(model, extraRedactHosts(this, a), this.gatewayApiKey || null) : model;

    let activeCount = 0, recentCount = 0, errCount = 0;
    for (const r of this.routes.values()) {
      const matched = (r.tries || []).some((/** @type {any} */ tr) => tr.id === a.key || this.seatEntry(r, tr)?.key === a.key);
      if (!matched) continue;
      if (!r.done) activeCount++;
      else {
        recentCount++;
        if (r.status && r.status >= 400) errCount++;
      }
    }
    const statParts = [];
    if (activeCount) statParts.push(`${activeCount} active`);
    if (recentCount) statParts.push(`${recentCount} recent`);
    if (errCount) statParts.push(`${errCount} err`);
    const statsTxt = statParts.join(" · ");

    let quotaBadge = null;
    if (qAcct?.balance && !this.masked) {
      quotaBadge = { text: String(qAcct.balance), color: pal?.ok || "#16a34a" };
    } else if (typeof qAcct?.left === "number" && Number.isFinite(qAcct.left)) {
      const pct = Math.max(0, Math.round(qAcct.left));
      quotaBadge = {
        text: pct <= 0 ? "Exhausted" : `${pct}% left`,
        color: pct < 10 ? (pal?.err || "#dc2626") : pct < 30 ? (pal?.warn || "#d97706") : (pal?.ok || "#16a34a"),
      };
    } else if (qAcct?.balance && this.masked) {
      quotaBadge = { text: "Ready", color: pal?.ok || "#16a34a" };
    }

    return {
      safeProv, safeName, showProv, seatIcon,
      planTxt, planSpec, kindTxt, rawModel,
      acctDisplay, acctIsHidden, statsTxt, quotaBadge,
    };
  },

  agentHoverInfo(a) {
    if (!a) return null;
    const label = agentLabel(a.id);
    const iconName = resolveIconName(a.id, this.providerIcons);
    let activeCount = 0, recentCount = 0, errCount = 0;
    let latestActive = null, latestDone = null;
    for (const r of this.routes.values()) {
      if ((r.agent || FALLBACK_AGENT_KEY) !== a.id) continue;
      if (!r.done) {
        activeCount++;
        if (!latestActive || routeOrderKey(r) > routeOrderKey(latestActive)) latestActive = r;
      } else {
        recentCount++;
        if (r.status && r.status >= 400) errCount++;
        if (!latestDone || routeOrderKey(r) > routeOrderKey(latestDone)) latestDone = r;
      }
    }
    const latestRoute = latestActive || latestDone;
    let routeTxt = "";
    if (latestRoute) {
      const lastTry = latestRoute.tries?.length ? latestRoute.tries[latestRoute.tries.length - 1] : null;
      const seatKey = lastTry ? this.resolveSeatKey(latestRoute, latestRoute.tries.length - 1) : null;
      const onStage = seatKey ? this.acctOf(seatKey) : null;
      const seatRow = onStage || (lastTry ? this.seatEntry(latestRoute, lastTry) : null);
      const safeSeatName = this.seatDisplayName(seatRow, seatRow?.provider || latestRoute.provider);
      const rawModel = String(latestRoute.served || latestRoute.model || seatRow?.model || "").trim();
      const model = this.masked ? redactDisplayText(rawModel, extraRedactHosts(this, latestRoute), this.gatewayApiKey || null) : rawModel;
      routeTxt = [safeSeatName, model].filter(Boolean).join(" · ");
    }
    const statParts = [];
    if (activeCount) statParts.push(`${activeCount} active`);
    if (recentCount) statParts.push(`${recentCount} recent`);
    if (errCount) statParts.push(`${errCount} err`);
    const statsTxt = statParts.join(" · ");

    const cliAgent = resolveCliAgent(a.id);
    const pillCli = this.cliControlState();
    const canCli = Boolean(cliAgent && pillCli.writable);
    const selected = this.selectedAgent === a.id;
    let hint;
    if (canCli) {
      hint = selected ? "Click pill to clear filter" : "Click pill to filter";
    } else if (cliAgent && pillCli.reason) {
      hint = selected ? `Click pill to clear filter · ${pillCli.reason}` : `Click pill to filter · ${pillCli.reason}`;
    } else {
      hint = selected ? "Click pill to clear filter" : "Click pill to filter requests";
    }
    // The stored hue stays theme-neutral; the hover card paints with the
    // theme-aware companion so the card, pill, row and live-seat dot all agree.
    return { id: a.id, color: hueOf(a.id, isLightTheme(theme())), label, iconName, activeCount, statsTxt, routeTxt, hint };
  },

  geometry() {
    const W = (this.offline && this._rawPanelWidth > 0 && typeof this.viewportWidth === "function")
      ? this.viewportWidth()
      : this.stageWidth();
    const agents = /** @type {any[]} */ (this.agents || []);
    const accounts = /** @type {any[]} */ (this.accounts || []);
    const cliWritable = Boolean(this.cliControlState?.().writable);
    // Pill model text is redacted against the gateway/remote host while masked,
    // so a target switch that keeps the same accounts array must not reuse it.
    const gwHost = this.masked ? String(nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl) || "") : "";
    const remoteHost = this.masked ? String(this.remote || "") : "";
    const redactKey = this.masked ? String(this.gatewayApiKey || "") : "";
    const memo = this._geoCache;
    if (memo && memo.W === W && memo.agents === agents && memo.accounts === accounts
      && memo.agentsN === agents.length && memo.accountsN === accounts.length
      && memo.masked === this.masked && memo.cliWritable === cliWritable
      && memo.gwHost === gwHost && memo.remoteHost === remoteHost && memo.redactKey === redactKey) {
      return memo.g;
    }
    const n = Math.max(1, agents.length, accounts.length);
    const rowGap = n <= 1 ? 0 : Math.max(STAGE_GAP_MIN, Math.min(STAGE_GAP_MAX, 16 - 2 * n));
    const rowStep = STAGE_PILL_H + rowGap;
    const H = Math.max(STAGE_MIN_H, STAGE_EDGE_TOP + STAGE_EDGE_BOTTOM + n * STAGE_PILL_H + Math.max(0, n - 1) * rowGap);
    // Columns center inside the usable band [STAGE_EDGE_TOP, H - STAGE_EDGE_BOTTOM]
    // instead of the full H, so the bottom row never slides under #stage-style-toggle.
    const usableH = H - STAGE_EDGE_TOP - STAGE_EDGE_BOTTOM;
    /**
     * Vertically center a column of `count` pills inside the usable band using the adaptive `rowGap`.
     * @param {number} count
     * @param {number} i
     */
    const colCy = (count, i) => {
      const c = Math.max(1, count);
      const colH = c * STAGE_PILL_H + Math.max(0, c - 1) * rowGap;
      return STAGE_EDGE_TOP + (usableH - colH) / 2 + i * rowStep + STAGE_PILL_H / 2;
    };
    const ax = W < 280 ? 2 : 5;
    const agentNeed = agents.reduce((m, a) => {
      const canCli = cliWritable && Boolean(resolveCliAgent(a?.id));
      const chrome = AGENT_CHROME + (canCli ? AGENT_MENU_BTN_RESERVE : 0);
      return Math.max(m, chrome + this.estTextW(agentLabel(a?.id), 11, true));
    }, 56);
    const agentMax = Math.min(104, Math.max(76, Math.round(W * 0.28)));
    const agentW = Math.max(56, Math.min(agentMax, agentNeed));
    const acctLayout = this.acctPillLayout(W, agentW);
    const { acctW, sx, sky } = acctLayout;
    const agentNameMax = Math.max(12, agentW - AGENT_CHROME);
    const agentTxts = agents.map((a) => this.fitText(agentLabel(a?.id), 11, agentNameMax, true));
    const g = {
      W, H, agentW, acctW, sky, rowGap, rowStep,
      gapX: (ax + agentW + sx) / 2,
      acctLayout,
      agentTxts,
      agent: (/** @type {number} */ i) => ({ x1: ax, x2: ax + agentW, cy: colCy(agents.length, i) }),
      acct: (/** @type {number} */ i) => ({ x1: sx, x2: sx + acctW, cy: colCy(accounts.length, i) }),
    };
    this._geoCache = {
      W, agents, accounts, agentsN: agents.length, accountsN: accounts.length,
      masked: this.masked, cliWritable, gwHost, remoteHost, redactKey, g,
    };
    return g;
  },

  agentIndex(id) {
    const arr = this.agents;
    let c = this._agentIdxCache;
    if (!c || c.arr !== arr || c.len !== arr.length) {
      const map = new Map();
      for (let i = 0; i < arr.length; i++) if (arr[i]?.id !== undefined) map.set(arr[i].id, i);
      c = { arr, len: arr.length, map };
      this._agentIdxCache = c;
    }
    const idx = c.map.get(id);
    if (idx !== undefined) {
      if (arr[idx]?.id === id) return idx;
      this._agentIdxCache = null;
      return arr.findIndex(a => a.id === id);
    }
    return -1;
  },
  acctIndex(key) {
    const arr = this.accounts;
    let c = this._acctIdxCache;
    if (!c || c.arr !== arr || c.len !== arr.length) {
      const map = new Map();
      for (let i = 0; i < arr.length; i++) if (arr[i]?.key !== undefined) map.set(arr[i].key, i);
      c = { arr, len: arr.length, map };
      this._acctIdxCache = c;
    }
    const idx = c.map.get(key);
    if (idx !== undefined) {
      if (arr[idx]?.key === key) return idx;
      this._acctIdxCache = null;
      return arr.findIndex(a => a.key === key);
    }
    return -1;
  },
  acctOf(key) { const i = this.acctIndex(key); return i >= 0 ? this.accounts[i] : undefined; },
  agentBox(id) { return this.geometry().agent(this.agentIndex(id)); },
  acctBox(key) { return this.geometry().acct(this.acctIndex(key)); },

  seatEntry(r, tr) {
    if (!tr) return null;
    const isObj = typeof tr === "object";
    const memo = isObj ? this._seatMemo?.get(tr) : null;
    if (memo && memo.r === r) return memo.out;
    const out = this.seatEntryRaw(r, tr);
    if (isObj && this._seatMemo) this._seatMemo.set(tr, { r, out });
    return out;
  },

  seatEntryRaw(r, tr) {
    const meta = (r.order || []).find((/** @type {any} */ o) =>
      (tr.id && (o.id === tr.id || o.who === tr.id)) ||
      (!tr.id && tr.who && o.who === tr.who));
    const key = tr.id || meta?.id || tr.who || meta?.who ||
      ((tr.provider || meta?.provider) ? `${tr.provider || meta?.provider}/${tr.name || meta?.name || ""}` : "");
    if (!key) return null;
    const label = tr.name || meta?.name || tr.provider || meta?.provider;
    return {
      key,
      name: provLabel(label || tr.who || meta?.who || key),
      nameIsIdentity: !label,
      provider: String(tr.provider || meta?.provider || ""),
      icon: String(tr.icon || meta?.icon || ""),
      who: tr.who || meta?.who || "",
      plan: String(tr.plan || meta?.plan || ""),
      kind: String(tr.kind || meta?.kind || ""),
      model: tr.model || meta?.model || r.served || r.model || "",
    };
  },

  /** Pure read-only seat lookup for render paths; never mutates `this.accounts`. */
  resolveSeatKey(r, i) {
    const seat = this.seatEntry(r, r.tries?.[i]);
    if (!seat) return null;
    return this.acctIndex(seat.key) >= 0 ? seat.key : null;
  },

  /** Add-on-demand seat lookup for state update / flight advance paths only. */
  seatOf(r, i) {
    const seat = this.seatEntry(r, r.tries?.[i]);
    if (!seat) return null;
    if (this.acctIndex(seat.key) >= 0) return seat.key;
    if (this.agentIndex(r.agent || FALLBACK_AGENT_KEY) >= 0 && this.accounts.length < MAX_ACCOUNTS) {
      this.accounts.push(seat);
      return seat.key;
    }
    return null;
  },

  curveBetween(ai, si, g) {
    if (g === undefined) g = this.geometry();
    const a = g.agent(ai), s = g.acct(si);
    if (!a || !s || ai < 0 || si < 0) return null;
    const x0 = a.x2 + 4, y0 = a.cy;
    const x3 = s.x1 - 4, y3 = s.cy;
    const mx = (x0 + x3) / 2;
    return { x0, y0, mx, y3, x3, seg: [x0, y0, mx, y0, mx, y3, x3, y3] };
  },

  outSegs(f) {
    const c = this.curveBetween(this.agentIndex(f.agent), this.acctIndex(f.seat));
    return c ? [c.seg] : null;
  },

  backSegs(f) {
    const c = this.curveBetween(this.agentIndex(f.agent), this.acctIndex(f.seat));
    return c ? [[c.x3, c.y3, c.mx, c.y3, c.mx, c.y0, c.x0, c.y0]] : null;
  },

  retrySegs(f, fromSeat) {
    const i1 = this.acctIndex(fromSeat), i2 = this.acctIndex(f.seat);
    const g = this.geometry(), s1 = g.acct(i1), s2 = g.acct(i2);
    if (!s1 || !s2 || i1 < 0 || i2 < 0) return null;
    const x0 = s1.x1 + 3, y0 = s1.cy, x3 = s2.x1 + 3, y3 = s2.cy;
    const mx = Math.min(x0, x3) - Math.min(58, 24 + Math.abs(y3 - y0) * .18);
    return [[x0, y0, mx, y0, mx, y3, x3, y3]];
  },

  waitPos(f) {
    const a = this.agentBox(f.agent);
    return a ? { x: a.x2 + 12, y: a.cy } : null;
  },

  flat(segs) {
    /** @type {number[]} */
    const xs = [];
    /** @type {number[]} */
    const ys = [];
    /** @type {number[]} */
    const len = [];
    /**
     * @param {number} x
     * @param {number} y
     */
    const to = (x, y) => {
      const j = xs.length - 1;
      len.push(j < 0 ? 0 : len[j] + Math.hypot(x - xs[j], y - ys[j]));
      xs.push(x); ys.push(y);
    };
    for (const s of segs || []) {
      if (!xs.length) to(s[0], s[1]);
      if (s.length === 4) { to(s[2], s[3]); continue; }
      const P = s;
      let hull = 0;
      for (let j = 2; j < 8; j += 2) hull += Math.hypot(P[j] - P[j - 2], P[j + 1] - P[j - 1]);
      const steps = Math.max(1, Math.ceil(hull / 2));
      for (let j = 1; j <= steps; j++) {
        const t = j / steps, u = 1 - t;
        const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
        let x = 0, y = 0;
        w.forEach((wi, q) => { x += wi * P[2 * q]; y += wi * P[2 * q + 1]; });
        to(x, y);
      }
    }
    return xs.length > 1 && len[len.length - 1] > 0 ? { xs, ys, len, L: len[len.length - 1] } : null;
  },

  pointAt(poly, s) {
    const { xs, ys, len } = poly;
    s = Math.max(0, Math.min(poly.L, s));
    let lo = 0, hi = len.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (len[mid] <= s) lo = mid; else hi = mid; }
    const f = len[hi] > len[lo] ? (s - len[lo]) / (len[hi] - len[lo]) : 0;
    return { x: xs[lo] + (xs[hi] - xs[lo]) * f, y: ys[lo] + (ys[hi] - ys[lo]) * f };
  },

  /**
   * Cache a single-segment flattened Bezier/line polyline in `_flatCache` so
   * `flyTo()`, `pose()`, and `renderStageChildren()` share one unified cache key.
   * @param {number[]} s
   */
  flatSegCached(s) {
    const cache = this._flatCache;
    const key = cache ? (s.length === 4
      ? `L:${s[0].toFixed(1)},${s[1].toFixed(1)},${s[2].toFixed(1)},${s[3].toFixed(1)}`
      : `C:${s[0].toFixed(1)},${s[1].toFixed(1)},${s[2].toFixed(1)},${s[3].toFixed(1)},${s[4].toFixed(1)},${s[5].toFixed(1)},${s[6].toFixed(1)},${s[7].toFixed(1)}`) : "";
    if (cache) {
      const hit = cache.get(key);
      if (hit) return hit;
    }
    const poly = this.flat([s]);
    if (cache && poly) cache.put(key, poly);
    return poly;
  },

  /**
   * Cache single-segment flattened Bezier/line polylines in `_flatCache` so
   * `flyTo()` and `pose()` reuse pre-sampled curves without per-frame tessellation.
   * @param {any[]} segs
   */
  flatCached(segs) {
    if (segs && segs.length === 1 && Array.isArray(segs[0]) && (segs[0].length === 4 || segs[0].length === 8)) {
      return this.flatSegCached(segs[0]);
    }
    return this.flat(segs);
  },

  start(r) {
    const id = r.agent || FALLBACK_AGENT_KEY;
    if (this.agentIndex(id) < 0 && this.agents.length < MAX_AGENTS) {
      this.agents.push({ id, color: hueOf(id) });
      this._agentIdxCache = null;
    }
    if (!this.demo && !r.done && this.stageStyle === "stream") this._pendingBirthAgents.set(id, Date.now());
    this.flights.set(r.id, {
      id: r.id, agent: id, color: hueOf(id),
      state: "wait", phase: null, tryIndex: 0, seat: null,
      segs: null, ms: 0, t0: Date.now(), pos: null, vel: null, dir: 1,
      bird: null, birdT0: 0, awayT0: null, awayDir: 1,
      back: false, err: false, held: false, swapped: false,
    });
    if (this.isPanelVisible() && this.needsFrameLoop?.()) this.ensureFrameTimer?.();
  },

  segsOf(f) { return (typeof f.segs === "function" ? f.segs() : f.segs) || []; },

  flyTo(f, segs, phase, ms, { back = false, err = false, bird = "req" } = {}) {
    const get = typeof segs === "function" ? segs : () => segs;
    const L = this.flatCached(get())?.L || 200;
    f.segs = get; f.ms = ms(L); f.t0 = Date.now();
    f.phase = phase; f.state = "fly"; f.back = back; f.err = err;
    f.held = false; f.swapped = false;
    if (bird) {
      let busy = false;
      for (const o of this.flights.values()) {
        if (o !== f && o.bird === bird && o.agent === f.agent && o.state === "fly") {
          busy = true;
          break;
        }
      }
      if (!busy) { f.bird = bird; f.birdT0 = Date.now(); f.awayT0 = null; }
    }
    if (this.isPanelVisible() && this.needsFrameLoop?.()) this.ensureFrameTimer?.();
  },

  advance(f, now) {
    const r = this.routes.get(f.id);
    if (!r) { f.state = "gone"; return; }
    if (f.state === "fly" && now < f.t0) f.t0 = now;
    // No outbound bird needs to land in stream/minimal/magpie: retire short
    // completed requests on their next frame, not after an invisible flight.
    if (r.done && f.state === "fly" && f.phase === "out") f.state = "held";
    switch (f.state) {
      case "wait": {
        if (f.tryIndex < (r.tries?.length || 0)) this.beginTry(f, r);
        else if (r.done) f.state = "gone";
        return;
      }
      case "fly": {
        if (now < f.t0) f.t0 = now;
        if (f.phase === "retry" && !f.swapped) {
          const e = easeIO(Math.max(0, Math.min(1, (now - f.t0) / f.ms)));
          this.pose(f, e);
          if (f.vel && f.vel.x > 0) {
            f.swapped = true; f.back = false; f.err = false;
          }
        }
        if (now - f.t0 < f.ms) return;
        if (f.phase === "out" || f.phase === "retry") {
          f.state = "held"; f.held = true;
          f.awayT0 = now; f.awayDir = f.dir ?? 1;
          f.bird = null;
        } else if (f.phase === "back") {
          this.ticks.set(f.agent, now);
          f.awayT0 = now; f.awayDir = -1; f.bird = null; f.held = false;
          f.state = "away";
        }
        return;
      }
      case "away": {
        if (now < f.awayT0 || now - f.awayT0 > 450) f.state = "gone";
        return;
      }
      case "held": {
        const tr = r.tries?.[f.tryIndex];
        if (!tr) { f.held = false; f.state = r.done ? "gone" : "wait"; return; }
        if (!tr.done) return;
        f.held = false;
        const ok = tr.status >= 200 && tr.status < 400;
        if (ok) {
          if (!r.done) { f.state = "waitDone"; return; }
          f.state = "gone"; return;
        }
        this.shakes.set(f.seat, now);
        const last = f.tryIndex >= (r.tries?.length || 0) - 1;
        const over = r.done || (!tr.rest && !tr.credits && (!tr.again || tr.gone)) || last;
        const nextSeat = this.seatOf(r, f.tryIndex + 1);
        if (!over && nextSeat && nextSeat !== f.seat) {
          f.prevSeat = f.seat; f.seat = nextSeat; f.tryIndex++;
          this.flyTo(f, () => this.retrySegs(f, f.prevSeat) || [], "retry",
            (/** @type {number} */ L) => Math.max(1600, Math.min(6400, 4400 * L / 400)), { back: true, err: true, bird: "res" });
        } else {
          f.state = "gone"; return;
        }
        return;
      }
      case "waitDone": {
        if (!r.done) return;
        f.state = "gone"; return;
      }
    }
  },

  beginTry(f, r) {
    if (this.agentIndex(f.agent) < 0) {
      if (r.done) f.state = "gone";
      return;
    }
    const seat = this.seatOf(r, f.tryIndex);
    if (!seat) {
      if (r.done) f.state = "gone";
      else if (f.tryIndex + 1 < (r.tries?.length || 0)) f.tryIndex++;
      return;
    }
    f.seat = seat;
    if (!this.outSegs(f)) {
      f.seat = null;
      if (f.tryIndex + 1 < (r.tries?.length || 0)) f.tryIndex++;
      return;
    }
    this.flyTo(f, () => this.outSegs(f) || [], "out",
      (/** @type {number} */ L) => Math.max(1600, Math.min(7200, 5600 * L / 900)), { bird: "req" });
  },

  pose(f, e) {
    const poly = this.flatCached(this.segsOf(f));
    if (!poly) return;
    const edge = Math.min(6, poly.L / 4);
    const d = edge + e * (poly.L - 2 * edge);
    const pt = this.pointAt(poly, d);
    const p0 = this.pointAt(poly, d - 3), p1 = this.pointAt(poly, d + 3);
    let vx = p1.x - p0.x, vy = p1.y - p0.y;
    if (Math.abs(vx) + Math.abs(vy) < .01) { vx = f.vel?.x ?? (f.back ? -1 : 1); vy = 0; }
    f.vel = { x: vx, y: vy };
    f.dir = vx < 0 ? -1 : 1;
    f.pos = pt;
  },

  stageWires() {
    const wirePairs = new Map();
    for (const f of this.flights.values()) {
      if (!f.seat || f.state === "gone" || f.state === "away") continue;
      if (this.agentIndex(f.agent) < 0 || this.acctIndex(f.seat) < 0) continue;
      const r = this.routes.get(f.id);
      const isLive = Boolean(r && !r.done) && f.phase !== "back";
      const pairKey = `${f.agent}\u0000${f.seat}`;
      const prev = wirePairs.get(pairKey);
      wirePairs.set(pairKey, {
        agent: f.agent,
        key: f.seat,
        live: Boolean(prev?.live || isLive),
        err: Boolean(prev?.err || f.err),
      });
    }
    for (const r of this.routes.values()) {
      if (r.done) continue;
      const agent = r.agent || FALLBACK_AGENT_KEY;
      if (this.agentIndex(agent) < 0) continue;
      const key = this.seatEntry(r, r.tries?.[r.tries.length - 1])?.key;
      if (!key || this.acctIndex(key) < 0) continue;
      const pairKey = `${agent}\u0000${key}`;
      const prev = wirePairs.get(pairKey);
      wirePairs.set(pairKey, { agent, key, live: true, err: prev?.err || false });
    }
    const focusAgent = this.hoveredAgent || this.selectedAgent;
    const focusAcct = this.hoveredAcct || this.selectedAcct;
    if (focusAgent || focusAcct) {
      for (const r of this.routes.values()) {
        const agent = r.agent || FALLBACK_AGENT_KEY;
        const key = this.seatEntry(r, r.tries?.[r.tries.length - 1])?.key;
        if (!key || this.agentIndex(agent) < 0 || this.acctIndex(key) < 0) continue;
        const matchFocus = (focusAgent && agent === focusAgent) ||
          (focusAcct && key === focusAcct);
        if (!matchFocus) continue;
        const pairKey = `${agent}\u0000${key}`;
        if (!wirePairs.has(pairKey)) {
          wirePairs.set(pairKey, { agent, key, live: false, err: Boolean(r.status && r.status >= 400) });
        }
      }
    }
    // Per-wire stage semantics, the request list's own phases read per pair:
    // streaming when the pair has an unfinished request with bytes flowing,
    // thinking when it is mid-reasoning with no text yet, waiting while a
    // request or flight is still open, idle otherwise.
    /** @type {Map<string, { streaming: boolean, thinking: boolean }>} */
    const routeStage = new Map();
    for (const r of this.routes.values()) {
      if (r.done) continue;
      const agent = r.agent || FALLBACK_AGENT_KEY;
      const key = this.seatEntry(r, r.tries?.[r.tries.length - 1])?.key;
      if (!key) continue;
      const pk = `${agent}\u0000${key}`;
      let e = routeStage.get(pk);
      if (!e) { e = { streaming: false, thinking: false }; routeStage.set(pk, e); }
      if (r.firstReasoning && !r.firstText) e.thinking = true;
      else if (r.estTok > 0 || r.firstText || r.bytes > 0) e.streaming = true;
    }
    /** @type {Set<string>} */
    const flightPairs = new Set();
    for (const f of this.flights.values()) {
      if (!f.seat || f.state === "gone" || f.state === "away") continue;
      flightPairs.add(`${f.agent}\u0000${f.seat}`);
    }
    const wires = [...wirePairs.values()].map((/** @type {any} */ w) => {
      const pk = `${w.agent}\u0000${w.key}`;
      const st = routeStage.get(pk);
      const stage = st
        ? (st.streaming ? "streaming" : st.thinking ? "thinking" : "waiting")
        : (flightPairs.has(pk) ? "waiting" : "idle");
      return { ...w, stage };
    });
    return wires.sort((a, b) => Number(a.live) - Number(b.live));
  },

  resetStageTransitions() {
    this._wireAnim?.clear?.();
    this._pendingBirthAgents?.clear?.();
    this._stageDerived = null;
    this._stageWires = null;
    this._wireGeoCache = null;
    this._stageDim = {
      from: 1, to: 1, at: 0, seeded: false,
      prevLiveAgents: new Set(), prevLiveSeats: new Set(),
      exemptAgents: new Set(), exemptSeats: new Set(), exemptFrom: null,
      exemptAgentFrom: new Map(), exemptSeatFrom: new Map(),
    };
    this._wirePhase?.clear?.();
    this._wirePhaseCursor = 0;
  },

  clearStageDimExemptions() {
    const d = this._stageDim;
    d.exemptAgents.clear(); d.exemptSeats.clear(); d.exemptFrom = null;
    d.exemptAgentFrom.clear(); d.exemptSeatFrom.clear();
  },

  stageExemptOpacity(from, now) {
    const d = this._stageDim;
    if (!(d.at > 0 && now >= d.at && now - d.at < PILL_DIM_MS)) return d.to;
    const k = 1 - Math.pow(1 - (now - d.at) / PILL_DIM_MS, 3);
    return from + (d.to - from) * k;
  },

  idlePillOpacity(hasLive, now, liveAgents, liveSeats) {
    const target = hasLive ? 0.48 : 1;
    if (this.demo || this.stageStyle === "minimal") return target;
    const d = this._stageDim;
    if (!d.seeded) Object.assign(d, { from: target, to: target, at: 0, seeded: true });
    if (d.at > 0 && (now < d.at || now - d.at >= PILL_DIM_MS)) {
      d.from = d.to; d.at = 0;
      this.clearStageDimExemptions();
    }
    const current = d.at > 0 && now >= d.at && now - d.at < PILL_DIM_MS
      ? d.from + (d.to - d.from) * (1 - Math.pow(1 - (now - d.at) / PILL_DIM_MS, 3)) : d.to;
    if (target !== d.to) {
      // Retarget each still-idle exemption from its actual drawn opacity.
      // Separate starts also preserve old dimming pills when another cohort
      // has just finished at full brightness and the target reverses again.
      const retarget = (exempt, starts, prevLive, live) => {
        const next = new Map();
        for (const id of exempt) {
          if (!live.has(id)) next.set(id, this.stageExemptOpacity(starts.get(id) ?? d.exemptFrom ?? 1, now));
        }
        if (target === 1) for (const id of prevLive) {
          if (!live.has(id)) next.set(id, 1);
        }
        return next;
      };
      const agentFrom = retarget(d.exemptAgents, d.exemptAgentFrom, d.prevLiveAgents, liveAgents);
      const seatFrom = retarget(d.exemptSeats, d.exemptSeatFrom, d.prevLiveSeats, liveSeats);
      d.exemptAgents = new Set(agentFrom.keys()); d.exemptSeats = new Set(seatFrom.keys());
      d.exemptAgentFrom = agentFrom; d.exemptSeatFrom = seatFrom;
      d.exemptFrom = agentFrom.size > 0 || seatFrom.size > 0 ? 1 : null;
      Object.assign(d, { from: current, to: target, at: now });
      return current;
    }
    if (d.at > 0 && now >= d.at && now - d.at < PILL_DIM_MS) {
      for (const id of liveAgents) { d.exemptAgents.delete(id); d.exemptAgentFrom.delete(id); }
      for (const id of liveSeats.keys()) { d.exemptSeats.delete(id); d.exemptSeatFrom.delete(id); }
      if (d.to === 1) {
        for (const id of d.prevLiveAgents) if (!liveAgents.has(id) && !d.exemptAgents.has(id)) { d.exemptAgents.add(id); d.exemptAgentFrom.set(id, 1); }
        for (const key of d.prevLiveSeats) if (!liveSeats.has(key) && !d.exemptSeats.has(key)) { d.exemptSeats.add(key); d.exemptSeatFrom.set(key, 1); }
      }
      if (d.exemptAgents.size === 0 && d.exemptSeats.size === 0) d.exemptFrom = null;
      return current;
    }
    d.from = d.to; d.at = 0;
    this.clearStageDimExemptions();
    return d.to;
  },

  syncStageWireAnimations(wires, now, focusAgent, focusAcct) {
    const matched = (w) => (focusAgent && w.agent === focusAgent) || (focusAcct && w.key === focusAcct);
    const pairs = new Map();
    const pendingAgents = new Set(this._pendingBirthAgents.keys());
    const consumedAgents = new Set();
    for (const w of wires) {
      const pk = `${w.agent}\u0000${w.key}`;
      const active = w.live || this.shakes.has(w.key);
      let e = this._wireAnim.get(pk);
      const pending = pendingAgents.has(w.agent);
      if (!e) {
        // Only a real start() seeds an entrance. Cold/static routes keep their
        // original full brightness and global phase, including offline tests.
        const birthAt = active && pending ? now : 0;
        e = { ...w, birthAt, originAt: birthAt, exitAt: 0, exitSettled: false, active };
        this._wireAnim.set(pk, e);
      } else if (active && !e.active) {
        const exitingNow = e.exitAt > 0 && now >= e.exitAt && now - e.exitAt < WIRE_EXIT_MS;
        if (exitingNow) {
          // Only a still-visible exit resumes its brightness and particle phase.
          const enter = e.birthAt > 0 && now >= e.birthAt && now - e.birthAt < WIRE_ENTER_MS
            ? 1 - Math.pow(1 - (now - e.birthAt) / WIRE_ENTER_MS, 3) : 1;
          const exit = Math.pow(1 - (now - e.exitAt) / WIRE_EXIT_MS, 2);
          const fade = enter * exit;
          e.birthAt = now - WIRE_ENTER_MS * (1 - Math.cbrt(1 - fade));
        } else {
          // Expired/rolled-back exits are new wires. A static focused history
          // already owns a visible track, so only its new particle starts at u=0.
          e.birthAt = !e.exitSettled && e.exitAt === 0 && matched(w) ? 0 : pending ? now : 0;
          e.originAt = e.exitSettled ? e.birthAt : pending ? now : 0;
          e.exitAt = 0;
        }
      }
      if (active) {
        Object.assign(e, w, { err: Boolean(w.err || this.shakes.has(w.key)), exitAt: 0, exitSettled: false, active: true });
        consumedAgents.add(w.agent);
      }
      pairs.set(pk, w);
    }
    for (const agent of consumedAgents) this._pendingBirthAgents.delete(agent);
    for (const [pk, e] of this._wireAnim) {
      const w = pairs.get(pk);
      if (w && (w.live || this.shakes.has(w.key))) continue;
      if (e.active) { e.active = false; e.exitAt = now; }
      const exitingNow = e.exitAt > 0 && now >= e.exitAt && now - e.exitAt < WIRE_EXIT_MS;
      if (exitingNow) {
        pairs.set(pk, { agent: e.agent, key: e.key, live: false, err: e.err, stage: e.stage, exiting: true });
      } else if (matched(e) && (e.exitAt > 0 || e.exitSettled)) {
        // Held focus cannot resurrect a just-faded history track. Zero clocks
        // retain only suppression state, never an idle animation frame loop.
        Object.assign(e, { active: false, exitAt: 0, birthAt: 0, exitSettled: true });
      } else if (w && matched(w)) {
        Object.assign(e, { active: false, exitAt: 0, birthAt: 0 });
      } else {
        this._wireAnim.delete(pk);
        if (e.exitAt > 0) pairs.delete(pk);
      }
    }
    return [...pairs.values()].sort((a, b) => Number(a.live) - Number(b.live));
  },

  /**
   * Cheap signature for the derived stage cache: every entry that can change
   * the wire set, the live agent/seat highlight or a wire's highlight state
   * (route topology, agents/accounts, stage style, hover/selection, shakes,
   * flights, theme) is compared by reference or by value. Nothing here scans
   * the historical routes, so a 30 FPS frame costs O(flights + shakes).
   * @param {boolean} isLight
   */
  stageDerivedSig(isLight) {
    const sh = this.shakes;
    let shakeKeys = "";
    if (sh && sh.size > 0) {
      const keys = [];
      for (const k of sh.keys()) keys.push(String(k));
      keys.sort();
      shakeKeys = keys.join("\u0001");
    }
    let flightSig = "";
    if (this.flights && this.flights.size > 0) {
      for (const f of this.flights.values()) {
        flightSig += `${f.id}\u0002${f.agent}\u0002${f.seat || ""}\u0002${f.state}\u0002${f.phase || ""}\u0002${f.err ? 1 : 0}\u0003`;
      }
    }
    return [
      this._topoRev | 0,
      this.routes?._ver | 0,
      this.routes?.size | 0,
      this._derived,
      this.agents, this.agents?.length | 0,
      this.accounts, this.accounts?.length | 0,
      this.stageStyle,
      this.offline || "",
      this.demo ? 1 : 0,
      this.hoveredAgent || "", this.selectedAgent || "",
      this.hoveredAcct || "", this.selectedAcct || "",
      this.flights?.size | 0, flightSig,
      sh?.size | 0, shakeKeys,
      isLight ? 1 : 0,
    ];
  },

  /**
   * Derived stage topology for one render pass: the ordered wire list, the
   * moving subset the animation layer draws, and the live agent/seat maps the
   * pills and port dots highlight. Only light references are kept, and the
   * cache is dropped by stageDerivedSig() the moment anything that can change
   * them moves (recompute, hover/select, style switch, shakes, flights,
   * theme) — so no entry can hit a stale wire set.
   * @param {boolean|Record<string, any>} [themeOrLight] a pre-fetched theme
   *   object, or the legacy boolean light flag
   */
  stageDerived(themeOrLight = theme()) {
    const isLight = typeof themeOrLight === "boolean" ? themeOrLight : isLightTheme(themeOrLight);
    const hit = this._stageDerived;
    if (hit && hit.isLight === isLight && sameStageSig(hit.sig, this.stageDerivedSig(isLight))) return hit;
    // Refresh the route slices before signing, so the entry never records a
    // signature that derivedViews() has already moved past (which would cost
    // one extra rebuild on the next frame).
    const views = this.derivedViews();
    const sig = this.stageDerivedSig(isLight);
    const liveAgents = new Set();
    const liveSeats = new Map();
    for (const f of this.flights.values()) {
      if (f.state === "gone" || this.agentIndex(f.agent) < 0) continue;
      const r = this.routes.get(f.id);
      if (r && r.done && f.state !== "fly" && f.state !== "held" && f.state !== "waitDone") continue;
      liveAgents.add(f.agent);
      // A flight that just finished keeps its animation state but paints with
      // the theme-aware hue, so the seat dot switches live with the pill.
      if (f.seat && f.state !== "away" && this.acctIndex(f.seat) >= 0) liveSeats.set(f.seat, hueOf(f.agent, isLight));
    }
    for (const r of views.inFlightAll) {
      const agent = r.agent || FALLBACK_AGENT_KEY;
      if (this.agentIndex(agent) < 0) continue;
      liveAgents.add(agent);
      const key = this.seatEntry(r, r.tries?.[r.tries.length - 1])?.key;
      if (key && this.acctIndex(key) >= 0) liveSeats.set(key, hueOf(agent, isLight));
    }
    const focusAgent = this.hoveredAgent || this.selectedAgent;
    const focusAcct = this.hoveredAcct || this.selectedAcct;
    const hovering = Boolean(focusAgent || focusAcct);
    const wires = this.offline ? [] : this.stageWires();
    const activeWires = wires.filter((/** @type {any} */ w) => w.live || this.shakes.has(w.key));
    const out = {
      sig, isLight, wires, activeWires, liveAgents, liveSeats,
      focusAgent, focusAcct, hovering,
      hasLive: liveAgents.size > 0 && !hovering,
    };
    this._stageDerived = out;
    return out;
  },

  /**
   * Wire list for the current render pass. In stream mode this also advances
   * the entrance/exit bookkeeping exactly once per frame: the static and the
   * animation layer render in the same notify and share one list, and the
   * `moving` subset (live, shaking or still fading out) is all the animation
   * layer ever walks.
   * @param {number} now
   * @param {string} focusAgent
   * @param {string} focusAcct
   * @param {any} [t] pre-fetched theme object
   * @param {any} [preDerived] pre-computed stageDerived() result for this frame
   */
  stageWiresForRender(now, focusAgent, focusAcct, t, preDerived) {
    const derived = preDerived || this.stageDerived(t);
    const hit = this._stageWires;
    if (hit && hit.derived === derived && hit.now === now
      && hit.focusAgent === focusAgent && hit.focusAcct === focusAcct) return hit;
    const isStreamLive = this.stageStyle === "stream" && !this.offline && !this.demo;
    const list = isStreamLive
      ? this.syncStageWireAnimations(derived.wires, now, focusAgent, focusAcct)
      : derived.wires;
    const moving = isStreamLive
      ? list.filter((/** @type {any} */ w) => w.live || w.exiting || this.shakes.has(w.key))
      : derived.activeWires;
    const out = { derived, now, focusAgent, focusAcct, list, moving };
    this._stageWires = out;
    return out;
  },

  /**
   * Whether the animation layer draws this wire. Stream animates every moving
   * wire (live, shaking, or still fading out); the other styles animate only
   * the focused wire, exactly like the original `wireActive` split. A wire the
   * animation layer does not own is a static track drawn by StageView.
   * @param {any} w
   * @param {boolean} shaking
   * @param {boolean} matched
   * @param {boolean} hovering
   */
  wireAnimOwned(w, shaking, matched, hovering) {
    if (!(w.live || shaking || w.exiting)) return false;
    if (this.stageStyle === "stream") return true;
    return !hovering || matched;
  },

  /**
   * Dynamic animation layer: the glow/core tracks, tapered filaments, head
   * cores, arrival ripples and magpie shuttles of every moving wire. No text,
   * no pills, no icons and no flex layout, so a 30 FPS frame repaints this
   * layer alone while the static pills stay untouched in StageView.
   */
  /**
   * A tapered luminous filament: one closed fill polygon sampled along
   * `poly` from sTail to sHead. The half-width opens smoothly from a 0px tip
   * at the tail (t^power) to maxHalfW at the head, which carries a small
   * rounded nose. The vertices are collected first as [x, y] tuples and
   * handed to
   * PathBuilder.add_polygon() as one closed polygon — a single FFI build per
   * filament — with a move_to/line_to/close fallback for hosts whose
   * PathBuilder has no add_polygon yet.
   * @param {any} poly
   * @param {number} sTail
   * @param {number} sHead
   * @param {number} maxHalfW
   * @param {number} power
   * @param {number} steps
   */
  taperedRibbonPath(poly, sTail, sHead, maxHalfW, power, steps) {
    if (!poly || !Number.isFinite(sTail) || !Number.isFinite(sHead) || !Number.isFinite(maxHalfW) || maxHalfW <= 0) return null;
    if (sHead - sTail < 2) return null;
    const n = Math.max(2, Math.round(steps));
    /** @param {number} s */
    const tangent = (s) => {
      const ahead = this.pointAt(poly, Math.min(poly.L, s + 1.5));
      const behind = this.pointAt(poly, Math.max(0, s - 1.5));
      const dx = ahead.x - behind.x, dy = ahead.y - behind.y;
      const dl = Math.hypot(dx, dy) || 1;
      return [dx / dl, dy / dl];
    };
    /** @type {[number, number][]} */
    const left = [], right = [];
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const s = sTail + (sHead - sTail) * t;
      const pt = this.pointAt(poly, s);
      const [tx, ty] = tangent(s);
      const hw = maxHalfW * Math.pow(t, power);
      const lx = pt.x - ty * hw, ly = pt.y + tx * hw;
      const rx = pt.x + ty * hw, ry = pt.y - tx * hw;
      if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(rx) || !Number.isFinite(ry)) return null;
      left.push([lx, ly]);
      right.push([rx, ry]);
    }
    // The head's rounded nose: a half-turn around the head point, from the
    // left edge through the tangent direction to the right edge.
    const hp = this.pointAt(poly, sHead);
    const [htx, hty] = tangent(sHead);
    if (!Number.isFinite(hp.x) || !Number.isFinite(hp.y) || !Number.isFinite(htx) || !Number.isFinite(hty)) return null;
    // One closed polygon as [x, y] tuples — the exact shape the host's
    // PathBuilder.add_polygon(points, closed) expects: left[0..n], the two
    // nose points, then right[n..1].
    /** @type {[number, number][]} */
    const pts = [left[0]];
    for (let k = 1; k <= n; k++) pts.push(left[k]);
    for (const th of [Math.PI / 3, (2 * Math.PI) / 3]) {
      const cc = Math.cos(th), ss = Math.sin(th);
      const nx = hp.x + (-hty * cc + htx * ss) * maxHalfW;
      const ny = hp.y + (htx * cc + hty * ss) * maxHalfW;
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
      pts.push([nx, ny]);
    }
    // Stop at k = 1: right[0] coincides with left[0] (hw = 0 at t = 0), so
    // the closing edge returns cleanly to left[0] without emitting a
    // zero-length edge.
    for (let k = n; k >= 1; k--) pts.push(right[k]);
    const pb = PathBuilder.fill();
    if (typeof pb.add_polygon === "function") return pb.add_polygon(pts, true).build();
    // Hosts without add_polygon draw the same closed polygon edge by edge.
    let sb = pb.move_to(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) sb = sb.line_to(pts[i][0], pts[i][1]);
    return sb.close().build();
  },

  renderStageAnimChildren({ t, pal, g, hasLive, hovering, focusAgent, focusAcct, animNow, now, derived }) {
    /** @type {import("gpui-kit").Element[]} */
    const children = [];
    if (this.offline) return children;
    const wirePass = this.stageWiresForRender(now, focusAgent, focusAcct, t, derived);
    const orderedWires = wirePass.moving;
    const wireDerived = wirePass.derived;
    const isStream = this.stageStyle === "stream";
    const isMagpie = this.stageStyle === "magpie";
    if (isStream || isMagpie) {
      let needsSync = this._wirePhase.size !== orderedWires.length;
      if (!needsSync) {
        for (let i = 0; i < orderedWires.length; i++) {
          const w = orderedWires[i];
          if (!this._wirePhase.has(`${w.agent}\u0000${w.key}`)) { needsSync = true; break; }
        }
      }
      if (needsSync) {
        const livePhaseKeys = new Set();
        for (let i = 0; i < orderedWires.length; i++) {
          const w = orderedWires[i];
          const key = `${w.agent}\u0000${w.key}`;
          livePhaseKeys.add(key);
          if (!this._wirePhase.has(key)) this._wirePhase.set(key, this._wirePhaseCursor++);
        }
        for (const key of this._wirePhase.keys()) {
          if (!livePhaseKeys.has(key)) this._wirePhase.delete(key);
        }
      }
    }
    let magpieCount = 0;
    // High-concurrency downgrade for Micro Sparks: the more wires carry
    // particles at once, the fewer sparks each one gets. Only wires that
    // actually move (live or shaking) count — a lifted history wire is static.
    // Stream-only: no other style reads sparkCap, so outside stream the
    // filter walk over the moving wires is skipped entirely.
    let activeStreamCount = 0;
    if (isStream) {
      for (let i = 0; i < orderedWires.length; i++) {
        const w = orderedWires[i];
        if (w.live || w.exiting || this.shakes.has(w.key)) activeStreamCount++;
      }
    }
    const sparkCap = isStream
      ? (activeStreamCount > 8 ? 1 : activeStreamCount > 4 ? 2 : 3)
      : 0;
    /** @type {import("gpui-kit").Element[] | null} */
    const birds = isMagpie ? [] : null;

    /**
     * @param {any} c
     * @param {number} width
     */
    const makeCurve = (c, width) => {
      const cache = this._curveCache;
      const key = cache ? `${c.x0.toFixed(1)},${c.y0.toFixed(1)},${c.x3.toFixed(1)},${c.y3.toFixed(1)},${width}` : "";
      if (cache) {
        const hit = cache.get(key);
        if (hit) return hit;
      }
      const pb = PathBuilder.stroke(width).move_to(c.x0, c.y0);
      const path = (Math.abs(c.y3 - c.y0) < 1
        ? pb.line_to(c.x3, c.y3)
        : pb.cubic_bezier_to(c.x3, c.y3, c.mx, c.y0, c.mx, c.y3)
      ).build();
      if (cache) cache.put(key, path);
      return path;
    };

    // Per-active-wire geometry bundle: the curve, its flattened polyline and
    // the glow/core stroke paths. A hot frame serves every owned wire from
    // this map — no agentIndex/acctIndex/curveBetween/tessellation, no
    // toFixed cache-key building — and rebuilds wholesale only when the
    // geometry (W/H/agent column/pill column/style) or the wire membership
    // moves. Rows reference the shared _flatCache/_curveCache objects plus
    // one small curve struct, so the incremental memory is one struct per
    // wire (at most MAX_AGENTS x MAX_ACCOUNTS rows, well under 8 KB).
    const glowW = this.stageStyle === "stream" ? 3.0 : 3.5;
    const needPoly = this.stageStyle !== "minimal";
    const geoSig = `${g.W}|${g.H}|${g.agentW}|${g.acctLayout.ax}|${g.acctLayout.sx}|${this.stageStyle}`;
    // Row indices derive from the agents/accounts arrays, so a topology shift
    // that keeps W/H and the wire membership identical (a static row removed
    // above an active wire) must still drop the bundle: bind it to the array
    // identities, their lengths and the topology revision as well.
    const topoRev = this._topoRev || 0;
    let wireGeo = this._wireGeoCache;
    if (!wireGeo || wireGeo.sig !== geoSig
      || wireGeo.topoRev !== topoRev
      || wireGeo.agents !== this.agents
      || wireGeo.accounts !== this.accounts
      || wireGeo.agentsN !== this.agents.length
      || wireGeo.accountsN !== this.accounts.length) {
      wireGeo = this._wireGeoCache = {
        sig: geoSig, topoRev,
        agents: this.agents, accounts: this.accounts,
        agentsN: this.agents.length, accountsN: this.accounts.length,
        setSig: null, derivedRef: null, rows: new Map(),
      };
    }
    if (wireGeo.setSig === null || isStream || wireGeo.derivedRef !== wireDerived) {
      const setSig = orderedWires.map((/** @type {any} */ w) => `${w.agent}\u0001${w.key}`).sort().join("\u0002");
      if (wireGeo.setSig !== setSig) {
        wireGeo.setSig = setSig;
        wireGeo.rows = new Map();
      }
      wireGeo.derivedRef = wireDerived;
    }

    for (const w of orderedWires) {
      const shaking = this.shakes.has(w.key);
      const pk = `${w.agent}\u0000${w.key}`;
      const entry = !this.demo && isStream ? this._wireAnim.get(pk) : null;
      if (!w.live && !shaking && !w.exiting && entry?.exitSettled) continue;
      const matched = Boolean((focusAgent && w.agent === focusAgent) || (focusAcct && w.key === focusAcct));
      if (!this.wireAnimOwned(w, shaking, matched, hovering)) continue;
      let row = wireGeo.rows.get(pk);
      if (!row) {
        const fresh = this.curveBetween(this.agentIndex(w.agent), this.acctIndex(w.key), g);
        if (!fresh) continue;
        row = {
          c: fresh,
          poly: needPoly ? this.flatSegCached(fresh.seg) : null,
          glowPath: makeCurve(fresh, glowW),
          corePath: null,
          coreW: -1,
        };
        wireGeo.rows.set(pk, row);
      }
      const c = row.c;
      const color = shaking ? pal.err : hueOf(w.agent, pal.light);
      const dimFactor = hovering ? (matched ? 1 : 0.16) : (hasLive && !w.live && !shaking && !w.exiting ? 0.35 : 1);
      if (entry?.birthAt > 0 && now < entry.birthAt) { entry.birthAt = 0; entry.originAt = 0; }
      const enterK = entry?.birthAt > 0 && now >= entry.birthAt && now - entry.birthAt < WIRE_ENTER_MS
        ? 1 - Math.pow(1 - (now - entry.birthAt) / WIRE_ENTER_MS, 3) : 1;
      const exitK = w.exiting && entry?.exitAt > 0 ? Math.pow(1 - (now - entry.exitAt) / WIRE_EXIT_MS, 2) : 1;
      const wireFade = enterK * exitK;
      const strokeW = matched ? 2 : (w.live ? 1.5 : 1.25);
      // The bundle's stroke paths: the glow at the style's fixed width, the
      // core at the wire's own (stream's hairline is a constant 1.0; the
      // other styles brighten a matched track to 2). A width change rebuilds
      // only this wire's core path — every other wire keeps its cached one.
      const coreW = this.stageStyle === "stream" ? 1.0 : strokeW;
      if (row.coreW !== coreW) {
        row.corePath = makeCurve(c, coreW);
        row.coreW = coreW;
      }
      const glowPath = row.glowPath;
      const corePath = row.corePath;

      if (this.stageStyle === "stream") {
        /** @param {number} a */
        const dim = (a) => a * dimFactor * wireFade;
        // Static underglow: a restrained base halo painted once. The old
        // GPUI .loop("opacity") breathing is gone — with the JS frame loop
        // driving sparks, a second animated layer would double-animate.
        children.push(div().id(`wire-glow-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
          .child(window.paint_path(glowPath, rgba(color, dim(0.055))).absolute().left(0).top(0).size_full()));

        // The hairline track: active and plain lines sit at dim(0.24); a
        // historical wire the focus lifts brightens to dim(0.55).
        const coreAlpha = !w.live && !shaking && !w.exiting && matched ? 0.55 : 0.24;
        children.push(div().id(`wire-core-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
          .child(window.paint_path(corePath, rgba(color, dim(coreAlpha))).absolute().left(0).top(0).size_full()));

        // Micro Sparks ride only a wire that is actually moving (live or
        // shaking): one tapered filament per spark, a soft head glow and a
        // high-contrast head core. A static historical line keeps its lit
        // track and endpoints alone — no dynamic particles for it.
        if (w.live || shaking || w.exiting) {
          const poly = row.poly;
          if (poly && poly.L > 12) {
            const idx = this._wirePhase.get(pk) ?? 0;
            const period = 3200;
            const baseSparks = shaking ? 2 : w.stage === "streaming" ? 3 : w.stage === "thinking" ? 2 : 1;
            const nSparks = Math.min(baseSparks, sparkCap);
            for (let s_i = 0; s_i < nSparks; s_i++) {
              const phase = entry?.originAt > 0
                ? (animNow - entry.originAt) + s_i * (period / nSparks)
                : animNow + idx * 820 + s_i * (period / nSparks);
              const u = (((phase % period) + period) % period) / period;
              if (u < 0.84) {
                const p = easeIO3(u / 0.84);
                const headS = p * poly.L;
                const tailLen = s_i === 0 ? Math.min(28, poly.L * 0.34) : Math.min(18, poly.L * 0.22);
                const tailS = Math.max(0, headS - tailLen);
                const env = Math.min(1, Math.sin(Math.PI * p) * 3.0);
                const inten = s_i === 0 ? 1.0 : s_i === 1 ? 0.72 : 0.52;
                const op = env * inten;
                if (op > 0.02 && headS > tailS + 0.6) {
                  // One tapered filament per spark: a single closed fill, the
                  // zero-width tip at the tail opening to the rounded nose.
                  const ribbonPath = this.taperedRibbonPath(poly, tailS, headS, s_i === 0 ? 1.35 : 0.95, 1.8, 10);
                  if (ribbonPath) {
                    children.push(window.paint_path(ribbonPath, rgba(color, dim(0.65 * op)))
                      .absolute().left(0).top(0).size_full());
                  }
                  const hp = this.pointAt(poly, headS);
                  // Soft head glow: the primary spark carries the bigger one.
                  const glowD = s_i === 0 ? 8.4 : 6.0;
                  children.push(div().absolute().left(hp.x - glowD / 2).top(hp.y - glowD / 2)
                    .size(glowD).rounded(glowD / 2)
                    .bg(rgba(color, dim(0.20 * op))));
                  // High-contrast head core: a colored outer core and a white
                  // inner one. The light theme trades size for brightness so
                  // the white kernel stays readable on a pale canvas.
                  if (pal.light) {
                    children.push(div().absolute().left(hp.x - 1.9).top(hp.y - 1.9).size(3.8).rounded(2.8)
                      .bg(rgba(color, dim(0.78 * op))));
                    children.push(div().absolute().left(hp.x - 0.9).top(hp.y - 0.9).size(1.8).rounded(1.4)
                      .bg(rgba("#ffffff", dim(0.92 * op))));
                  } else {
                    children.push(div().absolute().left(hp.x - 2.1).top(hp.y - 2.1).size(4.2).rounded(3.2)
                      .bg(rgba(color, dim(0.35 * op))));
                    children.push(div().absolute().left(hp.x - 1.2).top(hp.y - 1.2).size(2.4).rounded(1.8)
                      .bg(rgba("#ffffff", dim(0.95 * op))));
                  }
                }
              }
              // The arrival ripple, primary particle only, from u = 0.76 on:
              // it grows from 4.4px and fades to exactly zero at u -> 1, so
              // nothing snaps when the cycle wraps. It overlaps the last of
              // the travel window while the head is still approaching.
              if (s_i === 0 && u >= 0.76) {
                const rt = (u - 0.76) / 0.24;
                const re = 1 - Math.pow(1 - rt, 3);
                const rAlpha = dim(Math.pow(1 - rt, 2) * 0.45);
                const rSize = 4.4 + re * 10.0;
                children.push(div().absolute().left(c.x3 - rSize / 2).top(c.y3 - rSize / 2)
                  .size(rSize).rounded(rSize / 2).border(1)
                  .border_color(rgba(color, rAlpha)));
              }
            }
          }
        }
      } else {
        const allowNativeLoop = this.stageStyle !== "magpie" && this.isPanelVisible() && this.isWindowActive();
        // Off the native loop the glow/core alpha rides in the painted colour
        // (rgba), not in a per-wire .opacity() layer: one fewer GPUI offscreen
        // layer per wire per frame, at the identical final alpha.
        children.push(div().id(`wire-glow-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
          .when(allowNativeLoop, el => el.loop("opacity", { from: 0.08, to: 0.20, period: 1400 }))
          .child(window.paint_path(glowPath, allowNativeLoop ? color : rgba(color, 0.14)).absolute().left(0).top(0).size_full()));

        children.push(div().id(`wire-core-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
          .when(allowNativeLoop, el => el.loop("opacity", { from: 0.58, to: 0.92, period: 1400 }))
          .child(window.paint_path(corePath, allowNativeLoop ? color : rgba(color, 0.78)).absolute().left(0).top(0).size_full()));

        if (this.stageStyle === "magpie") {
          const poly = row.poly;
          if (poly && poly.L > 12) {
            const idx = this._wirePhase.get(pk) ?? 0;
            const magpieSlot = magpieCount++;
            // Non-negative modulo on both clocks: a rolled-back wall clock
            // never feeds a negative phase into easeIO/pointAt.
            const u = ((((animNow + idx * 1180) % MAGPIE_SHUTTLE_MS) + MAGPIE_SHUTTLE_MS) % MAGPIE_SHUTTLE_MS) / MAGPIE_SHUTTLE_MS;
            const goingLeft = u >= 0.5;
            const p = easeIO(goingLeft ? (u - 0.5) * 2 : u * 2);
            const edge = Math.min(4, poly.L * 0.10);
            const dist = goingLeft
              ? (poly.L - edge - p * (poly.L - 2 * edge))
              : (edge + p * (poly.L - 2 * edge));
            const pt = this.pointAt(poly, dist);
            const bob = Math.sin(animNow / 115 + idx * 2.1) * 1.1;
            const op = Math.min(1, Math.sin(Math.PI * p) * 3.2);
            if (op > 0.02) {
              // The dot flies the whole way; the bird rides only the first
              // MAGPIE_ALOFT_MAX wires (upstream ALOFT = 8) — past the sky
              // capacity the dots keep shuttling with no bird stacked on top.
              const flapU = (((animNow % MAGPIE_FLAP_MS) + MAGPIE_FLAP_MS) % MAGPIE_FLAP_MS) / MAGPIE_FLAP_MS;
              const flapFrame = Math.min(3, Math.floor(flapU * 4));
              const flier = (goingLeft ? FLIER_PATHS_L : FLIER_PATHS_R)[flapFrame];
              // Beak anchor in render pixels: (34.9, 18.7) right / (1.1,
              // 18.7) left of the 36x32 viewBox, drawn at 27 x 24 — pinned
              // exactly to the request dot at (pt.x, pt.y + bob).
              const birdLeft = pt.x - (goingLeft ? FLYER_BEAK_X_L : FLYER_BEAK_X_R);
              const birdTop = pt.y + bob - FLYER_BEAK_Y;
              birds.push(div().absolute().left(pt.x - 3.5).top(pt.y - 3.5).size(7).rounded(3.5)
                .bg(rgba(color, 0.28 * op)));
              birds.push(div().absolute().left(pt.x - 1.75).top(pt.y - 1.75).size(3.5).rounded(1.75)
                .bg(rgba(color, 0.95 * op)));
              if (magpieSlot < MAGPIE_ALOFT_MAX) {
                birds.push(svg(flier).absolute().left(birdLeft).top(birdTop).w(FLYER_W).h(FLYER_H)
                  .text_color(rgba(t.foreground, 0.92 * op)));
              }
            }
          }
        }
      }
    }
    if (birds) for (let i = 0; i < birds.length; i++) children.push(birds[i]);
    return children;
  },

  /**
   * Static and low-frequency interaction layer: the empty placeholder, the
   * silent (non-moving) wire tracks, the port dots, and the agent/account
   * pills with their icons, tier pips, hover/click handlers and opacity
   * transitions. StageView repaints this layer only when topology, focus,
   * shakes or a pill dim transition actually move.
   */
  renderStageStaticChildren({ t, pal, sf, g, liveAgents, liveSeats, hasLive, hovering, focusAgent, focusAcct, now, derived }) {
    /** @type {import("gpui-kit").Element[]} */
    const children = [];
    if (!this.offline && this.agents.length === 0 && this.accounts.length === 0) {
      children.push(div().id("stage-empty").absolute().inset_0().flex().items_center().justify_center()
        .text_size(10.5).text_color(t.dim).opacity(0.7)
        .child("Waiting for routed requests\u2026"));
    }
    const orderedWires = this.offline ? [] : this.stageWiresForRender(now, focusAgent, focusAcct, t, derived).list;
    const idlePillOp = this.idlePillOpacity(hasLive, now, liveAgents, liveSeats);
    const d = this._stageDim;
    const pillOpacity = (id, exempt, starts) => !this.demo && this.stageStyle !== "minimal" && exempt.has(id)
      ? this.stageExemptOpacity(starts.get(id) ?? d.exemptFrom ?? 1, now) : idlePillOp;
    const portDots = new Map();

    /**
     * @param {any} c
     * @param {number} width
     */
    const makeCurve = (c, width) => {
      const cache = this._curveCache;
      const key = cache ? `${c.x0.toFixed(1)},${c.y0.toFixed(1)},${c.x3.toFixed(1)},${c.y3.toFixed(1)},${width}` : "";
      if (cache) {
        const hit = cache.get(key);
        if (hit) return hit;
      }
      const pb = PathBuilder.stroke(width).move_to(c.x0, c.y0);
      const path = (Math.abs(c.y3 - c.y0) < 1
        ? pb.line_to(c.x3, c.y3)
        : pb.cubic_bezier_to(c.x3, c.y3, c.mx, c.y0, c.mx, c.y3)
      ).build();
      if (cache) cache.put(key, path);
      return path;
    };

    for (const w of orderedWires) {
      const shaking = this.shakes.has(w.key);
      const entry = !this.demo && this.stageStyle === "stream" ? this._wireAnim.get(`${w.agent}\u0000${w.key}`) : null;
      if (!w.live && !shaking && !w.exiting && entry?.exitSettled) continue;
      const matched = Boolean((focusAgent && w.agent === focusAgent) || (focusAcct && w.key === focusAcct));
      const c = this.curveBetween(this.agentIndex(w.agent), this.acctIndex(w.key), g);
      if (!c) continue;
      const color = shaking ? pal.err : hueOf(w.agent, pal.light);
      const dimFactor = hovering ? (matched ? 1 : 0.16) : (hasLive && !w.live && !shaking && !w.exiting ? 0.35 : 1);
      if (entry?.birthAt > 0 && now < entry.birthAt) { entry.birthAt = 0; entry.originAt = 0; }
      const enterK = entry?.birthAt > 0 && now >= entry.birthAt && now - entry.birthAt < WIRE_ENTER_MS
        ? 1 - Math.pow(1 - (now - entry.birthAt) / WIRE_ENTER_MS, 3) : 1;
      const exitK = w.exiting && entry?.exitAt > 0 ? Math.pow(1 - (now - entry.exitAt) / WIRE_EXIT_MS, 2) : 1;
      const wireFade = enterK * exitK;
      const strokeW = matched ? 2 : (w.live ? 1.5 : 1.25);
      const wireActive = this.stageStyle === "stream"
        || (w.live || shaking) && (!hovering || matched);
      // A moving wire's track is painted by the animation layer; the port dots
      // it lights still belong here, merged over every wire exactly as before.
      const animOwned = this.wireAnimOwned(w, shaking, matched, hovering);

      if (!animOwned) {
        if (wireActive) {
          // Stream keeps every wire's underglow and hairline track: for a
          // historical wire these are a constant-alpha static track.
          /** @param {number} a */
          const dim = (a) => a * dimFactor * wireFade;
          const glowPath = makeCurve(c, 3.0);
          children.push(div().id(`wire-glow-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
            .child(window.paint_path(glowPath, rgba(color, dim(0.055))).absolute().left(0).top(0).size_full()));

          const coreAlpha = !w.live && !shaking && !w.exiting && matched ? 0.55 : 0.24;
          const corePath = makeCurve(c, 1.0);
          children.push(div().id(`wire-core-${w.agent}-${w.key}`).absolute().left(0).top(0).size_full()
            .child(window.paint_path(corePath, rgba(color, dim(coreAlpha))).absolute().left(0).top(0).size_full()));
        } else {
          const corePath = makeCurve(c, strokeW);
          const baseOp = w.live ? 0.78 * dimFactor : (matched ? 0.62 : 0.32 * dimFactor);
          children.push(window.paint_path(corePath, color).absolute().left(0).top(0).size_full()
            .opacity(baseOp));
        }
      }

      const portActive = this.stageStyle === "stream"
        ? (w.live || shaking || w.exiting) && (!hovering || matched)
        : wireActive;
      const portOp = (w.live || w.exiting ? 0.95 * dimFactor : (matched ? 0.75 : 0.45 * dimFactor)) * wireFade;
      const p0Key = `a:${w.agent}`;
      const p1Key = `s:${w.key}`;
      const cur0 = portDots.get(p0Key);
      if (!cur0 || portOp > cur0.op || (portActive && (this.stageStyle !== "stream" || !cur0.live))) {
        portDots.set(p0Key, { key: p0Key, x: c.x0, y: c.y0, color, op: portOp, fade: wireFade, live: Boolean(cur0?.live || portActive) });
      }
      const cur1 = portDots.get(p1Key);
      if (!cur1 || portOp > cur1.op || (portActive && (this.stageStyle !== "stream" || !cur1.live))) {
        portDots.set(p1Key, { key: p1Key, x: c.x3, y: c.y3, color, op: portOp, fade: wireFade, live: Boolean(cur1?.live || portActive) });
      }
    }

    for (const p of portDots.values()) {
      if (p.live && this.stageStyle === "stream") {
        // Stream keeps its live ports static — no second breathing loop on
        // top of the wire animation: a 4px solid dot inside a soft halo.
        children.push(div().absolute().left(p.x - 3.5).top(p.y - 3.5).size(7).rounded(3.5)
          .bg(rgba(p.color, 0.14 * p.op)));
        children.push(div().id(`port-live-${p.key}`).absolute().left(p.x - 2).top(p.y - 2).size(4).rounded(2)
          .bg(p.fade < 0.999 ? rgba(p.color, p.fade) : p.color));
      } else if (p.live) {
        const allowPortLoop = this.stageStyle !== "magpie" && this.isPanelVisible() && this.isWindowActive();
        children.push(div().id(`port-live-${p.key}`).absolute().left(p.x - 2).top(p.y - 2).size(4).rounded(2)
          .bg(p.color)
          .when(allowPortLoop, el => el.loop("opacity", { from: 0.55, to: 1.0, period: 1100 })));
      } else {
        children.push(div().absolute().left(p.x - 1.75).top(p.y - 1.75).size(3.5).rounded(2)
          .bg(p.color).opacity(p.op));
      }
    }

    /** @param {any} key */
    const shake = (key) => {
      const t0 = this.shakes.get(key);
      if (t0 === undefined) return 0;
      // A clock stepped back leaves t0 ahead of now: never extrapolate to a huge offset.
      const p = Math.max(0, (now - t0) / 450);
      return p < .2 ? -5 * p / .2 : p < .4 ? -5 + 9 * (p - .2) / .2 : p < .6 ? 4 - 6 * (p - .4) / .2 : p < .8 ? -2 + 3 * (p - .6) / .2 : 1 - (p - .8) / .2;
    };

    const pillCli = this.cliControlState();
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i], b = g.agent(i);
      const on = liveAgents.has(a.id), ticked = this.ticks.has(a.id);
      const pillOp = pillOpacity(a.id, d.exemptAgents, d.exemptAgentFrom);
      const hovered = this.hoveredAgent === a.id;
      const selected = this.selectedAgent === a.id;
      const cliAgent = resolveCliAgent(a.id);
      const canCli = Boolean(cliAgent && pillCli.writable);
      const iconName = resolveIconName(a.id, this.providerIcons);
      // The stored hue stays theme-neutral; a light theme draws the darkened
      // PALETTE_LIGHT companion, so pills, icons and generic dots switch live
      // under the same theme check the hover card and request row use.
      const aCol = hueOf(a.id, isLightTheme(t));
      const leading = iconName !== "generic"
        ? div().id(`agent-icon-${a.id}`).size(13).flex_none().flex().items_center().justify_center()
            .rounded(3).overflow_hidden()
            .child(iconNamed(iconName, 13, aCol))
        : div().id(`agent-icon-${a.id}`).size(13).flex_none().flex().items_center().justify_center()
            .child(div().size(6).rounded(3).bg(aCol));
      const showCliHint = hovered && canCli;
      const labelTxt = showCliHint
        ? this.fitText(agentLabel(a.id), 11, Math.max(12, g.agentW - AGENT_CHROME - AGENT_MENU_BTN_RESERVE), true)
        : (g.agentTxts?.[i] ?? this.fitText(agentLabel(a.id), 11, Math.max(12, g.agentW - AGENT_CHROME), true));
      children.push(h_flex().id(`agent-pill-${a.id}`).absolute().left(b.x1 + shake(a.id)).top(b.cy - 13).w(g.agentW).h(26)
        .items_center().gap(4).px(5).rounded(7).overflow_hidden().cursor_pointer()
        .bg(selected ? t.selected : on ? rgba(aCol, 0.08) : hovered ? t.raised : sf.stagePillBg)
        .border(1).border_color(selected ? t.accent : on ? rgba(aCol, 0.85) : hovered ? t.selected : t.border)
        .when(!on && pillOp < 0.999 && !hovered && !selected, el => el.opacity(pillOp))
        .on_hover((isOn, cx2) => {
          const prev = this.hoveredAgent;
          if (isOn) {
            this.hoveredAgent = a.id;
            if (canCli && (prev !== a.id || !this._agentPrefetchTimer)) {
              this.scheduleAgentMenuPrefetch?.(a.id, this.rootCx() || cx2);
            }
          } else {
            if (prev === a.id) this.hoveredAgent = null;
            if (!this.hoveredAgent) this.cancelAgentMenuPrefetch?.();
          }
          if (prev !== this.hoveredAgent) {
            // No frame loop for a focus alone: the immediate repaint below
            // lights the matched track, and static history never needs frames.
            this.notifyRootAndStage(cx2, Boolean(this._stageEntity));
          }
        })
        .when(canCli, el => el.on_mouse_down("right", (_e, cx2) => {
          cx2.stop_propagation();
          this.spawnAction(this._rootCx || this._pollCx || this._asyncCx || cx2, (/** @type {any} */ cx3) => this.openAgentMenu(a.id, i, cx3));
        }))
        .on_click((_, cx2) => {
          const next = selected ? null : a.id;
          this.selectedAgent = next;
          this.selectedAcct = null;
          this.selectedSource = null;
          this.selectedTag = null;
          this.selectedTagMeta = null;
          this.notifyAll(cx2, Boolean(this._stageEntity));
        })
        .child(leading)
        .child(div().flex_1().min_w(0).overflow_hidden().whitespace_nowrap()
          .text_size(11).font_semibold()
          .text_color(ticked ? t.accent : (on || hovered || selected) ? t.foreground : t.muted)
          .child(labelTxt))
        .when(showCliHint, el => el.child(div().id(`agent-menu-btn-${a.id}`).flex_none().h(18).px(3).rounded(3)
          .bg((selected && t.selected) ? t.selected : sf.chipBg)
          .flex().items_center().justify_center().text_size(10).text_color(t.foreground)
          .cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Quick switch model / effort")
          .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
          .on_click((_, cx2) => {
            cx2.stop_propagation();
            this.spawnAction(this._rootCx || this._pollCx || this._asyncCx || cx2, (/** @type {any} */ cx3) => this.openAgentMenu(a.id, i, cx3));
          })
          .child("⋯"))));
    }

    const {
      BORDER, PAD_X, SEP_GAP, SEP_W, DIVIDER_W,
      acctW: pillW, rows: acctRows,
    } = g.acctLayout;

    for (let j = 0; j < acctRows.length; j++) {
      const spec = acctRows[j];
      const a = spec.a;
      const b = g.acct(j);
      const hot = liveSeats.get(a.key);
      const pillOp = pillOpacity(a.key, d.exemptSeats, d.exemptSeatFrom);
      const hovered = this.hoveredAcct === a.key;
      const selected = this.selectedAcct === a.key;
      const errShake = this.shakes.has(a.key);
      const hotColor = errShake ? pal.err : hot;

      const { rowNameMax, nameTxt, modelTxt } = spec;

      const pillBg = selected ? t.selected : hot ? rgba(hotColor, 0.07) : hovered ? t.raised : sf.stagePillBg;
      const dimmedPill = !hot && pillOp < 0.999 && !hovered && !selected;
      children.push(h_flex().id(`acct-pill-${a.key}`).absolute().left(b.x1 + shake(a.key)).top(b.cy - 13)
        .w(pillW).h(26).overflow_hidden()
        .items_center().px(PAD_X).rounded(7).cursor_pointer()
        .bg(pillBg)
        .border(1)
        .border_color(errShake ? pal.err : selected ? t.accent : hot ? rgba(hot, 0.75) : hovered ? t.selected : t.border)
        .when(dimmedPill, el => el.opacity(pillOp))
        .on_hover((isOn, cx2) => {
          const prev = this.hoveredAcct;
          if (isOn) this.hoveredAcct = a.key;
          else if (prev === a.key) this.hoveredAcct = null;
          if (prev !== this.hoveredAcct) {
            // No frame loop for a focus alone: static history repaints once.
            this.notifyRootAndStage(cx2, Boolean(this._stageEntity));
          }
        })
        .on_click((_, cx2) => {
          const next = selected ? null : a.key;
          this.selectedAcct = next;
          this.selectedAgent = null;
          this.selectedSource = null;
          this.selectedTag = null;
          this.selectedTagMeta = null;
          this.notifyAll(cx2, Boolean(this._stageEntity));
        })
        .when(Boolean(nameTxt), el => el
          .child(div().text_size(11).font_semibold().flex_none().min_w(0).max_w(rowNameMax)
            .truncate()
            .text_color((hot || hovered || selected) ? t.foreground : t.muted)
            .child(nameTxt)))
        .when(Boolean(nameTxt && modelTxt), el => el
          .child(div().mx(SEP_GAP).w(SEP_W).h(10).flex_none()
            .bg(hot ? rgba(hotColor, 0.35) : t.border)))
        .when(Boolean(modelTxt), el => el
          .child(div().text_size(9.5).text_color(t.dim).flex_1().min_w(0)
            .truncate()
            .child(modelTxt))));

      // Clutter-free top-right corner tier pip: unmasked mode only, known/short tiers.
      // Border-notch label: a borderless card-colored mask straddles the pill's flat
      // top edge so the tier text reads as a notch cut out of the capsule, with 0px
      // internal width impact.
      const rawSeatPlan = !this.masked ? this.resolveSeatPlan(a) : "";
      const cornerSpec = rawSeatPlan ? planTierSpec(rawSeatPlan, pal.light) : null;
      if (cornerSpec && cornerSpec.corner && pillW >= 84) {
        // Integer-pixel row, right-anchored: h(10) straddles the cy-13 pill
        // top edge exactly 50/50 and stays inside the stage band even at the
        // tightest n=6 row gap.
        const pipTop = b.cy - 18;
        const pipRight = Math.round(g.W - (b.x1 + shake(a.key) + pillW) + 8);
        // When the pill's own background differs from the card mask, a lower
        // half strip in that color fills the notch's bottom 50% so the tier
        // text reads as a capsule split at the cap-letter midline.
        const needNotchFill = pillBg !== sf.cardBg;
        children.push(h_flex().id(`acct-plan-${a.key}`).absolute().right(pipRight).top(pipTop)
          .h(10).px(3).rounded(3).items_center().justify_center().overflow_hidden()
          .bg(/** @type {import("gpui-kit").Color} */ (sf.cardBg))
          .when(needNotchFill, el => el
            .child(div().absolute().left(0).right(0).bottom(0).h(5)
              .bg(/** @type {import("gpui-kit").Color} */ (pillBg))
              .when(dimmedPill, s => s.opacity(pillOp))))
          // The mask stays at full opacity so a dimmed pill edge never bleeds
          // through the text; the text child dims with its pill instead.
          // pt(0.5) cancels the Latin cap-letter descender gap so the visual
          // center of the caps lands on the 5.0px fill boundary (50% split).
          .child(div().relative().pt(0.5).text_size(6.5).line_height(1).whitespace_nowrap()
            .font_semibold()
            .text_color(/** @type {import("gpui-kit").Color} */ (cornerSpec.cornerColor || cornerSpec.color))
            .when(dimmedPill, el => el.opacity(pillOp))
            .child(cornerSpec.corner)));
      }
    }

    this._stageDim.prevLiveAgents = new Set(liveAgents);
    this._stageDim.prevLiveSeats = new Set(liveSeats.keys());
    // Never schedule host timers from inside render(): frame loop re-arming is
    // driven asynchronously by trace updates, interaction handlers, and heartbeat.
    return children;
  },

  /**
   * Inline fallback and backwards-compatible entry point: the same children
   * the two retained layers draw, in paint order — the animation layer first
   * (underneath) so the pills, icons and port dots always stay on top.
   */
  renderStageChildren(ctx) {
    return [...this.renderStageAnimChildren(ctx), ...this.renderStageStaticChildren(ctx)];
  },
};
