// Routing, live: magpie's Routing stage as a Herdr mod.
// A magpie carries each request from its agent through the gap between
// the columns to the account routing picked, lets it go while it answers,
// and another brings the answer back — the motion language of magpie's
// internal/gui/assets/plugins/routing (fly()/pose(), FLIER, .pkt), laid
// out for a narrow stage: no hub node, the bird flies the whole way.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { theme, settings, window as herdrWindow, checking, layout, props, appHome, readTextFile, writeTextFile } from "herdr";
// `window` here is gpui-shell's global window object (its paint_path is an
// element constructor), not herdr's window() — a function that only reports
// metadata. Importing the herdr one shadows the global and breaks render.

import {
  DEFAULT_BASE_URL, HEADER_GUTTER, HEADER_TOP,
  FRAME, MAGPIE_FRAME, BG_FRAME, VIS_POLL_MS, IDLE_VIS_MS, IDLE_VIS_HIDDEN_MS, FRAME_LOOP_MAX_MS,
  STAGE_STYLE_LABELS,
  LruMap, VersionedMap, VersionedIconMap, createLocalGateway,
  fmtCheckAgo, fmtUntilText, isModVisibleInLayout,
  agentLabel, FALLBACK_AGENT_KEY,
  hueOf, rgba, statusPalette, surfaceTokens, isLightTheme,
  normalizeSourceId, matchesRouteTag, formatRouteTagLabel,
  fmtTokValue, fmtMsValue, fmtElapsedValue, toksPerSValue, cacheHitValue, routeOrderKey,
  USAGE_PERIODS, USAGE_PERIOD_DISPLAY, fmtUsageTok, fmtUsageCost, fmtIntCommas, usageDayKey,
  redactDiagnosticText, redactDisplayText, nonLoopbackGatewayHost, nonLoopbackProviderHost,
  parseDirectGatewayUrl,
} from "./utils.js";
import { gatewayMethods } from "./gateway.js";
import { quotaMethods } from "./quota.js";
import { stageMethods, WIRE_ENTER_MS, WIRE_EXIT_MS, PILL_DIM_MS } from "./stage.js";
import { updaterMethods } from "./updater.js";
import { popoverMethods } from "./popovers.js";
import { requestMethods, gatewayRedactHosts } from "./requests.js";

/**
 * @typedef {Routing & Record<string, any>} RoutingInstance
 */

const PERF_NOW = (typeof performance === "object" && performance && typeof performance.now === "function")
  ? () => performance.now()
  : () => Date.now();

/** @type {Map<number, RoutingInstance>} */
const STAGE_HOSTS = new Map();
/** @type {Map<number, RoutingInstance>} */
const STAGE_ANIM_HOSTS = new Map();
/** @type {Map<number, RoutingInstance>} */
const REQUESTS_HOSTS = new Map();
let nextStageHostId = 1;

/** Retained nested view so 30 FPS stage animations do not rebuild Quota/Requests rows. */
class StageView extends View {
  /** @param {any} initProps */
  init(initProps) {
    this.hostId = Number(initProps?.hostId || 0);
    this.bare = Boolean(initProps?.bare);
  }

  /** @param {any} nextProps */
  update(nextProps) {
    if (nextProps?.hostId != null) this.hostId = Number(nextProps.hostId);
    if (typeof nextProps?.bare === "boolean") this.bare = nextProps.bare;
  }

  render() {
    const host = STAGE_HOSTS.get(this.hostId);
    if (!host || host._closed || host.offline) return div().relative().size_full();
    try {
      const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
      const pal = statusPalette(t);
      const bare = host.isBare();
      const sf = surfaceTokens(t, bare);
      const g = host.geometry();
      const now = Date.now();
      const animNow = host.demo ? 620 : now;
      const derived = host.stageDerived(t);
      const state = host.stageRenderState(t, derived);
      // With a live animation layer the stage draws only the static children;
      // the moving filaments live in StageAnimView underneath. Without it (or
      // after it was released) this view falls back to the merged children, so
      // one entity still paints the whole stage.
      const children = host._stageAnimEntity
        ? host.renderStageStaticChildren({ t, pal, sf, g, ...state, derived, now })
        : host.renderStageChildren({ t, pal, sf, g, ...state, derived, animNow, now });
      host._stageRenderError = null;
      return div().relative().size_full().children(children);
    } catch (err) {
      const hadErr = Boolean(host._stageRenderError);
      host._stageRenderError = err || new Error("Stage render error");
      if (!hadErr) {
        const scheduleCx = host.rootCx();
        const retryRender = (/** @type {any} */ cx2) => {
          if (host._closed) return;
          // Any live Routing context may repaint; a stale stored root cx falls through.
          host.notifyRoot(cx2);
        };
        try {
          scheduleCx?.timer?.after?.(0, retryRender, { owner: host });
        } catch (_) {
          try {
            scheduleCx?.timer?.after?.(0, retryRender);
          } catch (_) {}
        }
      }
      return div().relative().size_full();
    }
  }
}

/**
 * Retained animation layer so a 30 FPS stage frame repaints only the moving
 * filaments, shuttles and ripples — the static pills, icons and port dots in
 * StageView stay exactly as drawn. Symmetric to StageView: same props, same
 * error boundary, same release path.
 */
class StageAnimView extends View {
  /** @param {any} initProps */
  init(initProps) {
    this.hostId = Number(initProps?.hostId || 0);
    this.bare = Boolean(initProps?.bare);
  }

  /** @param {any} nextProps */
  update(nextProps) {
    if (nextProps?.hostId != null) this.hostId = Number(nextProps.hostId);
    if (typeof nextProps?.bare === "boolean") this.bare = nextProps.bare;
  }

  render() {
    const host = STAGE_ANIM_HOSTS.get(this.hostId);
    if (!host || host._closed || host.offline) return div().relative().size_full();
    try {
      const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
      const pal = statusPalette(t);
      const g = host.geometry();
      const now = Date.now();
      const animNow = host.demo ? 620 : now;
      const derived = host.stageDerived(t);
      const state = host.stageRenderState(t, derived);
      const children = host.renderStageAnimChildren({ t, pal, g, ...state, derived, animNow, now });
      host._stageAnimRenderError = null;
      return div().relative().size_full().children(children);
    } catch (err) {
      const hadErr = Boolean(host._stageAnimRenderError);
      host._stageAnimRenderError = err || new Error("Stage animation render error");
      if (!hadErr) {
        const scheduleCx = host.rootCx();
        const retryRender = (/** @type {any} */ cx2) => {
          if (host._closed) return;
          // Repaint the animation layer itself: a root-only notify never wakes
          // a retained child. If the layer is gone for good, drop it and wake
          // StageView so the merged children take over.
          if (!host.notifyStageAnim(cx2)) {
            host.releaseStageAnimEntity();
            host.notifyStage(cx2);
          }
        };
        try {
          scheduleCx?.timer?.after?.(0, retryRender, { owner: host });
        } catch (_) {
          try {
            scheduleCx?.timer?.after?.(0, retryRender);
          } catch (_) {}
        }
      }
      return div().relative().size_full();
    }
  }
}

/** Retained nested view so root hover/menu/popover redraws do not rebuild Requests rows. */
class RequestsView extends View {
  /** @param {any} initProps */
  init(initProps) {
    this.hostId = Number(initProps?.hostId || 0);
    this.bare = Boolean(initProps?.bare);
  }

  /** @param {any} nextProps */
  update(nextProps) {
    if (nextProps?.hostId != null) this.hostId = Number(nextProps.hostId);
    if (typeof nextProps?.bare === "boolean") this.bare = nextProps.bare;
  }

  render() {
    const host = REQUESTS_HOSTS.get(this.hostId);
    if (!host || host._closed || host.offline) return div().id("requests-wrap").relative().flex_1().min_h(0);
    try {
      // fromChild: these rows are built by the retained child view, so their
      // click handlers must never let the child's own cx confirm a parent
      // repaint (see notifyRoot). Inline rows keep the parent fallback.
      const section = host.renderRequestsSection({ fromChild: true });
      host._requestsRenderError = null;
      return section;
    } catch (err) {
      const hadErr = Boolean(host._requestsRenderError);
      host._requestsRenderError = err || new Error("Requests render error");
      if (!hadErr) {
        const scheduleCx = host.rootCx();
        const retryRender = (/** @type {any} */ cx2) => {
          if (host._closed) return;
          // Any live Routing context may repaint; a stale stored root cx falls through.
          host.notifyRoot(cx2);
        };
        try {
          scheduleCx?.timer?.after?.(0, retryRender, { owner: host });
        } catch (_) {
          try {
            scheduleCx?.timer?.after?.(0, retryRender);
          } catch (_) {}
        }
      }
      return div().id("requests-wrap").relative().flex_1().min_h(0);
    }
  }
}

export default class Routing extends View {
  /**
   * @param {any} _props
   * @param {any} cx
   */
  init(_props, cx) {
    this.bare = Boolean(_props?.bare);
    this.routes = new VersionedMap();
    this.seq = 0;
    this.loaded = false;
    this.offline = "Connecting to Magpie…";
    this.remote = null;
    this.remoteLabel = "localhost · 127.0.0.1:3425";
    this.baseUrl = DEFAULT_BASE_URL;
    this.explicitBaseUrl = false;
    this.explicitLabel = false;
    /** @type {string | null} */
    this.discoveredBaseUrl = "";
    this.gatewayMeta = null;
    this.startingGateway = false;
    this.startGatewayError = null;
    this._tracePauseWaiters = new Set();
    this._quotaPauseWaiters = new Set();
    /** @type {"trace" | "quota" | null} */
    this._pendingResumeKind = null;
    this._backoffWaiters = new Set();
    this._quotaSleepWaiters = new Set();
    this.pollPaused = false;
    this.quotaPaused = false;
    this.configReady = false;
    this.targetDiscovering = false;
    this.configError = false;
    this.localProviderIcons = new Map();
    this.providerIcons = new VersionedIconMap();
    this.totals = { requests: 0, rerouted: 0, errors: 0 };
    /** @type {any[]} */
    this.agents = [];
    /** @type {any[]} */
    this.accounts = [];
    this.flights = new Map();
    this.shakes = new Map();
    this.ticks = new Map();
    this.size = { width: 336, height: 200 };
    /** @type {string | null} */
    this.hoveredAgent = null;
    /** @type {string | null} */
    this.hoveredAcct = null;
    /** @type {string | null} */
    this.selectedAgent = null;
    /** @type {string | null} */
    this.selectedAcct = null;
    /** @type {string | null} */
    this.selectedSource = null;
    /** @type {string | null} */
    this.selectedTag = null;
    /**
     * Display context of the selected tag: `{ rawLabel, redactHosts }`. The
     * raw label keeps the clicked chip's original casing (e.g. `/Users/Alice/work`),
     * and the redact hosts carry the clicked route's provider context, so the
     * #clear-filter chip stays case-faithful and fully redacted even when the
     * tag filter matches zero routes.
     * @type {{ rawLabel: string, redactHosts: string[] } | null}
     */
    this.selectedTagMeta = null;
    /** @type {any} */
    this.expandedRouteId = null;
    this.requestsScroll = ScrollHandle.new();
    this.masked = true;
    this._maskSaveFailed = false;
    this._maskSaveGen = 0;
    this.loadMaskedPrefs();
    /** @type {Record<string, any>} */
    this.quotas = Object.create(null);
    this.quotasAt = 0;
    /** @type {import("./utils.js").UsagePeriod} */
    this.usagePeriod = "today";
    /** @type {Partial<Record<import("./utils.js").UsagePeriod, import("./utils.js").UsageSnapshot>>} */
    this.usageByPeriod = Object.create(null);
    /** @type {Partial<Record<import("./utils.js").UsagePeriod, any>>} */
    this.usageDetailByPeriod = Object.create(null);
    this.usagePopoverOpen = false;
    this.usagePopoverTab = "models";
    this.usageSupported = false;
    /** @type {Promise<import("./utils.js").UsageSnapshot | null> | null} */
    this.usageInFlight = null;
    /** @type {import("./utils.js").UsagePeriod | null} */
    this.usageInFlightPeriod = null;
    /** Period-keyed physical in-flight probes, reusable when switching back. */
    this.usageInFlightByPeriod = Object.create(null);
    this.usageFetchSeq = 0;
    this.usageLastAttemptAt = 0;
    this.usageUnsupportedUntil = 0;
    this.quotaOpen = false;
    this.quotaBusy = false;
    this._quotaBusySeq = 0;
    this._quotaInFlightIsRefresh = false;
    this._quotaActionBusy = "";
    this._quotaActionSeq = 0;
    this._profileActionSeq = 0;
    this._profilesFetchSeq = 0;
    this._quotaRefreshUnsupported = false;
    this._quotaHistoryUnsupported = false;
    this._quotaHistoryInFlight = null;
    this._quotaHistoryAt = 0;
    this.traceRestricted = false;
    this._routeEventsCursor = "";
    this._routeOrderSeq = 0;
    this._modelTierCache = new Map();
    this._curlAuthWrittenByFile = new Map();
    this._curlAuthPending = 0;
    this._curlAuthChain = null;
    this._execCircuitEpoch = 0;
    this._guardedExecs = new Set();
    this._unracedExecs = new Set();
    this._pendingExecCount = 0;
    this._pendingTraceExecs = 0;
    this._pendingQuotaExecs = 0;
    this._hungExecCount = 0;
    this._pendingUnracedExecs = 0;
    this._oldestPendingExecAt = 0;
    this._circuitCooldownUntil = 0;
    this._circuitBackoffLevel = 0;
    this._circuitHalfOpenInFlight = false;
    this._unracedCooldownUntil = 0;
    this._unracedBackoffLevel = 0;
    this._unracedHalfOpenInFlight = false;
    this._unracedHalfOpenStartedAt = 0;
    this._hardenedDirs = new Set();
    this._chmodUnavailable = false;
    this._concurrency = null;
    this._concurrencyAt = 0;
    this._concurrencyInFlight = null;
    this._concurrencyUnsupported = false;
    this.brandStage = "";
    this.brandHovered = new Set();
    this.brandFadeVisible = false;
    this.brandFadeSeq = 0;
    this.brandLeaveSeq = 0;
    this.brandCardSeq = 0;
    this.expandedProviders = new Set();
    this.expandedAccounts = new Set();
    /** @type {string[]} */
    this.providerOrder = [];
    /** @type {Record<string, string[]>} */
    this.accountOrder = Object.create(null);
    /** @type {string | null} */
    this.dragProvider = null;
    /** @type {string | null} */
    this.overProvider = null;
    /** @type {{ prov: string, key: string } | null} */
    this.dragAcct = null;
    /** @type {string | null} */
    this.overAcct = null;
    this.dragSeq = 0;
    this.loadQuotaPrefs();
    this.traceBusy = false;
    this.lastSecTick = 0;
    this.modVersion = "";
    this._modVersionRequested = false;
    this.upd = { latest: "", checkedAt: 0, triedAt: 0, fails: 0, seen: "" };
    this.updateChecking = false;
    this.updateCheckInFlight = null;
    this.updateBusy = false;
    this.updateError = "";
    this.loadUpdateState();
    this.relNotes = { items: [], fetchedAt: 0, triedAt: 0, fails: 0, missedVer: "", misses: 0 };
    this.releaseNotesLoading = false;
    this.loadReleaseNotes();
    this.stageStyle = "minimal";
    /** @type {boolean} */
    this.stageHovered = false;
    this.loadStagePrefs();
    /** @type {string | null} */
    this.statusFilter = null;
    /** @type {any} */
    this.agentMenu = null;
    /** @type {import("gpui-base").InputState | null} */
    this._agentSearchInput = null;
    this._agentSearchQuery = "";
    /** @type {any[]} */
    this.gateways = [createLocalGateway()];
    this.activeGatewayId = "local";
    this.gatewayApiKey = "";
    this.gatewayServes = "";
    /** @type {boolean} */
    this.gatewayMenuOpen = false;
    /** @type {any[]} */
    this.profiles = [];
    this.profileMenuOpen = false;
    this.profileMenuLoading = false;
    this.profileMenuBusy = "";
    this.profileMenuError = "";
    /** @type {string | null} */
    this._pendingDeleteGatewayId = null;
    /** @type {boolean} */
    this.addGatewayOpen = false;
    /** @type {"remote" | "url"} */
    this.addGatewayMode = "remote";
    this.addGatewayError = "";
    /** @type {string[]} */
    this.hcMachines = [];
    this._hcMachinesSeq = 0;
    /** @type {Promise<any> | null} */
    this._hcMachinesInFlight = null;
    this._hcMachinesAt = 0;
    /** @type {import("gpui-base").InputState | null} */
    this._gwHostInput = null;
    /** @type {import("gpui-base").InputState | null} */
    this._gwRemotePortInput = null;
    /** @type {import("gpui-base").InputState | null} */
    this._gwUrlInput = null;
    /** @type {import("gpui-base").InputState | null} */
    this._gwNameInput = null;
    /** @type {import("gpui-base").InputState | null} */
    this._gwApiKeyInput = null;
    this._gwFocusedField = "";
    this._diskConfigCorrupt = false;
    this._diskConfigWriteSeq = 0;
    /** @type {Promise<any> | null} */
    this._configWriteChain = null;
    this._gatewaysHydrated = false;
    /** @type {Set<string>} */
    this._deletedGatewayIds = new Set();
    /** @type {Set<string>} */
    this._deletedGatewayEndpoints = new Set();
    this._stageStyleTouched = false;
    this._bgPollingTouched = false;
    this.gatewaySwitchSeq = 0;
    this.pollEpoch = 0;
    this.quotaPollEpoch = 0;
    this._bootPollingRequested = false;
    this._livePolling = false;
    this._quotaPolling = false;
    /** @type {any} */
    this._pollCx = null;
    /** @type {string | null} */
    this.hoveredQuotaProv = null;
    this.agentMenuGen = 0;
    this.agentWrites = new Map();
    this.agentWriteSeq = 0;
    this.agentWriteDoneSeq = new Map();
    this._agentMenuCache = new Map();
    this._agentMenuFailAt = new Map();
    this._agentMenuInflight = new Map();
    this._agentPrefetchTimer = null;
    this._agentPrefetchSeq = 0;
    this.discoverySeq = 0;
    this.targetEpoch = 0;
    this.traceGen = 0;
    this.traceOkSeq = 0;
    this.traceRefreshSeq = 0;
    this.traceInFlight = null;
    this.quotaFetchSeq = 0;
    this.quotaInFlight = null;
    this._asyncCx = cx;
    this._rootCx = null;
    this._menuFocus = typeof cx?.focus_handle === "function" ? cx.focus_handle() : null;
    this.backgroundPolling = "off";
    this._lastPanelVisible = null;
    this._lastHiddenProbeAt = 0;
    this._visCache = { at: 0, winVisible: null, panelVisible: null };
    this._lastAnimDrawAt = 0;
    this._quotaSleepIsBg = false;
    this._quotaSleepShortened = false;
    this.quotaHistory = new VersionedMap();
    this.alertsEnabled = true;
    this.alertCooldowns = new Map();
    this.prevQuotaLeft = new Map();
    this.prevQuotaTier = new Map();
    this.notifiedErrors = new Set();
    this.loadAlertPrefs();
    this.demo = false;
    this._estWCache = new LruMap(1024);
    this._fitCache = new LruMap(1024);
    this._flatCache = new LruMap(96);
    this._curveCache = new LruMap(96);
    this._agentIdxCache = null;
    this._acctIdxCache = null;
    this._geoCache = null;
    this._derived = null;
    /** @type {number} bumped on every topology rebuild; drops the stage derived cache */
    this._topoRev = 0;
    /** @type {any} cached stage topology: wires, moving wires, live agents/seats */
    this._stageDerived = null;
    /** @type {any} cached per-render wire list shared by the two stage layers */
    this._stageWires = null;
    this._rowModelCache = new WeakMap();
    this._seatMemo = new WeakMap();
    this._quotaModelCache = null;
    this._wireAnim = new Map();
    this._pendingBirthAgents = new Map();
    this._stageDim = {
      from: 1, to: 1, at: 0, seeded: false,
      prevLiveAgents: new Set(), prevLiveSeats: new Set(),
      exemptAgents: new Set(), exemptSeats: new Set(), exemptFrom: null,
      exemptAgentFrom: new Map(), exemptSeatFrom: new Map(),
    };
    this._wirePhase = new Map();
    this._wirePhaseCursor = 0;
    /** @type {any} */
    this._frameTimer = null;
    this._frameTimerActive = false;
    this._frameTimerMs = 0;
    /** @type {number} generation token; every stop/rebuild invalidates older callbacks */
    this._frameTimerGen = 0;
    /** @type {number} last wall-clock frame tick (0 when the frame loop is stopped) */
    this._lastFrameTickAt = 0;
    /** @type {boolean} one heartbeat of grace before a silent frame timer is rebuilt */
    this._frameStaleWarned = false;
    this.debugPerf = false;
    /** @type {any} */
    this._perf = null;
    /** @type {string[] | null} */
    this._perfLines = null;
    /** @type {any} */
    this._perfLastStop = null;
    this._perfLastTickErr = "";
    this._perfLastHeartbeatErr = "";
    this._perfFlushAt = 0;
    this._perfFlushBusy = false;
    /** @type {string | undefined} */
    this._perfPrevText = undefined;
    /** @type {any} */
    this._idleTimer = null;
    /** @type {any} */
    this._updateTimer = null;
    this._hostId = nextStageHostId++;
    /** @type {any} */
    this._stageEntity = null;
    /** @type {any} */
    this._stageAnimEntity = null;
    /** @type {any} */
    this._requestsEntity = null;
    /** @type {number} last wall-clock poll activity (0 before the first poll round) */
    this._lastPollActivityAt = 0;
    this._stageDirtyOnShow = false;
    this._stageDirtyOnFocus = false;
    /** @type {boolean} a released RequestsView child still needs a parent repaint */
    this._requestsInlinePending = false;
    /** @type {boolean} a released StageView child still needs a parent repaint */
    this._stageInlinePending = false;
    this._closed = false;
    /** @type {any} */
    this._stageRenderError = null;
    /** @type {any} */
    this._stageAnimRenderError = null;
    /** @type {any} */
    this._requestsRenderError = null;
    this.panelHeight = 0;
    this._rawPanelWidth = 0;
    this._rawPanelHeight = 0;
    /** @type {any} */
    this._copiedRouteId = null;
    /** @type {any} */
    this._copiedTimer = null;

    if (checking?.()) return;

    const newChildView = typeof cx?.new === "function"
      ? (/** @type {any} */ Cls, /** @type {any} */ p) => cx.new(Cls, p)
      : (typeof cx?.new_view === "function"
        ? (/** @type {any} */ Cls, /** @type {any} */ p) => cx.new_view(Cls, p)
        : null);
    if (newChildView) {
      STAGE_HOSTS.set(this._hostId, this);
      try {
        this._stageEntity = newChildView(StageView, { hostId: this._hostId, bare: this.bare }) || null;
      } catch (_) {
        this._stageEntity = null;
      }
      if (!this._stageEntity) STAGE_HOSTS.delete(this._hostId);

      // Without a StageView there is no static stage to animate over: an
      // orphaned animation layer would draw filaments on an empty panel, so
      // it is only ever created next to a live StageView.
      if (this._stageEntity) {
        STAGE_ANIM_HOSTS.set(this._hostId, this);
        try {
          this._stageAnimEntity = newChildView(StageAnimView, { hostId: this._hostId, bare: this.bare }) || null;
        } catch (_) {
          this._stageAnimEntity = null;
        }
        if (!this._stageAnimEntity) STAGE_ANIM_HOSTS.delete(this._hostId);
      }

      REQUESTS_HOSTS.set(this._hostId, this);
      try {
        this._requestsEntity = newChildView(RequestsView, { hostId: this._hostId, bare: this.bare }) || null;
      } catch (_) {
        this._requestsEntity = null;
      }
      if (!this._requestsEntity) REQUESTS_HOSTS.delete(this._hostId);
    }

    cx.spawn(async (/** @type {any} */ cx2) => {
      this._rootCx = cx2;
      this._bootPollingRequested = true;
      this._pollCx = cx2;
      const bootSwitchSeq = this.gatewaySwitchSeq || 0;
      await this.initTarget(cx2);
      if ((this.gatewaySwitchSeq || 0) === bootSwitchSeq && !this.targetDiscovering) {
        this._ensureLiveLoops(cx2);
      }
    });
    this._updateTimer = cx.timer.every(60000, (/** @type {any} */ cx2) => {
      this.maybeCheckUpdate(cx2, "routine");
    });
    try {
      const gen = ++this._frameTimerGen;
      const interval = this.frameInterval();
      const task = cx.timer.every(interval, (/** @type {any} */ cx2) => {
        // A late callback from an older generation (or after close) must not
        // touch _rootCx, the tick clock, or the live frame loop.
        if (this._closed || gen !== this._frameTimerGen) return;
        if (!this._rootCx) this._rootCx = cx2;
        this.onFrameTick(cx2);
      });
      this._frameTimer = task;
      this._frameTimerActive = true;
      this._frameTimerMs = interval;
      this._lastFrameTickAt = Date.now();
      this._frameStaleWarned = false;
    } catch (_) {
      this._frameTimer = null;
      this._frameTimerActive = false;
      this._frameTimerMs = 0;
    }
    this._idleTimer = cx.timer.every(IDLE_VIS_MS, (/** @type {any} */ cx2) => {
      if (!this._rootCx) this._rootCx = cx2;
      this.onIdleHeartbeat(cx2);
    });
  }

  hasActiveStageTransitions(now) {
    if (this.demo || this.offline || this.stageStyle === "minimal") return false;
    if (this.stageStyle === "stream") {
      for (const e of this._wireAnim.values()) {
        if (e.birthAt > 0 && now >= e.birthAt && now - e.birthAt < WIRE_ENTER_MS) return true;
        if (e.exitAt > 0 && now >= e.exitAt && now - e.exitAt < WIRE_EXIT_MS) return true;
      }
    }
    const at = this._stageDim.at;
    return at > 0 && now >= at && now - at < PILL_DIM_MS;
  }

  needsFrameLoop() {
    if (this.demo || this.offline) return false;
    if (!this.isWindowActive()) return false;
    const now = Date.now();
    if (this.shakes.size > 0 || this.ticks.size > 0) return true;
    if (this.stageStyle === "minimal") return false;
    if (this.hasActiveStageTransitions(now)) return true;
    // A flying bird, or a transient wait/away flight, earns frames. A held or
    // waitDone flight is static only while its route can still change: a stale
    // one must not keep the 33ms timer spinning forever. The moment its route
    // (or its try) finishes, frames are owed again so the flight can land,
    // shake and be reaped instead of pinning a dead bird on the stage.
    for (const f of this.flights.values()) {
      if (f.state === "fly" || f.state === "wait" || f.state === "away") return true;
      const r = this.routes.get(f.id);
      if (f.state === "held") {
        const tr = r?.tries?.[f.tryIndex];
        if (r && !r.done && tr && !tr.done) continue;
        return true;
      }
      if (f.state === "waitDone") {
        if (r && !r.done) continue;
        return true;
      }
      // Unknown non-gone states keep frames (safety net); "gone" is reaped by
      // the next step, never a reason to spin the loop.
      if (f.state !== "gone") return true;
    }
    for (const r of this.routes.values()) {
      if (!r.done) {
        const parsedTime = typeof r.time === "string" && r.time ? Date.parse(r.time) : 0;
        // The latest of every activity clock: a static start time (t0) must not
        // mask a route that keeps reporting progress through _seenAt.
        const refAt = Math.max(Number(r.updatedAt) || 0, Number(r._seenAt) || 0, Number(r.t0) || 0) || (Number.isFinite(parsedTime) ? parsedTime : 0);
        if (refAt > 0 && now >= refAt && now - refAt >= FRAME_LOOP_MAX_MS) continue;
        return true;
      }
    }
    // A focus alone never feeds the loop: stream draws a lifted history wire
    // as a static lit track, repainted once by the hover/click notify. Only
    // real motion (flights, fresh unfinished routes, shakes, ticks) earns frames.
    return false;
  }

  /**
   * Single resolution point for the context used to drive root-level work:
   * root view cx, then poll cx, then an optional fallback, then async cx.
   * @param {any} [fallbackCx]
   */
  rootCx(fallbackCx = null) {
    return this._rootCx || this._pollCx || fallbackCx || this._asyncCx;
  }

  /**
   * A frame timer only counts as alive while both the active flag and handle are
   * present and its host reports it not done. A throwing/unknown is_done probe
   * is treated as dead so the watchdog can rebuild the loop instead of jamming.
   */
  isFrameTimerAlive() {
    if (!this._frameTimerActive || this._frameTimer == null) return false;
    if (typeof this._frameTimer.is_done === "function") {
      try {
        if (this._frameTimer.is_done()) return false;
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  frameInterval() {
    return this.stageStyle === "magpie" ? MAGPIE_FRAME : FRAME;
  }

  /** @param {any} [fallbackCx] */
  ensureFrameTimer(fallbackCx) {
    if (this._closed || this.demo || this.offline) return;
    const hostCx = this.rootCx(fallbackCx);
    const interval = this.frameInterval();
    if (this._frameTimerActive && (!this.isFrameTimerAlive() || this._frameTimerMs !== interval)) {
      this.stopFrameTimer("ensure-rebuild");
    }
    if (this._frameTimerActive) return;
    const gen = ++this._frameTimerGen;
    const onTick = (/** @type {any} */ cx2) => {
      if (this._closed || gen !== this._frameTimerGen) return;
      if (!this._rootCx) this._rootCx = cx2;
      this.onFrameTick(cx2);
    };
    // Prefer the stored root cx, then the live cx that triggered this rebuild.
    // A stale root cx whose timer.every throws must not pin the loop forever.
    const hosts = [];
    if (typeof hostCx?.timer?.every === "function") hosts.push(hostCx);
    if (fallbackCx && fallbackCx !== hostCx && typeof fallbackCx?.timer?.every === "function") hosts.push(fallbackCx);
    for (const host of hosts) {
      try {
        this._frameTimer = host.timer.every(interval, onTick, { owner: this });
      } catch (_) {
        try {
          this._frameTimer = host.timer.every(interval, onTick);
        } catch (__) {
          continue;
        }
      }
      this._frameTimerActive = true;
      this._frameTimerMs = interval;
      this._lastFrameTickAt = Date.now();
      this._frameStaleWarned = false;
      return;
    }
    this._frameTimer = null;
    this._frameTimerActive = false;
    this._frameTimerMs = 0;
  }

  clearCopiedState() {
    if (typeof this._copiedTimer?.cancel === "function") {
      try { this._copiedTimer.cancel(); } catch (_) {}
    }
    this._copiedTimer = null;
    this._copiedRouteId = null;
  }

  /** @param {any} [cx] */
  _ensureLiveLoops(cx) {
    if (!this._bootPollingRequested || this._livePolling || this._closed || this.demo || checking?.()) return;
    const hostCx = this._pollCx || cx || this._asyncCx;
    this._livePolling = true;
    this._pollCx = hostCx;
    void this.poll(hostCx).catch(() => {});
    void this.pollQuota(hostCx).catch(() => {});
  }

  // Legacy Today access shares the same record as the period cache.
  get todayUsage() { return this.usageByPeriod.today ?? null; }
  set todayUsage(usage) {
    if (usage) this.usageByPeriod.today = usage;
    else delete this.usageByPeriod.today;
  }
  get todayUsageAt() { return this.todayUsage?.fetchedAt ?? 0; }
  set todayUsageAt(at) {
    if (this.todayUsage) this.todayUsage.fetchedAt = at;
  }

  /** @param {any} [cx] */
  _restartLiveLoops(cx) {
    if (this._closed || this.demo || checking?.()) {
      this.pollEpoch = (this.pollEpoch || 0) + 1;
      this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1;
      this.drainWaiters(this._tracePauseWaiters);
      this.drainWaiters(this._quotaPauseWaiters);
      this.wakeBackoff();
      this.wakeQuotaSleep();
      this.traceRefreshSeq = (this.traceRefreshSeq || 0) + 1;
      this.traceInFlight = null;
      this.traceBusy = false;
      this.quotaFetchSeq = (this.quotaFetchSeq || 0) + 1;
      this._quotaBusySeq = (this._quotaBusySeq || 0) + 1;
      this.quotaInFlight = null;
      this._quotaInFlightIsRefresh = false;
      this.quotaBusy = false;
      this.retireUsageFetch();
      return false;
    }
    const hostCx = this._pollCx || cx || this._asyncCx;
    const wantTrace = Boolean(this._livePolling || this._bootPollingRequested);
    const wantQuota = Boolean(this._quotaPolling || wantTrace);
    const traceBlocked = wantTrace && Boolean(this._isExecCircuitOpen?.("trace"));
    const quotaBlocked = wantQuota && Boolean(this._isExecCircuitOpen?.("quota"));
    if ((wantTrace || wantQuota) && (Boolean(this._isExecCircuitOpen?.("all")) || ((!wantTrace || traceBlocked) && (!wantQuota || quotaBlocked)))) {
      // Circuit breaker open: hold off spawning new loops while hung host execs
      // remain unsettled; slots reopen automatically when they settle.
      this.markPollActivity?.();
      return false;
    }
    const restartTrace = wantTrace && !traceBlocked;
    const restartQuota = wantQuota && !quotaBlocked;
    const nextPollEpoch = (!wantTrace || restartTrace) ? (this.pollEpoch = (this.pollEpoch || 0) + 1) : this.pollEpoch;
    const nextQuotaEpoch = (!wantQuota || restartQuota) ? (this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1) : this.quotaPollEpoch;
    if (!wantTrace || restartTrace) {
      this.drainWaiters(this._tracePauseWaiters);
      this.wakeBackoff();
      // A retired round's in-flight trace fetch can never settle its finally
      // block for this epoch: bump sequences and reset the flags here so a
      // restarted loop is not blocked by stale in-flight state (mirrors switchTarget).
      this.traceRefreshSeq = (this.traceRefreshSeq || 0) + 1;
      this.traceInFlight = null;
      this.traceBusy = false;
    }
    if (!wantQuota || restartQuota) {
      this.drainWaiters(this._quotaPauseWaiters);
      this.wakeQuotaSleep();
      this.quotaFetchSeq = (this.quotaFetchSeq || 0) + 1;
      this._quotaBusySeq = (this._quotaBusySeq || 0) + 1;
      this.quotaInFlight = null;
      this._quotaInFlightIsRefresh = false;
      this.quotaBusy = false;
    }
    // Retire the old usage probe without dropping the cache or backoff.
    this.retireUsageFetch();
    if (!wantTrace && !wantQuota) return false;
    if (restartTrace) {
      this._livePolling = true;
      this._pollCx = hostCx;
      void this.poll(hostCx, { epoch: nextPollEpoch }).catch(() => {});
    }
    if (restartQuota) {
      void this.pollQuota(hostCx, { epoch: nextQuotaEpoch }).catch(() => {});
    }
    return true;
  }

  close() {
    const hasStagedAuth = (this._curlAuthPending || 0) > 0
      || Boolean(this._curlAuthWrittenByFile && [...this._curlAuthWrittenByFile.values()].some(Boolean));
    const hasKeyedGateway = Boolean((this.gateways || []).some((g) => g?.kind === "url" && String(g?.apiKey || "").trim()));
    const wipePromise = (hasStagedAuth || hasKeyedGateway)
      ? (() => {
          try { return this.clearCurlAuthFile?.({ allowClosed: true, includeLegacy: true }) || null; } catch (_) { return null; }
        })()
      : null;
    this._closed = true;
    this._resetExecCircuit?.();
    this._quotaActionSeq = (this._quotaActionSeq || 0) + 1;
    this._profileActionSeq = (this._profileActionSeq || 0) + 1;
    this._profilesFetchSeq = (this._profilesFetchSeq || 0) + 1;
    this._hcMachinesSeq = (this._hcMachinesSeq || 0) + 1;
    this.quotaFetchSeq = (this.quotaFetchSeq || 0) + 1;
    this._quotaBusySeq = (this._quotaBusySeq || 0) + 1;
    this.quotaInFlight = null;
    this._quotaInFlightIsRefresh = false;
    this.quotaBusy = false;
    this._bootPollingRequested = false;
    this._livePolling = false;
    this._quotaPolling = false;
    this._hcMachinesInFlight = null;
    this.cancelAgentMenuPrefetch?.();
    this._agentMenuCache?.clear();
    this._agentMenuFailAt?.clear();
    this._agentMenuInflight?.clear();
    this._modelTierCache?.clear();
    this.pollEpoch = (this.pollEpoch || 0) + 1;
    this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1;
    this.usagePopoverOpen = false;
    this.profileMenuOpen = false;
    this.traceRestricted = false;
    this._routeEventsCursor = "";
    this._agentSearchQuery = "";
    this._concurrency = null;
    this._concurrencyInFlight = null;
    this._quotaHistoryInFlight = null;
    this.resetUsage();
    this.stopFrameTimer("close");
    if (typeof this._idleTimer?.cancel === "function") {
      try { this._idleTimer.cancel(); } catch (_) {}
    }
    this._idleTimer = null;
    if (typeof this._updateTimer?.cancel === "function") {
      try { this._updateTimer.cancel(); } catch (_) {}
    }
    this._updateTimer = null;
    this.drainWaiters(this._tracePauseWaiters);
    this.drainWaiters(this._quotaPauseWaiters);
    this.drainWaiters(this._backoffWaiters);
    this.drainWaiters(this._quotaSleepWaiters);
    this.clearCopiedState();
    this.resetBrandZone();
    try { (/** @type {any} */ (this._gwHostInput))?.release?.(); } catch (_) {}
    this._gwHostInput = null;
    try { (/** @type {any} */ (this._gwRemotePortInput))?.release?.(); } catch (_) {}
    this._gwRemotePortInput = null;
    try { (/** @type {any} */ (this._gwUrlInput))?.release?.(); } catch (_) {}
    this._gwUrlInput = null;
    try { (/** @type {any} */ (this._gwNameInput))?.release?.(); } catch (_) {}
    this._gwNameInput = null;
    try { (/** @type {any} */ (this._gwApiKeyInput))?.release?.(); } catch (_) {}
    this._gwApiKeyInput = null;
    try { (/** @type {any} */ (this._agentSearchInput))?.release?.(); } catch (_) {}
    this._agentSearchInput = null;
    this._gwFocusedField = "";
    try { (/** @type {any} */ (this.requestsScroll))?.release?.(); } catch (_) {}
    this.requestsScroll = null;
    try { (/** @type {any} */ (this._menuFocus))?.release?.(); } catch (_) {}
    this._menuFocus = null;
    this._pollCx = null;
    this._rootCx = null;
    this._asyncCx = null;
    // Deadlines armed by raceWithTimeout must not outlive the panel.
    if (this._raceHandles) {
      for (const h of this._raceHandles) {
        try { /** @type {any} */ (h)?.cancel?.(); } catch (_) {}
      }
      this._raceHandles.clear();
    }
    this.releaseStageEntity();
    this.releaseStageAnimEntity();
    this.releaseRequestsEntity();
    // A closed panel has no parent left to retry the inline fallbacks against.
    this._stageInlinePending = false;
    this._requestsInlinePending = false;
    if (wipePromise && typeof wipePromise.then === "function") return wipePromise;
  }

  viewportWidth() {
    if (this._rawPanelWidth > 0) {
      const sObj = /** @type {any} */ (settings);
      const z = Number(typeof sObj === "function" ? sObj()?.zoom : sObj?.zoom);
      const zoom = Number.isFinite(z) && z > 0 ? z : 1;
      return this._rawPanelWidth / zoom;
    }
    return this.size?.width || 336;
  }

  /**
   * Logical stage width. The #stage box reports raw window pixels once; a zoom
   * change moves no box edge, so the logical width is re-derived from the raw
   * size with the live zoom (as viewportWidth() does) instead of being frozen
   * at the zoom of the last measurement. A width set directly on `this.size`
   * after the last measurement stays authoritative.
   */
  stageWidth() {
    const raw = this._rawStageWidth;
    const atZoom = this._rawStageZoom;
    if (raw > 0 && atZoom > 0 && Math.abs(this.size?.width - raw / atZoom) < 0.01) {
      const sObj = /** @type {any} */ (settings);
      const z = Number(typeof sObj === "function" ? sObj()?.zoom : sObj?.zoom);
      const zoom = Number.isFinite(z) && z > 0 ? z : 1;
      return raw / zoom;
    }
    return this.size?.width || 336;
  }

  viewportHeight() {
    if (this.panelHeight > 0) return this.panelHeight;
    if (this._rawPanelHeight > 0) {
      const sObj = /** @type {any} */ (settings);
      const z = Number(typeof sObj === "function" ? sObj()?.zoom : sObj?.zoom);
      const zoom = Number.isFinite(z) && z > 0 ? z : 1;
      return this._rawPanelHeight / zoom;
    }
    return this.size?.height > 260 ? this.size.height : 0;
  }

  /** @param {any} [cx] */
  notifyStage(cx) {
    if (this._closed) return false;
    const ok = this._notifyStageEntity(cx);
    // Keep the animation layer in lockstep on every topology/focus/resize/theme
    // repaint so it never keeps drawing stale filaments over the new pills.
    if (this._stageAnimEntity && !this.notifyStageAnim(cx)) this.releaseStageAnimEntity();
    return ok;
  }

  /** @param {any} [cx] */
  _notifyStageEntity(cx) {
    if (!this._stageEntity) return false;
    const hostCx = this.rootCx(cx);
    try {
      if (typeof hostCx?.notify === "function") {
        hostCx.notify(this._stageEntity);
        return true;
      }
    } catch (_) {
      // The stored root cx may be stale; fall through to the live cx.
    }
    // cx2 is the context that just fired the frame/heartbeat; never promote it
    // to _rootCx, but use it to repaint when the stored root cx failed.
    if (cx && cx !== hostCx) {
      try {
        if (typeof cx.notify === "function") {
          cx.notify(this._stageEntity);
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  /**
   * Repaint only the retained animation layer. A pure animation frame (no
   * topology/text change, no shake offset, no pill dim transition) wakes this
   * child alone, so the static pills are never rebuilt at 30 FPS.
   * @param {any} [cx]
   */
  notifyStageAnim(cx) {
    if (this._closed || !this._stageAnimEntity) return false;
    const hostCx = this.rootCx(cx);
    try {
      if (typeof hostCx?.notify === "function") {
        hostCx.notify(this._stageAnimEntity);
        return true;
      }
    } catch (_) {
      // The stored root cx may be stale; fall through to the live cx.
    }
    if (cx && cx !== hostCx) {
      try {
        if (typeof cx.notify === "function") {
          cx.notify(this._stageAnimEntity);
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  /** @param {any} [cx] */
  notifyRequests(cx) {
    if (this._closed || !this._requestsEntity) return false;
    const hostCx = this.rootCx(cx);
    try {
      if (typeof hostCx?.notify === "function") {
        hostCx.notify(this._requestsEntity);
        return true;
      }
    } catch (_) {
      // The stored root cx may be stale; fall through to the live cx.
    }
    if (cx && cx !== hostCx) {
      try {
        if (typeof cx.notify === "function") {
          cx.notify(this._requestsEntity);
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  /**
   * Gracefully unregisters a failed stage host mapping and releases the
   * retained StageView entity once, so close() never releases it twice and
   * renderBody() immediately falls back to inline renderStageChildren().
   */
  releaseStageEntity() {
    STAGE_HOSTS.delete(this._hostId);
    const ent = this._stageEntity;
    this._stageEntity = null;
    // A failed/stale child render error must not lock later inline renders.
    this._stageRenderError = null;
    // The inline stage only becomes visible once the parent repaints, so the
    // pending flag outlives this call and every later notify retry.
    this._stageInlinePending = true;
    try { if (typeof ent?.release === "function") ent.release(); } catch (_) {}
    // Without StageView nothing paints the static layer, so an orphaned
    // animation layer would draw filaments over an empty stage: drop it too.
    this.releaseStageAnimEntity();
  }

  /**
   * Symmetric to releaseStageEntity(): unregister the animation layer host and
   * release its entity once, so close() never releases it twice and StageView
   * immediately falls back to the merged renderStageChildren() children.
   */
  releaseStageAnimEntity() {
    STAGE_ANIM_HOSTS.delete(this._hostId);
    const ent = this._stageAnimEntity;
    this._stageAnimEntity = null;
    this._stageAnimRenderError = null;
    // The inline stage (StageView's merged children, or the parent's inline
    // stage) only becomes visible once a repaint lands, so the pending flag
    // outlives this call and every later notify retry.
    this._stageInlinePending = true;
    try { if (typeof ent?.release === "function") ent.release(); } catch (_) {}
  }

  /**
   * Symmetric to releaseStageEntity(): unregister a failed requests host and
   * retain no stale render error so the parent can fall back to inline
   * renderRequestsSection(). close() shares this single release path.
   */
  releaseRequestsEntity() {
    REQUESTS_HOSTS.delete(this._hostId);
    const ent = this._requestsEntity;
    this._requestsEntity = null;
    this._requestsRenderError = null;
    // The inline fallback only becomes visible once the parent repaints, so
    // the pending flag outlives this call and every later notifyAll retry.
    this._requestsInlinePending = true;
    try { if (typeof ent?.release === "function") ent.release(); } catch (_) {}
  }

  /** Contexts confirmed to belong to Routing (never a child view's cx). */
  _notifyRootCxs() {
    const list = [];
    const seen = new Set();
    for (const target of [this._rootCx, this._pollCx, this._asyncCx]) {
      if (!target || seen.has(target)) continue;
      seen.add(target);
      list.push(target);
    }
    return list;
  }

  /**
   * Fire a no-arg notify() on the stored root cx and on the live cx, reporting
   * whether any context actually accepted the wake-up.
   * @param {any} [cx]
   */
  notifyRoot(cx, fromStage = false) {
    // Try every known Routing parent context in priority order, stopping at
    // the first that accepts a single parent wake-up. When the caller is a
    // StageView child event, only confirmed parent contexts count (a child
    // cx's no-arg notify() is not proof the parent is mounted); for
    // parent-level callers the live cx is appended as a fallback. A dead
    // _rootCx therefore falls through to a healthy _pollCx / _asyncCx.
    const seen = new Set();
    const candidates = this._notifyRootCxs();
    if (!fromStage && cx && !candidates.includes(cx)) candidates.push(cx);
    for (const target of candidates) {
      if (!target || seen.has(target)) continue;
      seen.add(target);
      if (typeof target.notify !== "function") continue;
      try { target.notify(); return true; } catch (_) {}
    }
    return false;
  }

  /**
   * Book-keeping shared by notifyRootAndStage() and notifyAll() after a parent
   * wake-up was attempted. A confirmed parent repaint shows the inline
   * fallbacks (and only then may their pending flags drop); a failed one must
   * keep the stage dirty so the 500ms heartbeat retries even when the caller
   * ignored the return value.
   * @param {boolean} rootOk whether a confirmed Routing parent context repainted
   * @returns {boolean} true when a released child still waits for a parent repaint
   */
  _settleInlinePending(rootOk) {
    if (rootOk) {
      this._stageInlinePending = false;
      this._requestsInlinePending = false;
      return false;
    }
    if (!this._stageInlinePending && !this._requestsInlinePending) return false;
    this._stageDirtyOnShow = true;
    return true;
  }

  /**
   * Notify the root panel view and retained stage child entity without rebuilding RequestsView.
   * A failed stage repaint is released before the root wake-up so the next
   * renderBody() already draws the stage inline. Returns whether the refresh
   * truly reached any context.
   * @param {any} [cx]
   * @param {boolean} [fromStage]
   */
  notifyRootAndStage(cx, fromStage = false) {
    if (this._closed) return false;
    let stageOk = false;
    if (this._stageEntity) {
      stageOk = this.notifyStage(cx);
      if (!stageOk) this.releaseStageEntity();
    }
    const rootOk = this.notifyRoot(cx, fromStage);
    // A released stage child (now or on an earlier call) only comes back as
    // inline children once the parent repaints: report failure and stay dirty
    // until a parent wake lands, so an ignored return value cannot drop it.
    if (this._settleInlinePending(rootOk)) return false;
    return stageOk || rootOk;
  }

  /**
   * Notify the root panel view and retained stage/requests child entities.
   * A full refresh is delivered only when the Routing parent accepts a wake.
   * @param {any} [cx]
   * @param {boolean} [fromStage]
   */
  notifyAll(cx, fromStage = false) {
    if (this._closed) return false;
    if (this._stageEntity && !this.notifyStage(cx)) {
      this.releaseStageEntity();
    }
    // Check the retained requests child before waking the root: a failed
    // repaint must drop the entity inline and then wake the parent exactly
    // once, with this single shared notifyRoot call covering both cases.
    if (this._requestsEntity && !this.notifyRequests(cx)) {
      // Neither the stored root nor the live cx could repaint RequestsView:
      // drop it so renderBody() falls back to inline requests rendering.
      this.releaseRequestsEntity();
    }
    const rootOk = this.notifyRoot(cx, fromStage);
    if (!rootOk) {
      // Even a successful child repaint cannot update the parent filter header
      // or inline content. The next visible heartbeat must retry the full wake.
      this._stageDirtyOnShow = true;
      return false;
    }
    this._settleInlinePending(true);
    return true;
  }

  stopFrameTimer(reason = "") {
    if (this.debugPerf && this._frameTimerActive === true) {
      const p = this._perfEnsure();
      p.stops += 1;
      p.lastGapAt = 0;
      this._perfLastStop = {
        at: Date.now(),
        reason,
        active: this.isWindowActive(),
        visible: this.isWindowVisible(),
        panel: this._lastPanelVisible,
        needsLoop: this.needsFrameLoop(),
        stageEnt: !!this._stageEntity,
        animEnt: !!this._stageAnimEntity,
      };
    }
    // Invalidate every outstanding callback first: even a cancel() that throws
    // or a callback already queued must never disturb the next generation.
    this._frameTimerGen += 1;
    this._frameTimerActive = false;
    this._frameTimerMs = 0;
    this._lastFrameTickAt = 0;
    this._frameStaleWarned = false;
    if (this._frameTimer == null) return;
    if (typeof this._frameTimer?.cancel === "function") {
      try { this._frameTimer.cancel(); } catch (_) {}
    }
    this._frameTimer = null;
  }

  _perfEnsure() {
    if (!this._perf) {
      const now = Date.now();
      this._perf = {
        ticks: 0, tickMsSum: 0, tickMsMax: 0, tickGapMaxMs: 0,
        steps: 0, stepMsSum: 0, stepMsMax: 0, delivered: 0,
        animOnly: 0, animFail: 0, heartbeats: 0, stops: 0,
        windowAt: now, lastTickAt: 0, lastGapAt: 0,
      };
      if (!this._perfFlushAt) this._perfFlushAt = now;
    }
    if (!this._perfLines) this._perfLines = [];
    return this._perf;
  }

  /** @param {any} _cx2 */
  _perfMaybeFlush(_cx2) {
    if (!this.debugPerf || this._perfFlushBusy) return;
    const p = this._perfEnsure();
    const now = Date.now();
    if (now - (this._perfFlushAt || 0) < 2000) return;
    this._perfFlushAt = now;
    const windowMs = Math.max(0, now - (p.windowAt || now));
    const tickHz = windowMs > 0 ? (p.ticks * 1000) / windowMs : 0;
    let unfinished = 0;
    let oldestRef = Infinity;
    for (const r of this.routes.values()) {
      if (r.done) continue;
      unfinished += 1;
      const parsedTime = typeof r.time === "string" && r.time ? Date.parse(r.time) : 0;
      const refAt = Math.max(Number(r.updatedAt) || 0, Number(r._seenAt) || 0, Number(r.t0) || 0) || (Number.isFinite(parsedTime) ? parsedTime : 0);
      if (refAt < oldestRef) oldestRef = refAt;
    }
    const oldestAgeMs = unfinished > 0 ? now - oldestRef : null;
    const flights = {};
    for (const f of this.flights.values()) {
      const st = f.state || "unknown";
      flights[st] = (flights[st] || 0) + 1;
    }
    const sinceTickMs = p.lastTickAt > 0 ? Math.max(0, PERF_NOW() - p.lastTickAt) : 0;
    const line = JSON.stringify({
      t: now,
      windowMs,
      ticks: p.ticks,
      tickHz,
      tickMsAvg: p.ticks ? p.tickMsSum / p.ticks : 0,
      tickMsMax: p.tickMsMax,
      tickGapMaxMs: p.tickGapMaxMs,
      steps: p.steps,
      stepMsAvg: p.steps ? p.stepMsSum / p.steps : 0,
      stepMsMax: p.stepMsMax,
      delivered: p.delivered,
      animOnly: p.animOnly,
      animFail: p.animFail,
      heartbeats: p.heartbeats,
      timerActive: this._frameTimerActive,
      timerMs: this._frameTimerMs,
      sinceTickMs,
      active: this.isWindowActive(),
      visible: this.isWindowVisible(),
      panel: this._lastPanelVisible,
      needsLoop: this.needsFrameLoop(),
      stageEnt: !!this._stageEntity,
      animEnt: !!this._stageAnimEntity,
      reqEnt: !!this._requestsEntity,
      routes: this.routes.size,
      unfinished,
      oldestAgeMs,
      flights,
      stops: p.stops,
      lastStop: this._perfLastStop,
      tickErr: this._perfLastTickErr || "",
      heartbeatErr: this._perfLastHeartbeatErr || "",
    });
    this._perfLines.push(line);
    if (this._perfLines.length > 120) this._perfLines.splice(0, this._perfLines.length - 120);
    const text = this._perfLines.join("\n") + "\n";
    p.ticks = 0; p.tickMsSum = 0; p.tickMsMax = 0; p.tickGapMaxMs = 0;
    p.steps = 0; p.stepMsSum = 0; p.stepMsMax = 0; p.delivered = 0;
    p.animOnly = 0; p.animFail = 0; p.heartbeats = 0; p.stops = 0;
    p.windowAt = now;
    try { console.warn("[perf] " + line); } catch (_) {}
    this._perfFlushBusy = true;
    void this._perfWriteLines(text).catch(() => {}).finally(() => { this._perfFlushBusy = false; });
  }

  /** @param {string} text */
  async _perfWriteLines(text) {
    // Store perf logs outside mods/routing/ so periodic writes never trigger
    // the host's mod-directory hot-reload watcher (mirrors curl auth files).
    const path = `${appHome()}/data/routing/debug-perf.log`;
    let expected = this._perfPrevText;
    if (typeof expected !== "string") {
      try { expected = await readTextFile(path); } catch (_) { expected = null; }
      if (typeof expected !== "string") expected = null;
    }
    try {
      await writeTextFile(path, text, expected);
      this._perfPrevText = text;
      return;
    } catch (_) {}
    let fresh = null;
    try { fresh = await readTextFile(path); } catch (_) { fresh = null; }
    if (typeof fresh !== "string") fresh = null;
    try {
      await writeTextFile(path, text, fresh);
      this._perfPrevText = text;
    } catch (_) {}
  }

  /**
   * Advance flight states, expire shakes/ticks, and notify when needed.
   * Shared by the frame loop (33ms, or 16ms in magpie) and the 500ms idle heartbeat (used by minimal mode).
   * @param {any} cx2
   * @param {{ forceNotify?: boolean }} [opts]
   */
  _stepFrame(cx2, { forceNotify = false } = {}) {
    const perfOn = this.debugPerf;
    const perfT0 = perfOn ? PERF_NOW() : 0;
    if (perfOn) this._perfEnsure().steps += 1;
    const now = Date.now();
    let changed = false;
    let goneAny = false;
    const focusAgent = this.hoveredAgent || this.selectedAgent;
    const focusAcct = this.hoveredAcct || this.selectedAcct;
    for (const [key, e] of this._wireAnim) {
      const matched = (focusAgent && e.agent === focusAgent) || (focusAcct && e.key === focusAcct);
      if (e.exitSettled && !matched) {
        this._wireAnim.delete(key); changed = true;
      } else if (e.exitAt > 0 && (now < e.exitAt || now - e.exitAt >= WIRE_EXIT_MS)) {
        if (matched) Object.assign(e, { exitAt: 0, birthAt: 0, exitSettled: true });
        else this._wireAnim.delete(key);
        changed = true;
      } else if (e.birthAt > 0 && (now < e.birthAt || now - e.birthAt >= WIRE_ENTER_MS)) {
        if (now < e.birthAt) e.originAt = 0;
        e.birthAt = 0; changed = true;
      }
    }
    if (this._pendingBirthAgents.size > 0) {
      const unfinishedAgents = new Set();
      for (const r of this.routes.values()) {
        if (!r.done) unfinishedAgents.add(r.agent || FALLBACK_AGENT_KEY);
      }
      for (const agent of this._pendingBirthAgents.keys()) {
        if (!unfinishedAgents.has(agent)) this._pendingBirthAgents.delete(agent);
      }
    }
    const dimAt = this._stageDim.at;
    if (dimAt > 0 && (now < dimAt || now - dimAt >= PILL_DIM_MS)) {
      this._stageDim.from = this._stageDim.to;
      this._stageDim.at = 0;
      this.clearStageDimExemptions();
      changed = true;
    }
    for (const [id, f] of this.flights) {
      const prevState = f.state;
      const prevPhase = f.phase;
      this.advance(f, now);
      if (f.state !== prevState || f.phase !== prevPhase) changed = true;
      if (f.state === "gone") { this.flights.delete(id); changed = true; goneAny = true; }
    }
    if (goneAny) {
      this.trimRoutes();
      this.recompute();
    }
    // A wall-clock step back (NTP / VM resume) leaves t0 in the future: expire
    // those entries too, or they would pin the frame loop and the shake offset.
    for (const [k, t0] of this.shakes) if (now < t0 || now - t0 > 450) { this.shakes.delete(k); changed = true; }
    for (const [k, t0] of this.ticks) if (now < t0 || now - t0 > 400) { this.ticks.delete(k); changed = true; }
    let inFlightAny = false;
    let inFlightFresh = false;
    for (const r of this.routes.values()) {
      if (!r.done) {
        inFlightAny = true;
        if (!inFlightFresh) {
          const parsedTime = typeof r.time === "string" && r.time ? Date.parse(r.time) : 0;
          // Same latest-activity clock as needsFrameLoop(): a static t0 must
          // not mask a route that keeps refreshing _seenAt.
          const refAt = Math.max(Number(r.updatedAt) || 0, Number(r._seenAt) || 0, Number(r.t0) || 0) || (Number.isFinite(parsedTime) ? parsedTime : 0);
          if (!(refAt > 0 && now >= refAt && now - refAt >= FRAME_LOOP_MAX_MS)) inFlightFresh = true;
        }
        if (inFlightFresh) break;
      }
    }
    const stageMounted = !this.offline;
    const needsFlow = inFlightFresh && this.stageStyle !== "minimal";
    let needsFly = false;
    if (this.stageStyle !== "minimal") {
      for (const f of this.flights.values()) { if (f.state === "fly") { needsFly = true; break; } }
    }
    const animating = stageMounted && (needsFlow || needsFly || this.shakes.size > 0 || this.ticks.size > 0 || this.hasActiveStageTransitions(now));
    const secTick = inFlightAny && (now < this.lastSecTick || now - this.lastSecTick >= 1000);
    if (secTick) this.lastSecTick = now;
    let delivered = false;
    // The once-a-second tick only refreshes elapsed times, which only the
    // request rows show: repaint that child, not the root, stage and quota
    // panel with it. A child that cannot repaint falls back to a full wake.
    // A child-only repaint is not an animation draw: _lastAnimDrawAt stays
    // put, so the animating branch below can still paint the stage this frame.
    const childOnly = secTick && !forceNotify && !changed && this._requestsEntity && this.notifyRequests(cx2);
    if (forceNotify || changed || secTick) {
      if (childOnly) {
        delivered = true;
      } else {
        this._lastAnimDrawAt = now;
        delivered = this.notifyAll(cx2);
      }
      if (!delivered) { this.stopFrameTimer("notify-none"); this._stageDirtyOnShow = true; }
    }
    if (animating && (!(forceNotify || changed || secTick) || childOnly)) {
      if (!this.isWindowActive()) {
        this.stopFrameTimer("inactive");
        this._stageDirtyOnFocus = true;
      } else {
        this._lastAnimDrawAt = now;
        let rootRepainted = false;
        // A pure animation frame — no shake offset on a pill, and no wire
        // entrance/exit or pill dim transition whose fade lives in the static
        // layer — repaints only the animation layer. The pills, icons and port
        // dots keep their last paint, so 30 FPS motion never rebuilds them.
        const animOnly = Boolean(this._stageEntity && this._stageAnimEntity)
          && this.shakes.size === 0 && !this.hasActiveStageTransitions(now);
        if (animOnly && this.notifyStageAnim(cx2)) {
          delivered = true;
          if (perfOn) this._perfEnsure().animOnly += 1;
        } else {
          // The animation layer could not repaint: drop it so StageView falls
          // back to the merged children instead of freezing the motion.
          if (animOnly) {
            if (perfOn) this._perfEnsure().animFail += 1;
            this.releaseStageAnimEntity();
          }
          if (this._stageEntity) {
            if (!this.notifyStage(cx2)) {
              // Both contexts failed to repaint the retained stage: release it
              // first so renderBody() falls back to inline renderStageChildren()
              // and the stage truly animates again instead of spinning on a
              // dead child, then wake the root view.
              this.releaseStageEntity();
              delivered = this.notifyRoot(cx2);
              rootRepainted = delivered;
            } else {
              // A child-only repaint leaves the inline requests fallback slot
              // empty: never clear its pending flag here.
              delivered = true;
            }
          } else {
            delivered = this.notifyRoot(cx2);
            rootRepainted = delivered;
          }
        }
        // A frame that reaches no context must not keep feeding the watchdog:
        // stop the loop and let the next heartbeat rebuild it with a live cx.
        // Keep the stage dirty so a healthy heartbeat repaints what this frame
        // could not deliver (e.g. the last shake/tick just expiring).
        if (rootRepainted) {
          // A confirmed parent repaint shows both inline fallbacks at once, so
          // the two pending flags clear as a pair (mirrors _settleInlinePending).
          this._settleInlinePending(true);
        } else if (delivered) {
          this._stageInlinePending = false;
        } else { this.stopFrameTimer("deliver-none"); this._stageDirtyOnShow = true; }
      }
    }
    if (!this.needsFrameLoop()) {
      this.stopFrameTimer("needs-loop");
    }
    if (perfOn) {
      const p = this._perfEnsure();
      const dt = PERF_NOW() - perfT0;
      p.stepMsSum += dt;
      if (dt > p.stepMsMax) p.stepMsMax = dt;
      if (delivered) p.delivered += 1;
    }
    return delivered;
  }

  /** @param {any} cx2 */
  onIdleHeartbeat(cx2) {
    if (this.debugPerf) this._perfEnsure().heartbeats += 1;
    if (this._closed || this.demo) return;
    let needShowFlush = false;
    try {
      const now = Date.now();
      // When the panel was hidden on the previous probe, back off layout() FFI
      // serialization from 500ms to IDLE_VIS_HIDDEN_MS (~2.5s) unless renderBody()
      // already observed panelVisible === true in _visCache.
      if (this._lastPanelVisible === false && this._visCache?.panelVisible !== true
        && this._lastHiddenProbeAt > 0
        && now >= this._lastHiddenProbeAt && now - this._lastHiddenProbeAt < IDLE_VIS_HIDDEN_MS) {
        return;
      }
      const prevVisible = this._lastPanelVisible;
      const { winVisible, panelVisible } = this.readVisibility(true);
      this._lastHiddenProbeAt = panelVisible ? 0 : now;
      this.syncVisibility(winVisible, panelVisible);
      const winActive = this.isWindowActive();
      needShowFlush = panelVisible && (prevVisible === false || this._stageDirtyOnShow || (this._stageDirtyOnFocus && winActive));
      // Poll liveness watchdog: a hung trace loop (or one that exited without
      // a live loop behind it) must not freeze both the stage and the requests
      // list. The time check keeps this off for demos / before boot / on pause.
      if (!this._closed && !this.demo && this.configReady && this._bootPollingRequested && this.wantsTracePolling()) {
        // Guard against wall-clock rollback (NTP / VM resume) pinning the
        // watchdog in the future and suppressing restarts.
        if (this._lastPollActivityAt > 0 && now < this._lastPollActivityAt) {
          this._lastPollActivityAt = now;
        }
        if (!this._livePolling) {
          this._ensureLiveLoops(cx2);
          this._lastPollActivityAt = now;
        } else if (!this.pollPaused && !this.targetDiscovering && !this.configError
          && parseDirectGatewayUrl(this.baseUrl).ok && this._lastPollActivityAt > 0
          && now - this._lastPollActivityAt >= 60000) {
          // False-alive: the loop claims to be live but has not progressed in
          // a full minute. Retire its epoch and start a fresh poll.
          this._restartLiveLoops(cx2);
          this._lastPollActivityAt = now;
        }
      }
      // The wall clock can jump backwards (NTP / VM resume): reset the tick
      // baseline so the watchdog never freezes the loop for rollback + 2s.
      if (this._frameTimerActive && this._lastFrameTickAt > 0 && now < this._lastFrameTickAt) {
        this._lastFrameTickAt = now;
        this._frameStaleWarned = false;
      }
      // A handle that reports itself done is dead now: rebuild immediately.
      // A merely silent handle gets one heartbeat of grace so an already
      // scheduled live frame callback is not killed after a long pause.
      if (this._frameTimerActive && !this.isFrameTimerAlive()) {
        this.stopFrameTimer("heartbeat-dead");
      } else if (panelVisible && this.needsFrameLoop() && this._frameTimerActive
        && this._lastFrameTickAt > 0 && now - this._lastFrameTickAt >= 2000) {
        if (this._frameStaleWarned) this.stopFrameTimer("heartbeat-stale");
        else this._frameStaleWarned = true;
      }
      // Clear the dirty flag only after the show flush truly reached a context;
      // a failed or throwing flush keeps it set for the next heartbeat to retry.
      if (panelVisible && !this._frameTimerActive) {
        const ok = this._stepFrame(cx2, { forceNotify: needShowFlush });
        if (needShowFlush && ok) {
          this._stageDirtyOnShow = false;
          if (winActive) this._stageDirtyOnFocus = false;
        }
      } else if (needShowFlush) {
        if (this.notifyAll(cx2)) {
          this._stageDirtyOnShow = false;
          if (winActive) this._stageDirtyOnFocus = false;
        }
      }
      if (panelVisible && this.needsFrameLoop()) {
        this.ensureFrameTimer(cx2);
      }
    } catch (err) {
      if (this.debugPerf) {
        this._perfEnsure();
        this._perfLastHeartbeatErr = String(err?.message || err).slice(0, 200);
      }
      // Never kill the 500ms heartbeat itself: keep the dirty flag for the
      // next heartbeat to retry, and retire any handle proven dead.
      if (needShowFlush) this._stageDirtyOnShow = true;
      try {
        if (this._frameTimerActive && !this.isFrameTimerAlive()) this.stopFrameTimer("heartbeat-catch");
      } catch (__) {}
    }
    if (this.debugPerf) this._perfMaybeFlush(cx2);
  }

  /** @param {any} cx2 */
  onFrameTick(cx2) {
    const perfOn = this.debugPerf;
    const perfT0 = perfOn ? PERF_NOW() : 0;
    if (perfOn) {
      const p = this._perfEnsure();
      p.ticks += 1;
      if (p.lastGapAt > 0) {
        const gap = perfT0 - p.lastGapAt;
        if (gap > p.tickGapMaxMs) p.tickGapMaxMs = gap;
      }
      p.lastGapAt = perfT0;
      p.lastTickAt = perfT0;
    }
    try {
      if (this._closed || this.demo) {
        this.stopFrameTimer(this.demo ? "tick-demo" : "tick-closed");
        return;
      }
      const { winVisible, panelVisible } = this.readVisibility(false);
      this.syncVisibility(winVisible, panelVisible);
      if (!panelVisible || !this.isWindowActive()) {
        this.stopFrameTimer(!panelVisible ? "tick-panel" : "tick-inactive");
        if (panelVisible) this._stageDirtyOnFocus = true;
        return;
      }
      this._lastFrameTickAt = Date.now();
      this._frameStaleWarned = false;
      this._stepFrame(cx2);
    } catch (err) {
      if (perfOn) {
        this._perfEnsure();
        this._perfLastTickErr = String(err?.message || err).slice(0, 200);
      }
      // A throwing tick must not leave _frameTimerActive stuck at true; the
      // next heartbeat (or a fresh snapshot) can re-arm the frame loop.
      this.stopFrameTimer("tick-throw");
    } finally {
      if (perfOn) {
        const p = this._perfEnsure();
        const dt = PERF_NOW() - perfT0;
        p.tickMsSum += dt;
        if (dt > p.tickMsMax) p.tickMsMax = dt;
      }
    }
  }

  /**
   * @param {any} _props
   * @param {any} [cx]
   */
  update(_props, cx) {
    const nextBare = Boolean(_props?.bare);
    const changed = nextBare !== this.bare;
    this.bare = nextBare;
    if (changed) {
      let synced = false;
      if (typeof this._stageEntity?.set_props === "function") {
        try {
          this._stageEntity.set_props({ hostId: this._hostId, bare: this.bare });
          synced = true;
        } catch (_) {}
      }
      let animSynced = false;
      if (typeof this._stageAnimEntity?.set_props === "function") {
        try {
          this._stageAnimEntity.set_props({ hostId: this._hostId, bare: this.bare });
          animSynced = true;
        } catch (_) {}
      }
      if (!synced || (this._stageAnimEntity && !animSynced)) this.notifyStage(cx);
      let reqSynced = false;
      if (typeof this._requestsEntity?.set_props === "function") {
        try {
          this._requestsEntity.set_props({ hostId: this._hostId, bare: this.bare });
          reqSynced = true;
        } catch (_) {}
      }
      if (!reqSynced) this.notifyRequests(cx);
    }
  }

  isBare() {
    const p = props?.();
    return typeof p?.bare === "boolean" ? p.bare : Boolean(this.bare);
  }

  isWindows() {
    try { return herdrWindow?.()?.platform === "windows"; } catch (_) { return false; }
  }

  isWindowVisible() {
    try { return herdrWindow?.()?.visible !== false; } catch (_) { return true; }
  }

  isWindowActive() {
    try { return herdrWindow?.()?.active !== false; } catch (_) { return true; }
  }

  /**
   * Read panel visibility while throttling expensive `layout()` FFI serialization
   * during 30 FPS idle/animation timer ticks.
   */
  readVisibility(force = false) {
    const winVisible = this.isWindowVisible();
    const cache = this._visCache;
    if (!winVisible) {
      if (cache) {
        cache.at = Date.now();
        cache.winVisible = false;
        cache.panelVisible = false;
      }
      return { winVisible: false, panelVisible: false };
    }
    const now = Date.now();
    if (!force && cache && cache.winVisible === true && cache.panelVisible !== null && now >= cache.at && (now - cache.at) < VIS_POLL_MS) {
      return { winVisible: true, panelVisible: cache.panelVisible };
    }
    let panelVisible = true;
    try { panelVisible = isModVisibleInLayout(layout?.(), "routing"); } catch (_) { panelVisible = true; }
    if (cache) {
      cache.at = now;
      cache.winVisible = true;
      cache.panelVisible = panelVisible;
    }
    return { winVisible: true, panelVisible };
  }

  isPanelVisible() {
    return this.readVisibility(false).panelVisible;
  }

  /**
   * @param {boolean} winVisible
   * @param {boolean} panelVisible
   */
  syncVisibility(winVisible, panelVisible) {
    const prevVisible = this._lastPanelVisible;
    const visible = Boolean(winVisible && panelVisible);
    this._lastPanelVisible = panelVisible;
    if (!visible) this._stageDirtyOnShow = true;
    this.wakePausedLoops({ winVisible, panelVisible });
    if (panelVisible === true && this._quotaSleepIsBg) {
      this._quotaSleepShortened = true;
      this.wakeQuotaSleep();
    }
    if (prevVisible !== false && panelVisible === false) {
      this.stopFrameTimer("panel-hidden");
      if (this.retireHiddenFlights()) {
        this.trimRoutes();
        this.recompute();
      }
    }
  }

  /** @param {{ winVisible: boolean, panelVisible: boolean } | null} [vis] */
  wantsTracePolling(vis = null) {
    const { winVisible, panelVisible } = vis || this.readVisibility(true);
    return winVisible && (panelVisible || (this.alertsEnabled && this.backgroundPolling === "all"));
  }

  /** @param {{ winVisible: boolean, panelVisible: boolean } | null} [vis] */
  wantsQuotaPolling(vis = null) {
    const { winVisible, panelVisible } = vis || this.readVisibility(true);
    return winVisible && (panelVisible || (this.alertsEnabled && (this.backgroundPolling === "all" || this.backgroundPolling === "quota")));
  }

  /** @param {"trace" | "quota"} [kind] */
  waitForResume(kind) {
    const target = (kind ?? this._pendingResumeKind) === "quota"
      ? this._quotaPauseWaiters
      : this._tracePauseWaiters;
    return new Promise((resolve) => { target.add(resolve); });
  }

  waitForTraceResume() {
    const prev = this._pendingResumeKind;
    this._pendingResumeKind = "trace";
    try {
      return this.waitForResume("trace");
    } finally {
      this._pendingResumeKind = prev;
    }
  }

  waitForQuotaResume() {
    const prev = this._pendingResumeKind;
    this._pendingResumeKind = "quota";
    try {
      return this.waitForResume("quota");
    } finally {
      this._pendingResumeKind = prev;
    }
  }

  /**
   * @param {any} cx
   * @param {number} ms
   * @param {Set<any>} waiters
   */
  sleepWithWaiters(cx, ms, waiters) {
    if (this._closed) return Promise.resolve();
    /** @type {any} */
    let resolveWake;
    const wakeP = new Promise((r) => {
      resolveWake = r;
      waiters.add(r);
    });
    let sleepP;
    if (cx?.sleep) {
      try {
        // A throwing/rejecting host sleep must not freeze poll/backoff loops:
        // swallow it so the race degrades to an immediate wake.
        sleepP = Promise.resolve(cx.sleep(ms)).catch(() => {});
      } catch (_) {
        sleepP = Promise.resolve();
      }
    } else {
      sleepP = Promise.resolve();
    }
    // Race the two raw waiters first, then put ONLY the winner through the
    // timeout wrapper. An early wake (or close()) settles `inner`, and
    // raceWithTimeout's .then() cancels the ms+2000 fallback timer at once,
    // so no timer leaks after an early wake.
    const inner = Promise.race([sleepP, wakeP]);
    return this.raceWithTimeout(cx, inner, ms + 2000, "sleepWithWaiters")
      .catch(() => {})
      .finally(() => {
        waiters.delete(resolveWake);
      });
  }

  /** @param {Set<any>} waiters */
  drainWaiters(waiters) {
    if (!waiters.size) return;
    const list = [...waiters];
    waiters.clear();
    for (const resolve of list) resolve();
  }

  /** @param {{ winVisible: boolean, panelVisible: boolean } | null} [vis] */
  wakePausedLoops(vis = null) {
    if (!this._tracePauseWaiters.size && !this._quotaPauseWaiters.size) return;
    const cur = vis || this.readVisibility(true);
    if (this._tracePauseWaiters.size && this.wantsTracePolling(cur)) {
      this.drainWaiters(this._tracePauseWaiters);
    }
    if (this._quotaPauseWaiters.size && this.wantsQuotaPolling(cur)) {
      this.drainWaiters(this._quotaPauseWaiters);
    }
  }
  wakeBackoff() { this.drainWaiters(this._backoffWaiters); }
  wakeQuotaSleep() { this.drainWaiters(this._quotaSleepWaiters); }

  retireHiddenFlights() {
    if (!this.flights.size) return false;
    let retired = false;
    for (const [id] of this.flights) {
      const r = this.routes.get(id);
      if (!r || r.done) {
        this.flights.delete(id);
        retired = true;
      }
    }
    if (retired) this._stageDirtyOnShow = true;
    return retired;
  }

  /**
   * @param {any} cx
   * @param {(cx: any) => any} fn
   */
  spawnAction(cx, fn) {
    if (this._closed) return;
    const run = async (/** @type {any} */ cx2) => {
      if (this._closed) return;
      try {
        await fn(cx2);
      } catch (e) {
        if (!this._closed) throw e;
      }
    };
    /**
     * @param {any} cand
     * @param {boolean} tryOwner
     */
    const trySpawn = (cand, tryOwner) => {
      if (typeof cand?.spawn !== "function") return false;
      if (tryOwner) {
        try {
          cand.spawn(run, { owner: this });
          return true;
        } catch (_) {}
      }
      try {
        cand.spawn(run);
        return true;
      } catch (_) {
        return false;
      }
    };
    if (trySpawn(cx, true)) return;
    const fallbackCx = this.rootCx();
    if (fallbackCx && fallbackCx !== cx && trySpawn(fallbackCx, true)) return;
    void run(fallbackCx || cx).catch(() => {});
  }

  /** @param {any} cx */
  closeMenus(cx) {
    const wasOpen = Boolean(this.agentMenu || this.gatewayMenuOpen || this.addGatewayOpen || this.profileMenuOpen || this.usagePopoverOpen || this.brandStage);
    this.agentMenuGen += 1;
    this.agentMenu = null;
    this._agentSearchQuery = "";
    try { this._agentSearchInput?.blur?.(); } catch (_) {}
    try {
      if (this._agentSearchInput?.value?.()) this._agentSearchInput.set_value?.("");
    } catch (_) {}
    this.gatewayMenuOpen = false;
    this.profileMenuOpen = false;
    this.profileMenuError = "";
    this.usagePopoverOpen = false;
    this._pendingDeleteGatewayId = null;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.blurAndClearGatewayInputs?.();
    this.resetBrandZone();
    if (wasOpen && !this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
  }

  /** @param {any} n */
  fmtTok(n) { return fmtTokValue(n); }
  /** @param {any} ms */
  fmtMs(ms) { return fmtMsValue(ms); }
  /** @param {number} ms */
  fmtElapsed(ms) { return fmtElapsedValue(ms); }
  /** @param {any} r */
  toksPerS(r) { return toksPerSValue(r); }
  /** @param {any} r */
  cacheHit(r) { return cacheHitValue(r); }
  /** @param {number} ms */
  fmtAgo(ms) { return fmtCheckAgo(ms); }
  /** @param {any} iso */
  fmtUntil(iso) { return fmtUntilText(iso); }

  /** @param {any} [ids] */
  trimRoutes(ids) {
    if (Array.isArray(ids)) {
      const kept = new Set(ids);
      for (const [id, r] of this.routes) {
        if (!r.done && !kept.has(id)) {
          this.routes.delete(id);
          this.flights.delete(id);
        }
      }
    }
    const removable = [...this.routes.entries()]
      .filter(([id, r]) => r.done && !this.flights.has(id))
      .sort((a, b) => routeOrderKey(a[1]) - routeOrderKey(b[1]))
      .map(([id]) => id);
    const keepDone = Math.max(0, 60 - (this.routes.size - removable.length));
    for (const id of removable.slice(0, Math.max(0, removable.length - keepDone))) {
      this.routes.delete(id);
    }
  }

  /**
   * @param {any} s
   * @param {number} px
   * @param {boolean} [bold]
   */
  estTextW(s, px, bold = false) {
    const str = String(s || "");
    if (!str) return 0;
    const cache = this._estWCache;
    const key = cache ? `${px}|${bold ? 1 : 0}|${str}` : "";
    if (cache) {
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
    }
    let w = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) { w += px * 1.00; i++; continue; }
      }
      if (c > 255) { w += px * 1.00; continue; }
      const ch = str[i];
      if (ch === "m" || ch === "w") w += px * 0.80;
      else if (ch === "M" || ch === "W" || ch === "G" || ch === "O" || ch === "Q" || ch === "D" || ch === "%") w += px * 0.78;
      else if (c >= 65 && c <= 90) w += px * 0.67;
      else if (c >= 48 && c <= 57) w += px * 0.56;
      else if (ch === "-") w += px * 0.38;
      else if (
        ch === "i" || ch === "I" || ch === "l" || ch === "." || ch === "," ||
        ch === ":" || ch === ";" || ch === "|" || ch === "!" || ch === "(" ||
        ch === ")" || ch === "[" || ch === "]" || ch === " " || ch === "t" ||
        ch === "f" || ch === "r" || ch === "j"
      ) w += px * 0.33;
      else w += px * 0.53;
    }
    if (bold) w *= 1.04;
    const res = w > 0 ? Math.ceil(w) + 1 : 0;
    if (cache) cache.put(key, res);
    return res;
  }

  /**
   * Monospace font spec for request timestamps (Herdr's bundled JetBrains Mono:
   * dotted zero and fixed tabular advance across macOS, Windows, and Linux).
   * @returns {{ family: string, size: number }}
   */
  timeFontSpec() {
    return { family: "JetBrains Mono", size: 9.5 };
  }

  /** @param {any} s */
  timeTextW(s) {
    const str = String(s || "");
    if (!str) return 0;
    const { size } = this.timeFontSpec();
    return Math.max(this.estTextW(str, 10, false), Math.ceil(str.length * size * 0.60));
  }

  /**
   * Toggle a request diagnostic tag filter (mutually exclusive with agent/account/source filters).
   * @param {string} tag
   * @param {any} [cx]
   * @param {any} [meta]
   * @param {boolean} [fromChild] the click came from a retained RequestsView row
   */
  toggleTagFilter(tag, cx, meta = null, fromChild = false) {
    if (!tag) return;
    this.selectedTag = this.selectedTag === tag ? null : tag;
    this.selectedTagMeta = this.selectedTag ? meta : null;
    this.selectedAgent = null;
    this.selectedAcct = null;
    this.selectedSource = null;
    this.notifyAll(cx, fromChild);
  }

  /** @param {any} t @param {any} sf */
  renderMaskedToggle(t, sf) {
    const color = this.masked ? t.dim : t.accent;
    const saveWarn = !this.demo && this._maskSaveFailed;
    const pal = saveWarn ? statusPalette(t) : null;
    return h_flex().id("toggle-masked").h(20).px(6).gap(4).rounded(5).items_center().flex_none()
      .bg(this.masked ? sf.panelBg : sf.chipBg).border(1).border_color(saveWarn ? pal.err : t.border).text_color(saveWarn ? pal.err : color)
      .cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(saveWarn
        ? "Preference not saved — restart restores the last saved setting"
        : (this.masked ? "Privacy masking ON — click to reveal account names, plans & usage" : "Privacy masking OFF — click to mask account names, plans & usage"))
      .on_click((_, cx2) => { cx2?.stop_propagation?.(); this.toggleMasked(cx2); })
      .child(svg(`mods/routing/icons/${this.masked ? "eye-off" : "eye"}.svg`).size(11).flex_none().text_color(saveWarn ? pal.err : color))
      .child(div().text_size(9.5).flex_none().child(this.masked ? "Masked" : "Shown"))
      .when(saveWarn, row => row.child(div().text_size(9.5).flex_none().text_color(pal.err).child("· not saved")));
  }

  /**
   * @param {any} s
   * @param {number} px
   * @param {number} budget
   * @param {boolean} [bold]
   */
  fitText(s, px, budget, bold = false) {
    s = String(s || "");
    if (!s || budget <= 0) return "";
    const cache = this._fitCache;
    const cap = Math.floor(budget);
    const key = cache ? `${px}|${bold ? 1 : 0}|${cap}|${s}` : "";
    if (cache) {
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
    }
    /** @param {string} str */
    const w = (str) => this.estTextW(str, px, bold);
    let out = s;
    if (w(out) > cap) {
      const ell = "\u2026";
      if (w(ell) <= cap) {
        let lo = 0, hi = s.length;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (w(`${s.slice(0, mid)}${ell}`) <= cap) lo = mid; else hi = mid;
        }
        if (lo > 0) {
          const lastCode = s.charCodeAt(lo - 1);
          if (lastCode >= 0xd800 && lastCode <= 0xdbff) lo -= 1;
        }
        if (lo > 0) {
          out = `${s.slice(0, lo)}${ell}`;
        } else {
          let loPlain = 0, hiPlain = s.length;
          while (hiPlain - loPlain > 1) {
            const mid = (loPlain + hiPlain) >> 1;
            if (w(s.slice(0, mid)) <= cap) loPlain = mid; else hiPlain = mid;
          }
          out = s.slice(0, loPlain);
        }
      } else {
        let lo = 0, hi = s.length;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (w(s.slice(0, mid)) <= cap) lo = mid; else hi = mid;
        }
        out = s.slice(0, lo);
      }
    }
    if (cache) cache.put(key, out);
    return out;
  }

  derivedViews() {
    const routes = this.routes;
    const ver = routes._ver | 0;
    const len = routes.size;
    const memo = this._derived;
    if (memo && memo.map === routes && memo.ver === ver && memo.len === len) {
      const snap = memo.snap;
      let i = 0;
      let same = true;
      for (const r of routes.values()) {
        if (
          snap[i] !== r ||
          snap[i + 1] !== (r.done ? 1 : 0) ||
          snap[i + 2] !== (r.status || 0) ||
          snap[i + 3] !== (r.tries?.length || 0) ||
          snap[i + 4] !== (r.session ?? "") ||
          snap[i + 5] !== (r.conv ?? "")
        ) {
          same = false;
          break;
        }
        i += 6;
      }
      if (same) return memo;
    }
    const snap = new Array(len * 6);
    const sortedRoutes = new Array(len);
    let i = 0;
    let j = 0;
    for (const r of routes.values()) {
      sortedRoutes[j++] = r;
      snap[i] = r;
      snap[i + 1] = r.done ? 1 : 0;
      snap[i + 2] = r.status || 0;
      snap[i + 3] = r.tries?.length || 0;
      snap[i + 4] = r.session ?? "";
      snap[i + 5] = r.conv ?? "";
      i += 6;
    }
    sortedRoutes.sort((a, b) => routeOrderKey(b) - routeOrderKey(a));
    const distinctSources = new Set();
    for (const r of sortedRoutes) {
      const sid = normalizeSourceId(r);
      if (sid) distinctSources.add(sid);
    }
    const recentAll = sortedRoutes.filter((r) => r.done).slice(0, 40);
    const out = {
      map: routes,
      ver,
      len,
      snap,
      sortedRoutes,
      distinctSources,
      inFlightAll: sortedRoutes.filter((r) => !r.done),
      recentAll,
      errorRoutes: recentAll.filter((r) => r.status && r.status >= 400),
    };
    this._derived = out;
    return out;
  }

  stageRenderState(t, preDerived) {
    // Derived once and cached by stageDerived(): the seat hues only need the
    // light/dark flag. The frame's already-fetched theme and derived state are
    // reused when given, so the render loop pays one lookup per layer.
    const d = preDerived || this.stageDerived(t);
    return {
      liveAgents: d.liveAgents, liveSeats: d.liveSeats, hasLive: d.hasLive,
      hovering: d.hovering, focusAgent: d.focusAgent, focusAcct: d.focusAcct,
    };
  }

  /**
   * Resolve filtered request slices and header summary state.
   * @param {ReturnType<Routing["derivedViews"]>} [views]
   */
  requestsFilterState(views = this.derivedViews()) {
    const inFlightAllUnfiltered = views.inFlightAll;
    const distinctSources = views.distinctSources;
    const showRowSourceBar = distinctSources.size > 1 || Boolean(this.selectedSource);
    const filtering = Boolean(this.selectedAgent || this.selectedAcct || this.selectedSource || this.selectedTag);
    /** @param {any} r */
    const matchesFilter = (r) => {
      if (this.selectedAgent && (r.agent || FALLBACK_AGENT_KEY) !== this.selectedAgent) return false;
      if (this.selectedAcct) {
        const hit = (r.tries || []).some((/** @type {any} */ tr) =>
          tr.id === this.selectedAcct || this.seatEntry(r, tr)?.key === this.selectedAcct);
        if (!hit) return false;
      }
      if (this.selectedSource && normalizeSourceId(r) !== this.selectedSource) return false;
      if (this.selectedTag && !matchesRouteTag(r, this.selectedTag)) return false;
      return true;
    };
    const routes = filtering ? views.sortedRoutes.filter(matchesFilter) : views.sortedRoutes;
    const inFlightAll = filtering ? routes.filter((r) => !r.done) : inFlightAllUnfiltered;
    const recentAll = filtering ? routes.filter((r) => r.done).slice(0, 40) : views.recentAll;
    const errorRoutes = recentAll === views.recentAll
      ? views.errorRoutes
      : recentAll.filter((r) => r.status && r.status >= 400);
    if ((this.statusFilter === "active" && !inFlightAll.length) || (this.statusFilter === "error" && !errorRoutes.length)) {
      this.statusFilter = null;
    }
    const activeFilter = this.statusFilter;
    const inFlight = activeFilter === "error" ? [] : inFlightAll;
    const recent = activeFilter === "active" ? [] : (activeFilter === "error" ? errorRoutes : recentAll);
    const filterLabel = this.selectedAgent ? agentLabel(this.selectedAgent)
      : (this.selectedAcct
        ? this.seatDisplayName(this.acctOf(this.selectedAcct) || { key: this.selectedAcct })
        : (this.selectedTag ? (this.selectedTagMeta?.rawLabel || formatRouteTagLabel(this.selectedTag)) : ""));
    // Masked: the chip label and its tooltip may carry a custom kind/why/effort
    // string, so they go through the same redaction as every other diagnostic
    // string, with the gateway host context, the clicked route's own redact
    // hosts (saved in selectedTagMeta — so the chip stays redacted even after
    // history trimming leaves zero matching routes), plus the providers of the
    // routes the tag currently matches (a custom kind naming a provider bare
    // domain is redacted here too); the selectedTag itself stays the raw key.
    let filterRedactHosts = gatewayRedactHosts(this);
    if (this.masked && filterLabel && this.selectedTag) {
      for (const h of (this.selectedTagMeta?.redactHosts || [])) {
        if (h && !filterRedactHosts.includes(h)) filterRedactHosts.push(h);
      }
      for (const r of routes) {
        const prov = nonLoopbackProviderHost(r?.provider);
        if (prov && !filterRedactHosts.includes(prov)) filterRedactHosts.push(prov);
      }
    }
    const filterLabelShown = (this.masked && filterLabel && !this.selectedAgent && !this.selectedAcct)
      ? (String(this.selectedTag || "").startsWith("folder:") ? "folder" : redactDisplayText(filterLabel, filterRedactHosts, this.gatewayApiKey || null))
      : filterLabel;
    const sourceOnlyFilter = !this.selectedAgent && !this.selectedAcct && !this.selectedTag && Boolean(this.selectedSource);
    const hasFilter = Boolean(filterLabel) || sourceOnlyFilter;
    return {
      showRowSourceBar,
      inFlightAll,
      recentAll,
      errorRoutes,
      activeFilter,
      inFlight,
      recent,
      filterLabel,
      filterLabelShown,
      sourceOnlyFilter,
      hasFilter,
    };
  }

  /**
   * Render `#requests-wrap` with `#requests-list` and `Scrollbar.vertical("requests-list")`.
   * `fromChild` marks the retained RequestsView caller: the rows it builds get
   * click handlers whose event cx belongs to the child, so those must only
   * confirm a parent wake-up through a known Routing cx (see notifyRoot). The
   * inline caller leaves it false and keeps the real parent cx fallback.
   * @param {any} [opts]
   */
  renderRequestsSection(opts = null) {
    const t = opts?.t || /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
    const pal = opts?.pal || statusPalette(t);
    const bare = typeof opts?.bare === "boolean" ? opts.bare : this.isBare();
    const sf = opts?.sf || surfaceTokens(t, bare);
    const g = opts?.g || this.geometry();
    const now = opts?.now ?? Date.now();
    const reqState = opts?.reqState || this.requestsFilterState();
    const fromChild = Boolean(opts?.fromChild);
    const { showRowSourceBar, activeFilter, inFlight, recent, hasFilter } = reqState;
    const rowCtx = { t, pal, sf, g, now, showRowSourceBar, fromChild };
    /** @type {import("gpui-kit").Element[]} */
    const listRows = [];
    for (const r of inFlight) listRows.push(this.renderRequestRow(r, rowCtx));
    for (const r of recent) listRows.push(this.renderRequestRow(r, rowCtx));
    if (!inFlight.length && !recent.length) {
      listRows.push(div().flex_none().px(2).py(12).text_size(11).text_color(t.dim).child((hasFilter || activeFilter) ? "No matching requests." : "No request yet."));
    }
    return div().id("requests-wrap").relative().flex_1().min_h(0)
      .child(
        v_flex().id("requests-list").absolute().inset_0()
          .overflow_y_scroll().when(Boolean(this.requestsScroll), el => el.track_scroll(this.requestsScroll))
          .px(10).pb(4).gap(0)
          .children(listRows),
      )
      .child(Scrollbar.vertical("requests-list").absolute().inset_0());
  }

  /** @param {import("./utils.js").UsagePeriod} period @param {any} cx */
  selectUsagePeriod(period, cx) {
    if (this._closed || this.demo || this.offline || this.masked || this.usagePeriod === period) return;
    this.usagePeriod = period;
    void this.fetchUsage(this.rootCx(cx), period, { force: true });
    this.notifyUsageFooter(cx);
  }

  /** @param {any} t @param {any} sf @param {boolean} narrow */
  renderUsagePeriods(t, sf, narrow) {
    const current = this.usagePeriod;
    if (narrow) {
      const { label, title } = USAGE_PERIOD_DISPLAY[current];
      return h_flex().id("footer-usage-period-cycle").h(20).rounded(5).px(6).items_center().flex_none()
        .bg(sf.chipBg).border(1).border_color(t.border).text_size(9.5).text_color(t.foreground)
        .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(`${title} — click to switch period`)
        .on_click((_, cx2) => {
          cx2.stop_propagation();
          const next = (USAGE_PERIODS.indexOf(this.usagePeriod) + 1) % USAGE_PERIODS.length;
          this.selectUsagePeriod(USAGE_PERIODS[next], cx2);
        })
        .child(label);
    }
    return h_flex().id("footer-usage-periods").h(20).rounded(5).p(2).gap(2).items_center().flex_none()
      .bg(sf.panelBg).border(1).border_color(t.border)
      .children(USAGE_PERIODS.map(period => {
        const selected = period === current;
        const { label, title } = USAGE_PERIOD_DISPLAY[period];
        // Compensate for the selected border so the control does not resize.
        return h_flex().id(`footer-usage-period-${period}`).h_full().px(selected ? 4 : 5).rounded(3)
          .items_center().flex_none().text_size(10).text_color(selected ? t.foreground : t.dim)
          .when(selected, el => el.bg(sf.chipBg).border(1).border_color(t.border).hover(s => s.bg(t.hover)))
          .when(!selected, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
          .cursor_pointer().tooltip(title)
          .on_click((_, cx2) => { cx2.stop_propagation(); this.selectUsagePeriod(period, cx2); })
          .child(label);
      }));
  }

  /** @param {any} t @param {any} pal @param {any} sf @param {number} panelW */
  renderFooterSummary(t, pal, sf, panelW) {
    const callsBase = `${this.totals.requests} calls`
      + (this.totals.rerouted > 0 ? ` · ${this.totals.rerouted} retried` : "");
    // Option A: masking hides both the usage figures and their controls.
    if (this.masked || (!this.usageSupported && Object.keys(this.usageByPeriod).length === 0)) {
      return div().id("footer-summary").text_size(10).text_color(t.dim).truncate().flex_1().min_w(0)
        .child(callsBase);
    }
    const period = this.usagePeriod;
    const cached = this.usageByPeriod[period];
    const u = period === "today" && cached?.dayKey && cached.dayKey !== usageDayKey() ? null : cached;
    const narrow = panelW < 360;
    const callsTxt = panelW >= 390 ? callsBase : `${this.totals.requests} calls`;
    const retryNote = (this.totals.rerouted > 0 && panelW < 390) ? ` (${this.totals.rerouted} retried in session)` : "";
    const title = USAGE_PERIOD_DISPLAY[period].title;
    const tokens = u ? fmtUsageTok(u.totalTokens) : "…";
    const toggleUsage = (_, cx2) => {
      if (this.offline || this.masked) return;
      cx2.stop_propagation?.();
      const next = !this.usagePopoverOpen;
      this.closeMenus(cx2);
      this.usagePopoverOpen = next;
      if (next) {
        try { this._menuFocus?.focus?.(); } catch (_) {}
        if (typeof cx2?.timer?.after === "function") {
          const focusUsage = () => {
            if (this._closed || !this.usagePopoverOpen) return;
            try { this._menuFocus?.focus?.(); } catch (_) {}
          };
          try { cx2.timer.after(0, focusUsage, { owner: this }); } catch (_) {
            try { cx2.timer.after(0, focusUsage); } catch (_) {}
          }
        }
        const curU = this.usageByPeriod?.[this.usagePeriod];
        const staleDay = this.usagePeriod === "today" && Boolean(curU?.dayKey && curU.dayKey !== usageDayKey());
        if (!curU || staleDay || !this.usageDetailByPeriod?.[this.usagePeriod]) {
          const p = this.fetchUsage?.(this.rootCx(cx2), this.usagePeriod, { force: true });
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      }
      cx2.notify();
    };
    const tip = u
      ? `${title}: ${fmtIntCommas(u.calls)} calls · ${tokens} tokens (In ${fmtUsageTok(u.input)} · Out ${fmtUsageTok(u.output)} · Cache ${fmtUsageTok(u.cacheRead + u.cacheWrite)}) · ${fmtUsageCost(u.cost)}${retryNote}`
      : `${title}: …${retryNote}`;
    const dot = () => div().text_size(10).text_color(t.dim).flex_none().child("·");
    return h_flex().id("footer-summary").gap(narrow ? 3 : 4).items_center().flex_1().min_w(0).overflow_hidden()
      .tooltip(tip)
      .child(div().text_size(10).text_color(t.dim).min_w(0).truncate().child(callsTxt))
      .child(dot())
      .child(this.renderUsagePeriods(t, sf, narrow))
      .child(dot())
      .child(div().id("footer-usage-tokens").text_size(10).text_color(t.muted).flex_none().whitespace_nowrap()
        .cursor_pointer().on_click(toggleUsage).child(tokens))
      .child(dot())
      .child(div().id("footer-usage-cost").text_size(10).text_color(pal.ok).flex_none().whitespace_nowrap()
        .cursor_pointer().on_click(toggleUsage).child(u ? fmtUsageCost(u.cost, panelW < 275) : "…"));
  }

  /** @param {any} t @param {any} pal @param {any} sf @param {number} panelW */
  renderFooter(t, pal, sf, panelW) {
    const alertsColor = this.alertsEnabled ? t.accent : t.dim;
    return h_flex().px(12).py(6).gap(6).items_center().border_t(1).border_color(t.border)
      .child(this.renderFooterSummary(t, pal, sf, panelW))
      .child(h_flex().id("toggle-alerts").h(20).px(6).gap(4).rounded(5).items_center().flex_none()
        .cursor_pointer()
        .bg(this.alertsEnabled ? sf.chipBg : sf.panelBg).border(1).border_color(t.border).text_color(alertsColor)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(this.alertsEnabled
          ? `Quota & error notifications ON (background polling: ${this.backgroundPolling}) — click to mute`
          : "Notifications muted (background polling paused when hidden) — click to enable")
        .on_click((_, cx2) => { cx2.stop_propagation(); this.toggleAlerts(cx2); })
        .child(svg(`mods/routing/icons/${this.alertsEnabled ? "bell" : "bell-off"}.svg`).size(10.5).flex_none().text_color(alertsColor))
        .child(div().text_size(10).child(this.alertsEnabled ? "Alerts" : "Muted")));
  }

  renderBody() {
    // Keep render() strictly pure: read visibility without scheduling host timers
    // or mutating polling/frame lifecycles; onIdleHeartbeat owns visibility sync
    // and deferred _stageDirtyOnShow flushes.
    this.readVisibility(false);
    const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
    const pal = statusPalette(t);
    const bare = this.isBare();
    const sf = surfaceTokens(t, bare);
    const now = Date.now();
    const g = this.geometry();
    const panelW = this.viewportWidth?.() || (g.W + 34);
    const views = this.derivedViews();
    const animNow = this.demo ? 620 : now;
    const stageDerived = this._stageEntity ? null : this.stageDerived(t);
    const stageChild = this._stageEntity
      ? this._stageEntity
      : this.renderStageChildren({ t, pal, sf, g, ...this.stageRenderState(t, stageDerived), derived: stageDerived, animNow, now });
    // The animation layer is only mounted alongside a live StageView: without
    // it the inline/merged stage already paints both layers itself.
    const stageAnimChild = (this._stageEntity && this._stageAnimEntity) ? this._stageAnimEntity : null;

    const reqState = this.requestsFilterState(views);
    const {
      inFlightAll, recentAll, errorRoutes, activeFilter,
      filterLabel, filterLabelShown, sourceOnlyFilter, hasFilter,
    } = reqState;
    const list = this._requestsEntity
      ? this._requestsEntity
      : this.renderRequestsSection({ t, pal, sf, g, bare, now, fromChild: false, reqState: { ...reqState, filterLabelShown } });

    const cliCtrl = this.cliControlState();
    const rawRemote = this.safeHeaderTargetLabel();
    const showGatewayMenu = Boolean(this.gatewayMenuOpen);
    const showProfileMenu = !this.demo && !this.offline && Boolean(this.profileMenuOpen) && cliCtrl.writable;
    const showUsagePopover = !this.masked && !this.offline && Boolean(this.usagePopoverOpen);
    const showAgentMenu = !this.offline && Boolean(this.agentMenu && cliCtrl.writable);
    const showQuotaHover = !this.offline && !this.quotaOpen && Boolean(this.hoveredQuotaProv && this.quotas?.[this.hoveredQuotaProv]) && !this.agentMenu && !showGatewayMenu && !showProfileMenu && !showUsagePopover;
    const hoveredSeat = (!this.offline && !this.agentMenu && !showGatewayMenu && !showProfileMenu && !showUsagePopover && !showQuotaHover && this.hoveredAcct) ? this.acctOf(this.hoveredAcct) : null;
    const hoveredAgentObj = (!this.offline && !this.agentMenu && !showGatewayMenu && !showProfileMenu && !showUsagePopover && !showQuotaHover && !hoveredSeat && this.hoveredAgent) ? (this.agents.find((a) => a.id === this.hoveredAgent) || null) : null;
    const popoverChildren = (showGatewayMenu || showProfileMenu || showUsagePopover || showAgentMenu || showQuotaHover || Boolean(hoveredSeat) || Boolean(hoveredAgentObj)) ? this.renderPopovers(t, g, bare, sf) : [];
    const brandZone = this.renderBrandZone(t, cliCtrl, rawRemote, bare, sf);
    const showBrandNotes = this.brandStage === "card" && !this.demo && Boolean(this.modVersion);
    const refreshBusy = Boolean(this.traceBusy || this.quotaBusy);
    const gwSpec = this.gatewayToggleSpec(g);
    const gwBtn = this.renderGatewayToggle(t, g);
    const syncBtn = !this.offline
      ? h_flex().id("refresh-all").w(22).h_full().items_center().justify_center().flex_none()
        .cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_, cx2) => {
          cx2.stop_propagation();
          this.spawnAction(cx2, async (/** @type {any} */ cx3) => {
            const trace = this.refreshAll(cx3);
            await Promise.allSettled([trace, this.quotaInFlight]);
          });
        })
        .tooltip(refreshBusy ? "Refreshing…" : "Refresh trace & quotas")
        .child(svg("mods/routing/icons/sync.svg").size(11.5).flex_none()
          .text_color(refreshBusy ? t.accent : t.dim)
          .when(refreshBusy, ic => ic.loop("opacity", { from: 0.4, to: 1.0, period: 800 })))
      : null;
    const controlGroup = (gwBtn || syncBtn)
      ? h_flex().id("header-control-group").h(22).rounded(6).items_center().overflow_hidden()
        .bg(sf.chipBg).border(1).border_color(t.border).min_w(0)
        .when(Boolean(gwBtn), el => el.child(gwBtn))
        .when(Boolean(gwBtn && syncBtn), el => el.child(div().id("header-control-divider").w(1).h_full().bg(t.border).flex_none()))
        .when(Boolean(syncBtn), el => el.child(syncBtn))
      : null;
    return div().relative().size_full().min_h(0).overflow_hidden().text_color(t.foreground)
      .when(!bare, el => el.bg(t.surface))
      .on_hover((isOn, cx2) => {
        if (!isOn) {
          let changed = false;
          let stageChanged = false;
          if (this.stageHovered) { this.stageHovered = false; changed = true; stageChanged = true; }
          if (this.hoveredAgent !== null) { this.hoveredAgent = null; this.cancelAgentMenuPrefetch?.(); changed = true; stageChanged = true; }
          if (this.hoveredAcct !== null) { this.hoveredAcct = null; changed = true; stageChanged = true; }
          if (this.hoveredQuotaProv !== null) { this.hoveredQuotaProv = null; changed = true; }
          if (this.brandStage || this.brandHovered.size) { this.resetBrandZone(); changed = true; }
          if (changed) {
            if (stageChanged) this.notifyRootAndStage(cx2);
            else cx2.notify();
          }
        }
      })
      .on_mouse_down("left", (_e, cx2) => {
        if (this.brandStage || this.brandHovered.size) {
          this.resetBrandZone();
          cx2.notify();
        }
      })
      .on_mouse_up("left", (_e, cx2) => { this.clearDragState(cx2); })
      .on_window_mouse_up("left", (_e, cx2) => {
        if (this.dragProvider === null && this.dragAcct === null) return;
        const seq = this.dragSeq || 0;
        try {
          cx2?.timer?.after?.(0, (cx3) => {
            if (this._closed) return;
            if ((this.dragSeq || 0) === seq) this.clearDragState(cx3);
          });
        } catch (_) {}
      })
      .child(v_flex().id("routing-main").size_full()
        .on_size_change((size, cx2) => {
          const rawW = Number(size?.width);
          const rawH = Number(size?.height);
          let changed = false;
          if (Number.isFinite(rawW) && rawW > 0) {
            const prevW = this._rawPanelWidth || 0;
            // The footer re-lays out at the 360 and 275 breakpoints in logical
            // pixels: a sub-pixel move that crosses one must apply despite the
            // 1px tolerance (e.g. 359.75 -> 360.25 or 275.25 -> 274.75).
            const sObj = /** @type {any} */ (settings);
            const z = Number(typeof sObj === "function" ? sObj()?.zoom : sObj?.zoom);
            const zoom = Number.isFinite(z) && z > 0 ? z : 1;
            const crossed = (bp) => (prevW / zoom < bp) !== (rawW / zoom < bp);
            if (Math.abs(rawW - prevW) >= 1 || crossed(360) || crossed(275)) {
              this._rawPanelWidth = rawW;
              changed = true;
            }
          }
          if (Number.isFinite(rawH) && rawH > 0 && Math.abs(rawH - (this._rawPanelHeight || 0)) >= 2) {
            this._rawPanelHeight = rawH;
            changed = true;
          }
          if (changed) cx2.notify();
        })
        .child((bare
          ? h_flex().h(32).flex_none().px(HEADER_GUTTER).gap(8).items_center()
          : h_flex().px(HEADER_GUTTER).pt(HEADER_TOP).pb(6).gap(8).items_center())
          .child(brandZone)
          .child(div().flex_1().min_w(6))
          .child(h_flex().id("header-actions").items_center().gap(6).min_w(0)
            .when(Boolean(gwSpec?.compact), el => el.flex_none())
            .when(Boolean(controlGroup), el => el.child(controlGroup))))
        .when(Boolean(this.offline), el => {
          const showRecovery = this.hasRecoverableFault();
          const canStartLocal = !this.remote && this.cliControlState().targetOk;
          const startErrText = this.formatStartGatewayError();
          const startErrColor = this.startGatewayError?.kind === "pending" ? pal.warn : pal.err;
          return el.child(v_flex().px(12).py(16).gap(10)
            .child(div().text_size(11.5).text_color(t.muted).child(this.offline))
            .when(showRecovery, box => box.child(h_flex().gap(6).items_center().flex_wrap()
              .child(div().id("offline-retry").px(8).py(3).rounded(5).text_size(10.5).font_medium()
                .bg(sf.chipBg).border(1).border_color(t.border).text_color(t.foreground)
                .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.selected))
                .tooltip(this.demo
                  ? "Reload demo.json"
                  : (this.configError || this.explicitBaseUrl
                    ? "Retry trace connection"
                    : "Re-discover gateway.json & retry trace connection"))
                .on_click((_, cx2) => { cx2.stop_propagation(); this.spawnRecovery(cx2, (/** @type {any} */ cx3) => this.retryGateway(cx3)); })
                .child("Retry"))
              .when(canStartLocal, row => row
                .child(div().id("start-magpie").px(8).py(3).rounded(5).text_size(10.5).font_medium()
                  .bg(t.accent).text_color(t.canvas)
                  .when(this.startingGateway, btn => btn.opacity(0.55))
                  .when(!this.startingGateway, btn => btn.cursor_pointer().hover(s => s.opacity(0.85)))
                  .tooltip("Start local Magpie gateway (daemon / tray)")
                  .on_click((_, cx2) => { cx2.stop_propagation(); this.spawnRecovery(cx2, (/** @type {any} */ cx3) => this.startMagpie(cx3), { local: true }); })
                  .child(this.startingGateway ? "Starting…" : "Start Magpie")))
              .child(div().flex_1().min_w(4))
              .child(this.renderMaskedToggle(t, sf))))
            .when(Boolean(startErrText), box => box.child(
              div().id("start-magpie-error").text_size(10).text_color(startErrColor).child(startErrText))));
        })
        .when(!this.offline, (/** @type {import("gpui-kit").NativeElement} */ el) => el
          .child(div().id("stage-card").relative().mx(10).mb(8).p(6).rounded(10).bg(sf.cardBg).border(1).border_color(t.border)
            .on_hover((isOn, cx2) => {
              let changed = false;
              let stageChanged = false;
              if (this.stageHovered !== isOn) { this.stageHovered = isOn; changed = true; }
              if (!isOn) {
                if (this.hoveredAgent !== null) { this.hoveredAgent = null; this.cancelAgentMenuPrefetch?.(); changed = true; stageChanged = true; }
                if (this.hoveredAcct !== null) { this.hoveredAcct = null; changed = true; stageChanged = true; }
              }
              if (changed) {
                if (stageChanged) this.notifyRootAndStage(cx2);
                else cx2.notify();
              }
            })
            .child(((el2) => {
              const stageBox = div().relative().w_full().h(g.H)
                .id("stage").on_size_change((size, cx2) => {
                  const rawW = Number(size?.width), rawH = Number(size?.height);
                  // A transient 0x0 (or non-finite) layout pass must not overwrite
                  // the last real measurement and relayout everything at width 0.
                  if (!(Number.isFinite(rawW) && rawW > 0 && Number.isFinite(rawH) && rawH > 0)) return;
                  const sObj = /** @type {any} */ (settings);
                  const z = Number(typeof sObj === "function" ? sObj()?.zoom : sObj?.zoom);
                  const zoom = Number.isFinite(z) && z > 0 ? z : 1;
                  const w = rawW / zoom, h = rawH / zoom;
                  const prevW = this.stageWidth();
                  const widthChanged = Math.abs(w - prevW) >= 0.5;
                  this._rawStageWidth = rawW;
                  this._rawStageZoom = zoom;
                  this.size = { width: w, height: h };
                  if (widthChanged) this.notifyAll(cx2);
                });
              // Paint order: the absolute animation layer first (underneath),
              // then the stage pills on top, so filaments never cover a pill
              // and every click/hover still lands on the pill itself.
              if (stageAnimChild) stageBox.child(div().absolute().inset_0().child(stageAnimChild));
              return Array.isArray(stageChild) ? stageBox.children(stageChild) : stageBox.child(stageChild);
            })())
            .when(this.stageHovered, el2 => el2.child(
              h_flex().id("stage-style-toggle").absolute().right(6).bottom(3)
                .px(6).py(1).gap(4).rounded(5).items_center().cursor_pointer()
                .bg(sf.innerChipBg).border(1).border_color(t.border)
                .hover(s => s.bg(t.hover).border_color(t.selected))
                .tooltip(`Stage style: ${STAGE_STYLE_LABELS[this.stageStyle]} (click to switch)`)
                .on_click((_, cx2) => { cx2.stop_propagation(); this.cycleStageStyle(cx2); })
                .child(this.stageStyle === "magpie"
                  ? svg("mods/routing/icons/magpie.svg").size(10).flex_none().text_color(t.accent)
                  : this.stageStyle === "stream"
                    ? svg("mods/routing/route.svg").size(10).flex_none().text_color(t.accent)
                    : div().size(6).rounded(3).bg(t.muted).flex_none())
                .child(div().text_size(9).font_medium().text_color(t.muted)
                  .child(STAGE_STYLE_LABELS[this.stageStyle])))))
          .child(this.quotaPanel(t, sf))
          .child((() => {
            const narrowHeader = panelW <= 300;
            const showRecentCount = recentAll.length > 0 && (
              (panelW >= 300 && !(hasFilter && ((inFlightAll.length > 0 && errorRoutes.length > 0 && panelW < 360) || ((inFlightAll.length > 0 || errorRoutes.length > 0) && panelW < 325))))
              || (inFlightAll.length === 0 && errorRoutes.length === 0)
            );
            return h_flex().id("requests-header").px(12).pt(2).pb(2).gap(5).items_center().min_w(0).overflow_hidden()
              .child(div().text_size(11).font_semibold().flex_none().child("Requests"))
              .child(h_flex().id("requests-filters").flex_1().min_w(0).gap(narrowHeader ? 3 : 5).items_center().overflow_hidden()
                .when(hasFilter, el => el.child(h_flex().id("clear-filter").h(20).px(narrowHeader ? 4 : 5).gap(3).rounded(5).min_w(0).flex_shrink(1).overflow_hidden()
                  .bg(sf.chipBg).border(1).border_color(t.border).text_color(t.accent).items_center().cursor_pointer()
                  .hover(s => s.bg(t.hover).text_color(t.foreground))
                  .when(Boolean(this.selectedTag), el2 => el2.tooltip(`Filter: ${filterLabelShown || filterLabel} (click to clear filter)`))
                  .on_click((_, cx2) => { this.selectedAgent = null; this.selectedAcct = null; this.selectedSource = null; this.selectedTag = null; this.selectedTagMeta = null; this.statusFilter = null; this.notifyAll(cx2); })
                  .when(!sourceOnlyFilter, chip => chip.child(
                    div().text_size(9.5).max_w(narrowHeader ? 48 : 88).min_w(0).truncate().child(filterLabelShown || filterLabel)))
                  .when(sourceOnlyFilter, chip => chip.child(
                    div().id("clear-filter-source-swatch").w(3.5).h(10).rounded(2).bg(hueOf(this.selectedSource, isLightTheme(t))).flex_none()
                      .tooltip(this.masked
                        ? "Conversation (click to clear filter)"
                        : `${this.selectedSource} (click to clear filter)`)))
                  .child(div().text_size(9.5).text_color(t.dim).flex_none().child("×"))))
                .when(inFlightAll.length > 0, el => el
                  .child(h_flex().id("filter-active").h(20).px(narrowHeader ? 3.5 : 4).rounded(5).items_center().text_size(9.5).flex_none().cursor_pointer()
                    .bg(rgba(pal.warn, activeFilter === "active" ? 0.14 : 0.08))
                    .border(1).border_color(t.border).text_color(pal.warn)
                    .hover(s => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_, cx2) => { this.statusFilter = activeFilter === "active" ? null : "active"; cx2.notify(); if (this._requestsEntity && !this.notifyRequests(cx2)) this.releaseRequestsEntity(); })
                    .child(`${inFlightAll.length} active`)))
                .when(showRecentCount, el => el
                  .child(div().text_size(9.5).text_color(t.dim).flex_none().child(`${recentAll.length} recent`)))
                .when(errorRoutes.length > 0, el => el
                  .child(h_flex().id("filter-errors").h(20).px(narrowHeader ? 3.5 : 4).rounded(5).items_center().text_size(9.5).flex_none().cursor_pointer()
                    .bg(rgba(pal.err, activeFilter === "error" ? 0.14 : 0.08))
                    .border(1).border_color(t.border).text_color(pal.err)
                    .hover(s => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_, cx2) => { this.statusFilter = activeFilter === "error" ? null : "error"; cx2.notify(); if (this._requestsEntity && !this.notifyRequests(cx2)) this.releaseRequestsEntity(); })
                    .child(`${errorRoutes.length} err`)))
                .when(!this.masked && ((this._concurrency?.waiting || 0) > 0 || (this._concurrency?.tools || 0) > 0), el => {
                  const cc = this._concurrency || {};
                  const cw = cc.waiting || 0;
                  const ct = cc.tools || 0;
                  const label = [cw > 0 ? `${cw} queue` : "", ct > 0 ? `${ct} tools` : ""].filter(Boolean).join(" · ");
                  const chipColor = cw > 0 ? (pal.warn || t.accent) : t.accent;
                  return el.child(h_flex().id("req-concurrency-chip").h(20).px(narrowHeader ? 3.5 : 4).rounded(5).items_center().text_size(9.5).flex_none()
                    .bg(rgba(chipColor, 0.1))
                    .border(1).border_color(t.border).text_color(cw > 0 ? chipColor : t.muted)
                    .tooltip(`Concurrency: ${cc.active || 0} active · ${cw} queued · ${ct} tool calls`)
                    .child(label));
                }))
              .child(this.renderMaskedToggle(t, sf));
          })())
          .when(Boolean(this.traceRestricted), el2 => el2.child(
            div().id("trace-restricted-note").mx(12).mb(2).px(7).py(2.5).rounded(5)
              .bg(sf.chipBg).border(1).border_color(t.border)
              .text_size(9).text_color(t.dim).truncate()
              .child("Live trace is local-only · showing route activity snapshot")))
          .child(list)
          .child(this.renderFooter(t, pal, sf, panelW))))
      .when(showBrandNotes, el => el.child(this.renderBrandNotesCard(t, g, this.brandHasUpdate(), bare, sf)))
      .children(popoverChildren);
  }

  clearRenderErrorState() {
    this.selectedAgent = null;
    this.selectedAcct = null;
    this.selectedSource = null;
    this.selectedTag = null;
    this.selectedTagMeta = null;
    this.statusFilter = null;
    this.expandedRouteId = null;
    this.quotaOpen = false;
    this.clearDragState(null);
    this.overProvider = null;
    this.overAcct = null;
    this.agentMenuGen += 1;
    this.agentMenu = null;
    this._agentSearchQuery = "";
    try { this._agentSearchInput?.blur?.(); } catch (_) {}
    try { this._agentSearchInput?.set_value?.(""); } catch (_) {}
    this.gatewayMenuOpen = false;
    this.profileMenuOpen = false;
    this.profileMenuError = "";
    this.usagePopoverOpen = false;
    this._pendingDeleteGatewayId = null;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.blurAndClearGatewayInputs?.();
    this._stageRenderError = null;
    this._stageAnimRenderError = null;
    this._requestsRenderError = null;
    this.clearCopiedState();
    this.stageHovered = false;
    this.hoveredAgent = null;
    this.hoveredAcct = null;
    this.hoveredQuotaProv = null;
    this.resetBrandZone();
    this._derived = null;
    this._geoCache = null;
    this._wireGeoCache = null;
    this._quotaModelCache = null;
    this._rowModelCache = new WeakMap();
    this._agentIdxCache = null;
    this._acctIdxCache = null;
  }

  /** @param {any} err */
  renderErrorFallback(err) {
    const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
    const pal = statusPalette(t);
    const bare = this.isBare();
    const sf = surfaceTokens(t, bare);
    const extraHost = this.masked
      ? [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote]
      : "";
    const msg = redactDiagnosticText(err?.message || err || "Unknown render error", extraHost, this.gatewayApiKey || null) || "Unknown render error";
    return div().id("routing-error-boundary").relative().size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground)
      .when(!bare, el => el.bg(t.surface))
      .child(v_flex().p(14).gap(8)
        .child(div().text_size(12).font_semibold().text_color(pal.err).child("Routing view failed to render"))
        .child(div().id("error-boundary-message").text_size(10.5).text_color(t.muted).child(msg))
        .child(h_flex().gap(6).items_center().pt(2)
          .child(div().id("error-boundary-reset").px(8).py(3).rounded(5).text_size(10.5).font_medium()
            .bg(sf.chipBg).border(1).border_color(t.border).text_color(t.foreground)
            .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.selected))
            .on_click((_, cx2) => {
              cx2?.stop_propagation?.();
              this.clearRenderErrorState();
              this.notifyAll(cx2);
            })
            .child("Reset filters"))
          .child(div().id("error-boundary-retry").px(8).py(3).rounded(5).text_size(10.5).font_medium()
            .bg(t.accent).text_color(t.canvas)
            .cursor_pointer().hover(s => s.opacity(0.85))
            .on_click((_, cx2) => {
              cx2?.stop_propagation?.();
              this.recoverFromRenderError(cx2);
            })
            .child("Retry"))));
  }

  render() {
    if (this._closed) return div().size_full();
    if (this.offline && (this._stageRenderError || this._stageAnimRenderError || this._requestsRenderError)) {
      this._stageRenderError = null;
      this._stageAnimRenderError = null;
      this._requestsRenderError = null;
    }
    const childErr = this._stageRenderError || this._requestsRenderError;
    if (childErr && !this.offline) {
      return this.renderErrorFallback(childErr);
    }
    try {
      return this.renderBody();
    } catch (err) {
      return this.renderErrorFallback(err);
    }
  }
}

Object.assign(
  Routing.prototype,
  gatewayMethods,
  quotaMethods,
  stageMethods,
  updaterMethods,
  popoverMethods,
  requestMethods,
);
