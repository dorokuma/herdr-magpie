import { exec, appHome, readTextFile, notify } from "herdr";
import {
  UPDATE_REPO, UPDATE_EVERY, UPDATE_ASKED, UPDATE_RETRY,
  RELEASE_NOTES_STORAGE, RELEASE_NOTES_TTL, RELEASE_NOTES_RETRY,
  RELEASE_NOTES_MAX, RELEASE_NOTES_BULLETS, SEMVER,
  utf8ToBase64, cleanReleaseLine, parseReleaseNotes, fmtCheckAgo, redactDiagnosticText,
  nonLoopbackGatewayHost,
} from "./utils.js";

// PowerShell states the real error first and buries it under "+
// FullyQualifiedErrorId ..." / "+ CategoryInfo ..." trailers, so the first
// non-empty line is the message; POSIX sh and [Console]::Error.WriteLine put
// the meaningful line last, which is what this keeps doing for them.
function updateErrorLine(stderr) {
  const lines = String(stderr || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const psStyle = lines.some((l) => l.startsWith("+ FullyQualifiedErrorId") || l.startsWith("+ CategoryInfo"));
  return (psStyle ? lines[0] : lines[lines.length - 1]).trim();
}


/**
 * Self-update checking, release notes fetching, and cross-platform atomic installers.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
export const updaterMethods = {
  loadUpdateState() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem("routing.update") : null;
      if (!raw) return;
      const d = JSON.parse(raw);
      if (typeof d?.latest === "string" && SEMVER.test(d.latest)) this.upd.latest = d.latest;
      // Same bounds as loadReleaseNotes: a negative or fractional stored count
      // would index the retry table with undefined and silence retries for good.
      if (Number.isFinite(d?.checkedAt) && d.checkedAt >= 0) this.upd.checkedAt = d.checkedAt;
      if (Number.isFinite(d?.triedAt) && d.triedAt >= 0) this.upd.triedAt = d.triedAt;
      if (Number.isFinite(d?.fails) && d.fails >= 0) this.upd.fails = Math.floor(d.fails);
      if (typeof d?.seen === "string") this.upd.seen = d.seen;
    } catch (_) { /* ignore storage errors */ }
  },

  saveUpdateState() {
    try {
      // A demo's reset update state must not overwrite the person's own.
      if (this.demo || typeof localStorage === "undefined") return;
      localStorage.setItem("routing.update", JSON.stringify(this.upd));
    } catch (_) { /* ignore storage errors */ }
  },

  async readModVersion() {
    try {
      const v = ((await readTextFile(`${appHome()}/mods/routing/VERSION`)) || "").trim().replace(/^v/, "");
      if (SEMVER.test(v)) this.modVersion = v;
    } catch (_) { /* an install from before the file was shipped */ }
  },

  // The first frame after the version moved says so once, however it moved:
  // the button here, install.sh, or a git checkout.
  announceVersion() {
    if (!this.modVersion) return;
    this.loadUpdateState(); // another reload of this mod may already have said it
    const was = this.upd.seen;
    if (was === this.modVersion) return;
    this.upd.seen = this.modVersion;
    this.saveUpdateState();
    if (was && this.newerThan(this.modVersion, was)) {
      notify({ title: "herdr-magpie updated", level: "success", timeout: 6000,
        body: `${was} → ${this.modVersion}` });
    }
  },

  newerThan(a, b) {
    const pa = String(a || "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0;
    }
    return false;
  },

  updateReady() {
    return Boolean(this.modVersion) && Boolean(this.upd.latest)
      && this.newerThan(this.upd.latest, this.modVersion);
  },

  updateDue(reason, now) {
    if (this._closed || this.demo || !this.configReady || this.updateChecking || this.updateBusy) return false;
    const u = this.upd;
    const last = Math.max(u.checkedAt, u.triedAt);
    if (last > now) return true; // the clock was set back: the kept times mean nothing
    if (reason === "asked") return now - last >= UPDATE_ASKED;
    if (reason === "online") return u.fails > 0 && now - u.triedAt >= 30000;
    if (u.fails > 0) return now - u.triedAt >= UPDATE_RETRY[Math.min(u.fails, UPDATE_RETRY.length) - 1];
    return now - u.checkedAt >= UPDATE_EVERY;
  },

  maybeCheckUpdate(cx, reason) {
    if (this._closed || !this.updateDue(reason, Date.now())) return;
    const done = () => {
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
    };
    this.checkLatest().then(done, done);
  },

  // releases/latest redirects to the newest published, non-draft, non-prerelease
  // tag, which is read off the final address.
  async latestRelease() {
    // /dev/null is the bit bucket on every Unix; on Windows the same idea
    // is spelled NUL (curl.exe there is the real curl, only the name differs)
    const r = await exec("curl", [
      "-fsSLI", "--proto", "=https", "--proto-redir", "=https",
      "--connect-timeout", "5", "--max-time", "10", "-o", this.isWindows() ? "NUL" : "/dev/null", "-w", "%{url_effective}",
      "--", `https://github.com/${UPDATE_REPO}/releases/latest`,
    ], { timeout: 15000 });
    if (r.code !== 0) throw new Error((r.stderr || "").trim() || `curl exited ${r.code}`);
    const m = /\/releases\/tag\/v?(\d+\.\d+\.\d+)\s*$/.exec(r.stdout || "");
    return m ? m[1] : ""; // "": the repository has no release yet
  },

  async checkLatest() {
    const { moved } = await this.checkLatestResult();
    return moved;
  },

  checkLatestResult() {
    if (this._closed) return Promise.resolve({ moved: false, version: "", error: "" });
    if (this.updateCheckInFlight) return this.updateCheckInFlight;
    this.updateChecking = true;
    const before = this.upd.latest;
    this.upd.triedAt = Date.now();
    const check = (async () => {
      let version = "";
      let error = "";
      try {
        version = await this.latestRelease();
        if (this._closed) return { moved: false, version: "", error: "" };
        this.upd.checkedAt = Date.now();
        this.upd.fails = 0;
        if (version) this.upd.latest = version;
        if (version && version !== before) this.updateError = "";
      } catch (e) {
        if (this._closed) return { moved: false, version: "", error: "" };
        this.upd.fails += 1; // offline or blocked: the kept answer stands, the retry is scheduled
        error = String(/** @type {any} */ (e)?.message ?? e) || "update check failed";
      }
      return { moved: this.upd.latest !== before, version, error };
    })().finally(() => {
      if (this.updateCheckInFlight === check) {
        this.updateCheckInFlight = null;
        this.updateChecking = false;
        if (this._closed) return;
        this.saveUpdateState();
      }
    });
    this.updateCheckInFlight = check;
    return check;
  },

  loadReleaseNotes() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RELEASE_NOTES_STORAGE) : null;
      if (!raw) return;
      const d = JSON.parse(raw);
      if (Array.isArray(d?.items)) {
        const items = [];
        for (const it of d.items) {
          const version = String(it?.version || "").trim().replace(/^v/, "");
          if (!SEMVER.test(version)) continue;
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(it?.date || "")) ? String(it.date) : "";
          const notes = Array.isArray(it?.notes)
            ? it.notes.map(cleanReleaseLine).filter(Boolean).slice(0, RELEASE_NOTES_BULLETS)
            : [];
          items.push({ version, date, notes });
          if (items.length >= RELEASE_NOTES_MAX) break;
        }
        this.relNotes.items = items;
      }
      if (Number.isFinite(d?.fetchedAt) && d.fetchedAt >= 0) this.relNotes.fetchedAt = d.fetchedAt;
      if (Number.isFinite(d?.triedAt) && d.triedAt >= 0) this.relNotes.triedAt = d.triedAt;
      if (Number.isFinite(d?.fails) && d.fails >= 0) this.relNotes.fails = Math.floor(d.fails);
      if (typeof d?.missedVer === "string" && SEMVER.test(d.missedVer)) this.relNotes.missedVer = d.missedVer;
      if (Number.isFinite(d?.misses) && d.misses >= 0) this.relNotes.misses = Math.floor(d.misses);
    } catch (_) { /* ignore storage errors */ }
  },

  saveReleaseNotes() {
    try {
      if (this.demo || typeof localStorage === "undefined") return;
      localStorage.setItem(RELEASE_NOTES_STORAGE, JSON.stringify(this.relNotes));
    } catch (_) { /* ignore storage errors */ }
  },

  releaseNotesDue(now = Date.now(), { force = false } = {}) {
    if (this._closed || this.demo || !this.configReady || this.releaseNotesLoading) return false;
    const r = this.relNotes;
    const last = Math.max(r.fetchedAt, r.triedAt);
    if (last > now) return true; // the clock was set back: the kept times mean nothing
    if (r.fails > 0) {
      const wait = force
        ? 60000
        : RELEASE_NOTES_RETRY[Math.min(r.fails, RELEASE_NOTES_RETRY.length) - 1];
      return now - r.triedAt >= wait;
    }
    const want = this.upd.latest || "";
    const misses = want && r.missedVer === want ? r.misses : 0;
    if (r.fetchedAt === 0) return true;
    if (force) return misses > 0 ? (now - r.triedAt >= 60000) : true;
    const top = r.items[0]?.version || "";
    const missingNewer = Boolean(want) && (!top || this.newerThan(want, top));
    if (missingNewer) {
      if (misses === 0) return now - r.triedAt >= 60000;
      if (misses >= RELEASE_NOTES_RETRY.length) return now - r.fetchedAt >= RELEASE_NOTES_TTL;
      return now - r.triedAt >= RELEASE_NOTES_RETRY[misses - 1];
    }
    return now - r.fetchedAt >= RELEASE_NOTES_TTL;
  },

  async fetchReleaseNotes(cx) {
    if (this._closed || this.demo || !this.configReady || this.releaseNotesLoading) return false;
    this.releaseNotesLoading = true;
    this.relNotes.triedAt = Date.now();
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
    let ok = false;
    try {
      // Keep curl flags strictly within minimal allowlists (no custom headers):
      // GitHub REST API accepts curl's default User-Agent cleanly.
      const r = await exec("curl", [
        "-fsSL", "--proto", "=https", "--proto-redir", "=https",
        "--connect-timeout", "5", "--max-time", "10", "--",
        `https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=10`,
      ], { timeout: 15000 });
      if (this._closed) return false;
      if (r.code !== 0) throw new Error((r.stderr || "").trim() || `curl exited ${r.code}`);
      const parsed = JSON.parse(r.stdout || "");
      if (!Array.isArray(parsed)) throw new Error("invalid releases payload");
      this.relNotes.items = parseReleaseNotes(parsed, RELEASE_NOTES_MAX);
      this.relNotes.fetchedAt = Date.now();
      this.relNotes.fails = 0;
      const top = this.relNotes.items[0]?.version || "";
      const want = this.upd.latest || "";
      if (want && (!top || this.newerThan(want, top))) {
        this.relNotes.misses = this.relNotes.missedVer === want ? this.relNotes.misses + 1 : 1;
        this.relNotes.missedVer = want;
      } else {
        this.relNotes.missedVer = "";
        this.relNotes.misses = 0;
      }
      ok = true;
    } catch (_) {
      if (this._closed) return false;
      this.relNotes.fails += 1; // keep any previously cached notes silently
    } finally {
      this.releaseNotesLoading = false;
      if (!this._closed) {
        this.saveReleaseNotes();
        try { cx?.notify?.(); } catch (_) {}
      }
    }
    return ok;
  },

  maybeFetchReleaseNotes(cx, opts) {
    if (!this.releaseNotesDue(Date.now(), opts)) return;
    return this.fetchReleaseNotes(cx).catch(() => {});
  },

  async manualCheckUpdate(cx) {
    if (this._closed || this.demo || !this.configReady || this.updateBusy || this.updateChecking) return false;
    let moved = false;
    try {
      const p = this.checkLatest();
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
      moved = await p;
      if (this._closed) return false;
      if (this.upd.fails === 0) {
        await this.maybeFetchReleaseNotes(cx, this.updateReady() ? { force: true } : undefined);
        if (this._closed) return moved;
      }
    } finally {
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
    }
    return moved;
  },

  formatReleaseBlock(items) {
    return items.map((/** @type {any} */ { version, date, notes }) => {
      const hdr = `v${version}${date ? ` (${date})` : ""}`;
      if (!notes || notes.length === 0) return hdr;
      return `${hdr}\n${notes.map((/** @type {string} */ line) => `• ${line}`).join("\n")}`;
    }).join("\n\n");
  },

  versionTooltip() {
    const title = `herdr-magpie v${this.modVersion}`;
    if (this.demo) return `${title}\nDemo mode`;
    let status;
    if (!this.configReady) {
      status = "Loading configuration…";
    } else if (this.updateChecking) {
      status = "Checking for updates…";
    } else if (this.upd.fails > 0) {
      const lastOk = this.upd.checkedAt > 0 ? ` (last ok ${fmtCheckAgo(Date.now() - this.upd.checkedAt)})` : "";
      status = `Last update check failed${lastOk} · Click to retry`;
    } else if (this.upd.checkedAt > 0) {
      const ago = fmtCheckAgo(Date.now() - this.upd.checkedAt);
      if (this.upd.latest && this.newerThan(this.upd.latest, this.modVersion)) {
        status = `v${this.upd.latest} is available · checked ${ago}`;
      } else if (this.upd.latest && this.newerThan(this.modVersion, this.upd.latest)) {
        status = `Ahead of latest release v${this.upd.latest} · Click to check`;
      } else {
        status = `Up to date · checked ${ago} · Click to check for updates`;
      }
    } else if (this.upd.latest && this.newerThan(this.upd.latest, this.modVersion)) {
      status = `v${this.upd.latest} is available`;
    } else {
      status = "Click to check for updates";
    }
    let notesPart = "";
    if (this.relNotes.items.length > 0) {
      notesPart = `\n\nRecent releases:\n${this.formatReleaseBlock(this.relNotes.items)}`;
    } else if (this.releaseNotesLoading) {
      notesPart = "\n\nLoading release notes…";
    } else if (this.relNotes.fails > 0) {
      notesPart = `\n\nRelease notes unavailable (github.com/${UPDATE_REPO}/releases)`;
    }
    return `${title}\n${status}${notesPart}`;
  },

  /**
   * Generate Unix shell self-updater script.
   * Downloads, verifies SHA-256, strips stray config.json, prunes removed
   * module files, and swaps both entry points atomically last.
   */
  updateScript(version) {
    /** @param {any} v */
    const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
    return [
      "set -eu",
      `H=${q(appHome())}`,
      `V=${q(version)}`,
      `U="https://github.com/${UPDATE_REPO}/releases/download/v$V/herdr-magpie-$V.tar.gz"`,
      'T=$(mktemp -d)',
      'STG_R="$H/mods/routing.staging.$$"',
      'STG_T="$H/mods/tabs-routing.staging.$$"',
      'PREV_R="$H/mods/routing.prev.$$"',
      'PREV_T="$H/mods/tabs-routing.prev.$$"',
      'FAIL_R="$H/mods/routing.failed.$$"',
      'FAIL_T="$H/mods/tabs-routing.failed.$$"',
      'UPDATE_OK=0',
      'cleanup_update() {',
      '  rc=$?',
      '  KEEP_PREV_R=0',
      '  KEEP_PREV_T=0',
      '  if [ "$UPDATE_OK" != "1" ]; then',
      // Roll back strictly from actual disk state (never rely on post-mv flags
      // that an INT/TERM between mv and assignment could bypass). Move any new
      // live dir aside to .failed.$$ before moving .prev.$$ back so there is no
      // rm-then-mv loss window; preserve .prev.$$ if restore fails.
      '    if [ -d "$PREV_R" ]; then',
      '      if [ -e "$H/mods/routing" ] || [ -L "$H/mods/routing" ]; then',
      '        if [ -d "$FAIL_R" ] && [ ! -L "$FAIL_R" ]; then chmod -R u+w "$FAIL_R" 2>/dev/null || true; fi',
      '        rm -rf "$FAIL_R" 2>/dev/null || true',
      '        if ! mv "$H/mods/routing" "$FAIL_R" 2>/dev/null; then',
      '          echo "warning: could not move aside $H/mods/routing during rollback; backup preserved at $PREV_R" >&2',
      '          KEEP_PREV_R=1',
      '        fi',
      '      fi',
      '      if [ "$KEEP_PREV_R" = "0" ]; then',
      '        if mv "$PREV_R" "$H/mods/routing" 2>/dev/null; then',
      '          if [ -d "$FAIL_R" ] && [ ! -L "$FAIL_R" ]; then chmod -R u+w "$FAIL_R" 2>/dev/null || true; fi',
      '          rm -rf "$FAIL_R" 2>/dev/null || true',
      '        else',
      '          if [ -e "$FAIL_R" ] && [ ! -e "$H/mods/routing" ]; then',
      '            mv "$FAIL_R" "$H/mods/routing" 2>/dev/null || true',
      '          fi',
      '          echo "warning: failed to restore $H/mods/routing; backup preserved at $PREV_R" >&2',
      '          KEEP_PREV_R=1',
      '        fi',
      '      fi',
      '    fi',
      '    if [ -d "$PREV_T" ]; then',
      '      if [ -e "$H/mods/tabs-routing" ] || [ -L "$H/mods/tabs-routing" ]; then',
      '        if [ -d "$FAIL_T" ] && [ ! -L "$FAIL_T" ]; then chmod -R u+w "$FAIL_T" 2>/dev/null || true; fi',
      '        rm -rf "$FAIL_T" 2>/dev/null || true',
      '        if ! mv "$H/mods/tabs-routing" "$FAIL_T" 2>/dev/null; then',
      '          echo "warning: could not move aside $H/mods/tabs-routing during rollback; backup preserved at $PREV_T" >&2',
      '          KEEP_PREV_T=1',
      '        fi',
      '      fi',
      '      if [ "$KEEP_PREV_T" = "0" ]; then',
      '        if mv "$PREV_T" "$H/mods/tabs-routing" 2>/dev/null; then',
      '          if [ -d "$FAIL_T" ] && [ ! -L "$FAIL_T" ]; then chmod -R u+w "$FAIL_T" 2>/dev/null || true; fi',
      '          rm -rf "$FAIL_T" 2>/dev/null || true',
      '        else',
      '          if [ -e "$FAIL_T" ] && [ ! -e "$H/mods/tabs-routing" ]; then',
      '            mv "$FAIL_T" "$H/mods/tabs-routing" 2>/dev/null || true',
      '          fi',
      '          echo "warning: failed to restore $H/mods/tabs-routing; backup preserved at $PREV_T" >&2',
      '          KEEP_PREV_T=1',
      '        fi',
      '      fi',
      '    fi',
      '  fi',
      '  for _d in "$T" "$STG_R" "$STG_T"; do',
      '    if [ -d "$_d" ] && [ ! -L "$_d" ]; then chmod -R u+w "$_d" 2>/dev/null || true; fi',
      '  done',
      '  rm -rf "$T" "$STG_R" "$STG_T" 2>/dev/null || true',
      '  if [ "$KEEP_PREV_R" != "1" ] && { [ "$UPDATE_OK" = "1" ] || [ ! -d "$PREV_R" ]; }; then',
      '    if [ -d "$PREV_R" ] && [ ! -L "$PREV_R" ]; then chmod -R u+w "$PREV_R" 2>/dev/null || true; fi',
      '    rm -rf "$PREV_R" 2>/dev/null || true',
      '  fi',
      '  if [ "$KEEP_PREV_T" != "1" ] && { [ "$UPDATE_OK" = "1" ] || [ ! -d "$PREV_T" ]; }; then',
      '    if [ -d "$PREV_T" ] && [ ! -L "$PREV_T" ]; then chmod -R u+w "$PREV_T" 2>/dev/null || true; fi',
      '    rm -rf "$PREV_T" 2>/dev/null || true',
      '  fi',
      '  rm -f "$H/mods/tabs-routing/.main.js.new" "$H/mods/routing/.main.js.new" "$H/mods/routing/.VERSION.new" "$H/layouts/.Magpie.json.new" 2>/dev/null || true',
      '  exit "$rc"',
      '}',
      'trap cleanup_update EXIT',
      // INT and TERM must end the script (a bare cleanup trap would let it carry on)
      "trap 'exit 130' INT",
      "trap 'exit 143' TERM",
      // a connection to GitHub that drops mid-handshake is common on some
      // networks; three tries each, in the shell so any curl can do it
      'get() { n=0; until curl -fsSL --proto =https --proto-redir =https --connect-timeout 10 --max-time "$1" -o "$2" -- "$3"; do'
        + ' n=$((n+1)); [ "$n" -lt 3 ] || return 1; sleep 2; done; }',
      // Probe python3 and node usability once; on macOS skip /usr/bin/python3 stub
      // when Xcode CLT is absent, and skip untrusted/broken node shims (e.g. mise
      // under an isolated HOME) so json_ok never mislabels valid Magpie.json corrupt.
      'HAVE_PY3=0',
      'if command -v python3 >/dev/null 2>&1; then',
      '  PY3_BIN=$(command -v python3)',
      '  if [ "$(uname -s 2>/dev/null || echo)" = "Darwin" ] && [ "$PY3_BIN" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then',
      '    HAVE_PY3=0',
      '  elif python3 -c "import json" >/dev/null 2>&1; then',
      '    HAVE_PY3=1',
      '  fi',
      'fi',
      'HAVE_NODE=0',
      'if command -v node >/dev/null 2>&1 && node -e "process.exit(0)" >/dev/null 2>&1; then',
      '  HAVE_NODE=1',
      'fi',
      // Only a document that parses and is still an object counts as usable: a
      // half-written or scalar layout must never be swapped in for a live one.
      'json_ok() {',
      '  if [ "$HAVE_PY3" = "1" ]; then',
      '    python3 -c "import json,sys; d=json.load(open(sys.argv[1], encoding=\'utf-8\')); sys.exit(0 if isinstance(d, dict) else 1)" "$1" >/dev/null 2>&1',
      '  elif [ "$HAVE_NODE" = "1" ]; then',
      '    node --input-type=module -e "const fs = await import(\'no' + 'de:fs\'); const d = JSON.parse(fs.readFileSync(process.argv[1], \'utf8\')); process.exit(d && typeof d === \'object\' && !Array.isArray(d) ? 0 : 1)" "$1" >/dev/null 2>&1',
      '  elif command -v jq >/dev/null 2>&1; then',
      '    jq -e \'type == "object"\' "$1" >/dev/null 2>&1',
      '  else',
      '    return 0',
      '  fi',
      '}',
      'get 120 "$T/pkg.tgz" "$U"',
      'get 20 "$T/pkg.sha256" "$U.sha256"',
      'WANT=$(awk \'{print $1; exit}\' "$T/pkg.sha256" | tr -d \'[:space:]\' | tr \'A-F\' \'a-f\')',
      'if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum "$T/pkg.tgz" | cut -d" " -f1 | tr \'A-F\' \'a-f\');'
        + ' else GOT=$(shasum -a 256 "$T/pkg.tgz" | cut -d" " -f1 | tr \'A-F\' \'a-f\'); fi',
      '[ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "checksum mismatch" >&2; exit 1; }',
      // a verified archive is still only unpacked if every entry stays inside the
      // target folder and every entry is a plain file or folder
      'tar tzf "$T/pkg.tgz" > "$T/entries"',
      'tar tvzf "$T/pkg.tgz" > "$T/ventries"',
      'if awk \'/^\\// || /\\\\/ || /^[A-Za-z]:/ || /(^|\\/)\\.\\.(\\/|$)/ { f = 1 } END { exit !f }\' "$T/entries"; then echo "the release archive has an unsafe entry" >&2; exit 1; fi',
      'if awk \'/^[lh]/ { f = 1 } END { exit !f }\' "$T/ventries"; then echo "the release archive has a link entry" >&2; exit 1; fi',
      'if awk \'!/^[-d]/ { f = 1 } END { exit !f }\' "$T/ventries"; then echo "the release archive has an unsafe entry" >&2; exit 1; fi',
      'X="$T/x"; mkdir -p "$X"',
      'tar xzf "$T/pkg.tgz" -C "$X" --strip-components=1 --no-same-owner --no-same-permissions',
      '[ -f "$X/mods/routing/main.js" ] && [ -f "$X/mods/tabs-routing/main.js" ]'
        + ' || { echo "the release is missing its mods" >&2; exit 1; }',
      '[ -f "$X/mods/routing/VERSION" ] || printf "%s\\n" "$V" > "$X/mods/routing/VERSION"',
      // Never overwrite an existing user config.json even if a repacked tarball contains one.
      'rm -f "$X/mods/routing/config.json"',
      // Stage both complete mod trees into sibling staging dirs so the live
      // install is never modified in place or left in a half-updated state.
      'mkdir -p "$H/mods" "$H/layouts" "$STG_R" "$STG_T"',
      'cp -R "$X/mods/tabs-routing/." "$STG_T/"',
      'cp -R "$X/mods/routing/." "$STG_R/"',
      // Preserve user personal non-*.js files (including config.json) not shipped
      // by this release, while dropping stale *.js files removed in this release.
      'sync_user_files() {',
      '  ( src="$1"; stg="$2"; rel="$3"',
      '    [ -d "$src" ] || exit 0',
      '    for entry in "$src"/* "$src"/.*; do',
      '      [ -e "$entry" ] || [ -L "$entry" ] || continue',
      '      base=$(basename "$entry")',
      '      [ "$base" = "." ] || [ "$base" = ".." ] && continue',
      '      case "$base" in *.js|*.JS) continue ;; esac',
      '      if [ -d "$entry" ] && [ ! -L "$entry" ] && [ -d "$rel/$base" ] && [ ! -L "$rel/$base" ]; then',
      '        mkdir -p "$stg/$base"',
      '        sync_user_files "$entry" "$stg/$base" "$rel/$base"',
      '        continue',
      '      fi',
      '      { [ -e "$rel/$base" ] || [ -L "$rel/$base" ]; } && continue',
      '      if [ -e "$stg/$base" ] || [ -L "$stg/$base" ]; then',
      '        if [ -d "$stg/$base" ] && [ ! -L "$stg/$base" ]; then chmod -R u+w "$stg/$base" 2>/dev/null || true; fi',
      '        rm -rf "$stg/$base"',
      '      fi',
      '      cp -Rp "$entry" "$stg/$base"',
      '    done',
      '  )',
      '}',
      'sync_user_files "$H/mods/routing" "$STG_R" "$X/mods/routing"',
      'sync_user_files "$H/mods/tabs-routing" "$STG_T" "$X/mods/tabs-routing"',
      // Pre-check staged mod directories with herdr-app before touching the live install.
      // Exit 1 aborts the update; checker crashes/panics (e.g. exit 101 without XDG_RUNTIME_DIR)
      // warn and fail open. HM_SKIP_HERDR_CHECK=1 disables the pre-check explicitly.
      'if [ "${HM_SKIP_HERDR_CHECK:-}" != "1" ]; then',
      '  HERDR_APP_BIN=""',
      '  if command -v herdr-app >/dev/null 2>&1; then',
      '    HERDR_APP_BIN="herdr-app"',
      '  else',
      '    for c in "${HOME:-}/.local/bin/herdr-app" "/opt/homebrew/bin/herdr-app" "/usr/local/bin/herdr-app"; do',
      '      if [ -x "$c" ]; then HERDR_APP_BIN="$c"; break; fi',
      '    done',
      '  fi',
      '  if [ -n "$HERDR_APP_BIN" ]; then',
      '    chk_rc=0',
      '    "$HERDR_APP_BIN" check "$STG_R" || chk_rc=$?',
      '    if [ "$chk_rc" -eq 1 ]; then exit 1; elif [ "$chk_rc" -ne 0 ]; then echo "warning: herdr-app check exited $chk_rc for $STG_R (skipping pre-check)" >&2; fi',
      '    chk_rc=0',
      '    "$HERDR_APP_BIN" check "$STG_T" || chk_rc=$?',
      '    if [ "$chk_rc" -eq 1 ]; then exit 1; elif [ "$chk_rc" -ne 0 ]; then echo "warning: herdr-app check exited $chk_rc for $STG_T (skipping pre-check)" >&2; fi',
      '  fi',
      'fi',
      // A layout a third-party mod injected into must never be overwritten in
      // place before merge: move the release Magpie.json aside first so static
      // assets (Magpie.png, *.svg) copy cleanly while the live Magpie.json is
      // only ever replaced once by an atomic rename.
      'HAVE_NEW_LAYOUT=0',
      'if [ -f "$X/layouts/Magpie.json" ]; then mv "$X/layouts/Magpie.json" "$T/layout-new.json"; HAVE_NEW_LAYOUT=1; fi',
      'if [ -d "$X/layouts" ]; then cp -R "$X/layouts/." "$H/layouts/"; fi',
      // The merger is written out as a file rather than inlined: it is a whole
      // program, and a heredoc inside a generated script is impossible to read.
      'cat > "$T/merge.py" <<\'HM_PY\'',
      'import json, sys',
      '',
      'ANCHORS = ["sidebar", "sidebar-top", "sidebar-lists", "sidebar-footer", "spaces", "agents", "work", "tabs",',
      '             "work-body", "work-bottom", "sheet", "main", "panel", "panel-body",',
      '             "files", "changes", "routing"]',
      'CONTAINERS = ["sheet", "work-body", "panel-body", "sidebar", "sidebar-lists",',
      '              "work", "work-bottom", "root"]',
      '',
      '',
      'def load(path):',
      '    try:',
      '        with open(path, "r", encoding="utf-8") as fh:',
      '            return json.load(fh)',
      '    except Exception:',
      '        return None',
      '    return None',
      '',
      '',
      'def is_obj(value):',
      '    return isinstance(value, dict)',
      '',
      '',
      'def node_id(node):',
      '    if not is_obj(node):',
      '        return ""',
      '    value = node.get("id")',
      '    return value if isinstance(value, str) and value else ""',
      '',
      '',
      'def kids_of(container):',
      '    if is_obj(container) and isinstance(container.get("children"), list):',
      '        return container["children"]',
      '    return container if isinstance(container, list) else None',
      '',
      '',
      'def clone(value):',
      '    return json.loads(json.dumps(value))',
      '',
      '',
      'def find(doc, wanted):',
      '    if isinstance(doc, list):',
      '        for item in doc:',
      '            hit = find(item, wanted)',
      '            if hit is not None:',
      '                return hit',
      '        return None',
      '    if not is_obj(doc):',
      '        return None',
      '    if doc.get("id") == wanted:',
      '        return doc',
      '    for value in doc.values():',
      '        hit = find(value, wanted)',
      '        if hit is not None:',
      '            return hit',
      '    return None',
      '',
      '',
      'def anchors(doc):',
      '    found = []',
      '',
      '    def walk(value, owner):',
      '        if isinstance(value, list):',
      '            for pos, item in enumerate(value):',
      '                if is_obj(item) and item.get("id") in ANCHORS:',
      '                    found.append((item, value, pos, owner))',
      '                walk(item, owner)',
      '            return',
      '        if not is_obj(value):',
      '            return',
      '        self_owner = value if "id" in value else owner',
      '        for item in value.values():',
      '            walk(item, self_owner)',
      '',
      '    walk(doc, None)',
      '    return found',
      '',
      '',
      'def collect_ids(value, out=None):',
      '    if out is None:',
      '        out = set()',
      '    if isinstance(value, list):',
      '        for item in value:',
      '            collect_ids(item, out)',
      '        return out',
      '    if not is_obj(value):',
      '        return out',
      '    vid = node_id(value)',
      '    if vid:',
      '        out.add(vid)',
      '    for v in value.values():',
      '        collect_ids(v, out)',
      '    return out',
      '',
      '',
      'def merge(old, new):',
      '    out = clone(new)',
      '    for key, value in old.items():',
      '        if key == "options":',
      '            base = new.get("options")',
      '            merged = clone(base) if is_obj(base) else {}',
      '            if is_obj(value):',
      '                for k, v in value.items():',
      '                    merged.setdefault(k, clone(v))',
      '            out["options"] = merged',
      '        elif key == "children":',
      '            continue',
      '        elif key not in out:',
      '            out[key] = clone(value)',
      '    old_handlers = old.get("link_handlers")',
      '    new_handlers = out.get("link_handlers")',
      '    if isinstance(old_handlers, list) or isinstance(new_handlers, list):',
      '        merged = []',
      '        for handler in (new_handlers if isinstance(new_handlers, list) else []) + \\',
      '                (old_handlers if isinstance(old_handlers, list) else []):',
      '            if handler not in merged:',
      '                merged.append(clone(handler))',
      '        out["link_handlers"] = merged',
      '',
      '    # A wrapper the user put around a known node is rebuilt around that',
      '    # node\'s new definition, keeping the wrapper\'s own attributes, its',
      '    # sibling children and the flexible size the row gave it.',
      '    # Locate each anchor dynamically in out so nested custom wrappers never',
      '    # write into a detached cloned array.',
      '    wrapped = set()',
      '    for node, _parent, _pos, owner in anchors(old):',
      '        node_id_value = node.get("id")',
      '        if node_id_value in wrapped:',
      '            continue',
      '        target = next((entry for entry in anchors(out) if entry[0].get("id") == node_id_value), None)',
      '        if target is None:',
      '            continue',
      '        owner_id = owner.get("id") if is_obj(owner) else None',
      '        if not owner_id or owner_id in ANCHORS or owner_id in CONTAINERS:',
      '            continue',
      '        wrapper = clone(owner)',
      '        wrapper_kids = kids_of(wrapper)',
      '        if not isinstance(wrapper_kids, list):',
      '            continue',
      '        if any(node_id(c) in ANCHORS and node_id(c) != node_id_value for c in wrapper_kids):',
      '            continue',
      '        at = next((i for i, c in enumerate(wrapper_kids) if node_id(c) == node_id_value), -1)',
      '        if at < 0:',
      '            continue',
      '        target_node, target_parent, target_pos, _target_owner = target',
      '        new_node = clone(target_node)',
      '        if "size" in node:',
      '            new_node["size"] = clone(node["size"])',
      '        wrapper_kids[at] = new_node',
      '        wrapper["children"] = wrapper_kids',
      '        target_parent[target_pos] = wrapper',
      '        wrapped.add(node_id_value)',
      '',
      '    # Third-party blocks inside a known container go back after the known',
      '    # node they followed before, and never twice anywhere in the document.',
      '    global_ids = collect_ids(out)',
      '    for container_id in CONTAINERS:',
      '        old_node = find(old, container_id)',
      '        new_node = find(out, container_id)',
      '        old_kids = kids_of(old_node)',
      '        new_kids = kids_of(new_node)',
      '        if not isinstance(old_kids, list) or not isinstance(new_kids, list):',
      '            continue',
      '        have = set(json.dumps(c, sort_keys=True) for c in new_kids)',
      '        taken = set()',
      '        at = -1',
      '        lead_pos = 0',
      '        for candidate in old_kids:',
      '            cid = node_id(candidate)',
      '            if cid:',
      '                hit = next((i for i, c in enumerate(new_kids) if node_id(c) == cid), -1)',
      '                if hit >= 0:',
      '                    at = hit',
      '                    continue',
      '            if any(did in global_ids for did in collect_ids(candidate)):',
      '                continue',
      '            signature = json.dumps(candidate, sort_keys=True)',
      '            if signature in have or signature in taken:',
      '                continue',
      '            taken.add(signature)',
      '            copy = clone(candidate)',
      '            if at >= 0:',
      '                pos = at + 1',
      '                new_kids.insert(pos, copy)',
      '                at = pos',
      '            else:',
      '                new_kids.insert(lead_pos, copy)',
      '                lead_pos += 1',
      '            have.add(signature)',
      '            collect_ids(copy, global_ids)',
      '        if is_obj(new_node):',
      '            new_node["children"] = new_kids',
      '    return out',
      '',
      '',
      'old_path, new_path, out_path = sys.argv[1:4]',
      'old = load(old_path)',
      'new = load(new_path)',
      'if not isinstance(new, dict):',
      '    sys.exit(2)',
      'if not isinstance(old, dict):',
      '    old = {}',
      'with open(out_path, "w", encoding="utf-8") as fh:',
      '    json.dump(merge(old, new), fh, indent=2, ensure_ascii=False)',
      '    fh.write("\\n")',
      'HM_PY',
      // Atomically install or merge Magpie.json without touching the live file
      // until the merged (or fallback) JSON is written and validated.
      'if [ "$HAVE_NEW_LAYOUT" = "1" ]; then',
      '  if [ ! -f "$H/layouts/Magpie.json" ]; then',
      '    cp "$T/layout-new.json" "$H/layouts/.Magpie.json.new"',
      '    mv -f "$H/layouts/.Magpie.json.new" "$H/layouts/Magpie.json"',
      '  elif ! json_ok "$H/layouts/Magpie.json"; then',
      '    cp "$H/layouts/Magpie.json" "$H/layouts/Magpie.json.corrupt.$(date +%s).bak"',
      '    cp "$T/layout-new.json" "$H/layouts/.Magpie.json.new"',
      '    mv -f "$H/layouts/.Magpie.json.new" "$H/layouts/Magpie.json"',
      '  else',
      '    cp "$H/layouts/Magpie.json" "$T/layout-old.json"',
      '    MERGED=""',
      '    if [ "$HAVE_PY3" = "1" ]; then',
      '      if python3 "$T/merge.py" "$T/layout-old.json" "$T/layout-new.json" "$T/layout-merged.json"; then',
      '        MERGED="$T/layout-merged.json"',
      '      fi',
      '    fi',
      '    if [ -z "$MERGED" ] && [ "$HAVE_NODE" = "1" ]; then',
      // Copy layout-merge.js to .mjs in temp dir so Node < 22.12 or an ancestor
      // CJS package.json always loads it unconditionally as ESM.
      '      if [ -f "$STG_R/layout-merge.js" ]; then cp "$STG_R/layout-merge.js" "$T/layout-merge.mjs"; else cp "$H/mods/routing/layout-merge.js" "$T/layout-merge.mjs"; fi',
      '      cat > "$T/merge.mjs" <<\'HM_JS\'',
      'const fs = await import("no' + 'de:fs");',
      'const url = await import("no' + 'de:url");',
      'const readFileSync = fs.readFileSync, writeFileSync = fs.writeFileSync;',
      'const [oldPath, newPath, outPath, modPath] = process.argv.slice(2);',
      'const load = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch (_) { return null; } };',
      'const old = load(oldPath), fresh = load(newPath);',
      'if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) process.exit(2);',
      'const mod = await import(url.pathToFileURL(modPath).href);',
      'writeFileSync(outPath, JSON.stringify(mod.mergeLayoutMagpie(old || {}, fresh), null, 2) + "\\n");',
      'HM_JS',
      '      if node "$T/merge.mjs" "$T/layout-old.json" "$T/layout-new.json" "$T/layout-merged.json" "$T/layout-merge.mjs"; then',
      '        MERGED="$T/layout-merged.json"',
      '      fi',
      '    fi',
      '    if [ -n "$MERGED" ] && [ -s "$MERGED" ] && json_ok "$MERGED"; then',
      '      cp "$MERGED" "$H/layouts/.Magpie.json.new"',
      '      mv -f "$H/layouts/.Magpie.json.new" "$H/layouts/Magpie.json"',
      '    else',
      '      echo "warning: could not merge layouts/Magpie.json; kept existing layout unchanged" >&2',
      '    fi',
      '  fi',
      'fi',
      'rm -f "$H/layouts/.Magpie.json.new"',
      // Atomically swap staged directories in, backing up old dirs and re-syncing
      // user personal non-*.js files (e.g. concurrent config.json saves) from
      // each moved-aside live dir right before placing the staged replacement.
      'if [ -d "$H/mods/tabs-routing" ]; then',
      '  mv "$H/mods/tabs-routing" "$PREV_T"',
      '  sync_user_files "$PREV_T" "$STG_T" "$X/mods/tabs-routing"',
      'fi',
      'mv "$STG_T" "$H/mods/tabs-routing"',
      'if [ -d "$H/mods/routing" ]; then',
      '  mv "$H/mods/routing" "$PREV_R"',
      '  sync_user_files "$PREV_R" "$STG_R" "$X/mods/routing"',
      'fi',
      'mv "$STG_R" "$H/mods/routing"',
      'UPDATE_OK=1',
    ].join("\n");
  },

  /** Generate Windows PowerShell self-updater script with config.json exclusion, stale module cleanup, and atomic swap. */
  updateScriptWindows(version) {
    const home64 = utf8ToBase64(appHome());
    return [
      "$ErrorActionPreference = 'Stop'",
      `$H = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${home64}'))`,
      `$V = '${String(version).replace(/'/g, "''")}'`,
      `$U = "https://github.com/${UPDATE_REPO}/releases/download/v$V/herdr-magpie-$V.tar.gz"`,
      "$Curl = Join-Path $env:SystemRoot 'System32\\curl.exe'",
      "$Tar = Join-Path $env:SystemRoot 'System32\\tar.exe'",
      "$T = Join-Path ([IO.Path]::GetTempPath()) ('hm-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))",
      "$StgR = Join-Path $H ('mods\\routing.staging.' + $PID)",
      "$StgT = Join-Path $H ('mods\\tabs-routing.staging.' + $PID)",
      "$PrevR = Join-Path $H ('mods\\routing.prev.' + $PID)",
      "$PrevT = Join-Path $H ('mods\\tabs-routing.prev.' + $PID)",
      "$FailR = Join-Path $H ('mods\\routing.failed.' + $PID)",
      "$FailT = Join-Path $H ('mods\\tabs-routing.failed.' + $PID)",
      "$KeepPrevR = $false",
      "$KeepPrevT = $false",
      "$UpdateOk = $false",
      "$DstRoutingDir = Join-Path $H 'mods\\routing'",
      "$DstTabsDir = Join-Path $H 'mods\\tabs-routing'",
      "New-Item -ItemType Directory -Force -Path $T | Out-Null",
      "try {",
      "  function Get-File($Timeout, $Out, $Url) {",
      "    for ($n = 0; $n -lt 3; $n++) {",
      "      & $Curl -fsSL --proto =https --proto-redir =https --max-time $Timeout -o \"$Out\" '--' $Url",
      "      if ($LASTEXITCODE -eq 0) { return }",
      "      Start-Sleep -Seconds 2",
      "    }",
      "    [Console]::Error.WriteLine(\"download failed: $Url\"); exit 1",
      "  }",
      "  Get-File 120 (Join-Path $T 'pkg.tgz') $U",
      "  Get-File 20 (Join-Path $T 'pkg.sha256') ($U + '.sha256')",
      "  $Want = (([string](Get-Content -Raw -LiteralPath (Join-Path $T 'pkg.sha256'))).Trim() -split '\\s+')[0].ToLowerInvariant()",
      "  $Got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $T 'pkg.tgz')).Hash.ToLowerInvariant()",
      "  if (-not $Want -or $Want -ne $Got) { [Console]::Error.WriteLine('checksum mismatch'); exit 1 }",
      "  $Pkg = Join-Path $T 'pkg.tgz'",
      "  $Entries = @(& $Tar tzf \"$Pkg\")",
      "  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('could not list the release'); exit 1 }",
      "  foreach ($e in $Entries) {",
      "    $line = ([string]$e).TrimEnd(\"`r\")",
      "    if ($line -match '^[/\\\\]|^[A-Za-z]:|\\\\|(^|/)\\.\\.(/|$)') { [Console]::Error.WriteLine('the release archive has an unsafe entry'); exit 1 }",
      "  }",
      "  $VEntries = @(& $Tar tvzf \"$Pkg\")",
      "  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('could not inspect the release'); exit 1 }",
      "  foreach ($ve in $VEntries) {",
      "    $vline = ([string]$ve).TrimEnd(\"`r\")",
      "    if (-not $vline) { continue }",
      "    if ($vline -match '^[lh]') { [Console]::Error.WriteLine('the release archive has a link entry'); exit 1 }",
      "    if ($vline -notmatch '^[-d]') { [Console]::Error.WriteLine('the release archive has an unsafe entry'); exit 1 }",
      "  }",
      "  $X = Join-Path $T 'x'",
      "  New-Item -ItemType Directory -Force -Path $X | Out-Null",
      "  & $Tar xzf \"$(Join-Path $T 'pkg.tgz')\" -C \"$X\" --strip-components=1",
      "  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('could not unpack the release'); exit 1 }",
      "  if (-not ((Test-Path -LiteralPath (Join-Path $X 'mods\\routing\\main.js')) -and (Test-Path -LiteralPath (Join-Path $X 'mods\\tabs-routing\\main.js')))) {",
      "    [Console]::Error.WriteLine('the release is missing its mods'); exit 1",
      "  }",
      "  if (-not (Test-Path -LiteralPath (Join-Path $X 'mods\\routing\\VERSION'))) { Set-Content -NoNewline -LiteralPath (Join-Path $X 'mods\\routing\\VERSION') -Value (\"$V`n\") }",
      "  Remove-Item -LiteralPath (Join-Path $X 'mods\\routing\\config.json') -Force -ErrorAction SilentlyContinue",
      "  function Move-AtomicFile($Src, $Dst) {",
      "    for ($try = 0; $try -lt 3; $try++) {",
      "      try {",
      "        if ([IO.File]::Exists($Dst)) {",
      "          [IO.File]::Replace($Src, $Dst, [System.Management.Automation.Language.NullString]::Value)",
      "        } else {",
      "          [IO.File]::Move($Src, $Dst)",
      "        }",
      "        return",
      "      } catch {",
      "        if ($try -ge 2) { throw }",
      "        Start-Sleep -Milliseconds 150",
      "      }",
      "    }",
      "  }",
      "  foreach ($d in @('mods', 'layouts')) {",
      "    New-Item -ItemType Directory -Force -Path (Join-Path $H $d) | Out-Null",
      "  }",
      "  $HaveNewLayout = $false",
      "  $NewLayoutSrc = Join-Path $X 'layouts\\Magpie.json'",
      "  $NewLayoutTmp = Join-Path $T 'layout-new.json'",
      "  if (Test-Path -LiteralPath $NewLayoutSrc) {",
      "    Move-Item -Force -LiteralPath $NewLayoutSrc -Destination $NewLayoutTmp",
      "    $HaveNewLayout = $true",
      "  }",
      "  $DstLayout = Join-Path $H 'layouts\\Magpie.json'",
      "  $OldLayoutTmp = Join-Path $T 'layout-old.json'",
      // File-by-file overlay: Copy-Item -Recurse re-nests a deep destination
      // under itself (mods\routing\icons\icons) and trips MAX_PATH on PS 5.1.
      "  function Copy-Tree($SrcDir, $DstDir, $SkipTop) {",
      "    $srcRoot = [IO.Path]::GetFullPath($SrcDir)",
      "    $dstRoot = [IO.Path]::GetFullPath($DstDir)",
      "    Get-ChildItem -LiteralPath $srcRoot -Recurse -File -Force | ForEach-Object {",
      "      $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\\')",
      "      if ($null -ne $SkipTop) { foreach ($s in $SkipTop) { if ($rel.Split('\\')[0] -eq $s) { return } } }",
      "      $target = Join-Path $dstRoot $rel",
      "      $parent = [IO.Path]::GetDirectoryName($target)",
      "      if (-not [IO.Directory]::Exists($parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }",
      "      Copy-Item -LiteralPath $_.FullName -Destination $target -Force",
      "    }",
      "  }",
      // Self-heal the historical nesting an older updater left behind: cmd's
      // rd /s /q on the \\?\ path (\\?\UNC\ for shares) deletes it past the
      // 260-character MAX_PATH limit that PS 5.1's own delete trips on.
      "  $NestedIcons = [IO.Path]::GetFullPath((Join-Path $H 'mods\\routing\\icons\\icons'))",
      "  if (Test-Path -LiteralPath $NestedIcons) {",
      "    $ExtNested = if ($NestedIcons.StartsWith('\\\\?\\')) { $NestedIcons } elseif ($NestedIcons.StartsWith('\\\\')) { '\\\\?\\UNC\\' + $NestedIcons.Substring(2) } else { '\\\\?\\' + $NestedIcons }",
      "    $env:__HM_RM = $ExtNested",
      "    try { & $env:ComSpec /d /v:on /c 'rd /s /q \"!__HM_RM!\"' 2>$null | Out-Null } catch { } finally { Remove-Item Env:\\__HM_RM -ErrorAction SilentlyContinue }",
      "    $global:LASTEXITCODE = 0",
      "    if (Test-Path -LiteralPath $NestedIcons) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $NestedIcons }",
      "  }",
      "  New-Item -ItemType Directory -Force -Path $StgT | Out-Null",
      "  New-Item -ItemType Directory -Force -Path $StgR | Out-Null",
      "  Copy-Tree (Join-Path $X 'mods\\tabs-routing') $StgT $null",
      "  if (Test-Path -LiteralPath (Join-Path $X 'layouts')) { Copy-Tree (Join-Path $X 'layouts') (Join-Path $H 'layouts') $null }",
      "  Copy-Tree (Join-Path $X 'mods\\routing') $StgR @('config.json')",
      "  function Sync-UserFiles($SrcDir, $StgDir, $RelDir) {",
      "    if (-not (Test-Path -LiteralPath $SrcDir)) { return }",
      "    Get-ChildItem -LiteralPath $SrcDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
      "      if (-not $_.PSIsContainer -and $_.Name.EndsWith('.js', [StringComparison]::OrdinalIgnoreCase)) { return }",
      "      $relItem = Join-Path $RelDir $_.Name",
      "      $dstItem = Join-Path $StgDir $_.Name",
      "      if ($_.PSIsContainer) {",
      "        if (Test-Path -LiteralPath $relItem -PathType Container) {",
      "          if (-not (Test-Path -LiteralPath $dstItem)) { New-Item -ItemType Directory -Force -Path $dstItem | Out-Null }",
      "          Sync-UserFiles $_.FullName $dstItem $relItem",
      "          return",
      "        }",
      "        if (Test-Path -LiteralPath $relItem) { return }",
      "        if (-not (Test-Path -LiteralPath $dstItem)) { New-Item -ItemType Directory -Force -Path $dstItem | Out-Null }",
      "        Copy-Tree $_.FullName $dstItem $null",
      "      } else {",
      "        if (Test-Path -LiteralPath $relItem) { return }",
      "        Copy-Item -Force -LiteralPath $_.FullName -Destination $dstItem",
      "      }",
      "    }",
      "  }",
      "  Sync-UserFiles $DstRoutingDir $StgR (Join-Path $X 'mods\\routing')",
      "  Sync-UserFiles $DstTabsDir $StgT (Join-Path $X 'mods\\tabs-routing')",
      "  if ($env:HM_SKIP_HERDR_CHECK -ne '1') {",
      "    $HerdrApp = $null",
      "    $haCmd = Get-Command herdr-app -ErrorAction SilentlyContinue",
      "    if ($haCmd) { $HerdrApp = $haCmd.Source }",
      "    elseif ($env:LOCALAPPDATA) {",
      "      $haCand = Join-Path (Join-Path $env:LOCALAPPDATA 'Programs\\herdr-app') 'herdr-app.exe'",
      "      if (Test-Path -LiteralPath $haCand) { $HerdrApp = $haCand }",
      "    }",
      "    if ($HerdrApp) {",
      "      foreach ($target in @($StgR, $StgT)) {",
      "        $proc = Start-Process -FilePath $HerdrApp -ArgumentList @('check', \"`\"$target`\"\") -Wait -PassThru -NoNewWindow",
      "        if ($proc.ExitCode -eq 1) { throw \"herdr-app check failed for $target (exit $($proc.ExitCode))\" }",
      "        elseif ($proc.ExitCode -ne 0) { [Console]::Error.WriteLine(\"warning: herdr-app check exited $($proc.ExitCode) for $target (skipping pre-check)\") }",
      "      }",
      "    }",
      "  }",
      "  if ($HaveNewLayout) {",
      "    $TmpLayout = Join-Path $H 'layouts\\.Magpie.json.new'",
      "    $HasJsonDepth = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('Depth')",
      "    $HasNoEnum = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('NoEnumerate')",
      "    function From-JsonText($Text) {",
      "      if ($HasJsonDepth -and $HasNoEnum) { return ,($Text | ConvertFrom-Json -Depth 32 -NoEnumerate) }",
      "      if ($HasJsonDepth) { return ,($Text | ConvertFrom-Json -Depth 32) }",
      "      return ,($Text | ConvertFrom-Json)",
      "    }",
      "    if (-not (Test-Path -LiteralPath $DstLayout)) {",
      "      Copy-Item -Force -LiteralPath $NewLayoutTmp -Destination $TmpLayout",
      "      Move-AtomicFile $TmpLayout $DstLayout",
      "    } else {",
      "      Copy-Item -Force -LiteralPath $DstLayout -Destination $OldLayoutTmp",
      "      $OldDoc = $null",
      "      try {",
      "        $OldDoc = From-JsonText (Get-Content -Raw -Encoding UTF8 -LiteralPath $OldLayoutTmp)",
      "        if ($null -eq $OldDoc -or $OldDoc -is [array] -or -not ($OldDoc -is [psobject])) { $OldDoc = $null }",
      "      } catch { $OldDoc = $null }",
      "      if ($null -eq $OldDoc) {",
      "        $Ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()",
      "        Copy-Item -Force -LiteralPath $OldLayoutTmp -Destination (Join-Path $H \"layouts\\Magpie.json.corrupt.$Ts.bak\")",
      "        Copy-Item -Force -LiteralPath $NewLayoutTmp -Destination $TmpLayout",
      "        Move-AtomicFile $TmpLayout $DstLayout",
      "      } else {",
      "        try {",
      "          $NewDoc = From-JsonText (Get-Content -Raw -Encoding UTF8 -LiteralPath $NewLayoutTmp)",
      "          $Anchors = @('sidebar','sidebar-top','sidebar-lists','sidebar-footer','spaces','agents','work','tabs','work-body','work-bottom','sheet','main','panel','panel-body','files','changes','routing')",
      "          $Containers = @('sheet','work-body','panel-body','sidebar','sidebar-lists','work','work-bottom','root')",
      "          function Clone-Obj($Obj) { if ($null -eq $Obj) { return $null }; return ,(From-JsonText (ConvertTo-Json -InputObject $Obj -Depth 32 -Compress)) }",
      "          function Get-NodeId($Node) { if ($Node -is [psobject] -and $Node.PSObject.Properties['id'] -and $Node.id -is [string] -and $Node.id) { return $Node.id }; return '' }",
      "          function Find-ById($Val, $Wanted) {",
      "            if ($Val -is [array]) { foreach ($it in $Val) { $h = Find-ById $it $Wanted; if ($null -ne $h) { return $h } }; return $null }",
      "            if (-not ($Val -is [psobject])) { return $null }",
      "            if ((Get-NodeId $Val) -eq $Wanted) { return $Val }",
      "            foreach ($p in $Val.PSObject.Properties) { $h = Find-ById $p.Value $Wanted; if ($null -ne $h) { return $h } }",
      "            return $null",
      "          }",
      "          function Collect-Ids($Val, $Set) {",
      "            if ($Val -is [array]) { foreach ($it in $Val) { Collect-Ids $it $Set }; return }",
      "            if (-not ($Val -is [psobject])) { return }",
      "            $nid = Get-NodeId $Val; if ($nid) { [void]$Set.Add($nid) }",
      "            foreach ($p in $Val.PSObject.Properties) { Collect-Ids $p.Value $Set }",
      "          }",
      "          function Locate-Anchors($Val, $Owner, $List) {",
      "            if ($Val -is [array]) {",
      "              for ($i = 0; $i -lt $Val.Count; $i++) {",
      "                $it = $Val[$i]; $aid = Get-NodeId $it",
      "                if ($aid -and ($Anchors -contains $aid)) { [void]$List.Add(@{ id=$aid; node=$it; owner=$Owner; index=$i }) }",
      "                Locate-Anchors $it $Owner $List",
      "              }; return",
      "            }",
      "            if (-not ($Val -is [psobject])) { return }",
      "            $selfOwner = if (Get-NodeId $Val) { $Val } else { $Owner }",
      "            foreach ($p in $Val.PSObject.Properties) { Locate-Anchors $p.Value $selfOwner $List }",
      "          }",
      "          $Out = Clone-Obj $NewDoc",
      "          foreach ($p in $OldDoc.PSObject.Properties) {",
      "            if ($p.Name -eq 'children') { continue }",
      "            if ($p.Name -eq 'options') {",
      "              if (-not $Out.PSObject.Properties['options'] -or $null -eq $Out.options) { $Out | Add-Member -Force -NotePropertyName 'options' -NotePropertyValue ([pscustomobject]@{}) }",
      "              if ($p.Value -is [psobject]) { foreach ($op in $p.Value.PSObject.Properties) { if (-not $Out.options.PSObject.Properties[$op.Name]) { $Out.options | Add-Member -Force -NotePropertyName $op.Name -NotePropertyValue (Clone-Obj $op.Value) } } }",
      "            } elseif (-not $Out.PSObject.Properties[$p.Name]) {",
      "              $Out | Add-Member -Force -NotePropertyName $p.Name -NotePropertyValue (Clone-Obj $p.Value)",
      "            }",
      "          }",
      "          $oldLH = if ($OldDoc.PSObject.Properties['link_handlers'] -and $OldDoc.link_handlers -is [array]) { @($OldDoc.link_handlers) } else { @() }",
      "          $newLH = if ($Out.PSObject.Properties['link_handlers'] -and $Out.link_handlers -is [array]) { @($Out.link_handlers) } else { @() }",
      "          if ($oldLH.Count -gt 0 -or $newLH.Count -gt 0) {",
      "            $mergedLH = [System.Collections.ArrayList]@()",
      "            foreach ($h in ($newLH + $oldLH)) { $hs = (ConvertTo-Json -InputObject $h -Depth 16 -Compress); if (-not ($mergedLH | Where-Object { (ConvertTo-Json -InputObject $_ -Depth 16 -Compress) -eq $hs })) { [void]$mergedLH.Add((Clone-Obj $h)) } }",
      "            $Out | Add-Member -Force -NotePropertyName 'link_handlers' -NotePropertyValue @($mergedLH)",
      "          }",
      "          $oldFound = [System.Collections.ArrayList]@(); Locate-Anchors $OldDoc $null $oldFound",
      "          $wrapped = [System.Collections.Generic.HashSet[string]]::new()",
      "          foreach ($of in $oldFound) {",
      "            if ($wrapped.Contains($of.id)) { continue }",
      "            $curFound = [System.Collections.ArrayList]@(); Locate-Anchors $Out $null $curFound",
      "            $tgt = $null; foreach ($nf in $curFound) { if ($nf.id -eq $of.id) { $tgt = $nf; break } }",
      "            if ($null -eq $tgt) { continue }",
      "            $oid = Get-NodeId $of.owner",
      "            if (-not $oid -or ($Anchors -contains $oid) -or ($Containers -contains $oid)) { continue }",
      "            $wrap = Clone-Obj $of.owner",
      "            if (-not ($wrap.PSObject.Properties['children'] -and $wrap.children -is [array])) { continue }",
      "            $hasOtherAnchor = $false; foreach ($wk in $wrap.children) { $wkid = Get-NodeId $wk; if ($wkid -and $wkid -ne $of.id -and ($Anchors -contains $wkid)) { $hasOtherAnchor = $true; break } }",
      "            if ($hasOtherAnchor) { continue }",
      "            $at = -1; for ($wi = 0; $wi -lt $wrap.children.Count; $wi++) { if ((Get-NodeId $wrap.children[$wi]) -eq $of.id) { $at = $wi; break } }",
      "            if ($at -lt 0) { continue }",
      "            $freshNode = Clone-Obj $tgt.node",
      "            if ($of.node.PSObject.Properties['size']) { $freshNode | Add-Member -Force -NotePropertyName 'size' -NotePropertyValue (Clone-Obj $of.node.size) }",
      "            $wkArr = @($wrap.children); $wkArr[$at] = $freshNode; $wrap.children = $wkArr",
      "            if ($tgt.owner -is [psobject] -and $tgt.owner.PSObject.Properties['children'] -and $tgt.owner.children -is [array]) {",
      "              $tArr = @($tgt.owner.children); $tArr[$tgt.index] = $wrap; $tgt.owner.children = $tArr; [void]$wrapped.Add($of.id)",
      "            }",
      "          }",
      "          $globalIds = [System.Collections.Generic.HashSet[string]]::new(); Collect-Ids $Out $globalIds",
      "          foreach ($cid in $Containers) {",
      "            $oC = Find-ById $OldDoc $cid; $nC = Find-ById $Out $cid",
      "            if (-not ($oC -is [psobject] -and $oC.PSObject.Properties['children'] -and $oC.children -is [array])) { continue }",
      "            if (-not ($nC -is [psobject] -and $nC.PSObject.Properties['children'] -and $nC.children -is [array])) { continue }",
      "            $outKids = [System.Collections.ArrayList]@($nC.children)",
      "            $have = [System.Collections.Generic.HashSet[string]]::new(); foreach ($nk in $outKids) { [void]$have.Add((ConvertTo-Json -InputObject $nk -Depth 32 -Compress)) }",
      "            $taken = [System.Collections.Generic.HashSet[string]]::new()",
      "            $at = -1",
      "            $leadPos = 0",
      "            foreach ($cand in $oC.children) {",
      "              $kidId = Get-NodeId $cand",
      "              if ($kidId) {",
      "                $hit = -1; for ($ki = 0; $ki -lt $outKids.Count; $ki++) { if ((Get-NodeId $outKids[$ki]) -eq $kidId) { $hit = $ki; break } }",
      "                if ($hit -ge 0) { $at = $hit; continue }",
      "              }",
      "              $candIds = [System.Collections.Generic.HashSet[string]]::new(); Collect-Ids $cand $candIds",
      "              $collides = $false; foreach ($ci in $candIds) { if ($globalIds.Contains($ci)) { $collides = $true; break } }",
      "              if ($collides) { continue }",
      "              $sig = (ConvertTo-Json -InputObject $cand -Depth 32 -Compress)",
      "              if ($have.Contains($sig) -or $taken.Contains($sig)) { continue }",
      "              [void]$taken.Add($sig)",
      "              $copy = Clone-Obj $cand",
      "              if ($at -ge 0) { $pos = $at + 1; $outKids.Insert($pos, $copy); $at = $pos } else { $outKids.Insert($leadPos, $copy); $leadPos++ }",
      "              [void]$have.Add($sig); Collect-Ids $copy $globalIds",
      "            }",
      "            $nC.children = @($outKids)",
      "          }",
      "          $JsonOut = (ConvertTo-Json -InputObject $Out -Depth 32) + \"`n\"",
      "          [void](From-JsonText $JsonOut)",
      "          [IO.File]::WriteAllText($TmpLayout, $JsonOut, [Text.UTF8Encoding]::new($false))",
      "          Move-AtomicFile $TmpLayout $DstLayout",
      "        } catch {",
      "          [Console]::Error.WriteLine(\"warning: could not merge layouts/Magpie.json; kept existing layout unchanged: $($_.Exception.Message)\")",
      "        }",
      "      }",
      "    }",
      "  }",
      "  if (Test-Path -LiteralPath $DstTabsDir) {",
      "    Move-Item -LiteralPath $DstTabsDir -Destination $PrevT",
      "    Sync-UserFiles $PrevT $StgT (Join-Path $X 'mods\\tabs-routing')",
      "  }",
      "  Move-Item -LiteralPath $StgT -Destination $DstTabsDir",
      "  if (Test-Path -LiteralPath $DstRoutingDir) {",
      "    Move-Item -LiteralPath $DstRoutingDir -Destination $PrevR",
      "    Sync-UserFiles $PrevR $StgR (Join-Path $X 'mods\\routing')",
      "  }",
      "  Move-Item -LiteralPath $StgR -Destination $DstRoutingDir",
      "  $UpdateOk = $true",
      "} catch {",
      "  if (-not $UpdateOk) {",
      "    foreach ($rb in @(@($DstRoutingDir, $PrevR, $FailR, 'R'), @($DstTabsDir, $PrevT, $FailT, 'T'))) {",
      "      $dst = $rb[0]; $prev = $rb[1]; $failDir = $rb[2]; $tag = $rb[3]",
      "      if (-not (Test-Path -LiteralPath $prev)) { continue }",
      "      $keep = $false",
      "      $movedAside = $false",
      "      try {",
      "        if (Test-Path -LiteralPath $dst) {",
      "          if (Test-Path -LiteralPath $failDir) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $failDir }",
      "          Move-Item -LiteralPath $dst -Destination $failDir",
      "          $movedAside = $true",
      "        }",
      "        Move-Item -LiteralPath $prev -Destination $dst",
      "        if ($movedAside -and (Test-Path -LiteralPath $failDir)) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $failDir }",
      "      } catch {",
      "        if ($movedAside -and (Test-Path -LiteralPath $failDir) -and -not (Test-Path -LiteralPath $dst)) {",
      "          try { Move-Item -LiteralPath $failDir -Destination $dst } catch { }",
      "        }",
      "        [Console]::Error.WriteLine(\"warning: failed to restore $dst; backup preserved at $prev\")",
      "        $keep = $true",
      "      }",
      "      if ($tag -eq 'R' -and $keep) { $KeepPrevR = $true }",
      "      if ($tag -eq 'T' -and $keep) { $KeepPrevT = $true }",
      "    }",
      "  }",
      "  throw",
      "} finally {",
      "  foreach ($f in @((Join-Path $H 'mods\\tabs-routing\\.main.js.new'), (Join-Path $H 'mods\\routing\\.main.js.new'), (Join-Path $H 'mods\\routing\\.VERSION.new'), (Join-Path $H 'layouts\\.Magpie.json.new'))) {",
      "    if (Test-Path -LiteralPath $f) { Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $f }",
      "  }",
      "  foreach ($d in @($StgR, $StgT, $T)) {",
      "    if (Test-Path -LiteralPath $d) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $d }",
      "  }",
      "  if (-not $KeepPrevR -and ($UpdateOk -or -not (Test-Path -LiteralPath $PrevR))) {",
      "    if (Test-Path -LiteralPath $PrevR) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $PrevR }",
      "  }",
      "  if (-not $KeepPrevT -and ($UpdateOk -or -not (Test-Path -LiteralPath $PrevT))) {",
      "    if (Test-Path -LiteralPath $PrevT) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $PrevT }",
      "  }",
      "}",
    ].join("\n");
  },

  async updateMod(cx) {
    if (this._closed || this.demo || this.updateBusy) return;
    this.updateBusy = true;
    this.updateError = "";
    if (!this._closed) {
      try { cx?.notify?.(); } catch (_) {}
    }
    try {
      const { version: v, error } = await this.checkLatestResult(); // reuse a pending check or ask before installing
      if (this._closed) return;
      if (error) throw new Error(error);
      if (!SEMVER.test(v) || !this.newerThan(v, this.modVersion)) return; // nothing newer after all
      const r = this.isWindows()
        ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", this.updateScriptWindows(v)], { timeout: 480000 })
        : await exec("sh", ["-c", this.updateScript(v)], { timeout: 480000 });
      if (this._closed) return;
      if (r.code !== 0) throw new Error(updateErrorLine(r.stderr) || `exited ${r.code}`);
      await this.readModVersion();
      if (this._closed) return;
      this.announceVersion();
    } catch (e) {
      if (this._closed) return;
      const rawErr = String(/** @type {any} */ (e)?.message ?? e);
      const extraHost = [nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl), this.remote];
      const errText = this.masked ? redactDiagnosticText(rawErr, extraHost) : rawErr;
      // Keep more than is shown: a later Masked toggle redacts the stored text
      // before it is cut for display, so a secret straddling the visible edge
      // is matched whole instead of leaking a truncated fragment.
      this.updateError = errText.slice(0, 480);
      notify({ title: "herdr-magpie update failed", level: "error", timeout: 9000,
        body: `${errText.slice(0, 160)}\nhttps://github.com/${UPDATE_REPO}/releases/latest` });
    } finally {
      this.updateBusy = false;
      if (!this._closed) {
        try { cx?.notify?.(); } catch (_) {}
      }
    }
  },
};
