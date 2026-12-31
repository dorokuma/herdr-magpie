import { InputState } from "gpui-base";
import { exec, hc, appHome, readTextFile, writeTextFile, notify, checking } from "herdr";
import {
  DEFAULT_BASE_URL, STAGE_STYLES, BACKGROUND_POLL_MODES, CURL_STATUS_MARKER, HTTP_REASONS,
  VersionedIconMap, parseGatewayInfo, loopbackBaseAliases, isDefaultLocalLoopback, isLoopbackOrigin,
  validateHerdrHost, parseDirectGatewayUrl, parseRemoteGatewayEndpoint, createLocalGateway, nonLoopbackGatewayHost,
  parseHcMachines, normalizeGatewaysConfig, parseCurlJsonResponse, normalizeGatewayApiKey, parseMagpieProfiles, parseModelTier,
  redactDiagnosticText, redactDisplayText, resolveCliAgent, agentLabel, shortModelName, stripAnsi, shellQuote,
  isSafeCliToken, parseAgentStatus, parseAgentModels, hueOf, titleCase, provLabel,
  normalizeRouteTimestamp, elapsedSinceIso, routeOrderKey, hashStr,
} from "./utils.js";

const GATEWAYS_STORAGE_KEY = "routing.gateways";
const AGENT_MENU_FRESH_MS = 15000;
const MAX_HUNG_EXECS = 3;
const MAX_HUNG_LOOP_EXECS = 3;
const MAX_PENDING_GUARDED_EXECS = 4;
const MAX_PENDING_UNRACED_EXECS = 4;
const HUNG_CIRCUIT_COOLDOWN_MS = 30000;
const MAX_HUNG_CIRCUIT_COOLDOWN_MS = 300000;
const STALE_PENDING_COOLDOWN_MS = 10 * 60 * 1000;
const CHMOD_RACE_TIMEOUT_MS = 3500;

/**
 * Deterministic signature of a route snapshot's public fields. Key order is
 * ignored and local `_`-prefixed bookkeeping is excluded, so an unchanged
 * keepalive payload cannot look like progress.
 * @param {any} value
 * @returns {string}
 */
function routeContentSignature(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(routeContentSignature).join(",")}]`;
  const keys = Object.keys(value).filter((k) => k.charCodeAt(0) !== 95).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${routeContentSignature(value[k])}`).join(",")}}`;
}

/**
 * Gateway discovery, config/demo loading, trace long-polling, and Magpie CLI controls.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
export const gatewayMethods = {
  execOpts(timeout = 30000) {
    return this.remote ? { on: this.remote, timeout } : { timeout };
  },

  _curlAuthFilePath(gwId = this.activeGatewayId) {
    const raw = String(gwId || "default").trim();
    const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "default";
    let key = safe;
    if (raw && raw !== safe) {
      const st = { h1: 0x811c9dc5, h2: 0x9e3779b9 };
      hashStr(st, raw);
      const h1 = (st.h1 >>> 0).toString(16).padStart(8, "0");
      const h2 = (st.h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
      key = `${safe.slice(0, 51)}-${h1}${h2}`;
    }
    // Store curl auth files outside mods/routing/ so periodic writes/wipes
    // cannot trigger the host's mod-directory hot-reload watcher.
    return `${appHome()}/data/routing/.gw-auth-${key}.curl`;
  },

  _legacyCurlAuthFilePath(gwId = this.activeGatewayId) {
    const raw = String(gwId || "default").trim();
    const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "default";
    return `${appHome()}/mods/routing/.gw-auth-${safe}.curl`;
  },

  /**
   * Best-effort POSIX permission hardening for plaintext credential artifacts.
   * Herdr's host `writeTextFile` API accepts only `(path, text, expected)` with
   * no mode argument and offers no unlink/chmod binding, so on non-Windows
   * platforms we invoke `chmod` via `exec` best-effort: `data/routing` gets
   * `0700`, and `.gw-auth-*.curl`, `config.json`, and `config.json.bak` get
   * `0600`. Windows, `herdr-app check`, demo mode, and hosts/sandboxes that
   * reject `chmod` degrade gracefully without failing config or auth writes.
   * @param {string} filePath
   * @param {{ dirPath?: string | null }} [opts]
   * @returns {Promise<boolean>}
   */
  async _hardenCredentialPerms(filePath, { dirPath = null } = {}) {
    if (this._closed || this.demo || checking?.()) return false;
    if (typeof this.isWindows === "function" && this.isWindows()) return false;
    if (this._chmodUnavailable) return false;
    const targets = [];
    if (dirPath && !this._hardenedDirs?.has(dirPath)) {
      targets.push(["0700", String(dirPath)]);
    }
    if (filePath) {
      targets.push(["0600", String(filePath)]);
    }
    if (!targets.length) return false;
    let allOk = true;
    for (const [mode, target] of targets) {
      try {
        const p = Promise.resolve(exec("chmod", [mode, "--", target], { timeout: 3000 }));
        p.catch(() => {});
        const r = typeof this.raceWithTimeout === "function"
          ? await this.raceWithTimeout(this._asyncCx, p, CHMOD_RACE_TIMEOUT_MS, "chmod credential permissions")
          : await p;
        if (r?.code === 0) {
          if (mode === "0700" && dirPath) {
            if (!this._hardenedDirs) this._hardenedDirs = new Set();
            this._hardenedDirs.add(dirPath);
          }
        } else {
          allOk = false;
        }
      } catch (e) {
        const errObj = /** @type {any} */ (e);
        const msg = String(errObj?.message ?? errObj ?? "");
        if (errObj?.code === "ENOENT" || /\bcommand not found\b|\bnot recognized\b|\bexecutable file not found\b/i.test(msg)) {
          this._chmodUnavailable = true;
        }
        return false;
      }
    }
    return allOk;
  },

  _enqueueCurlAuthWipe(paths, { allowClosed = false } = {}) {
    if (!paths.length) return Promise.resolve(true);
    if (!this._curlAuthWrittenByFile) this._curlAuthWrittenByFile = new Map();
    this._curlAuthPending = (this._curlAuthPending || 0) + 1;
    const task = (this._curlAuthChain || Promise.resolve()).catch(() => {}).then(async () => {
      if (!allowClosed && this._closed) return false;
      let allOk = true;
      for (const authPath of paths) {
        let wiped = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (!allowClosed && this._closed) return false;
          const snap = await this._readRawFileSnapshot(authPath);
          if (snap.status === "missing" || (snap.status === "ok" && snap.raw === "")) {
            this._curlAuthWrittenByFile.set(authPath, "");
            wiped = true;
            break;
          }
          if (snap.status === "error") break;
          try {
            // Host API has no unlink binding; overwrite in place with empty text.
            await writeTextFile(authPath, "", snap.raw);
            this._curlAuthWrittenByFile.set(authPath, "");
            wiped = true;
            break;
          } catch (_) {
            // Retry with fresh CAS snapshot
          }
        }
        if (!wiped) allOk = false;
      }
      return allOk;
    }).finally(() => {
      this._curlAuthPending = Math.max(0, (this._curlAuthPending || 1) - 1);
    });
    this._curlAuthChain = task;
    return task;
  },

  clearCurlAuthFile({ allowClosed = false, gwId = null, includeLegacy = false } = {}) {
    if (!allowClosed && (this._closed || checking?.())) return Promise.resolve(false);
    const paths = new Set();
    if (includeLegacy || !gwId) {
      paths.add(`${appHome()}/mods/routing/.gw-auth.curl`);
      if (gwId) paths.add(this._legacyCurlAuthFilePath(gwId));
      else paths.add(this._legacyCurlAuthFilePath(this.activeGatewayId));
    }
    if (gwId) {
      paths.add(this._curlAuthFilePath(gwId));
      // Always wipe the legacy mods/routing/ path for a deleted/cleared gateway
      // so old v0.17.0 plaintext credentials cannot linger on disk.
      paths.add(this._legacyCurlAuthFilePath(gwId));
    } else {
      paths.add(this._curlAuthFilePath(this.activeGatewayId));
      for (const p of (this._curlAuthWrittenByFile ? this._curlAuthWrittenByFile.keys() : [])) {
        paths.add(p);
      }
      for (const g of (this.gateways || [])) {
        if (g?.id) paths.add(this._curlAuthFilePath(g.id));
      }
    }
    return this._enqueueCurlAuthWipe([...paths], { allowClosed });
  },

  _sweepStartupCurlAuthFiles() {
    if (this._closed || checking?.()) return Promise.resolve(false);
    const paths = new Set([
      `${appHome()}/mods/routing/.gw-auth.curl`,
      this._legacyCurlAuthFilePath(this.activeGatewayId),
    ]);
    for (const g of (this.gateways || [])) {
      if (!g?.id) continue;
      paths.add(this._legacyCurlAuthFilePath(g.id));
      if (this.demo || g.kind !== "url" || !String(g.apiKey || "").trim()) {
        paths.add(this._curlAuthFilePath(g.id));
      }
    }
    if (!this.gatewayApiKey || this.remote || this.demo) {
      paths.add(this._curlAuthFilePath(this.activeGatewayId));
    }
    return this._enqueueCurlAuthWipe([...paths], { allowClosed: false });
  },

  prepareCurlAuthArgs(rawKey = this.gatewayApiKey, gwId = this.activeGatewayId) {
    const key = this.remote ? "" : String(rawKey || "").trim();
    if (this.demo || checking?.()) return [];
    const authPath = this._curlAuthFilePath(gwId);
    if (!this._curlAuthWrittenByFile) this._curlAuthWrittenByFile = new Map();
    if (!key) {
      if (this._curlAuthWrittenByFile.get(authPath)) {
        void this.clearCurlAuthFile({ gwId });
      }
      if ((this._curlAuthPending || 0) > 0 && this._curlAuthChain) {
        return this._curlAuthChain.catch(() => {}).then(() => []);
      }
      return [];
    }
    if ((this._curlAuthPending || 0) === 0 && this._curlAuthWrittenByFile.get(authPath) === key) {
      return ["-K", authPath];
    }
    const escKey = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const nextText = `header = "Authorization: Bearer ${escKey}"\n`;
    if (!this._curlAuthWrittenByFile.has(authPath)) {
      this._curlAuthWrittenByFile.set(authPath, "");
    }
    this._curlAuthPending = (this._curlAuthPending || 0) + 1;
    const task = (this._curlAuthChain || Promise.resolve()).catch(() => {}).then(async () => {
      if (this._closed) return false;
      if (this._curlAuthWrittenByFile.get(authPath) === key) return true;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (this._closed) return false;
        const snap = await this._readRawFileSnapshot(authPath);
        if (snap.status === "error") return false;
        if (snap.status === "ok" && snap.raw === nextText) {
          await this._hardenCredentialPerms(authPath, { dirPath: `${appHome()}/data/routing` });
          this._curlAuthWrittenByFile.set(authPath, key);
          return true;
        }
        try {
          // NOTE: writeTextFile has no mode parameter, so a brief umask window
          // exists on initial file creation before chmod 0700/0600 completes.
          await writeTextFile(authPath, nextText, snap.raw);
          await this._hardenCredentialPerms(authPath, { dirPath: `${appHome()}/data/routing` });
          this._curlAuthWrittenByFile.set(authPath, key);
          return true;
        } catch (_) {
          // Retry with fresh CAS snapshot
        }
      }
      return false;
    }).finally(() => {
      this._curlAuthPending = Math.max(0, (this._curlAuthPending || 1) - 1);
    });
    this._curlAuthChain = task;
    return task.then((ok) => {
      if (!ok) throw new Error("Failed to stage gateway auth config");
      return ["-K", authPath];
    });
  },

  markPollActivity() {
    this._lastPollActivityAt = Date.now();
  },

  /**
   * Race a promise against a host timer so a never-settling bridge call cannot
   * pin a polling loop forever. Mirrors loadHcMachines(): when the host has no
   * timer.after, the original promise is returned unchanged for compatibility.
   * The timer is canceled as soon as the promise settles, so no timer leaks.
   * Optionally accepts a cancel callback or `{ onTimeout, cancel, abortController }`
   * so timeouts can trigger cancellation/abort signals on callers that support them.
   * @param {any} cx
   * @param {Promise<any>} promise
   * @param {number} ms
   * @param {string} label
   * @param {((err: Error) => void) | { onTimeout?: (err: Error) => void, cancel?: (err: Error) => void, abortController?: { abort?: () => void }, controller?: { abort?: () => void } }} [cancelOrOpts]
   */
  raceWithTimeout(cx, promise, ms, label, cancelOrOpts) {
    const timerCx = cx || this._asyncCx;
    const onTimeout = typeof cancelOrOpts === "function"
      ? cancelOrOpts
      : (typeof cancelOrOpts?.onTimeout === "function"
        ? cancelOrOpts.onTimeout
        : (typeof cancelOrOpts?.cancel === "function" ? cancelOrOpts.cancel : null));
    const abortCtrl = (cancelOrOpts && typeof cancelOrOpts === "object")
      ? (cancelOrOpts.abortController || cancelOrOpts.controller || null)
      : null;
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
    let rejectTimeout = null;
    const timedOut = new Promise((_, reject) => {
      rejectTimeout = reject;
      for (const ownerTimer of candidates) {
        try {
          handle = ownerTimer.after(ms, () => {
            if (settled) return;
            settled = true;
            const e = new Error(`${label} timed out after ${ms}ms`);
            e.timedOut = true;
            try { abortCtrl?.abort?.(); } catch (_) {}
            try { onTimeout?.(e); } catch (_) {}
            reject(e);
          });
        } catch (_) {
          handle = null; // try the next healthy root timer
        }
        if (handle) break;
      }
    });
    if (!handle) {
      // A host that scheduled the callback but returned no handle would turn
      // the later reject into an unhandled rejection of a promise nobody holds.
      settled = true;
      timedOut.catch(() => {});
      return promise;
    }
    const raced = Promise.race([promise, timedOut]);
    // Remember the live handle wrapper so close() can cancel and reject a pending
    // deadline instead of leaving Promise.race hanging forever on serialized chains.
    const liveHandles = this._raceHandles || (this._raceHandles = new Set());
    const raceHandle = {
      cancel() {
        try { handle?.cancel?.(); } catch (_) {}
        if (settled) return;
        settled = true;
        const e = new Error(`${label} aborted`);
        e.aborted = true;
        try { abortCtrl?.abort?.(); } catch (_) {}
        rejectTimeout?.(e);
      },
    };
    liveHandles.add(raceHandle);
    const release = () => {
      settled = true;
      liveHandles.delete(raceHandle);
      try { handle?.cancel?.(); } catch (_) {}
    };
    // Cancel via then() rather than finally(): a settled fast promise must not
    // cost an extra microtask hop (poll backoff timing is load-bearing).
    raced.then(release, release);
    return raced;
  },

  _resetExecCircuit() {
    this._execCircuitEpoch = (this._execCircuitEpoch || 0) + 1;
    this._guardedExecs = new Set();
    this._unracedExecs = new Set();
    this._pendingExecCount = 0;
    this._pendingTraceExecs = 0;
    this._pendingQuotaExecs = 0;
    this._hungExecCount = 0;
    this._pendingUnracedExecs = 0;
    this._circuitCooldownUntil = 0;
    this._circuitBackoffLevel = 0;
    this._circuitHalfOpenInFlight = false;
    this._unracedCooldownUntil = 0;
    this._unracedBackoffLevel = 0;
    this._unracedHalfOpenInFlight = false;
    this._unracedHalfOpenStartedAt = 0;
  },

  _syncExecCircuitCounters() {
    let pending = 0;
    let trace = 0;
    let quota = 0;
    let hung = 0;
    let oldest = 0;
    if (this._guardedExecs) {
      for (const entry of this._guardedExecs) {
        pending += 1;
        if (entry.bucket === "trace") trace += 1;
        else if (entry.bucket === "quota") quota += 1;
        if (entry.timedOutAt > 0) hung += 1;
        if (!oldest || entry.startedAt < oldest) oldest = entry.startedAt;
      }
    }
    this._pendingExecCount = pending;
    this._pendingTraceExecs = trace;
    this._pendingQuotaExecs = quota;
    this._hungExecCount = hung;
    this._oldestPendingExecAt = oldest;
    this._pendingUnracedExecs = this._unracedExecs ? this._unracedExecs.size : 0;
  },

  _isExecCircuitLocked(bucket = "other", now = Date.now()) {
    if ((this._circuitCooldownUntil || 0) > now) return true;
    if ((this._hungExecCount || 0) >= MAX_HUNG_EXECS) return true;
    if ((this._pendingExecCount || 0) >= MAX_PENDING_GUARDED_EXECS) return true;
    if (bucket === "trace") return (this._pendingTraceExecs || 0) >= MAX_HUNG_LOOP_EXECS;
    if (bucket === "quota") return (this._pendingQuotaExecs || 0) >= MAX_HUNG_LOOP_EXECS;
    if (bucket === "all") {
      return (this._pendingTraceExecs || 0) >= MAX_HUNG_LOOP_EXECS
        && (this._pendingQuotaExecs || 0) >= MAX_HUNG_LOOP_EXECS;
    }
    return false;
  },

  _canStartHalfOpenExec(now = Date.now()) {
    if (this._circuitHalfOpenInFlight) return false;
    if ((this._circuitCooldownUntil || 0) > 0 && now >= this._circuitCooldownUntil) return true;
    if ((this._pendingExecCount || 0) >= MAX_PENDING_GUARDED_EXECS
      && (this._oldestPendingExecAt || 0) > 0
      && now - this._oldestPendingExecAt >= STALE_PENDING_COOLDOWN_MS) {
      return true;
    }
    return false;
  },

  _isExecCircuitOpen(bucket = "other") {
    const now = Date.now();
    if (bucket === "unraced") {
      if (this._unracedHalfOpenInFlight) {
        const startedAt = this._unracedHalfOpenStartedAt || 0;
        if (startedAt > 0 && now - startedAt >= HUNG_CIRCUIT_COOLDOWN_MS) {
          this._unracedHalfOpenInFlight = false;
          this._unracedHalfOpenStartedAt = 0;
          this._unracedBackoffLevel = Math.min((this._unracedBackoffLevel || 0) + 1, 4);
          const delay = Math.min(HUNG_CIRCUIT_COOLDOWN_MS * (2 ** this._unracedBackoffLevel), MAX_HUNG_CIRCUIT_COOLDOWN_MS);
          this._unracedCooldownUntil = startedAt + HUNG_CIRCUIT_COOLDOWN_MS + delay;
          if (this._unracedExecs) {
            let oldest = null;
            for (const e of this._unracedExecs) {
              if (e.halfOpen && !e.unracedTimedOut) {
                e.unracedTimedOut = true;
              } else if (!oldest || e.startedAt < oldest.startedAt) {
                oldest = e;
              }
            }
            if (oldest) this._unracedExecs.delete(oldest);
          }
          this._syncExecCircuitCounters();
        } else {
          return true;
        }
      }
      if ((this._unracedCooldownUntil || 0) > now) return true;
      const n = this._unracedExecs ? this._unracedExecs.size : (this._pendingUnracedExecs || 0);
      if (n < MAX_PENDING_UNRACED_EXECS) return false;
      if ((this._unracedCooldownUntil || 0) > 0 && now >= this._unracedCooldownUntil) return false;
      let oldest = 0;
      if (this._unracedExecs) {
        for (const e of this._unracedExecs) {
          if (!oldest || e.startedAt < oldest) oldest = e.startedAt;
        }
      }
      return !(oldest > 0 && now - oldest >= STALE_PENDING_COOLDOWN_MS);
    }
    if ((this._circuitCooldownUntil || 0) > now) return true;
    if (!this._isExecCircuitLocked(bucket, now)) return false;
    return !this._canStartHalfOpenExec(now);
  },

  _runGuardedExec(cx, cmd, args, execOpts, raceMs, label, bucket = "other", { useRace = true } = {}) {
    const poolBucket = useRace ? bucket : "unraced";
    if (this._isExecCircuitOpen(poolBucket)) {
      const e = new Error(`${label} skipped: hung exec circuit breaker open`);
      e.execCircuitOpen = true;
      return Promise.reject(e);
    }
    const now = Date.now();
    const epoch = this._execCircuitEpoch || 0;
    const isHalfOpen = useRace
      ? this._isExecCircuitLocked(bucket, now)
      : ((this._unracedExecs ? this._unracedExecs.size : 0) >= MAX_PENDING_UNRACED_EXECS);
    const entry = { bucket, startedAt: now, timedOutAt: 0, epoch, halfOpen: isHalfOpen, retired: false, unracedTimedOut: false };
    if (useRace) {
      if (!this._guardedExecs) this._guardedExecs = new Set();
      this._guardedExecs.add(entry);
      if (isHalfOpen) this._circuitHalfOpenInFlight = true;
    } else {
      if (!this._unracedExecs) this._unracedExecs = new Set();
      this._unracedExecs.add(entry);
      if (isHalfOpen) {
        this._unracedHalfOpenInFlight = true;
        this._unracedHalfOpenStartedAt = now;
      }
    }
    this._syncExecCircuitCounters();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    // Only attach AbortSignal when the host exec explicitly opts in, preserving
    // compatibility with strict host option schemas that reject unknown keys.
    const callOpts = (controller?.signal && this._execAcceptsSignal)
      ? { ...(execOpts || {}), signal: controller.signal }
      : execOpts;
    let didTimeout = false;
    let released = false;
    let rawPromise;
    try {
      rawPromise = Promise.resolve(exec(cmd, args, callOpts));
    } catch (syncErr) {
      rawPromise = Promise.reject(syncErr);
    }
    const release = (fulfilled, res) => {
      if (released) return;
      released = true;
      if ((this._execCircuitEpoch || 0) !== epoch) return;
      const ok = fulfilled && (res == null || typeof res !== "object" || !("code" in res) || res.code === 0);
      if (useRace) {
        this._guardedExecs?.delete(entry);
        if (isHalfOpen && !didTimeout) {
          this._circuitHalfOpenInFlight = false;
          if (ok) {
            this._circuitBackoffLevel = 0;
            this._circuitCooldownUntil = 0;
            const staleCutoff = Date.now() - STALE_PENDING_COOLDOWN_MS;
            for (const old of [...(this._guardedExecs || [])]) {
              if (old.timedOutAt > 0 || old.startedAt <= staleCutoff) {
                this._guardedExecs.delete(old);
              }
            }
          } else {
            this._circuitBackoffLevel = Math.min((this._circuitBackoffLevel || 0) + 1, 4);
            const delay = Math.min(HUNG_CIRCUIT_COOLDOWN_MS * (2 ** this._circuitBackoffLevel), MAX_HUNG_CIRCUIT_COOLDOWN_MS);
            this._circuitCooldownUntil = Date.now() + delay;
          }
        }
      } else {
        this._unracedExecs?.delete(entry);
        if (isHalfOpen && !entry.unracedTimedOut) {
          this._unracedHalfOpenInFlight = false;
          this._unracedHalfOpenStartedAt = 0;
          if (ok) {
            this._unracedBackoffLevel = 0;
            this._unracedCooldownUntil = 0;
            const staleCutoff = Date.now() - STALE_PENDING_COOLDOWN_MS;
            for (const old of [...(this._unracedExecs || [])]) {
              if (old.unracedTimedOut || old.startedAt <= staleCutoff) this._unracedExecs.delete(old);
            }
          } else {
            this._unracedBackoffLevel = Math.min((this._unracedBackoffLevel || 0) + 1, 4);
            const delay = Math.min(HUNG_CIRCUIT_COOLDOWN_MS * (2 ** this._unracedBackoffLevel), MAX_HUNG_CIRCUIT_COOLDOWN_MS);
            this._unracedCooldownUntil = Date.now() + delay;
          }
        }
      }
      this._syncExecCircuitCounters();
    };
    rawPromise.then((res) => release(true, res), () => release(false, null));
    if (!useRace) return rawPromise;
    return this.raceWithTimeout(cx, rawPromise, raceMs, label, {
      abortController: controller,
      onTimeout: () => {
        if (released || didTimeout || (this._execCircuitEpoch || 0) !== epoch) return;
        didTimeout = true;
        const ts = Date.now();
        entry.timedOutAt = ts;
        if (isHalfOpen) {
          this._circuitHalfOpenInFlight = false;
          this._circuitBackoffLevel = Math.min((this._circuitBackoffLevel || 0) + 1, 4);
          const delay = Math.min(HUNG_CIRCUIT_COOLDOWN_MS * (2 ** this._circuitBackoffLevel), MAX_HUNG_CIRCUIT_COOLDOWN_MS);
          this._circuitCooldownUntil = ts + delay;
          // Retire the oldest prior timed-out entry so hung count stays bounded.
          for (const old of this._guardedExecs || []) {
            if (old !== entry && old.timedOutAt > 0) {
              this._guardedExecs.delete(old);
              break;
            }
          }
        }
        this._syncExecCircuitCounters();
        if ((this._hungExecCount || 0) >= MAX_HUNG_EXECS && !isHalfOpen) {
          if (!this._circuitCooldownUntil || this._circuitCooldownUntil < ts) {
            this._circuitCooldownUntil = ts + HUNG_CIRCUIT_COOLDOWN_MS;
          }
        }
      },
    });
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
      const remDisp = (this.masked && (String(this.remote).includes(".") || String(this.remote).includes("@")))
        ? "Remote Host"
        : String(this.remote);
      const targetLabel = this.remote ? `${remDisp} ` : "local ";
      return { targetOk: false, writable: false, reason: `CLI controls target ${targetLabel}${DEFAULT_BASE_URL} only` };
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
    this.gatewayApiKey = String(act.apiKey || "");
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
      if (parsedCfg?.debugPerf === true) this.debugPerf = true;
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
        if (cfg.debugPerf === true) this.debugPerf = true;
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
      this._resetExecCircuit?.();
      // Demo adoption brings its own display defaults from the moment it is
      // recognized: a remembered Shown preference must not unmask the demo
      // until a parsed fixture says otherwise.
      this.masked = true;
      this.stopFrameTimer("demo");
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
    void this._sweepStartupCurlAuthFiles();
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
    this.resetStageTransitions();
    // Entering demo retires everything a live target still has in flight: late
    // trace/quota replies and agent writes must not repaint the fixture.
    this.targetEpoch = (this.targetEpoch || 0) + 1;
    this.traceGen += 1;
    this.traceRefreshSeq = (this.traceRefreshSeq || 0) + 1;
    this.traceInFlight = null;
    this.traceBusy = false;
    this.quotaFetchSeq = (this.quotaFetchSeq || 0) + 1;
    this._quotaBusySeq = (this._quotaBusySeq || 0) + 1;
    this._quotaActionSeq = (this._quotaActionSeq || 0) + 1;
    this._profileActionSeq = (this._profileActionSeq || 0) + 1;
    this._profilesFetchSeq = (this._profilesFetchSeq || 0) + 1;
    this.quotaInFlight = null;
    this._quotaInFlightIsRefresh = false;
    this.quotaBusy = false;
    void this.clearCurlAuthFile({ includeLegacy: true });
    this.discoverySeq += 1;
    this.agentMenuGen += 1;
    this.agentWrites.clear();
    this.shakes.clear();
    this.ticks.clear();
    this.statusFilter = null;
    this.selectedAgent = null;
    this.selectedAcct = null;
    this.selectedSource = null;
    this.selectedTag = null;
    this.selectedTagMeta = null;
    this.usagePeriod = "today";
    this.traceRestricted = false;
    this._routeEventsCursor = "";
    this._routeOrderSeq = 0;
    this.profiles = [];
    this.profileMenuBusy = "";
    this.profileMenuLoading = false;
    this.profileMenuError = "";
    this._quotaActionBusy = "";
    this.usagePopoverOpen = false;
    this.profileMenuOpen = false;
    this._agentSearchQuery = "";
    this._modelTierCache?.clear();
    this._concurrency = null;
    this._concurrencyAt = 0;
    this._concurrencyInFlight = null;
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
      // Demo errors are always masked: a remembered Shown preference must not
      // expose demo.json paths/URLs on the demo entry.
      const errText = redactDiagnosticText(rawErr);
      this.offline = `demo.json: ${errText.slice(0, 160)}`;
      this._stageRenderError = null;
      this._stageAnimRenderError = null;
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
    this.accountOrder = Object.create(null);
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
    this._offlineFault = null;
    this.offline = "";
    this.startGatewayError = null;
    this._stageRenderError = null;
    this._stageAnimRenderError = null;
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
    const { preserveGatewayMenu = false, prevGwId = null } = opts;
    this._pendingDeleteGatewayId = null;
    this._resetExecCircuit?.();
    this.baseUrl = nextBaseUrl;
    this.targetEpoch += 1;
    this.traceGen += 1;
    this.traceRefreshSeq += 1;
    this.traceInFlight = null;
    this.traceBusy = false;
    this.quotaFetchSeq += 1;
    this._quotaBusySeq = (this._quotaBusySeq || 0) + 1;
    this._quotaActionSeq = (this._quotaActionSeq || 0) + 1;
    this._profileActionSeq = (this._profileActionSeq || 0) + 1;
    this._profilesFetchSeq = (this._profilesFetchSeq || 0) + 1;
    this.quotaInFlight = null;
    this._quotaInFlightIsRefresh = false;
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
    this._offlineFault = null;
    this.offline = "Connecting to Magpie…";
    this._stageRenderError = null;
    this._stageAnimRenderError = null;
    this._requestsRenderError = null;
    this.startGatewayError = null;
    this.providerIcons = new VersionedIconMap(this.localProviderIcons);
    this.dragProvider = null;
    this.overProvider = null;
    this.dragAcct = null;
    this.overAcct = null;
    this.dragSeq = (this.dragSeq || 0) + 1;
    this._quotaDragTag = false;
    this.statusFilter = null;
    this.resetStageTransitions();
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
    this.quotas = Object.create(null);
    this.quotasAt = 0;
    this._quotaRefreshUnsupported = false;
    this._quotaHistoryUnsupported = false;
    this._quotaHistoryInFlight = null;
    this._quotaHistoryAt = 0;
    this._quotaActionBusy = "";
    this.traceRestricted = false;
    this._routeEventsCursor = "";
    this._routeOrderSeq = 0;
    this.profiles = [];
    this.profileMenuBusy = "";
    this.profileMenuLoading = false;
    this.profileMenuError = "";
    this.usagePopoverOpen = false;
    this.profileMenuOpen = false;
    this._agentSearchQuery = "";
    this._modelTierCache?.clear();
    try { this._agentSearchInput?.blur?.(); } catch (_) {}
    try {
      if (this._agentSearchInput?.value?.()) this._agentSearchInput.set_value?.("");
    } catch (_) {}
    if (prevGwId && prevGwId !== this.activeGatewayId) {
      void this.clearCurlAuthFile?.({ gwId: prevGwId });
    }
    if (!this.gatewayApiKey || this.remote) {
      const curAuthPath = this._curlAuthFilePath?.(this.activeGatewayId);
      if (curAuthPath && this._curlAuthWrittenByFile?.get(curAuthPath)) {
        void this.clearCurlAuthFile?.({ gwId: this.activeGatewayId });
      }
    }
    this.gatewayServes = "";
    this._concurrency = null;
    this._concurrencyAt = 0;
    this._concurrencyInFlight = null;
    this._concurrencyUnsupported = false;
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
      this.resetStageTransitions();
      this.routes.clear();
      this.flights.clear();
      this.notifiedErrors.clear();
      this.traceGen += 1;
    }
    this.seq = d.seq;
    this.totals = d.totals || this.totals;
    this.pid = d.pid ?? this.pid;
    this.gatewayServes = typeof d.serves === "string" ? d.serves.trim() : this.gatewayServes;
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
      const prevSeenAt = Number(prev?._seenAt) || 0;
      const inFlightChanged = !r.done && (isNew || routeContentSignature(r) !== routeContentSignature(prev));
      if (typeof r._order !== "number" || !Number.isFinite(r._order)) {
        if (prev && typeof prev._order === "number" && Number.isFinite(prev._order)) {
          r._order = prev._order;
        } else {
          const parsedOrd = routeOrderKey(r.id);
          this._routeOrderSeq = Math.max((this._routeOrderSeq || 0) + 1, parsedOrd);
          r._order = parsedOrd > 0 ? parsedOrd : this._routeOrderSeq;
        }
      }
      if (inFlightChanged) r._seenAt = Date.now();
      else if (prevSeenAt > 0) r._seenAt = prevSeenAt;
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
    this.traceRestricted = false;
    this._routeEventsCursor = "";
    this.loaded = true;
    this.failCount = 0;
    this.traceOkSeq += 1;
    const reconnected = Boolean(this.offline);
    if (reconnected && fromPoll) this.maybeCheckUpdate(cx, "online");
    this._offlineFault = null;
    this.offline = "";
    this.startGatewayError = null;
    this.recompute();
    for (const r of toStart) {
      if (this.routes.has(r.id) && panelVisible) this.start(r);
    }
    const snapshotMoved = this.seq !== seqBefore
      || this.routes.size !== routesBefore || this.flights.size !== flightsBefore
      || toStart.length > 0;
    if (reconnected || snapshotMoved) {
      this._stageRenderError = null;
      this._stageAnimRenderError = null;
      this._requestsRenderError = null;
    }
    // A keepalive snapshot that moved nothing leaves the panel as drawn: the 1Hz
    // frame tick keeps clocks and elapsed times current, so repainting the whole
    // tree for it only costs an idle panel a full redraw per poll.
    if (panelVisible) {
      if (reconnected || snapshotMoved || first || (Array.isArray(d.routes) && d.routes.length > 0)) this.notifyAll(cx);
    } else if (reconnected || snapshotMoved) {
      this._stageDirtyOnShow = true;
    }
    if (panelVisible && this.needsFrameLoop?.()) {
      this.ensureFrameTimer?.();
    }
    // Shared scheduling entry (quota.js): the unsupported-endpoint backoff,
    // the 15s per-attempt rate limit and the background mute gate all live in
    // maybeFetchTodayUsage, so both loops refresh the selected usage period.
    // Skip hidden-panel usage curls here so background polls do not spawn extra
    // remote execs every 15s while hidden.
    if (opts?.fromPoll && panelVisible && Number(opts?.sentAfter) > 0 && this._quotaPolling
      && (snapshotMoved || !this.usageByPeriod?.[this.usagePeriod])) {
      const usageP = this.maybeFetchTodayUsage?.(cx);
      if (usageP && typeof usageP.catch === "function") usageP.catch(() => {});
    }
    if (opts?.fromPoll && panelVisible && !this.demo && !this._concurrencyUnsupported) {
      let hasActive = this.flights.size > 0;
      if (!hasActive) {
        for (const r of this.routes.values()) { if (!r.done) { hasActive = true; break; } }
      }
      const hadConcActive = (this._concurrency?.active || 0) > 0;
      const nowConc = Date.now();
      const concForceOk = !this._concurrencyAt || nowConc < this._concurrencyAt || (nowConc - this._concurrencyAt) >= 3000;
      if (hadConcActive && !hasActive && concForceOk) {
        const concP = this.fetchConcurrency?.(cx, { force: true });
        if (concP && typeof concP.catch === "function") concP.catch(() => {});
      } else if (hasActive || (this._concurrency?.waiting > 0) || (this._concurrency?.tools > 0)) {
        const concP = this.fetchConcurrency?.(cx);
        if (concP && typeof concP.catch === "function") concP.catch(() => {});
      }
    }
    return true;
  },

  _parseRouteEventsCursor(raw) {
    const s = String(raw ?? "").trim();
    if (!s) return null;
    const colon = s.lastIndexOf(":");
    if (colon > 0) {
      const epoch = s.slice(0, colon);
      const seqNum = Number(s.slice(colon + 1));
      return Number.isFinite(seqNum) ? { raw: s, epoch, seq: seqNum } : { raw: s, epoch: s, seq: null };
    }
    const n = Number(s);
    return Number.isFinite(n) ? { raw: s, epoch: "", seq: n } : { raw: s, epoch: s, seq: null };
  },

  _didRouteEventsCursorReset(prevCur, nextCur, explicitReset) {
    if (explicitReset === true) return true;
    const p = this._parseRouteEventsCursor(prevCur);
    const n = this._parseRouteEventsCursor(nextCur);
    if (!p || !n) return false;
    if (p.epoch !== n.epoch) return true;
    if (p.seq != null && n.seq != null && n.seq < p.seq) return true;
    return false;
  },

  _resetRouteEventsState() {
    this.resetStageTransitions();
    this.routes.clear();
    this.flights.clear();
    this.notifiedErrors.clear();
    this.totals = { requests: 0, rerouted: 0, errors: 0 };
    this._routeOrderSeq = 0;
    this._routeEventsCursor = "";
  },

  _normalizeRouteEvent(ev, prev, nowMs = Date.now()) {
    const rawId = ev?.id;
    const id = (typeof rawId === "number" && Number.isFinite(rawId)) ? rawId : String(rawId ?? "").trim();
    if (id == null || id === "") return null;
    let order = (prev && typeof prev._order === "number" && Number.isFinite(prev._order)) ? prev._order : null;
    if (order == null) {
      const parsedOrd = routeOrderKey(id);
      this._routeOrderSeq = Math.max((this._routeOrderSeq || 0) + 1, parsedOrd);
      order = parsedOrd > 0 ? parsedOrd : this._routeOrderSeq;
    }
    const normT = normalizeRouteTimestamp(ev?.time, nowMs);
    const timeIso = normT || prev?.time || new Date(nowMs).toISOString();
    const ph = String(ev?.phase || "").trim().toLowerCase();
    const activePhase = ph === "started" || ph === "start" || ph === "attempt"
      || ph === "responding" || ph === "attempt_done" || ph === "waiting"
      || ph === "connecting" || ph === "routing" || ph === "thinking"
      || ph === "streaming" || ph === "retry" || ph === "active" || ph === "inflight" || ph === "in_flight";
    const isDone = typeof ev?.done === "boolean"
      ? ev.done
      : (!activePhase && (
          ph === "done" || ph === "dropped" || ph === "complete" || ph === "completed"
          || ph === "finished" || ph === "canceled" || ph === "cancelled"
          || ph === "error" || ph === "failed" || (!ph && (Boolean(ev?.failed) || Number(ev?.ms) > 0))
        ));
    const isAttemptDone = !isDone && ph === "attempt_done";
    const evFailed = Boolean(ev?.failed) || (Number(ev?.status) >= 400);
    const routeFailed = isDone && (evFailed || ph === "dropped" || ph === "failed" || ph === "error");
    const rawStatus = Number.isFinite(Number(ev?.status)) && Number(ev.status) > 0 ? Number(ev.status) : 0;
    const tryStatus = rawStatus > 0
      ? rawStatus
      : ((isAttemptDone && evFailed) || routeFailed ? (ph === "dropped" ? 499 : 502) : (isDone ? 200 : 0));
    const status = isDone ? tryStatus : (isAttemptDone ? 0 : rawStatus);
    const ms = Number.isFinite(Number(ev?.ms)) && Number(ev.ms) >= 0 ? Number(ev.ms) : (prev?.ms ?? 0);
    const ttftCand = (ev?.ttft != null && ev.ttft !== "" && typeof ev.ttft !== "boolean")
      ? Number(ev.ttft)
      : ((ev?.ttft_ms != null && ev.ttft_ms !== "" && typeof ev.ttft_ms !== "boolean") ? Number(ev.ttft_ms) : NaN);
    const ttft = Number.isFinite(ttftCand) && ttftCand >= 0 ? ttftCand : (prev?.ttft ?? null);
    const prov = String(ev?.provider || prev?.provider || "provider").trim() || "provider";
    const mod = String(ev?.model || prev?.model || "").trim();
    const agent = String(ev?.agent || prev?.agent || "").trim();
    const attemptCount = Number.isFinite(Number(ev?.attempt)) && Number(ev.attempt) >= 1
      ? Math.min(8, Math.round(Number(ev.attempt)))
      : (ev?.fallback ? Math.max(2, prev?.tries?.length || 2) : Math.max(1, prev?.tries?.length || 1));
    let tries = Array.isArray(ev?.tries) && ev.tries.length ? ev.tries : null;
    if (!tries) {
      tries = [];
      for (let i = 0; i < attemptCount - 1; i++) {
        const prevTry = prev?.tries?.[i];
        tries.push(prevTry ? { ...prevTry, done: true, status: prevTry.status > 0 ? prevTry.status : 502 } : {
          id: prov,
          provider: prov,
          name: provLabel(prov),
          model: mod,
          done: true,
          status: 502,
          fail: "fallback",
        });
      }
      const tryDone = isDone || isAttemptDone;
      const tryFailReason = (isAttemptDone && evFailed)
        ? "attempt_done"
        : (routeFailed ? (ph && ph !== "done" ? ph : "failed") : "");
      tries.push({
        id: prov,
        provider: prov,
        name: provLabel(prov),
        model: mod,
        done: tryDone,
        status: tryStatus,
        ...(tryDone && ms > 0 ? { ms } : {}),
        ...(tryFailReason ? { fail: tryFailReason } : {}),
      });
    }
    return {
      ...(prev || {}),
      id,
      _order: order,
      time: timeIso,
      agent,
      provider: prov,
      model: mod,
      phase: ph,
      done: isDone,
      failed: routeFailed,
      status,
      ms,
      ...(ttft != null ? { ttft } : {}),
      fallback: Boolean(ev?.fallback || prev?.fallback || attemptCount > 1),
      tries,
    };
  },

  _commitRouteEventsFrame(cx, { toStart, stateChanged, routesBefore, flightsBefore, first, fromPoll, hasActiveHint, rawTotals }) {
    const panelVisible = this.isPanelVisible();
    if (!panelVisible) this.retireHiddenFlights();
    this.trimRoutes();
    let reqCount = 0, rerouted = 0, errors = 0;
    for (const r of this.routes.values()) {
      reqCount++;
      if ((r.tries?.length || 0) > 1 || r.fallback) rerouted++;
      if (r.done && r.status >= 400) errors++;
    }
    this.totals = {
      requests: Math.max(Number(rawTotals?.requests) || 0, this.totals?.requests || 0, reqCount),
      rerouted: Math.max(Number(rawTotals?.rerouted) || 0, this.totals?.rerouted || 0, rerouted),
      errors: Math.max(Number(rawTotals?.errors) || 0, this.totals?.errors || 0, errors),
    };
    this.traceRestricted = true;
    this.loaded = true;
    this.failCount = 0;
    this.traceOkSeq += 1;
    const reconnected = Boolean(this.offline);
    if (reconnected && fromPoll) this.maybeCheckUpdate(cx, "online");
    this._offlineFault = null;
    this.offline = "";
    this.startGatewayError = null;
    this.recompute();
    for (const r of toStart) {
      if (this.routes.has(r.id) && panelVisible) this.start(r);
    }
    const snapshotMoved = stateChanged || this.routes.size !== routesBefore
      || this.flights.size !== flightsBefore || toStart.length > 0;
    if (reconnected || snapshotMoved) {
      this._stageRenderError = null;
      this._stageAnimRenderError = null;
      this._requestsRenderError = null;
    }
    if (panelVisible) {
      if (reconnected || snapshotMoved || first) this.notifyAll(cx);
    } else if (reconnected || snapshotMoved) {
      this._stageDirtyOnShow = true;
    }
    if (panelVisible && this.needsFrameLoop?.()) {
      this.ensureFrameTimer?.();
    }
    if (fromPoll && panelVisible && this._quotaPolling && (snapshotMoved || !this.usageByPeriod?.[this.usagePeriod])) {
      const usageP = this.maybeFetchTodayUsage?.(cx);
      if (usageP && typeof usageP.catch === "function") usageP.catch(() => {});
    }
    if (fromPoll && panelVisible && !this.demo && !this._concurrencyUnsupported) {
      let hasActive = Boolean(hasActiveHint) || this.flights.size > 0;
      if (!hasActive) {
        for (const r of this.routes.values()) { if (!r.done) { hasActive = true; break; } }
      }
      const hadConcActive = (this._concurrency?.active || 0) > 0;
      const nowConc = Date.now();
      const concForceOk = !this._concurrencyAt || nowConc < this._concurrencyAt || (nowConc - this._concurrencyAt) >= 3000;
      if (hadConcActive && !hasActive && concForceOk) {
        const concP = this.fetchConcurrency?.(cx, { force: true });
        if (concP && typeof concP.catch === "function") concP.catch(() => {});
      } else if (hasActive || (this._concurrency?.waiting > 0) || (this._concurrency?.tools > 0)) {
        const concP = this.fetchConcurrency?.(cx);
        if (concP && typeof concP.catch === "function") concP.catch(() => {});
      }
    }
    return true;
  },

  applyRouteEventsSnapshot(d, cx, opts = {}) {
    if (this._closed) return false;
    const { sentGen = this.traceGen, fromPoll = false } = opts;
    if (sentGen !== this.traceGen) return false;
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      throw new Error("Invalid route-events snapshot");
    }
    const prevRestricted = this.traceRestricted;
    const cursorBefore = this._routeEventsCursor || "";
    const nextCursor = d.cursor != null ? String(d.cursor) : "";
    const didReset = this._didRouteEventsCursorReset(cursorBefore, nextCursor, d.reset === true);
    if (didReset) {
      this._resetRouteEventsState();
    }
    const routesBefore = this.routes.size;
    const flightsBefore = this.flights.size;
    const first = !this.loaded || didReset;
    const nowMs = Date.now();
    const seenIds = new Set();
    const toStart = [];
    // An idle cursor bump with unchanged routes must not force a full-tree
    // repaint every 2.5s; only mode transitions, resets, or route deltas redraw.
    let stateChanged = !prevRestricted || didReset;
    const rawRoutes = Array.isArray(d.routes) ? d.routes : [];
    for (const ev of rawRoutes) {
      const mapped = this._normalizeRouteEvent(ev, this.routes.get(
        (typeof ev?.id === "number" && Number.isFinite(ev.id)) ? ev.id : String(ev?.id ?? "").trim(),
      ), nowMs);
      if (!mapped) continue;
      seenIds.add(mapped.id);
      const prev = this.routes.get(mapped.id);
      const changed = !prev || prev.done !== mapped.done || prev.status !== mapped.status
        || prev.ms !== mapped.ms || prev.phase !== mapped.phase || (prev.tries?.length || 0) !== (mapped.tries?.length || 0);
      if (changed) stateChanged = true;
      this.routes.set(mapped.id, mapped);
      if (!prev && (!first || !mapped.done)) toStart.push(mapped);
      if (mapped.done && mapped.status >= 400) {
        if (first) this.notifiedErrors.add(mapped.id);
        else if (!prev?.done) this.maybeAlertError(mapped);
      }
    }
    // Upstream /route-events/snapshot lists only active (!r.Done) routes; when
    // polling snapshot-only, retire vanished active routes into completed history.
    if (!didReset) {
      for (const [id, prevRoute] of this.routes) {
        if (!prevRoute.done && !seenIds.has(id)) {
          const doneMs = Math.max(prevRoute.ms || 0, elapsedSinceIso(nowMs, prevRoute.time));
          const finishedTries = (prevRoute.tries || []).map((t, idx, arr) =>
            idx === arr.length - 1
              ? { ...t, done: true, status: t.status > 0 ? t.status : 200, ...(doneMs > 0 ? { ms: doneMs } : {}) }
              : t,
          );
          this.routes.set(id, {
            ...prevRoute,
            phase: "done",
            done: true,
            failed: false,
            status: prevRoute.status >= 400 ? prevRoute.status : (prevRoute.status > 0 ? prevRoute.status : 200),
            ms: doneMs,
            tries: finishedTries,
          });
          stateChanged = true;
        }
      }
    }
    this._routeEventsCursor = nextCursor;
    const activeHint = (typeof d.active === "number" && d.active > 0)
      || (Array.isArray(d.active) && d.active.length > 0);
    return this._commitRouteEventsFrame(cx, {
      toStart,
      stateChanged,
      routesBefore,
      flightsBefore,
      first,
      fromPoll,
      hasActiveHint: activeHint,
      rawTotals: d.totals,
    });
  },

  async _pollRouteEventsFallback(cx, { startBaseUrl, authArgs, execOpts, startEpoch, sentGen, myPollEpoch = null, fromPoll = false }) {
    const isStale = () => this._closed
      || startEpoch !== this.targetEpoch
      || sentGen !== this.traceGen
      || (myPollEpoch != null && myPollEpoch !== this.pollEpoch);
    if (isStale()) return false;
    const snapUrl = `${startBaseUrl}/v1/magpie/route-events/snapshot`;
    const sr = await this._runGuardedExec(
      cx,
      "curl",
      ["-g", "--proto", "=http,https", "-sS", ...authArgs, "--connect-timeout", "5", "--max-time", "10", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", snapUrl],
      execOpts,
      20000,
      "route snapshot poll",
      fromPoll ? "trace" : "other",
    );
    if (myPollEpoch != null && !this._closed && myPollEpoch === this.pollEpoch) this.markPollActivity();
    if (isStale()) return false;
    const snapData = parseCurlJsonResponse(sr);
    return this.applyRouteEventsSnapshot(snapData, cx, { sentGen, fromPoll });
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
            this._offlineFault = null;
            this.resetStageTransitions();
            this.offline = "Invalid gateway configuration";
            this._stageRenderError = null;
            this._stageAnimRenderError = null;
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
        const startEpoch = this.targetEpoch;
        const startBaseUrl = this.baseUrl;
        const startApiKey = this.remote ? "" : this.gatewayApiKey;
        const startGwId = this.activeGatewayId;
        const traceExecOpts = this.execOpts(40000);
        const snapExecOpts = this.execOpts(15000);
        try {
          const sentAfter = this.seq;
          sentGen = this.traceGen;
          sentOkSeq = this.traceOkSeq;
          const maybeAuth = this.prepareCurlAuthArgs(startApiKey, startGwId);
          const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
          if (this._closed || myPollEpoch !== this.pollEpoch || startEpoch !== this.targetEpoch || sentGen !== this.traceGen) continue;
          let useRouteEvents = Boolean(this.traceRestricted);
          if (!useRouteEvents) {
            const url = `${startBaseUrl}/v1/magpie/trace?after=${sentAfter}${this.loaded ? "&wait=1" : ""}`;
            const r = await this._runGuardedExec(
              cx,
              "curl",
              ["-g", "--proto", "=http,https", "-sS", ...authArgs, "--connect-timeout", "10", "--max-time", "35", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
              traceExecOpts,
              45000,
              "trace poll",
              "trace",
            );
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            this.markPollActivity();
            if (startEpoch !== this.targetEpoch || sentGen !== this.traceGen) continue;
            try {
              const d = parseCurlJsonResponse(r);
              this.applyTraceSnapshot(d, cx, { sentAfter, sentGen, fromPoll: true });
            } catch (traceErr) {
              if (Number(/** @type {any} */ (traceErr)?.httpStatus) === 403) {
                useRouteEvents = true;
              } else {
                throw traceErr;
              }
            }
          }
          if (useRouteEvents) {
            await this._pollRouteEventsFallback(cx, {
              startBaseUrl,
              authArgs,
              execOpts: snapExecOpts,
              startEpoch,
              sentGen,
              myPollEpoch,
              fromPoll: true,
            });
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            await this.sleepWithWaiters(cx, 2500, this._backoffWaiters);
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            this.markPollActivity();
          }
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
          // Circuit breaker open: wait for hung host execs to settle without
          // launching discovery curls or piling up more processes.
          if (e?.execCircuitOpen) {
            await this.sleepWithWaiters(cx, 4000, this._backoffWaiters);
            if (this._closed || myPollEpoch !== this.pollEpoch) return;
            this.markPollActivity();
            continue;
          }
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
            // Cache the raw fault so toggling the mask can re-render an
            // already-shown error in the same frame instead of leaking the
            // Shown text until the next poll round.
            this._offlineFault = {
              scope: (this.remote || !isLoopbackOrigin(this.baseUrl)) ? "Remote" : "Local",
              httpStatus: /** @type {any} */ (e)?.httpStatus,
              message: /** @type {any} */ (e)?.message || String(e),
              extraHost: nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl),
              remote: this.remote,
            };
            this.resetStageTransitions();
            this.offline = this._formatTraceOffline(this._offlineFault);
            this.traceRestricted = false;
            this._concurrency = null;
            this._concurrencyAt = 0;
            this._stageRenderError = null;
            this._stageAnimRenderError = null;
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
        try {
          // Masked mode keeps raw URLs/hosts/tokens out of the host log too.
          const logErr = this.masked
            ? redactDiagnosticText(/** @type {any} */ (e)?.message ?? e, [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote], this.gatewayApiKey || null)
            : e;
          console?.error?.("[routing] poll loop error", logErr);
        } catch (_) {}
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
    const startEpoch = this.targetEpoch;
    const startBaseUrl = this.baseUrl;
    const startApiKey = this.remote ? "" : this.gatewayApiKey;
    const startGwId = this.activeGatewayId;
    const startExecOpts = this.execOpts(20000);
    this.traceBusy = true;
    try { cx?.notify?.(); } catch (_) {}
    this.traceInFlight = (async () => {
      try {
        const sentAfter = this.seq;
        const sentGen = this.traceGen;
        const maybeAuth = this.prepareCurlAuthArgs(startApiKey, startGwId);
        const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
        if (this._closed || startEpoch !== this.targetEpoch || sentGen !== this.traceGen) return;
        let useRouteEvents = Boolean(this.traceRestricted);
        if (!useRouteEvents) {
          const url = `${startBaseUrl}/v1/magpie/trace?after=${sentAfter}`;
          const r = await this._runGuardedExec(
            cx,
            "curl",
            ["-g", "--proto", "=http,https", "-sS", ...authArgs, "--connect-timeout", "5", "--max-time", "15", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
            startExecOpts,
            25000,
            "refreshAll trace",
            "trace",
          ); // race 25s > execOpts 20s > curl --max-time 15s
          if (this._closed || startEpoch !== this.targetEpoch || sentGen !== this.traceGen) return;
          try {
            const d = parseCurlJsonResponse(r);
            if (d?.object === "trace") {
              this.applyTraceSnapshot(d, cx, { sentAfter, sentGen, fromPoll: false });
            }
          } catch (traceErr) {
            if (Number(/** @type {any} */ (traceErr)?.httpStatus) === 403) {
              useRouteEvents = true;
            } else {
              throw traceErr;
            }
          }
        }
        if (useRouteEvents && !this._closed && startEpoch === this.targetEpoch && sentGen === this.traceGen) {
          await this._pollRouteEventsFallback(cx, {
            startBaseUrl,
            authArgs,
            execOpts: startExecOpts,
            startEpoch,
            sentGen,
            myPollEpoch: null,
            fromPoll: false,
          });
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
    this.resetStageTransitions();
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

  /**
   * Format either stored fault using the current mask and the original target.
   * @param {{ scope: string, httpStatus?: number, message: string, extraHost: string, remote: string | null }
   *   | { kind: "unreachable", invalid: boolean, baseUrl: string }} f
   */
  _formatTraceOffline(f) {
    if ("kind" in f) {
      // Retry/start unreachable cards carry their redaction context (target,
      // config validity) so the mask toggle re-renders them under the CURRENT
      // state instead of freezing the string generated at fault time.
      if (f.invalid) return "Invalid gateway configuration";
      return (this.masked && !isLoopbackOrigin(f.baseUrl))
        ? "Magpie gateway unreachable"
        : `Magpie gateway unreachable (${f.baseUrl})`;
    }
    let detail;
    if (this.masked) {
      if (Number.isInteger(f.httpStatus)) {
        detail = `HTTP ${f.httpStatus}${HTTP_REASONS[f.httpStatus] ? ` ${HTTP_REASONS[f.httpStatus]}` : ""}`;
      } else {
        detail = redactDiagnosticText(f.message, f.remote ? [f.extraHost, f.remote] : f.extraHost, this.gatewayApiKey || null);
      }
    } else {
      detail = f.message;
    }
    return `${f.scope} trace error: ${String(detail).slice(0, 240)}`;
  },

  applyOfflineMask() {
    // A stale fault must never overwrite a newer demo or non-fault state.
    if (!this._offlineFault || this.demo || !this.offline) return;
    this.resetStageTransitions();
    this.offline = this._formatTraceOffline(this._offlineFault);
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
    this._maskSaveFailed = false;
    const gen = ++this._maskSaveGen;
    const failSave = () => {
      // Stale callbacks from an older save must never overwrite a newer state.
      if (this._maskSaveGen !== gen || this._closed || this.demo) return;
      this._maskSaveFailed = true;
      try { this.notifyRoot(null); } catch (_) {}
    };
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("routing.masked", this.masked ? "true" : "false");
        // setItem only updates the in-memory cache; flush() rejects when the
        // background disk write fails. Surface that so the user knows the
        // preference will not survive a restart — without showing error text.
        if (typeof localStorage.flush === "function") {
          const pending = localStorage.flush();
          if (pending && typeof pending.then === "function") pending.then(() => {}, failSave);
        }
      }
    } catch (_) {
      failSave();
    }
  },

  toggleMasked(cx) {
    this.masked = !this.masked;
    if (this.masked) {
      this.usagePopoverOpen = false;
    } else if (!this.demo && !this.offline && !this.usageByPeriod?.[this.usagePeriod]) {
      const p = this.fetchUsage?.(this.rootCx(cx), this.usagePeriod, { force: true });
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
    // Re-render an already-shown trace fault under the new mask in this frame.
    this.applyOfflineMask();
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
        this._stageAnimRenderError = null;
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
        this._stageAnimRenderError = null;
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
      this._stageAnimRenderError = null;
      this._requestsRenderError = null;
      this.notifyAll(cx3);
    });
  },

  blurAndClearGatewayInputs() {
    for (const st of [this._gwHostInput, this._gwRemotePortInput, this._gwUrlInput, this._gwApiKeyInput, this._gwNameInput]) {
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
     * @param {boolean} [masked]
     */
    const createState = (fieldKey, placeholder, masked = false) => {
      const st = InputState.new(masked ? { placeholder, value: "", masked: true } : { placeholder, value: "" });
      if (masked) {
        try { st.set_masked?.(true); } catch (_) {}
      }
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
    if (!this._gwApiKeyInput) this._gwApiKeyInput = createState("apiKey", "Optional Bearer key", true);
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
    this.usagePopoverOpen = false;
    this.profileMenuOpen = false;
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
          { key: "apiKey", input: this._gwApiKeyInput },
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
      try { this._gwApiKeyInput?.blur?.(); } catch (_) {}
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
    // A pending delete confirmation is dismissed first; the menu stays open.
    if (this._pendingDeleteGatewayId) {
      this._pendingDeleteGatewayId = null;
      cx?.notify?.();
      return;
    }
    this.closeMenus(cx);
  },

  async loadHcMachines(cx, { force = false } = {}) {
    if (this._closed || this.demo || checking?.()) return;
    if (!force && this._hcMachinesInFlight) return this._hcMachinesInFlight;
    const now = Date.now();
    if (!force && this._hcMachinesAt > 0 && now >= this._hcMachinesAt && (now - this._hcMachinesAt) < 15000) return;
    const mySeq = ++this._hcMachinesSeq;
    const timerCx = cx || this._asyncCx;
    const p = (async () => {
      /** @type {any} */
      let timeoutHandle = null;
      let timeoutKind = "";
      let raceEntry = null;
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
          if (timeoutHandle) {
            if (!this._raceHandles) this._raceHandles = new Set();
            raceEntry = {
              cancel: () => {
                try {
                  if (timeoutKind === "cx") timeoutHandle.cancel?.();
                  else if (timeoutKind === "node") clearTimeout(timeoutHandle);
                } catch (_) {}
              },
            };
            this._raceHandles.add(raceEntry);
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
        if (raceEntry) {
          this._raceHandles?.delete(raceEntry);
          raceEntry.cancel();
        } else if (timeoutHandle) {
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
            ...(g.apiKey ? { apiKey: g.apiKey } : {}),
          }
          : {
            id: g.id,
            kind: "url",
            ...(g.name ? { name: g.name } : {}),
            baseUrl: g.baseUrl || DEFAULT_BASE_URL,
            ...(g.apiKey ? { apiKey: g.apiKey } : {}),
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
          if (snap.raw !== null) {
            const bakSnap = await this._readRawFileSnapshot(bakPath);
            if (this._closed) return false;
            if (bakSnap.status === "error") {
              try { console?.error?.("[routing] aborting config overwrite: failed to read backup snapshot", bakPath); } catch (_) {}
              return false;
            }
            try {
              // Preserve the original corrupt config before overwriting; never
              // swallow backup errors or destroy the only recoverable copy.
              await writeTextFile(bakPath, snap.raw, bakSnap.raw);
              await this._hardenCredentialPerms(bakPath);
            } catch (bakErr) {
              try {
                const msg = this.masked
                  ? redactDiagnosticText(bakErr?.message ?? bakErr, [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote], this.gatewayApiKey || null)
                  : (bakErr?.message ?? bakErr);
                console?.error?.("[routing] aborting config overwrite: failed to back up corrupt config.json", msg);
              } catch (_) {}
              return false;
            }
          }
          if (this._closed) return false;
        }
        const nextJson = this._serializeGatewaysPayload(baseObj);
        if (snap.raw === nextJson) {
          await this._hardenCredentialPerms(cfgPath);
          this._diskConfigWriteSeq = (this._diskConfigWriteSeq || 0) + 1;
          this._diskConfigCorrupt = false;
          this._gatewaysHydrated = true;
          this.saveGatewaysBackup();
          return true;
        }
        try {
          // NOTE: writeTextFile has no mode parameter; tighten config.json to
          // 0600 best-effort immediately after write (apiKey may be present).
          await writeTextFile(cfgPath, nextJson, snap.raw);
          await this._hardenCredentialPerms(cfgPath);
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
    const prevGwId = this.activeGatewayId;
    const prevHadKey = Boolean(this.gatewayApiKey && !this.remote);
    this.gatewaySwitchSeq = (this.gatewaySwitchSeq || 0) + 1;
    const mySwitchSeq = this.gatewaySwitchSeq;
    this.configReady = true;
    this.configError = false;
    this.activeGatewayId = target.id;
    this.remote = target.kind === "remote" ? target.remote : null;
    const nextBaseUrl = target.baseUrl || DEFAULT_BASE_URL;
    this.explicitBaseUrl = target.kind === "url" ? true : Boolean(target.explicitBaseUrl);
    this.explicitLabel = Boolean(target.name);
    this.gatewayApiKey = String(target.apiKey || "");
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
    this.switchTarget(nextBaseUrl, cx, {
      preserveGatewayMenu: keepMenuOpen,
      prevGwId: prevHadKey && prevGwId && prevGwId !== target.id ? prevGwId : null,
    });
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
      this.gatewayApiKey = String(gw.apiKey || "");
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
    const kv = this.addGatewayMode === "url"
      ? normalizeGatewayApiKey(this._gwApiKeyInput?.value?.() ?? "")
      : { ok: true, key: "", error: "" };
    if (!kv.ok) {
      this.addGatewayError = kv.error;
      try { cx?.notify?.(); } catch (_) {}
      return false;
    }
    /** @param {ReturnType<typeof parseDirectGatewayUrl>} parsed */
    const upsertUrlGateway = (parsed) => {
      if (parsed.isDefaultLocal) return this.gateways[0];
      let hit = this.gateways.find((g) => g.kind === "url" && g.baseUrl === parsed.baseUrl) || null;
      if (hit) {
        if (customName) hit.name = customName;
        if (this.addGatewayMode === "url") {
          if (kv.key) {
            hit.apiKey = kv.key;
          } else {
            delete hit.apiKey;
            void this.clearCurlAuthFile({ gwId: hit.id });
          }
        }
        return hit;
      }
      hit = {
        id: this._nextGatewayId("url", `${parsed.host}-${parsed.port || parsed.scheme}`),
        kind: "url",
        name: customName,
        remote: null,
        baseUrl: parsed.baseUrl,
        explicitBaseUrl: true,
        ...(kv.key ? { apiKey: kv.key } : {}),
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
      if (kv.key && !parsed.isLoopback && parsed.scheme !== "https") {
        this.addGatewayError = "Bearer key requires https:// for remote URLs (http:// is allowed on localhost only)";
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
    void this.clearCurlAuthFile({ gwId: removedGw.id });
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
    const prevFault = this._offlineFault;
    const prevFails = this.failCount || 0;
    this.startGatewayError = null;
    this.failCount = 0;
    this.traceRestricted = false;
    this._offlineFault = null;
    this.resetStageTransitions();
    this.offline = "Connecting to Magpie…";
    this._stageRenderError = null;
    this._stageAnimRenderError = null;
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
        this._beginRecoveryDiscovery();
        this.switchTarget(this.baseUrl, cx, { preserveGatewayMenu: true });
        moved = true;
        reloadedConfig = true;
      } else if (snap.status === "ok" && snap.raw !== null) {
        const inspected = this._inspectDiskConfigSnapshot(snap.raw);
        if (!inspected.corrupt) {
          if (inspected.parsed?.debugPerf === true) this.debugPerf = true;
          if (inspected.parsed?.demo) {
            this.configError = false;
            this._diskConfigCorrupt = false;
            this.demo = true;
            this._resetExecCircuit?.();
            // Same demo-entry default as initTarget: the fixture decides the
            // mask once it parses, never the remembered preference.
            this.masked = true;
            this._livePolling = false;
            this._quotaPolling = false;
            this._bootPollingRequested = false;
            this._restartLiveLoops(cx);
            this.stopFrameTimer("apply-config");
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
            const prevGwId = this.activeGatewayId;
            const prevHadKey = Boolean(this.gatewayApiKey && !this.remote);
            this.configError = false;
            this._diskConfigCorrupt = false;
            this._applyNormalizedTarget(inspected.norm);
            this._gatewaysHydrated = true;
            this.saveGatewaysBackup();
            this._beginRecoveryDiscovery();
            this.switchTarget(this.baseUrl, cx, {
              preserveGatewayMenu: true,
              prevGwId: prevHadKey && prevGwId && prevGwId !== this.activeGatewayId ? prevGwId : null,
            });
            moved = true;
            reloadedConfig = true;
          }
        }
      }
    }
    const expectedAfterReload = moved ? this.targetEpoch : startEpoch;
    if (!this.configError && !this.explicitBaseUrl) {
      const retrySwitchSeq = this.gatewaySwitchSeq || 0;
      let discMoved = false;
      try {
        discMoved = await this.discoverGateway({ allowReset: true, cx, expectedEpoch: expectedAfterReload }).catch(() => false);
      } finally {
        // Release the discovery gate the recovery branch raised, unless a
        // newer gateway switch has taken it over meanwhile.
        if ((this.gatewaySwitchSeq || 0) === retrySwitchSeq && this.targetDiscovering) {
          this.targetDiscovering = false;
          this.wakeBackoff?.();
          this.wakeQuotaSleep?.();
        }
      }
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
      this.resetStageTransitions();
      this.failCount = moved ? 1 : Math.max(prevFails, 1);
      const restorePrev = !moved && Boolean(prevOffline) && prevOffline !== "Connecting to Magpie…";
      if (restorePrev && prevFault) {
        // Re-render the cached fault under the CURRENT mask: the toggle may
        // have flipped while this retry was in flight, and the old string
        // could be raw text the user has since masked.
        this._offlineFault = prevFault;
        this.offline = this._formatTraceOffline(prevFault);
      } else if (restorePrev) {
        this.offline = prevOffline;
      } else {
        this._offlineFault = {
          kind: "unreachable",
          invalid: Boolean(this.configError) || !parseDirectGatewayUrl(this.baseUrl).ok,
          baseUrl: this.baseUrl,
        };
        this.offline = this._formatTraceOffline(this._offlineFault);
      }
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
    }
    return Boolean(this.loaded && !this.offline);
  },

  /**
   * A fixed config.json re-targets the panel the way a gateway switch does:
   * drop the previous target's discovery state and hold the poll loops until
   * discoverGateway has answered, so they never probe an undiscovered address.
   */
  _beginRecoveryDiscovery() {
    this.discoveredBaseUrl = null;
    this.gatewayMeta = null;
    this.discoverySeq += 1;
    this.localProviderIcons = new Map();
    this.targetDiscovering = !this.explicitBaseUrl;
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
        this.resetStageTransitions();
        this.failCount = Math.max(this.failCount || 0, 1);
        this._offlineFault = { kind: "unreachable", invalid: false, baseUrl: this.baseUrl };
        this.offline = this._formatTraceOffline(this._offlineFault);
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
      const startEpoch = this.targetEpoch;
      const startApiKey = this.remote ? "" : this.gatewayApiKey;
      const startGwId = this.activeGatewayId;
      const startExecOpts = this.execOpts(timeout);
      const maybeAuth = this.prepareCurlAuthArgs(startApiKey, startGwId);
      const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
      if (this._closed || startEpoch !== this.targetEpoch) return null;
      const connTimeout = String(Math.max(1, Math.min(Number(maxTime) || 4, 5)));
      const r = await this._runGuardedExec(
        this._asyncCx,
        "curl",
        ["-g", "--proto", "=http,https", "--proto-redir", "=http,https", "-sS", ...authArgs, "--connect-timeout", connTimeout, "--max-time", String(maxTime), "--", url],
        startExecOpts,
        Math.max(Number(timeout) || 5000, (Number(maxTime) || 4) * 1000 + 2000),
        "curl json",
        "other",
        { useRace: false },
      );
      if (this._closed || startEpoch !== this.targetEpoch || r?.code !== 0 || !r?.stdout) return null;
      return JSON.parse(String(r.stdout));
    } catch (_) {
      return null;
    }
  },

  async queryModelTier(modelId, expectedEpoch = this.targetEpoch) {
    if (this._closed || this.demo || !this.cliControlState().targetOk) return "";
    const m = String(modelId || "").trim();
    if (!m || !m.includes("/") || !isSafeCliToken(m)) return "";
    try {
      const r = await this.runMagpieCli(["model", "tier", m], 8000);
      if (this._closed || this.targetEpoch !== expectedEpoch || r?.code !== 0) return "";
      const tier = parseModelTier(r.stdout || "");
      if (tier) {
        if (!this._modelTierCache) this._modelTierCache = new Map();
        this._modelTierCache.set(`${expectedEpoch}:${m}`, tier);
      }
      return tier;
    } catch (_) {
      return "";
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
    const currentFast = currentModel ? (this._modelTierCache?.get(`${this.targetEpoch}:${currentModel}`) || "") : "";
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
    const normTiers = (arr) => {
      if (!Array.isArray(arr)) return [];
      const out = [];
      const seen = new Set();
      for (const item of arr) {
        const stId = String(typeof item === "string" ? item : (item?.id || "")).trim().toLowerCase();
        const mode = (stId === "ultrafast" || stId === "ultra") ? "ultra"
          : ((stId === "priority" || stId === "fast") ? "on" : "");
        if (!mode || seen.has(mode)) continue;
        seen.add(mode);
        out.push({ id: mode, label: mode === "ultra" ? "Ultra" : "Fast", desc: String(typeof item === "object" && item ? (item.description || "") : "") });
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
      const serviceTiers = normTiers(m.service_tiers);
      const slash = id.indexOf("/");
      const fallbackLabel = slash > 0 ? shortModelName(id, id.slice(0, slash)) : id;
      models.push({
        id,
        label: m.magpie_label || m.display_name || fallbackLabel,
        efforts,
        ...(serviceTiers.length ? { serviceTiers } : {}),
      });
    }
    if (!currentModel && !currentEffort && !currentFast && !models.length) return null;
    return { currentModel, currentEffort, currentFast, models };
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

  ensureAgentSearchInput() {
    if (this._closed || checking?.()) return false;
    if (!this._agentSearchInput && typeof InputState?.new === "function") {
      try {
        const st = InputState.new({ placeholder: "Filter models…", value: "" });
        st.on("change", (_ev, cx2) => {
          if (this._closed) return;
          this._agentSearchQuery = String(st.value?.() || "");
          this.notifyRootAndStage(cx2);
        });
        this._agentSearchInput = st;
      } catch (_) {
        this._agentSearchInput = null;
      }
    }
    return Boolean(this._agentSearchInput);
  },

  async openAgentMenu(agentId, rowIndex, cx) {
    if (this._closed || !this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent) return;
    this.cancelAgentMenuPrefetch();
    const startEpoch = this.targetEpoch;
    const key = `${startEpoch}:${cliAgent}`;
    const cached = this._agentMenuCache.get(key);
    const now = Date.now();
    const isFresh = Boolean(cached && now >= cached.fetchedAt && (now - cached.fetchedAt) < AGENT_MENU_FRESH_MS);
    const gen = ++this.agentMenuGen;
    const startWriteSeq = this.agentWriteDoneSeq.get(cliAgent) || 0;
    const lookupCachedTier = (modId, mods) => {
      if (!modId) return "";
      const direct = this._modelTierCache?.get(`${startEpoch}:${modId}`);
      if (direct) return direct === "off" ? "" : direct;
      const hit = (mods || []).find((m) => m?.id && (m.id === modId || shortModelName(m.id, cliAgent, agentId) === modId));
      if (hit?.id) {
        const mapped = this._modelTierCache?.get(`${startEpoch}:${hit.id}`);
        if (mapped) return mapped === "off" ? "" : mapped;
      }
      return "";
    };
    this.gatewayMenuOpen = false;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.usagePopoverOpen = false;
    this.profileMenuOpen = false;
    this._agentSearchQuery = "";
    try { this._agentSearchInput?.blur?.(); } catch (_) {}
    try { this._agentSearchInput?.set_value?.(""); } catch (_) {}
    this.blurAndClearGatewayInputs();
    this.hoveredQuotaProv = null;
    this.hoveredAcct = null;
    this.hoveredAgent = null;
    const initModel = cached ? cached.currentModel : "";
    const initModels = cached ? cached.models : [];
    const initFast = cached ? (cached.currentFast || lookupCachedTier(initModel, initModels)) : "";
    this.agentMenu = {
      agent: agentId,
      cliAgent,
      rowIndex,
      gen,
      loading: !cached,
      busy: this.agentWrites.get(cliAgent)?.op || "",
      error: "",
      currentModel: initModel,
      currentEffort: cached ? cached.currentEffort : "",
      currentFast: initFast,
      models: initModels,
    };
    const notifyMenu = () => {
      if (this._closed) return;
      this.notifyRootAndStage(cx);
    };
    const maybeSyncModelTier = (curModel, mods) => {
      if (this._closed || !curModel || this.targetEpoch !== startEpoch || !this.cliControlState().targetOk) return;
      const activeMod = (mods || []).find((m) => m?.id === curModel || shortModelName(m?.id, cliAgent, agentId) === curModel);
      const resolvedId = activeMod?.id || (curModel.includes("/") ? curModel : "");
      if (!resolvedId || !resolvedId.includes("/") || !isSafeCliToken(resolvedId)) return;
      const cachedFast = this._modelTierCache?.get(`${startEpoch}:${resolvedId}`);
      if (!activeMod?.serviceTiers?.length && cachedFast !== "on" && cachedFast !== "ultra") return;
      void this.queryModelTier(resolvedId, startEpoch).then((liveTier) => {
        if (!liveTier || this._closed || this.targetEpoch !== startEpoch) return;
        const nextFast = liveTier === "off" ? "" : liveTier;
        const cachedEntry = this._agentMenuCache.get(key);
        if (cachedEntry && (cachedEntry.currentModel === curModel || cachedEntry.currentModel === resolvedId)) {
          cachedEntry.currentFast = nextFast;
        }
        if (this.agentMenu && this.agentMenu.gen === gen && (this.agentMenu.currentModel === curModel || this.agentMenu.currentModel === resolvedId)) {
          if (this.agentMenu.currentFast !== nextFast) {
            this.agentMenu = { ...this.agentMenu, currentFast: nextFast };
            notifyMenu();
          }
        }
      });
    };
    if ((this.agentMenu.models || []).length > 6) this.ensureAgentSearchInput();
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
    if (isFresh) {
      maybeSyncModelTier(this.agentMenu.currentModel, this.agentMenu.models);
      return;
    }
    let fastApplied = false;
    let fastSnapshot = null;
    const cliPromise = this.fetchAgentMenuData(cliAgent);
    if (!cached) {
      void this.fetchAgentMenuFast(cliAgent).then((fast) => {
        if (!fast || (!fast.currentModel && !fast.currentEffort && !fast.currentFast && !fast.models.length)) return;
        fastSnapshot = fast;
        if (this._closed || !this.agentMenu || this.agentMenu.gen !== gen) return;
        const wroteDuringLoad = (this.agentWriteDoneSeq.get(cliAgent) || 0) !== startWriteSeq;
        if (this.agentMenu.loading) {
          if (!this.cliControlState().writable || wroteDuringLoad) return;
          fastApplied = true;
          if (fast.models.length > 6) this.ensureAgentSearchInput();
          this.agentMenu = {
            ...this.agentMenu,
            loading: false,
            busy: this.agentWrites.get(cliAgent)?.op || "",
            currentModel: fast.currentModel || this.agentMenu.currentModel,
            currentEffort: fast.currentEffort || this.agentMenu.currentEffort,
            currentFast: (fast.currentFast === "off" ? "" : fast.currentFast) || this.agentMenu.currentFast || "",
            models: fast.models,
          };
          notifyMenu();
          maybeSyncModelTier(this.agentMenu.currentModel, this.agentMenu.models);
        } else {
          const tierMap = new Map();
          for (const tm of fast.models || []) {
            if (tm?.serviceTiers?.length) tierMap.set(tm.id, tm.serviceTiers);
          }
          let merged = false;
          const nextModels = (this.agentMenu.models || []).map((mod) => {
            const st = tierMap.get(mod.id);
            if (!st?.length || mod.serviceTiers?.length) return mod;
            merged = true;
            return { ...mod, serviceTiers: st };
          });
          const normFast = fast.currentFast === "off" ? "" : fast.currentFast;
          const nextFast = (!wroteDuringLoad && !this.agentMenu.currentFast && normFast) ? normFast : this.agentMenu.currentFast;
          if (merged || nextFast !== this.agentMenu.currentFast) {
            this.agentMenu = {
              ...this.agentMenu,
              ...(nextFast !== this.agentMenu.currentFast ? { currentFast: nextFast } : {}),
              ...(merged ? { models: nextModels } : {}),
            };
            const cachedEntry = this._agentMenuCache.get(key);
            if (cachedEntry && `${this.targetEpoch}:${cliAgent}` === key) {
              if (merged) cachedEntry.models = nextModels;
              if (nextFast) cachedEntry.currentFast = nextFast;
            }
            notifyMenu();
          }
          maybeSyncModelTier(this.agentMenu.currentModel, this.agentMenu.models);
        }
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
      let models = keepExistingModels ? this.agentMenu.models : fresh.models;
      const tierSrc = fastSnapshot?.models || this.agentMenu?.models || [];
      if (models.length && tierSrc.length && !keepExistingModels) {
        const tierMap = new Map();
        for (const tm of tierSrc) {
          if (tm?.serviceTiers?.length) tierMap.set(tm.id, tm.serviceTiers);
        }
        if (tierMap.size) {
          models = models.map((m) => (tierMap.has(m.id) ? { ...m, serviceTiers: tierMap.get(m.id) } : m));
        }
      }
      const curModel = wroteDuringLoad
        ? (this.agentMenu.currentModel || fresh.currentModel)
        : (fresh.currentModel || (fastApplied && fresh.statusOk === false ? this.agentMenu.currentModel : ""));
      const curEffort = wroteDuringLoad
        ? (this.agentMenu.currentEffort || fresh.currentEffort)
        : (fresh.currentEffort || (fastApplied && fresh.statusOk === false ? this.agentMenu.currentEffort : ""));
      const snapFast = fastSnapshot?.currentFast === "off" ? "" : (fastSnapshot?.currentFast || "");
      const curFast = snapFast || lookupCachedTier(curModel, models) || this.agentMenu.currentFast || "";
      if (models.length > 6) this.ensureAgentSearchInput();
      const errMsg = cached
        ? this.agentMenu.error
        : (this.agentMenu.error || ((partialFailure && fastApplied)
          ? "CLI sync unavailable; showing gateway models."
          : ((!curModel && !models.length) ? "No CLI config or models found for this agent." : "")));
      const cachedEntry = this._agentMenuCache.get(key);
      if (cachedEntry && this.targetEpoch === startEpoch) {
        cachedEntry.models = models;
        cachedEntry.currentFast = curFast;
      }
      this.agentMenu = {
        ...this.agentMenu,
        loading: false,
        busy: this.agentWrites.get(cliAgent)?.op || "",
        currentModel: curModel,
        currentEffort: curEffort,
        currentFast: curFast,
        models,
        error: errMsg,
      };
      maybeSyncModelTier(curModel, models);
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
        const knownModels = cached?.models || this.agentMenu?.models || [];
        const matchedMod = knownModels.find((m) => m?.id === resolvedModel || shortModelName(m?.id, cliAgent, agentId) === resolvedModel);
        const fullModelId = matchedMod?.id || (resolvedModel.includes("/") ? resolvedModel : modelId);
        const rawCachedTier = fullModelId ? (this._modelTierCache?.get(`${startEpoch}:${fullModelId}`) || "") : "";
        const nextFast = rawCachedTier === "off" ? "" : rawCachedTier;
        if (cached) {
          this._agentMenuCache.set(cacheKey, {
            ...cached,
            currentModel: resolvedModel,
            currentEffort: resolvedEffort || cached.currentEffort,
            currentFast: nextFast,
          });
        }
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = {
            ...this.agentMenu,
            currentModel: resolvedModel,
            currentEffort: resolvedEffort || this.agentMenu.currentEffort,
            currentFast: nextFast,
          };
        }
        if (matchedMod?.serviceTiers?.length && fullModelId.includes("/") && isSafeCliToken(fullModelId) && this.cliControlState().targetOk) {
          void this.queryModelTier(fullModelId, startEpoch).then((liveTier) => {
            if (!liveTier || this._closed || this.targetEpoch !== startEpoch) return;
            const syncedFast = liveTier === "off" ? "" : liveTier;
            const curCached = this._agentMenuCache.get(cacheKey);
            if (curCached && curCached.currentModel === resolvedModel) curCached.currentFast = syncedFast;
            if (this.agentMenu?.cliAgent === cliAgent && this.agentMenu.currentModel === resolvedModel) {
              this.agentMenu = { ...this.agentMenu, currentFast: syncedFast };
              try { cx?.notify?.(); } catch (_) {}
            }
          });
        }
        notify({ title: agentLabel(agentId), level: "success", timeout: 3500,
          body: `Model → ${this.masked ? redactDisplayText(modelId, [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote], this.gatewayApiKey || null) : modelId}` });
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

  async setAgentFast(agentId, modelId, mode, cx) {
    if (this._closed || typeof modelId !== "string" || !modelId.includes("/") || !isSafeCliToken(modelId) || !["off", "on", "ultra"].includes(mode)) return;
    if (!this.cliControlState().writable) return;
    const cliAgent = resolveCliAgent(agentId);
    if (!cliAgent || this.agentWrites.has(cliAgent)) return;
    const startEpoch = this.targetEpoch;
    const cliTier = mode === "ultra" ? "ultrafast" : (mode === "on" ? "fast" : "usual");
    const op = `fast:${mode}`;
    const seq = ++this.agentWriteSeq;
    this.agentWrites.set(cliAgent, { op, seq });
    try {
      if (this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, busy: op, error: "" };
      }
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
      const r = await this.runMagpieCli(["model", "tier", modelId, cliTier], 12000);
      if (this._closed || this.targetEpoch !== startEpoch) return;
      if (r?.code === 0) {
        this.agentWriteDoneSeq.set(cliAgent, seq);
        if (!this._modelTierCache) this._modelTierCache = new Map();
        this._modelTierCache.set(`${startEpoch}:${modelId}`, mode);
        const nextFast = mode === "off" ? "" : mode;
        const cacheKey = `${startEpoch}:${cliAgent}`;
        const cached = this._agentMenuCache.get(cacheKey);
        if (cached) {
          this._agentMenuCache.set(cacheKey, { ...cached, currentFast: nextFast });
        }
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, currentFast: nextFast };
        }
        const modeLabel = mode === "ultra" ? "Ultra" : (mode === "on" ? "Fast" : "Normal");
        notify({ title: agentLabel(agentId), level: "success", timeout: 3000, body: `Speed → ${modeLabel}` });
      } else {
        const msg = this.masked
          ? `Failed to set model speed${r?.code != null ? ` (exit ${r.code})` : ""}`
          : stripAnsi(r?.stderr || r?.stdout || "failed").trim().split(/\r?\n/).pop() || "Failed to set model speed";
        if (this.agentMenu?.cliAgent === cliAgent) {
          this.agentMenu = { ...this.agentMenu, error: msg };
        }
      }
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch && this.agentMenu?.cliAgent === cliAgent) {
        this.agentMenu = { ...this.agentMenu, error: this.masked ? "Failed to set model speed" : String(/** @type {any} */ (e)?.message || e) };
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

  async runWorkbuddyCheckin(cx) {
    if (this._closed || this.demo || this._quotaActionBusy || !this.cliControlState().writable) return false;
    const startEpoch = this.targetEpoch;
    const actionSeq = (this._quotaActionSeq = (this._quotaActionSeq || 0) + 1);
    this._quotaActionBusy = "checkin";
    try { cx?.notify?.(); } catch (_) {}
    const redactBody = (s) => redactDiagnosticText(
      String(s || ""),
      [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote],
      this.gatewayApiKey || null,
    ).slice(0, 140);
    try {
      const r = await this.runMagpieCli(["accounts", "checkin"], 15000);
      if (this._closed || this.targetEpoch !== startEpoch) return false;
      if (r?.code === 0) {
        const rawLine = stripAnsi(r?.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "WorkBuddy check-in complete";
        const body = this.masked ? "WorkBuddy check-in complete" : rawLine.slice(0, 140);
        notify({ title: "WorkBuddy", level: "success", timeout: 4000, body });
        await this.fetchQuotas?.(cx, { refresh: true }).catch(() => {});
        return true;
      }
      const rawErr = stripAnsi(r?.stderr || r?.stdout || "Check-in failed").trim().split(/\r?\n/).pop() || "Check-in failed";
      const err = this.masked
        ? (redactBody(rawErr) || `Check-in failed${r?.code != null ? ` (exit ${r.code})` : ""}`)
        : rawErr.slice(0, 140);
      notify({ title: "WorkBuddy", level: "error", timeout: 5000, body: err });
      return false;
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch) {
        const rawErr = String(/** @type {any} */ (e)?.message || e);
        const err = this.masked ? (redactBody(rawErr) || "Check-in failed") : rawErr.slice(0, 140);
        notify({ title: "WorkBuddy", level: "error", timeout: 5000, body: err });
      }
      return false;
    } finally {
      if (this._quotaActionSeq === actionSeq && this._quotaActionBusy === "checkin") {
        this._quotaActionBusy = "";
        if (!this._closed && this.targetEpoch === startEpoch) { try { cx?.notify?.(); } catch (_) {} }
      }
    }
  },

  async switchProviderAccount(provider, target = "next", cx = null) {
    if (this._closed || this.demo || this._quotaActionBusy || !this.cliControlState().writable) return false;
    const prov = String(provider || "").trim().toLowerCase();
    if (!isSafeCliToken(prov) || !isSafeCliToken(target)) return false;
    const startEpoch = this.targetEpoch;
    const actionSeq = (this._quotaActionSeq = (this._quotaActionSeq || 0) + 1);
    this._quotaActionBusy = `switch:${prov}`;
    try { cx?.notify?.(); } catch (_) {}
    try {
      const r = await this.runMagpieCli(["accounts", "switch", prov, target], 15000);
      if (this._closed || this.targetEpoch !== startEpoch) return false;
      if (r?.code === 0) {
        this._agentMenuCache?.clear();
        const line = stripAnsi(r?.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || `Switched ${prov} account`;
        notify({
          title: titleCase(prov),
          level: "success",
          timeout: 4000,
          body: this.masked ? `Switched ${prov} account` : line.slice(0, 140),
        });
        await this.fetchQuotas?.(cx, { refresh: true }).catch(() => {});
        return true;
      }
      const err = this.masked
        ? `Switch failed${r?.code != null ? ` (exit ${r.code})` : ""}`
        : (stripAnsi(r?.stderr || r?.stdout || "Switch failed").trim().split(/\r?\n/).pop() || "Switch failed");
      notify({ title: titleCase(prov), level: "error", timeout: 5000, body: err.slice(0, 140) });
      return false;
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch) {
        const err = this.masked
          ? "Switch failed"
          : String(/** @type {any} */ (e)?.message || e).slice(0, 140);
        notify({ title: titleCase(prov), level: "error", timeout: 5000, body: err });
      }
      return false;
    } finally {
      if (this._quotaActionSeq === actionSeq && this._quotaActionBusy === `switch:${prov}`) {
        this._quotaActionBusy = "";
        if (!this._closed && this.targetEpoch === startEpoch) { try { cx?.notify?.(); } catch (_) {} }
      }
    }
  },

  async fetchConcurrency(cx, { force = false } = {}) {
    if (this._closed || this.demo || this.configError || this._concurrencyUnsupported) return null;
    const startEpoch = this.targetEpoch;
    if (this._concurrencyInFlight) {
      if (!force) return this._concurrencyInFlight;
      try { await this._concurrencyInFlight; } catch (_) {}
      if (this._closed || this.demo || this.configError || this._concurrencyUnsupported || startEpoch !== this.targetEpoch || this._concurrencyInFlight) return null;
    }
    const parsedBase = parseDirectGatewayUrl(this.baseUrl);
    if (!parsedBase.ok) return null;
    const now = Date.now();
    if (!force && this._concurrencyAt && now >= this._concurrencyAt && (now - this._concurrencyAt) < 10000) return null;
    const startBaseUrl = parsedBase.baseUrl;
    const startApiKey = this.remote ? "" : this.gatewayApiKey;
    const startGwId = this.activeGatewayId;
    const startExecOpts = this.execOpts(8000);
    const p = (async () => {
      try {
        const maybeAuth = this.prepareCurlAuthArgs(startApiKey, startGwId);
        const authArgs = Array.isArray(maybeAuth) ? maybeAuth : await maybeAuth;
        if (this._closed || startEpoch !== this.targetEpoch) return null;
        const url = `${startBaseUrl}/v1/magpie/concurrency`;
        const r = await this._runGuardedExec(
          cx,
          "curl",
          ["-g", "--proto", "=http,https", "--proto-redir", "=http,https", "-sS", ...authArgs, "--connect-timeout", "3", "--max-time", "5", "-w", `${CURL_STATUS_MARKER}%{http_code}`, "--", url],
          startExecOpts,
          10000,
          "concurrency fetch",
          "other",
        );
        if (this._closed || startEpoch !== this.targetEpoch) return null;
        const d = parseCurlJsonResponse(r);
        this._concurrencyAt = Date.now();
        const prevA = this._concurrency?.active || 0;
        const prevW = this._concurrency?.waiting || 0;
        const prevT = this._concurrency?.tools || 0;
        const countField = (v) => Array.isArray(v) ? v.length : (Number.isFinite(v) ? Math.max(0, Math.round(v)) : null);
        const rawRequests = countField(d?.requests);
        const rawActive = countField(d?.active);
        const active = rawActive != null ? rawActive : (rawRequests != null ? rawRequests : 0);
        const waiting = countField(d?.waiting) ?? 0;
        const tools = countField(d?.tools) ?? 0;
        const requests = rawRequests != null ? rawRequests : active;
        this._concurrency = { active, waiting, tools, requests };
        if ((active !== prevA || waiting !== prevW || tools !== prevT) && this.isPanelVisible?.()) {
          this.notifyRoot?.(cx);
        }
        return this._concurrency;
      } catch (err) {
        if (startEpoch === this.targetEpoch) {
          this._concurrencyAt = Date.now();
          const st = Number(/** @type {any} */ (err)?.httpStatus);
          if ([404, 405, 501].includes(st)) this._concurrencyUnsupported = true;
        }
        return null;
      } finally {
        if (this._concurrencyInFlight === p) this._concurrencyInFlight = null;
      }
    })();
    this._concurrencyInFlight = p;
    return p;
  },

  async fetchProfiles(cx) {
    if (this._closed || this.demo || !this.cliControlState().writable) return [];
    const startEpoch = this.targetEpoch;
    const fetchSeq = (this._profilesFetchSeq = (this._profilesFetchSeq || 0) + 1);
    this.profileMenuLoading = true;
    this.profileMenuError = "";
    try { cx?.notify?.(); } catch (_) {}
    try {
      const r = await this.runMagpieCli(["profiles"], 10000);
      if (this._closed || this.targetEpoch !== startEpoch || this._profilesFetchSeq !== fetchSeq) return [];
      if (r?.code !== 0) {
        this.profiles = [];
        this.profileMenuError = this.masked
          ? `Failed to list profiles${r?.code != null ? ` (exit ${r.code})` : ""}`
          : (stripAnsi(r?.stderr || r?.stdout || "Failed to list profiles").trim().split(/\r?\n/).pop() || "Failed to list profiles");
        return [];
      }
      this.profiles = parseMagpieProfiles(r?.stdout || "");
      return this.profiles;
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch && this._profilesFetchSeq === fetchSeq) {
        this.profiles = [];
        this.profileMenuError = this.masked ? "Failed to list profiles" : String(/** @type {any} */ (e)?.message || e).slice(0, 140);
      }
      return [];
    } finally {
      if (this.targetEpoch === startEpoch && this._profilesFetchSeq === fetchSeq) {
        this.profileMenuLoading = false;
        if (!this._closed) { try { cx?.notify?.(); } catch (_) {} }
      }
    }
  },

  openProfileMenu(cx) {
    if (this._closed || this.demo || !this.cliControlState().writable) return;
    this.gatewayMenuOpen = false;
    this.addGatewayOpen = false;
    this.addGatewayError = "";
    this.blurAndClearGatewayInputs();
    this.agentMenuGen += 1;
    this.agentMenu = null;
    this.usagePopoverOpen = false;
    this.hoveredQuotaProv = null;
    this.hoveredAcct = null;
    this.hoveredAgent = null;
    this.profileMenuOpen = true;
    this.profileMenuError = "";
    try { this._menuFocus?.focus?.(); } catch (_) {}
    if (typeof cx?.timer?.after === "function") {
      const focusPop = () => {
        if (this._closed || !this.profileMenuOpen) return;
        try { this._menuFocus?.focus?.(); } catch (_) {}
      };
      try { cx.timer.after(0, focusPop, { owner: this }); } catch (_) {
        try { cx.timer.after(0, focusPop); } catch (_) {}
      }
    }
    this.spawnAction(cx, (/** @type {any} */ cx3) => this.fetchProfiles(cx3));
    try { cx?.notify?.(); } catch (_) {}
  },

  async applyProfile(name, cx) {
    if (this._closed || this.demo || this.profileMenuBusy || !isSafeCliToken(name) || !this.cliControlState().writable) return false;
    const startEpoch = this.targetEpoch;
    const actionSeq = (this._profileActionSeq = (this._profileActionSeq || 0) + 1);
    this.profileMenuBusy = name;
    this.profileMenuError = "";
    try { cx?.notify?.(); } catch (_) {}
    try {
      const r = await this.runMagpieCli(["use", name], 15000);
      if (this._closed || this.targetEpoch !== startEpoch) return false;
      if (r?.code === 0) {
        this._agentMenuCache?.clear();
        this._modelTierCache?.clear();
        this.resetUsage?.();
        this._quotaHistoryAt = 0;
        this.profiles = (this.profiles || []).map((p) => ({ ...p, active: p?.name === name }));
        this.profileMenuOpen = false;
        notify({ title: "Magpie Profile", level: "success", timeout: 3500, body: this.masked ? "Profile switched" : `Switched → ${name}` });
        await this.refreshAll?.(cx).catch(() => {});
        return true;
      }
      this.profileMenuError = this.masked
        ? `Failed to apply profile${r?.code != null ? ` (exit ${r.code})` : ""}`
        : (stripAnsi(r?.stderr || r?.stdout || "Failed to apply profile").trim().split(/\r?\n/).pop() || "Failed to apply profile");
      return false;
    } catch (e) {
      if (!this._closed && this.targetEpoch === startEpoch) {
        this.profileMenuError = this.masked
          ? "Failed to apply profile"
          : String(/** @type {any} */ (e)?.message || e).slice(0, 140);
      }
      return false;
    } finally {
      if (this._profileActionSeq === actionSeq && this.profileMenuBusy === name) {
        this.profileMenuBusy = "";
        if (!this._closed && this.targetEpoch === startEpoch) { try { cx?.notify?.(); } catch (_) {} }
      }
    }
  },
};
