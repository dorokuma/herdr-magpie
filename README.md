<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="64" height="64" alt="herdr-magpie logo" />
</picture>

# herdr-magpie

**Live LLM routing topology, multi-account quota monitor, and request inspector for [Herdr](https://herdr.dev).**

[![Release](https://img.shields.io/github/v/release/dorokuma/herdr-magpie?style=flat-square&labelColor=18181b&color=34d399)](https://github.com/dorokuma/herdr-magpie/releases)
[![Herdr Layout & Mod](https://img.shields.io/badge/herdr-layout%20%26%20mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[Quick Start](#quick-start) · [Features](#features) · [Configuration](#configuration) · [Updates](#in-panel-updates) · [Development](#development)

English · [简体中文](README.zh-CN.md)

</div>

<div align="center">
  <img src="preview.png" width="100%" alt="herdr-magpie preview" />
</div>

`herdr-magpie` adds a native GPUI side panel and `Magpie` workspace layout to Herdr so you can watch live Magpie gateway routes, manage remaining account quotas, and inspect request retries without leaving your terminal workspace.

## Quick Start

Requires [Herdr](https://herdr.dev) 0.1.19 or newer and a Magpie gateway on `127.0.0.1:3425`, a remote machine connected through `herdr-core`, or an HTTPS gateway URL. You can also preview the panel offline with Demo mode below.

### 1. Install

**macOS / Linux**:

```bash
curl -fsSL https://dorokuma.github.io/hm | bash
```

**Windows** (run in native Windows PowerShell, not WSL):

```powershell
irm https://dorokuma.github.io/hm.ps1 | iex
```

The installer uses the same config directory order as `herdr-app`: `$HERDR_APP_HOME`, then `$XDG_CONFIG_HOME/herdr-app`, defaulting to `~/.config/herdr-app` on macOS/Linux or `%USERPROFILE%\.config\herdr-app` on Windows. When Herdr runs natively on Windows, run the PowerShell command on the Windows host rather than inside WSL.

### 2. Switch to the `Magpie` Layout

On a fresh install while Herdr is running, the installer switches to the `Magpie` layout automatically (set `HERDR_MAGPIE_NO_SWITCH=1` before running the one-line remote install command to keep your current layout, or pass `--no-switch` when running a local `install.sh` or `install.ps1`). To switch manually at any time, press `Ctrl+Shift+L` in Herdr (or open **Settings -> Look -> Layout** and select **Magpie**), then click **Routing** in the top-right tab bar.

> [!TIP]
> **Offline Demo Mode**: Write `{"demo": true}` to `~/.config/herdr-app/mods/routing/config.json` (`%USERPROFILE%\.config\herdr-app\mods\routing\config.json` on Windows, saved as BOM-free UTF-8) to preview the routing stage interface, quota cards, and request list locally without a running gateway or credentials.

## Features

- **Live Routing Stage**: Watch active requests travel from each client agent to the selected upstream account. Outbound pulses glide along the curve while tokens stream back, and failed attempts flash red before hopping to the next fallback seat.
- **Quick Model, Effort, Speed & Profile Switching**: Right-click any CLI-configurable client pill on the left (or click `⋯`) to filter models, switch the active model or reasoning effort, or change the model speed tier (`Normal`, `Fast`, or `Ultra` via `magpie model tier`) on models with service tiers. Open the top-right gateway menu and click **Profiles** to switch saved Magpie profiles (`magpie profiles` / `magpie use`). CLI controls work under **Localhost** and **Herdr Host** (`herdr-core`) when using default port `3425` or an auto-discovered `gateway.json` port on a machine with `magpie` installed, and are disabled on `Direct URL` targets or manual custom ports.
- **Multi-Account Quota Monitor**: Includes 236 built-in client and provider icons, green/gold/red remaining-quota bars, dual-window summary badges when collapsed (such as `71% · 96%`), burn-rate estimates from `/v1/magpie/quotas/history`, persistent drag-to-reorder, and one-click account rotation or WorkBuddy daily check-in when CLI control is available. Secondary `aside` windows stay isolated so primary quota limits always read accurately.
- **Request Inspector & Privacy Redaction**: Filter by `active` or `err` in the list header, see live queue and tool concurrency in `Shown` mode, and inspect duration, prompt-cache hits, and post-TTFT `tok/s` on each row. Expand any row for prompt composition and timing bars, per-try status codes and errors, routing candidates, clickable project folder tags, and one-click detail copy. Toggle `Masked` / `Shown` to redact account names, custom diagnostic text, saved profile names, and non-loopback hosts for screenshots (persisted across reloads; fresh installs start `Masked`).
- **Usage Footer, Breakdown Popover & Plan Badges**: The footer shows the session call count, and in `Shown` mode adds token count and spend for `1d` / `7d` / `30d` / `All` from `/v1/magpie/usage`. Click the readout to open an interactive breakdown of recent trend bars and top Models, Agents, and Accounts (`Masked` mode hides usage figures, spend, and plan badges). Paid plan tiers (such as Pro, Team, Ultra, Scale, or VIP) and API-key accounts (`API`) display compact badges in `Shown` mode.
- **Per-Space Herdr Sheet Layout**: Ships the `Magpie` layout with per-Space sidebar memory, narrow-rail folding, and automatic width budgeting for compact windows. Runs as pure QuickJS ESM with zero `node_modules`.

### Flow Themes

Hover over the routing stage card's bottom-right corner to switch animation styles live (saved in Herdr local storage, or pinned via `"stageStyle"` in `config.json`):

- **`Minimal` (default)**: Clean breathing Bezier curves with zero continuous frame-timer overhead while idle.
- **`Stream`**: Tapered light filaments and micro sparks traveling along active routes.
- **`Magpie`**: Miniature animated magpies carrying request packets along the route curve.

## Configuration

Click the gateway selector in the top-right split control at any time (even while offline) to add or switch Magpie targets:

- **Localhost** (`127.0.0.1:3425`, default): Connects to your local Magpie gateway, auto-discovers custom local ports from `gateway.json`, and reads custom provider icons from `providers.json` in your Magpie config directory (`$XDG_CONFIG_HOME/magpie`, defaulting to `~/.config/magpie` on macOS/Linux or `%USERPROFILE%\.config\magpie` on Windows).
- **Herdr Host** (`herdr-core`): Forwards gateway traffic, quota checks, and remote CLI switches through `herdr-core` to a registered remote machine without exposing port `3425` on the network. Machines from `hc machine ls` appear as one-click chips; leave the port blank to auto-discover the remote `gateway.json` port, or enter a custom port or URL when running multiple gateways on one host.
- **Direct URL** (`http://` on localhost or keyless URLs, `https://` required when sending a Bearer key to a remote address): Connects directly to a LAN or tunnel endpoint, with an optional Bearer key stored in `config.json` (remote URLs with a Bearer key require `https://`; submit an empty key on the same URL to clear a saved key). When `/v1/magpie/trace` is restricted (`HTTP 403`) on a remote or read-only key, the panel switches automatically to `/v1/magpie/route-events/snapshot` while keeping quotas and usage active.

Gateway targets save automatically to `~/.config/herdr-app/mods/routing/config.json` (`%USERPROFILE%\.config\herdr-app\mods\routing\config.json` on Windows), while animation style, quota fold/reorder state, and notification mute state live in Herdr local storage. Copy `mods/routing/config.example.json` to edit `config.json` directly:

```json
{
  "activeGateway": "remote-my-host",
  "gateways": [
    {
      "id": "local",
      "kind": "local",
      "name": "Localhost",
      "baseUrl": "http://127.0.0.1:3425"
    },
    {
      "id": "remote-my-host",
      "kind": "remote",
      "remote": "my-host",
      "baseUrl": "http://127.0.0.1:3425"
    }
  ],
  "backgroundPolling": "all",
  "demo": false
}
```

- `stageStyle` (optional): `"minimal"` (default), `"stream"`, or `"magpie"`. When set in `config.json`, it overrides the last style chosen in the panel on every startup.
- `backgroundPolling`: `"all"` (default), `"quota"`, or `"off"` while the panel is hidden. Background polling runs only when the Herdr window is visible and bottom-bar notifications are set to `Alerts` (pausing automatically when switched to `Muted`).
- `debugPerf` (optional): `true` writes a diagnostics line to `data/routing/debug-perf.log` every 2 s while the panel is open (default `false`); used to diagnose animation smoothness.
- **Windows UTF-8 note**: Windows PowerShell 5.1 `Set-Content -Encoding UTF8` writes a UTF-8 BOM that breaks JSON parsing. Edit `config.json` in a BOM-free UTF-8 editor, or create a new file with `[IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding $false))`.

## In-Panel Updates

When a new release is available, a blue dot appears next to **Magpie** in the panel header. Hover over **Magpie** to see your current version, then hover over the version label to reveal the version pill:

- Click the pill when an update is ready to download the release archive from GitHub, verify its `sha256` checksum, and hot-reload the panel while keeping your `config.json`, quota fold states, and custom account order. When no update is pending, clicking the pill checks for updates manually.
- Hover over the version label or pill to fetch recent release notes from GitHub Releases on demand, or click the link in the card to open the GitHub Releases page in your browser.
- After a successful check, automatic re-checks run at most once every 6 hours via an unauthenticated `HEAD` request to GitHub `releases/latest` (retrying with 2 to 60 minute backoff after network failures, and disabled when `"demo": true`). No user data is ever uploaded.

## Development

Running the verification suite requires Node.js 22 or newer (`release-check.sh --ci` already runs the full unit test suite):

```bash
git clone https://github.com/dorokuma/herdr-magpie.git
cd herdr-magpie
./install.sh                                       # macOS / Linux (use .\install.ps1 on Windows)
bash scripts/release-check.sh --ci                 # Syntax, JSON, QuickJS purity, docs, and full unit tests
HM_REQUIRE_UPDATERS=1 node --test tests/*.test.mjs # Run offline unit & updater matrix tests standalone
```

## License

Released under the [MIT License](LICENSE).
