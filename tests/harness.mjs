// Loads mods/routing/main.js outside Herdr, so the code a release ships is the
// code under test.
//
// The mod imports three modules only Herdr provides (gpui-kit, gpui-base,
// herdr). Here those import lines, and nothing else, are replaced by stand-ins:
// the UI builders become recorders that remember the text they were given, and
// the host calls (exec, appHome, readTextFile, notify, localStorage) are
// handed in by the test. No line of the mod's own logic is copied or cut out.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MAIN = path.join(ROOT, "mods/routing/main.js");
export const REPO = "dorokuma/herdr-magpie";

const IMPORT = /^import\s*\{([\s\S]*?)\}\s*from\s*"([^"]+)";[ \t]*$/gm;
const HOST = ["gpui-kit", "gpui-base", "herdr"];
let seq = 0;
const made = new Set();
process.on("exit", () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const noop = () => {};
const noopAsync = async () => ({ code: 0, stdout: "", stderr: "" });
let activeTestDepth = 0;
const testCleanups = [];

beforeEach(() => {
  activeTestDepth++;
});

afterEach(() => {
  while (testCleanups.length) {
    const fn = testCleanups.pop();
    try { fn(); } catch {}
  }
  activeTestDepth = Math.max(0, activeTestDepth - 1);
});

export function tmpdir(tag = "t") {
  const base = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(os.tmpdir()) : os.tmpdir();
  const d = fs.mkdtempSync(path.join(base, `herdr-magpie-${tag}-`));
  made.add(d);
  return d;
}

function removeTmpdir(d) {
  made.delete(d);
  try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
}

// --- the UI stand-in ---------------------------------------------------------
// Every builder call returns another recorder, so any chain the mod writes
// (div().flex().child(...).when(cond, (el) => ...)) runs to the end. What a
// node was given as children is kept, which is what texts() reads back.
function recorder(label, seed) {
  const node = { label, id: null, kids: [], methods: new Set(), args: {}, ...seed };
  const fn = function () {};
  const p = new Proxy(fn, {
    get(_t, k) {
      if (k === "__node") return node;
      if (k === "then") return undefined; // never mistaken for a promise
      if (k === Symbol.toPrimitive) return () => `[${label}]`;
      if (typeof k === "symbol") return undefined;
      if (k === "id") return (v) => { node.id = String(v); return p; };
      if (k === "child") return (c) => {
        if (c == null) throw new TypeError(`.child() received ${c} on ${node.id ?? label}`);
        node.kids.push(c);
        return p;
      };
      if (k === "children") return (cs) => { for (const c of cs || []) node.kids.push(c); return p; };
      if (k === "when") return (cond, f) => { if (cond && typeof f === "function") f(p); return p; };
      if (k === "when_some") return (v, f) => { if (v != null && typeof f === "function") f(p, v); return p; };
      if (k === "overflow_y_scrollbar" || k === "overflow_x_scrollbar" || k === "overflow_scrollbar") {
        return () => {
          throw new Error(`.${k}() breaks max_h in GPUI (AGENTS.md); use .overflow_y_scroll() + Scrollbar.vertical(...) instead`);
        };
      }
      // every other builder method writes down that it ran — the styling and
      // event wiring that draw no text, but say whether a control was wired
      // live (on_click) or greyed (opacity). opacity()/cursor_pointer() keep
      // their argument too: 0.55 is the popovers' disabled dim.
      return (...a) => {
        node.methods.add(String(k));
        // opacity()/cursor_pointer() keep their argument too: 0.55 is the
        // popovers' disabled dim. size()/left()/top() keep theirs as well, so a
        // test can read where the frame put a dot and how big it drew it — the
        // geometry a head, a port or an arrival ring is matched by. A
        // loop()'s from/to is kept too, so a beam's breathing bounds are the
        // ones the frame actually asked for, and border_color the ring's.
        if (["opacity", "cursor_pointer", "text_color", "bg", "tooltip", "on_hover", "on_click",
          "on_mouse_down", "on_mouse_up", "on_window_mouse_up", "on_size_change", "on_key_down", "track_focus",
          "pt", "pb", "pl", "ml", "gap", "track_scroll", "flex_none", "overflow_y_scroll", "font_semibold",
          "text_size", "font_medium", "font_family", "border", "rounded", "hover",
          "size", "left", "right", "top", "bottom", "h", "w", "min_w", "max_w", "min_h", "max_h", "flex_shrink", "border_color", "loop", "transition", "line_height"].includes(k)) {
          // loop("opacity", {from,to}) keeps the whole spec, so a breathing
          // bound is the one the frame asked for rather than a test's guess.
          // Per-button handlers are also kept under their own key
          // (on_mouse_down_right), beside the last-wins on_mouse_down.
          if ((k === "on_mouse_down" || k === "on_mouse_up") && typeof a[0] === "string") node.args[`${String(k)}_${a[0]}`] = a[1];
          node.args[String(k)] = k === "loop" ? a[1]
            : k === "transition" ? a
            : (k === "on_mouse_down" || k === "on_mouse_up" || k === "on_window_mouse_up") ? (a[1] ?? a[0])
            : (k === "flex_none" || k === "overflow_y_scroll" || k === "font_semibold") ? (a.length ? a[0] : true)
            : a[0];
        }
        return p;
      };
    },
    // div("text"), PathBuilder.stroke(1), new Scrollbar(...): a call makes a
    // fresh node; a leading string is its content
    apply(_t, _this, args) { return fresh(label, args); },
    construct(_t, args) { return fresh(label, args); },
  });
  return p;
}

function fresh(label, args, seed) {
  const r = recorder(label, seed);
  for (const x of args || []) if (typeof x === "string") r.__node.kids.push(x);
  return r;
}

// A PathBuilder that writes down what it was asked to draw: the stroke width
// (null for a fill), and every move/line/bezier/close segment's coordinates,
// so a test can assert the geometry of what a frame painted — and how many
// builders a frame spent.
function pathBuilderFactory(paths) {
  const builderFor = (rec) => new Proxy(function () {}, {
    get(_t2, k2) {
      if (typeof k2 === "symbol") return undefined;
      if (["move_to", "line_to", "cubic_bezier_to"].includes(k2)) {
        return (...coords) => { rec.ops.push([k2, ...coords]); return builderFor(rec); };
      }
      // One closed polygon in a single call. The host signature is
      // add_polygon(points: ReadonlyArray<readonly [x, y]>, closed?: boolean),
      // so a flat number[] is rejected here exactly like the real host would
      // reject it; the validated vertex tuples are recorded for the test.
      if (k2 === "add_polygon") {
        return (points, closed) => {
          if (!Array.isArray(points)) throw new TypeError("add_polygon expects an array of [x, y] tuples");
          const verts = points.map((p, i) => {
            if (!Array.isArray(p) || p.length !== 2
              || typeof p[0] !== "number" || typeof p[1] !== "number") {
              throw new TypeError(`add_polygon point ${i} is not an [x, y] coordinate tuple`);
            }
            return [p[0], p[1]];
          });
          rec.ops.push(["add_polygon", Boolean(closed), verts]);
          return builderFor(rec);
        };
      }
      if (k2 === "close") return () => { rec.ops.push(["close"]); return builderFor(rec); };
      if (k2 === "build") return () => ({ __path: rec });
      return () => builderFor(rec); // style methods draw no geometry
    },
  });
  return new Proxy(function () {}, {
    get(_t, k) {
      if (k === Symbol.toPrimitive) return () => "[PathBuilder]";
      if (typeof k === "symbol") return undefined;
      if (k === "stroke" || k === "fill") {
        return (...args) => {
          const rec = k === "stroke" ? { width: args[0], fill: false, ops: [] }
            : { width: null, fill: true, ops: [] };
          paths.push(rec);
          return builderFor(rec);
        };
      }
      return () => pathBuilderFactory(paths); // never reached by the mod today
    },
  });
}

// Every (path, color) a frame painted, in order, with the path's recorded
// geometry attached. window.paint_path is the only constructor the mod calls
// on gpui-shell's window.
function paintPathRecorder() {
  return (path, color) => {
    const r = recorder("paint_path");
    r.__node.paintPath = path;
    r.__node.paintColor = color;
    return r;
  };
}

// Every string a rendered tree would show, in drawing order.
export function texts(tree) {
  const out = [];
  const seen = new Set();
  const walk = (v) => {
    if (v == null || v === false) return;
    if (typeof v === "string") { out.push(v); return; }
    if (typeof v === "number") { out.push(String(v)); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node;
    if (n && !seen.has(n)) { seen.add(n); n.kids.forEach(walk); }
  };
  walk(tree);
  return out;
}

// The element the mod gave this id (`.id("mod-update")`), or null if it was not
// drawn. texts(find(tree, id)) is what that one element shows.
export function find(tree, id) {
  const seen = new Set();
  const walk = (v) => {
    if (v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return null;
    if (Array.isArray(v)) { for (const x of v) { const r = walk(x); if (r) return r; } return null; }
    const n = v.__node;
    if (!n || seen.has(n)) return null;
    seen.add(n);
    if (n.id === id) return v;
    return walk(n.kids);
  };
  return walk(tree);
}

export function hover(o, cx, id, isOn = true) {
  find(o.render(cx), id).__node.args.on_hover(isOn, cx);
}

const palette = new Proxy({}, { get: (_t, k) => (typeof k === "symbol" ? undefined : "#808080") });

const FORBIDDEN_INPUT_METHODS = new Set([
  "on_key_down", "on_key_up", "on_mouse_down", "on_mouse_up",
  "on_window_mouse_up", "on_window_mouse_move", "track_focus",
]);

function makeInputElement(state) {
  if (!state || typeof state.value !== "function") {
    throw new TypeError("Input.new(state) requires a valid InputState");
  }
  const current = state.value();
  const base = recorder("Input", { state, kids: current ? [current] : [] });
  const proxy = new Proxy(function () {}, {
    get(_t, k) {
      if (typeof k === "string" && FORBIDDEN_INPUT_METHODS.has(k)) {
        throw new Error(`Input.${k}() is forbidden by GPUI host contract; attach ${k} to a wrapper div/h_flex/v_flex`);
      }
      const prop = base[k];
      if (typeof prop === "function") {
        return (...a) => {
          const r = prop(...a);
          return r === base ? proxy : r;
        };
      }
      return prop;
    },
  });
  return proxy;
}

function makeInputState(opts = {}) {
  let text = String(opts?.value ?? "");
  const placeholder = String(opts?.placeholder ?? "");
  let focused = false;
  let released = false;
  let sel = { start: text.length, end: text.length };
  const listeners = new Map();
  const ensureLive = (op) => {
    if (released) throw new Error(`InputState.${op}() called after release()`);
  };
  const fire = (ev, payload = {}, cxArg = undefined) => {
    for (const fn of listeners.get(ev) || []) fn(payload, cxArg);
  };
  return {
    __inputState: true,
    placeholder,
    value() { ensureLive("value"); return text; },
    content() { ensureLive("content"); return { text, tokens: [] }; },
    tokens() { ensureLive("tokens"); return []; },
    selected_range() { ensureLive("selected_range"); return { ...sel }; },
    set_selected_range(r) { ensureLive("set_selected_range"); sel = { start: Number(r?.start || 0), end: Number(r?.end || 0) }; },
    set_value(next, cxArg) {
      ensureLive("set_value");
      text = typeof next === "string" ? next : String(next?.text ?? "");
      sel = { start: text.length, end: text.length };
      if (cxArg !== undefined) fire("change", { value: text }, cxArg);
    },
    replace(chunk, cxArg) {
      ensureLive("replace");
      text = text.slice(0, sel.start) + String(chunk ?? "") + text.slice(sel.end);
      sel = { start: text.length, end: text.length };
      if (cxArg !== undefined) fire("change", { value: text }, cxArg);
    },
    on(event, handler) {
      ensureLive("on");
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return true;
    },
    emit(event, payload = {}, cxArg = undefined) {
      ensureLive("emit");
      fire(event, payload, cxArg);
    },
    focus(cxArg) { ensureLive("focus"); focused = true; fire("focus", {}, cxArg); },
    blur(cxArg) {
      ensureLive("blur");
      if (focused) { focused = false; fire("blur", {}, cxArg); }
    },
    is_focused() { ensureLive("is_focused"); return focused; },
    set_masked() { ensureLive("set_masked"); },
    set_loading() { ensureLive("set_loading"); },
    set_step() { ensureLive("set_step"); },
    set_min() { ensureLive("set_min"); },
    set_max() { ensureLive("set_max"); },
    release() {
      if (released) return false;
      released = true;
      focused = false;
      listeners.clear();
      return true;
    },
  };
}

function hostModules(env, paths, shared, themeOverride) {
  class View {}
  const activePalette = themeOverride
    ? new Proxy(themeOverride, { get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : "#808080") })
    : palette;
  const ui = (extra) => new Proxy(extra, {
    get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : recorder(String(k))),
  });
  return {
    "gpui-kit": ui({ View, PathBuilder: pathBuilderFactory(paths) }),
    "gpui-base": ui({
      Input: { new: (state) => makeInputElement(state) },
      InputState: { new: (opts) => makeInputState(opts) },
      Scrollbar: {
        vertical: (scrollId) => fresh("Scrollbar", [], { methods: new Set(["vertical"]), args: { vertical: scrollId } }),
        horizontal: (scrollId) => fresh("Scrollbar", [], { methods: new Set(["horizontal"]), args: { horizontal: scrollId } }),
      },
      ScrollHandle: {
        new: () => ({
          __scrollHandle: true,
          offset: () => ({ x: 0, y: 0 }),
          content_size: () => ({ width: 0, height: 0 }),
          viewport_size: () => ({ width: 0, height: 0 }),
          scroll_to_item: () => {},
          release: () => true,
        }),
      },
    }),
    herdr: {
      theme: () => activePalette,
      settings: env.settings ?? (() => ({ zoom: 1 })),
      exec: (...a) => env.exec(...a),
      hc: (args) => env.hc(args),
      appHome: () => env.appHome(),
      readTextFile: (p) => env.readTextFile(p),
      writeTextFile: (p, text, expected) => env.writeTextFile(p, text, expected),
      notify: (n) => env.notify(n),
      shared: (k) => shared.get(k),
      setShared: (k, v) => { shared.set(k, v); return null; },
      checking: env.checking ?? (() => false),
      layout: env.layout ?? (() => null),
      props: env.props ?? (() => ({})),
      layoutOptions: env.layoutOptions ?? (() => ({})),
      // herdr's window(): the platform is what the mod branches on. A test
      // hands in its own answer (windows, or null as `herdr-app check` sees);
      // the default is the Linux panel most installs run on.
      window: env.window ?? (() => ({ platform: "linux" })),
    },
  };
}

// A Map-backed localStorage; `data` is exposed so a test can read what was kept
// or hand the same store to a second load, as a reload of the mod would see it.
export function storage(data = new Map()) {
  return { data, getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); } };
}

function findGitUsrBin() {
  if (process.platform !== "win32") return null;
  for (const dir of [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "usr", "bin"),
  ]) {
    if (fs.existsSync(path.join(dir, "bash.exe"))) return dir;
  }
  return null;
}

const GIT_USR_BIN = findGitUsrBin();
export const POSIX_SH = GIT_USR_BIN ? path.join(GIT_USR_BIN, "sh.exe") : "sh";
export const POSIX_BASH = GIT_USR_BIN ? path.join(GIT_USR_BIN, "bash.exe") : "bash";
export const TAR = process.platform === "win32"
  ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
  : "tar";

export function withPosixPath(pathVal = process.env.PATH ?? process.env.Path ?? "") {
  if (!GIT_USR_BIN) return pathVal;
  const parts = String(pathVal).split(path.delimiter).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === GIT_USR_BIN.toLowerCase())) return pathVal;
  return `${pathVal}${path.delimiter}${GIT_USR_BIN}`;
}

function normalizeSpawnEnv(baseEnv, addPosix) {
  const rawPath = baseEnv.PATH ?? baseEnv.Path ?? process.env.PATH ?? process.env.Path ?? "";
  const env = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (k !== "PATH" && k.toLowerCase() === "path") delete env[k];
  }
  env.PATH = addPosix ? withPosixPath(rawPath) : rawPath;
  return env;
}

// Runs a command for real, in the shape the mod's exec() resolves to.
export function realExec(cmd, args = [], opts = {}) {
  const isPosixShell = cmd === "sh" || cmd === "bash";
  const actualCmd = cmd === "sh" ? POSIX_SH : cmd === "bash" ? POSIX_BASH : cmd;
  const baseEnv = opts.env || process.env;
  const addPosix = isPosixShell && Boolean(GIT_USR_BIN);
  const env = (opts.env || addPosix) ? normalizeSpawnEnv(baseEnv, addPosix) : baseEnv;
  const spawnOpts = { encoding: "utf8", timeout: opts.timeout, env };
  if (process.platform !== "win32") {
    if (opts.uid !== undefined) spawnOpts.uid = opts.uid;
    if (opts.gid !== undefined) spawnOpts.gid = opts.gid;
  }
  // On Win32, passing `-c <script>` through CreateProcessW into MSYS2 sh/bash
  // runs Cygwin CRT argument quoting (`dcrt0.cc`), which collapses `\\` inside
  // double-quoted argv strings before `sh` parses the script. Feeding the raw
  // UTF-8 script via a temporary file preserves POSIX execve(["-c", script])
  // byte-for-byte semantics.
  if (process.platform === "win32" && isPosixShell && args.length === 2 && args[0] === "-c" && typeof args[1] === "string") {
    const scriptDir = tmpdir("sh");
    try {
      const scriptFile = path.join(scriptDir, "cmd.sh");
      fs.writeFileSync(scriptFile, args[1], "utf8");
      const r = spawnSync(actualCmd, [scriptFile.replace(/\\/g, "/")], spawnOpts);
      return Promise.resolve({ code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || String(r.error || "") });
    } finally {
      removeTmpdir(scriptDir);
    }
  }
  const r = spawnSync(actualCmd, args, spawnOpts);
  return Promise.resolve({ code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || String(r.error || "") });
}

// loadMod({ source?, home?, exec?, store?, window? }) -> { Routing, env, notes, store, cx, make, paths }
//   source  the text of a main.js; default: this checkout's. A released one
//           comes from `git show vX.Y.Z:mods/routing/main.js`.
//   home    what appHome() answers: the folder holding mods/ and layouts/.
//   window  what herdr's window() answers: a function returning the window's
//           metadata, or null as it does during `herdr-app check`.
export async function loadMod({ source, files, home, exec, hc: hcFn, writeTextFile: writeTextFileFn, store, window: windowFn, theme: themeOverride, checking: checkingFn, layout: layoutFn, props: propsFn, layoutOptions: layoutOptionsFn, settings: settingsFn } = {}) {
  const modDir = path.dirname(MAIN);
  const notes = [];
  const env = {
    home: home ?? tmpdir("home"),
    exec: exec ?? (async () => { throw new Error("exec() was called, but this test gave none"); }),
    hc: hcFn ?? (async () => ({ code: 0, stdout: '{"machines":[]}', stderr: "" })),
    appHome: () => env.home,
    readTextFile: async (p) => fs.readFileSync(p, "utf8"),
    writeTextFile: writeTextFileFn ?? (async (p, text, expected) => {
      const resolved = path.resolve(p);
      const rootResolved = path.resolve(env.home);
      if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
        throw new Error(`writeTextFile outside env.home refused: ${p}`);
      }
      const exists = fs.existsSync(resolved);
      if (expected === null) {
        if (exists) throw new Error(`writeTextFile stale snapshot: expected null, but ${p} exists`);
      } else if (typeof expected === "string") {
        if (!exists) throw new Error(`writeTextFile stale snapshot: expected string, but ${p} is absent`);
        const current = fs.readFileSync(resolved, "utf8");
        if (current !== expected) throw new Error(`writeTextFile stale snapshot: content mismatch on ${p}`);
      } else {
        throw new TypeError(`writeTextFile expected must be string or null, got ${typeof expected}`);
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      const tmp = `${resolved}.tmp-${process.pid}-${++seq}`;
      fs.writeFileSync(tmp, String(text), "utf8");
      fs.renameSync(tmp, resolved);
      return null;
    }),
    notify: (n) => { notes.push(n); },
    window: windowFn,
    checking: checkingFn,
    layout: layoutFn,
    props: propsFn,
    layoutOptions: layoutOptionsFn,
    settings: settingsFn,
  };
  const st = store ?? storage();
  const shared = new Map();
  const id = `m${++seq}`;
  // pathBuilds: one entry per PathBuilder.stroke(width)/fill() the mod starts,
  // recording the width (null for a fill) and the move/line/bezier/close
  // geometry — what a frame spent on building curves. window.paint_path keeps
  // its own recording on each rendered node (paintPath/paintColor).
  const pathBuilds = [];
  const windowStandIn = recorder("window");
  const windowProxy = new Proxy(function () {}, {
    get(_t, k) {
      if (k === "__node") return windowStandIn.__node;
      if (k === "then") return undefined;
      if (k === Symbol.toPrimitive) return () => "[window]";
      if (typeof k === "symbol") return undefined;
      if (k === "paint_path") return paintPathRecorder();
      const inner = windowStandIn;
      if (k === "id") return (v) => { inner.__node.id = String(v); return windowProxy; };
      if (k === "child") return (c) => { inner.child(c); return windowProxy; };
      if (k === "children") return (cs) => { for (const c of cs || []) inner.__node.kids.push(c); return windowProxy; };
      if (k === "when") return (cond, f) => { if (cond && typeof f === "function") f(windowProxy); return windowProxy; };
      if (k === "when_some") return (v, f) => { if (v != null && typeof f === "function") f(windowProxy, v); return windowProxy; };
      return () => windowProxy;
    },
    apply(_t, _this, args) { return fresh("window", args); },
    construct(_t, args) { return fresh("window", args); },
  });
  const mods = hostModules(env, pathBuilds, shared, themeOverride);
  (globalThis.__herdrMagpie ??= {})[id] = { mods, localStorage: st, window: windowProxy };

  const readModFile = (rel) => {
    if (files && Object.hasOwn(files, rel)) return files[rel];
    if (rel === "main.js" && source != null) return source;
    if (source == null && files == null) return fs.readFileSync(path.join(modDir, rel), "utf8");
    throw new Error(`mod file missing from loadMod inputs: ${rel}`);
  };

  const mainSwapped = [];
  const queue = ["main.js"];
  const visited = new Set();
  const outFiles = new Map();
  while (queue.length) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const raw = readModFile(rel);
    const relImports = [];
    const body = raw.replace(IMPORT, (all, names, from) => {
      if (from.startsWith("./")) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), from));
        if (target.startsWith("../")) throw new Error(`${rel} imports outside mod folder: ${from}`);
        if (!visited.has(target)) queue.push(target);
        relImports.push(all.trim());
        return "";
      }
      if (!HOST.includes(from)) {
        throw new Error(`${rel} imports a module the harness has no stand-in for: ${from}`);
      }
      if (rel === "main.js") mainSwapped.push(from);
      // `import { a, b as c }` becomes destructuring `const { a, b: c }`: the
      // `as` form is not valid inside braces, only the colon one is
      const destructured = names.split(",").map((n) => {
        const m = /^\s*([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(n);
        return m ? `${m[1]}: ${m[2]}` : n;
      }).join(",");
      return `const {${destructured}} = __host.mods[${JSON.stringify(from)}];`;
    });
    if (/^\s*import\s/m.test(body)) {
      throw new Error(`${rel} has an import the harness could not rewrite (not \`import { a, b } from "x";\`)`);
    }
    const header = [
      ...relImports,
      `const __host = globalThis.__herdrMagpie[${JSON.stringify(id)}];`,
      "const localStorage = __host.localStorage;",
      "const window = __host.window;",
    ].join("\n") + "\n";
    outFiles.set(rel, header + body);
  }
  if (!mainSwapped.includes("herdr")) throw new Error("main.js no longer imports from \"herdr\": the harness would be testing nothing");

  const dir = tmpdir("mod");
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  for (const [rel, text] of outFiles) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  let Routing;
  let modExports = {};
  try {
    Routing = (await import(pathToFileURL(path.join(dir, "main.js")).href)).default;
    // The rewritten sibling modules keep their real exports, so a test can
    // import product constants (PALETTE_LIGHT, normEffortKey, ...) instead of
    // copying them.
    for (const rel of outFiles.keys()) {
      if (rel === "main.js") continue;
      try {
        Object.assign(modExports, await import(pathToFileURL(path.join(dir, rel)).href));
      } catch {}
    }
  } finally {
    delete globalThis.__herdrMagpie?.[id];
  }
  if (typeof Routing !== "function") throw new Error("main.js has no default export class");

  // Background tasks are queued for tests to run with their own context.
  // One-shot UI timers run only when the test advances the clock.
  const cx = { redraws: 0, stops: 0, openedUrls: [], spawns: [], timers: [] };
  cx.notify = () => { cx.redraws++; };
  cx.spawn = (fn) => { cx.spawns.push(fn); };
  cx.sleep = async () => {};
  cx.stop_propagation = () => { cx.stops++; };
  cx.open_url = (url) => { cx.openedUrls.push(url); };
  cx.clipboard = "";
  cx.write_to_clipboard = (txt) => { cx.clipboard = String(txt); };
  cx.read_from_clipboard = () => cx.clipboard || undefined;
  cx.focus_handle = () => {
    const h = { calls: 0, focused: false, focus: () => { h.calls++; h.focused = true; }, is_focused: () => h.focused };
    return h;
  };
  let now = 0;
  const pending = new Set();
  cx.timer = {
    every: (ms, fn) => {
      const entry = { ms, fn, canceled: false };
      entry.cancel = () => { entry.canceled = true; };
      cx.timers.push(entry);
      return { cancel: entry.cancel };
    },
    after: (ms, fn) => {
      const task = { at: now + ms, fn };
      pending.add(task);
      return { cancel: () => pending.delete(task) };
    },
  };
  cx.advance = (ms) => {
    const until = now + ms;
    for (;;) {
      const next = [...pending].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      pending.delete(next);
      now = next.at;
      next.fn(cx);
    }
    now = until;
  };
  cx.listener = (f) => f;

  const instances = new Set();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const o of instances) {
      try { if (typeof o.close === "function") o.close(); } catch {}
    }
    instances.clear();
    for (const t of cx.timers) {
      try { t.cancel?.(); } catch {}
    }
    cx.timers.length = 0;
    cx.spawns.length = 0;
    pending.clear();
    notes.length = 0;
    pathBuilds.length = 0;
    shared.clear();
    windowStandIn.__node.kids.length = 0;
    env.exec = noopAsync;
    env.hc = noopAsync;
    env.readTextFile = async () => "";
    env.writeTextFile = async () => null;
    env.notify = noop;
    env.window = undefined;
    env.checking = undefined;
    env.layout = undefined;
    env.props = undefined;
    env.layoutOptions = undefined;
    env.settings = undefined;
    removeTmpdir(dir);
  };
  if (activeTestDepth > 0) testCleanups.push(dispose);

  // An instance with the fields init() sets, without init()'s polling.
  const make = (over = {}) => {
    const o = new Routing();
    o.init(env.props ? env.props() : {}, cx);
    instances.add(o);
    if (activeTestDepth > 0) {
      testCleanups.push(() => {
        instances.delete(o);
        try { if (typeof o.close === "function") o.close(); } catch {}
      });
    }
    return Object.assign(o, over);
  };
  return { Routing, env, mods, notes, store: st, shared, cx, make, paths: pathBuilds, dispose, exports: modExports };
}

// Load mods/tabs-routing (main.js + sidebar.js) outside Herdr, with the same
// recorder stand-ins loadMod uses. Both files' host imports are rewritten to a
// shared `__host.mods` bag; `./sidebar.js` in main.js points at the sibling
// `./sidebar.mjs` copied beside it. Returns { Tabs, sidebar, cx, shared, store,
// runs } where `runs` records every run("command", payload) the view emits.
export async function loadTabsMod({ spaces: spacesFn, panes: panesFn, checking: checkingFn,
  layout: layoutFn, window: windowFn, theme: themeOverride, layoutOptions: layoutOptionsFn,
  shared: sharedSeed, store } = {}) {
  const source = {
    main: fs.readFileSync(path.join(ROOT, "mods/tabs-routing/main.js"), "utf8"),
    sidebar: fs.readFileSync(path.join(ROOT, "mods/tabs-routing/sidebar.js"), "utf8"),
  };
  const runs = [];
  const shared = new Map(sharedSeed ? Object.entries(sharedSeed) : []);
  const st = store ?? storage();
  const id = `tabs${++seq}`;
  const activePalette = themeOverride
    ? new Proxy(themeOverride, { get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : "#808080") })
    : palette;
  const ui = (extra) => new Proxy(extra, {
    get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : recorder(String(k))),
  });
  const mods = {
    "gpui-kit": ui({ View: class {},
      div: () => recorder("div"), svg: () => recorder("svg"), image: () => recorder("image") }),
    "gpui-base": ui({
      Button: new Proxy(function () {}, {
        get: (_t, k) => (k === "new" ? (() => recorder("Button")) : undefined),
      }),
      h_flex: () => recorder("h_flex"),
      Scrollbar: {
        horizontal: (s) => fresh("Scrollbar", [], { methods: new Set(["horizontal"]), args: { horizontal: s } }),
        vertical: (s) => fresh("Scrollbar", [], { methods: new Set(["vertical"]), args: { vertical: s } }),
      },
      ScrollHandle: { new: () => ({ __scrollHandle: true, scroll_to_item: () => {} }) },
    }),
    herdr: {
      spaces: spacesFn ?? (() => [{ id: "s", active: true, tabs: [] }]),
      panes: panesFn ?? (() => []),
      checking: checkingFn ?? (() => false),
      run: (cmd, payload) => runs.push([cmd, payload]),
      openOverlay: () => {},
      theme: () => activePalette,
      settings: () => ({ zoom: 1 }),
      window: windowFn ?? (() => ({ platform: "linux" })),
      shared: (k) => shared.get(k),
      setShared: (k, v) => { shared.set(k, v); return null; },
      layout: layoutFn ?? (() => null),
      layoutOptions: layoutOptionsFn ?? (() => ({})),
    },
  };
  (globalThis.__herdrMagpie ??= {})[id] = { mods, localStorage: st };

  const rewrite = (src) => {
    let body = src.replace(IMPORT, (_all, names, from) => {
      const destructured = names.split(",").map((n) => {
        const m = /^\s*([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(n);
        return m ? `${m[1]}: ${m[2]}` : n;
      }).join(",");
      if (from === "./sidebar.js") return `const {${destructured}} = await import("./sidebar.mjs");`;
      if (!["gpui-kit", "gpui-base", "herdr"].includes(from)) throw new Error(`loadTabsMod: unknown import ${from}`);
      return `const {${destructured}} = __host.mods[${JSON.stringify(from)}];`;
    });
    return `const __host = globalThis.__herdrMagpie[${JSON.stringify(id)}];\n`
      + "const localStorage = __host.localStorage;\n" + body;
  };

  const dir = tmpdir("tabs");
  fs.writeFileSync(path.join(dir, "sidebar.mjs"), rewrite(source.sidebar));
  fs.writeFileSync(path.join(dir, "main.mjs"), rewrite(source.main));
  let Tabs, sidebar;
  try {
    Tabs = (await import(pathToFileURL(path.join(dir, "main.mjs")).href)).default;
    sidebar = await import(pathToFileURL(path.join(dir, "sidebar.mjs")).href);
  } finally {
    delete globalThis.__herdrMagpie?.[id];
  }
  const cx = { redraws: 0, stops: 0, timers: [], notify() { this.redraws++; }, stop_propagation() { this.stops++; } };
  let now = 0;
  const pending = new Set();
  cx.timer = {
    every: (ms, fn) => { cx.timers.push({ ms, fn }); },
    after: (ms, fn) => {
      const task = { at: now + ms, fn };
      pending.add(task);
      return { cancel: () => pending.delete(task) };
    },
  };
  cx.advance = (ms) => {
    const until = now + ms;
    for (;;) {
      const next = [...pending].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      pending.delete(next);
      now = next.at;
      next.fn(cx);
    }
    now = until;
  };
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cx.timers.length = 0;
    pending.clear();
    shared.clear();
    runs.length = 0;
    removeTmpdir(dir);
  };
  if (activeTestDepth > 0) testCleanups.push(dispose);
  return { Tabs, sidebar, cx, shared, store: st, runs, dispose };
}

// --- a release on disk -------------------------------------------------------
// The mod's updater downloads
//   https://github.com/<repo>/releases/download/vX.Y.Z/herdr-magpie-X.Y.Z.tar.gz
// and the same name + ".sha256". offline() points that one address at a folder
// instead, so the real script — its checksum check, its copy order — runs
// against an archive that has not been published.
export function offline(script, dir) {
  const from = `https://github.com/${REPO}/releases/download/v$V/`;
  const n = script.split(from).length - 1;
  if (n !== 1) throw new Error(`expected the updater to name its download address once, found it ${n} times: the release URL shape changed`);
  return script
    .replace(from, `${pathToFileURL(dir).href}/`)
    .replace(/--proto\s+=https/g, "--proto =file")
    .replace(/--proto-redir\s+=https/g, "--proto-redir =file");
}

// exec() for a mod whose "GitHub" is a folder: the look for the latest release
// answers `latest`, and the install script downloads from `dir`. Anything else
// the mod might run is refused, so a test cannot reach the network by accident.
export function offlineExec({ dir, latest, fail = false, releases, releasesFail = false, env } = {}) {
  const calls = [];
  const exec = async (cmd, args = [], opts = {}) => {
    calls.push([cmd, ...args]);
    if (cmd === "curl" && args.some((a) => String(a).endsWith(`/${REPO}/releases/latest`))) {
      if (fail) return { code: 6, stdout: "", stderr: "curl: (6) Could not resolve host: github.com" };
      const v = typeof latest === "function" ? latest() : latest;
      return { code: 0, stdout: v ? `https://github.com/${REPO}/releases/tag/v${v}` : `https://github.com/${REPO}/releases`, stderr: "" };
    }
    if (cmd === "curl" && args.some((a) => String(a).includes(`api.github.com/repos/${REPO}/releases`))) {
      if (releasesFail || fail) {
        return { code: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 403" };
      }
      const body = typeof releases === "function" ? releases() : (releases ?? []);
      return { code: 0, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "" };
    }
    if (cmd === "sh" && args[0] === "-c") return realExec("sh", ["-c", offline(args[1], dir)], env ? { ...opts, env } : opts);
    throw new Error(`offlineExec: unexpected command ${cmd} ${args.join(" ")}`);
  };
  exec.calls = calls;
  return exec;
}

export function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Packs `files` ({ "mods/routing/main.js": "text", ... }) the way a release is
// packed: herdr-magpie-X.Y.Z.tar.gz with everything under herdr-magpie-X.Y.Z/,
// and a .sha256 beside it. Returns the folder to hand to offline().
export function fakeRelease(version, files, { dir = tmpdir("rel"), checksum } = {}) {
  const name = `herdr-magpie-${version}`;
  const stage = tmpdir("stage");
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(stage, name, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  const tgz = path.join(dir, `${name}.tar.gz`);
  const r = spawnSync(TAR, ["czf", tgz, "-C", stage, name], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tar: ${r.stderr}`);
  fs.writeFileSync(`${tgz}.sha256`, `${checksum ?? sha256(tgz)}  ${name}.tar.gz\n`);
  return dir;
}

// The files a release of this checkout would carry: everything git tracks or
// would track, read from the working tree, so an uncommitted edit is tested
// too. Outside a git checkout (an unpacked release) it is every file present.
export function treeFiles() {
  const r = spawnSync("git", ["-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  if (r.status === 0 && r.stdout) return r.stdout.split("\0").filter((f) => f && fs.existsSync(path.join(ROOT, f)));
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const f = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(f); else out.push(f);
    }
  };
  walk("");
  return out;
}

export const treeVersion = () => fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();

// This checkout packed as release `version`. When HM_RELEASE_DIR names a folder
// that already holds that archive (scripts/release-check.sh builds the real one
// with `git archive`), that archive is used instead, so the gate tests the very
// bytes that get uploaded.
export function packTree(version = treeVersion()) {
  const given = process.env.HM_RELEASE_DIR;
  if (given && fs.existsSync(path.join(given, `herdr-magpie-${version}.tar.gz`))) return given;
  const name = `herdr-magpie-${version}`;
  const stage = tmpdir("stage");
  for (const rel of treeFiles()) {
    const to = path.join(stage, name, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), to); // keeps install.sh executable
  }
  const dir = tmpdir("rel");
  const tgz = path.join(dir, `${name}.tar.gz`);
  const r = spawnSync(TAR, ["czf", tgz, "-C", stage, name], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tar: ${r.stderr}`);
  fs.writeFileSync(`${tgz}.sha256`, `${sha256(tgz)}  ${name}.tar.gz\n`);
  return dir;
}

// A PATH whose `herdr-app` is a stand-in that only writes down how it was
// called. install.sh runs `herdr-app do layout.switch` when it finds the real
// one, which would switch the layout of whoever is running the tests.
export function stubHerdrApp({ exitCode = 0 } = {}) {
  const bin = tmpdir("bin");
  const log = path.join(bin, "calls.log");
  const shLog = log.replace(/\\/g, "/");
  fs.writeFileSync(path.join(bin, "herdr-app"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${shLog}'\nexit ${Number(exitCode) | 0}\n`, { mode: 0o755 });
  return {
    PATH: `${bin}${path.delimiter}${withPosixPath(process.env.PATH)}`,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean) : []),
  };
}

// Released versions whose main.js is in this checkout's git history, oldest
// first: [{ tag, version, source }]. Empty outside a git checkout with tags.
export function releasedMods() {
  const r = spawnSync("git", ["-C", ROOT, "tag", "-l", "v*"], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const num = (v) => v.split(".").map(Number);
  return r.stdout.split("\n").filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
    .map((tag) => ({ tag, version: tag.slice(1) }))
    .sort((a, b) => { const x = num(a.version), y = num(b.version); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; })
    .map((t) => {
      const s = spawnSync("git", ["-C", ROOT, "show", `${t.tag}:mods/routing/main.js`], { encoding: "utf8", maxBuffer: 64 << 20 });
      const source = s.status === 0 ? s.stdout : "";
      if (!source) return { ...t, source: "" };
      const ls = spawnSync("git", ["-C", ROOT, "ls-tree", "-r", "--name-only", `${t.tag}:mods/routing`], { encoding: "utf8" });
      const jsFiles = ls.status === 0 ? ls.stdout.split("\n").filter((f) => f.endsWith(".js") && f !== "main.js") : [];
      let files = null;
      if (jsFiles.length) {
        files = { "main.js": source };
        for (const rel of jsFiles) {
          const fsRes = spawnSync("git", ["-C", ROOT, "show", `${t.tag}:mods/routing/${rel}`], { encoding: "utf8", maxBuffer: 64 << 20 });
          if (fsRes.status === 0) files[rel] = fsRes.stdout;
        }
      }
      return { ...t, source, files };
    })
    .filter((t) => t.source);
}

// An install as a person has it: an older version, plus the files that are
// theirs and that no update may touch.
export function oldInstall(home, version, { config = '{"remote":"my-box","mine":true}' } = {}) {
  const r = path.join(home, "mods/routing");
  fs.mkdirSync(r, { recursive: true });
  fs.writeFileSync(path.join(r, "main.js"), "// the previous version\n");
  if (version) fs.writeFileSync(path.join(r, "VERSION"), `${version}\n`);
  fs.writeFileSync(path.join(r, "config.json"), config);
  fs.writeFileSync(path.join(r, "notes.local"), "mine");
  return r;
}
