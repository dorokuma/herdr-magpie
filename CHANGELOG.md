# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The `Magpie` layout, the `routing` mod and the `tabs-routing` mod are released
together at one version.

## [0.17.16] - 2026-12-31

### Security

- Bounded hung `curl` subprocesses with `raceWithTimeout` cancellation/`AbortController` support, guarded exec circuit breakers with exponential cooldown and half-open recovery (including unraced `_curlJson` calls), and `--connect-timeout` across gateway, quota, and updater requests (`HERDR-01`).
- Aborted overwriting a corrupt `config.json` in `persistGatewaysConfig` whenever backing up to `config.json.bak` fails instead of swallowing backup errors (`HERDR-03`).
- Added best-effort POSIX permission hardening (`chmod 0700` on `data/routing`, `chmod 0600` on `.gw-auth-*.curl`, `config.json`, and `config.json.bak`) with timeout cancellation on `close()`, recovery after transient timeouts, and graceful degradation on Windows or restricted sandboxes (`HERDR-04`).

### Fixed

- Hardened Unix and Windows self-updaters with sibling `.staging` extraction, `herdr-app check` pre-validation (failing open on non-`1` crashes such as exit `101`, opt-out via `HM_SKIP_HERDR_CHECK=1`), pre-swap `layouts/Magpie.json` merge, `.prev` backup re-sync for concurrent `config.json` saves, state-based rollback moving live dirs to `.failed`, backup preservation on rollback failure, recursive `sync_user_files` directory merging preserving broken symlinks without traversing `chmod -R` through symlinks, and non-symlink `chmod -R u+w` unlocking for `0555` staging/prev/failed dirs (`HERDR-02`).
- Moved `debug-perf.log` from `mods/routing/` to `data/routing/` so periodic `debugPerf` flushes do not trigger the host mod-directory hot-reload watcher (`HERDR-05`).
- Fixed Windows CI compatibility in Wave 4 regression tests without skipping any tests: normalized path comparisons in `HERDR-03`/`HERDR-04`, routed updater shell executions through `realExec` (forwarding `uid`/`gid` on POSIX only), and added non-skipping Windows structural/end-to-end checks for `S4-1` and `S4-2`.

## [0.17.15] - 2026-12-24

### Performance

- perf(routing): drop the GPUI opacity loop on live request dots and add an opt-in `debugPerf` diagnostics log via `config.json` (also applied when `retryGateway` reloads config), excluding stopped frame-timer time from `tickGapMaxMs`.

## [0.17.14] - 2026-12-23

### Fixed

- Honored the persisted `stageStyle` in the initial `Routing` frame timer via `frameInterval()` and recorded `_frameTimerMs`, so `magpie` cold starts run at 16ms and `stream` keeps its 33ms timer without an extra rebuild.

## [0.17.13] - 2026-12-23

### Changed

- Increased `magpie` stage animation cadence from 33ms (~30 FPS) to `MAGPIE_FRAME = 16ms` (~60 FPS) while keeping `stream` at 33ms, and restarted the frame timer immediately whenever switching between `stream` and `magpie`.

### Performance

- Reused each frame's `stageDerived()` result across `StageView` / `StageAnimView` -> `stageRenderState()` -> `stageWiresForRender()`, avoiding duplicate derivation checks per tick.
- Eliminated per-frame allocations in `renderStageAnimChildren()`: precomputed constant `FLIER_PATHS_L` / `FLIER_PATHS_R` arrays, skipped `Set` allocation and `[...keys()]` copying when `_wirePhase` is already synced, skipped `map().sort().join()` on hot non-stream frames when `derived` is unchanged, reused the wire key string `pk`, removed the per-frame `phaseOf` closure, and skipped allocating the `birds` array outside `magpie` mode.

## [0.17.12] - 2026-12-21

### Fixed

- Eliminated `magpie` stage animation phase jumps and wingbeat jitter by mapping each wire to a stable phase in `this._wirePhase` (decoupled from the `MAGPIE_ALOFT_MAX = 8` bird cap) and aligning `MAGPIE_FLAP_MS` to `396ms` (`99ms/frame = 3 × 33ms`).
- Removed redundant per-frame FFI overhead in `magpie` mode by short-circuiting `stageStyle !== "magpie"` before `isPanelVisible()` / `isWindowActive()` in `allowNativeLoop` / `allowPortLoop` and reusing the frame's `theme()` object across `StageView` / `StageAnimView` → `stageRenderState(t)` → `stageDerived(t)` → `stageWiresForRender(..., t)`.
- Preserved `_wireGeoCache` across streaming `recompute()` calls when agent/account topology is unchanged (`stageTopologySig`), preventing unnecessary curve rebuilds on every active trace poll.
- Fixed >120s long-running tasks freezing at 0 FPS by tracking local route progress timestamps (`_seenAt` via `routeContentSignature`, combined via `Math.max(updatedAt, _seenAt, t0)`) and fixed `needsFrameLoop()` so stale `held`/`waitDone` flights stop spinning the 33ms timer while `fly`/`wait`/`away` and newly finished `held`/`waitDone` flights still advance and reap cleanly.

## [0.17.11] - 2026-12-20

### Changed

- Refined Stage `acct-plan-*` border-notch badges to right-anchor (`right(pipRight)`) with a 50% lower pill-fill strip (`bottom(0).h(5)`) and `pt(0.5)` cap-height alignment so the pill tint cleanly bisects the uppercase badge letters at their visual midline.

## [0.17.10] - 2026-12-20

### Fixed

- Restored the `v0.17.7` border-notch `acct-plan-*` badge design (`left(pipLeft)`, pure `sf.cardBg` mask without the lower two-tone fill strip) that was unintentionally altered in `v0.17.9`.

## [0.17.9] - 2026-12-20

### Security

- Hardened `fetchConcurrency({ force: true })` against cross-gateway Bearer key leakage by capturing `targetEpoch` before awaiting in-flight requests and resolving `parseDirectGatewayUrl(this.baseUrl)` after the await (PR #24 by @KOP-XIAO).
- Hardened `.gw-auth-<id>.curl` lifecycle: added 48-bit hash suffixes for sanitized/truncated IDs, unconditionally enqueued previous-gateway wipes in `switchTarget` so in-flight writes are wiped cleanly, returned the wipe Promise from `close()`, enforced cleartext HTTP Bearer rejection when normalizing `remote: "localhost"` gateways, and masked remote FQDNs in `cliControlState().reason` (PR #24 by @KOP-XIAO).

### Fixed

- Split `_cliActionSeq` into independent `_quotaActionSeq` and `_profileActionSeq` locks, separated `_stageDirtyOnFocus` from `_stageDirtyOnShow` to stop unfocused 1 Hz repaints, applied the 120s `FRAME_LOOP_MAX_MS` cap to `needsFlow`, retired completed flights immediately in `magpie`/`minimal` styles, and added wall-clock rollback clamps in `stage.js` and `quota.js` (PR #24 by @KOP-XIAO).
- Polished UI & `tabs-routing`: anchored `#acct-plan-*` border-notch badges from the right with a matching lower fill strip on tinted pills, fixed `#agent-model-search` cache/focus timing, clamped `#profile-menu-popover` / `#usage-popover` to narrow/short viewports with midnight `dayKey` refresh, fixed Line-2 width deduction, and bounded `tabs-routing` storage & timer cleanup (PR #24 by @KOP-XIAO).
- Hardened cross-platform `layout-merge`, `updater.js`, `install.sh`, and `install.ps1`: fixed nested custom wrappers, descendant ID collision checks, `spaces`/`agents` anchors, leading child order, and 3-way JS/Python/PowerShell parity (empty-string `id` + canonical key-order dedup via `stableStringify`); guarded macOS CLT `python3` stubs and `.mjs` temp imports; added structural upgrade merge & full-depth dev-artifact filtering to `install.sh` and `install.ps1`; and hardened Windows `cmd /d /v:on` `rd /s /q` via `$env:__HM_RM` plus PS 5.1/7+ `$null` & `-NoEnumerate` JSON handling (PR #25 by @KOP-XIAO).

## [0.17.8] - 2026-12-18

### Fixed

- Replaced PowerShell `Copy-Item -Recurse` directory copies in `mods/routing/updater.js` (`updateScriptWindows`) and `install.ps1` with a per-file `Copy-Tree` helper and shortened the temp directory prefix (`hm-<8 hex>`), preventing Windows PowerShell 5.1 `icons\icons\...` nesting and `PathTooLongException` / `DirectoryNotFoundException` on repeated updates.
- Added automatic self-healing cleanup for pre-existing nested `mods\routing\icons\icons` directories using `cmd /c rd /s /q` with extended-length (`\\?\` / `\\?\UNC\`) paths, guarded against PowerShell 5.1 `Stop` stderr elevation and `$LASTEXITCODE` leakage, and covered >270-character deep nesting in `scripts/windows-offline-gate.mjs`.
- Fixed `updateMod` stderr parsing (`updateErrorLine`) to surface PowerShell's first meaningful error line (handling 4-space indented `+ CategoryInfo` / `+ FullyQualifiedErrorId` trailers) instead of showing only the boilerplate `FullyQualifiedErrorId` trailer.

## [0.17.7] - 2026-12-18

### Fixed

- Unified Stage border-notch tier label weight (`acct-plan-*`) to `.font_semibold()` across all tiers so basic badges (`FREE`, `TRIAL`, `EDU`) match the stroke crispness of `API`/`PRO`/`MAX` while still differentiating via color.

## [0.17.6] - 2026-12-18

### Changed

- Restyled Stage account tier badges (`acct-plan-*`) as borderless border-notch labels (`h(10)`, `top = b.cy - 18`, `bg(sf.cardBg)`, `text_size(6.5)`, `line_height(1)`) that cleanly interrupt the straight top pill border with a softer muted `cornerColor` for `API` tiers and opaque card-background masking so dimmed pills never bleed their top border through the label.

## [0.17.5] - 2026-12-18

### Changed

- Adopted adaptive Stage vertical spacing (`STAGE_EDGE_TOP = 6`, `STAGE_EDGE_BOTTOM = 16`, `STAGE_MIN_H = 54`, `rowGap = clamp(16 - 2 * n, 6, 12)`) with shorter-column vertical centering inside the usable band (preserving `>= 3px` clearance above the hovered `#stage-style-toggle`), unified corner plan pip offset (`b.cy - 15.5`), and geometry-driven `#agent-menu-popover` positioning (PR #23 by @KOP-XIAO).
- Balanced Requests list row density (`.pt(6).pb(5)` with explicit `.line_height(1.3)` after `.text_size(...)`) and narrowed route `kind` pills (`guard`, `amb`, `safe`, `cmp` at `text_size(8)` with matching `kindChipW` estimation) so more rows fit and trailing metrics stay untruncated on narrow panes (PR #23 by @KOP-XIAO).

### Fixed

- Fixed Windows CI (`windows-gate`) test compatibility by filtering `python3*` directories from `PATH` cleanly under Git Bash in `tests/update.test.mjs` and comparing JSON-merged `layouts/Magpie.json` semantically in `scripts/windows-offline-gate.mjs`.

## [0.17.4] - 2026-12-17

### Fixed

- Replaced the distorted v0.17.3 flier SVGs (`mods/routing/icons/flier-{r,l}-{0..3}.svg`) with exact-coordinate upstream Magpie flying-magpie silhouettes (`viewBox="0 0 36 32"`, 0.45 far wing, `evenodd` belly & wing-bar cutouts, and 4-frame flapping cycle) and scaled the rendered bird to `27×24` with exact beak-tip anchoring.

## [0.17.3] - 2026-12-17

### Changed

- Ported the upstream Magpie routing flying-magpie silhouette (`mods/routing/icons/flier-{r,l}-{0..3}.svg`, 4-frame `420ms` flapping cycle with `evenodd` cutout belly and wing bar, beak anchored directly to the request dot, and `MAGPIE_ALOFT_MAX = 8` concurrent bird cap) into `magpie` stage mode while preserving `magpie.svg` / `magpie-l.svg` for static UI icons.

### Performance

- Eliminated all 5 per-wire GPUI `.opacity()` offscreen layers in `magpie` mode by baking alpha directly into `rgba()` colors on `wire-glow`, `wire-core`, and the flier elements; skipped `stream`-only `sparkCap` filtering in `magpie` mode; added `_wireGeoCache` keyed on geometry, `_topoRev`, `agents`/`accounts` identity & length, and active wire set (with local `corePath` rebuilds on hover width changes and resets on `recompute()` / `resetStageTransitions()` / `clearRenderErrorState()`); and hardened both shuttle (`2400ms`) and flap (`420ms`) phases with non-negative modulo against clock rollbacks.

## [0.17.2] - 2026-12-17

### Performance

- Split the Stage into a static retained view (`StageView`) and a dedicated animation layer (`StageAnimView`, paired with `StageView` and carrying its own error-boundary retry/fallback and cleanup across `main.js` and `gateway.js`), so steady 30 FPS stream frames repaint only the animated filaments without re-materializing static agent/account pills, icons, text runs, or flexbox layouts (while shakes and pill dim/wire transitions continue syncing both layers).
- Switched `taperedRibbonPath` in `mods/routing/stage.js` to a single `PathBuilder.fill().add_polygon(points, true).build()` FFI call using `[x, y]` coordinate tuples (cutting per-spark FFI calls by 92% while preserving the `<2px`, non-finite coordinate, and zero-length closing-edge guards).
- Added a lightweight derived stage topology cache (`stageDerived()`) keyed on topology, focus, style, flights, shakes, and theme so 30 FPS animation frames iterate only active wires instead of scanning all 60 historical routes.

## [0.17.1] - 2026-12-17

### Fixed

- Eliminated render-phase side effects from `renderBody()` / `renderStageChildren()`: `syncVisibility`, `timer.after`, and `ensureFrameTimer` moved out of rendering and are now driven uniformly by `onIdleHeartbeat`, removing a potential Wayland/GPUI `RefCell` panic; hardened `taperedRibbonPath` (skips segments shorter than `2px`, guards non-finite coordinates, and drops the zero-length closing edge at `k=0`); Wayland focus-loss and screen-lock now stop frames outright instead of idling at 10 FPS and stop the attached native `.loop("opacity")` animations; unfinished routes are capped by a 120s stale-frame-loop timeout; and converged `_pollRouteEventsFallback` idle-cursor repaints, `fetchConcurrency` error cooldown with a 3s throttle, synchronous `cx` across `await`, popover Escape focus handling, and the `#usage-popover` progress bar mixing USD with tokens.
- The self-updater (`mods/routing/updater.js`, `mods/routing/layout-merge.js`; POSIX `python3`/`node` and Windows PowerShell 5.1 compatible) no longer overwrites `layouts/Magpie.json` whole-file: it stages the new release first, then applies a JSON-level structural merge and atomic replacement, fully preserving third-party mod injections (such as `loupe`'s `sheet.children` block, `loupe-footer-row`/`loupe-trigger` wrappers, and `link_handlers`) along with custom `options`, while static assets (`Magpie.png`/`Magpie.svg`) still overwrite normally; a corrupted old file is first backed up as `.corrupt.<ts>.bak` before a safe rollback.

### Changed

- Tightened the default `backgroundPolling` to `"off"` and backed hidden-state heartbeat `layout()` probing off to 2.5s (bypassing the backoff immediately when switching back to the panel), thoroughly eliminating continuous background long-polling while the panel is hidden.

### Security

- Moved the `.gw-auth-*.curl` temporary auth files out of the live `mods/routing/` directory into `data/routing/`, so periodic writes and wipes no longer trigger the host's mod-directory hot reload, while keeping automatic erasure of legacy `mods/routing/.gw-auth*.curl` files on startup and on per-`gwId` delete or clear-key.

## [0.17.0] - 2026-12-16

### Added

- **Interactive usage breakdown popover (`mods/routing/popovers.js`, `mods/routing/quota.js`, `mods/routing/main.js`)**: clicking the footer token/spend readout in `Shown` mode opens `#usage-popover` with period switching (`1d` / `7d` / `30d` / `All`), a 24-bucket mini activity chart, error/retry counters, and top **Models**, **Agents**, and **Accounts** rankings (supporting `by_model`/`by_agent`/`by_account`, `models`/`agents`/`accounts`, and `providerKeys` payloads, skipping unattributed `<provider>#` shadow buckets on hybrid subscription providers, hiding 10-character key fingerprints on single unnamed keys while disambiguating multiple unnamed keys per provider, and applying a 5-minute historical refetch cooldown).
- **Gateway Bearer auth, `serves` badge, profile switcher, model search & speed tiers, quota actions, and request diagnostics (`mods/routing/gateway.js`, `mods/routing/popovers.js`, `mods/routing/quota.js`, `mods/routing/requests.js`, `mods/routing/utils.js`)**:
  - **Direct URL Bearer authentication**: optional Bearer token configuration for `Direct URL` targets with `KEY` and `serves` mode indicators in the gateway menu, plus automatic fallback from local-only `/v1/magpie/trace` (`HTTP 403`) to `/v1/magpie/route-events/snapshot` (`#trace-restricted-note`, supporting Base-36 route IDs, `"HH:MM:SS"` timestamps, all six upstream phases, cursor epoch reset detection, and snapshot disappearance retirement) so remote and read-only connections keep live route activity, quotas, concurrency, and usage online.
  - **Quick Switch model filter, speed tiers & Magpie profiles**: inline search filter when an agent exposes more than six models, model speed tier selector (`Normal` / `Fast` / `Ultra` backed by `magpie model tier <provider/model> <usual|fast|ultrafast>` with live tier sync on menu open), and a gateway-menu profile switcher (`magpie profiles` / `magpie use`).
  - **Expanded request diagnostics & concurrency readout**: prompt composition and timing phase bars (`Mask` / `Net` / `Think` / `Stream`, including numeric epoch timestamps and pure-reasoning turns), `cached <N>` readout on 100% prompt-cache hits, per-try failure reasons, routing candidates, clickable `folder:` filter tags, one-click detail copy, and an unmasked queue/tool concurrency chip from `/v1/magpie/concurrency` (supporting both array and numeric `active` payloads, with forced refresh when active routes drop to zero).
  - **Quota metadata, history seeding & CLI account actions**: `POST /v1/magpie/quotas/refresh` with automatic `GET /v1/magpie/quotas?kept=1` follow-up on `PeerCards` replies and `[403, 404, 405, 501]` `GET` fallback, `aside: true` secondary window isolation across single- and multi-account summaries, reset-count/renewal/routed-hold metadata, 60-minute burn-rate seeding from `/v1/magpie/quotas/history` (RFC3339 and numeric timestamps with multi-account anti-sawtooth bucketing), and local/remote CLI account switch and WorkBuddy check-in controls.
  - Thanks to @KOP-XIAO for [PR #21](https://github.com/dorokuma/herdr-magpie/pull/21).

### Changed

- Synced `README.md` and `README.zh-CN.md` with the interactive usage breakdown popover, model speed tiers and profile switching, `Direct URL` HTTPS Bearer authentication and route-snapshot fallback, and quota account actions.
- Silent background `pollQuota` rounds now pass `{ silent: true }` to skip the 800ms header spinner and redundant unchanged repaints.

### Fixed

- Aligned upstream Magpie CLI and HTTP contracts: `parseMagpieProfiles` now parses `"✓ <name>  <summary>"` and ignores `"no profiles yet"` banners while disabling unsafe CLI profile tokens in `#profile-menu-popover`; `planTierSpec` classifies `Pay-as-you-go` / `PAYG` as `API` ahead of `Go`, adds `Scale` / `VIP` corner badges, and ignores placeholder plan strings (`none`, `null`, `unset`, `error`, `oauth`); and `routeUsageTotals` reconciles partial `usage[]` arrays against top-level totals via `Math.max`.

### Security

- Eliminated plaintext gateway Bearer tokens from `curl` `argv` and `localStorage`: `prepareCurlAuthArgs` stages per-gateway credentials in `mods/routing/.gw-auth-<id>.curl` via `-K` (synchronizing in-flight `_curlAuthChain` writes and wiping stale or legacy `.gw-auth*.curl` files on startup, keyless/remote switch, gateway deletion, or `close()`), `saveGatewaysBackup` strips `apiKey` before writing `localStorage`, `_gwApiKeyInput` enables password masking, non-loopback `Direct URL` targets with a Bearer token enforce `https://`, submitting an empty key on an existing URL clears `apiKey`, and `fetchQuotas` snapshots `targetEpoch` / `baseUrl` / `apiKey` across every `await` to prevent cross-gateway credential or state leaks.
- Closed remaining `Masked`-mode leaks: `redactDiagnosticText` applies `extraRedact` (`gatewayApiKey`) literal scrubbing before IP/token splitting and redacts bare `hostname:port` endpoints (including underscore/alphanumeric internal hostnames), propagates `gatewayApiKey` across display/error redactors and row/stage/quota memo keys, hides account dollar balances (`balance`) alongside spend/plan badges, and masks custom non-local gateway labels, profile names (`Profile N`), `hc` quick-add machine chips (`+ Host N`), dotted/email remote hosts (`Remote Host`), per-try failure suffixes/tooltips, and WorkBuddy check-in toasts.

## [0.16.18] - 2026-12-16

### Fixed

- Eliminated post-completion Stage panel flicker (`ON → OFF → ON → OFF`) caused by `stageRenderState()` dropping `held` / `waitDone` completed flights and `stream` mode spinning invisible 1680ms returning flights; prevented just-finished pills and corner tier pips from dipping to `0.48` during idle-pill recovery (including interrupted and hover-triggered recoveries); prevented expired or clock-rolled-back exiting wires from reviving at full brightness; kept held focus across the 520ms exit boundary from popping back to `0.55` static history; ensured concurrent same-agent seats all fade in cleanly; and cleared stage transitions on `cycleStageStyle()`.

### Changed

- Added smooth Stage `stream` enter/exit transitions — new requests fade in over `380ms` (cubic ease-out) with primary sparks launching cleanly from the Agent port (`u = 0`), completed wires keep gliding sparks while dissolving over `520ms` (quadratic ease-out) instead of hard-cutting, and idle pills/pips smoothly interpolate between `1.0` and `0.48` over `280ms`, then stop the 30 FPS frame timer completely once transitions settle.

## [0.16.17] - 2026-12-16

### Changed

- Unified the Stage `stream` animation pulse period across all phases to a slower `3200ms` (previously tiered at 1200 / 1600 / 2400ms per phase; now a single 3200ms cycle with the inter-wire phase-offset step scaled proportionally to 820ms), so concurrent wires no longer fight for rhythm; state remains distinguishable via particle density (3 / 2 / 1 sparks) and the red tint / shake treatment on errors.

## [0.16.16] - 2026-12-15

### Changed

- Reworked the Stage `stream` animation into minimalist particle light trails (Luminous Filament + Micro Sparks): each tapered filament uses a single closed `PathBuilder.fill()` instead of multiple 4.5px stroked polyline slices. Particle counts and cycle periods vary by request phase (Streaming / Thinking / Waiting / Error), arrival ripples fade smoothly to zero, and both light and dark themes retain a high-contrast white light core. Non-negative phase modulo handles clock rollback, and busy stages automatically cap each active wire at two sparks above four active wires and one spark above eight.

### Performance

- Removed the `stream` underglow and port-breathing GPUI `.loop("opacity")` animations that overlapped the 30 FPS frame loop; hot frames rebuild zero stroked paths. Removed `_streamFocusFlow`: hovering completed historical wires now brightens the static track with a single repaint instead of spinning an idle 30 FPS frame loop.

### Fixed

- Hardened Windows CI test execution: bypassed Win32-to-MSYS2 `sh -c` backslash collapsing in `tests/harness.mjs` (`realExec`) via temporary script files with `Path`/`PATH` environment deduplication, covered both bare-backslash and backslash-traversal archive entries in `tests/update.test.mjs`, and propagated `$LASTEXITCODE` and unwrapped exception messages in `scripts/windows-offline-gate.mjs` (`powershellFail`).

## [0.16.15] - 2026-12-15

### Fixed

- Hardened Stage seat hover against prototype-key kinds (`constructor`, `__proto__`, `toString`) with a null-prototype `KIND_LABELS` table and `Object.hasOwn` quota lookups, eliminating a panel render crash.
- Closed Masked-mode hostname and credential leaks: propagated `this.remote` through `extraRedactHosts`, `gatewayRedactHosts`, `safeAcctAlias`, `safeProviderName`, popover/updater error paths, and Stage geometry cache keys; tightened `bareHostIsPrivate` so numbered private domains (`gpt-4.dev1`, `claude-3.corp2`) are redacted while preserving model version names (`gemini-2.5-pro`, `llama-3.3-70b`); and expanded `redactDiagnosticText` with lookbehind-anchored linear scanning for escaped JSON values (preserving loopback URLs inside escaped JSON), OAuth/callback query secrets, `@`-containing URL credentials, and database/broker URL schemes.
- Hardened quota parsing and grouping: discarded unparseable, numeric, or zero-epoch `resetsAt` strings so valid reset timestamps are preserved and truncated `Resets ` labels never render, prevented anonymous balance rows from merging onto named accounts in multi-account providers, aligned rounded `0%` / `10%` / `30%` bar, dot, and hover colors and `frac` with collapsed summary badges, recognized `ultra5x` / `ultra 20x` `ULTRA` corner badges, guarded `VersionedIconMap` against non-positive capacities, and initialized `this.quotas` with `Object.create(null)`.
- Resolved remaining lifecycle, resize, and NTP clock-rollback edges: cleared `traceBusy` / `quotaBusy` and in-flight handles in `loadDemo()` and `_restartLiveLoops()`, compared `#stage.on_size_change` width against live zoom-adjusted `stageWidth()`, and added backward-clock guards to Stage flight transitions, `tabs-routing` wheel throttling, quota header drag debounce, quota burn-rate history filtering, and `hc machine ls` caching.
- Brought `install.ps1` and `updateScriptWindows` to full security parity with Unix (`tar tzf` / `tar tvzf` entry validation, 3x `/releases/latest` retries, preflight entrypoint/layout checks, `.gitignore` dev-artifact filtering, and offline bootstrap/archive-attack tests in `scripts/windows-offline-gate.mjs`), switched Unix archive validation to a regular-file/directory whitelist (`^[-d]`) with `--no-same-owner --no-same-permissions`, hardened `scripts/release-check.sh` against `FORCE_COLOR=1` and skipped/todo/zero-pass runs, and clarified `HERDR_MAGPIE_NO_SWITCH=1` and footer call-count behavior in `README.md` and `README.zh-CN.md`.

## [0.16.14] - 2026-12-13

### Performance

- Skipped idle full-panel redraws and redundant usage fetches in `applyTraceSnapshot()`, narrowed the per-second elapsed-time repaints in `_stepFrame` to the requests view without suppressing Stage animation frames, removed the unused `wantsBackgroundPolling()`, and guarded `LruMap.set` against non-positive capacities.

### Changed

- Synced `README.md` and `README.zh-CN.md` with Masked persistence, the four-period usage footer, and the Shown-mode plan / `API` badges, and aligned the `Makefile` `check` / `release-check` targets.

### Fixed

- Hardened Masked redaction across diagnostics, display labels, popovers, `#clear-filter`, Stage pills and hovers, quota alerts and logs, and updater errors — covering Google `AIza` keys, `Authorization` schemes, `x_api_key` / `goog-api-key` in colon, equals and JSON forms, non-HTTP URL schemes, `/root/` and `/users/` paths, and private bare hostnames — while keeping real model names like `gemini-2.5-pro` and `gpt-4.turbo` intact.
- Hardened quota parsing and bounds: finite percentages clamp to `[0, 100]`, non-finite readings are treated as an unknown third state (`null` / `—`), mixed unknown/zero windows no longer falsely mark accounts exhausted, prototype-free maps (`accountOrder`, `groupQuotaEntries`, `WIN_SPAN_WORDS`) stay on `Object.create(null)`, `resetsAt` ordering is chronological, and alias grouping merges balance rows only when neither side names a user, and `planTierSpec` / formatter boundaries are tightened.
- Resolved lifecycle and UI races: `retryGateway()` recovery and gate release, `raceWithTimeout` cleanup on `close()`, `loadDemo()` / `switchTarget()` state retirement, `handleGatewayEscape()` pending-delete ordering, `pollQuota()` post-resume backoff, NTP clock-rollback clamps, pre-midnight stale-day usage replacement, off-screen drag-reorder preservation, live-zoom `stageWidth()`, the narrow `#quota-hover-card` layout, and `tabs-routing` wheel direction and stray mouse-up handling.
- Hardened `install.sh`, `mods/routing/updater.js`, `scripts/release-check.sh`, and `scripts/windows-offline-gate.mjs`: archive path-traversal and symlink/hardlink rejection, split signal traps (`EXIT` / `INT` / `TERM`), HTTPS-only curls with retries, dev-artifact exclusion on local clone installs, strict zero-skip TAP enforcement, and clean Windows PowerShell 5.1 `PSModulePath` handling on `windows-latest`.
- Thanks to @KOP-XIAO for [PR #20](https://github.com/dorokuma/herdr-magpie/pull/20).

## [0.16.13] - 2026-12-11

### Changed

- The routing panel remembers your Masked/Shown choice across reloads and updates. A fresh install still starts masked. Request stats and detail metrics now use the same monospace digits as the timestamp. Thanks to @KOP-XIAO for [PR #19](https://github.com/dorokuma/herdr-magpie/pull/19).

### Fixed

- Switching to Masked immediately hides sensitive details in an existing connection error, including after a failed Retry. If the preference cannot be saved, the panel keeps the current choice for this session and shows a warning. Demo mode uses its own visibility setting and never changes your saved preference.
- In-flight request rows now fit the token counts to the space left after the phase label, spacer and elapsed time, so narrow panels truncate the counts without clipping the last digit or ellipsis.

## [0.16.12] - 2026-12-11

### Added

- **Four-period Magpie usage in the footer (`mods/routing/main.js`, `mods/routing/quota.js`, `mods/routing/gateway.js`, `mods/routing/utils.js`)**: the footer expands Today usage to `1d` / `7d` / `30d` / `All`, backed by `GET /v1/magpie/usage?period=today|7d|30d|all`. It uses an inline segmented control at widths of `360px` and above and an arrowless cycle button below `360px`. Below `275px`, spend rounds to a whole dollar in the row while the tooltip keeps the full formatted amount. Once usage is available, each period caches its totals separately: switching back shows them immediately, and uncached periods show `…`. Switching `A → B → A` reuses a still-valid in-flight probe for `A`; a Today probe is reused only while it is still on the same local day, so switching back to Today after midnight sends a new probe. Late replies for a superseded period cannot change the cache or the active request. Probes keep the 20s timeout and the 5-minute backoff on `404`/`405`/`501`; automatic polling keeps the 15s per-attempt limit. Today still checks the local day and discards replies that span midnight. Masked mode hides the usage figures, selector and tooltip. Switching gateways clears the cache but keeps the selected period; demo mode resets it to Today.

### Changed

- **Footer usage typography (`mods/routing/main.js`)**: removed the `TOK` label and mixed monospace styling. The usage readout now uses a consistent `10px` UI font for calls, token count and spend, with middle-dot (`·`) separators.
- **Unified toggle and filter chips (`mods/routing/main.js`)**: `Masked` / `Shown`, `Alerts` / `Muted`, `#clear-filter` and the Active / Errors filters now share `h(20)`, `rounded(5)`, a `1px` theme border and matching hover feedback. Toggle outlines remain visible when off, and the joined gateway / refresh control in the header is unchanged.

### Fixed

- **Logical-pixel footer breakpoints (`mods/routing/main.js`)**: resize handling checks the `360px` and `275px` thresholds after dividing the previous and new widths by the effective zoom. Crossing either threshold triggers a redraw even when the width changes by less than `1px`, so the selector and cost format no longer stay in the previous layout after a subpixel resize.

## [0.16.11] - 2026-12-10

### Added

- **Unmasked plan & `API` tier micro-badges (PR #18, `@KOP-XIAO`; `mods/routing/stage.js`, `mods/routing/quota.js`, `mods/routing/popovers.js`, `mods/routing/requests.js`, `mods/routing/utils.js`, `mods/routing/main.js`)**: in unmasked mode, Stage corner micro-badges appear only for non-basic tiers on seat pills at least `84px` wide. The Quota title and sub-row, hover cards and expanded request try rows use inline micro-badges. With no explicit plan, `API` is the fallback for `key`, `api`, `api_key` and `apikey` kinds and for `plan`, `balance` and `provider` kinds without a username. A known identity with no quota user or alias match does not borrow the provider's sole quota entry. Historical try snapshots take precedence over live ones, light and dark themes get high-contrast variants, and `max_w` truncation and independent conflict-avoiding badge IDs keep rows tidy. Masked mode hides all plan micro-badges and suppresses the recognised API-type labels (`key`, `api`, `api_key`, `apikey`, `provider`) in `#acct-hover-card`; quota aliases, including user-defined aliases, still follow the existing display rules.
- **Daily Magpie usage stats in the footer (`Today TOK / $`) (PR #18, `@KOP-XIAO`; `mods/routing/quota.js`, `mods/routing/gateway.js`, `mods/routing/main.js`, `mods/routing/utils.js`)**: the footer now shows today's token count and spend fetched from `GET /v1/magpie/usage?period=today`, with a pure-JS thousands-separator detail tooltip (hidden in Masked mode, falling back to `N calls`). The fetch uses a 20s `raceWithTimeout`, with at least 15s between attempts and a 5-minute backoff that clears the hot cache on `404`/`405`/`501`. While the panel is hidden, probes can run only if Alerts are enabled and background polling permits them. Probe updates request a redraw only when the panel is currently visible; while hidden they only mark it dirty. The footer ignores data from a previous local day, the next probe evicts it, and replies to requests that were in flight across local midnight are discarded. Narrow screens prioritise `$`/`TOK`.

### Changed

- **Bilingual README documentation polish (`README.md`, `README.zh-CN.md`)**: streamlined the English and Simplified Chinese READMEs into concise, reader-focused product guides, replaced internal state-machine variable traces with plain-language routing behavior, kept the logo, preview image and both one-line install commands, and condensed the instructions for the three gateway configurations (Localhost, Herdr Host and Direct URL).

### Fixed

- **Stage animation & trace/quota polling freeze recovery (`mods/routing/main.js`, `mods/routing/gateway.js`, `mods/routing/quota.js`, `mods/routing/requests.js`)**: added a frame-timer generation guard `_frameTimerGen` with `isFrameTimerAlive()`, callback exception capture and a watchdog with a 2s silence threshold plus one heartbeat of grace. `raceWithTimeout` wraps the I/O in `poll()`, `refreshAll()`, `fetchQuotas()` and `readMagpieConfigFile()` and the backoff in `sleepWithWaiters()`; it returns the original promise if no host timer can be armed. `poll()` has double `try/catch`, a 60s liveness watchdog and `pollEpoch` isolation. Nine request-filter click handlers pass `fromChild`: seven in expanded details and two inline (source and kind). Copy and row expansion do not pass it. In `notifyAll`, a failed `StageView` or `RequestsView` notification releases that child before attempting to wake the parent. The next parent render switches the released view back to inline rendering; if the parent wake fails, `notifyAll` marks the panel dirty so the next visible heartbeat can retry.

## [0.16.10] - 2026-12-09

### Added

- **Request list compact `kind` chips, interactive detail/row inline tag filters & monospace timestamps (PR #17, `@KOP-XIAO`; `mods/routing/requests.js`, `mods/routing/utils.js`, `mods/routing/main.js`, `mods/routing/stage.js`, `mods/routing/gateway.js`, `tests/panel.test.mjs`, `tests/harness.mjs`)**: collapsed request rows now render compact `kind` chips via `shortKindLabel` (e.g. `ambient_suggestion_safety` → `amb·safe`), with narrow-column `64px` / wide-column `80px` `max_w` plus `.truncate()` so line-2 stats stay legible and the full kind remains available in expanded detail and hover tooltips. Expanded details and collapsed chips are now click-to-filter tags (`kind`, `affinity`, `effort`, `tier:fast`, `masked`), mutually exclusive with the agent/account/source filters and cleared together by `#clear-filter`. In Masked mode the redaction is limited to the custom diagnostic strings these tags carry — the folded row's custom `kind`, the expanded detail's `kind` / `why` / `effort`, and the corresponding `#clear-filter` label (kept case-faithful) — while their exact filter keys are preserved and known kinds keep their safe short labels. Request timestamps render in Herdr's bundled `JetBrains Mono` at `9.5px` (dotted zero, tabular advance) with `layoutRowHeader` width budgeting updated. Monochrome agent SVG icons in request rows are tinted with `hueOf(agent)` to match Stage pills.

### Changed

- **Light-theme 12-colour palette, deepened for contrast (`mods/routing/utils.js`, `mods/routing/stage.js`, `mods/routing/popovers.js`, `mods/routing/requests.js`)**: added `PALETTE_LIGHT`, the same twelve hue families as `PALETTE` darkened so every swatch keeps at least `4.0:1` contrast against the light panel `#f8fafc` (`>= 4.2:1` against `#ffffff`); dark themes stay on the original `PALETTE` untouched. `hueOf(id, isLight)` now selects the palette from the live theme and is applied uniformly to request-row monochrome icons, Stage pills/wires, hover cards, the Quick Switch model/effort menu and `liveSeats`. Fixed in-place theme switching so the `statusPalette` and `surfaceTokens` memos re-check the light flag / a surface token signature instead of serving stale colours or panel/card/pill backgrounds after a same-identity theme flip.
- **Release gate triggers (`.github/workflows/release-gate.yml`, `scripts/release-check.sh`)**: `on.push` now also matches `tags: ['v*']`. Pull requests and pushes to `main` run `scripts/release-check.sh --ci` (new mode: JS syntax, JSON validity, README/RECIPE release-version pins, mods QuickJS purity and the no-scrollbar-API scan, and `tests/*.test.mjs` with updaters required, zero failures and zero skips — no release-state checks, so an unbumped VERSION and a dirty tree no longer go red on ordinary `main` pushes). `v*` tag pushes now first run a "Verify release tag" step that checks the tag matches `VERSION` (`v$(cat VERSION)`), is an annotated tag, and sits on the `origin/main` ancestor chain, then run the full `release-check.sh --out dist` and upload the four release assets. `workflow_dispatch` is unchanged: `mode != 'published'` runs `release-check.sh --out dist` plus upload, `mode == 'published'` runs `release-check.sh --published` (optionally with an explicit version). `windows-gate` steps are unchanged and now also run on `v*` tag pushes.

### Fixed

- **Prototype-safe lookups (`mods/routing/utils.js`, `mods/routing/requests.js`)**: lookup tables used by kind labels, effort aliases and colour maps now match only own keys, so an unknown `kind` or `effort` — including `constructor` or `__proto__` — safely falls back to the text itself (an unknown `effort` gets the default tone) instead of reading an `Object.prototype` member and tripping GPUI error boundaries.
- **Blank `kind` / `why` / `effort` boundaries and split affinity keys (`mods/routing/utils.js`, `mods/routing/requests.js`)**: tag matching rejects blank `kind` and `effort` values, and `routeAffinityTag` now separates `affinity:kept` from `affinity:why:<why>` (defaulting an empty `why` to `rerouted`) so kept and rerouted affinities never collide in the filter.
- **End-to-end masking in the request list (`mods/routing/requests.js`, `mods/routing/main.js`, `mods/routing/utils.js`)**: in Masked mode the newly diagnostic strings are redacted end to end — the folded row's custom `kind`, the expanded detail's `kind` / `why` / `effort`, and the `#clear-filter` chip for those tag filters (which stays case-faithful and fully redacted even when the tag filter matches zero routes) — along with bare-domain providers (`nonLoopbackProviderHost`) and sentence-final domain boundaries; the `doneRowModel` cache key now includes the redact-host context so switching gateways that preserves the same route object invalidates the cache and repaints immediately.

## [0.16.9] - 2026-12-09

### Fixed

- **Narrow stage seat-pill truncation, request source-kind contrast & light-theme green status dots (`mods/routing/stage.js`, `mods/routing/requests.js`, `mods/routing/utils.js`, `mods/routing/popovers.js`, `mods/routing/quota.js`)**: calibrated stage seat-pill CoreText sizing via `pillTextW()`, switched `acctPillLayout()` narrow allocation to ~50/50 water-filling fair share, and replaced manual JS `fitText()` + right-side `.max_w()` clipping on `#acct-pill-*` with native GPUI `.truncate()` + flexible `flex_1()` model fill so short seat names like `ChatGPT` stay intact at narrow widths without stranding trailing whitespace. Upgraded non-routing request source-kind chips (`guardian`, `sys`, etc.) in both request rows (`#req-kind-*`) and expanded details (`#detail-kind-*`) to theme-aware high-contrast indigo accents (`#4338CA` light / `#A5B4FC` dark, `8.5px` medium). Added `pal.okDot` (`#16a34a` light / `#34d399` dark) to `statusPalette()` and `barColor` to `quotaWindowBarSpec()` so `4–5px` status dots (`#req-dot-*`, `#gateway-toggle-dot`, try dots, quota dots) and quota bar fills match the rest of the light-theme green palette while keeping `#15803d` WCAG AA text contrast.
- **Icon parity audit follow-ups (`mods/routing/utils.js`, `tests/stage.test.mjs`, `tests/quota.test.mjs`)**: `pi-desktop` is no longer a `CLI_AGENT_ALIASES` entry pointing at `pi`, so it stays its own CLI (`resolveCliAgent("pi-desktop") === "pi-desktop"`) with its own `pi-desktop.png` icon and a distinct `Pi Desktop` label instead of borrowing Pi's model list and config; the client/relay display regexes added with the icon backfill (`deepseek-harness`, `qwenpaw`, `cherrystudio`, `302ai`, `lmstudio`, …) moved out of the exported `ICON_PATTERNS` into an internal `EXTRA_ICON_PATTERNS` consulted only as the last step of `resolveIconNameRaw()`, so `quotaFamilies()` aggregates pools over the pre-backfill model-family baseline again and `DeepSeek`/`DeepSeek-Harness` (and `Qwen`/`QwenPaw`) pools no longer split into separate families; the alias fallback in `resolveIconNameRaw()` is now reachable because the same-target `BUILTIN_ICONS` duplicate entries (`claude-code`, `claudecode`, `cc`, `gemini-cli`, `agy-cli`, `deepseek-harness`, `oc`, `factory`) were removed — all alias results are unchanged; `kirocrew` no longer forces `kiro-color` and follows upstream Magpie's `generic` mapping (`kiro` keeps its own icon); the icon asset regression test now also walks `mods/routing/icons/` in reverse (every disk `.png` in `PNG_ICONS`, every disk `.svg` in `MONO_SVGS`, a same-named PNG colour source, or a known panel UI glyph).

### Added

- **DeepSeek Harness (`dsh`) client icon & full Magpie agent/provider icon parity (`mods/routing/icons/*`, `mods/routing/utils.js`)**: added a dedicated `64×64` `dsh-color.png` app icon for DeepSeek Harness (`dsh` / `deepseek-harness`) and backfilled 146 missing Magpie agent and provider icons (90 `64×64` color PNGs + 56 monochrome SVGs) covering CLI agents (`zed`, `vscode`, `raycast`, `obsidian`, `hermes`, `droid`, `qoder`, `cherrystudio`, `deveco`, `mimocode`, `commandcode`, `openclaw`, `qwenpaw`, etc.) and vendor/relay/local presets (`302ai`, `lmstudio`, `llamacpp`, `nebius`, `zai`, `modelscope`, etc.); added `CLI_AGENT_ALIASES` fallback in `resolveIconName()` so aliases (`cc`, `oc`, `claudecode`, `gemini-cli`) resolve to their canonical icons, and expanded `AGENT_LABELS` and `CLI_AGENTS` to match current Magpie agents.

## [0.16.8] - 2026-12-08

### Performance

- **Retained `RequestsView` child entity & cached root visibility (`mods/routing/main.js`, `mods/routing/requests.js`, `mods/routing/stage.js`, `mods/routing/gateway.js`)**: extracted `#requests-wrap`, `#requests-list`, and `Scrollbar.vertical("requests-list")` into a retained `RequestsView` nested entity (`REQUESTS_HOSTS` + `renderRequestsSection()` with error-boundary forwarding matching `StageView`), switched steady-state `renderBody()` visibility reads to `_visCache` (`readVisibility(false)` while visible, re-probing immediately on hidden-to-visible reveal), and routed hover/menu-only redraws through `notifyRootAndStage()` while keeping `notifyAll(cx, fromStage)` and `#filter-active` / `#filter-errors` wired to `notifyRequests()`, eliminating 40-row request list rebuilds and synchronous `layout()` FFI serialization on quota hover and menu toggles.
- **Brand PNG icon downsizing (`mods/routing/icons/arkapi.png`, `mods/routing/icons/crush.png`, `mods/routing/icons/pig.png`)**: downscaled oversized multi-color brand PNG icons with Pillow LANCZOS RGBA resampling to meet the `<= 64x64` guideline (`arkapi.png` `256x256` → `64x64`, `crush.png` `128x124` → `64x62`, `pig.png` `128x104` → `64x52`).

### Changed

- **GPUI `overflow_*_scrollbar()` footgun guard (`scripts/release-check.sh`, `tests/harness.mjs`, `tests/quota.test.mjs`)**: enforced the `AGENTS.md` scrollbar redline structurally by rejecting uncommented `overflow_y_scrollbar()`, `overflow_x_scrollbar()`, and `overflow_scrollbar()` calls in `scripts/release-check.sh`'s `mods/*.js` purity scan and throwing immediately in the `tests/harness.mjs` GPUI element recorder.
- **Internal cleanliness pass & `make check` gate (`Makefile`, `AGENTS.md`, `mods/routing/main.js`, `mods/routing/gateway.js`, `mods/routing/stage.js`, `mods/routing/quota.js`)**: pure internal equivalence convergence with all pixel budgets and dispatch behavior 100% unchanged. Merged the cx-resolution chains onto one `Routing.rootCx(fallbackCx = null)` method preserving the same `_rootCx > _pollCx > fallback > _asyncCx` priority at every site; the two `spawnAction(_rootCx || _pollCx || _asyncCx || cx2, ...)` menu call sites in `stage.js` keep their inline resolution to maintain `_asyncCx` priority over the event `cx2`, and the polling-specific `_pollCx || cx || _asyncCx` chains are untouched. Removed the local `AGENT_CHROME` shadow inside `acctPillLayout()` in favor of the module constant; extracted `QUOTA_CHIP_COUNT_PAD_X` / `QUOTA_CHIP_COUNT_EST_EXTRA` named constants for the collapsed `xN` badge width budget and `QUOTA_MORE_BADGE_RESERVE` for the `+N` overflow badge reserve, keeping all estimated chip widths and pixel budgets identical to before; added a `rootCx()` 4-level priority unit test and unified `make check` entrypoint.

## [0.16.7] - 2026-12-08

### Fixed

- **Agent menu fast-path/CLI race hardening & short-viewport scrolling (`mods/routing/gateway.js`, `mods/routing/popovers.js`)**: hydrated `currentEffort` from `agents[cliAgent].effort` in `fetchAgentMenuFast()`, passed provider prefixes to `shortModelName()` fallbacks, checked `statusRes`/`modelsRes` exit codes in `fetchAgentMenuData()` to preserve prior cached fields on partial failure without poisoning `_agentMenuCache` with empty `models: []`, cleared `_agentMenuInflight` on successful `setAgentModel()`/`setAgentEffort()` writes with `fetchWriteSeq` stale-read rejection, and switched `#agent-menu-popover` to outer vertical scroll when `agentPos.maxH < agentChromeH + 48`.
- **Root `Routing` frame-timer/action `cx` ownership, `StageView` error boundary & shorthand `rgba()` (`mods/routing/main.js`, `mods/routing/stage.js`, `mods/routing/gateway.js`, `mods/routing/utils.js`)**: bound `ensureFrameTimer()` and `spawnAction()` fallbacks to `this._rootCx || this._pollCx`, routed `StageView.render()` recovery timers and notifications through `host._rootCx` so `#routing-error-boundary` mounts on 2-arg `timer.after` hosts, and expanded `#rgb` / `#rgba` shorthand hex inputs in `rgba()` while keeping a zero-regex fast path for `#rrggbb` / `#rrggbbaa`.

## [0.16.6] - 2026-12-07

### Fixed

- **Root `Routing` redraw from `StageView` via task-bound `_rootCx` (`mods/routing/main.js`, `mods/routing/stage.js`, `mods/routing/gateway.js`)**: captured the `Routing`-owned `AsyncContext` (`this._rootCx`) from `Routing.init()`'s `cx.spawn(...)` task (with `_frameTimer` / `_idleTimer` fallback) instead of relying on the unbound dynamic `initCx` (`this._asyncCx`) which resolves `StageView` during child view callbacks; updated `notifyStage()`, `notifyAll()`, `StageView` agent menu triggers (`scheduleAgentMenuPrefetch` and `openAgentMenu`), and `openAgentMenu`'s `notifyMenu()` to prefer `this._rootCx || this._pollCx || this._asyncCx`, ensuring clicking `⋯` or right-clicking an agent pill opens `#agent-menu-popover` at 0ms without requiring mouse movement.

## [0.16.5] - 2026-12-07

### Fixed

- **Multi-account `xN` badge vertical alignment & width budget (`mods/routing/quota.js`, `mods/routing/popovers.js`)**: replaced bare Unicode `×N` text in collapsed `quota-chip-*` summary pills with centered, borderless compact micro-badges (`px(2)`, `rounded(3)`) and in `quota-hover-card` titles with centered, bordered micro-badges (`px(4)`, `py(0.5)`, `rounded(4)`, `border(1)`), both using pure ASCII `xN` (`items_center`, `justify_center`, `flex_none`, `whitespace_nowrap`), and added the `+2px` width allowance to `quotaPanelModel()` chip width estimation.

## [0.16.4] - 2026-12-07

### Changed

- **Stage agent hover card footer hint (`mods/routing/stage.js`)**: dropped the redundant `Right-click to switch model / effort` suffix, keeping only `Click pill to filter` / `Click pill to clear filter`.

### Fixed

- **Agent menu `_asyncCx` dispatch, `{ owner }` compatibility fallback & root redraw (`mods/routing/main.js`, `mods/routing/stage.js`, `mods/routing/gateway.js`)**: restored `this._asyncCx || cx2` dispatch for `StageView` agent hover prefetch, right-click, and `⋯` triggers so `#agent-menu-popover` does not fail on short-lived `StageView` contexts; added automatic fallback from `{ owner }` options to 1-arg `spawn()` / 2-arg `timer.after()` (plus direct `run(cx)` fallback) on hosts that reject options objects, and added `this._asyncCx.notify()` fallback redraws in `openAgentMenu()`.

## [0.16.3] - 2026-12-07

### Fixed

- **Cross-view `owner` binding, HTTP fast path & single-CLI model switch (`mods/routing/main.js`, `mods/routing/gateway.js`, `mods/routing/stage.js`)**: passed `{ owner: this }` in `Routing.spawnAction()` and agent-menu `timer.after()` calls (with live event `cx2` forwarded from `StageView`) so `#agent-menu-popover` redraws the root `Routing` view at 0ms; added a 15s fresh-cache window (`AGENT_MENU_FRESH_MS`), concurrent HTTP `/v1/magpie/agent-models` + `/v1/models` fast path (`fetchAgentMenuFast()`) with authoritative CLI calibration, and single-CLI `setAgentModel()` resolution without spawning a second `magpie <agent>` status process.

## [0.16.2] - 2026-12-07

### Fixed

- **Agent quick-switch menu SWR caching, in-flight deduplication & hover prefetch (`mods/routing/main.js`, `mods/routing/gateway.js`, `mods/routing/stage.js`)**: added a 32-entry `(targetEpoch, cliAgent)` SWR cache (`_agentMenuCache`), 30s failure negative cache (`_agentMenuFailAt`), shared `fetchAgentMenuData()` in-flight deduplication (`_agentMenuInflight`), `setAgentModel()`/`setAgentEffort()` cache synchronization, and 120ms debounced hover prefetch (`scheduleAgentMenuPrefetch()`) so opening `#agent-menu-popover` renders cached models and effort immediately without blocking on cold CLI launches.
- **Agent pill `⋯` button flow layout & hover name truncation (`mods/routing/stage.js`)**: converted `agent-menu-btn-*` from an overlapping `.absolute().right(3)` overlay to a `.flex_none()` flex child, added `.flex_1()` to the label container, boosted `⋯` contrast, reserved `22px` for writable CLI agents in pill width calculation so short names do not collapse on hover, and reserved `22px` from the hover label width budget so long agent names truncate cleanly without overlapping `⋯`.

## [0.16.1] - 2026-12-07

### Performance

- **Single-object quota signature, bounded caches & stage fast-paths (`mods/routing/quota.js`, `mods/routing/main.js`, `mods/routing/stage.js`, `mods/routing/utils.js`)**: replaced test-specific `trackQuotaMut` property hooks and incomplete `_quotaVer` invalidation on in-place quota mutations, accepting one O(data) signature pass per frame for correctness, in `quotaPanelModel()` with `hashQuotaInputs()`, a single-object structural signature (no per-field allocation) covering all consumed fields and order arrays (while ignoring hover/drag/busy UI churn); switched `rgba()` memoization to a 4096-entry FIFO `Map` to eliminate 1024-slot saturation lockup, and added >50%-capacity LRU touch in `VersionedIconMap.get()` without bumping `_hmVer`; removed per-frame allocations in `recompute()` / `stable()` and `derivedViews()` (6-slot flat reference snapshot comparison), and keyed `_seatMemo` by try object (`{ r, out }`) to stop multi-try single-slot thrashing.

### Fixed

- **Multi-window `tabs-routing` panel cache & write merging (`mods/tabs-routing/main.js`)**: kept zero-`localStorage` cached reads on steady-state renders via `getSavedPanels(fresh = false)` while updating `savePanel()` to check `checking()`, merge against `getSavedPanels(true)`, and update `_panelsRaw` / `_panelsCache` only after `localStorage.setItem()` succeeds, preventing cross-window clobbering and cache divergence on storage errors (and refreshing on space switches in `syncPanel()` without per-frame `getItem` overhead).

## [0.16.0] - 2026-12-06

### Added

- **Direct `⋯` model/effort menu trigger on agent pills (`mods/routing/stage.js`)**: left-clicking the hover `⋯` button on any agent pill now opens the quick-switch model and reasoning-effort menu directly.
- **Keyboard focus cycling & two-step remote gateway removal (`mods/routing/popovers.js`)**: `#add-gateway-form` now supports `Tab` / `Shift+Tab` sequential field focus cycling, and remote gateway delete buttons widen to a `20px` hit target with two-step inline confirmation (`×` → `Remove?`).
- **Offline privacy toggle & empty-stage hint (`mods/routing/main.js`, `mods/routing/stage.js`)**: added a `Masked` / `Shown` toggle (`#toggle-masked`) directly to the offline error action bar, and added a centered `"Waiting for routed requests…"` hint when the stage is empty.

### Performance

- **Render-hotpath & cache stability (`mods/routing/utils.js`, `mods/routing/stage.js`, `mods/routing/requests.js`)**: fixed `rgba()` continuous float alpha cache poisoning by keying on quantized `0..255` integer `alphaByte`; updated `recompute()` to shallow-compare and reuse stable references (eliminating 40-row completed-request `WeakMap` and `_geoCache` misses) and unified `_flatCache` keys; added a 512-entry cap to `VersionedIconMap`.
- **O(1) quota versioning, idle-timer elimination & hidden fast-paths (`mods/routing/quota.js`, `mods/routing/main.js`, `mods/tabs-routing/main.js`)**: replaced per-frame full FNV-1a hashing and 8 unrelated invalidation fields in `quotaPanelModel()` with O(1) `_quotaVer`; eliminated the idle 30 FPS tick timer in default `minimal` style and removed dead code `flier()`; cached `tabs-routing` state in memory to avoid per-frame synchronous `localStorage` reads and parses; skipped redundant root renders and 800ms spinner waits while hidden.

### Fixed

- **Boot-switch race, self-healing polling & lifecycle guards (`mods/routing/gateway.js`, `mods/routing/main.js`, `mods/routing/updater.js`, `mods/tabs-routing/main.js`)**: guarded `poll()` with `targetDiscovering` and unified `_restartLiveLoops()` to drain all four waiter queues; wrapped `poll()` in outer `try/finally` with `sleepWithWaiters()` so exceptions cannot wedge polling; ignored corrupt `localStorage` backups when `config.json` is absent so `configError` does not lock up; restored `cliControlState()` and `Start Magpie` after non-default-port auto-discovery; added `targetEpoch` and `_closed` guards to `setAgentModel`, `setAgentEffort`, `updater.js`, and `tabs-routing`, plus a 10s timeout on `loadHcMachines()` with `timer.after` throw fallback.
- **Narrow/short viewport layout & text truncation (`mods/routing/main.js`, `mods/routing/popovers.js`, `mods/routing/quota.js`, `mods/routing/requests.js`)**: prevented `#toggle-masked` clipping in narrow `280px` `Requests` headers; aligned `yieldForBrand` and popover width calculations to true `viewportWidth()` so the version capsule is not occluded at `315–348px`; let expanded `#quota-body` flex-shrink on short windows (`<= 440px`) to keep `Requests` visible; stopped folded empty Quota from permanently showing `"Loading provider quotas…"`; appended ellipsis `…` in `fitText()` and switched completed-row stats to `.truncate()`.

### Security

- **Provider email masking & diagnostic redaction (`mods/routing/utils.js`, `mods/routing/quota.js`, `mods/routing/popovers.js`, `mods/routing/updater.js`)**: added `safeProviderName()` to redact `@`-bearing provider titles across expanded Quota headers, folded summary chips, and hover cards; passed `updateMod()` failures and version-capsule / Release Notes errors through `redactDiagnosticText()`; expanded `redactDiagnosticText()` to scrub `api_key=`, `socks5://`, `wss://`, `file://`, `lookup <host>:`, space-containing Windows/Unix user paths, and `this.remote`.
- **Origin, CLI token, path traversal & installer hardening (`mods/routing/utils.js`, `mods/routing/gateway.js`, `mods/routing/updater.js`, `install.sh`, `install.ps1`)**: tightened `isLoopbackOrigin()` to reject `?token=` query strings, converted `isSafeCliToken()` to a strict allowlist, and blocked `..` traversal in `readMagpieConfigFile()`; quoted paths containing spaces when `install.ps1` invokes `herdr-app check`; locked updater and installer `curl` calls to `--proto =https --proto-redir =https --` with Unix `trap` cleanup for `.new` staging files.

### Upgrade

- The `Magpie` layout ships unchanged at `0.16.0` alongside the updated `routing` and `tabs-routing` mods. Upgrade in-panel via the one-click version capsule (`↑ v0.15.9` → `0.16.0`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.9] - 2026-12-06

### Fixed

- **Compact top-bar gateway label & auto-generated host-address filtering (`mods/routing/utils.js`, `mods/routing/popovers.js`)**: fixed migrated single-target `config.json` and persisted gateway entries whose auto-generated `<host> · <domain>:<port>` labels were treated as custom names, overflowing the unified top-bar split control (`#header-control-group`) and potentially bypassing `Masked` redaction; added `isAutoRemoteLabel()` to strip auto-generated labels during both config normalization and top-bar/menu rendering (`gatewayToggleSpec()`, `gatewayItemDisplay()`), restoring the compact `[● <host> ⌄ | ↻]` capsule while preserving genuine hand-written aliases (e.g. `Studio Canary`).

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.9` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.8` → `0.15.9`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.8] - 2026-12-06

### Fixed

- **Deterministic LF release archives & Windows CI reliability (`.gitattributes`, `scripts/release-check.sh`, `tests/harness.mjs`)**: enforced LF line endings for `.gitattributes` and passed `git -c core.autocrlf=false archive` in `scripts/release-check.sh` so release tarballs built on Windows match Linux `git archive` byte for byte; resolved Windows 8.3 short `TMPDIR` paths via `fs.realpathSync.native` in `tests/harness.mjs` so `windows-latest` CI passes cleanly.

### Upgrade

- Republishes `0.15.7` with a byte-exact LF release archive (`herdr-magpie-0.15.8.tar.gz`) verified by `scripts/release-check.sh --published`. The `Magpie` layout, `routing`, and `tabs-routing` mods carry no functional changes from `0.15.7`. Upgrade in-panel via the one-click version capsule (`↑ v0.15.7` → `0.15.8`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.7] - 2026-12-06

### Fixed

- **Windows installer GUI-subsystem `herdr-app check` & pre-overwrite validation (`install.ps1`, `install.sh`)**: fixed `install.ps1` invoking the Windows GUI-subsystem `herdr-app.exe` via `&` under `Set-StrictMode` (which crashed local installs on unset `$LASTEXITCODE` and silently bypassed failed checks during `irm | iex`), switching to `Start-Process -Wait -NoNewWindow -PassThru` with explicit `.ExitCode` checking; moved `herdr-app check` ahead of overwriting `$HERDR_HOME` in both installers so broken mods never clobber a working install.
- **Atomic `VERSION` swap & offline update error surfacing (`mods/routing/updater.js`, `install.sh`, `install.ps1`)**: delayed writing `mods/routing/VERSION` until after both `tabs-routing/main.js` and `routing/main.js` atomically swap into place (with retry + temp cleanup on Windows and `EXIT INT TERM` trap + lowercase SHA-256 normalization on Unix), preventing half-failed updates from permanently locking the self-updater; surfaced network errors from `checkLatestResult()` inside `updateMod()` instead of silently returning.
- **Gateway polling, config recovery & multi-window persistence (`mods/routing/gateway.js`, `mods/routing/main.js`, `mods/routing/quota.js`, `mods/routing/popovers.js`)**:
  - Merged PR #13: isolated `pollQuota()` across gateway switches via `quotaPollEpoch`, hot-reloaded repaired/deleted `config.json` and restarted hung `poll()` on `retryGateway()`, and fixed short-viewport `#gateway-menu-popover` bottom clipping without nested scrollbars.
  - Preserved externally/multi-window added `gateways` during `persistGatewaysConfig` after hydration instead of overwriting them with stale memory state.
  - Bumped `pollEpoch`/`quotaPollEpoch` and drained waiters when `retryGateway()` transitions from `configError` into Demo mode, isolated live update/release-note state in `loadDemo()`, restored `_menuFocus` in `cancelAddGateway()` so `Escape` dismisses the menu, guarded `startMagpie()` lock release with `_startGatewaySeq` and Windows `Start-Process -ErrorAction Stop`, and enabled right-click dismissal on `#popover-backdrop`.
- **Formatting, redaction & sidebar safety (`mods/routing/utils.js`, `mods/tabs-routing/main.js`)**: guarded `fmtUntilText` against invalid timestamps (`in NaNd`), validated finite non-negative bounds in `toksPerSValue`/`cacheHitValue`, redacted forward-slash Windows user paths in `redactDiagnosticText`, and wrapped `tabs-routing` `savePanel()` `localStorage.setItem` in `try/catch`.
- **Windows test suite, CI gate & line endings (`.gitattributes`, `.github/workflows/release-gate.yml`, `tests/*`)**: enforced LF for `*.sh` and `VERSION` files, added a `windows-latest` CI gate, replaced `sha256sum` with Node `crypto` in `tests/harness.mjs`, cleaned up `globalThis.__herdrMagpie` and unclosed poll loops to eliminate the 1.12 GB test memory spike, and fixed Windows path-separator deadlocks and CRLF/MSYS2 test issues.

### Upgrade

- The `Magpie` layout ships unchanged at `0.15.7` alongside the updated `routing` and `tabs-routing` mods. Upgrade in-panel via the one-click version capsule (`↑ v0.15.6` → `0.15.7`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.6] - 2026-12-06

### Added

- **Read-only virtual gateway switcher preview in offline Demo mode (`{"demo": true}`)**: wired `#gateway-toggle` and `#gateway-menu-popover` into Demo mode with pure in-memory, zero-network, zero-disk-write switching across virtual gateways seeded in `mods/routing/demo.json` (`Localhost`, `studio`, and same-host multi-instance `Studio Canary`), displaying a `Demo mode · read-only preview` hint inside the popover while hiding delete controls and the add-gateway form.
- **Multi-conversation demo color bars (`mods/routing/demo.json`)**: added 3 distinct-color virtual `session` / `conv` identifiers across demo request rows so the default preview showcases `3px` text-free conversation color bars alongside expanded detail card filter pills.

### Changed

- **Refreshed `README.md`, `README.zh-CN.md`, and `RECIPE.md`**: updated documentation to reflect the unified top-bar split control (`#header-control-group`), optional `Port / URL` same-host multi-instance Herdr Host support, text-free conversation color bars, and the complete module file tree.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.6` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.5` → `0.15.6`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.5] - 2026-12-06

### Changed

- **Unified top-bar gateway switcher and refresh into a `22px` split control (`#header-control-group`)**: refactored `#gateway-toggle` and `#refresh-all` in `mods/routing/main.js` and `mods/routing/popovers.js` into an integrated `22px` native split control, replacing the top-bar server rack icon (`server.svg`) with a `5px` status dot (`#gateway-toggle-dot` — green when online, gray when `offline`, red on `configError`) and a new micro `mods/routing/icons/chevron-down.svg`, while preserving the original circular dual-arrow `sync.svg` refresh icon and left-side `Magpie` version/upgrade capsule, and automatically hiding `#header-control-divider` when only one side is shown in `offline` or `demo` state.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.5` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.4` → `0.15.5`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.4] - 2026-12-06

### Fixed

- **Removed `:port` suffix from Herdr Host top-bar label**: updated `gatewayToggleSpec()` in `mods/routing/popovers.js` so `#gateway-toggle-label` displays only the plain hostname (or custom gateway name) instead of appending `:port` for explicit loopback ports on Herdr Host gateways, while preserving the full port and masked address details in the hover tooltip and expanded `#gateway-menu-popover` list.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.4` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.3` → `0.15.4`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.3] - 2026-12-06

### Fixed

- **Neutralized default `#gateway-toggle` and `#open-add-gateway` styling**: switched `#gateway-toggle` at rest from `t.accent` blue to neutral gray (`t.dim` when compact icon-only, `t.muted` when expanded with `#gateway-toggle-label`) across both `Localhost` and remote/custom gateways, let the child `server.svg` and `#gateway-toggle-label` inherit parent `text_color` so `.hover` brightens icon and label together to `t.foreground`, aligned the open-popover state (`gatewayMenuOpen`) with `#panel-routing` (`bg(t.selected)` + `text_color(t.foreground)` without the `1px` `t.accent` border shift) while keeping `pal.err` on `configError`, and softened `#open-add-gateway` (`+ Add remote gateway`) from `t.accent` to `t.muted` with neutral `.hover(s => s.bg(t.hover).border_color(t.selected).text_color(t.foreground))` styling.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.3` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.2` → `0.15.3`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.2] - 2026-12-06

### Added

- **Custom port/URL support for Herdr Host multi-instance gateways**: added `parseRemoteGatewayEndpoint` and the optional `#gw-remote-port-input-wrap` field inside `renderField` (with compact `<= 24` character placeholders), tracked `explicit` vs `auto` endpoint provenance via `_gatewayEndpointKey`, displayed explicit non-default loopback endpoints as `<host>:<port>` in `gatewayToggleSpec`, and automatically routed `localhost` with a custom port to **Direct URL**.

### Fixed

- **Fail-closed `remote: ""` compatibility & short-hostname diagnostic redaction**: preserved fail-closed behavior for `remote: ""` (`kind: "remote"` / `baseUrl: ""`) without falling back to `Localhost`, and tightened `redactDiagnosticText` with word-boundary matching so short hostnames no longer corrupt unrelated diagnostic words.
- **Startup discovery ordering, port-switch form preservation & `InputState` reactivity**: set `targetDiscovering` before starting trace/quota polling and cleared `_tracePauseWaiters` on transition, preserved the open gateway menu and form draft when `discoverGateway` switches ports, and wired `InputState` `change` events to trigger on-demand re-renders.
- **Popover layout, single-flight `hc machine ls`, & offline resize guard**: added single-flight deduplication and a 15s TTL to `loadHcMachines` while moving quick-add machine chips below `+ Add remote gateway`, eliminated double nested scrolling inside `#gateway-menu-popover` with calibrated 3-field form height, and removed the redundant offline resize width override.
- **Loopback origin path handling, strict `validateHerdrHost`, & `submitAddGateway` safety**: made `isLoopbackOrigin` compatible with URL paths, rejected IPv4 literals in `validateHerdrHost`, and added re-entrancy guards plus explicit `warning` notifications on save failure in `submitAddGateway`.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.2` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.1` → `0.15.2`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.1] - 2026-12-06

### Fixed

- **Styled `#add-gateway-form` inputs, focus-ring tracking, and horizontal overflow clipping**: gave headless `gpui-base` `Input.new(state)` fields inside `#gateway-menu-popover` explicit `25px` well containers (`#gw-host-input-wrap`, `#gw-url-input-wrap`, `#gw-name-input-wrap`) with `1px` focus-reactive borders (`_gwFocusedField` toggling between `t.accent` and `t.border` across `focus`/`blur`, mode switches, form resets, and `close()`), `9.5px` typography, compact dual-column `Host` / `Endpoint` / `Name` micro-labels, a unified segmented mode well (`#gw-mode-remote` / `#gw-mode-url`), and a soft tinted `#add-gateway-error` banner; shortened placeholders (`<= 20` chars) and added `.overflow_x_hidden()` + `min_w(0)` clipping on `#gateway-menu-popover` and `#add-gateway-form` (`formH` updated to `164` / `192`) so text never inherits window `16px` defaults or bleeds past the popover border.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.1` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.15.0` → `0.15.1`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.15.0] - 2026-12-06

### Added

- **Top-bar multi-gateway switcher (`#gateway-toggle` + `#gateway-menu-popover`)**: added a persistent gateway target button (`mods/routing/icons/server.svg`) to the left of `#refresh-all` whenever `!this.demo`, completely decoupled from `!this.offline`, `configError`, and `cliCtrl.writable` so unreachable or misconfigured panels can always switch back to `Localhost` or edit targets. Renders as a compact `20×20` icon button on default local loopback (`127.0.0.1:3425`, `localhost:3425`, `[::1]:3425`) or when yielding to brand hover on narrow panels (`<= 280px`), and expands inline with the active host/URL label otherwise.
- **`hc machine ls --json` quick-add & dual-mode gateway form**: opening `#gateway-menu-popover` queries `hc(["machine", "ls", "--json"])` in the background (filtering `local` and unsafe hostnames) to surface one-click `#quick-add-machine-*` chips, alongside an inline `+ Add remote gateway` form supporting both **Herdr Host** (`validateHerdrHost` + remote `gateway.json` discovery) and **Direct URL** (`parseDirectGatewayUrl` in pure ECMAScript without `new URL()`, reusing built-in `Localhost` on default `:3425` loopback URLs) with GPUI-compliant wrapped `Input` / lazy `InputState` lifecycle management.
- **Atomic CAS `config.json` persistence, BOM preservation, and corrupt-config backup**: serialized gateway saves through `_configWriteChain` using raw-byte `writeTextFile(path, next, expected)` snapshots (preserving leading `\uFEFF` BOM for CAS comparison and merging unknown top-level keys such as `stageStyle` and `backgroundPolling`) plus `localStorage` fallback synced only after valid `config.json` loads or verified saves; legacy single-target configs (`remote` or custom `baseUrl` without `gateways`) materialize alongside built-in `Localhost`, and corrupt `config.json` files are backed up to `config.json.bak` only when the user explicitly adds or deletes a gateway.

### Changed

- **Replaced top-bar single-host `magpie profiles` UI with multi-gateway switching**: removed `#remote-host-tag`, `#profile-toggle`, `#profile-menu-popover`, `loadProfiles`, `applyProfile`, and `parseProfiles` from `mods/routing` while keeping right-click stage agent pill model and reasoning-effort quick-switching (`openAgentMenu`, `setAgentModel`, `setAgentEffort`) unchanged across local and remote loopback targets.
- **Cross-gateway concurrency isolation & non-blocking startup**: `initTarget()` now marks `configReady = true` and starts `readModVersion()` immediately before slow remote `gateway.json` discovery settles; switching gateways during a slow boot probe immediately starts live `poll` and `pollQuota` loops via `_ensureLiveLoops()`, and `activateGatewayTarget()` isolates `gatewaySwitchSeq`, `targetEpoch`, `discoverySeq`, exclusive `pollEpoch` tokens (immediately retiring in-flight 35s `&wait=1` long-polls), `localProviderIcons` / `providerIcons`, and `discoverProviders(expectedEpoch)` across rapid switches.

### Fixed

- **Offline narrow/short-panel popover layout & 4s backoff menu stability**: `#routing-main` `on_size_change` now records zoom-adjusted panel width even while `#stage` is unmounted (`offline` / `configError`), `#gateway-menu-popover` switches to vertical scroll (collapsing `#gateway-menu-list` when `maxH < 260` while `#add-gateway-form` is open) and truncates long `#quick-add-machine-*` chips within narrow `240px` panels, and `poll()` error transitions close only `agentMenu` instead of calling `closeMenus()`.
- **Fail-closed gateway config validation, `curl` hardening, & `Masked` diagnostic redaction**: `normalizeGatewaysConfig()`, `poll()`, `refreshAll()`, and `fetchQuotas()` now fail closed on invalid modern or legacy `remote` / `baseUrl` / `activeGateway` targets without falling back to `:3425` CLI or issuing `curl` requests while keeping one-click `Localhost` recovery active; hardened gateway `curl` invocations with `["-g", "--proto", "=http,https", "-sS", ..., "--", url]`, masked non-loopback Direct URLs to `${scheme}://•••`, and scrubbed bare/bracketed non-loopback IPv6, IPv4, OpenSSL/c-ares DNS/certificate domains, and active gateway `extraHost` literals (preserving `HH:MM:SS` timestamps) from diagnostics and clipboard summaries.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.15.0` alongside the updated `routing` mod (preserving the existing 8-module layout plus `mods/routing/icons/server.svg`). Upgrade in-panel via the one-click version capsule (`↑ v0.14.1` → `0.15.0`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` (both single-target and multi-gateway) are preserved automatically.

## [0.14.1] - 2026-12-05

### Fixed

- **StageView error timer owner binding, `bare` prop fallback, and full `_closed` teardown**: `StageView.render()` now schedules its error-boundary notification timer with `{ owner: host }` and safe `(host._asyncCx || cx2)?.notify?.()` guards so GPUI wakes the root `Routing` view rather than the nested `StageView` entity; `Routing.renderBody()` keeps `_stageDirtyOnShow` armed if `timer.after` throws; `Routing.update()` falls back to `notifyStage()` if `set_props` throws; and `Routing.close()` sets `_closed = true`, drains parked poll/backoff/sleep queues, nulls released `requestsScroll` and `_menuFocus` handles, and short-circuits in-flight `initTarget`, `poll`, `pollQuota`, `refreshAll`, `fetchQuotas` (including `cx.sleep` cancellation during the 800ms busy-hold tail), `spawnAction` / `recoverFromRenderError` / `retryGateway`, Magpie CLI actions, and self-update / release-notes continuations without throwing or firing stale toasts on closed contexts.
- **Tight row-0 stage hover fallback, `48px` minimum readable height, and short-viewport popovers**: `placeHoverCard()` now falls back to `triggerBottom + 6` directly beneath top-row stage pills when `desiredBelow` below the full stage is cramped, suppresses passive hover cards (`null`) instead of rendering crushed `< 48px` sliver boxes on ultra-short panels, clamps `#agent-menu-popover` and `#profile-menu-popover` within ultra-short `panelH` via `effMin`, caps `#profile-menu-list` (`max_h` + `overflow_y_scroll`) even before initial height measurement, and marks `#quota-hover-card` account subcards `flex_none`.
- **Clean remote top-bar tooltip and steady-state `VersionedIconMap` stage isolation**: kept the single-badge header layout when remote profiles are unlocked while surfacing `${remoteLabel} · Switch Magpie routing profile` on `#profile-toggle` (and `${remoteLabel}` on `#remote-host-tag` when no profiles exist), and short-circuited identical `VersionedIconMap.set()` writes so routine `fetchQuotas()` refreshes skip redundant `StageView` repaints when provider icons are unchanged.

### Upgrade

- The `Magpie` layout and `tabs-routing` mod ship unchanged at `0.14.1` alongside the updated `routing` mod. Upgrade in-panel via the one-click version capsule (`↑ v0.14.0` → `0.14.1`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.14.0] - 2026-12-05

### Added

- **Remote loopback CLI quick-switch & profile controls**: when `mods/routing/config.json` sets `"remote"` against the remote machine's loopback Magpie gateway (`127.0.0.1:3425`, `localhost:3425`, `[::1]:3425` — default, explicit, or discovered via `gateway.json`), `cliControlState()` now unlocks right-clicking agent pills (`openAgentMenu`, `setAgentModel`, `setAgentEffort`) and switching top-bar profiles (`loadProfiles`, `applyProfile`) over `herdr-core` on that remote host, while keeping desktop GUI/daemon launches (`#open-magpie` / `openMagpiePanel`, `#start-magpie` / `startMagpie`) strictly local-only and keeping non-loopback remote addresses read-only.
- **One-click diagnostic summary copy in expanded request drawers**: expanded `#req-detail-*` cards now include a `#detail-copy-*` button (`formatRouteDiagnostic`) that copies route timing, prompt context, rule, source, and per-try breakdown lines to the clipboard with automatic privacy redaction when `Masked` is enabled, guarding against missing or throwing `write_to_clipboard` handlers and clearing transient `Copied` timers across `switchTarget()`, `clearRenderErrorState()`, and `close()`.
- **Magpie 0.1.5721 CLI agent allowlist & `backgroundPolling` config example**: added native CLI support for `pig`, `kimi-code`, and `grok-build` (plus the `factory` → `droid` alias), documented `"backgroundPolling": "all"` in `mods/routing/config.example.json` and both READMEs without overriding `localStorage` `stageStyle`, and surfaced the active `backgroundPolling` mode in `#toggle-alerts` tooltips.

### Changed

- **Retained `StageView` child entity for 30 FPS animation isolation**: isolated stage curves, beams, port dots, and birds into a retained `StageView` nested entity (`cx.new`) so steady 30 FPS `Stream` and `Magpie` animation frames repaint only the stage canvas without rebuilding `Agent Quota` or `Requests` trees.
- **Viewport-aware popover clamping and dynamic `quota-body` height budgeting**: click menus (`#agent-menu-popover`, `#profile-menu-popover`) clamp vertical layout via `clampPopoverLayout()` with scrollable `.flex_none()` item lists, error-banner height deduction, and `Escape` dismissal (`keyNameOf`), while expanded `#quota-body` scales `max_h` dynamically from `viewportHeight()` (`_rawPanelHeight / zoom`) so `Requests` remains visible on short or zoomed panels.

### Fixed

- **Trigger-disjoint passive hover card placement (`placeHoverCard`)**: `#quota-hover-card`, `#acct-hover-card`, and `#agent-hover-card` now flip cleanly above their trigger (`#quota-panel` or hovered stage pill) or stay strictly below `[triggerTop - 4, triggerBottom + 4]` without unreachable scroll wrappers, eliminating 60Hz hover-oscillation flicker on short viewports.
- **Retained `StageView` state synchronization, error boundary recovery, and `close()` cleanup**: synchronized `StageView` across `openAgentMenu` and `#profile-toggle` hover clears, `switchTarget`, hidden-to-visible flight retirement (`_stageDirtyOnShow` across both `onIdleHeartbeat` and `renderBody` micro-frame flushes), `fetchQuotas` provider icon updates, and `bare` prop updates (`set_props`); forwarded `StageView.render()` exceptions to `#routing-error-boundary` while online and auto-cleared `_stageRenderError` across async `#error-boundary-retry`, `switchTarget`, `loadDemo`, `applyTraceSnapshot`, and `offline` transitions; and updated `Routing.close()` to cancel `_updateTimer`, reset brand hover timers, and release scroll, focus, and stage handles.
- **Two- and three-column `magpie models` effort parsing**: updated `parseAgentModels()` to recognize all reasoning effort tiers (`off`, `none`, `min`, `minimal`, `low`, `med`, `medium`, `normal`, `default`, `high`, `xhigh`, `x-high`, `extra-high`, `extra_high`, `extrahigh`, `max`, `ultra`, case-insensitive), strip the provider prefix via `shortModelName(id, provider)` on two-column effort rows (e.g. `gugugaga/deepseek-v4.1-flash  low/high/max` → `deepseek-v4.1-flash`), and leave non-effort slash columns (e.g. `text/vision`) in `label` without polluting `efforts`.

### Upgrade

- Upgrade in-panel via the one-click version capsule (`↑ v0.14.0`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically.

## [0.13.0] - 2026-12-05

### Added

- **Configurable `backgroundPolling` modes with split pause queues**: `mods/routing/config.json` now accepts `"backgroundPolling": "all" | "quota" | "off"` (default `"all"`), backed by independent `_tracePauseWaiters` and `_quotaPauseWaiters` queues so `"quota"` mode keeps background quota alerts active while trace long-polling stays parked with zero 500ms wakeups.
- **Redacted render error boundary and keyboard-dismissible menus**: `Routing.render()` now catches unexpected render exceptions into `#routing-error-boundary` with redacted diagnostics, full transient/derived cache reset (`#error-boundary-reset`), and online trace + quota refresh recovery (`#error-boundary-retry`); `#agent-menu-popover` and `#profile-menu-popover` support `Escape` dismissal and defer `_menuFocus.focus()` until after mount.
- **First-install layout gating and `--no-switch` installer controls**: `install.sh` and `install.ps1` switch to the `Magpie` layout automatically only on first install (preserving custom/active layouts on upgrade) and accept `--no-switch` or `HERDR_MAGPIE_NO_SWITCH=1|true` (case-insensitive) across local and piped installs.

### Changed

- **Eight-module `mods/routing` architecture (`requests.js`)**: extracted request row models, live phase formatting, and expanded diagnostic waterfall rendering from `main.js` into `mods/routing/requests.js` with safe ISO timestamp helpers (`fmtRouteTime`, `elapsedSinceIso`), verified across `scripts/release-check.sh` and historical/live updater suites.
- **On-demand adaptive 33ms frame loop and 500ms visibility heartbeat**: the 30 FPS stage timer now cancels itself automatically when idle, hidden, offline, or in `demo` mode, wakes via interactive callbacks (`cycleStageStyle`, `stream` pill hover/click, visible flight starts) or the 500ms visibility heartbeat, and triggers an immediate repaint on hidden-to-visible transitions without render-time timer mutations.
- **Dynamic width-budgeted quota summary chips and unclipped `+N` overflow badge**: `quotaPanelModel()` now budgets collapsed `#quota-summary` provider chips from live panel width (`availW`) rather than a fixed count, while `#quota-summary-more` (`+N`) sits outside `#quota-summary-clip` right-aligned so overflow counts are never clipped.

### Fixed

- **Side-effect-free quota hover burn-rate reads, CLI token hardening, stale module pruning, and sidebar debounce**: `#quota-hover-card` now computes burn rates via pure `computeBurnRate()` without mutating `quotaHistory` during `render()`; `isSafeCliToken()` rejects empty, leading-`-`, control-character, whitespace, and shell/`cmd` metacharacter tokens before invoking `magpie`; `install.sh`, `install.ps1`, and `updater.js` prune removed `.js` modules in both `mods/routing` and `mods/tabs-routing`, stage `.main.js.new` atomically, and trim `.sha256` whitespace; and `tabs-routing` deduplicates `syncSidebar()` layout transitions with a 1000ms `pendingSidebar` window.

### Upgrade

- Upgrade in-panel via the one-click version capsule (`↑ v0.13.0`), or run `curl -fsSL https://dorokuma.github.io/hm | bash` (macOS/Linux/WSL) or `irm https://dorokuma.github.io/hm.ps1 | iex` (Windows PowerShell). Existing layouts and `mods/routing/config.json` are preserved automatically; pass `--no-switch` (or set `HERDR_MAGPIE_NO_SWITCH=1`) on fresh installs to skip switching the active layout.

## [0.12.1] - 2026-12-05

### Changed

- **Modularized `mods/routing` into seven focused ES modules**: split the monolithic `routing` view into `main.js`, `utils.js`, `updater.js`, `popovers.js`, `gateway.js`, `quota.js` and `stage.js`, with strict `jsconfig.json` (`checkJs` + `strict`) JSDoc/type annotations across both `routing` and `tabs-routing`. `scripts/release-check.sh`, the PR CI gate, and the historical/live updater suites now syntax-check and verify all seven module files on disk.
- **Visibility-aware polling, unfocused frame throttling and zero-allocation caches**: cached `layout()` visibility probes (`VIS_POLL_MS = 250ms`), throttled unfocused stage redraws to 10 FPS (`BG_FRAME`), paused or slowed background trace and quota loops when the window or panel is hidden, replaced FIFO map clearing with a true bounded `LruMap`, and switched `quotaPanelModel()` to a zero-allocation dual-32-bit FNV-1a input signature (`hashQuotaInputs`).

### Fixed

- **Read-only render seat resolution and off-stage `Shown` labels**: replaced render-time `seatOf()` mutations with a pure `resolveSeatKey()` lookup, preserved off-stage seat names, models and `who` identities in both `Masked` and `Shown` modes across request rows and expanded try lists, and guarded `readVisibility()` and the 33ms frame loop against wall-clock rollbacks.
- **Gateway HTTP status checking and masked offline redaction**: `parseCurlJsonResponse()` now inspects `curl` HTTP status codes, extracts structured JSON error messages for `Shown` diagnostics, and redacts non-2xx offline errors to clean `HTTP <code> <Reason>` summaries (and scrubs URL credentials, addresses and bearer tokens from transport errors) while `Masked` is active.
- **Quota cache invalidation, updater config safety and `tabs-routing` polish**: `hashQuotaInputs()` now covers `allow` pace and state fields, `quotaPanelModel()` expires cached 60-minute burn-rate windows on schedule, the Unix self-updater strips any stray `config.json` from unpacked archives before copying, and `tabs-routing` deduplicates `sheet-left-margin` commands (with a 1s self-healing timeout) and tab/scroll width notifications while ignoring `< 50%` alpha hex backgrounds in `parseHexRgb()`.

## [0.12.0] - 2026-12-04

**Requires Herdr >= 0.1.19.** This release adapts the layout, both mods and the
panel to Herdr's `v0.1.20` Sheet architecture. On an older Herdr, update Herdr
first: the new layout uses the built-in `sheet-side` / `sheet-pane` mods and
`layoutOptions` API that older hosts do not provide.

### Changed

- **Layout `Magpie.json` moved to the Herdr `0.1.20` Sheet layout**: cloned from `main@0.1.20`, it keeps the four layout options (`pane_gaps`, `sidebar_button`, `space_marks`, `helpers`), the `Magpie.png` preview, a `46px` `tabs-routing` tab row, `sheet-side` / `sheet-pane`, a rounded `sheet` with `11px` corners, and `bare: true` for the `files`, `changes` and `routing` side panels. The bottom status row is folded into the `sheet-side` footer.
- **`tabs-routing` rebuilt from `sheet-tabs@0.1.20`**: added a self-contained `sidebar.js` (rail/hide modes, width memory and `sheet-left-margin` linkage) and `foot-left.svg` / `foot-right.svg`, with all icons now local to `mods/tabs-routing/`. The tab row keeps one `panes()` walk per frame for both live titles and the active sheet colour, adds a four-stage narrow-window width budget (`panelLabels` → `panelIcons` → `routingIcon` → `0`) with `Routing` first, and guards panel-choice storage with `checking()` and `timer.after` debounce (corrupt `localStorage` is now ignored).
- **`routing` panel supports `bare: true`**: it reads the prop via the host `props()` / `update()`, drops the root background to reveal the sheet, aligns its header to `32px` / `12.5px medium` and shifts root overlays up `4px`. A memoized `surfaceTokens()` keeps every card, pill and popover a visible step away from `t.background` in both light and dark themes, while non-bare rendering is byte-for-byte unchanged. The self-updater now stages both mods' `main.js` files aside and swaps them in last, so an upgrade triggers a single complete hot reload.
- **Validation**: `scripts/release-check.sh` and the release CI gate now also `node --check` `mods/tabs-routing/sidebar.js`; `tests/` covers the new layout, the `bare` visuals and the responsive tab budget, and confirms all 23 historical updaters land the new files.

### Upgrade

- In-panel one-click update and the one-line install commands (`curl -fsSL https://dorokuma.github.io/hm | bash` / `irm https://dorokuma.github.io/hm.ps1 | iex`) both install `v0.12.0` and its new files. To stay on the previous release, set `HERDR_MAGPIE_VERSION=0.11.2` before the install command (Windows: `$env:HERDR_MAGPIE_VERSION='0.11.2'`).

## [0.11.2] - 2026-12-03

### Changed

- **Render hot paths memoized, with no visual or behavioural change**: the quota panel's folded state now short-circuits before building expanded rows, and its provider grouping, account ordering, window labels and burn-rate data are cached as plain data and rebuilt from the same elements every frame. `geometry()` / `acctPillLayout()`, `statusPalette()`, `isLightTheme()`, `resolveIconName()`, `rgba()` and `hueOf()` are memoized on their real inputs; finished request rows cache their formatted time, statistics and width-dependent text. All caches hold only JS data — no `gpui-kit` builder elements are ever reused across frames, and every cache key covers direct in-place writes from the tests.
- **Derivable route views and zero-allocation frame loop**: `this.routes` is a versioned `Map` that invalidates the sorted/in-flight/recent/source views on any write; the 33ms animation tick now scans with short-circuit `for..of` hover handlers only repaint when the hovered state actually changes, and a hidden panel skips the redraw for a repeated no-op trace snapshot. `_estWCache` / `_fitCache` shed their oldest entry at a 1024-entry cap, `fitText` truncates by binary search, and the stream pulse walks each polyline with a monotonic segment cursor. `tabs-routing` indexes `panes()` once per render instead of scanning per tab.
- **Bounded memory**: alert cooldowns are capped at the newest 256 keys so a long-running gateway that invents ids cannot grow the map without limit.

### Fixed

- **Verified byte-for-byte identical render trees**: the folded summary, expanded rows, masked mode, narrow layout, source filter and a 90-second time jump all produce the same text and node counts as before; all 178 existing tests pass unchanged. A fixed-clock comparison of the baseline and this tree is 100% identical in node count and text sequence for the folded, expanded and minimal stages.
- **Quota drag and render-cache correctness**: the provider drop indicator line again follows the drag direction on both single- and multi-account rows; a drag that started on an expanded row keeps its layout and commits the real per-provider account order (and notifies) when released on the folded strip or panel header. `quotaPanelModel()` now invalidates on account reorder, same-brightness theme colour changes, and in-place edits to every quota field it reads; `doneRowModel()` now invalidates on in-place rule/source/order/tries/usage edits and keeps `"?"` for an absent agent. The `"Plenty Of Juice — Build On."` foot is no longer bold (only `"Exhausted"` is). Alert cooldowns refresh their LRU order on touch and shed expired entries before evicting. The folded summary row is skipped while the expanded body is drawn, and the unfiltered recent list reuses the cached error routes. Regression tests added in `tests/`.

## [0.11.1] - 2026-12-03

### Changed

- **Textless conversation colour bar**: Replaced the truncated `#xxxx` source tags on request line 2, in the expanded detail card, and in the `Requests` header filter chip with a minimal textless colour bar (`#req-src-*`, `#detail-src-*`, `#clear-filter-source-swatch`). The bar is painted from the same conversation hash as before, so requests of one conversation share one colour and different conversations differ; no glyph noise is drawn anywhere and no short code can be mistaken for an ID.
- **The bar hides itself for a single conversation**: Line 2 only draws it once the trace holds more than one distinct `session`/`conv`, or while a conversation filter is active. A panel serving one conversation keeps its clean two-line rows.
- **No `route` stamp on plain rows**: Line 2 labels only the kinds a reader cannot infer from the row, so a normal `routing` request no longer wears a `route` badge (`system` still shows `sys`). The expanded detail card keeps the full `kind` pill, and the width the dropped badges used to reserve is returned to the stats line.

### Fixed

- **Conversation filtering and privacy redaction are intact**: Click-to-filter by conversation (`#req-src-*`, `#detail-src-*`), its mutual exclusion with the agent/account filters, the reset on `switchTarget`, the `turn > 1` round marker, and `this.masked` redaction all still work — a masked panel now never shows a raw or shortened ID at all, while an unmasked one reveals the full ID in the tooltip.

## [0.11.0] - 2026-12-03

### Added

- **Source & routing tags with interactive filtering**: Surfaced compact source tags (`#xxxx`) and kind tags (`route` / `sys` / `Fast`) in request rows and detail cards, with click-to-filter support for cross-filtering by source.
- **Theme-aware tiered effort styling**: Added `effortTone(effort, pal.light)` tiered colors and bold weights across detail badges and the agent-control effort popover.

### Fixed

- **Requests list scroll stability**: Replaced the keyless scrolling container with a retained `ScrollHandle` (`requestsScroll`), `track_scroll(this.requestsScroll)`, paired `Scrollbar.vertical("requests-list")`, `.flex_none()` row wrappers, and stable IDs (`routing-main`, `requests-wrap`, `requests-header`, `req-detail-*`), preventing active polling frames from resetting scroll back to the top while preserving the native GPUI `.loop("opacity")` active dot pulse.
- **Expanded detail card alignment**: Removed the `ml(20)` left shift on `#req-detail-*` (widening `detailBarW` cleanly inside the row).
- **Source normalization & `masked` privacy**: Normalized `session`/`conv` source identifiers via `normalizeSourceId()` / `formatSourceTag()` edge cases, and enforced `this.masked` redaction so source tooltips and `Rule` details never leak raw IDs or classified intents when masked.

## [0.10.4] - 2026-12-03

### Fixed

- Fixed the `Magpie` brand area and release-notes hover card (`brand-notes-zone`) occasionally failing to dismiss: `enterBrandZone` cancels any pending `_brandCardTimer` and mutually replaces the active hover zone to eliminate stale state, `#brand-zone`, `#brand-version-slot`, and `#brand-notes-zone` intercept `on_mouse_down` propagation to protect the one-click update pill, and the root view's `on_hover(false)` and `on_mouse_down("left")` call `resetBrandZone()` as a fallback cleanup.

## [0.10.3] - 2026-12-02

### Fixed

- Balanced the vertical padding between the collapsed **Agent Quota** header (`pt(6).pb(4)`) and summary strip (`pt(4).pb(6)`) so the hover highlight no longer crowds the top of the provider labels below.
- Cleared `hoveredAgent`, `hoveredAcct`, and `hoveredQuotaProv` in `on_hover(false)` across `stage-card`, `quota-panel`, and the root view so hover popovers do not linger after the pointer leaves an Agent/Account pill or panel.

## [0.10.2] - 2026-12-02

### Fixed

- Stabilized the **Agent Quota** horizontal toggle bar and hover card: added stable `quota-panel`, `quota-header`, and `quota-summary` element IDs with rounded hover feedback, stopped `quota-refresh` mouse-down propagation from toggling the panel, deferred root capture/bubble cleanup of residual drag state so only actual reorders trigger cooldown, and shifted `quota-hover-card` down to eliminate bottom-edge overlap.

## [0.10.1] - 2026-12-02

### Changed

- Removed the gateway process ID from the Routing footer.

## [0.10.0] - 2026-11-30

### Added

- The single-line Routing header reveals update controls across one continuous hover area. A blue dot on **Magpie** signals a known update. Hover over **Magpie** to reveal the installed version, then move onto the version to reveal the action in the same spot. Click it to install a known update or check for a release. Resting on the action opens a read-only card with up to three recent release entries and a link to the full notes.
- Routing recognizes the active Profile reported by current Magpie CLI output, including checkmark markers (PR #6).

### Changed

- Removed the always-visible update arrow and the background-polling hover hint. The update arrow appears when the version action is revealed.
- Each refresh has its own scope. Header sync refreshes trace and quota data, the **Agent Quota** refresh fetches only quotas and updates their timestamp, and the version action handles release checks and upgrades.
- Refined the narrow panel layout in PR #6. Stage pills align to the right where space allows and truncate cleanly, the quota strip clips to the available width, and request rows keep their model labels and metrics readable. The notification toggle uses matching bell and muted-bell SVGs on macOS, Linux and Windows.

### Fixed

- Hide the retry count and its separator when the count is zero.
- Extend **Masked** redaction to account identities and address-bearing aliases across the Stage and Requests, and hide raw CLI errors and account details in masked menus and notifications.
- Guard against stale Profile reads after a switch, overlapping or superseded trace and quota refreshes, and races between version checks and queued installs.

### Notes

- The `Magpie` layout (`layouts/`) and `tabs-routing` are unchanged. They ship together with the updated `routing` mod as `v0.10.0`.
- To upgrade from `v0.9.0`, use its **Update X.Y.Z** pill or rerun the installer. On macOS or Linux, run `curl -fsSL https://dorokuma.github.io/hm | bash`. On Windows, run `irm https://dorokuma.github.io/hm.ps1 | iex` in PowerShell. The same commands work for new installations. No configuration migration is required. The panel updater preserves `config.json`, fold state and row order.

## [0.9.0] - 2026-11-30

### Added

- With no explicit baseUrl, Routing reads Magpie's gateway.json on startup, on every third consecutive trace failure, and during manual recovery. Retry can re-read the file before reconnecting. Start decides whether to launch from the currently known local target; only after a successful launch may it re-read the file. There is no file watcher or pre-launch scan. Discovery itself never manages a gateway. (PR #5, by @KOP-XIAO)
- Offline recovery on the stage card: a **Retry** button and a **Start Magpie** button. **Start Magpie** is offered only on a gateway this machine manages — the default local HTTP gateway at `127.0.0.1`, `localhost` or `[::1]` on port `3425`, however that address was reached; a gateway behind `remote`, or on any other host or port, is not this machine's to manage, so the CLI controls stay disabled there and say why. **Retry** is the read-only half and stays available for every offline target: it re-reads `gateway.json` and re-issues a trace where discovery is allowed, and only reconnects to the configured address where it is not (an explicit `baseUrl`, or a broken `config.json`). Writing an explicit `baseUrl` of `http://127.0.0.1:3425` skips auto-discovery but does **not** disable local management — `mods/routing/config.example.json` ships exactly that. A `Start` that fails reports `magpie CLI not found on PATH`, the exit status, or a pending hint instead of a silent no-op.
- Lifecycle guards (PR #5): during `herdr-app check` the mod constructs and renders without spawning processes or timers; while the panel is hidden — the window is occluded or `routing` is not the visible mod in the layout — finished flights retire and the 33ms frame loop stays still, resuming the moment the panel is shown again.
- Background polling keeps desktop alerts alive while the panel is not the visible one. Two states are distinct: while the whole window is hidden, both the trace long-poll and the quota poll pause and wake on reveal; while the window is visible but another mod is showing, they keep running if **Alerts** are on — the trace long-poll continues and quota is really re-fetched every 5 minutes instead of every 1 minute. With **Alerts** muted, both pause. A panel revealed during a background quota wait resumes on the foreground interval measured from the original start, not a fresh full wait. This still reaches the gateway while the panel is out of sight, which is what keeps quota and failure notifications working.
- A queued recovery click is dropped if the panel has already received a successful trace or adopted a different gateway address. If Retry is already waiting for a connection and there is no remaining failure or Start error, a queued Start does not launch a process.
- The quota strip's age label now reads `just now` / `3m ago` / `2h ago` / `1d ago` instead of rounding sub-minute ages up to `1m ago` and reporting hours as a decimal (`1.4h ago`), by reusing the update-check formatter.

### Fixed

- **Stream keeps the travelling beam on every visible connection.** A wire on the stage is drawn as a beam whether it is live, a packet flying home, or a historical wire a focus lifted — no wire in the set falls back to a plain line or is skipped. Hovering or selecting a capsule dims unrelated beams without restarting them, and an idle stage with a focus that owns no wire stops repainting an empty sky.
- **A disconnect no longer paints a stage that is not there.** While the gateway is offline the stage card is not mounted, so the 33ms frame no longer asks for a repaint on account of a request kept from the last snapshot, and the frame builds no wire list, curves or paint paths for it. The request list, its per-second refresh, flight bookkeeping, quota polling and backoff are unaffected, and the stage returns the moment the gateway does.
- Stream's per-wire pulse phase is a stable identity rather than a position in the draw order, so a focus that reorders the stage can no longer re-phase every live pulse; Magpie's own phase numbering is unchanged.
- A Stream dim now rides on every layer of a beam at once — glow, core line, bloom, comet core, specular head and arrival ring — instead of dimming only some of them, and never applies twice.
- Port dots keep their original predicate under Stream: a port breathes for a live or shaking wire that reaches it, never because Stream merely draws a pulse on a wire it can see.
- Table lookups on a free-form agent id only ever consult the table's own keys. An agent legally called `constructor` used to read `Object.prototype`'s inherited members: `hueOf()` indexed the palette with a function and produced no colour for its wire, and the icon lookup asked for an SVG named after that function instead of the unknown-client dot. Both now fall through the same path any unrecognised id takes, and known and custom icons are unchanged.
- Follow-up hardening for PR #5 (f8c5f7b): gateway discovery guards its asynchronous tails with the trace ok-sequence so a recovery of a superseded target can no longer write an error onto the target now in charge, and a demo repaint of a hidden stage no longer retires `demo.json`'s finished flights.

### Changed

- `mods/routing/main.js` reports the gateway it discovered (`localhost · host:port`, or `remote · host:port` behind `herdr-core`) in place of a hardcoded label, unless `config.json` sets `label` itself.

### Notes

- The `Magpie` layout (`layouts/`) and the `tabs-routing` mod are unchanged in this release; only `mods/routing` changed, and the version bump ships all three together as the release contract requires.
- Upgrade from `v0.8.0` with the same entry points this release already ships: re-run the one-line installer (`curl -fsSL https://dorokuma.github.io/hm | bash` / `irm https://dorokuma.github.io/hm.ps1 | iex`), or use the panel's own **Update X.Y.Z** pill. No configuration migration is required — an existing `config.json` is left exactly as it is, and the discovery described above only fills in for a `baseUrl` that is absent.

## [0.8.0] - 2026-11-29

### Added

- Subtle header version badge `#mod-version` (`vX.Y.Z`) next to `Magpie` in `mods/routing/main.js` (PR #4, by @KOP-XIAO): yields automatically to the `Update X.Y.Z` pill or narrow panels (`< 310px` with `Profile`), stays non-interactive until `configReady`, and compacts the host label at `310–339px`.
- Lazy on-demand GitHub release notes on hover (`#mod-version` and `#mod-update`) with 6-hour `localStorage` caching (`routing.releases`), markdown/emoji-safe sanitization, prerelease/draft filtering (`per_page=10`), and silent backoff (`5m → 15m → 60m`) including per-version miss capping.
- Click-to-check updates on `#mod-version` (`manualCheckUpdate`), informative tooltips on `#toggle-masked` and footer `#refresh-all`, and update checks wired into footer `⟳` clicks with guaranteed repaint on completion.

## [0.7.1] - 2026-11-28

### Changed

- Refined the expanded request diagnostic card in `mods/routing/main.js` with a symmetric two-section layout (`Context`/`Prompt` + `Timing`), a cool slate-blue Timing palette, and rounded millisecond headers.
- Added light-theme adaptive status colors (`isLightTheme` with `surface` / `canvas` / `raised` / `background` fallback) across quota readings, stage pulses, and request status pills, plus a narrow-panel model-only route badge fallback and lightweight hover/click hints (`⋯`, `↗`).

### Removed

- Removed the top-bar `#routing-tab-dot` status indicator from `mods/tabs-routing/main.js` so `Routing` matches `Files` and `Changes`, and removed the unused `routing.status` shared-state publisher (`syncSharedStatus`, `routeDoneAt`, `lastErrorDoneAt`) from `mods/routing/main.js`.

## [0.7.0] - 2026-11-28

### Added

- Expanded request diagnostic card in `mods/routing/main.js` (PR #3, by @KOP-XIAO): context window & prompt composition bar (`sys`, `tools`, `skills`, `mem`, `results`, `chat`), timing waterfall (`Mask`, `Net`, `Think`, `Stream`), affinity/masking/effort badges, semantic HTTP error rows, and clickable `active`/`err` status filters.
- In-panel quick-switch controls (PR #3, by @KOP-XIAO): right-click stage Agent pills to inspect/switch model and reasoning effort via `magpie` CLI, gateway header click to open `magpie panel`, and inline Profile switcher (`magpie profiles` / `magpie use`).
- Structured quota hover card, 60-minute burn-rate estimation, and proactive cooldown-guarded desktop notifications for low/exhausted quota and failed requests with a persistent `Alerts`/`Muted` footer toggle (PR #3, by @KOP-XIAO).
- Top-bar live status dot `#routing-tab-dot` in `mods/tabs-routing/main.js` driven by shared `routing.status` (PR #3, by @KOP-XIAO).

### Fixed

- Follow-up hardening for PR #3: strict `initTarget` config error handling (strip UTF-8 BOM, disable CLI controls on unreadable/empty/non-object `config.json`), bidirectional mutex between profile switches and per-agent writes (with UI disabled states and menu invalidation on profile switch), expanded `Masked` privacy redaction (profile/agent menu errors, `@`/user-echoing aliases, provider/account labels in error and quota notifications), cross-restart trace generation gating for both `poll` and `refreshAll`, 60-row-independent `recentErr` tracking with local-clock capping, full 3-table telemetry cleanup when providers disappear, and aligned `Exhausted` display for `{ left: 0 }` in expanded account bars.

## [0.6.1] - 2026-11-27

### Added

- One-line install: `curl -fsSL https://dorokuma.github.io/hm | bash` on macOS / Linux and `irm https://dorokuma.github.io/hm.ps1 | iex` on Windows. Both installers are now dual-mode: run from a clone or an unpacked release they install the tree they sit in; piped into a shell they bootstrap themselves by downloading the release archive, verifying its SHA-256 against the published `.sha256` before anything is unpacked or the install directory is touched. `HERDR_MAGPIE_RELEASE_BASE` and `HERDR_MAGPIE_VERSION` override the release server and the version.

### Changed

- `install.sh` resolves the latest release and downloads the archive itself in remote mode (3 retries), verifies the checksum with `sha256sum` / `shasum -a 256`, and aborts before unpacking on any mismatch; the piped-into-bash invocation no longer fails on an unset `BASH_SOURCE`.
- `install.ps1` downloads with `System32\curl.exe` and unpacks with `System32\tar.exe` in remote mode, verifies the archive with `Get-FileHash -Algorithm SHA256`, and performs the install in the same script instead of launching a downloaded `.ps1`, so it runs unblocked under the default `Restricted` execution policy via `irm | iex`. The script body no longer ends in a bare `exit`, which would have closed the host PowerShell window inside `iex`.
- `scripts/release-check.sh` now ships `install.sh` and `install.ps1` as release assets (`--out` exports them from the `HEAD` commit) and verifies the published ones byte for byte against the tagged commit (`TAGC`, `--published`).
- The Quick Start sections of both READMEs use the one-line installers; the PowerShell execution-policy hint is gone because `irm | iex` needs none.
- Lightened the `Stream` flow theme to reduce per-frame sampling and drawing work, keeping fast animations clear of the single-frame render budget: curve `Path`s and flattened polylines are cached per wire instead of being rebuilt every frame, beam slices are sampled at a 4.5px step instead of 1.5px, the outer bloom drops from 5 segments to 2 and is drawn for the primary pulse only, the comet core tapers in 5 segments for the primary pulse and 4 for the secondary (down from 10), the secondary half-phase pulse now fires only on long wires while at most 3 wires are active and no longer draws its outermost 10px head halo, and text width measurement is memoized with `charCodeAt`-based exact character checks replacing per-character regexes. `rgba` alpha is clamped into `[0, 1]` so non-finite or out-of-range values can never produce an invalid hex color. The calibrated width table itself is unchanged.

## [0.6.0] - 2026-11-27

### Added

- Redesigned two-line request rows in the routing stage (PR #2, by @KOP-XIAO): the first line carries the route badge and timestamp, and the second line shows the live stage with elapsed time and metrics as they progress.
- Live stage progress in request rows: `fmtElapsed` removes sub-second jitter from the elapsed-time display, and the `Minimal` stage style skips repaints for intermediate in-flight frames.

### Changed

- Unified agent / provider / account display label casing (PR #2, by @KOP-XIAO), while preserving internal IDs and prototype-key safety.
- Compact stage right-side chips keep the model name untruncated (PR #2, by @KOP-XIAO).
- Follow-up polish: calibrated the fixed chrome budget of narrow-width badges to 2px, split the two-line subtree assertions, and pinned the frame test clock for stable stage tests.

### Documentation

- Documented Windows (PowerShell) configuration for the remote Magpie gateway section in both READMEs: `hc machine ls` discovery note plus a single-line BOM-free UTF-8 write example for `%USERPROFILE%\.config\herdr-app\mods\routing\config.json`.

## [0.5.0] - 2026-11-27

### Added

- Native Windows PowerShell installer `install.ps1`, aligned with the `herdr-app` path priority: uses `-LiteralPath` throughout, skips the source-side `config.json` overwrite, verifies installation through the `herdr-app check` exit code, and stays compatible with both PowerShell 5.1 and 7 Legacy JSON argument passing.
- Windows cross-platform runtime support in `mods/routing/main.js`: `latestRelease()` pipes to `-o NUL`, and the self-update path uses PowerShell with `System32\curl.exe`/`tar.exe`, `Get-FileHash` verification, UTF-8 Base64 path argument passing, and atomic replacement via `[IO.File]::Replace(..., NullString::Value)`.
- One-command install instructions for all platforms in the English and Chinese `README.md` / `README.zh-CN.md` (Unix sub-shell and Windows child scope), plus configuration directory documentation.

### Changed

- Hardened the Linux / macOS `install.sh`: `XDG_CONFIG_HOME` priority, empty or root `HOME` guards, a WSL hint, `herdr-app` fallback probing, and `config.json` protection.
- Aligned `discoverProviders()` in `mods/routing/main.js` across all three platforms with Magpie's `XDG_CONFIG_HOME` resolution rules.
- Updated `scripts/release-check.sh` and the cross-platform unit test coverage for the new install and update paths.

## [0.4.1] - 2026-11-26

### Changed

- Upgraded the `Stream` flow theme to a tapered optical-fiber beam with alpha-feathered tail, white-hot specular head, destination port arrival ring, and smoother 24ms frame pacing.

## [0.4.0] - 2026-11-26

### Added

- Switchable routing flow themes (`Minimal` default, `Stream` optical beam, and `Magpie` flying bird), toggled via a hover button on the routing card or `"stageStyle"` in `config.json`, persisted in `localStorage`.
- Client icons on left-column agent pills (including `alma`, with colored dot fallback for unknown agents).

### Changed

- Adaptive routing card height that fits the active row count (minimum 1 row) instead of reserving 6 rows.
- Active-route spotlighting: active agent and account pills receive subtle tinted fills and colored borders while idle pills and wires softly dim.

## [0.3.5] - 2026-11-26

### Changed

- UI polish.

## [0.3.4] - 2026-11-25

### Added

- Per-family folded quota readings: subscriptions with independent `5 hours` / `7 days` windows per model family (e.g. Antigravity's Gemini and Claude & GPT pools) now display one icon-led `short% · long%` pair per family in aligned columns, falling back to long-window percentages on narrow panels (`< 300px`).

### Changed

- Stripped gateway transport suffixes (such as `(local agy CLI)`) from provider titles while keeping region/edition qualifiers like `StepFun (China)`.
- Updated offline demo data and `preview.png` with multi-family Antigravity accounts, and isolated demo fold/order state from saved user preferences.

### Fixed

- Fixed orphaned and flickering right-column pills caused by untried fallback candidates entering the stage or short-request bursts evicting active streams.

## [0.3.3] - 2026-11-24

### Changed

- Enriched offline demo mode (`"demo": true`) with realistic cache-hit rates, tok/s metrics, multi-account folded quotas, and low-quota amber warning states.

## [0.3.2] - 2026-11-20

### Changed

- Replaced the stacked `REQUESTS` / `IN FLIGHT` / `RECENT` labels with a single `Requests` header carrying live counts (`Requests 2 active · 40 recent`) and an inline filter chip.
- Renamed `in flight` to `active` across the request header and expanded try list.
- Removed the redundant live request counter from the top bar.

### Fixed

- Folded provider quota rows now show exact `short% · long%` readings (with per-window color status and `Exhausted` when the long window is depleted) instead of averaging stacked windows or pools.

## [0.3.1] - 2026-11-19

### Fixed

- Hid the `· 0 live` counter in the top bar when no requests are active.

## [0.3.0] - 2026-11-19

### Added

- One-click in-panel updates: displays an `↑ Update` pill in the top bar when a newer release is available, downloads and verifies the release archive's SHA-256 checksum, and reloads while preserving `config.json`, fold state, and row order.

### Fixed

- Stopped averaging stacked quota windows on folded rows; a depleted outer window now reports `Exhausted` with its matching reset time.

## [0.2.0] - 2026-11-18

### Added

- Multi-account quota support: lists every account reported by a provider under its provider group with consistent window/credit breakdowns.
- Collapsible providers and accounts (folded by default) with drag-to-reorder persistence.
- Cache-hit rate display (`XX% cached`) in the request feed and expanded request details.

### Fixed

- Fixed multi-account providers dropping secondary accounts.
- Fixed quota windows sharing a reset time overwriting each other, and subscription plans overwriting wallet balances.
- Fixed the drag-and-drop indicator clipping above the first provider row.
- Expanded abbreviated labels (`accts` → `Accounts`, `Err` → `Error`).

## [0.1.1] - 2026-11-17

### Added

- Offline demo mode (`"demo": true` in `mods/routing/config.json`) using synthetic fixtures without connecting to a gateway.

## [0.1.0] - 2026-11-15

### Added

- Initial release of the `Magpie` Herdr layout with the Routing side panel (live routing topology, provider quota monitor, and inline request inspector) and `tabs-routing` tab bar.

[0.4.1]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.4.1
[0.4.0]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.4.0
[0.3.5]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.5
[0.3.4]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.4
[0.3.3]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.3
[0.3.2]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.2
[0.3.1]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.1
[0.3.0]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.3.0
[0.2.0]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.2.0
[0.1.1]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.1.1
[0.1.0]: https://github.com/dorokuma/herdr-magpie/releases/tag/v0.1.0
