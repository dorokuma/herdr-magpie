import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, checking, run, openOverlay, theme, window, shared, setShared, layout, settings } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
/** @param {string | null | undefined} s */
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
/**
 * @param {any} tab
 * @param {any} lead
 */
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Parse #rgb, #rgba, #rrggbb, or #rrggbbaa hex colours; returns [r, g, b] or null.
/** @param {unknown} hex */
function parseHexRgb(hex) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3 || h.length === 4) {
    h = [...h].map(c => c + c).join("");
  }
  if (h.length === 8) {
    const a = parseInt(h.slice(6, 8), 16) / 255;
    if (a < 0.5) return null;
  }
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

// Black or white text, whichever reads better on a program's background.
/**
 * @param {string} hex
 * @returns {import("gpui-kit").Color | null}
 */
function inkOn(hex) {
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  /** @param {number} v */
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = rgb.map(lin);
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

/**
 * @param {string} background
 * @param {string} foreground
 * @param {number} weight
 * @returns {import("gpui-kit").Color | null}
 */
function mix(background, foreground, weight) {
  const bg = parseHexRgb(background);
  const fg = parseHexRgb(foreground);
  if (!bg || !fg) return null;
  return /** @type {import("gpui-kit").Color} */ ("#" + bg.map((base, i) =>
    Math.round(base + (fg[i] - base) * weight).toString(16).padStart(2, "0")).join(""));
}

/**
 * @param {any} panel
 * @param {any} body
 */
function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

/**
 * @param {string | null | undefined} raw
 * @returns {Record<string, any>}
 */
function parseSavedPanels(raw) {
  try {
    const panels = JSON.parse(raw ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class Tabs extends View {
  /** @param {any} _props @param {any} [cx] */
  init(_props, cx = null) {
    /** @type {any} */
    this._initCx = cx || null;
    /** @type {string | null} */
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    /** @type {{ wantHidden: boolean } | null} */
    this.pendingMargin = null;
    /** @type {any} */
    this._pendingMarginTimer = null;
    /** @type {{ key: string, mode: "hide" | "rail", targetPx: number } | null} */
    this.pendingSidebar = null;
    /** @type {any} */
    this._pendingSidebarTimer = null;
    /** @type {{ want: string | null } | null} */
    this.pending = null;
    /** @type {any} */
    this._pendingPanelTimer = null;
    /** @type {string | undefined} */
    this.selected = undefined;
    /** @type {number | undefined} */
    this.selectedIndex = undefined;
    /** @type {string | undefined} */
    this.space = undefined;
    /** @type {string | undefined} */
    this.sidebarMode = undefined;
    /** @type {number | undefined} */
    this.rowWidth = undefined;
    this.tabWidths = new Map();
    /** @type {number | null} */
    this.scrollWidth = null;
    this._renderGen = 0;
    /** @type {number} */
    this._scrollNotifyGen = 0;
    /** @type {string | null | undefined} */
    this._panelsRaw = undefined;
    /** @type {Record<string, any> | null} */
    this._panelsCache = null;
    this._closed = false;
  }

  close() {
    this._closed = true;
    for (const k of ["_pendingPanelTimer", "_pendingSidebarTimer", "_pendingMarginTimer"]) {
      try { this[k]?.cancel?.(); } catch (_) {}
      this[k] = null;
    }
    this._initCx = null;
    try { this.scroll?.release?.(); } catch (_) {}
  }

  /** @param {string} field */
  _clearPendingTimer(field) {
    try { this[field]?.cancel?.(); } catch (_) {}
    this[field] = null;
  }

  /**
   * @param {string} field
   * @param {any} cx
   * @param {(cx2: any) => void} fn
   */
  _armPendingTimer(field, cx, fn) {
    this._clearPendingTimer(field);
    const timerCx = this._initCx || cx;
    if (typeof timerCx?.timer?.after === "function") {
      try {
        this[field] = timerCx.timer.after(1000, fn) || null;
      } catch (_) {
        this[field] = null;
      }
    }
  }

  /**
   * @param {boolean} [fresh]
   * @returns {Record<string, any>}
   */
  getSavedPanels(fresh = false) {
    if (!fresh && this._panelsCache) return this._panelsCache;
    let raw = null;
    try {
      raw = localStorage.getItem("panels");
    } catch (_) {
      return this._panelsCache ?? {};
    }
    if (this._panelsCache && raw === this._panelsRaw) return this._panelsCache;
    const parsed = parseSavedPanels(raw);
    this._panelsRaw = raw;
    this._panelsCache = parsed;
    return parsed;
  }

  /**
   * @param {string} space
   * @param {string | null} value
   * @param {string[] | null} [liveSpaceIds]
   */
  savePanel(space, value, liveSpaceIds = null) {
    if (checking()) return;
    const panels = this.getSavedPanels(true);
    const hasKey = Object.prototype.hasOwnProperty.call(panels, space);
    if (value === null && !hasKey) return;
    if (hasKey && panels[space] === value) return;
    /** @type {Record<string, any>} */
    const next = {};
    const liveSet = Array.isArray(liveSpaceIds) && liveSpaceIds.length > 0 ? new Set(liveSpaceIds) : null;
    for (const [k, v] of Object.entries(panels)) {
      if (v === null || v === undefined) continue;
      if (liveSet && k !== space && !liveSet.has(k)) continue;
      next[k] = v;
    }
    if (value === null) delete next[space];
    else next[space] = value;
    const json = JSON.stringify(next);
    try {
      localStorage.setItem("panels", json);
      this._panelsRaw = json;
      this._panelsCache = next;
    } catch (_) {}
  }

  /**
   * @param {string | null} value
   * @param {any} cx
   */
  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    this._armPendingTimer("_pendingPanelTimer", cx, (cx2) => {
      if (this._closed || this.pending !== pending) return;
      this.pending = null;
      this._pendingPanelTimer = null;
      try { cx2?.notify?.(); } catch (_) {}
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  /**
   * @param {any} space
   * @param {string | null} value
   * @param {any} cx
   * @param {string[] | null} [liveSpaceIds]
   */
  choosePanel(space, value, cx, liveSpaceIds = null) {
    if (space) this.savePanel(space.id, value, liveSpaceIds);
    this.showPanel(value, cx);
  }

  /**
   * @param {any} sidebar
   * @param {any} [cx]
   */
  syncSidebar(sidebar, cx = null) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (this.pendingSidebar) {
      const p = this.pendingSidebar;
      const converged = p.mode === "hide"
        ? (Boolean(sidebar.hidden) && width === p.targetPx)
        : (!sidebar.hidden && width === p.targetPx);
      if (p.mode !== mode || converged) {
        this.pendingSidebar = null;
        this._clearPendingTimer("_pendingSidebarTimer");
      }
    }

    /**
     * @param {"hide" | "rail"} pendMode
     * @param {number} targetPx
     */
    const beginPending = (pendMode, targetPx) => {
      const wantKey = `${pendMode}:${targetPx}`;
      if (this.pendingSidebar?.key === wantKey) return false;
      /** @type {{ key: string, mode: "hide" | "rail", targetPx: number }} */
      const pendingSidebar = { key: wantKey, mode: pendMode, targetPx };
      this.pendingSidebar = pendingSidebar;
      this._armPendingTimer("_pendingSidebarTimer", cx, (cx2) => {
        if (this._closed || this.pendingSidebar !== pendingSidebar) return;
        this.pendingSidebar = null;
        this._pendingSidebarTimer = null;
        try { cx2?.notify?.(); } catch (_) {}
      });
      return true;
    };

    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      const needHide = previous === "rail" && !sidebar.hidden;
      const remembered = shared(sidebarWidthKey());
      const targetPx = expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH;
      if (!beginPending("hide", targetPx)) return;
      if (needHide) hideSidebar();
      resizeSidebar(targetPx);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      const targetPx = railWidth();
      if (!beginPending("rail", targetPx)) return;
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(targetPx);
      showSidebar();
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  /** @param {any} e */
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now < s.at || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || (now >= s.last && now - s.last < 100)) return;
    // The direction is the gesture's (the accumulated sign): a throttled swipe
    // can be released by a later event whose own delta.y is 0 or opposite.
    const prev = s.acc > 0;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(prev ? "tab.prev" : "tab.next");
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  /**
   * @param {any} space
   * @param {any} panel
   * @param {any} body
   * @param {string[]} enabled
   * @param {any} cx
   * @param {string[] | null} [liveSpaceIds]
   */
  syncPanel(space, panel, body, enabled, cx, liveSpaceIds = null) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const switching = space.id !== this.space && this.space !== undefined;
    const stored = this.getSavedPanels(switching)[space.id];
    if (space.id !== this.space) {
      this.space = space.id;
      this.pending = null;
      this._clearPendingTimer("_pendingPanelTimer");
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    this._clearPendingTimer("_pendingPanelTimer");
    // Keep choices for panels available in a different composition, and skip
    // persisting null for spaces that have never opened a side panel.
    const wantStore = stored === undefined ? null : stored;
    if (wantStore !== now && (now !== null || typeof stored !== "string" || enabled.includes(stored))) {
      this.savePanel(space.id, now, liveSpaceIds);
    }
  }

  /** @param {any} cx */
  render(cx) {
    this._renderGen += 1;
    const renderGen = this._renderGen;
    const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
    const allSpaces = spaces();
    const liveSpaceIds = allSpaces.map(s => s.id);
    const space = allSpaces.find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    // Prune width entries only when tabs were closed or active selection moved.
    if (this.tabWidths.size > shown.length || (this.tabWidths.size > 0 && (selected !== this.selected || active !== this.selectedIndex))) {
      const shownIds = new Set(shown.map(tab => tab.id));
      for (const id of this.tabWidths.keys()) {
        if (!shownIds.has(id)) this.tabWidths.delete(id);
      }
    }
    // One host query and one pass over the panes per frame. The same pass
    // indexes the agent-backed lead for each tab (for the live title) and the
    // active tab's program background (the sheet colour), which used to cost
    // a filter plus two finds per tab.
    const leadByTab = new Map();
    let activePaneCount = 0, activeSingle = null, activeZoomed = null;
    for (const p of panes()) {
      const hit = leadByTab.get(p.tab);
      if (!hit || (p.program?.agent && !hit.program?.agent)) leadByTab.set(p.tab, p);
      if (selected !== undefined && p.tab === selected) {
        activePaneCount += 1;
        activeSingle = activePaneCount === 1 ? p : null;
        if (!activeZoomed && p.zoomed) activeZoomed = p;
      }
    }
    const rawSheetColor = /** @type {any} */ (activeZoomed ?? activeSingle)?.program_background ?? null;
    const trimmedSheetColor = typeof rawSheetColor === "string" ? rawSheetColor.trim() : "";
    const sheetColor = trimmedSheetColor && parseHexRgb(trimmedSheetColor)
      ? /** @type {import("gpui-kit").Color} */ (trimmedSheetColor)
      : null;
    const sheetInk = sheetColor ? inkOn(sheetColor) : null;
    const closeInk = sheetColor && sheetInk ? mix(sheetColor, sheetInk, 0.78) : null;
    const root = /** @type {any} */ (layout()), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar, cx);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    // Deduplicate layout.show/hide across repeated frames until the host layout reflects the requested visibility.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin) {
      const wantHidden = !sidebar?.hidden;
      const actualHidden = Boolean(leftMargin.hidden);
      if (this.pendingMargin && this.pendingMargin.wantHidden === actualHidden) {
        this.pendingMargin = null;
        this._clearPendingTimer("_pendingMarginTimer");
      }
      if (actualHidden !== wantHidden && this.pendingMargin?.wantHidden !== wantHidden) {
        /** @type {{ wantHidden: boolean }} */
        const pendingMargin = { wantHidden };
        this.pendingMargin = pendingMargin;
        this._armPendingTimer("_pendingMarginTimer", cx, (cx2) => {
          if (this._closed || this.pendingMargin !== pendingMargin) return;
          this.pendingMargin = null;
          this._pendingMarginTimer = null;
          try { cx2?.notify?.(); } catch (_) {}
        });
        run(wantHidden ? "layout.hide" : "layout.show", { id: "sheet-left-margin" });
      }
    }
    const zoom = /** @type {number} */ (settings().zoom) || 1;
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const rawPanels = shared("workspace.panels");
    const basePanels = Array.isArray(rawPanels) ? rawPanels : ["files", "changes"];
    const enabled = basePanels.includes("routing") ? basePanels : [...basePanels, "routing"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the panels.
    // Routing leads the group and is the last to go; Files/Changes yield first.
    const panelWidths = 84 + (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconCount = 1 + (enabled.includes("files") ? 1 : 0) + (enabled.includes("changes") ? 1 : 0);
    const iconWidths = iconCount * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const routingIcon = panelIcons || tabRoom >= 110 + 32;
    const usedPanels = panelLabels ? panelWidths : panelIcons ? iconWidths : routingIcon ? 32 : 0;
    const tabWidth = tabRoom - usedPanels;
    const narrowTab = tabWidth < 145;

    /**
     * @param {any} _e
     * @param {any} cx
     */
    const stop = (_e, cx) => cx.stop_propagation();
    /**
     * @param {string} id
     * @param {any} icon
     * @param {string} label
     * @param {any} action
     */
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    /** @param {string} side */
    const foot = side => svg(`mods/tabs-routing/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    /** @param {any} cx2 */
    const scrollToActive = (cx2) => {
      if (active < 0) return;
      this.scroll.scroll_to_item(active);
      if (this._scrollNotifyGen !== renderGen) {
        this._scrollNotifyGen = renderGen;
        cx2.notify();
      }
    };
    /**
     * @param {import("herdr").TabInfo} c
     * @param {number} i
     */
    const item = (c, i) => {
      const lead = leadByTab.get(c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          // A button released here after a press that began elsewhere (a text
          // selection dragged out of a pane) is not a click on this tab.
          else if (from === c.id) run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out;
        // ignore unchanged widths and coalesce notifications within one render frame.
        .when(i <= active, el => el.on_size_change((size, cx2) => {
          const width = size?.width;
          if (width !== undefined && this.tabWidths.get(c.id) === width) return;
          if (width !== undefined) this.tabWidths.set(c.id, width);
          scrollToActive(cx2);
        }))
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx, liveSpaceIds);
    /**
     * @param {string} id
     * @param {string} label
     * @param {string} icon
     */
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(label).when(!panelLabels, el => el.tooltip(label))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx, liveSpaceIds)).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    /** @param {string} name */
    const windowIcon = name => svg(`mods/tabs-routing/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change((/** @type {{ width: number }} */ { width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((size, cx2) => {
            const width = size?.width;
            if (width !== undefined && this.scrollWidth === width) return;
            if (width !== undefined) this.scrollWidth = width;
            scrollToActive(cx2);
          })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(routingIcon, el => el.child(panelButton("routing", "Routing", "mods/routing/route.svg")))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
