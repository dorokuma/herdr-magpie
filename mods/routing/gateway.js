import { InputState } from "gpui-base";
import { exec, hc, appHome, readTextFile, writeTextFile, notify, checking } from "herdr";
import {
  DEFAULT_BASE_URL, STAGE_STYLES, BACKGROUND_POLL_MODES, CURL_STATUS_MARKER, HTTP_REASONS,
  VersionedIconMap, parseGatewayInfo, loopbackBaseAliases, isDefaultLocalLoopback, isLoopbackOrigin,
  urlSchemeOf, validateHerdrHost, parseDirectGatewayUrl, parseRemoteGatewayEndpoint, createLocalGateway, nonLoopbackGatewayHost,
  parseHcMachines, normalizeGatewaysConfig, parseCurlJsonResponse,
  redactDiagnosticText, resolveCliAgent, agentLabel, shortModelName, stripAnsi, shellQuote,
  isSafeCliToken, parseAgentStatus, parseAgentModels, hueOf,
} from "./utils.js";

const GATEWAYS_STORAGE_KEY = "routing.gateways";
const AGENT_MENU_FRESH_MS = 15000;

/**
 * Gateway discovery, config/demo loading, trace long-polling, and Magpie CLI controls.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
export const gatewayMethods = {
  execOpts(timeout = 30000) {
    return this.remote ? { on: this.remote, timeout } : { timeout };
  },

  markPollActivity() {
    this._lastPollActivityAt = Date.now();
  },

  /**
   * Race a promise against a host timer so a never-settling bridge call cannot
   * pin a polling loop forever. Mirrors loadHcMachines(): when the host has no
   * timer.after, the original promise is returned unchanged for compatibility.
   * The timer is canceled as soon as the promise settles, so no timer leaks.
   * @param {any} cx
   * @param {Promise<any>} promise
   * @param {number} ms
   * @param {string} label
   */
  raceWithTimeout(cx, promise, ms, label) {
    const timerCx = cx || this._asyncCx;
    // Collect candidate timer objects in priority order, deduped, and call
    // .after on each one's own object: selecting the function from one cx but
    // invoking it with another cx's timer as `this` can call .after with a
    // mismatched context. A timer whose .after throws (or returns nothing)
    // must not drop the guard: the next known healthy root timer registers the
    // same deadline. Only when every candidate fails does the original promise
    // stay as the compatibility fallback.
    const seen = new Set();
    const candidates = [];
    for (const target of [timerCx, this._asyncCx, this.rootCx?.(cx), ...(this._notifyRootCxs?.() || [])]) {
      const timer = target?.timer;
      if (!timer || typeof timer.after !== "function" || seen.has(timer)) continue;
      seen.add(timer);
      candidates.push(timer);
    }
    if (!candidates.length) return promise;
    let handle = null;
    let settled = false;
    const timedOut = new Promise((_, reject) => {
      for (const ownerTimer of candidates) {
        try {
          handle = ownerTimer.after(ms, () => {
            if (settled) return;
            settled = true;
            const e = new Error(`${label} timed out after ${ms}ms`);
            e.timedOut = true;
            reject(e);
          });
        } catch (_) {
          handle = null; // try the next healthy root timer
        }
        if (handle) break;
      }
    });
    if (!handle) return promise;
    const raced = Promise.race([promise, timedOut]);
    // Cancel via then() rather than finally(): a settled fast promise must not
    // cost an extra microtask hop (poll backoff timing is load-bearing).
    raced.then(() => { settled = true; try { handle?.cancel?.(); } catch (_) {} },
      () => { settled = true; try { handle?.cancel?.(); } catch (_) {} });
    return raced;
  },

  cliControlState() {
    if (this.demo) return { targetOk: false, writable: false, reason: "Disabled in demo mode" };
    if (!this.configReady) return { targetOk: false, writable: false, reason: "Loading configuration…" };
    if (this.targetDiscovering) return { targetOk: false, writable: false, reason: "Discovering gateway…" };
    if (this.configError) return { targetOk: false, writable: false, reason: "config.json is invalid — CLI controls disabled" };
    const rawBase = this.explicitBaseUrl
      ? String(this.baseUrl ?? "")
      : String(this.baseUrl || DEFAULT_BASE_URL);
    const norm = rawBase.trim().replace(/\/+$/, "").toLowerCase();
    const allowed = loopbackBaseAliases(DEFAULT_BASE_URL);
    if (!this.explicitBaseUrl && this.discoveredBaseUrl && isLoopbackOrigin(this.discoveredBaseUrl)) {
      for (const alias of loopbackBaseAliases(this.discoveredBaseUrl)) {
        allowed.add(alias);
      }
    }
    if (!allowed.has(norm)) {
      return { targetOk: false, writable: false, reason: `CLI controls target ${this.remote ? `${this.remote} ` : "local "}${DEFAULT_BASE_URL} only` };
    }
    if (this.offline) return { targetOk: true, writable: false, reason: "Gateway offline — CLI controls disabled" };
    return { targetOk: true, writable: true, reason: "" };
  },

  async _readRawFileSnapshot(filePath) {
    try {
      const raw = await readTextFile(filePath);
      if (raw == null) return { status: "missing", raw: null };
      return { status: "ok", raw: String(raw) };
    } catch (e) {
      const errObj = /** @type {any} */ (e);
      const msg = String(errObj?.message || errObj);
      const notFound = (errObj && typeof errObj.code === "string")
        ? errObj.code === "ENOENT"
        : /ENOENT|no such file|not found/i.test(msg);
      return notFound ? { status: "missing", raw: null } : { status: "error", raw: null };
    }
  },

  loadGatewaysBackup() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem(GATEWAYS_STORAGE_KEY) : null;
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : null;
    } catch (_) {
      return null;
    }
  },

  saveGatewaysBackup() {
    if (this._closed || this.demo || checking?.()) return;
    try {
      if (typeof localStorage === "undefined") return;
      const custom = (this.gateways || []).filter((g) => g && g.id !== "local" && g.kind !== "local").map((g) => (
        g.kind === "remote"
          ? { id: g.id, kind: "remote", ...(g.name ? { name: g.name } : {}), remote: g.remote, ...(g.explicitBaseUrl && g.baseUrl ? { baseUrl: g.baseUrl, explicitBaseUrl: true } : {}) }
          : { id: g.id, kind: "url", ...(g.name ? { name: g.name } : {}), baseUrl: g.baseUrl || DEFAULT_BASE_URL }
      ));
      const activeId = custom.some((g) => g.id === this.activeGatewayId) ? this.activeGatewayId : "local";
      localStorage.setItem(GATEWAYS_STORAGE_KEY, JSON.stringify({ activeGateway: activeId, gateways: custom }));
    } catch (_) { /* ignore storage errors */ }
  },

  _applyNormalizedTarget(norm, { preserveLabel = "" } = {}) {
    this.gateways = norm.gateways;
    this.activeGatewayId = norm.activeGatewayId;
    const act = norm.active;
    this.remote = act.remote || null;
    this.baseUrl = act.explicitBaseUrl ? String(act.baseUrl ?? "") : (act.baseUrl || DEFAULT_BASE_URL);
    this.explicitBaseUrl = Boolean(act.explicitBaseUrl);
    if (norm.invalidTarget) {
      this.configError = true;
      this._diskConfigCorrupt = true;
    }
    const lbl = preserveLabel || (act.kind !== "local" ? act.name : "") || act.legacyLabel || "";
    if (lbl) {
      this.remoteLabel = lbl;
      this.explicitLabel = true;
    } else if (this.remote) {
      this.remoteLabel = `${this.remote} · ${(this.baseUrl || DEFAULT_BASE_URL).replace(/^https?:\/\//i, "")}`;
      this.explicitLabel = false;
    } else {
      this.remoteLabel = `localhost · ${(this.baseUrl || DEFAULT_BASE_URL).replace(/^https?:\/\//i, "")}`;
      this.explicitLabel = false;
    }
  },

  _ensureModVersion(cx) {
    if (this._modVersionRequested || this._closed || this.demo || checking?.()) return;
    this._modVersionRequested = true;
    this.readModVersion().then(() => {
      if (this._closed || this.demo) return;
      this.announceVersion();
      this.notifyAll(cx);
      this.maybeCheckUpdate(cx, "routine");
    }).catch(() => {});
  },

  _inspectDiskConfigSnapshot(raw) {
    const stripped = String(raw ?? "").replace(/^\uFEFF/, "");
    if (!stripped.trim()) return { corrupt: true, parsed: null, norm: null };
    try {
      const parsed = JSON.parse(stripped);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.prototype.toString.call(parsed) !== "[object Object]") {
        return { corrupt: true, parsed: null, norm: null };
      }
      if (parsed.demo) return { corrupt: false, parsed, norm: null };
      const norm = normalizeGatewaysConfig(parsed);
      return { corrupt: Boolean(norm.invalidTarget), parsed, norm };
    } catch (_) {
      return { corrupt: true, parsed: null, norm: null };
    }
  },

  _gatewayEndpointKey(gw) {
    if (!gw || gw.id === "local" || gw.kind === "local") return "local";
    if (gw.kind === "remote") {
      return `remote:${String(gw.remote || "").toLowerCase()}|${gw.baseUrl || DEFAULT_BASE_URL}|${gw.explicitBaseUrl ? "explicit" : "auto"}`;
    }
    return `url:${gw.baseUrl || ""}`;
  },

  _mergeSeedGateways(seedList) {
    const deletedIds = this._deletedGatewayIds;
    const deletedEps = this._deletedGatewayEndpoints;
    const localGw = createLocalGateway();
    const usedIds = new Set(["local"]);
    /**
     * @param {string} prefix
     * @param {string} seed
     */
    const allocUniqueId = (prefix, seed) => {
      const slug = String(seed || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "gw";
      let cand = `${prefix}-${slug}`;
      let n = 2;
      while (usedIds.has(cand) || deletedIds?.has(cand)) cand = `${prefix}-${slug}-${n++}`;
      usedIds.add(cand);
      return cand;
    };
    const memCustom = (this.gateways || []).filter((g) => g && g.id !== "local" && g.kind !== "local");
    const activeMem = memCustom.find((g) => g.id === this.activeGatewayId) || null;
    if (activeMem) usedIds.add(activeMem.id);

    /** @type {any[]} */
    const mergedCustom = [];
    /** @type {Map<string, number>} */
    const byEndpoint = new Map();

    for (const rawSeed of seedList || []) {
      if (!rawSeed || rawSeed.id === "local" || rawSeed.kind === "local") continue;
      const ep = this._gatewayEndpointKey(rawSeed);
      if (deletedIds?.has(rawSeed.id) || deletedEps?.has(ep)) continue;
      if (byEndpoint.has(ep)) continue;
      if (activeMem && this._gatewayEndpointKey(activeMem) === ep) {
        const mergedActive = {
          ...rawSeed,
          ...activeMem,
          id: activeMem.id,
          name: activeMem.name || rawSeed.name || "",
        };
        byEndpoint.set(ep, mergedCustom.length);
        mergedCustom.push(mergedActive);
        continue;
      }
      let id = rawSeed.id;
      if (!id || usedIds.has(id)) {
        id = allocUniqueId(rawSeed.kind === "remote" ? "remote" : "url", rawSeed.remote || rawSeed.baseUrl || id);
      } else {
        usedIds.add(id);
      }
      byEndpoint.set(ep, mergedCustom.length);
      mergedCustom.push({ ...rawSeed, id });
    }

    for (const m of memCustom) {
      const ep = this._gatewayEndpointKey(m);
      const hitIdx = byEndpoint.get(ep);
      if (hitIdx !== undefined) {
        if (m.name && !mergedCustom[hitIdx].name) {
          mergedCustom[hitIdx] = { ...mergedCustom[hitIdx], name: m.name };
        }
        continue;
      }
      let id = m.id;
      if (m !== activeMem && (!id || usedIds.has(id))) {
        id = allocUniqueId(m.kind === "remote" ? "remote" : "url", m.remote || m.baseUrl || id);
      } else if (id) {
        usedIds.add(id);
      }
      byEndpoint.set(ep, mergedCustom.length);
      mergedCustom.push({ ...m, id });
    }

    this.gateways = [localGw, ...mergedCustom];
  },

  _hydrateInitialGatewaysIfNeeded(snap, inspected) {
    if (this._gatewaysHydrated) return;
    if (snap?.status === "ok") {
      const parsedCfg = inspected?.parsed;
      if (inspected && !inspected.corrupt && !parsedCfg?.demo && inspected.norm) {
        this._mergeSeedGateways(inspected.norm.gateways);
        if (!this._stageStyleTouched && parsedCfg?.stageStyle && STAGE_STYLES.includes(parsedCfg.stageStyle)) {
          this.stageStyle = parsedCfg.stageStyle;
          if (this.stageStyle !== "minimal" && this.isPanelVisible()) {
            this.ensureFrameTimer();
          }
        }
        if (!this._bgPollingTouched && parsedCfg?.backgroundPolling && BACKGROUND_POLL_MODES.includes(parsedCfg.backgroundPolling)) {
          this.backgroundPolling = parsedCfg.backgroundPolling;
          this.wakePausedLoops();
        }
        this._gatewaysHydrated = true;
      }
      return;
    }
    if (snap?.status === "missing") {
      const backup = this.loadGatewaysBackup();
      if (backup) {
        const normBackup = normalizeGatewaysConfig(backup);
        if (!normBackup.invalidTarget) {
          this._mergeSeedGateways(normBackup.gateways);
        }
      }
      this._gatewaysHydrated = true;
    }
  },

  async initTarget(cx) {
    if (this._closed) return;
    const startSwitchSeq = this.gatewaySwitchSeq || 0;
    const startWriteSeq = this._diskConfigWriteSeq || 0;
    let cfg = null;
    const cfgPath = `${appHome()}/mods/routing/config.json`;
    const snap = await this._readRawFileSnapshot(cfgPath);
    const inspected = snap.status === "ok" && snap.raw !== null
      ? this._inspectDiskConfigSnapshot(snap.raw)
      : null;
    if (inspected?.corrupt && (this._diskConfigWriteSeq || 0) === startWriteSeq) {
      this._diskConfigCorrupt = true;
    }
    if (this._closed) return;
    if ((this.gatewaySwitchSeq || 0) !== startSwitchSeq) {
      this._hydrateInitialGatewaysIfNeeded(snap, inspected);
      this.notifyAll(cx);
      return;
    }
    if (snap.status === "error") {
      this.configError = true;
      this._diskConfigCorrupt = false;
    } else if (inspected) {
      if (inspected.parsed) {
        cfg = inspected.parsed;
        if (!this._stageStyleTouched && cfg.stageStyle && STAGE_STYLES.includes(cfg.stageStyle)) {
          this.stageStyle = cfg.stageStyle;
        }
        if (!this._bgPollingTouched && cfg.backgroundPolling && BACKGROUND_POLL_MODES.includes(cfg.backgroundPolling)) {
          this.backgroundPolling = cfg.backgroundPolling;
        }
      }
      if (inspected.corrupt) {
        this.configError = true;
        this._diskConfigCorrupt = true;
        if (inspected.norm) this._applyNormalizedTarget(inspected.norm);
      } else if (cfg && !cfg.demo && inspected.norm) {
        if (!this._gatewaysHydrated) {
          this._applyNormalizedTarget(inspected.norm);
          this._gatewaysHydrated = true;
        }
        if (!this.configError) this.saveGatewaysBackup();
      }
    } else {
      if (!this._gatewaysHydrated) {
        const backup = this.loadGatewaysBackup();
        if (backup) {
          const norm = normalizeGatewaysConfig(backup);
          if (norm && !norm.invalidTarget) {
            this._applyNormalizedTarget(norm);
          }
        }
        this._gatewaysHydrated = true;
      }
    }
    if (cfg?.demo) {
      this.demo = true;
      this.stopFrameTimer();
      if (typeof this._idleTimer?.cancel === "function") {
        try { this._idleTimer.cancel(); } catch (_) {}
      }
      this._idleTimer = null;
      if (typeof this._updateTimer?.cancel === "function") {
        try { this._updateTimer.cancel(); } catch (_) {}
      }
      this._updateTimer = null;
      await this.loadDemo(cx);
      if (this._closed || (this.gatewaySwitchSeq || 0) !== startSwitchSeq) return;
      if (!this._stageStyleTouched && cfg.stageStyle && STAGE_STYLES.includes(cfg.stageStyle)) {
        this.stageStyle = cfg.stageStyle;
      }
      this.notifyAll(cx);
      return;
    }
    const startEpoch = this.targetEpoch;
    this.configReady = true;
    this._ensureModVersion(cx);
    if (!this.configError && !this.explicitBaseUrl) {
      this.targetDiscovering = true;
      try {
        await this.discoverGateway({ cx, expectedEpoch: startEpoch }).catch(() => {});
      } finally {
        if ((this.gatewaySwitchSeq || 0) === startSwitchSeq) {
          this.targetDiscovering = false;
          this.wakeBackoff?.();
          this.wakeQuotaSleep?.();
        }
      }
      if (this._closed || (this.gatewaySwitchSeq || 0) !== startSwitchSeq) return;
    }
    if (!this.configError) {
      const postInitEpoch = this.targetEpoch;
      this.discoverProviders(postInitEpoch).then(() => {
        if (this._closed || this.targetEpoch !== postInitEpoch) return;
        this.notifyAll(cx);
      }).catch(() => {});
    }
    this.notifyAll(cx);
  },

  async loadDemo(cx) {
    if (this._closed) return;
    this.usagePeriod = "today";
    this.resetUsage();
    const now = Date.now();
    let d = null;
    try {
      const raw = await readTextFile(`${appHome()}/mods/routing/demo.json`);
      if (this._closed) return;
      d = JSON.parse(raw || "{}");
    } catch (e) {
      if (this._closed) return;
      const rawErr = String(e);
      const errText = this.masked ? redactDiagnosticText(rawErr) : rawErr;
      this.offline = `demo.json: ${errText.slice(0, 160)}`;
      this._stageRenderError = null;
      this._requestsRenderError = null;
      try { cx?.notify?.(); } catch (_) {}
      return;
    }
    const hasDemoGateways = Array.isArray(d.gateways) && d.gateways.length > 0;
    const norm = hasDemoGateways ? normalizeGatewaysConfig(d) : null;
    if (norm && !norm.invalidTarget) {
      this._applyNormalizedTarget(norm);
    } else {
      const localGw = createLocalGateway();
      this.gateways = [localGw];
      this.activeGatewayId = "local";
      this.remote = null;
      this.baseUrl = localGw.baseUrl;
      this.explicitBaseUrl = false;
      this.remoteLabel = d.label ? String(d.label) : "localhost · 127.0.0.1:3425";
      this.explicitLabel = Boolean(d.label && d.label !== "localhost · 127.0.0.1:3425");
    }
    this.discoveredBaseUrl = "";
    this.gatewayMeta = null;
    this.configError = false;
    this._diskConfigCorrupt = false;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.cancelAgentMenuPrefetch();
    this._agentMenuCache?.clear();
    this._agentMenuFailAt?.clear();
    this._agentMenuInflight?.clear();
    this.pid = d.pid ?? null;
    this.totals = { requests: 0, rerouted: 0, errors: 0, ...(d.totals || {}) };
    this.agents = (d.agents || []).map((/** @type {any} */ a) => ({ id: String(a.id || a), color: hueOf(a.id || a) }));
    this.accounts = (d.accounts || []).map((/** @type {any} */ a) => ({
      key: a.key,
      name: a.name || a.key,
      provider: a.provider || "",
      icon: a.icon || "",
      who: a.who || "",
      plan: a.plan || "",
      kind: a.kind || "",
      model: a.model || "",
    }));
    this.routes.clear();
    for (const r of d.routes || []) {
      const route = {
        ...r,
        time: new Date(now - (r.ago ?? 0) * 1000).toISOString(),
        tries: (r.tries || []).map((/** @type {any} */ tr) => ({ ...tr })),
      };
      this.routes.set(route.id, route);
    }
    this.flights.clear();
    for (const f of d.flights || []) {
      this.flights.set(f.id, {
        id: f.id, agent: f.agent, color: hueOf(f.agent), seat: f.seat,
        state: "held", phase: f.phase || "out", tryIndex: 0, bird: null, err: Boolean(f.err),
      });
    }
    const rawQuotas = [];
    if (Array.isArray(d.quotas)) {
      for (const q of d.quotas) rawQuotas.push(q);
    } else {
      for (const [id, q] of Object.entries(d.quotas || {})) {
        if (Array.isArray(q?.accounts)) {
          for (const a of q.accounts) rawQuotas.push({ provider: q.provider || id, name: q.name || id, ...a });
        } else {
          rawQuotas.push({ provider: q?.provider || id, name: q?.name || id, ...(q || {}) });
        }
      }
    }
    this.quotas = this.groupQuotaEntries(rawQuotas, now);
    this.quotasAt = now - (d.quotasAgo ?? 60) * 1000;
    this.expandedRouteId = d.expandedRouteId ?? null;
    this.quotaOpen = Boolean(d.quotaOpen);
    this.expandedProviders = new Set((d.expandedProviders || []).map(String));
    this.expandedAccounts = new Set((d.expandedAccounts || []).map(String));
    this.providerOrder = [];
    this.accountOrder = {};
    this.masked = d.masked !== false;
    this.alertsEnabled = d.alertsEnabled !== false;
    this.updateChecking = false;
    this.updateBusy = false;
    this.updateError = "";
    this.upd = { latest: "", checkedAt: 0, triedAt: 0, fails: 0, seen: "" };
    this.relNotes = { items: [], fetchedAt: 0, triedAt: 0, fails: 0, missedVer: "", misses: 0 };
    this.releaseNotesLoading = false;
    this.loaded = true;
    this.configReady = true;
    this.offline = "";
    this.startGatewayError = null;
    this._stageRenderError = null;
    this._requestsRenderError = null;
    this.notifyAll(cx);
  },

  async readMagpieConfigFile(filename) {
    if (typeof filename !== "string" || !/^[a-z0-9._-]+$/i.test(filename) || filename.includes("..")) {
      return { status: "error", content: "" };
    }
    let r;
    try {
      if (!this.remote && this.isWindows()) {
        const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
          + "$xdg = [string]$env:XDG_CONFIG_HOME;"
          + "$p = $null;"
          + "try {"
          + ` if ($xdg -match '^[A-Za-z]:[\\\\/]|^[\\\\/]{2}') { $p = Join-Path (Join-Path $xdg 'magpie') '${filename}' }`
          + ` elseif (-not [string]::IsNullOrEmpty($env:USERPROFILE)) { $p = Join-Path (Join-Path (Join-Path $env:USERPROFILE '.config') 'magpie') '${filename}' };`
          + " if (-not $p) { exit 1 };"
          + " Get-Content -Raw -Encoding UTF8 -LiteralPath $p -ErrorAction Stop"
          + "} catch [System.Management.Automation.ItemNotFoundException], [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] { exit 3 }"
          + " catch { exit 1 }";
        // A host exec that never settles must not pin the caller (initTarget /
        // _runPostSwitchRefresh leave targetDiscovering stuck forever): race it
        // against a 15s host timer, so discovery always settles and the
        // startup watchdog and poll loop keep running.
        r = await this.raceWithTimeout(
          this._asyncCx,
          exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], this.execOpts(10000)),
          15000,
          "readMagpieConfigFile",
        );
      } else {
        const sh = 'if [ -n "$XDG_CONFIG_HOME" ] && [ "${XDG_CONFIG_HOME#/}" != "$XDG_CONFIG_HOME" ]; then'
          + ` p="$XDG_CONFIG_HOME/magpie/${filename}"; dir="$XDG_CONFIG_HOME/magpie"; root="$XDG_CONFIG_HOME"; parent="";`
          + ' elif [ -n "$HOME" ] && [ "${HOME#/}" != "$HOME" ]; then'
          + ` p="$HOME/.config/magpie/${filename}"; dir="$HOME/.config/magpie"; root="$HOME/.config"; parent="$HOME";`
          + " else exit 1; fi;"
          + ' if [ -e "$p" ] || [ -L "$p" ]; then cat "$p";'
          + ' elif [ -d "$dir" ] && [ -x "$dir" ]; then exit 3;'
          + ' elif [ -d "$root" ] && [ -x "$root" ] && [ ! -e "$dir" ] && [ ! -L "$dir" ]; then exit 3;'
          + ' elif [ -n "$parent" ] && [ -d "$parent" ] && [ -x "$parent" ] && [ ! -e "$root" ] && [ ! -L "$root" ]; then exit 3;'
          + " else exit 1; fi";
        r = await this.raceWithTimeout(
          this._asyncCx,
          exec("sh", ["-c", sh], this.execOpts(10000)),
          15000,
          "readMagpieConfigFile",
        );
      }
    } catch (_) {
      // Includes the 15s timeout race: a hung read is reported as an error, so
      // discovery gives up instead of holding targetDiscovering forever.
      return { status: "error", content: "" };
    }
    if (r?.code === 0) return { status: "ok", content: r.stdout || "" };
    if (r?.code === 3) return { status: "missing", content: "" };
    return { status: "error", content: "" };
  },

  switchTarget(nextBaseUrl, cx = null, opts = {}) {
    const { preserveGatewayMenu = false } = opts;
    this._pendingDeleteGatewayId = null;
    this.baseUrl = nextBaseUrl;
    this.targetEpoch += 1;
    this.traceGen += 1;
    this.traceRefreshSeq += 1;
    this.traceInFlight = null;
    this.traceBusy = false;
    this.quotaFetchSeq += 1;
    this.quotaInFlight = null;
    this.quotaBusy = false;
    this.agentWrites.clear();
    this.cancelAgentMenuPrefetch();
    this._agentMenuCache?.clear();
    this._agentMenuFailAt?.clear();
    this._agentMenuInflight?.clear();
    this.seq = 0;
    this.pid = null;
    this.loaded = false;
    this.failCount = 0;
    const hadStageErr = Boolean(this._stageRenderError || this._requestsRenderError);
    this.offline = "Connecting to Magpie…";
    this._stageRenderError = null;
    this._requestsRenderError = null;
    this.startGatewayError = null;
    this.providerIcons = new VersionedIconMap(this.localProviderIcons);
    this.dragProvider = null;
    this.overProvider = null;
    this.dragAcct = null;
    this.overAcct = null;
    this.dragSeq = (this.dragSeq || 0) + 1;
    this.resetBrandZone();
    this.routes.clear();
    this.flights.clear();
    this.shakes.clear();
    this.ticks.clear();
    this.totals = { requests: 0, rerouted: 0, errors: 0 };
    this.agents = [];
    this.accounts = [];
    this._agentIdxCache = null;
    this._acctIdxCache = null;
    this.hoveredAgent = null;
    this.hoveredAcct = null;
    this.selectedAgent = null;
    this.selectedAcct = null;
    this.selectedSource = null;
    this.selectedTag = null;
    this.selectedTagMeta = null;
    this.expandedRouteId = null;
    this.clearCopiedState?.();
    this.quotas = {};
    this.quotasAt = 0;
    this.resetUsage();
    this.quotaHistory.clear();
    this.prevQuotaLeft.clear();
    this.prevQuotaTier.clear();
    this.alertCooldowns.clear();
    this.notifiedErrors.clear();
    this.hoveredQuotaProv = null;
    if (preserveGatewayMenu) {
      this.agentMenuGen += 1;
      this.agentMenu = null;
    } else {
      this.closeMenus(cx);
    }
    this.wakeBackoff();
    this.wakeQuotaSleep();
    this.notifyStage(cx);
    this.notifyRequests?.(cx);
    if (hadStageErr && !this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
  },

  async discoverGateway({ allowReset = false, cx = null, expectedGen = null, expectedOkSeq = null, expectedEpoch = null, pollEpoch = null } = {}) {
    if (this._closed || this.demo || this.configError || this.explicitBaseUrl) return false;
    const mySeq = ++this.discoverySeq;
    try {
      const res = await this.readMagpieConfigFile("gateway.json");
      if (
        this._closed ||
        mySeq !== this.discoverySeq ||
        this.demo || this.configError || this.explicitBaseUrl ||
        (expectedGen != null && expectedGen !== this.traceGen) ||
        (expectedOkSeq != null && expectedOkSeq !== this.traceOkSeq) ||
        (expectedEpoch != null && expectedEpoch !== this.targetEpoch) ||
        // A discovery started by a poll round that has since been retired (the
        // 60s watchdog restarted the loop) must not commit: its late answer
        // would overwrite the new round's address and clear its routes.
        (pollEpoch != null && pollEpoch !== this.pollEpoch)
      ) {
        return false;
      }
      if (res.status === "ok") {
        const info = parseGatewayInfo(res.content);
        if (!info) return false;
        const changed = info.baseUrl !== this.baseUrl;
        this.discoveredBaseUrl = info.baseUrl;
        this.gatewayMeta = info;
        if (!this.explicitLabel) {
          this.remoteLabel = this.remote ? `${this.remote} · ${info.hostPort}` : `localhost · ${info.hostPort}`;
        }
        if (changed) {
          this.switchTarget(info.baseUrl, cx, { preserveGatewayMenu: true });
          return true;
        }
        return false;
      }
      if (res.status === "missing" && allowReset && (this.discoveredBaseUrl || this.baseUrl !== DEFAULT_BASE_URL)) {
        const changed = this.baseUrl !== DEFAULT_BASE_URL;
        this.discoveredBaseUrl = "";
        this.gatewayMeta = null;
        if (!this.explicitLabel) {
          const defHost = DEFAULT_BASE_URL.replace(/^https?:\/\//, "");
          this.remoteLabel = this.remote ? `${this.remote} · ${defHost}` : `localhost · ${defHost}`;
        }
        if (changed) {
          this.switchTarget(DEFAULT_BASE_URL, cx, { preserveGatewayMenu: true });
        }
        return changed;
      }
    } catch (_) { /* optional discovery */ }
    return false;
  },

  async discoverProviders(expectedEpoch) {
    const epoch = expectedEpoch === undefined ? this.targetEpoch : expectedEpoch;
    if (this._closed || this.demo || this.configError || epoch !== this.targetEpoch) return;
    try {
      const res = await this.readMagpieConfigFile("providers.json");
      if (this._closed || epoch !== this.targetEpoch || res.status !== "ok" || !res.content) return;
      const d = JSON.parse(res.content);
      for (const p of d.providers || []) {
        if (p.id && p.icon && !String(p.icon).startsWith("file:")) {
          const key = String(p.id).toLowerCase();
          const val = String(p.icon);
          this.localProviderIcons.set(key, val);
          this.providerIcons.set(key, val);
        }
      }
    } catch (_) { /* optional discovery */ }
  },

  applyTraceSnapshot(d, cx, opts = {}) {
    if (this._closed) return false;
    const { sentAfter = this.seq, sentGen = this.traceGen, fromPoll = false } = opts;
    const seqBefore = this.seq;
    const routesBefore = this.routes.size;
    const flightsBefore = this.flights.size;
    if (sentGen !== this.traceGen) return false;
    if (!d || d.object !== "trace") throw new Error(d?.error?.message || "not a trace");
    const newProcess = d.pid != null && this.pid != null && d.pid !== this.pid;
    if (!newProcess && sentAfter !== this.seq && d.seq <= this.seq) return false;
    if (d.seq < this.seq || newProcess) {
      this.routes.clear();
      this.flights.clear();
      this.notifiedErrors.clear();
      this.traceGen += 1;
    }
    this.seq = d.seq;
    this.totals = d.totals || this.totals;
    this.pid = d.pid ?? this.pid;
    const first = !this.loaded;
    const toStart = [];
    for (const r of Array.isArray(d.routes) ? d.routes : []) {
      for (const o of r.order || []) {
        if (o.id && o.icon && !String(o.icon).startsWith("file:")) {
          this.providerIcons.set(String(o.id).toLowerCase(), String(o.icon));
        }
        if (o.provider && o.icon && !String(o.icon).startsWith("file:")) {
          this.providerIcons.set(String(o.provider).toLowerCase(), String(o.icon));
        }
      }
      const prev = this.routes.get(r.id);
      const isNew = !prev;
      this.routes.set(r.id, r);
      if (isNew && (!first || !r.done)) toStart.push(r);
      if (r.done && r.status >= 400) {
        if (first) this.notifiedErrors.add(r.id);
        else if (!prev?.done) this.maybeAlertError(r);
      }
    }
    const panelVisible = this.isPanelVisible();
    if (!panelVisible) this.retireHiddenFlights();
    this.trimRoutes(d.ids);
    this.loaded = true;
    this.failCount = 0;
    this.traceOkSeq += 1;
    const reconnected = Boolean(this.offline);
    if (reconnected && fromPoll) this.maybeCheckUpdate(cx, "online");
    this.offline = "";
    this.startGatewayError = null;
    this.recompute();
    for (const r of toStart) {
      if (this.routes.has(r.id) && (panelVisible || !r.done)) this.start(r);
    }
    const snapshotMoved = this.seq !== seqBefore
      || this.routes.size !== routesBefore || this.flights.size !== flightsBefore
      || toStart.length > 0;
    if (reconnected || snapshotMoved) {
      this._stageRenderError = null;
      this._requestsRenderError = null;
    }
    if (panelVisible) {
      this.notifyAll(cx);
    } else if (reconnected || snapshotMoved) {
      this._stageDirtyOnShow = true;
    }
    if (panelVisible && this.needsFrameLoop?.()) {
      this.ensureFrameTimer?.();
    }
    // Shared scheduling entry (quota.js): the unsupported-endpoint backoff,
    // the 15s per-attempt rate limit and the background mute gate all live in
    // maybeFetchTodayUsage, so both loops refresh the selected usage period.
    if (opts?.fromPoll && Number(opts?.sentAfter) > 0 && this._quotaPolling) {
      const usageP = this.maybeFetchTodayUsage?.(cx);
      if (usageP && typeof usageP.catch === "function") usageP.catch(() => {});
    }
    return true;
  },

  async poll(cx, opts = {}) {
    const myPollEpoch = Number.isInteger(opts?.epoch)
      ? opts.epoch
      : (this.pollEpoch = (this.pollEpoch || 0) + 1);
    this.pollPaused = false;
    this._livePolling = true;
    this._pollCx = cx || this._asyncCx;
    this.markPollActivity();
    try {
      while (!this._closed && myPollEpoch === this.pollEpoch) {
        try {
          this.markPollActivity();
          if (!this.wantsTracePolling()) {
            this.pollPaused = true;
            await this.waitForTraceResume();
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            this.pollPaused = false;
            this.markPollActivity();
            continue;
          }
          if (this.targetDiscovering) {
            await new Promise((r) => { this._backoffWaiters.add(r); });
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            continue;
          }
          if (this.configError || !parseDirectGatewayUrl(this.baseUrl).ok) {
            this.offline = "Invalid gateway configuration";
            this._stageRenderError = null;
            this._requestsRenderError = null;
            this.loaded = false;
            if (this.agentMenu) {
              this.agentMenuGen += 1;
              this.agentMenu = null;
            }
            this.notifyAll(cx);
            this.markPollActivity();
            await new Promise((r) => { this._backoffWaiters.add(r); });
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            continue;
          }
        let sentGen = this.traceGen;
        let sentOkSeq = this.traceOkSeq;
        try {
          const sentAfter = this.seq;
          sentGen = this.traceGen;
          sentOkSeq = this.traceOkSeq;
          const url = `${this.baseUrl}/v1/magpie/trace?after=${sentAfter}${this.loaded ? "&wait=1" : ""}`;
          const r = await this.raceWithTimeout(cx, exec(
            "curl",
            ["-g", "--proto", "=http,https", "-sS", "--max-time", "35", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
            this.execOpts(40000),
          ), 45000, "trace poll");
          if (this._closed || myPollEpoch !== this.pollEpoch) return;
          this.markPollActivity();
          const d = parseCurlJsonResponse(r);
          this.applyTraceSnapshot(d, cx, { sentAfter, sentGen, fromPoll: true });
        } catch (e) {
          if (this._closed || myPollEpoch !== this.pollEpoch) return;
          // A timeout-triggered failure must count as poll activity too, or a
          // healthy long-poll answer at 58s followed by the 4s backoff leaves
          // the 60s watchdog retiring a working loop for lack of a stamp.
          this.markPollActivity();
          if (sentGen !== this.traceGen || sentOkSeq !== this.traceOkSeq) continue;
          // If polling was paused while a long-poll request was in flight,
          // park immediately without counting that interruption as a trace fault.
          if (!this.wantsTracePolling()) continue;
          this.failCount = (this.failCount || 0) + 1;
          if (this.failCount >= 3 && this.failCount % 3 === 0 && !this.explicitBaseUrl && !this.configError) {
            const moved = await this.discoverGateway({
              allowReset: true,
              cx,
              expectedGen: sentGen,
              expectedOkSeq: sentOkSeq,
              pollEpoch: myPollEpoch,
            }).catch(() => false);
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            // Discovery returned within this epoch (address unchanged or not):
            // stamp the activity before any backoff so the watchdog sees it.
            this.markPollActivity();
            if (moved) {
              try { cx?.notify?.(); } catch (_) {}
              continue;
            }
            if (sentGen !== this.traceGen || sentOkSeq !== this.traceOkSeq) continue;
          }
          if (!this.routes.size || this.failCount >= 3) {
            const scope = (this.remote || !isLoopbackOrigin(this.baseUrl)) ? "Remote" : "Local";
            const httpStatus = /** @type {any} */ (e)?.httpStatus;
            let detail;
            if (this.masked) {
              if (Number.isInteger(httpStatus)) {
                detail = `HTTP ${httpStatus}${HTTP_REASONS[httpStatus] ? ` ${HTTP_REASONS[httpStatus]}` : ""}`;
              } else {
                const extraHost = nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl);
                detail = redactDiagnosticText(
                  /** @type {any} */ (e)?.message || String(e),
                  this.remote ? [extraHost, this.remote] : extraHost,
                );
              }
            } else {
              detail = /** @type {any} */ (e)?.message || String(e);
            }
            this.offline = `${scope} trace error: ${String(detail).slice(0, 240)}`;
            this._stageRenderError = null;
            this._requestsRenderError = null;
            this.loaded = false;
            if (this.agentMenu) {
              this.agentMenuGen += 1;
              this.agentMenu = null;
            }
            this.notifyAll(cx);
          }
          await this.sleepWithWaiters(cx, 4000, this._backoffWaiters);
          // A retired epoch must not refresh the new round's activity stamp.
          if (this._closed || myPollEpoch !== this.pollEpoch) return;
          this.markPollActivity();
        }
      } catch (e) {
        // A throw anywhere in one iteration (even before the exec try/catch)
        // must never exit poll(): back off and let the while loop retry.
        if (this._closed || myPollEpoch !== this.pollEpoch) return;
        try { console?.error?.("[routing] poll loop error", e); } catch (_) {}
        this.failCount = (this.failCount || 0) + 1;
        this.markPollActivity();
        await this.sleepWithWaiters(cx, 4000, this._backoffWaiters);
        if (this._closed || myPollEpoch !== this.pollEpoch) return;
        this.markPollActivity();
      }
      }
    } finally {
      if (myPollEpoch === this.pollEpoch) {
        this._livePolling = false;
      }
    }
  },

  async refreshAll(cx) {
    if (this._closed || this.demo || this.configError || !parseDirectGatewayUrl(this.baseUrl).ok) return;
    if (!this._livePolling && !this._closed && !this.demo) this._ensureLiveLoops?.(cx);
    if (this.traceInFlight) return this.traceInFlight;
    const mySeq = ++this.traceRefreshSeq;
    this.traceBusy = true;
    try { cx?.notify?.(); } catch (_) {}
    this.traceInFlight = (async () => {
      try {
        const sentAfter = this.seq;
        const sentGen = this.traceGen;
        const url = `${this.baseUrl}/v1/magpie/trace?after=${sentAfter}`;
        const r = await this.raceWithTimeout(cx, exec(
          "curl",
          ["-g", "--proto", "=http,https", "-sS", "--max-time", "15", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
          this.execOpts(20000),
        ), 25000, "refreshAll trace"); // race 25s > execOpts 20s > curl --max-time 15s
        if (this._closed) return;
        const d = parseCurlJsonResponse(r);
        if (d?.object === "trace") {
          this.applyTraceSnapshot(d, cx, { sentAfter, sentGen, fromPoll: false });
        }
      } catch (_) { /* keep existing state */ }
      finally {
        if (mySeq === this.traceRefreshSeq) {
          this.traceBusy = false;
          this.traceInFlight = null;
          if (!this._closed) {
            try { cx?.notify?.(); } catch (_) {}
          }
        }
      }
    })();
    this.fetchQuotas(cx).catch(() => {});
    return this.traceInFlight;
  },

  loadStagePrefs() {
    try {
      const v = typeof localStorage !== "undefined" ? localStorage.getItem("routing.stageStyle") : null;
      if (v && STAGE_STYLES.includes(v)) this.stageStyle = v;
    } catch (_) { /* ignore storage errors */ }
  },

  saveStagePrefs() {
    if (this.demo) return;
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("routing.stageStyle", this.stageStyle);
    } catch (_) { /* ignore storage errors */ }
  },

  cycleStageStyle(cx) {
    this._stageStyleTouched = true;
    const i = STAGE_STYLES.indexOf(this.stageStyle);
    this.stageStyle = STAGE_STYLES[(i + 1) % STAGE_STYLES.length];
    this.saveStagePrefs();
    if (this.stageStyle !== "minimal" && this.isPanelVisible()) {
      this.ensureFrameTimer();
    }
    this.notifyAll(cx);
  },

  loadAlertPrefs() {
    try {
      const v = typeof localStorage !== "undefined" ? localStorage.getItem("routing.alerts") : null;
      if (v === "false" || v === "0") this.alertsEnabled = false;
      else if (v === "true" || v === "1") this.alertsEnabled = true;
    } catch (_) { /* ignore storage errors */ }
  },

  saveAlertPrefs() {
    if (this.demo) return;
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("routing.alerts", this.alertsEnabled ? "true" : "false");
    } catch (_) { /* ignore storage errors */ }
  },

  toggleAlerts(cx) {
    this.alertsEnabled = !this.alertsEnabled;
    this.saveAlertPrefs();
    if (this.alertsEnabled) {
      this.wakePausedLoops();
    }
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
  },

  loadMaskedPrefs() {
    try {
      const v = typeof localStorage !== "undefined" ? localStorage.getItem("routing.masked") : null;
      if (v === "false" || v === "0") this.masked = false;
      else if (v === "true" || v === "1") this.masked = true;
    } catch (_) { /* ignore storage errors */ }
  },

  saveMaskedPrefs() {
    if (this.demo) return;
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("routing.masked", this.masked ? "true" : "false");
    } catch (_) { /* ignore storage errors */ }
  },

  toggleMasked(cx) {
    this.masked = !this.masked;
    this.saveMaskedPrefs();
    this.notifyAll(cx);
  },

  async runMagpieCli(args, timeout = 12000) {
    if (!this.remote && this.isWindows()) {
      return exec("magpie", args, this.execOpts(timeout));
    }
    const cmd = `PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" magpie ${args.map(shellQuote).join(" ")}`;
    return exec("sh", ["-c", cmd], this.execOpts(timeout));
  },

  recoveryIntentStale(epoch, okSeq) {
    return this.targetEpoch !== epoch || this.traceOkSeq !== okSeq;
  },

  hasRecoverableFault({ local = false } = {}) {
    if (this.offline === "Connecting to Magpie…"
      && !(this.failCount > 0 || Boolean(this.startGatewayError))) return false;
    if (this.demo) return Boolean(this.offline);
    if (local && (this.remote || !this.cliControlState().targetOk)) return false;
    return Boolean(this.offline);
  },

  spawnRecovery(cx, fn, { local = false } = {}) {
    const epoch = this.targetEpoch;
    const okSeq = this.traceOkSeq;
    this.spawnAction(cx, async (/** @type {any} */ cx2) => {
      if (this.recoveryIntentStale(epoch, okSeq)) return false;
      if (!this.hasRecoverableFault({ local })) return false;
      return fn(cx2);
    });
  },

  recoverFromRenderError(cx2) {
    this.clearRenderErrorState();
    if (this.demo) {
      this.notifyAll(cx2);
      this.spawnAction(cx2, async (/** @type {any} */ cx3) => {
        await this.loadDemo(cx3);
        if (this._closed) return;
        this._stageRenderError = null;
        this._requestsRenderError = null;
        this.notifyAll(cx3);
      });
      return;
    }
    if (this.offline) {
      this.notifyAll(cx2);
      this.spawnRecovery(cx2, async (/** @type {any} */ cx3) => {
        const res = await this.retryGateway(cx3);
        if (this._closed) return;
        this._stageRenderError = null;
        this._requestsRenderError = null;
        this.notifyAll(cx3);
        return res;
      });
      return;
    }
    this.notifyAll(cx2);
    this.spawnAction(cx2, async (/** @type {any} */ cx3) => {
      await Promise.allSettled([this.refreshAll(cx3), this.fetchQuotas(cx3)]);
      if (this._closed) return;
      this._stageRenderError = null;
      this._requestsRenderError = null;
      this.notifyAll(cx3);
    });
  },

  blurAndClearGatewayInputs() {
    for (const st of [this._gwHostInput, this._gwRemotePortInput, this._gwUrlInput, this._gwNameInput]) {
      if (!st) continue;
      try { st.blur?.(); } catch (_) {}
      try { st.set_value?.(""); } catch (_) {}
    }
    this._gwFocusedField = "";
  },

  ensureGatewayInputs() {
    if (this._closed || checking?.()) return false;
    /**
     * @param {string} fieldKey
     * @param {string} placeholder
     */
    const createState = (fieldKey, placeholder) => {
      const st = InputState.new({ placeholder, value: "" });
      st.on("focus", (_ev, cx2) => {
        if (this._closed) return;
        if (this._gwFocusedField !== fieldKey) {
          this._gwFocusedField = fieldKey;
          try { cx2?.notify?.(); } catch (_) {}
        }
      });
      st.on("blur", (_ev, cx2) => {
        if (this._closed) return;
        if (this._gwFocusedField === fieldKey) {
          this._gwFocusedField = "";
          try { cx2?.notify?.(); } catch (_) {}
        }
      });
      st.on("change", (_ev, cx2) => {
        if (this._closed || !this.addGatewayError) return;
        this.addGatewayError = "";
        try { cx2?.notify?.(); } catch (_) {}
      });
      st.on("submit", (_ev, cx2) => {
        if (this._closed) return;
        this.spawnAction(cx2, (/** @type {any} */ cx3) => this.submitAddGateway(cx3));
      });
      return st;
    };
    if (!this._gwHostInput) this._gwHostInput = createState("host", "e.g. columbus");
    if (!this._gwRemotePortInput) this._gwRemotePortInput = createState("remotePort", "Port or URL (auto)");
    if (!this._gwUrlInput) this._gwUrlInput = createState("url", "http://10.0.0.5:3425");
    if (!this._gwNameInput) this._gwNameInput = createState("name", "Display label");
    return true;
  },

  focusActiveGatewayInput(cx) {
    const target = this.addGatewayMode === "url" ? this._gwUrlInput : this._gwHostInput;
    if (!target) return;
    try { target.focus?.(); } catch (_) {}
    try {
      cx?.timer?.after?.(0, () => {
        if (this._closed || !this.gatewayMenuOpen || !this.addGatewayOpen) return;
        const cur = this.addGatewayMode === "url" ? this._gwUrlInput : this._gwHostInput;
        try { cur?.focus?.(); } catch (_) {}
      });
    } catch (_) {}
  },

  toggleGatewayMenu(cx) {
    if (this._closed) return;
    this._pendingDeleteGatewayId = null;
    const stageHoverCleared = this.hoveredAcct !== null || this.hoveredAgent !== null;
    this.agentMenuGen += 1;
    this.agentMenu = null;
    this.hoveredQuotaProv = null;
    this.hoveredAcct = null;
    this.hoveredAgent = null;
    const nextOpen = !this.gatewayMenuOpen;
    this.gatewayMenuOpen = nextOpen;
    if (!nextOpen) {
      this.addGatewayOpen = false;
      this.addGatewayError = "";
      this.blurAndClearGatewayInputs();
    } else if (!this.demo) {
      this.spawnAction(cx, (/** @type {any} */ cx3) => this.loadHcMachines(cx3));
    }
    if (stageHoverCleared) this.notifyRootAndStage(cx);
    else {
      try { cx?.notify?.(); } catch (_) {}
    }
    if (nextOpen) {
      try {
        cx?.timer?.after?.(0, () => {
          if (this._closed) return;
          if (this.gatewayMenuOpen && !this.addGatewayOpen) {
            try { this._menuFocus?.focus?.(); } catch (_) {}
          }
        });
      } catch (_) {}
    }
  },

  openAddGatewayForm(cx) {
    if (this._closed || this.demo) return;
    this._pendingDeleteGatewayId = null;
    this.addGatewayOpen = true;
    this.addGatewayError = "";
    this.ensureGatewayInputs();
    this.focusActiveGatewayInput(cx);
    try { cx?.notify?.(); } catch (_) {}
  },

  cycleGatewayFormFocus(currentKey, reverse = false, cx = null) {
    if (this._closed || this.demo || !this.addGatewayOpen) return false;
    this.ensureGatewayInputs();
    const fields = this.addGatewayMode === "url"
      ? [
          { key: "url", input: this._gwUrlInput },
          { key: "name", input: this._gwNameInput },
        ]
      : [
          { key: "host", input: this._gwHostInput },
          { key: "remotePort", input: this._gwRemotePortInput },
          { key: "name", input: this._gwNameInput },
        ];
    const activeKey = currentKey || this._gwFocusedField || fields[0].key;
    const idx = Math.max(0, fields.findIndex((f) => f.key === activeKey));
    const nextIdx = reverse
      ? (idx - 1 + fields.length) % fields.length
      : (idx + 1) % fields.length;
    const prevField = fields[idx];
    const nextField = fields[nextIdx];
    const target = nextField?.input;
    if (!target) return false;
    if (prevField?.input && prevField.input !== target) {
      try { prevField.input.blur?.(); } catch (_) {}
    }
    this._gwFocusedField = nextField.key;
    try { target.focus?.(); } catch (_) {}
    try { cx?.notify?.(); } catch (_) {}
    return true;
  },

  setAddGatewayMode(mode, cx) {
    if (this._closed || this.demo) return;
    this._pendingDeleteGatewayId = null;
    const nextMode = mode === "url" ? "url" : "remote";
    this.addGatewayMode = nextMode;
    this.addGatewayError = "";
    this.ensureGatewayInputs();
    if (nextMode === "url") {
      try { this._gwHostInput?.blur?.(); } catch (_) {}
      try { this._gwRemotePortInput?.blur?.(); } catch (_) {}
    } else {
      try { this._gwUrlInput?.blur?.(); } catch (_) {}
    }
    this.focusActiveGatewayInput(cx);
    try { cx?.notify?.(); } catch (_) {}
  },

  cancelAddGateway(cx) {
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.blurAndClearGatewayInputs();
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
      try {
        cx?.timer?.after?.(0, () => {
          if (!this._closed && this.gatewayMenuOpen && !this.addGatewayOpen) {
            try { this._menuFocus?.focus?.(); } catch (_) {}
          }
        });
      } catch (_) {}
    }
  },

  handleGatewayEscape(cx) {
    cx?.stop_propagation?.();
    if (this.addGatewayOpen) {
      this.cancelAddGateway(cx);
      return;
    }
    this.closeMenus(cx);
  },

  async loadHcMachines(cx, { force = false } = {}) {
    if (this._closed || this.demo || checking?.()) return;
    if (!force && this._hcMachinesInFlight) return this._hcMachinesInFlight;
    if (!force && this._hcMachinesAt > 0 && (Date.now() - this._hcMachinesAt) < 15000) return;
    const mySeq = ++this._hcMachinesSeq;
    const timerCx = cx || this._asyncCx;
    const p = (async () => {
      /** @type {any} */
      let timeoutHandle = null;
      let timeoutKind = "";
      try {
        const hcP = Promise.resolve(hc(["machine", "ls", "--json"]));
        hcP.catch(() => {});
        const timeoutP = new Promise((resolve) => {
          const onTimeout = () => resolve({ code: -1, stdout: "", timedOut: true });
          let scheduled = false;
          if (typeof timerCx?.timer?.after === "function") {
            try {
              timeoutHandle = timerCx.timer.after(10000, onTimeout);
              timeoutKind = "cx";
              scheduled = true;
            } catch (_) {
              timeoutKind = "";
              timeoutHandle = null;
            }
          }
          if (!scheduled && typeof setTimeout === "function") {
            try {
              timeoutHandle = setTimeout(onTimeout, 10000);
              if (typeof timeoutHandle?.unref === "function") timeoutHandle.unref();
              timeoutKind = "node";
            } catch (_) {
              timeoutKind = "";
              timeoutHandle = null;
            }
          }
        });
        const r = await (timeoutHandle ? Promise.race([hcP, timeoutP]) : hcP);
        if (this._closed || mySeq !== this._hcMachinesSeq || r?.code !== 0) return;
        this.hcMachines = parseHcMachines(r.stdout || "");
        this._hcMachinesAt = Date.now();
        if (!this._closed && this.gatewayMenuOpen) {
          try { cx?.notify?.(); } catch (_) {}
        }
      } catch (_) { /* optional hc discovery */ }
      finally {
        if (timeoutHandle) {
          try {
            if (timeoutKind === "cx") timeoutHandle.cancel?.();
            else if (timeoutKind === "node") clearTimeout(timeoutHandle);
          } catch (_) {}
        }
      }
    })().finally(() => {
      if (this._hcMachinesInFlight === p) this._hcMachinesInFlight = null;
    });
    this._hcMachinesInFlight = p;
    return p;
  },

  _nextGatewayId(prefix, seed) {
    const used = new Set((this.gateways || []).map((g) => g.id));
    used.add("local");
    const slug = String(seed || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "gw";
    let cand = `${prefix}-${slug}`;
    let n = 2;
    while (used.has(cand)) cand = `${prefix}-${slug}-${n++}`;
    return cand;
  },

  _serializeGatewaysPayload(baseObj) {
    const gateways = this.gateways?.length ? this.gateways : [createLocalGateway()];
    const active = gateways.find((g) => g.id === this.activeGatewayId) || gateways[0];
    const serializedList = [
      { id: "local", kind: "local", name: "Localhost", baseUrl: DEFAULT_BASE_URL },
      ...gateways.filter((g) => g && g.id !== "local" && g.kind !== "local").map((g) => (
        g.kind === "remote"
          ? {
            id: g.id,
            kind: "remote",
            ...(g.name ? { name: g.name } : {}),
            remote: g.remote,
            ...(g.explicitBaseUrl && g.baseUrl ? { baseUrl: g.baseUrl, explicitBaseUrl: true } : {}),
          }
          : {
            id: g.id,
            kind: "url",
            ...(g.name ? { name: g.name } : {}),
            baseUrl: g.baseUrl || DEFAULT_BASE_URL,
          }
      )),
    ];
    const topBaseUrl = active.baseUrl || DEFAULT_BASE_URL;
    const topLabel = active.kind === "local"
      ? "localhost · 127.0.0.1:3425"
      : active.kind === "remote"
        ? (active.name || `${active.remote} · ${topBaseUrl.replace(/^https?:\/\//i, "")}`)
        : (active.name || topBaseUrl);
    const merged = {
      ...(baseObj && typeof baseObj === "object" && !Array.isArray(baseObj) ? baseObj : {}),
      remote: active.kind === "remote" ? active.remote : null,
      label: topLabel,
      baseUrl: topBaseUrl,
      activeGateway: active.id,
      gateways: serializedList,
    };
    return `${JSON.stringify(merged, null, 2)}\n`;
  },

  persistGatewaysConfig({ allowOverwriteCorrupt = false, warnOnFailure = false } = {}) {
    if (this._closed || this.demo || checking?.()) return Promise.resolve(false);
    const task = (this._configWriteChain || Promise.resolve()).catch(() => {}).then(async () => {
      if (this._closed || this.demo || checking?.()) return false;
      if (this._diskConfigCorrupt && !allowOverwriteCorrupt) return false;
      const cfgPath = `${appHome()}/mods/routing/config.json`;
      const bakPath = `${cfgPath}.bak`;
      let sawMissing = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (this._closed || this.demo || checking?.()) return false;
        const snap = await this._readRawFileSnapshot(cfgPath);
        if (this._closed) return false;
        if (snap.status === "error") return false;
        sawMissing = snap.status === "missing";
        const inspected = snap.status === "ok" && snap.raw !== null
          ? this._inspectDiskConfigSnapshot(snap.raw)
          : null;
        const wasHydrated = this._gatewaysHydrated;
        this._hydrateInitialGatewaysIfNeeded(snap, inspected);
        if (!wasHydrated && this._gatewaysHydrated) this.notifyAll(this._asyncCx);
        if (this._gatewaysHydrated === true && inspected && !inspected.corrupt && inspected.norm) {
          if (!this.gateways?.length) this.gateways = [createLocalGateway()];
          const existingIds = new Set(this.gateways.map((g) => g?.id).filter(Boolean));
          const existingEps = new Set(this.gateways.map((g) => this._gatewayEndpointKey(g)));
          let mergedDisk = false;
          for (const dg of inspected.norm.gateways || []) {
            if (!dg || dg.id === "local" || dg.kind === "local") continue;
            const ep = this._gatewayEndpointKey(dg);
            if (existingIds.has(dg.id) || existingEps.has(ep)) continue;
            if (this._deletedGatewayIds?.has(dg.id) || this._deletedGatewayEndpoints?.has(ep)) continue;
            this.gateways.push({ ...dg });
            existingIds.add(dg.id);
            existingEps.add(ep);
            mergedDisk = true;
          }
          if (mergedDisk) this.notifyAll(this._asyncCx);
        }
        if (snap.status === "missing" && (this.gateways?.length || 0) <= 1 && this.activeGatewayId === "local" && !allowOverwriteCorrupt) {
          this.saveGatewaysBackup();
          return true;
        }
        let baseObj = {};
        let rawIsCorrupt = false;
        if (inspected) {
          rawIsCorrupt = inspected.corrupt;
          if (inspected.parsed) {
            baseObj = { ...inspected.parsed };
            delete baseObj.demo;
          }
        }
        if (rawIsCorrupt) {
          this._diskConfigCorrupt = true;
          if (!allowOverwriteCorrupt) {
            return false;
          }
          const bakSnap = await this._readRawFileSnapshot(bakPath);
          if (this._closed) return false;
          if (bakSnap.status !== "error" && snap.raw !== null) {
            await writeTextFile(bakPath, snap.raw, bakSnap.raw).catch(() => {});
          }
          if (this._closed) return false;
        }
        const nextJson = this._serializeGatewaysPayload(baseObj);
        if (snap.raw === nextJson) {
          this._diskConfigWriteSeq = (this._diskConfigWriteSeq || 0) + 1;
          this._diskConfigCorrupt = false;
          this._gatewaysHydrated = true;
          this.saveGatewaysBackup();
          return true;
        }
        try {
          await writeTextFile(cfgPath, nextJson, snap.raw);
          this._diskConfigWriteSeq = (this._diskConfigWriteSeq || 0) + 1;
          this._diskConfigCorrupt = false;
          this._gatewaysHydrated = true;
          this.saveGatewaysBackup();
          return true;
        } catch (_) {
          // Retry with fresh CAS snapshot
        }
      }
      if (sawMissing) this.saveGatewaysBackup();
      return false;
    }).then((ok) => {
      if (!ok && warnOnFailure && !this._closed && !this.demo && !checking?.()) {
        try {
          notify({
            title: "Magpie Gateway",
            level: "warning",
            timeout: 6000,
            body: "Applied in memory, but failed to save mods/routing/config.json.",
          });
        } catch (_) {}
      }
      return Boolean(ok);
    });
    this._configWriteChain = task;
    return task;
  },

  activateGatewayTarget(gw, cx, { keepMenuOpen = false } = {}) {
    if (!this.gateways?.length) this.gateways = [createLocalGateway()];
    const target = gw || this.gateways[0];
    this.gatewaySwitchSeq = (this.gatewaySwitchSeq || 0) + 1;
    const mySwitchSeq = this.gatewaySwitchSeq;
    this.configReady = true;
    this.configError = false;
    this.activeGatewayId = target.id;
    this.remote = target.kind === "remote" ? target.remote : null;
    const nextBaseUrl = target.baseUrl || DEFAULT_BASE_URL;
    this.explicitBaseUrl = target.kind === "url" ? true : Boolean(target.explicitBaseUrl);
    this.explicitLabel = Boolean(target.name);
    this.remoteLabel = target.kind === "local"
      ? "localhost · 127.0.0.1:3425"
      : target.kind === "remote"
        ? (target.name || `${target.remote} · ${nextBaseUrl.replace(/^https?:\/\//i, "")}`)
        : (target.name || nextBaseUrl);
    this.discoveredBaseUrl = null;
    this.gatewayMeta = null;
    this.discoverySeq += 1;
    this.localProviderIcons = new Map();
    this.providerIcons = new VersionedIconMap();
    this.agentWrites.clear();
    this._startGatewaySeq = (this._startGatewaySeq || 0) + 1;
    this.startingGateway = false;
    this.targetDiscovering = !this.explicitBaseUrl;
    this._ensureModVersion(cx || this._asyncCx);
    this.switchTarget(nextBaseUrl, cx, { preserveGatewayMenu: keepMenuOpen });
    if (this._closed || this.demo || checking?.()) {
      this.pollEpoch = (this.pollEpoch || 0) + 1;
      this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1;
    } else {
      if (this._livePolling) {
        this.pollEpoch = (this.pollEpoch || 0) + 1;
        this.drainWaiters(this._tracePauseWaiters);
      }
      if (this._quotaPolling) {
        this.quotaPollEpoch = (this.quotaPollEpoch || 0) + 1;
        this.drainWaiters(this._quotaPauseWaiters);
        this.wakeQuotaSleep();
      }
    }
    this.notifyAll(cx);
    return mySwitchSeq;
  },

  async _runPostSwitchRefresh(mySwitchSeq, cx) {
    if (this._closed || this.demo || checking?.() || (this.gatewaySwitchSeq || 0) !== mySwitchSeq) return;
    const startEpoch = this.targetEpoch;
    if (!this.configError && !this.explicitBaseUrl) {
      this.targetDiscovering = true;
      try { cx?.notify?.(); } catch (_) {}
      try {
        await this.discoverGateway({ allowReset: true, cx, expectedEpoch: startEpoch }).catch(() => false);
      } finally {
        if ((this.gatewaySwitchSeq || 0) === mySwitchSeq) {
          this.targetDiscovering = false;
        }
      }
      if (this._closed || (this.gatewaySwitchSeq || 0) !== mySwitchSeq) return;
    }
    const activeEpoch = this.targetEpoch;
    this.discoverProviders(activeEpoch).then(() => {
      if (this._closed || this.targetEpoch !== activeEpoch) return;
      this.notifyAll(cx);
    }).catch(() => {});
    const hostCx = this._pollCx || cx || this._asyncCx;
    if (!this._closed && !this.demo && !checking?.()) {
      const hadTraceIntent = Boolean(this._livePolling || this._bootPollingRequested);
      this._restartLiveLoops(hostCx);
      if (hadTraceIntent) {
        if (!this.wantsTracePolling()) {
          await this.refreshAll(cx);
        }
        return;
      }
    }
    await this.refreshAll(cx);
  },

  async selectGateway(id, cx) {
    if (this._closed) return false;
    this._pendingDeleteGatewayId = null;
    if (!this.gateways?.length) this.gateways = [createLocalGateway()];
    const gw = this.gateways.find((g) => g.id === id);
    if (!gw) return false;
    if (this.demo) {
      const nextBaseUrl = gw.baseUrl || DEFAULT_BASE_URL;
      this.activeGatewayId = gw.id;
      this.remote = gw.kind === "remote" ? (gw.remote || null) : null;
      this.baseUrl = nextBaseUrl;
      this.explicitBaseUrl = gw.kind === "url" ? true : Boolean(gw.explicitBaseUrl);
      this.explicitLabel = gw.kind !== "local" && Boolean(gw.name);
      this.remoteLabel = gw.kind === "local"
        ? "localhost · 127.0.0.1:3425"
        : gw.kind === "remote"
          ? (gw.name || `${gw.remote} · ${nextBaseUrl.replace(/^https?:\/\//i, "")}`)
          : (gw.name || nextBaseUrl);
      this.closeMenus(cx);
      this.notifyAll(cx);
      return true;
    }
    if (this.configReady && !this.configError && gw.id === this.activeGatewayId) {
      this.closeMenus(cx);
      return true;
    }
    const mySwitchSeq = this.activateGatewayTarget(gw, cx);
    const persistP = this.persistGatewaysConfig({ allowOverwriteCorrupt: false });
    await Promise.allSettled([this._runPostSwitchRefresh(mySwitchSeq, cx), persistP]);
    return true;
  },

  async quickAddMachine(machineName, cx) {
    if (this._closed || this.demo) return false;
    this._pendingDeleteGatewayId = null;
    const hv = validateHerdrHost(machineName);
    if (!hv.ok || hv.host.toLowerCase() === "localhost") return false;
    if (!this.gateways?.length) this.gateways = [createLocalGateway()];
    let gw = this.gateways.find((g) => g.kind === "remote" && String(g.remote || "").toLowerCase() === hv.host.toLowerCase() && !g.explicitBaseUrl);
    if (!gw) {
      gw = { id: this._nextGatewayId("remote", hv.host), kind: "remote", name: "", remote: hv.host, baseUrl: DEFAULT_BASE_URL, explicitBaseUrl: false };
      this.gateways.push(gw);
    }
    this._deletedGatewayIds?.delete(gw.id);
    this._deletedGatewayEndpoints?.delete(this._gatewayEndpointKey(gw));
    const mySwitchSeq = this.activateGatewayTarget(gw, cx);
    const persistP = this.persistGatewaysConfig({ allowOverwriteCorrupt: true, warnOnFailure: true });
    await Promise.allSettled([this._runPostSwitchRefresh(mySwitchSeq, cx), persistP]);
    return true;
  },

  async submitAddGateway(cx) {
    if (this._closed || this.demo || !this.addGatewayOpen) return false;
    this._pendingDeleteGatewayId = null;
    if (!this.gateways?.length) this.gateways = [createLocalGateway()];
    const customName = String(this._gwNameInput?.value?.() || "").trim().slice(0, 64);
    /** @param {ReturnType<typeof parseDirectGatewayUrl>} parsed */
    const upsertUrlGateway = (parsed) => {
      if (parsed.isDefaultLocal) return this.gateways[0];
      let hit = this.gateways.find((g) => g.kind === "url" && g.baseUrl === parsed.baseUrl) || null;
      if (hit) {
        if (customName) hit.name = customName;
        return hit;
      }
      hit = {
        id: this._nextGatewayId("url", `${parsed.host}-${parsed.port || parsed.scheme}`),
        kind: "url",
        name: customName,
        remote: null,
        baseUrl: parsed.baseUrl,
        explicitBaseUrl: true,
      };
      this.gateways.push(hit);
      return hit;
    };
    let gw = null;
    if (this.addGatewayMode === "url") {
      const rawUrl = String(this._gwUrlInput?.value?.() || "");
      const parsed = parseDirectGatewayUrl(rawUrl);
      if (!parsed.ok) {
        this.addGatewayError = parsed.error;
        try { cx?.notify?.(); } catch (_) {}
        return false;
      }
      gw = upsertUrlGateway(parsed);
    } else {
      const rawHost = String(this._gwHostInput?.value?.() || "");
      const hv = validateHerdrHost(rawHost);
      if (!hv.ok) {
        this.addGatewayError = hv.error;
        try { cx?.notify?.(); } catch (_) {}
        return false;
      }
      const ep = parseRemoteGatewayEndpoint(this._gwRemotePortInput?.value?.());
      if (!ep.ok) {
        this.addGatewayError = ep.error;
        try { cx?.notify?.(); } catch (_) {}
        return false;
      }
      if (hv.host.toLowerCase() === "localhost") {
        if (!ep.explicit || isDefaultLocalLoopback(ep.baseUrl)) {
          gw = this.gateways[0];
        } else {
          gw = upsertUrlGateway(parseDirectGatewayUrl(ep.baseUrl));
        }
      } else if (ep.explicit) {
        gw = this.gateways.find((g) => g.kind === "remote" && String(g.remote || "").toLowerCase() === hv.host.toLowerCase() && Boolean(g.explicitBaseUrl) && g.baseUrl === ep.baseUrl) || null;
        if (gw) {
          if (customName) gw.name = customName;
        } else {
          const idSeed = ep.port
            ? `${hv.host}-${ep.port}`
            : `${hv.host}-${ep.baseUrl.replace(/^https?:\/\//i, "")}`;
          gw = {
            id: this._nextGatewayId("remote", idSeed),
            kind: "remote",
            name: customName,
            remote: hv.host,
            baseUrl: ep.baseUrl,
            explicitBaseUrl: true,
          };
          this.gateways.push(gw);
        }
      } else {
        gw = this.gateways.find((g) => g.kind === "remote" && String(g.remote || "").toLowerCase() === hv.host.toLowerCase() && !g.explicitBaseUrl) || null;
        if (gw) {
          if (customName) gw.name = customName;
        } else {
          gw = {
            id: this._nextGatewayId("remote", hv.host),
            kind: "remote",
            name: customName,
            remote: hv.host,
            baseUrl: DEFAULT_BASE_URL,
            explicitBaseUrl: false,
          };
          this.gateways.push(gw);
        }
      }
    }
    if (gw && gw.id !== "local" && gw.kind !== "local") {
      this._deletedGatewayIds?.delete(gw.id);
      this._deletedGatewayEndpoints?.delete(this._gatewayEndpointKey(gw));
    }
    this.blurAndClearGatewayInputs();
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    const mySwitchSeq = this.activateGatewayTarget(gw, cx);
    const persistP = this.persistGatewaysConfig({ allowOverwriteCorrupt: true, warnOnFailure: true });
    await Promise.allSettled([this._runPostSwitchRefresh(mySwitchSeq, cx), persistP]);
    return true;
  },

  async deleteGateway(id, cx) {
    if (this._closed || this.demo || !id || id === "local") return false;
    this._pendingDeleteGatewayId = null;
    if (!this.gateways?.length) return false;
    const idx = this.gateways.findIndex((g) => g.id === id && g.id !== "local" && g.kind !== "local");
    if (idx < 0) return false;
    const removedGw = this.gateways[idx];
    this._deletedGatewayIds.add(id);
    this._deletedGatewayEndpoints.add(this._gatewayEndpointKey(removedGw));
    const wasActive = this.activeGatewayId === id;
    const wasMenuOpen = Boolean(this.gatewayMenuOpen);
    this.gateways.splice(idx, 1);
    if (wasActive) {
      const mySwitchSeq = this.activateGatewayTarget(this.gateways[0], cx, { keepMenuOpen: wasMenuOpen });
      const persistP = this.persistGatewaysConfig({ allowOverwriteCorrupt: true, warnOnFailure: true });
      await Promise.allSettled([this._runPostSwitchRefresh(mySwitchSeq, cx), persistP]);
      return true;
    }
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
    await this.persistGatewaysConfig({ allowOverwriteCorrupt: true, warnOnFailure: true });
    return true;
  },

  async openMagpiePanel(cx) {
    if (this._closed || this.remote || !this.cliControlState().targetOk) return;
    try {
      await this.runMagpieCli(["panel"], 8000);
    } catch (_) { /* ignore */ }
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
  },

  formatStartGatewayError() {
    const err = this.startGatewayError;
    if (!err) return "";
    if (typeof err === "string") return this.masked ? "Failed to start Magpie" : err;
    if (err.kind === "not_found") return "magpie CLI not found on PATH";
    if (err.kind === "pending") return "Start requested — gateway not reachable yet; click Retry";
    if (err.kind === "exit") {
      if (this.masked) return `Failed to start Magpie${err.code != null ? ` (exit ${err.code})` : ""}`;
      return err.raw || `Failed to start Magpie${err.code != null ? ` (exit ${err.code})` : ""}`;
    }
    if (err.kind === "exception") {
      if (this.masked) return "Failed to start Magpie";
      return err.raw || "Failed to start Magpie";
    }
    return "";
  },

  async retryGateway(cx) {
    if (this._closed) return false;
    if (this.demo) {
      this.startGatewayError = null;
      await this.loadDemo(cx);
      if (this._closed) return false;
      return Boolean(this.loaded && !this.offline);
    }
    const startEpoch = this.targetEpoch;
    const startOkSeq = this.traceOkSeq;
    const prevOffline = this.offline;
    const prevFails = this.failCount || 0;
    this.startGatewayError = null;
    this.failCount = 0;
    this.offline = "Connecting to Magpie…";
    this._stageRenderError = null;
    this._requestsRenderError = null;
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
    let moved = false;
    let reloadedConfig = false;
    if (this.configError) {
      const cfgPath = `${appHome()}/mods/routing/config.json`;
      const snap = await this._readRawFileSnapshot(cfgPath);
      if (this._closed) return false;
      if (this.targetEpoch !== startEpoch) {
        return Boolean(this.loaded && !this.offline);
      }
      if (snap.status === "missing") {
        this.configError = false;
        this._diskConfigCorrupt = false;
        this._applyNormalizedTarget(normalizeGatewaysConfig(null));
        this._gatewaysHydrated = true;
        this.switchTarget(this.baseUrl, cx, { preserveGatewayMenu: true });
        moved = true;
        reloadedConfig = true;
      } else if (snap.status === "ok" && snap.raw !== null) {
        const inspected = this._inspectDiskConfigSnapshot(snap.raw);
        if (!inspected.corrupt) {
          if (inspected.parsed?.demo) {
            this.configError = false;
            this._diskConfigCorrupt = false;
            this.demo = true;
            this._livePolling = false;
            this._quotaPolling = false;
            this._bootPollingRequested = false;
            this._restartLiveLoops(cx);
            this.stopFrameTimer();
            if (typeof this._idleTimer?.cancel === "function") {
              try { this._idleTimer.cancel(); } catch (_) {}
            }
            this._idleTimer = null;
            if (typeof this._updateTimer?.cancel === "function") {
              try { this._updateTimer.cancel(); } catch (_) {}
            }
            this._updateTimer = null;
            await this.loadDemo(cx);
            if (this._closed) return false;
            return Boolean(this.loaded && !this.offline);
          }
          if (inspected.norm) {
            this.configError = false;
            this._diskConfigCorrupt = false;
            this._applyNormalizedTarget(inspected.norm);
            this._gatewaysHydrated = true;
            this.saveGatewaysBackup();
            this.switchTarget(this.baseUrl, cx, { preserveGatewayMenu: true });
            moved = true;
            reloadedConfig = true;
          }
        }
      }
    }
    const expectedAfterReload = moved ? this.targetEpoch : startEpoch;
    if (!this.configError && !this.explicitBaseUrl) {
      const discMoved = await this.discoverGateway({ allowReset: true, cx, expectedEpoch: expectedAfterReload }).catch(() => false);
      if (this._closed) return false;
      if (!discMoved && this.targetEpoch !== expectedAfterReload) {
        return Boolean(this.loaded && !this.offline);
      }
      moved = moved || discMoved;
    } else if (this.targetEpoch !== expectedAfterReload) {
      return Boolean(this.loaded && !this.offline);
    }
    if (reloadedConfig && !this.configError) {
      const provEpoch = this.targetEpoch;
      this.discoverProviders(provEpoch).then(() => {
        if (this._closed || this.targetEpoch !== provEpoch) return;
        this.notifyAll(cx);
      }).catch(() => {});
    }
    const activeEpoch = this.targetEpoch;
    const activeOkSeq = moved ? this.traceOkSeq : startOkSeq;
    this.wakePausedLoops();
    this.wakeBackoff();
    await this.refreshAll(cx);
    if (this._closed) return false;
    if (this.targetEpoch !== activeEpoch) {
      return Boolean(this.loaded && !this.offline);
    }
    if ((moved || (this._bootPollingRequested && (!this._livePolling || !this._quotaPolling))) && !this.demo && !checking?.()) {
      this._restartLiveLoops(cx);
    }
    if (!this.loaded && this.offline === "Connecting to Magpie…" && this.traceOkSeq === activeOkSeq) {
      this.failCount = moved ? 1 : Math.max(prevFails, 1);
      const unreachableMsg = (this.configError || !parseDirectGatewayUrl(this.baseUrl).ok)
        ? "Invalid gateway configuration"
        : (this.masked && !isLoopbackOrigin(this.baseUrl))
          ? "Magpie gateway unreachable"
          : `Magpie gateway unreachable (${this.baseUrl})`;
      this.offline = (!moved && prevOffline && prevOffline !== "Connecting to Magpie…")
        ? prevOffline
        : unreachableMsg;
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
    }
    return Boolean(this.loaded && !this.offline);
  },

  async startMagpie(cx) {
    if (this._closed || this.remote || this.startingGateway || !this.cliControlState().targetOk) return false;
    const mySeq = (this._startGatewaySeq = (this._startGatewaySeq || 0) + 1);
    const startEpoch = this.targetEpoch;
    const startOkSeq = this.traceOkSeq;
    this.startingGateway = true;
    this.startGatewayError = null;
    try {
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
      let r;
      if (!this.remote && this.isWindows()) {
        const ps = "$cmd = Get-Command magpie -ErrorAction SilentlyContinue;"
          + " if (-not $cmd) { [Console]::Error.WriteLine('magpie not found on PATH'); exit 127 };"
          + " try { Start-Process -FilePath $cmd.Source -ArgumentList 'tray' -WindowStyle Hidden -ErrorAction Stop }"
          + " catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
        r = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], this.execOpts(10000));
        if (this._closed) return false;
      } else {
        r = await this.runMagpieCli(["daemon", "start"], 8000);
        if (this._closed) return false;
        if (r?.code !== 0) {
          if (this._closed || this.remote || this.targetEpoch !== startEpoch || this.traceOkSeq !== startOkSeq || !this.cliControlState().targetOk) return false;
          const sh = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";'
            + ' command -v magpie >/dev/null 2>&1 || { echo "magpie not found on PATH" >&2; exit 127; };'
            + ' nohup magpie tray </dev/null >/dev/null 2>&1 &';
          r = await exec("sh", ["-c", sh], this.execOpts(8000));
          if (this._closed) return false;
        }
      }
      if (r?.code !== 0) {
        if (!this._closed && this.targetEpoch === startEpoch && this.traceOkSeq === startOkSeq && (!this.loaded || this.offline)) {
          if (r?.code === 127) {
            this.startGatewayError = { kind: "not_found" };
          } else {
            const raw = stripAnsi(r?.stderr || r?.stdout || "").trim().split(/\r?\n/).pop() || "";
            this.startGatewayError = { kind: "exit", code: r?.code ?? null, raw };
          }
        }
        return false;
      }
      if (this._closed) return false;
      if (this.targetEpoch !== startEpoch || this.traceOkSeq !== startOkSeq) {
        return Boolean(this.loaded && !this.offline);
      }
      if (!this._closed && cx?.sleep) {
        try {
          await cx.sleep(1200);
        } catch (e) {
          if (this._closed) return false;
          throw e;
        }
      }
      if (this._closed) return false;
      if (this.targetEpoch !== startEpoch || this.traceOkSeq !== startOkSeq) {
        return Boolean(this.loaded && !this.offline);
      }
      const moved = await this.discoverGateway({ allowReset: true, cx, expectedEpoch: startEpoch, expectedOkSeq: startOkSeq }).catch(() => false);
      if (this._closed) return false;
      if (!moved && (this.targetEpoch !== startEpoch || this.traceOkSeq !== startOkSeq)) {
        return Boolean(this.loaded && !this.offline);
      }
      const postDiscoveryEpoch = this.targetEpoch;
      const postDiscoveryOkSeq = this.traceOkSeq;
      if (moved && !this.configError) {
        this.discoverProviders(postDiscoveryEpoch).then(() => {
          if (this._closed || this.targetEpoch !== postDiscoveryEpoch) return;
          this.notifyAll(cx);
        }).catch(() => {});
      }
      this.wakePausedLoops();
      this.wakeBackoff();
      await this.refreshAll(cx);
      if (this._closed) return false;
      if (this.targetEpoch !== postDiscoveryEpoch) {
        return Boolean(this.loaded && !this.offline);
      }
      if ((moved || (this._bootPollingRequested && (!this._livePolling || !this._quotaPolling))) && !this.demo && !checking?.()) {
        this._restartLiveLoops(cx);
      }
      if (this.traceOkSeq !== postDiscoveryOkSeq) {
        return Boolean(this.loaded && !this.offline);
      }
      if (this.loaded && !this.offline) {
        this.startGatewayError = null;
        return true;
      }
      if (!this.loaded && this.offline === "Connecting to Magpie…") {
        this.failCount = Math.max(this.failCount || 0, 1);
        this.offline = (this.masked && !isLoopbackOrigin(this.baseUrl))
          ? "Magpie gateway unreachable"
          : `Magpie gateway unreachable (${this.baseUrl})`;
      }
      this.startGatewayError = { kind: "pending" };
      return false;
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch && this.traceOkSeq === startOkSeq && (!this.loaded || this.offline)) {
        this.startGatewayError = { kind: "exception", raw: String(/** @type {any} */ (e)?.message || e).slice(0, 140) };
      }
      return false;
    } finally {
      if (mySeq === this._startGatewaySeq) {
        this.startingGateway = false;
      }
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) { /* keep lock released even if notify throws */ }
      }
    }
  },

  cancelAgentMenuPrefetch() {
    this._agentPrefetchSeq = (this._agentPrefetchSeq || 0) + 1;
    if (typeof this._agentPrefetchTimer?.cancel === "function") {
      try { this._agentPrefetchTimer.cancel(); } catch (_) {}
    }
    this._agentPrefetchTimer = null;
  },

  _recordAgentMenuFail(key) {
    if (!this._agentMenuFailAt) this._agentMenuFailAt = new Map();
    if (this._agentMenuFailAt.has(key)) this._agentMenuFailAt.delete(key);
    this._agentMenuFailAt.set(key, Date.now());
    while (this._agentMenuFailAt.size > 32) {
      const oldestKey = this._agentMenuFailAt.keys().next().value;
      if (oldestKey === undefined) break;
      this._agentMenuFailAt.delete(oldestKey);
    }
  },

  async _curlJson(url, maxTime = 4, timeout = 5000) {
    try {
      const r = await exec(
        "curl",
        ["-g", "--proto", "=http,https", "--proto-redir", "=http,https", "-sS", "--max-time", String(maxTime), "--", url],
        this.execOpts(timeout),
      );
      if (r?.code !== 0 || !r?.stdout) return null;
      return JSON.parse(String(r.stdout));
    } catch (_) {
      return null;
    }
  },

  async fetchAgentMenuFast(cliAgent) {
    if (this._closed || this.demo || this.offline) return null;
    const parsedBase = parseDirectGatewayUrl(this.baseUrl);
    if (!parsedBase.ok) return null;
    const baseUrl = parsedBase.baseUrl;
    const [agentModelsJson, modelsJson] = await Promise.all([
      this._curlJson(`${baseUrl}/v1/magpie/agent-models`, 4, 5000),
      this._curlJson(`${baseUrl}/v1/models`, 4, 5000),
    ]);
    if (!agentModelsJson && !modelsJson) return null;
    const rawModel = agentModelsJson?.agents?.[cliAgent]?.model;
    const currentModel = typeof rawModel === "string" ? rawModel.trim().replace(/^magpie\//, "") : "";
    const rawEffort = agentModelsJson?.agents?.[cliAgent]?.effort;
    const currentEffort = typeof rawEffort === "string" ? rawEffort.trim().toLowerCase() : "";
    const rawData = Array.isArray(modelsJson?.data) ? modelsJson.data : [];
    const normEfforts = (arr) => {
      if (!Array.isArray(arr)) return [];
      const out = [];
      const seen = new Set();
      for (const item of arr) {
        const raw = typeof item === "string" ? item : (typeof item?.effort === "string" ? item.effort : "");
        const e = raw.trim().toLowerCase();
        if (!e || seen.has(e)) continue;
        seen.add(e);
        out.push(e);
      }
      return out;
    };
    const models = [];
    const seen = new Set();
    for (const m of rawData) {
      const id = typeof m?.id === "string" ? m.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const supportedEfforts = normEfforts(m.supported_reasoning_levels);
      const efforts = supportedEfforts.length ? supportedEfforts : normEfforts(m.reasoning_levels);
      const slash = id.indexOf("/");
      const fallbackLabel = slash > 0 ? shortModelName(id, id.slice(0, slash)) : id;
      models.push({
        id,
        label: m.magpie_label || m.display_name || fallbackLabel,
        efforts,
      });
    }
    if (!currentModel && !currentEffort && !models.length) return null;
    return { currentModel, currentEffort, models };
  },

  fetchAgentMenuData(cliAgent) {
    const startEpoch = this.targetEpoch;
    const key = `${startEpoch}:${cliAgent}`;
    const existing = this._agentMenuInflight.get(key);
    if (existing) return existing;
    const startWriteSeq = this.agentWriteDoneSeq.get(cliAgent) || 0;
    const p = (async () => {
      try {
        const [statusRes, modelsRes] = await Promise.all([
          this.runMagpieCli([cliAgent], 10000),
          this.runMagpieCli(["models", cliAgent], 12000),
        ]);
        const statusOk = statusRes?.code === 0;
        const modelsOk = modelsRes?.code === 0;
        if (!statusOk && !modelsOk) {
          const errMsg = stripAnsi(
            statusRes?.stderr || modelsRes?.stderr || statusRes?.stdout || modelsRes?.stdout || "",
          ).trim().split(/\r?\n/).pop() || `magpie exited ${statusRes?.code ?? modelsRes?.code ?? "error"}`;
          throw new Error(errMsg);
        }
        const st = statusOk ? parseAgentStatus(statusRes?.stdout || "") : { model: "", effort: "" };
        const models = modelsOk ? parseAgentModels(modelsRes?.stdout || "") : [];
        const wroteDuringFetch = (this.agentWriteDoneSeq.get(cliAgent) || 0) !== startWriteSeq;
        const prev = this._agentMenuCache.get(key);
        const entry = {
          currentModel: (wroteDuringFetch && prev?.currentModel)
            ? prev.currentModel
            : (st.model || (!statusOk && prev?.currentModel ? prev.currentModel : "")),
          currentEffort: (wroteDuringFetch && prev?.currentEffort)
            ? prev.currentEffort
            : (st.effort || (!statusOk && prev?.currentEffort ? prev.currentEffort : "")),
          models: models.length ? models : (!modelsOk && prev?.models?.length ? prev.models : []),
          fetchedAt: Date.now(),
          fetchWriteSeq: startWriteSeq,
          statusOk,
          modelsOk,
        };
        if (!this._closed && this.targetEpoch === startEpoch) {
          if (statusOk && modelsOk && (entry.currentModel || entry.models.length)) {
            if (!wroteDuringFetch || prev) {
              if (this._agentMenuCache.has(key)) this._agentMenuCache.delete(key);
              this._agentMenuCache.set(key, entry);
              while (this._agentMenuCache.size > 32) {
                const oldestKey = this._agentMenuCache.keys().next().value;
                if (oldestKey === undefined) break;
                this._agentMenuCache.delete(oldestKey);
              }
            }
            this._agentMenuFailAt?.delete(key);
          } else {
            this._recordAgentMenuFail(key);
          }
        }
        return entry;
      } catch (e) {
        if (!this._closed && this.targetEpoch === startEpoch) {
          this._recordAgentMenuFail(key);
        }
        throw e;
      }
    })().finally(() => {
      if (this._agentMenuInflight.get(key) === p) {
        this._agentMenuInflight.delete(key);
      }
    });
    this._agentMenuInflight.set(key, p);
    return p;
  },

  scheduleAgentMenuPrefetch(agentId, cx) {
    if (this._closed || this.demo || this.offline || !this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent) return;
    const timerCx = cx || this._asyncCx;
    if (typeof timerCx?.timer?.after !== "function") return;
    const startEpoch = this.targetEpoch;
    const key = `${startEpoch}:${cliAgent}`;
    const cached = this._agentMenuCache.get(key);
    const now = Date.now();
    if (cached && now >= cached.fetchedAt && (now - cached.fetchedAt) < 30000) return;
    const failAt = this._agentMenuFailAt?.get(key);
    if (failAt && now >= failAt && (now - failAt) < 30000) return;
    if (this._agentMenuInflight.has(key)) return;
    this.cancelAgentMenuPrefetch();
    const seq = this._agentPrefetchSeq;
    const onPrefetch = () => {
      if (this._agentPrefetchSeq !== seq) return;
      this._agentPrefetchTimer = null;
      if (
        this._closed ||
        this.demo ||
        this.offline ||
        this.targetEpoch !== startEpoch ||
        this.hoveredAgent !== agentId ||
        this.agentMenu ||
        this.gatewayMenuOpen ||
        !this.cliControlState().writable
      ) {
        return;
      }
      const curNow = Date.now();
      const curFailAt = this._agentMenuFailAt?.get(key);
      if (curFailAt && curNow >= curFailAt && (curNow - curFailAt) < 30000) return;
      this.fetchAgentMenuData(cliAgent).catch(() => {});
    };
    try {
      this._agentPrefetchTimer = timerCx.timer.after(120, onPrefetch, { owner: this });
    } catch (_) {
      try {
        this._agentPrefetchTimer = timerCx.timer.after(120, onPrefetch);
      } catch (_) {
        this._agentPrefetchTimer = null;
      }
    }
  },

  async openAgentMenu(agentId, rowIndex, cx) {
    if (this._closed || !this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent) return;
    this.cancelAgentMenuPrefetch();
    const key = `${this.targetEpoch}:${cliAgent}`;
    const cached = this._agentMenuCache.get(key);
    const now = Date.now();
    const isFresh = Boolean(cached && now >= cached.fetchedAt && (now - cached.fetchedAt) < AGENT_MENU_FRESH_MS);
    const gen = ++this.agentMenuGen;
    const startWriteSeq = this.agentWriteDoneSeq.get(cliAgent) || 0;
    this.gatewayMenuOpen = false;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.blurAndClearGatewayInputs();
    this.hoveredQuotaProv = null;
    this.hoveredAcct = null;
    this.hoveredAgent = null;
    this.agentMenu = {
      agent: agentId,
      cliAgent,
      rowIndex,
      gen,
      loading: !cached,
      busy: this.agentWrites.get(cliAgent)?.op || "",
      error: "",
      currentModel: cached ? cached.currentModel : "",
      currentEffort: cached ? cached.currentEffort : "",
      models: cached ? cached.models : [],
    };
    const notifyMenu = () => {
      if (this._closed) return;
      this.notifyRootAndStage(cx);
    };
    notifyMenu();
    const focusMenu = () => {
      if (this._closed) return;
      if (this.agentMenu || (this.gatewayMenuOpen && !this.addGatewayOpen)) {
        try { this._menuFocus?.focus?.(); } catch (_) {}
      }
    };
    if (typeof cx?.timer?.after === "function") {
      try {
        cx.timer.after(0, focusMenu, { owner: this });
      } catch (_) {
        try {
          cx.timer.after(0, focusMenu);
        } catch (_) {}
      }
    }
    if (isFresh) return;
    let fastApplied = false;
    const cliPromise = this.fetchAgentMenuData(cliAgent);
    if (!cached) {
      void this.fetchAgentMenuFast(cliAgent).then((fast) => {
        if (!fast || (!fast.currentModel && !fast.currentEffort && !fast.models.length)) return;
        if (this._closed || !this.agentMenu || this.agentMenu.gen !== gen) return;
        if (!this.agentMenu.loading || !this.cliControlState().writable) return;
        const wroteDuringLoad = (this.agentWriteDoneSeq.get(cliAgent) || 0) !== startWriteSeq;
        if (wroteDuringLoad) return;
        fastApplied = true;
        this.agentMenu = {
          ...this.agentMenu,
          loading: false,
          busy: this.agentWrites.get(cliAgent)?.op || "",
          currentModel: fast.currentModel || this.agentMenu.currentModel,
          currentEffort: fast.currentEffort || this.agentMenu.currentEffort,
          models: fast.models,
        };
        notifyMenu();
      }).catch(() => {});
    }
    try {
      const fresh = await cliPromise;
      if (this._closed || !this.agentMenu || this.agentMenu.gen !== gen || !this.cliControlState().writable) return;
      const latestWriteSeq = this.agentWriteDoneSeq.get(cliAgent) || 0;
      const wroteDuringLoad = latestWriteSeq !== startWriteSeq
        || (fresh.fetchWriteSeq != null && latestWriteSeq !== fresh.fetchWriteSeq);
      if (cached && wroteDuringLoad) return;
      if (!fresh.currentModel && !fresh.models.length) {
        if (cached) return;
        if (fastApplied) {
          this.agentMenu = {
            ...this.agentMenu,
            error: this.agentMenu.error || "CLI sync unavailable; showing gateway models.",
          };
          notifyMenu();
          return;
        }
        if (!this.agentMenu.loading) return;
      }
      const partialFailure = fresh.statusOk === false || fresh.modelsOk === false;
      const keepExistingModels = !fresh.models.length && (fastApplied || Boolean(cached)) && (partialFailure || wroteDuringLoad);
      const models = keepExistingModels ? this.agentMenu.models : fresh.models;
      const curModel = wroteDuringLoad
        ? (this.agentMenu.currentModel || fresh.currentModel)
        : (fresh.currentModel || (fastApplied && fresh.statusOk === false ? this.agentMenu.currentModel : ""));
      const curEffort = wroteDuringLoad
        ? (this.agentMenu.currentEffort || fresh.currentEffort)
        : (fresh.currentEffort || (fastApplied && fresh.statusOk === false ? this.agentMenu.currentEffort : ""));
      const errMsg = cached
        ? this.agentMenu.error
        : (this.agentMenu.error || ((partialFailure && fastApplied)
          ? "CLI sync unavailable; showing gateway models."
          : ((!curModel && !models.length) ? "No CLI config or models found for this agent." : "")));
      this.agentMenu = {
        ...this.agentMenu,
        loading: false,
        busy: this.agentWrites.get(cliAgent)?.op || "",
        currentModel: curModel,
        currentEffort: curEffort,
        models,
        error: errMsg,
      };
    } catch (e) {
      if (this._closed || !this.agentMenu || this.agentMenu.gen !== gen) return;
      if (cached || (!fastApplied && !this.agentMenu.loading)) return;
      this.agentMenu = {
        ...this.agentMenu,
        loading: false,
        busy: this.agentWrites.get(cliAgent)?.op || "",
        error: fastApplied
          ? (this.masked
            ? "Failed to sync CLI status"
            : String(/** @type {any} */ (e)?.message || e).slice(0, 140))
          : (this.masked
            ? "Failed to load agent status"
            : String(/** @type {any} */ (e)?.message || e).slice(0, 140)),
      };
    }
    notifyMenu();
  },

  async setAgentModel(agentId, modelId, cx) {
    if (this._closed || !isSafeCliToken(modelId)) return;
    if (!this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent || this.agentWrites.has(cliAgent)) return;
    const startEpoch = this.targetEpoch;
    const seq = ++this.agentWriteSeq;
    this.agentWrites.set(cliAgent, { op: modelId, seq });
    try {
      if (this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, busy: modelId, error: "" };
      }
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
      const r = await this.runMagpieCli([cliAgent, modelId], 12000);
      if (this._closed || this.targetEpoch !== startEpoch) return;
      if (r?.code === 0) {
        if (!this.cliControlState().targetOk) return;
        let httpModel = "";
        let httpEffort = "";
        if (!this.demo && !this.offline) {
          const parsedBase = parseDirectGatewayUrl(this.baseUrl);
          if (parsedBase.ok) {
            const am = await this._curlJson(`${parsedBase.baseUrl}/v1/magpie/agent-models`, 3, 4000);
            if (this._closed || this.targetEpoch !== startEpoch || !this.cliControlState().targetOk) return;
            const rawM = am?.agents?.[cliAgent]?.model;
            if (typeof rawM === "string") httpModel = rawM.trim().replace(/^magpie\//, "");
            const rawE = am?.agents?.[cliAgent]?.effort;
            if (typeof rawE === "string") httpEffort = rawE.trim().toLowerCase();
          }
        }
        const stFromWrite = (!httpModel || !httpEffort) ? parseAgentStatus(r?.stdout || "") : { model: "", effort: "" };
        const resolvedModel = httpModel || stFromWrite.model || shortModelName(modelId.replace(/^magpie\//, ""), cliAgent, agentId);
        const resolvedEffort = httpEffort || stFromWrite.effort;
        this.agentWriteDoneSeq.set(cliAgent, seq);
        const cacheKey = `${startEpoch}:${cliAgent}`;
        this._agentMenuInflight?.delete(cacheKey);
        this._agentMenuFailAt?.delete(cacheKey);
        const cached = this._agentMenuCache.get(cacheKey);
        if (cached) {
          this._agentMenuCache.set(cacheKey, {
            ...cached,
            currentModel: resolvedModel,
            currentEffort: resolvedEffort || cached.currentEffort,
          });
        }
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = {
            ...this.agentMenu,
            currentModel: resolvedModel,
            currentEffort: resolvedEffort || this.agentMenu.currentEffort,
          };
        }
        notify({ title: agentLabel(agentId), level: "success", timeout: 3500, body: `Model → ${modelId}` });
      } else {
        const msg = this.masked
          ? `Failed to switch model${r?.code != null ? ` (exit ${r.code})` : ""}`
          : stripAnsi(r?.stderr || r?.stdout || "failed").trim().split(/\r?\n/).pop() || "Failed to switch model";
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, error: msg };
        }
      }
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch && this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, error: this.masked ? "Failed to switch model" : String(/** @type {any} */ (e)?.message || e) };
      }
    } finally {
      if (this.agentWrites.get(cliAgent)?.seq === seq) this.agentWrites.delete(cliAgent);
      if (!this._closed && this.targetEpoch === startEpoch) {
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, busy: this.agentWrites.get(cliAgent)?.op || "" };
        }
        try { cx?.notify?.(); } catch (_) {}
      }
    }
  },

  async setAgentEffort(agentId, effort, cx) {
    if (this._closed || !isSafeCliToken(effort)) return;
    if (!this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent || this.agentWrites.has(cliAgent)) return;
    const startEpoch = this.targetEpoch;
    const op = `effort:${effort}`;
    const seq = ++this.agentWriteSeq;
    this.agentWrites.set(cliAgent, { op, seq });
    try {
      if (this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, busy: op, error: "" };
      }
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
      const r = await this.runMagpieCli([cliAgent, "effort", effort], 12000);
      if (this._closed || this.targetEpoch !== startEpoch) return;
      if (r?.code === 0) {
        this.agentWriteDoneSeq.set(cliAgent, seq);
        const cacheKey = `${startEpoch}:${cliAgent}`;
        this._agentMenuInflight?.delete(cacheKey);
        this._agentMenuFailAt?.delete(cacheKey);
        const cached = this._agentMenuCache.get(cacheKey);
        if (cached) {
          this._agentMenuCache.set(cacheKey, {
            ...cached,
            currentEffort: effort,
          });
        }
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, currentEffort: effort };
        }
        notify({ title: agentLabel(agentId), level: "success", timeout: 3000, body: `Effort → ${effort}` });
      } else {
        const msg = this.masked
          ? `Failed to set effort${r?.code != null ? ` (exit ${r.code})` : ""}`
          : stripAnsi(r?.stderr || r?.stdout || "failed").trim().split(/\r?\n/).pop() || "Failed to set effort";
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, error: msg };
        }
      }
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch && this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, error: this.masked ? "Failed to set effort" : String(/** @type {any} */ (e)?.message || e) };
      }
    } finally {
      if (this.agentWrites.get(cliAgent)?.seq === seq) this.agentWrites.delete(cliAgent);
      if (!this._closed && this.targetEpoch === startEpoch) {
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, busy: this.agentWrites.get(cliAgent)?.op || "" };
        }
        try { cx?.notify?.(); } catch (_) {}
      }
    }
  },
};
