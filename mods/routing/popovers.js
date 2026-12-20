import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input } from "gpui-base";
import {
  DEFAULT_BASE_URL, UPDATE_REPO, HEADER_GUTTER, HEADER_TOP, BRAND_HEIGHT, RELEASE_NOTES_BULLETS,
  isDefaultLocalLoopback, isLoopbackOrigin, urlSchemeOf, createLocalGateway, isAutoRemoteLabel,
  resolveCliAgent, shortQuotaError, shortModelName, agentLabel, quotaWindowBarSpec,
  redactDiagnosticText, redactDisplayText, nonLoopbackGatewayHost, safeProviderName, iconNamed, iconEl, hueOf, rgba,
  isLightTheme, statusPalette, surfaceTokens, effortTone, resolveEffectivePlan, planTierSpec, renderPlanBadge,
  USAGE_PERIODS, USAGE_PERIOD_DISPLAY, fmtUsageTok, fmtUsageCost, fmtIntCommas, usageDayKey,
  fmtShortDate, fmtMsValue, provLabel, isSafeCliToken,
} from "./utils.js";
import { computeBurnRate, validResetsAt } from "./quota.js";
import { gatewayRedactHosts } from "./requests.js";

/**
 * Clamp overlay `top` and vertical budget (`maxH`) against live panel height `panelH`.
 * Keeps `desiredTop` unchanged whenever the viewport is tall enough or unmeasured (`panelH <= 0`).
 * @param {number} panelH
 * @param {number} desiredTop
 * @param {number} estH
 * @param {number} minTop
 * @param {number} [minMaxH]
 */
function clampPopoverLayout(panelH, desiredTop, estH, minTop, minMaxH = 120) {
  if (!(panelH > 0)) return { top: desiredTop, maxH: /** @type {number | null} */ (null) };
  const effMin = Math.min(minMaxH, Math.max(48, Math.floor(panelH - minTop - 10)));
  const availBelow = panelH - desiredTop - 10;
  if (availBelow >= estH) {
    return { top: desiredTop, maxH: Math.max(effMin, Math.floor(availBelow)) };
  }
  const fitEst = Math.min(estH, Math.max(effMin, panelH - minTop - 10));
  const top = Math.max(minTop, Math.min(desiredTop, Math.floor(panelH - fitEst - 10)));
  const maxH = Math.max(effMin, Math.floor(panelH - top - 10));
  return { top, maxH };
}

/**
 * Position a passive hover card strictly outside `[triggerTop - 4, triggerBottom + 4]`
 * so the overlay never covers its own hover trigger and causes 60Hz oscillation.
 * Returns `null` when neither side has at least `48px` of readable vertical room.
 * @param {number} panelH
 * @param {number} triggerTop
 * @param {number} triggerBottom
 * @param {number} estH
 * @param {number} minTop
 * @param {number} [desiredBelow]
 * @param {number} [minFlipH]
 * @param {number} [minBelowH]
 * @returns {{ top: number, maxH: number | null } | null}
 */
function placeHoverCard(
  panelH,
  triggerTop,
  triggerBottom,
  estH,
  minTop,
  desiredBelow = triggerBottom + 6,
  minFlipH = 104,
  minBelowH = 64,
) {
  const belowTop = Math.max(desiredBelow, triggerBottom + 6);
  if (!(panelH > 0)) return { top: belowTop, maxH: /** @type {number | null} */ (null) };
  if (panelH - belowTop - 10 >= estH) {
    return { top: belowTop, maxH: Math.floor(panelH - belowTop - 8) };
  }
  const aboveBottom = Math.min(triggerTop - 6, panelH - 8);
  const availAbove = Math.max(0, aboveBottom - minTop);
  const availBelow = Math.max(0, panelH - belowTop - 8);
  const tightTop = triggerBottom + 6;
  const tightAvail = Math.max(0, panelH - tightTop - 8);
  const bestBelowTop = availBelow >= minBelowH ? belowTop : tightTop;
  const bestBelowAvail = availBelow >= minBelowH ? availBelow : tightAvail;
  const MIN_H = 48;
  const flipAbove = () => {
    const fitH = Math.min(estH, availAbove);
    const top = Math.max(minTop, Math.floor(aboveBottom - fitH));
    return { top, maxH: Math.floor(aboveBottom - top) };
  };
  if (availAbove >= Math.min(estH, minFlipH) && availAbove >= bestBelowAvail) return flipAbove();
  if (bestBelowAvail >= Math.max(MIN_H, Math.min(estH, minBelowH))) {
    return { top: bestBelowTop, maxH: Math.floor(bestBelowAvail) };
  }
  if (availAbove >= MIN_H && availAbove >= bestBelowAvail) return flipAbove();
  if (bestBelowAvail >= MIN_H) {
    return { top: bestBelowTop, maxH: Math.floor(bestBelowAvail) };
  }
  return null;
}

/**
 * Normalize GPUI key event into a lowercase key name.
 * @param {any} e
 */
function keyNameOf(e) {
  return String(e?.keystroke || e?.key || "").trim().toLowerCase();
}

/**
 * Brand version capsule, release notes card, and interactive popover overlays.
 * @type {Record<string, (...args: any[]) => any> & ThisType<import("./main.js").RoutingInstance>}
 */
export const popoverMethods = {
  brandHasUpdate() {
    return !this.demo && Boolean(this.upd.latest) && Boolean(this.modVersion)
      && this.newerThan(this.upd.latest, this.modVersion);
  },

  cancelBrandTransition(field) {
    const task = this[field];
    if (task && task.cancel) task.cancel();
    this[field] = null;
  },

  resetBrandZone() {
    this.brandLeaveSeq += 1;
    this.brandCardSeq += 1;
    this.brandFadeSeq += 1;
    this.cancelBrandTransition("_brandLeaveTimer");
    this.cancelBrandTransition("_brandCardTimer");
    this.cancelBrandTransition("_brandFadeTimer");
    this.brandHovered.clear();
    this.brandStage = "";
    this.brandFadeVisible = false;
  },

  hoverBrand(zone, isOn, cx) {
    if (isOn) this.enterBrandZone(zone, cx);
    else this.leaveBrandZone(zone, cx);
  },

  enterBrandZone(zone, cx) {
    if (this.brandHovered.has(zone)) return;
    if (zone !== "slot" && this.brandHovered.has("slot")) {
      this.brandCardSeq += 1;
      this.cancelBrandTransition("_brandCardTimer");
    }
    this.brandHovered.clear();
    this.brandHovered.add(zone);
    this.brandLeaveSeq += 1;
    this.cancelBrandTransition("_brandLeaveTimer");
    if (!this.brandStage) this.fadeInBrandStage("ver", cx);
    if (zone !== "slot") return;
    if (this.brandStage === "ver") this.fadeInBrandStage("pill", cx);
    if (this.demo) return;
    if (this.brandStage !== "card") this.openBrandCard(cx);
    cx.stop_propagation();
    this.spawnAction(cx, (/** @type {any} */ cx2) => this.maybeFetchReleaseNotes(cx2));
  },

  leaveBrandZone(zone, cx) {
    if (!this.brandHovered.delete(zone)) return;
    if (zone === "slot") {
      this.brandCardSeq += 1;
      this.cancelBrandTransition("_brandCardTimer");
    }
    if (this.brandHovered.size) return;
    const seq = ++this.brandLeaveSeq;
    this._brandLeaveTimer = cx.timer.after(180, (/** @type {any} */ cx2) => {
      if (seq !== this.brandLeaveSeq) return;
      this.resetBrandZone();
      cx2.notify();
    });
  },

  openBrandCard(cx) {
    const seq = ++this.brandCardSeq;
    this._brandCardTimer = cx.timer.after(250, (/** @type {any} */ cx2) => {
      if (seq !== this.brandCardSeq) return;
      this._brandCardTimer = null;
      this.brandStage = "card";
      cx2.notify();
    });
  },

  fadeInBrandStage(stage, cx) {
    this.brandStage = stage;
    this.brandFadeVisible = false;
    this.cancelBrandTransition("_brandFadeTimer");
    const seq = ++this.brandFadeSeq;
    this._brandFadeTimer = cx.timer.after(16, (/** @type {any} */ cx2) => {
      if (seq !== this.brandFadeSeq) return;
      this._brandFadeTimer = null;
      this.brandFadeVisible = true;
      cx2.notify();
    });
    cx.notify();
  },

  // The click keeps the intent shown by the capsule when it was rendered.
  brandPillAction(cx, intent) {
    if (this.demo || !this.configReady || this.updateBusy) return;
    if (intent === "check") return this.manualCheckUpdate(cx);
    if (intent === "install" && this.brandHasUpdate()) return this.updateMod(cx);
  },

  renderBrandZone(t, cliCtrl, rawRemote, bare, sf) {
    const hasUpdate = this.brandHasUpdate();
    const showVersion = Boolean(this.brandStage && this.modVersion);
    return h_flex().id("brand-zone").items_center().flex_none().relative().h(BRAND_HEIGHT)
      .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
      .child(this.renderBrandTitle(t, cliCtrl, rawRemote, bare))
      .when(hasUpdate && !showVersion, el => el.child(
        div().id("brand-dot").absolute().right(-1).top(-1).size(5).rounded_full()
          .bg(isLightTheme(t) ? "#2563eb" : "#60a5fa").border(1).border_color(sf.panelBg).flex_none()))
      .when(showVersion, el => el.child(this.renderBrandVersionSlot(t, hasUpdate, sf)));
  },

  renderBrandTitle(t, cliCtrl, rawRemote, bare) {
    const canOpenLocal = !this.remote && cliCtrl.targetOk;
    return div().id("open-magpie").px(2).h(BRAND_HEIGHT).rounded(4).flex_none().flex().items_center()
      .text_color(t.foreground)
      .on_hover((isOn, cx2) => this.hoverBrand("title", isOn, cx2))
      .when(canOpenLocal, el => el
        .cursor_pointer()
        .hover((s) => s.text_color(t.accent))
        .tooltip("Open Magpie ↗")
        .on_click((_, cx2) => {
          cx2.stop_propagation();
          this.spawnAction(cx2, (/** @type {any} */ cx3) => this.openMagpiePanel(cx3));
        }))
      .when(!canOpenLocal, el => el
        .tooltip(cliCtrl.reason ? `${rawRemote} · ${cliCtrl.reason}` : rawRemote))
      .child(bare
        ? div().text_size(12.5).font_medium().child("Magpie")
        : div().text_size(13).font_semibold().child("Magpie"));
  },

  renderBrandVersionSlot(t, hasUpdate, sf = surfaceTokens(t, false)) {
    const version = this.brandStage === "ver"
      ? this.renderBrandVersion(t)
      : this.renderBrandCapsule(t, hasUpdate, sf);
    return h_flex().id("brand-version-slot").absolute().left("100%").top(0).h(BRAND_HEIGHT)
      .pl(2).items_center()
      .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
      .on_hover((isOn, cx2) => this.hoverBrand("slot", isOn, cx2))
      .child(version);
  },

  brandVersionNode(id, opacity = 1) {
    return div().id(id).h(BRAND_HEIGHT).flex().items_center().flex_none().whitespace_nowrap()
      .opacity(this.brandFadeVisible ? opacity : 0)
      .transition("opacity", { duration: 150 });
  },

  renderBrandVersion(t) {
    return this.brandVersionNode("brand-version").px(3).rounded(4)
      .text_size(11).font_medium().text_color(t.muted)
      .tooltip(this.versionTooltip())
      .child(`v${this.modVersion}`);
  },

  brandCapsuleState(hasUpdate) {
    const interactive = !this.demo && this.configReady;
    if (!this.demo && this.updateBusy) {
      return { label: "Updating…", tooltip: "Installing the new release…", interactive: false, opacity: 0.55 };
    }
    if (interactive && this.updateChecking) {
      return { label: "Checking…", tooltip: "Checking for updates…", interactive: false, opacity: 0.55 };
    }
    return {
      label: `↑ v${this.modVersion}`,
      tooltip: hasUpdate ? `Click to install ${this.upd.latest}` : "Click to check for updates",
      interactive,
      opacity: 1,
    };
  },

  renderBrandCapsule(t, hasUpdate, sf = surfaceTokens(t, false)) {
    const { label, tooltip, interactive, opacity } = this.brandCapsuleState(hasUpdate);
    const intent = hasUpdate ? "install" : "check";
    const safeErr = this.updateError
      ? (this.masked ? redactDiagnosticText(this.updateError, gatewayRedactHosts(this), this.gatewayApiKey || null) : this.updateError).slice(0, 160)
      : "";
    return this.brandVersionNode("brand-pill", opacity).px(6).rounded_full()
      .text_size(10.5).font_semibold()
      .bg(hasUpdate ? rgba(t.accent, 0.14) : sf.chipBg)
      .border(1).border_color(hasUpdate ? rgba(t.accent, 0.45) : t.border)
      .text_color(hasUpdate ? t.accent : t.muted)
      .when(interactive, (/** @type {any} */ el) => el
        .cursor_pointer()
        .hover((/** @type {any} */ s) => s.bg(hasUpdate ? rgba(t.accent, 0.22) : t.hover))
        .on_click((/** @type {any} */ _, /** @type {any} */ cx2) => {
          cx2.stop_propagation();
          this.spawnAction(cx2, (/** @type {any} */ cx3) => this.brandPillAction(cx3, intent));
        }))
      .tooltip(safeErr ? `${tooltip}\nLast try failed: ${safeErr}` : tooltip)
      .child(label);
  },

  // Read-only release notes. The capsule above owns the install action.
  renderBrandNotesCard(t, g, hasUpdate, bare, sf) {
    const headerTop = bare ? 6 : HEADER_TOP;
    const safeErr = this.updateError
      ? (this.masked ? redactDiagnosticText(this.updateError, gatewayRedactHosts(this), this.gatewayApiKey || null) : this.updateError).slice(0, 160)
      : "";
    const items = (this.relNotes.items || []).slice(0, RELEASE_NOTES_BULLETS);
    const notesRows = items.map((it) => {
      const first = (it.notes || [])[0] || "";
      const line = `v${it.version}${first ? ` · ${first}` : ""}`;
      return h_flex().items_center().gap(5).min_w(0)
        .child(div().size(4).rounded_full().bg(t.border).flex_none())
        .child(div().text_size(9).text_color(t.muted).min_w(0).truncate().flex_1().child(line));
    });
    const panelW = this.viewportWidth?.() || (g.W + 34);
    const cardW = Math.min(264, Math.max(1, panelW - 20));
    const card = v_flex().id("brand-notes-card").w(cardW).overflow_hidden()
      .p(9).gap(5).rounded(9).bg(sf.popBg).border(1).border_color(t.border)
      .child(h_flex().items_center().gap(6)
        .child(div().text_size(10.5).font_semibold().text_color(t.foreground).child(`v${this.modVersion}`))
        .when(hasUpdate, el => el.child(div().px(5).py(0.5).rounded(4).flex_none()
          .bg(rgba(t.accent, 0.14)).border(1).border_color(rgba(t.accent, 0.4))
          .text_size(8.5).font_semibold().text_color(t.accent).child(`${this.upd.latest} available`)))
        .child(div().flex_1().min_w(4)))
      .when(notesRows.length > 0, el => el.child(v_flex().gap(2).children(notesRows)))
      .when(notesRows.length === 0 && this.releaseNotesLoading, el => el
        .child(div().text_size(9).text_color(t.dim).child("Loading release notes…")))
      .when(notesRows.length === 0 && !this.releaseNotesLoading, el => el
        .child(div().text_size(9).text_color(t.dim).child("No release notes cached.")))
      .child(h_flex().items_center()
        .child(div().id("brand-notes-link").text_size(9).font_medium().text_color(t.accent).flex_none()
          .cursor_pointer().hover(s => s.text_color(t.foreground))
          .tooltip(`github.com/${UPDATE_REPO}/releases`)
          .on_click((_, cx2) => {
            cx2.stop_propagation();
            cx2.open_url(`https://github.com/${UPDATE_REPO}/releases`);
          })
          .child("Release notes ↗")))
      .when(Boolean(safeErr), el => el.child(div().text_size(9)
        .text_color(statusPalette(t).err).child(`Last try failed: ${safeErr}`)));
    return v_flex().id("brand-notes-zone").absolute().left(HEADER_GUTTER).top(headerTop + BRAND_HEIGHT)
      .w(cardW).gap(0)
      .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
      .on_hover((isOn, cx2) => this.hoverBrand("card", isOn, cx2))
      .child(div().id("brand-notes-bridge").w(cardW).h(8).flex_none())
      .child(card);
  },

  effectiveGatewayBaseUrl() {
    return this.explicitBaseUrl
      ? String(this.baseUrl ?? "")
      : String(this.discoveredBaseUrl || this.baseUrl || DEFAULT_BASE_URL);
  },

  _maskCustomGwLabel(rawName, fallback = "", targetGw = null) {
    const s = String(rawName || "").trim();
    if (!s) return "";
    if (!this.masked) return s;
    const remStr = String(this.remote || "");
    const targetRem = String(targetGw?.remote || "");
    const sensHosts = [
      nonLoopbackGatewayHost(this.effectiveGatewayBaseUrl?.() || this.baseUrl),
      nonLoopbackGatewayHost(targetGw?.baseUrl),
      (remStr.includes(".") || remStr.includes("@")) ? remStr : "",
      (targetRem.includes(".") || targetRem.includes("@")) ? targetRem : "",
    ];
    const extraKeys = [this.gatewayApiKey, targetGw?.apiKey].filter(Boolean);
    const red = redactDisplayText(s, sensHosts, extraKeys.length ? extraKeys : null);
    if (s.includes("@") || s.includes("://") || red.includes("[redacted")) {
      return fallback;
    }
    return red;
  },

  safeHeaderTargetLabel() {
    const eff = this.effectiveGatewayBaseUrl();
    const activeGw = (this.gateways || []).find((x) => x.id === this.activeGatewayId) || null;
    if (this.remote) {
      const remHost = (this.masked && (String(this.remote).includes(".") || String(this.remote).includes("@")))
        ? "Remote Host"
        : String(this.remote);
      if (this.masked && eff && !isLoopbackOrigin(eff)) {
        return `${remHost} · ${urlSchemeOf(eff)}://•••`;
      }
      if (this.masked && remHost === "Remote Host") {
        return `${remHost} · ${(eff || DEFAULT_BASE_URL).replace(/^https?:\/\//i, "")}`;
      }
      const defRem = `${remHost} · ${(eff || DEFAULT_BASE_URL).replace(/^https?:\/\//i, "")}`;
      const rawRemLbl = String(this.remoteLabel || defRem);
      return this.masked ? (this._maskCustomGwLabel(rawRemLbl, defRem) || defRem) : rawRemLbl;
    }
    if (eff && !isLoopbackOrigin(eff)) {
      const customName = activeGw?.kind === "url" ? String(activeGw.name || "") : "";
      if (this.masked) {
        const safeName = this._maskCustomGwLabel(customName, "");
        const maskedAddr = `${urlSchemeOf(eff)}://•••`;
        return safeName ? `${safeName} · ${maskedAddr}` : maskedAddr;
      }
      return customName ? `${customName} · ${eff}` : eff;
    }
    const rawLbl = String(this.remoteLabel || "");
    if (!this.masked || !rawLbl) return rawLbl;
    return this._maskCustomGwLabel(rawLbl, eff ? eff.replace(/^https?:\/\//i, "") : "Localhost");
  },

  gatewayToggleSpec(g) {
    const eff = this.effectiveGatewayBaseUrl();
    const isDefaultLocal = !this.remote && !this.configError && isDefaultLocalLoopback(eff);
    const panelW = this.viewportWidth?.() || (g.W + 34);
    const yieldForBrand = panelW <= 348 && Boolean(this.brandStage);
    const compact = isDefaultLocal || yieldForBrand;
    if (this.configError) {
      return { compact, isDefaultLocal: false, shortLabel: "Config error", tooltip: "config.json is invalid · Switch gateway" };
    }
    if (isDefaultLocal) {
      return { compact: true, isDefaultLocal: true, shortLabel: "Localhost", tooltip: "Localhost · 127.0.0.1:3425 · Switch gateway" };
    }
    const activeGw = (this.gateways || []).find((x) => x.id === this.activeGatewayId) || null;
    if (this.remote) {
      const rawCustomName = activeGw?.kind === "remote" ? String(activeGw.name || "").trim() : "";
      const autoFiltered = isAutoRemoteLabel(rawCustomName, this.remote) ? "" : rawCustomName;
      const customName = this._maskCustomGwLabel(autoFiltered, "");
      const remHost = (this.masked && (String(this.remote).includes(".") || String(this.remote).includes("@")))
        ? "Remote Host"
        : String(this.remote);
      const addrSummary = (this.masked && eff && !isLoopbackOrigin(eff))
        ? `${urlSchemeOf(eff)}://•••`
        : (eff || DEFAULT_BASE_URL).replace(/^https?:\/\//i, "");
      const hostSummary = `${remHost} · ${addrSummary}`;
      return {
        compact,
        isDefaultLocal: false,
        shortLabel: customName || remHost,
        tooltip: `${customName ? `${customName} (${hostSummary})` : hostSummary} · Switch gateway`,
      };
    }
    const rawUrlName = activeGw?.kind === "url" ? String(activeGw.name || "") : "";
    const customUrlName = this._maskCustomGwLabel(rawUrlName, "");
    if (eff && !isLoopbackOrigin(eff)) {
      if (this.masked) {
        const maskedAddr = `${urlSchemeOf(eff)}://•••`;
        return {
          compact,
          isDefaultLocal: false,
          shortLabel: customUrlName || "Remote URL",
          tooltip: `${customUrlName ? `${customUrlName} · ${maskedAddr}` : maskedAddr} · Switch gateway`,
        };
      }
      return {
        compact,
        isDefaultLocal: false,
        shortLabel: customUrlName || eff,
        tooltip: `${customUrlName ? `${customUrlName} · ${eff}` : eff} · Switch gateway`,
      };
    }
    const loopDisp = eff ? eff.replace(/^https?:\/\//i, "") : "Custom URL";
    return {
      compact,
      isDefaultLocal: false,
      shortLabel: customUrlName || loopDisp,
      tooltip: `${customUrlName ? `${customUrlName} · ${eff || loopDisp}` : `Localhost · ${loopDisp}`} · Switch gateway`,
    };
  },

  gatewayItemDisplay(gw) {
    if (!gw || gw.id === "local" || gw.kind === "local") {
      const disc = (!this.configError && this.activeGatewayId === "local" && this.discoveredBaseUrl)
        ? String(this.discoveredBaseUrl).replace(/^https?:\/\//i, "")
        : "127.0.0.1:3425";
      return { title: "Localhost", subtitle: disc };
    }
    if (gw.kind === "remote") {
      const eff = (!this.configError && this.activeGatewayId === gw.id && this.discoveredBaseUrl)
        ? String(this.discoveredBaseUrl)
        : String(gw.baseUrl || DEFAULT_BASE_URL);
      const addrTxt = (this.masked && !isLoopbackOrigin(eff))
        ? `${urlSchemeOf(eff)}://•••`
        : eff.replace(/^https?:\/\//i, "");
      const rawName = String(gw.name || "").trim();
      const autoFiltered = isAutoRemoteLabel(rawName, gw.remote) ? "" : rawName;
      const customName = this._maskCustomGwLabel(autoFiltered, "", gw);
      const hideRem = Boolean(this.masked && (String(gw.remote || "").includes(".") || String(gw.remote || "").includes("@")));
      const remDisp = hideRem ? "Remote Host" : gw.remote;
      const title = customName || remDisp;
      const subtitle = (!hideRem && customName && customName !== gw.remote)
        ? `hc · ${gw.remote} · ${addrTxt}`
        : `hc · ${addrTxt}`;
      return { title, subtitle };
    }
    const url = String(gw.baseUrl || "");
    if (this.masked && url && !isLoopbackOrigin(url)) {
      const safeName = this._maskCustomGwLabel(gw.name, "Remote URL", gw);
      return { title: safeName || "Remote URL", subtitle: `${urlSchemeOf(url)}://•••` };
    }
    const safeLocalName = this.masked ? this._maskCustomGwLabel(gw.name, url || "Localhost", gw) : gw.name;
    return { title: safeLocalName || url, subtitle: url };
  },

  renderGatewayToggle(t, g) {
    const pal = statusPalette(t);
    const panelW = this.viewportWidth?.() || (g.W + 34);
    const { compact, shortLabel, tooltip } = this.gatewayToggleSpec(g);
    const open = Boolean(this.gatewayMenuOpen);
    const tone = this.configError ? pal.err : (open ? t.foreground : (compact ? t.dim : t.foreground));
    const dotColor = this.configError ? pal.err : (this.offline ? t.dim : pal.okDot);
    const btn = compact
      ? h_flex().id("gateway-toggle").h_full().px(5).gap(3).items_center().flex_none()
      : h_flex().id("gateway-toggle").h_full().px(6).gap(4).items_center().min_w(0);
    return btn.cursor_pointer()
      .when(open, el => el.bg(t.selected))
      .text_color(tone)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tooltip)
      .on_click((_, cx2) => { cx2.stop_propagation(); this.toggleGatewayMenu(cx2); })
      .child(div().id("gateway-toggle-dot").size(5).rounded_full().flex_none().bg(dotColor))
      .when(!compact, el => el.child(div().id("gateway-toggle-label").text_size(9.5).font_medium()
        .min_w(0).max_w(panelW <= 280 ? 84 : 120).truncate()
        .child(shortLabel)))
      .child(svg("mods/routing/icons/chevron-down.svg").size(9).flex_none().text_color(open ? t.foreground : t.dim));
  },

  renderPopovers(t, g, bare, sf) {
    const out = [];
    const pal = statusPalette(t);
    // The bare header is 32px (was 36px): lift the root-level overlays by 4px.
    const dy = bare ? -4 : 0;
    const panelH = this.viewportHeight?.() || 0;
    const cliCtrl = this.cliControlState();
    const showAgentMenu = !this.offline && Boolean(this.agentMenu && cliCtrl.writable);
    const showGatewayMenu = Boolean(this.gatewayMenuOpen);
    const showUsagePopover = !this.masked && !this.offline && Boolean(this.usagePopoverOpen);
    const showProfileMenu = !this.demo && !this.offline && Boolean(this.profileMenuOpen) && cliCtrl.writable;
    if (showAgentMenu || showGatewayMenu || showUsagePopover || showProfileMenu) {
      out.push(div().id("popover-backdrop").absolute().inset_0()
        .on_mouse_down("left", (_e, cx2) => { cx2.stop_propagation(); this.closeMenus(cx2); })
        .on_mouse_down("right", (_e, cx2) => { cx2.stop_propagation(); this.closeMenus(cx2); }));
    }
    if (showAgentMenu) {
      const m = this.agentMenu;
      const cliAgent = m.cliAgent || resolveCliAgent(m.agent);
      const isBusy = Boolean(m.busy || (cliAgent && this.agentWrites.has(cliAgent)));
      const models = m.models || [];
      const gwHosts = gatewayRedactHosts(this);
      const activeModel = models.find((/** @type {any} */ x) =>
        m.currentModel && (x.id === m.currentModel || x.id.endsWith(`/${m.currentModel}`)));
      const efforts = activeModel?.efforts?.length
        ? activeModel.efforts
        : (m.currentEffort ? ["low", "medium", "high", "xhigh", "max"] : []);
      const serviceTiers = Array.isArray(activeModel?.serviceTiers) ? activeModel.serviceTiers : [];
      const curFast = String(m.currentFast || "").trim().toLowerCase();
      const tierModelId = String(activeModel?.id || m.currentModel || "").trim();
      const canSetModelTier = Boolean(tierModelId && tierModelId.includes("/") && isSafeCliToken(tierModelId));
      const showFastRow = !m.loading && canSetModelTier && (serviceTiers.length > 0 || curFast === "on" || curFast === "ultra");
      const fastModes = [{ id: "off", label: "Normal", cli: "usual" }];
      if (serviceTiers.some((/** @type {any} */ st) => st.id === "on") || !serviceTiers.length) {
        fastModes.push({ id: "on", label: "Fast", cli: "fast" });
      }
      if (serviceTiers.some((/** @type {any} */ st) => st.id === "ultra") || curFast === "ultra") {
        fastModes.push({ id: "ultra", label: "Ultra", cli: "ultrafast" });
      }
      const searchQuery = String(this._agentSearchQuery || "").trim().toLowerCase();
      const showSearchBox = !m.loading && (models.length > 6 || Boolean(searchQuery));
      const filteredModels = searchQuery
        ? models.filter((/** @type {any} */ mod) => {
            const idStr = String(mod.id || "").toLowerCase();
            const lblStr = String(mod.label || "").toLowerCase();
            return idStr.includes(searchQuery) || lblStr.includes(searchQuery);
          })
        : models;
      const maxIdx = Math.max(0, (this.agents?.length || 1) - 1);
      const agentRow = g.agent(Math.max(0, Math.min(maxIdx, m.rowIndex || 0)));
      const desiredTop = Math.min(240, Math.round(42 + dy + agentRow.cy + 15));
      const agentPos = clampPopoverLayout(panelH, desiredTop, 260, 34 + dy);
      const extraChrome = (showFastRow ? 34 : 0) + (showSearchBox ? 32 : 0);
      const agentChromeH = (efforts.length ? 112 : 64) + extraChrome + (m.error ? 28 : 0);
      const agentCompactOverflow = Boolean(agentPos.maxH != null && agentPos.maxH < agentChromeH + 48);
      const modelsMaxH = agentPos.maxH != null
        ? Math.min(190, Math.max(48, agentPos.maxH - (efforts.length ? 112 : 64) - extraChrome - (m.error ? 22 : 0)))
        : 190;
      const searchState = showSearchBox ? this._agentSearchInput : null;
      out.push(v_flex().id("agent-menu-popover").absolute().left(10).right(10).max_w(312).top(agentPos.top)
        .when(agentCompactOverflow, el => el.overflow_y_scroll().overflow_x_hidden())
        .when(!agentCompactOverflow, el => el.overflow_hidden())
        .when(agentPos.maxH != null, el => el.max_h(agentPos.maxH))
        .p(8).gap(6).rounded(8).bg(sf.popBg).border(1).border_color(t.accent)
        .when(Boolean(this._menuFocus), el => el.track_focus(this._menuFocus))
        .on_key_down((e, cx2) => {
          if (keyNameOf(e) === "escape") {
            cx2.stop_propagation();
            this.closeMenus(cx2);
          }
        })
        // The backdrop closes on a right click too: one inside the popover is not outside it.
        .on_mouse_down("right", (_e, cx2) => cx2.stop_propagation())
        .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
        .child(h_flex().items_center().gap(6)
          .child(iconEl(m.agent, 13, hueOf(m.agent, pal.light), this.providerIcons))
          .child(div().text_size(11).font_semibold().flex_1().truncate()
            .child(`${agentLabel(m.agent)} Quick Switch`))
          .when(isBusy, el => el.child(div().text_size(9).text_color(t.accent).child("Applying…")))
          .child(div().id("agent-menu-close").px(4).text_size(11).text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground))
            .on_click((_, cx2) => { cx2.stop_propagation(); this.closeMenus(cx2); })
            .child("×")))
        .when(m.loading, el => el.child(div().text_size(9.5).text_color(t.dim).py(4).child("Loading agent config…")))
        .when(Boolean(m.error), el => el.child(div().text_size(9.5).text_color(pal.err)
          .child(this.masked ? redactDiagnosticText(m.error, gwHosts, this.gatewayApiKey || null) : m.error)))
        .when(!m.loading && efforts.length > 0, el => el
          .child(v_flex().gap(3)
            .child(div().text_size(9).text_color(t.dim).child("Effort"))
            .child(h_flex().gap(4).items_center().flex_wrap()
              .children(efforts.map((/** @type {string} */ eff) => {
                const cur = m.currentEffort === eff;
                const tone = effortTone(eff, pal.light);
                return div().id(`effort-${eff}`).px(6).py(2).rounded(4).text_size(9.5)
                  .bg(cur ? rgba(tone.color, pal.light ? 0.14 : 0.22) : rgba(tone.color, pal.light ? 0.05 : 0.09))
                  .border(1).border_color(cur ? tone.color : rgba(tone.color, pal.light ? 0.28 : 0.35))
                  .text_color(tone.color)
                  .when(cur || tone.bold, e => e.font_semibold())
                  .when(isBusy, e => e.opacity(0.55))
                  .when(!isBusy, e => e.cursor_pointer().hover(s => s.bg(rgba(tone.color, 0.18)))
                    .on_click((_, cx2) => { cx2.stop_propagation(); this.spawnAction(cx2, (/** @type {any} */ cx3) => this.setAgentEffort(m.agent, eff, cx3)); }))
                  .child(eff);
              })))))
        .when(showFastRow, el => {
          const safeTierModel = this.masked ? redactDisplayText(tierModelId, gwHosts, this.gatewayApiKey || null) : tierModelId;
          return el.child(v_flex().id("agent-fast-row").gap(3)
            .child(h_flex().items_center().justify_between().gap(4)
              .child(div().text_size(9).text_color(t.dim).child("Model Speed"))
              .child(div().text_size(8.5).text_color(t.dim).truncate().max_w(168).child(safeTierModel)))
            .child(h_flex().gap(4).items_center().flex_wrap()
              .children(fastModes.map((fm) => {
                const active = fm.id === "off" ? (!curFast || curFast === "off") : curFast === fm.id;
                const fCol = fm.id === "ultra" ? (pal.light ? "#b45309" : "#f59e0b") : (pal.light ? "#0891b2" : "#22d3ee");
                return div().id(`agent-fast-${fm.id}`).px(6).py(2).rounded(4).text_size(9.5)
                  .bg(active ? (fm.id === "off" ? t.selected : rgba(fCol, pal.light ? 0.14 : 0.22)) : sf.popWellBg)
                  .border(1).border_color(active ? (fm.id === "off" ? t.accent : fCol) : t.border)
                  .text_color(active ? (fm.id === "off" ? t.foreground : fCol) : t.muted)
                  .tooltip(`Set model tier (${fm.cli}) for ${safeTierModel}`)
                  .when(active, s => s.font_semibold())
                  .when(isBusy, s => s.opacity(0.55))
                  .when(!isBusy, s => s.cursor_pointer().hover(h => h.bg(t.hover).text_color(t.foreground))
                    .on_click((_, cx2) => {
                      cx2.stop_propagation();
                      this.spawnAction(cx2, (/** @type {any} */ cx3) => this.setAgentFast(m.agent, tierModelId, fm.id, cx3));
                    }))
                  .child(fm.label);
              }))));
        })
        .when(showSearchBox, el => el
          .child(h_flex().id("agent-model-search").w_full().min_w(0).h(24).px(7).rounded(5).items_center().overflow_hidden()
            .bg(sf.popWellBg).border(1).border_color(searchQuery ? t.accent : t.border)
            .cursor_text().text_size(9.5).text_color(t.foreground)
            .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
            .on_click((_, cx2) => {
              cx2.stop_propagation();
              const created = !this._agentSearchInput;
              this.ensureAgentSearchInput?.();
              if (created) {
                try { cx2?.notify?.(); } catch (_) {}
                if (typeof cx2?.timer?.after === "function") {
                  const focusInput = () => {
                    if (this._closed || !this.agentMenu) return;
                    try { this._agentSearchInput?.focus?.(); } catch (_) {}
                  };
                  try { cx2.timer.after(0, focusInput, { owner: this }); } catch (_) {
                    try { cx2.timer.after(0, focusInput); } catch (_) {}
                  }
                }
              } else {
                try { this._agentSearchInput?.focus?.(); } catch (_) {}
              }
            })
            .on_key_down((e, cx2) => {
              if (keyNameOf(e) === "escape") {
                cx2.stop_propagation();
                this.closeMenus(cx2);
              }
            })
            .child(searchState
              ? Input.new(searchState).w_full().min_w(0).flex_1().overflow_hidden().text_size(9.5).text_color(t.foreground)
              : div().w_full().min_w(0).truncate().text_size(9.5).text_color(searchQuery ? t.foreground : t.dim)
                .child(searchQuery || "Filter models…"))))
        .when(!m.loading && models.length > 0, el => el
          .child(v_flex().gap(3)
            .when(!agentCompactOverflow, c => c.min_h(0).flex_shrink(1))
            .when(agentCompactOverflow, c => c.flex_none())
            .child(div().text_size(9).text_color(t.dim).child(searchQuery ? `Model (${filteredModels.length}/${models.length})` : "Model"))
            .child(v_flex().id("agent-models-list").gap(2)
              .when(!agentCompactOverflow, lst => lst.max_h(modelsMaxH).min_h(0).flex_shrink(1).overflow_y_scroll())
              .when(agentCompactOverflow, lst => lst.flex_none())
              .when(filteredModels.length === 0, lst => lst.child(
                div().px(6).py(6).text_size(9.5).text_color(t.dim).child("No matching models")))
              .children(filteredModels.map((/** @type {any} */ mod) => {
                const isCur = Boolean(m.currentModel && (mod.id === m.currentModel || mod.id.endsWith(`/${m.currentModel}`)));
                const slash = typeof mod.id === "string" ? mod.id.indexOf("/") : -1;
                const fallbackLabel = slash > 0 ? shortModelName(mod.id, mod.id.slice(0, slash)) : (mod.id || "");
                // A custom relay/provider model can embed a private host.
                const modLabel = this.masked ? redactDisplayText(mod.label || fallbackLabel, gwHosts, this.gatewayApiKey || null) : (mod.label || fallbackLabel);
                const modIdTxt = this.masked ? redactDisplayText(mod.id, gwHosts, this.gatewayApiKey || null) : mod.id;
                return h_flex().id(`pick-model-${mod.id}`).flex_none().px(6).py(4).gap(6).rounded(5).items_center()
                  .bg(isCur ? t.selected : sf.popWellBg)
                  .border(1).border_color(isCur ? t.accent : t.border)
                  .when(isBusy, e => e.opacity(0.55))
                  .when(!isBusy, e => e.cursor_pointer().hover(s => s.bg(t.hover))
                    .on_click((_, cx2) => { cx2.stop_propagation(); this.spawnAction(cx2, (/** @type {any} */ cx3) => this.setAgentModel(m.agent, mod.id, cx3)); }))
                  .child(div().size(5).rounded(2.5).bg(isCur ? t.accent : t.dim).flex_none())
                  .child(div().text_size(10).when(isCur, e => e.font_semibold()).text_color(isCur ? t.foreground : t.muted).truncate().flex_1().min_w(0)
                    .child(modLabel))
                  .child(div().text_size(8.5).text_color(t.dim).max_w(118).truncate().flex_none().child(modIdTxt));
              }))))));
    }
    if (showGatewayMenu) {
      const panelW = this.viewportWidth?.() || (g.W + 34);
      const popW = Math.min(264, Math.max(1, panelW - 20));
      const gateways = this.gateways?.length ? this.gateways : [createLocalGateway()];
      const existingRemoteSet = new Set(
        gateways.filter((gw) => gw.kind === "remote" && gw.remote).map((gw) => String(gw.remote).toLowerCase()),
      );
      const quickMachines = this.demo
        ? []
        : (this.hcMachines || []).filter((mName) => !existingRemoteSet.has(String(mName).toLowerCase()));
      const addOpen = !this.demo && Boolean(this.addGatewayOpen);
      const modeRemote = this.addGatewayMode !== "url";
      const showQuickAdd = !this.demo && quickMachines.length > 0 && !addOpen;
      const formBaseH = 210;
      const formH = this.demo
        ? 22
        : (addOpen ? (this.addGatewayError ? formBaseH + 28 : formBaseH) : 28);
      const quickH = showQuickAdd ? 38 : 0;
      const cfgWarnH = this.configError ? 20 : 0;
      const tightForm = Boolean(addOpen && panelH > 0 && (panelH - (34 + dy) - 10) < 260);
      const gwEstH = Math.min(360, 42 + cfgWarnH + (tightForm ? 0 : gateways.length * 40) + quickH + formH);
      const gwPos = clampPopoverLayout(panelH, 34 + dy, gwEstH, 34 + dy);
      const hideListForForm = Boolean(
        addOpen && gwPos.maxH != null && gwPos.maxH < Math.max(260, 40 + cfgWarnH + formH + 56),
      );
      const compactOverflow = Boolean(
        !addOpen && gwPos.maxH != null && gwPos.maxH < (40 + cfgWarnH + quickH + formH + 48),
      );
      const gwScrollable = hideListForForm || compactOverflow;
      const gwListMaxH = gwPos.maxH != null
        ? Math.min(220, Math.max(48, gwPos.maxH - 40 - cfgWarnH - quickH - formH))
        : 220;
      out.push(v_flex().id("gateway-menu-popover").absolute().right(10).top(gwPos.top).w(popW)
        .text_size(9.5).text_color(t.foreground)
        .when(gwScrollable, el => el.overflow_y_scroll().overflow_x_hidden())
        .when(!gwScrollable, el => el.overflow_hidden())
        .when(gwPos.maxH != null, el => el.max_h(gwPos.maxH))
        .p(8).gap(5).rounded(8).bg(sf.popBg).border(1).border_color(t.accent)
        .when(Boolean(this._menuFocus), el => el.track_focus(this._menuFocus))
        .on_key_down((e, cx2) => {
          if (keyNameOf(e) === "escape") this.handleGatewayEscape(cx2);
        })
        .on_mouse_down("right", (_e, cx2) => cx2.stop_propagation())
        .on_mouse_down("left", (_e, cx2) => {
          cx2.stop_propagation();
          if (this._pendingDeleteGatewayId) {
            this._pendingDeleteGatewayId = null;
            cx2?.notify?.();
          }
        })
        .child(h_flex().items_center().justify_between()
          .child(div().text_size(10.5).font_semibold().child("Switch Gateway"))
          .child(div().id("gateway-menu-close").px(4).text_size(11).text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground))
            .on_click((_, cx2) => { cx2.stop_propagation(); this.closeMenus(cx2); })
            .child("×")))
        .when(Boolean(this.configError), el => el.child(
          div().id("gateway-config-warning").text_size(8.5).text_color(pal.warn)
            .child("config.json is invalid — pick Localhost for this session, or add/save a gateway to back up & repair.")))
        .when(!hideListForForm, el => el.child(v_flex().id("gateway-menu-list").gap(4)
          .when(!compactOverflow, el => el.max_h(gwListMaxH).min_h(0).flex_shrink(1).overflow_y_scroll())
          .when(compactOverflow, el => el.flex_none())
          .children(gateways.map((gw) => {
            const isCur = !this.configError && gw.id === this.activeGatewayId;
            const pres = this.gatewayItemDisplay(gw);
            const subTxt = (isCur && !this.offline && this.gatewayServes && !this.masked)
              ? `${pres.subtitle} · ${this.gatewayServes}`
              : pres.subtitle;
            const canDelete = !this.demo && gw.id !== "local" && gw.kind !== "local";
            return h_flex().id(`pick-gateway-${gw.id}`).flex_none().px(6).py(4).gap(6).rounded(5).items_center()
              .bg(isCur ? t.selected : sf.popWellBg)
              .border(1).border_color(isCur ? t.accent : t.border)
              .cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_, cx2) => {
                cx2.stop_propagation();
                this.spawnAction(cx2, (/** @type {any} */ cx3) => this.selectGateway(gw.id, cx3));
              })
              .child(v_flex().flex_1().min_w(0).gap(1)
                .child(h_flex().items_center().gap(5).min_w(0)
                  .child(div().text_size(10).font_semibold().text_color(isCur ? t.foreground : t.muted).truncate().min_w(0).child(pres.title))
                  .when(Boolean(gw.apiKey), el => el.child(div().id(`gateway-key-badge-${gw.id}`).px(3.5).py(0.5).rounded(3).text_size(7.5)
                    .bg(sf.chipBg).border(1).border_color(t.border).text_color(t.dim).flex_none().child("Key")))
                  .when(isCur, el => el.child(div().text_size(8.5).text_color(t.accent).flex_none().child("active"))))
                .child(div().text_size(8.5).text_color(t.dim).truncate().child(subTxt)))
              .when(canDelete, el => {
                const isPendingDel = this._pendingDeleteGatewayId === gw.id;
                return el.child(
                  div().id(`del-gateway-${gw.id}`).h(20).px(isPendingDel ? 7 : 6).rounded(4).flex_none()
                    .flex().items_center().justify_center()
                    .text_size(isPendingDel ? 9 : 11)
                    .when(isPendingDel, s => s.font_semibold().bg(rgba(pal.err, 0.14)).border(1).border_color(rgba(pal.err, 0.45)).text_color(pal.err))
                    .when(!isPendingDel, s => s.text_color(t.dim))
                    .cursor_pointer()
                    .hover(s => s.bg(rgba(pal.err, isPendingDel ? 0.22 : 0.14)).text_color(pal.err))
                    .tooltip(isPendingDel ? `Click again to remove ${pres.title}` : `Remove ${pres.title}`)
                    .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
                    .on_click((_, cx2) => {
                      cx2.stop_propagation();
                      if (this._pendingDeleteGatewayId === gw.id) {
                        this._pendingDeleteGatewayId = null;
                        this.spawnAction(cx2, (/** @type {any} */ cx3) => this.deleteGateway(gw.id, cx3));
                      } else {
                        this._pendingDeleteGatewayId = gw.id;
                        cx2?.notify?.();
                      }
                    })
                    .child(isPendingDel ? "Remove?" : "×"));
              });
          }))))
        .when(!this.demo && !addOpen, el => el.child(
          h_flex().gap(5).items_center().flex_none()
            .child(h_flex().id("open-add-gateway").flex_1().min_w(0).px(6).py(4).rounded(5).items_center().justify_center()
              .bg(sf.popWellBg).border(1).border_color(t.border)
              .text_size(9.5).font_medium().text_color(t.muted)
              .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.selected).text_color(t.foreground))
              .on_click((_, cx2) => { cx2.stop_propagation(); this.openAddGatewayForm(cx2); })
              .child("+ Add remote gateway"))
            .when(cliCtrl.writable, row => row.child(
              h_flex().id("open-profiles-menu").flex_none().px(7).py(4).rounded(5).items_center().justify_center()
                .bg(sf.popWellBg).border(1).border_color(t.border)
                .text_size(9.5).font_medium().text_color(t.muted)
                .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.accent).text_color(t.foreground))
                .tooltip("Switch Magpie profile")
                .on_click((_, cx2) => { cx2.stop_propagation(); this.openProfileMenu(cx2); })
                .child("Profiles ▸")))))
        .when(showQuickAdd, el => el.child(
          v_flex().flex_none().gap(3).pt(2)
            .child(div().text_size(8.5).text_color(t.dim).child("Herdr machines"))
            .child(h_flex().gap(4).items_center().flex_wrap()
              .children(quickMachines.slice(0, 6).map((mName, idx) =>
                div().id(`quick-add-machine-${mName}`).px(6).py(2).rounded(4).text_size(9).flex_none()
                  .max_w(Math.max(80, popW - 20)).truncate()
                  .bg(sf.popWellBg).border(1).border_color(t.border).text_color(t.muted)
                  .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.accent).text_color(t.foreground))
                  .on_click((_, cx2) => {
                    cx2.stop_propagation();
                    this.spawnAction(cx2, (/** @type {any} */ cx3) => this.quickAddMachine(mName, cx3));
                  })
                  .child(this.masked ? `+ Host ${idx + 1}` : `+ ${mName}`))))))
        .when(addOpen, el => {
          /**
           * @param {string} label
           * @param {string} hint
           * @param {string} wrapId
           * @param {string} fieldKey
           * @param {import("gpui-base").InputState | null} state
           * @param {string} fallbackText
           */
          const renderField = (label, hint, wrapId, fieldKey, state, fallbackText) => {
            const isFocused = this._gwFocusedField === fieldKey;
            return v_flex().gap(2.5).w_full().min_w(0)
              .child(h_flex().items_center().justify_between().gap(4).min_w(0)
                .child(div().text_size(8.5).font_medium().text_color(t.muted).flex_none().child(label))
                .child(div().text_size(8).text_color(t.dim).truncate().min_w(0).child(hint)))
              .child(h_flex().id(wrapId).w_full().min_w(0).h(25).px(7).rounded(5).items_center().overflow_hidden()
                .bg(sf.popWellBg).border(1).border_color(isFocused ? t.accent : t.border)
                .hover(s => s.border_color(isFocused ? t.accent : t.muted))
                .cursor_text().text_size(9.5).line_height(1.25).text_color(t.foreground)
                .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
                .on_click((_, cx2) => {
                  cx2.stop_propagation();
                  if (this._gwFocusedField !== fieldKey) {
                    try { state?.focus?.(); } catch (_) {}
                  }
                })
                .on_key_down((e, cx2) => {
                  const kn = keyNameOf(e);
                  if (kn === "escape") {
                    this.handleGatewayEscape(cx2);
                  } else if (kn === "tab" || kn === "shift-tab") {
                    cx2.stop_propagation();
                    const reverse = kn === "shift-tab" || Boolean(e?.modifiers?.shift || e?.shift);
                    this.cycleGatewayFormFocus?.(fieldKey, reverse, cx2);
                  }
                })
                .child(state
                  ? Input.new(state).w_full().min_w(0).flex_1().overflow_hidden().text_size(9.5).line_height(1.25).text_color(t.foreground)
                  : div().w_full().min_w(0).truncate().text_size(9.5).text_color(t.dim).child(fallbackText)));
          };
          return el.child(
            v_flex().id("add-gateway-form").flex_none().mt(2).pt(6).gap(6).w_full().min_w(0).overflow_hidden().border_t(1).border_color(t.border)
              .child(h_flex().p(2).gap(2).rounded(5).bg(sf.popWellBg).border(1).border_color(t.border)
                .child(div().id("gw-mode-remote").flex_1().min_w(0).py(2.5).rounded(4).text_size(9)
                  .flex().items_center().justify_center()
                  .when(modeRemote, s => s.bg(t.selected).border(1).border_color(t.accent).text_color(t.foreground).font_semibold())
                  .when(!modeRemote, s => s.text_color(t.muted).font_medium().cursor_pointer().hover(h => h.bg(t.hover).text_color(t.foreground)))
                  .on_click((_, cx2) => { cx2.stop_propagation(); this.setAddGatewayMode("remote", cx2); })
                  .child("Herdr Host"))
                .child(div().id("gw-mode-url").flex_1().min_w(0).py(2.5).rounded(4).text_size(9)
                  .flex().items_center().justify_center()
                  .when(!modeRemote, s => s.bg(t.selected).border(1).border_color(t.accent).text_color(t.foreground).font_semibold())
                  .when(modeRemote, s => s.text_color(t.muted).font_medium().cursor_pointer().hover(h => h.bg(t.hover).text_color(t.foreground)))
                  .on_click((_, cx2) => { cx2.stop_propagation(); this.setAddGatewayMode("url", cx2); })
                  .child("Direct URL")))
              .when(modeRemote, f => f.child(renderField("Host", "Herdr / SSH alias", "gw-host-input-wrap", "host", this._gwHostInput, "e.g. columbus")))
              .when(modeRemote, f => f.child(renderField("Port / URL", "optional · auto", "gw-remote-port-input-wrap", "remotePort", this._gwRemotePortInput, "Port or URL (auto)")))
              .when(!modeRemote, f => f.child(renderField("Endpoint", "http:// or https://", "gw-url-input-wrap", "url", this._gwUrlInput, "http://10.0.0.5:3425")))
              .when(!modeRemote, f => f.child(renderField("Key", "optional Bearer token", "gw-apikey-input-wrap", "apiKey", this._gwApiKeyInput, "Bearer token (optional)")))
              .child(renderField("Name", "optional", "gw-name-input-wrap", "name", this._gwNameInput, "Display label"))
              .when(Boolean(this.addGatewayError), f => f.child(
                div().id("add-gateway-error").w_full().min_w(0).px(6).py(3).rounded(4)
                  .bg(rgba(pal.err, 0.10)).border(1).border_color(rgba(pal.err, 0.28))
                  .text_size(8.5).line_height(1.3).text_color(pal.err).child(this.addGatewayError)))
              .child(h_flex().gap(5).items_center().justify_end()
                .child(div().id("cancel-add-gateway").px(7).py(2.5).rounded(4).text_size(9).font_medium()
                  .bg(sf.popWellBg).border(1).border_color(t.border).text_color(t.muted)
                  .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_, cx2) => { cx2.stop_propagation(); this.cancelAddGateway(cx2); })
                  .child("Cancel"))
                .child(div().id("submit-add-gateway").px(8).py(2.5).rounded(4).text_size(9).font_semibold()
                  .bg(t.accent).text_color(t.canvas)
                  .cursor_pointer().hover(s => s.opacity(0.88))
                  .on_click((_, cx2) => {
                    cx2.stop_propagation();
                    this.spawnAction(cx2, (/** @type {any} */ cx3) => this.submitAddGateway(cx3));
                  })
                  .child("Save & Switch"))));
        })
        .when(Boolean(this.demo), el => el.child(
          div().id("gateway-demo-note").pt(1).text_size(8.5).text_color(t.dim)
            .child("Demo mode · read-only preview"))));
    }
    const quotasMap = /** @type {Record<string, any>} */ (this.quotas);
    const showQuotaHover = !this.offline && !this.quotaOpen && Boolean(this.hoveredQuotaProv && quotasMap && Object.hasOwn(quotasMap, this.hoveredQuotaProv) && quotasMap[this.hoveredQuotaProv]) && !this.agentMenu && !showGatewayMenu && !showUsagePopover && !showProfileMenu;
    if (showQuotaHover) {
      const provId = /** @type {string} */ (this.hoveredQuotaProv);
      const group = quotasMap[provId];
      const accts = this.orderedAccounts(provId, group.accounts || []);
      const rate = computeBurnRate(this.quotaHistory.get(provId), Date.now());
      // The card is at most 312px wide minus border and two paddings (30px); a
      // window row also needs ~104px for value, reset text and gaps. Shrink the
      // name and bar together so a narrow panel keeps the reset time on screen
      // (the 68 + 64 split is unchanged whenever the card is wide enough, and a
      // 200px panel's row still fits inside hoverInnerW - 104).
      const hoverPanelW = this.viewportWidth?.() || (g.W + 34);
      const hoverInnerW = Math.min(312, Math.max(1, hoverPanelW - 20)) - 30;
      const winSpace = Math.max(36, Math.min(132, hoverInnerW - 104));
      const winNameW = Math.round(winSpace * 68 / 132);
      const winBarW = winSpace - winNameW;
      const acctCards = accts.slice(0, 4).map((/** @type {any} */ q, /** @type {number} */ idx) => {
        const lbl = this.safeAcctAlias(q) || (!this.masked && q.user ? q.user : (accts.length > 1 ? `Account ${q.num || idx + 1}` : "Account"));
        const effPlan = !this.masked ? resolveEffectivePlan(q.plan, q.kind, Boolean(String(q.user || "").trim())) : "";
        const planTxt = effPlan ? (/^api$/i.test(effPlan) ? "API" : String(effPlan).replace(/\b([a-z])([a-z]*)\b/g, (_, a, b) => a.toUpperCase() + b)) : "";
        const showPlan = planTxt && planTxt.toLowerCase() !== lbl.toLowerCase();
        const qPlanSpec = showPlan ? planTierSpec(planTxt, pal.light) : null;
        const qPct = typeof q.left === "number" && Number.isFinite(q.left) ? Math.max(0, Math.round(q.left)) : null;
        const dotCol = qPct != null
          ? (qPct < 10 ? pal.err : qPct < 30 ? pal.warn : pal.okDot)
          : (q.error && !q.balance ? pal.err : pal.okDot);
        const wins = (q.windows || []).filter((/** @type {any} */ w) => !w.text).slice(0, 4);
        const winRows = wins.map((/** @type {any} */ w) => {
          const { frac, color: col, barColor: barCol, valText: valTxt } = quotaWindowBarSpec(w, pal);
          const resetIso = validResetsAt(w.resetsAt);
          const resetTxt = resetIso ? this.fmtUntil(resetIso) : "";
          return h_flex().items_center().gap(5)
            .when(Boolean(w.aside), (el) => el.opacity(0.68))
            .child(div().w(winNameW).text_size(8.5).text_color(t.muted).flex_none().truncate().child(w.name || "Window"))
            .child(div().w(winBarW).h(4).rounded(2).bg(t.border).flex_none()
              .when(frac > 0, (el) => el.child(div().h_full().rounded(2).w(Math.max(2, Math.round(winBarW * frac))).bg(barCol || col))))
            .child(div().text_size(8.5).font_semibold().text_color(col).flex_none().child(valTxt))
            .child(div().flex_1().min_w(2))
            .when(Boolean(resetTxt), (el) => el.child(div().text_size(8).text_color(t.dim).flex_none().child(resetTxt)));
        });
        const hoverMetaParts = [];
        if (!this.masked) {
          if (q.resets?.count > 0) hoverMetaParts.push(`${q.resets.count} reset`);
          if (q.until) {
            const dStr = fmtShortDate(q.until);
            if (dStr) hoverMetaParts.push(`${q.renew === "auto" ? "Renews" : "Expires"} ${dStr}`);
          }
          if (q.maxHoldsCost >= 1) hoverMetaParts.push(`~${fmtUsageCost(q.maxHoldsCost, true)} routed`);
        }
        const shownBal = this.masked ? "" : q.balance;
        const hasRawBal = Boolean(q.balance);
        return v_flex().flex_none().p(6).gap(3).rounded(6).bg(sf.popWellBg).border(1).border_color(t.border)
          .child(h_flex().items_center().gap(5).min_w(0)
            .child(div().size(5).rounded(2.5).bg(dotCol).flex_none())
            .child(div().text_size(9.5).font_semibold().text_color(t.foreground).truncate().min_w(0).child(lbl))
            .when(Boolean(qPlanSpec), (el) => el
              .child(div().text_size(8.5).text_color(t.dim).flex_none().child("·"))
              .child(renderPlanBadge(/** @type {any} */ (qPlanSpec), { mini: true })))
            .child(div().flex_1().min_w(4))
            .when(Boolean(shownBal), (el) => el.child(div().text_size(8.5).text_color(pal.ok).flex_none().child(String(shownBal)))))
          .children(winRows)
          .when(hoverMetaParts.length > 0, (el) => el.child(div().text_size(8).text_color(t.dim).truncate().child(hoverMetaParts.join(" · "))))
          .when(!wins.length && Boolean(q.error) && !hasRawBal, (el) => el.child(div().text_size(8.5).text_color(pal.err).truncate().child(shortQuotaError(q.error, this.masked))))
          .when(!wins.length && !q.error && !shownBal && qPct != null, (el) => {
            const pct = /** @type {number} */ (qPct);
            const exhausted = pct <= 0;
            const col = pct < 10 ? pal.err : pct < 30 ? pal.warn : pal.ok;
            return el.child(div().text_size(8.5).font_semibold().text_color(col).child(exhausted ? "Exhausted" : `${pct}% left`));
          })
          .when(!wins.length && (!q.error || hasRawBal) && !shownBal && !(typeof q.left === "number" && Number.isFinite(q.left)), (el) => el.child(div().text_size(8.5).text_color(pal.ok).child("Ready")));
      });
      const quotaTop = 56 + dy + g.H;
      const quotaBottom = g.H + 114 + dy;
      const qEstH = Math.min(320, 52 + acctCards.length * 76);
      const qPos = placeHoverCard(panelH, quotaTop, quotaBottom, qEstH, 34 + dy, g.H + 120 + dy, 116, 72);
      if (qPos) {
        out.push(v_flex().id("quota-hover-card").absolute().left(10).right(10).max_w(312).top(qPos.top).overflow_hidden()
          .when(qPos.maxH != null, el => el.max_h(qPos.maxH))
          .p(8).gap(6).rounded(8).bg(sf.popBg).border(1).border_color(t.border)
          .child(h_flex().items_center().gap(6)
            .child(iconEl(provId, 13, t.muted, this.providerIcons))
            .child(div().text_size(11).font_semibold().truncate().flex_1().min_w(0).child(safeProviderName(provId, group.name, this.masked, this.masked ? gatewayRedactHosts(this) : "", this.masked ? (this.gatewayApiKey || null) : null)))
            .when(accts.length > 1, (el) => el.child(h_flex().items_center().justify_center().flex_none()
              .px(4).py(0.5).rounded(4).bg(sf.popWellBg).border(1).border_color(t.border)
              .text_size(8.5).text_color(t.dim).whitespace_nowrap().child(`x${accts.length}`)))
            .when(Boolean(rate), (el) => el.child(div().px(5).py(1).rounded(4).bg(sf.popWellBg).border(1).border_color(t.border)
              .text_size(8.5).text_color(rate.estHoursLeft < 4 ? pal.warn : t.accent).flex_none()
              .child(`~${rate.pctPerHr}%/h · ~${rate.estHoursLeft}h`))))
          .children(acctCards));
      }
    }
    const hoveredSeat = (!this.offline && !this.agentMenu && !showGatewayMenu && !showUsagePopover && !showProfileMenu && !showQuotaHover && this.hoveredAcct) ? this.acctOf(this.hoveredAcct) : null;
    const hoveredAgentObj = (!this.offline && !this.agentMenu && !showGatewayMenu && !showUsagePopover && !showProfileMenu && !showQuotaHover && !hoveredSeat && this.hoveredAgent) ? (this.agents.find((a) => a.id === this.hoveredAgent) || null) : null;
    if (hoveredSeat || hoveredAgentObj) {
      const b = hoveredSeat
        ? g.acct(Math.max(0, this.acctIndex(hoveredSeat.key)))
        : g.agent(Math.max(0, this.agentIndex(/** @type {any} */ (hoveredAgentObj).id)));
      const pillTop = 42 + dy + b.cy - 13;
      const pillBottom = 42 + dy + b.cy + 13;
      const desiredBelow = Math.max(g.H + 54 + dy, pillBottom + 8);
      /**
       * @param {string} lbl
       * @param {any} [color]
       */
      const tagBadge = (lbl, color = t.muted) => div().px(5).py(1).rounded(4).bg(sf.popWellBg).border(1).border_color(t.border)
        .text_size(8.5).text_color(color).flex_none().child(lbl);
      /**
       * @param {string} label
       * @param {any} valEl
       */
      const infoRow = (label, valEl) => h_flex().items_center().gap(6).min_w(0)
        .child(div().w(44).text_size(8.5).text_color(t.dim).flex_none().child(label))
        .child(valEl);
      /**
       * @param {string} id
       * @param {any} headerRow
       * @param {any[]} detailRows
       * @param {string} hintTxt
       */
      const pushStageHoverCard = (id, headerRow, detailRows, hintTxt) => {
        const cardPos = placeHoverCard(panelH, pillTop, pillBottom, 128, 34 + dy, desiredBelow, 104, 64);
        if (!cardPos) return;
        out.push(v_flex().id(id).absolute().left(10).right(10).max_w(312).top(cardPos.top).overflow_hidden()
          .when(cardPos.maxH != null, el => el.max_h(cardPos.maxH))
          .p(8).gap(5).rounded(8).bg(sf.popBg).border(1).border_color(t.border)
          .child(headerRow)
          .when(detailRows.length > 0, el => el.child(v_flex().p(6).gap(3).rounded(6).bg(sf.popWellBg).border(1).border_color(t.border)
            .children(detailRows)))
          .child(div().text_size(8.5).text_color(t.dim).child(hintTxt)));
      };

      if (hoveredSeat) {
        const info = this.seatHoverInfo(hoveredSeat, pal);
        const detailRows = [];
        if (info.rawModel) {
          detailRows.push(infoRow("Model",
            div().text_size(9.5).text_color(t.foreground).truncate().min_w(0).flex_1().child(info.rawModel)));
        }
        if (info.acctDisplay) {
          detailRows.push(infoRow("Account",
            div().text_size(9.5).text_color(info.acctIsHidden ? t.dim : t.foreground).truncate().min_w(0).flex_1().child(info.acctDisplay)));
        }
        if (info.statsTxt || info.quotaBadge) {
          detailRows.push(infoRow("Traffic",
            h_flex().items_center().gap(6).min_w(0).flex_1()
              .child(div().text_size(9).text_color(t.muted).truncate().min_w(0).flex_1().child(info.statsTxt || "Idle"))
              .when(Boolean(info.quotaBadge), row => row.child(
                div().text_size(8.5).font_semibold().text_color(info.quotaBadge.color).flex_none().child(info.quotaBadge.text)))));
        }
        pushStageHoverCard(
          "acct-hover-card",
          h_flex().items_center().gap(6).min_w(0)
            .when(info.seatIcon !== "generic", el => el.child(iconNamed(info.seatIcon, 13, t.muted)))
            .child(div().text_size(11).font_semibold().text_color(t.foreground).truncate().min_w(0).child(info.safeName))
            .when(info.showProv, el => el.child(div().text_size(8.5).text_color(t.dim).flex_none().child(info.safeProv)))
            .child(div().flex_1().min_w(4))
            .when(Boolean(info.planSpec), el => el.child(renderPlanBadge(info.planSpec, { id: "acct-hover-plan" })))
            .when(Boolean(info.kindTxt), el => el.child(tagBadge(info.kindTxt))),
          detailRows,
          this.selectedAcct === hoveredSeat.key ? "Click pill to clear filter" : "Click pill to filter requests",
        );
      } else if (hoveredAgentObj) {
        const info = this.agentHoverInfo(hoveredAgentObj);
        const detailRows = [];
        if (info.routeTxt) {
          detailRows.push(infoRow("Route",
            div().text_size(9.5).text_color(t.foreground).truncate().min_w(0).flex_1().child(info.routeTxt)));
        }
        if (info.statsTxt) {
          detailRows.push(infoRow("Traffic",
            div().text_size(9).text_color(t.muted).truncate().min_w(0).flex_1().child(info.statsTxt)));
        }
        // agentHoverInfo already resolved the theme-aware hue (the stored one
        // stays theme-neutral), so the card icon and dot match the pill, the
        // request row and the live-seat dot in both themes.
        const leadIcon = info.iconName !== "generic"
          ? iconNamed(info.iconName, 13, info.color)
          : div().size(6).rounded(3).bg(info.color).flex_none();
        pushStageHoverCard(
          "agent-hover-card",
          h_flex().items_center().gap(6).min_w(0)
            .child(leadIcon)
            .child(div().text_size(11).font_semibold().text_color(t.foreground).truncate().min_w(0).child(info.label))
            .child(div().flex_1().min_w(4))
            .child(tagBadge(info.activeCount > 0 ? "Active" : "Idle", info.activeCount > 0 ? pal.ok : t.dim)),
          detailRows,
          info.hint,
        );
      }
    }
    if (showProfileMenu) {
      const panelW = this.viewportWidth?.() || (g.W + 34);
      const popW = Math.min(280, Math.max(1, panelW - 20));
      const profPos = clampPopoverLayout(panelH, 34 + dy, 220, 34 + dy);
      const list = Array.isArray(this.profiles) ? this.profiles : [];
      const busyProf = String(this.profileMenuBusy || "");
      out.push(v_flex().id("profile-menu-popover").absolute().right(10).top(profPos.top).w(popW)
        .overflow_y_scroll().overflow_x_hidden()
        .when(profPos.maxH != null, el => el.max_h(profPos.maxH))
        .p(8).gap(6).rounded(8).bg(sf.popBg).border(1).border_color(t.accent)
        .when(Boolean(this._menuFocus), el => el.track_focus(this._menuFocus))
        .on_key_down((e, cx2) => {
          if (keyNameOf(e) === "escape") {
            cx2.stop_propagation();
            this.closeMenus(cx2);
          }
        })
        .on_mouse_down("right", (_e, cx2) => cx2.stop_propagation())
        .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
        .child(h_flex().items_center().gap(6)
          .child(div().text_size(10.5).font_semibold().flex_1().child("Magpie Profiles"))
          .when(Boolean(busyProf), el => el.child(div().text_size(9).text_color(t.accent).child("Applying…")))
          .child(div().id("profile-menu-close").px(4).text_size(11).text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground))
            .on_click((_, cx2) => { cx2.stop_propagation(); this.closeMenus(cx2); })
            .child("×")))
        .when(Boolean(this.profileMenuLoading), el => el.child(div().text_size(9.5).text_color(t.dim).py(4).child("Loading profiles…")))
        .when(Boolean(this.profileMenuError), el => el.child(div().text_size(9.5).text_color(pal.err)
          .child(this.masked ? redactDiagnosticText(this.profileMenuError, gatewayRedactHosts(this), this.gatewayApiKey || null) : this.profileMenuError)))
        .when(!this.profileMenuLoading && !list.length && !this.profileMenuError, el => el.child(
          div().text_size(9.5).text_color(t.dim).py(4).child("No saved profiles yet (run `magpie save <name>`).")))
        .when(!this.profileMenuLoading && list.length > 0, el => el.child(
          v_flex().id("profile-menu-list").gap(4)
            .children(list.map((/** @type {any} */ prof, /** @type {number} */ idx) => {
              const safeTok = isSafeCliToken(prof.name);
              const dispProfName = this.masked ? `Profile ${idx + 1}` : prof.name;
              return h_flex().id(`pick-profile-${prof.name}`).flex_none().px(6).py(5).gap(6).rounded(5).items_center()
                .bg(prof.active ? t.selected : sf.popWellBg)
                .border(1).border_color(prof.active ? t.accent : t.border)
                .when(!safeTok, b => b.opacity(0.45).tooltip("Profile name contains unsupported CLI characters"))
                .when(safeTok && Boolean(busyProf), b => b.opacity(0.55))
                .when(safeTok && !busyProf, b => b.cursor_pointer().hover(s => s.bg(t.hover))
                  .on_click((_, cx2) => {
                    cx2.stop_propagation();
                    this.spawnAction(cx2, (/** @type {any} */ cx3) => this.applyProfile(prof.name, cx3));
                  }))
                .child(v_flex().flex_1().min_w(0).gap(1)
                  .child(h_flex().items_center().gap(5).min_w(0)
                    .child(div().text_size(10).font_semibold().text_color(prof.active ? t.foreground : t.muted).truncate().child(dispProfName))
                    .when(Boolean(prof.active), p => p.child(div().text_size(8.5).text_color(t.accent).flex_none().child("active"))))
                  .when(!this.masked && Boolean(prof.summary), p => p.child(div().text_size(8.5).text_color(t.dim).truncate().child(prof.summary))));
            })))));
    }
    if (showUsagePopover) {
      const panelW = this.viewportWidth?.() || (g.W + 34);
      const popW = Math.min(344, Math.max(1, panelW - 20));
      const period = this.usagePeriod || "today";
      const cachedU = this.usageByPeriod?.[period];
      const u = (period === "today" && cachedU?.dayKey && cachedU.dayKey !== usageDayKey()) ? null : cachedU;
      const detail = u ? (this.usageDetailByPeriod?.[period] || null) : null;
      const tab = this.usagePopoverTab === "agents" || this.usagePopoverTab === "accounts" ? this.usagePopoverTab : "models";
      const rows = detail ? (detail[tab] || []) : [];
      const rowMetricKey = rows.length > 0 && rows.every((r) => (r.cost || 0) > 0)
        ? "cost"
        : rows.some((r) => (r.tokens || 0) > 0) ? "tokens" : "calls";
      const maxRowMetric = rows.reduce((m, r) => Math.max(m, r[rowMetricKey] || 0), 0);
      const series = Array.isArray(detail?.series) ? detail.series.slice(-24) : [];
      const maxSer = series.reduce((m, s) => Math.max(m, s.tokens || s.calls || 0), 0);
      const maxH = panelH > 0 ? Math.max(48, Math.min(340, panelH - 34 - (34 + dy) - 8)) : 340;
      const barW = Math.max(3, Math.floor((popW - 44) / Math.max(1, series.length)) - 2);
      const title = USAGE_PERIOD_DISPLAY[period]?.title || "Usage";
      const tabTitle = tab === "models" ? "Top Models" : tab === "agents" ? "Top Agents" : "Top Accounts";
      out.push(v_flex().id("usage-popover").absolute().left(10).bottom(34).w(popW)
        .max_h(maxH).overflow_y_scroll().overflow_x_hidden()
        .p(8).gap(6).rounded(8).bg(sf.popBg).border(1).border_color(t.accent)
        .when(Boolean(this._menuFocus), el => el.track_focus(this._menuFocus))
        .on_key_down((e, cx2) => {
          if (keyNameOf(e) === "escape") {
            cx2.stop_propagation();
            this.usagePopoverOpen = false;
            cx2.notify();
          }
        })
        .on_mouse_down("right", (_e, cx2) => cx2.stop_propagation())
        .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
        .child(h_flex().items_center().gap(5).min_w(0)
          .child(div().text_size(10.5).font_semibold().flex_1().min_w(0).truncate().child(`Usage · ${title}`))
          .child(h_flex().gap(2).items_center().flex_none()
            .children(USAGE_PERIODS.map((pKey) => {
              const sel = pKey === period;
              return div().id(`usage-pop-period-${pKey}`).px(4).py(1).rounded(4).text_size(8.5).cursor_pointer()
                .bg(sel ? t.selected : sf.popWellBg)
                .border(1).border_color(sel ? t.accent : t.border)
                .text_color(sel ? t.foreground : t.dim)
                .when(sel, s => s.font_semibold())
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_, cx2) => { cx2.stop_propagation(); this.selectUsagePeriod(pKey, cx2); })
                .child(USAGE_PERIOD_DISPLAY[pKey].label);
            })))
          .child(div().id("usage-popover-close").px(4).text_size(11).text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground))
            .on_click((_, cx2) => { cx2.stop_propagation(); this.usagePopoverOpen = false; cx2.notify(); })
            .child("×")))
        .when(!u, el => el.child(div().text_size(9.5).text_color(t.dim).py(6).child("Loading usage breakdown…")))
        .when(Boolean(u), el => el
          .child(v_flex().id("usage-popover-summary").p(6).gap(3).rounded(6).bg(sf.popWellBg).border(1).border_color(t.border)
            .child(h_flex().items_center().justify_between().gap(6).min_w(0)
              .child(div().text_size(10).font_semibold().text_color(t.foreground)
                .child(`${fmtIntCommas(u.calls)} calls · ${fmtUsageTok(u.totalTokens)} tok`))
              .child(div().text_size(10.5).font_semibold().text_color(pal.ok).flex_none().child(fmtUsageCost(u.cost))))
            .child(div().text_size(8.5).text_color(t.muted).truncate()
              .child([
                `In ${fmtUsageTok(u.input)}`,
                `Out ${fmtUsageTok(u.output)}`,
                `Cache ${fmtUsageTok(u.cacheRead + u.cacheWrite)}`,
                detail?.reasoning > 0 ? `Reason ${fmtUsageTok(detail.reasoning)}` : null,
              ].filter(Boolean).join(" · ")))
            .when(Boolean(detail && (detail.avgTtftMs != null || detail.avgTokPerS != null || detail.errors > 0 || detail.retried > 0 || detail.canceled > 0)), sEl => sEl
              .child(h_flex().items_center().gap(6).flex_wrap().text_size(8.5)
                .when(detail.avgTtftMs != null, b => b.child(div().text_color(t.dim).child(`Avg TTFT ${fmtMsValue(detail.avgTtftMs)}`)))
                .when(detail.avgTokPerS != null, b => b.child(div().text_color(t.dim).child(`${detail.avgTokPerS} tok/s`)))
                .when(detail.errors > 0, b => b.child(div().text_color(pal.err).child(`${detail.errors} err`)))
                .when(detail.retried > 0, b => b.child(div().text_color(pal.warn).child(`${detail.retried} retried`)))
                .when(detail.canceled > 0, b => b.child(div().text_color(t.dim).child(`${detail.canceled} canceled`))))))
          .when(series.length >= 2 && maxSer > 0, sEl => sEl
            .child(v_flex().id("usage-popover-series").gap(2)
              .child(h_flex().h(26).gap(2).items_end().px(4).py(3).rounded(5).bg(sf.popWellBg).border(1).border_color(t.border)
                .children(series.map((pt, idx) => {
                  const val = pt.tokens || pt.calls || 0;
                  const hPx = val > 0 ? Math.max(3, Math.round((val / maxSer) * 20)) : 2;
                  const barCol = pt.errors > 0 ? pal.warn : (val > 0 ? t.accent : t.border);
                  return div().id(`usage-ser-${idx}`).w(barW).h(hPx).rounded(1.5).bg(barCol).flex_none()
                    .tooltip(`${pt.label || idx}: ${fmtIntCommas(pt.calls)} calls · ${fmtUsageTok(pt.tokens)} · ${fmtUsageCost(pt.cost)}`);
                })))))
          .child(h_flex().id("usage-tabs").gap(4).items_center()
            .children([["models", "Models"], ["agents", "Agents"], ["accounts", "Accounts"]].map(([k, lbl]) => {
              const active = tab === k;
              return div().id(`usage-tab-${k}`).px(6).py(2).rounded(4).text_size(9).cursor_pointer()
                .bg(active ? t.selected : sf.popWellBg)
                .border(1).border_color(active ? t.accent : t.border)
                .text_color(active ? t.foreground : t.muted)
                .when(active, s => s.font_semibold())
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_, cx2) => { cx2.stop_propagation(); this.usagePopoverTab = k; cx2.notify(); })
                .child(lbl);
            }))
            .child(div().flex_1())
            .child(div().text_size(8.5).text_color(t.dim).child(tabTitle)))
          .child(v_flex().id("usage-rows").gap(3)
            .when(!rows.length, rEl => rEl.child(div().text_size(9).text_color(t.dim).py(3).child("No breakdown available.")))
            .children(rows.map((/** @type {any} */ row, /** @type {number} */ rIdx) => {
              const rawName = String(row.name || row.id || "?");
              const pLbl = row.provider ? provLabel(row.provider) : "";
              const acctName = String(row.account ?? "").trim();
              const sameAsProv = !acctName
                || (row.provider && acctName.toLowerCase() === String(row.provider).trim().toLowerCase())
                || (pLbl && acctName.toLowerCase() === pLbl.trim().toLowerCase());
              const dispName = tab === "agents"
                ? agentLabel(rawName)
                : tab === "models"
                  ? shortModelName(rawName, row.provider)
                  : (pLbl ? (sameAsProv ? pLbl : `${pLbl} · ${acctName}`) : (acctName || rawName));
              const val = row[rowMetricKey] || 0;
              const pct = maxRowMetric > 0 ? Math.max(4, Math.min(100, Math.round((val / maxRowMetric) * 100))) : 0;
              const trackW = Math.max(40, popW - 36);
              return v_flex().id(`usage-row-${tab}-${rIdx}`).px(6).py(4).gap(2).rounded(5)
                .bg(sf.popWellBg).border(1).border_color(t.border)
                .child(h_flex().items_center().gap(5).min_w(0)
                  .child(div().text_size(9).font_semibold().text_color(t.foreground).truncate().flex_1().min_w(0).child(dispName))
                  .child(div().text_size(8.5).text_color(t.dim).flex_none().child(`${fmtIntCommas(row.calls)} · ${fmtUsageTok(row.tokens)}`))
                  .child(div().text_size(9).font_semibold().text_color(pal.ok).flex_none().child(fmtUsageCost(row.cost))))
                .child(div().w(trackW).h(2.5).rounded(1.5).bg(t.border)
                  .when(pct > 0, b => b.child(div().h_full().rounded(1.5).w(Math.max(3, Math.round(trackW * pct / 100))).bg(t.accent))));
            })))));
    }
    return out;
  },
};
