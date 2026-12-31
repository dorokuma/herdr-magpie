// Stage topology invariants: which agent / account pills belong on the stage,
// and why an unconnected pill must never sit orphaned or flicker as "hot".

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadMod, loadTabsMod, find, texts, hover, storage, tmpdir, ROOT, MAIN } from "./harness.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

// The trace a live gateway answers with: one sequence, nothing routed yet.
const TRACE = { object: "trace", seq: 1, totals: { requests: 1, rerouted: 0, errors: 0 }, routes: [] };
// The quotas body every fixture answers with, so a fetch is cheap and empty.
const QUOTAS = { code: 0, stdout: JSON.stringify({ data: [] }) };

// The fixture the three tests below share: a visible Linux window, the routing
// panel in the layout (hidden on request), and an exec that answers only the
// commands the scenario names — everything else succeeds silently. With
// holdGw, gateway.json's read is parked until release() answers it, and
// `entered` says when that read began.
async function fixture(answers, { holdGw = false, hidden = false } = {}) {
  const gw = deferred(), entered = deferred();
  const quotas = { fetches: 0 };
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true }),
    layout: () => ({ id: "root", children: [{ id: "routing", hidden, content: { mod: "routing" } }] }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (holdGw && joined.includes("gateway.json")) { entered.resolve(); return gw.promise; }
      const hit = Object.keys(answers).find((k) => joined.includes(k));
      if (hit) return answers[hit]();
      if (joined.includes("/v1/magpie/quotas")) quotas.fetches += 1;
      return QUOTAS;
    },
  });
  return {
    m,
    // a stage mid-failure: where every recovery tail below starts from
    stage: (over = {}) => m.make({ configReady: true, offline: "Remote trace error: refused", failCount: 3, ...over }),
    entered: entered.promise,
    release: (addr) => gw.resolve({ code: 0, stdout: JSON.stringify({ addr }) }),
    quotas,
  };
}

// Total recorder nodes in a rendered tree: what one frame costs to build.
function nodeCount(tree) {
  const seen = new Set();
  const walk = (v) => {
    if (v == null) return 0;
    if (Array.isArray(v)) return v.reduce((s, x) => s + walk(x), 0);
    if (typeof v !== "object" && typeof v !== "function") return 0;
    const n = v.__node;
    if (!n || seen.has(n)) return 0;
    seen.add(n);
    return 1 + n.kids.reduce((s, x) => s + walk(x), 0);
  };
  return walk(tree);
}

test("untried fallback candidates in r.order do not appear as stage pills", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });
  o.routes.set(1, {
    id: 1,
    agent: "pig",
    model: "group/verifier",
    served: "swe-2",
    done: true,
    status: 200,
    order: [
      { id: "devin", provider: "devin", name: "Devin", who: "team@acme.dev", model: "swe-2" },
      { id: "anyrouter", provider: "anyrouter", name: "AnyRouter", model: "claude-fable-5-2" },
      { id: "stepfun", provider: "stepfun", name: "StepFun (China)", model: "step-5-preview" },
    ],
    tries: [
      { id: "devin", model: "swe-2", status: 200, done: true },
    ],
  });
  o.recompute();

  assert.deepEqual(o.agents.map((a) => a.id), ["pig"]);
  assert.deepEqual(
    o.accounts.map((a) => ({ key: a.key, name: a.name, who: a.who, model: a.model })),
    [{ key: "devin", name: "Devin", who: "team@acme.dev", model: "swe-2" }],
    "only the seat actually tried enters the stage, enriched with r.order metadata",
  );

  // Once a second seat is actually tried on fallback, it joins the stage too.
  o.routes.set(2, {
    id: 2,
    agent: "pig",
    model: "group/verifier",
    served: "claude-fable-5-2",
    done: true,
    status: 200,
    order: [
      { id: "devin", provider: "devin", name: "Devin", model: "swe-2" },
      { id: "anyrouter", provider: "anyrouter", name: "AnyRouter (local proxy)", model: "claude-fable-5-2" },
    ],
    tries: [
      { id: "devin", model: "swe-2", status: 503, done: true },
      { id: "anyrouter", model: "claude-fable-5-2", status: 200, done: true },
    ],
  });
  o.recompute();
  assert.deepEqual(
    o.accounts.map((a) => ({ key: a.key, name: a.name, model: a.model })),
    [
      { key: "devin", name: "Devin", model: "swe-2" },
      { key: "anyrouter", name: "AnyRouter", model: "claude-fable-5-2" },
    ],
  );
});

test("a burst of 65 short pig requests never orphans or flickers an active stream on another agent", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });

  // #181: slow active request on `pi -> anyrouter`
  const slow = {
    id: 181,
    agent: "pi",
    model: "anyrouter/claude-fable-5-2",
    served: "claude-fable-5-2",
    done: false,
    order: [{ id: "anyrouter", name: "AnyRouter", model: "claude-fable-5-2" }],
    tries: [{ id: "anyrouter", model: "claude-fable-5-2", done: false }],
  };
  o.routes.set(slow.id, slow);
  o.recompute();
  o.start(slow);
  o.advance(o.flights.get(181), Date.now());

  // 65 finished short requests on `pig -> devin`, plus #247 currently in flight
  for (let id = 182; id <= 246; id++) {
    o.routes.set(id, {
      id,
      agent: "pig",
      model: "group/worker",
      served: "swe-2",
      done: true,
      status: 200,
      order: [{ id: "devin", name: "Devin", model: "swe-2" }],
      tries: [{ id: "devin", model: "swe-2", done: true, status: 200 }],
    });
    o.trimRoutes();
    o.recompute();
  }
  const activePig = {
    id: 247,
    agent: "pig",
    model: "group/worker",
    served: "swe-2",
    done: false,
    order: [{ id: "devin", name: "Devin", model: "swe-2" }],
    tries: [{ id: "devin", model: "swe-2", done: false }],
  };
  o.routes.set(activePig.id, activePig);
  o.trimRoutes();
  o.recompute();
  o.start(activePig);
  o.advance(o.flights.get(247), Date.now());

  assert.ok(o.routes.has(181), "active stream #181 is never evicted by the 60-route history cap");
  assert.equal(o.routes.size, 60, "total routes remain capped at 60 by trimming finished ones");
  assert.deepEqual(o.agents.map((a) => a.id), ["pi", "pig"], "both active agents stay on stage");
  assert.deepEqual(o.accounts.map((a) => a.key), ["anyrouter", "devin"], "both active seats stay paired");

  const tree = o.render(m.cx);
  assert.notEqual(find(tree, "wire-core-pi-anyrouter"), null, "pi -> anyrouter has a live breathing wire");
  assert.notEqual(find(tree, "wire-core-pig-devin"), null, "pig -> devin has a live breathing wire");
  assert.notEqual(find(tree, "port-live-s:anyrouter"), null, "live destination port dots carry stable element ids");
  assert.notEqual(find(tree, "port-live-s:devin"), null, "live destination port dots carry stable element ids");
  assert.equal(find(tree, "acct-icon-devin"), null, "account pills omit icons to keep custom relays clean");
  assert.equal(find(tree, "acct-dot-anyrouter"), null, "redundant internal pill dots are omitted");
  assert.equal(find(tree, "acct-dot-devin"), null, "redundant internal pill dots are omitted");

  // Once #181 finishes and its return flight completes, both pi and anyrouter leave together.
  o.routes.set(181, { ...slow, done: true, status: 200, tries: [{ id: "anyrouter", model: "claude-fable-5-2", done: true, status: 200 }] });
  o.flights.delete(181);
  o.trimRoutes();
  o.recompute();
  assert.deepEqual(o.agents.map((a) => a.id), ["pig"]);
  assert.deepEqual(o.accounts.map((a) => a.key), ["devin"]);
});

test("an off-stage 5th concurrent agent cannot push an orphaned hot seat onto the stage", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });

  // 5 concurrent agents; MAX_AGENTS is 4 so the oldest active (#1) won't fit on stage
  const names = ["extra", "claude", "codex", "pi", "pig"];
  for (let i = 0; i < names.length; i++) {
    const id = i + 1;
    o.routes.set(id, {
      id,
      agent: names[i],
      model: "m",
      done: false,
      tries: [{ id: `seat-${names[i]}`, name: `Seat ${names[i]}`, model: "m", done: false }],
    });
  }
  o.recompute();
  for (const r of o.routes.values()) o.start(r);
  for (const f of o.flights.values()) o.advance(f, Date.now());

  assert.equal(o.agents.length, 4);
  assert.ok(!o.agents.some((a) => a.id === "extra"));
  assert.ok(!o.accounts.some((a) => a.key === "seat-extra"), "off-stage agent never pushes an unconnected seat");
  assert.equal(o.flights.get(1).seat, null, "off-stage flight does not claim a seat");

  // Filtering by account in render() is pure and never mutates this.accounts
  o.selectedAcct = "seat-extra";
  const before = o.accounts.map((a) => a.key);
  assert.equal(find(o.render(m.cx), "acct-pill-seat-extra"), null);
  assert.deepEqual(o.accounts.map((a) => a.key), before);
});

test("stage pills right-anchor on wide panels, truncate with ellipses, clip quota strip, and keep narrow request metrics", async () => {
  const m = await loadMod();
  const o = m.make({
    loaded: true,
    offline: "",
    quotaOpen: false,
    size: { width: 500, height: 600 },
  });

  // Truncation appends ellipsis when budget permits and fits within budget
  const cut = o.fitText("StepFun (China)", 11, 45, true);
  assert.ok(cut.length > 0 && cut.length < "StepFun (China)".length);
  assert.ok(cut.endsWith("\u2026") && "StepFun (China)".startsWith(cut.slice(0, -1)));
  assert.ok(o.estTextW(cut, 11, true) <= 45);

  o.agents = [{ id: "pig", color: "#d4b06a" }];
  o.accounts = [
    { key: "stepfun", name: "StepFun (China)", who: "team@example.invalid", model: "step-5-preview" },
    { key: "devin", name: "Devin", who: "", model: "swe-2-1" },
  ];
  o.quotas = o.groupQuotaEntries([
    { provider: "antigravity", name: "Antigravity", allow: [{ label: "5h", left: 78 }] },
    { provider: "workbuddy", name: "WorkBuddy", allow: [{ label: "5h", left: 16 }] },
  ], Date.now());

  const wideG = o.geometry();
  assert.equal(wideG.acct(0).x2, 500 - 5, "wide panels anchor account pills to W - ax");
  assert.ok(wideG.sky > Math.round(500 * 0.18), "wide panels stretch the middle wire corridor");

  o.size = { width: 246, height: 600 };
  const narrowG = o.geometry();
  assert.ok(narrowG.sky >= 48, "narrow panels preserve the minimum wire corridor");

  const now = Date.now();
  o.routes.set(1, {
    id: 1,
    agent: "pig",
    group: { ref: "group/worker" },
    model: "swe-2-1",
    served: "swe-2-1",
    time: new Date(now - 31000).toISOString(),
    done: false,
    tries: [{ id: "devin", name: "Devin", done: false }],
  });
  o.routes.set(2, {
    id: 2,
    agent: "pig",
    group: { ref: "group/verifier" },
    model: "step-5-preview",
    served: "step-5-preview",
    time: new Date(now - 50000).toISOString(),
    done: true,
    status: 200,
    tokens: 177000,
    in: 2000,
    out: 300,
    ms: 9500,
    usage: [{ in: 1000, cache_read: 99000 }],
    tries: [{ id: "stepfun", name: "StepFun (China)", status: 200, done: true }],
  });

  const tree = o.render(m.cx);
  assert.notEqual(find(tree, "quota-summary-clip"), null, "collapsed quota strip uses clipping container");

  const activeRow = find(tree, "req-row-1");
  const activeTexts = texts(activeRow);
  assert.ok(activeTexts.some((s) => /^3[0-9]s$/.test(s)), "active timer omits trailing ellipsis");
  assert.ok(!activeTexts.some((s) => s.includes("...")), "active row never uses ASCII triple-dot ellipses");

  const doneRow = find(tree, "req-row-2");
  const doneTexts = texts(doneRow);
  assert.ok(doneTexts.some((s) => s.includes("99% cached")), "narrow request row preserves cache-hit stat");
  assert.ok(!doneTexts.some((s) => s.includes("...")), "narrow request row never uses ASCII triple-dot ellipses");
});

test("stage card adapts height to active row count cleanly", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });

  assert.equal(o.geometry().H, 54, "empty stage preserves 1-row minimum card height with toggle clearance");

  o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "alma", color: "#849e4a" }, { id: "magpie", color: "#00a6b0" }];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-5.4" }];
  assert.equal(o.geometry().H, 120, "3-row stage shrinks symmetrically instead of reserving 6 rows");

  o.accounts = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, name: `Acc${i}`, model: "m" }));
  assert.equal(o.geometry().H, 208, "6-row stage accommodates all MAX_ACCOUNTS rows");
});

test("left-column agent pills render client icons, keep magpie untruncated on narrow panels, and fall back to a dot", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 251, height: 600 } });
  o.agents = [
    { id: "codex", color: "#5e95d7" },
    { id: "alma", color: "#849e4a" },
    { id: "magpie", color: "#00a6b0" },
    { id: "custom-agent", color: "#d97757" },
  ];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-5.4" }];
  o.routes.set(1, {
    id: 1,
    agent: "codex",
    model: "gpt-5.4",
    done: false,
    tries: [{ id: "codex", name: "Codex", done: false }],
  });

  const tree = o.render(m.cx);
  assert.deepEqual(texts(find(tree, "agent-icon-codex")), ["mods/routing/icons/codex-color.png"]);
  assert.deepEqual(texts(find(tree, "agent-icon-alma")), ["mods/routing/icons/alma-color.png"]);
  assert.deepEqual(texts(find(tree, "agent-icon-magpie")), ["mods/routing/icons/magpie.svg"]);
  assert.deepEqual(texts(find(tree, "agent-icon-custom-agent")), [], "unknown client falls back to dot without icon asset");
  assert.ok(texts(find(tree, "agent-pill-magpie")).includes("Magpie"), "Magpie fits without truncation at W=251");
});

test("stage flow themes default to minimal, cycle cleanly, and isolate demo mode", async () => {
  const m0 = await loadMod({ home: ROOT, store: storage() });
  const def = m0.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  assert.equal(def.stageStyle, "minimal", "default stage style is minimal");

  const store = storage(new Map([["routing.stageStyle", "stream"]]));
  const m = await loadMod({ home: ROOT, store });
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  assert.equal(o.stageStyle, "stream");

  o.agents = [{ id: "claude", color: "#d97757" }, { id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "claude-sonnet-4" }];
  o.routes.set(1, {
    id: 1,
    agent: "claude",
    model: "claude-sonnet-4",
    done: false,
    tries: [{ id: "anthropic", name: "Anthropic", done: false }],
  });

  assert.equal(find(o.render(m.cx), "stage-style-toggle"), null, "toggle stays hidden when stage is not hovered");
  o.stageHovered = true;
  assert.deepEqual(texts(find(o.render(m.cx), "stage-style-toggle")), ["mods/routing/route.svg", "Stream"]);

  o.cycleStageStyle(m.cx);
  assert.equal(o.stageStyle, "magpie");
  assert.equal(store.data.get("routing.stageStyle"), "magpie");
  assert.deepEqual(texts(find(o.render(m.cx), "stage-style-toggle")), ["mods/routing/icons/magpie.svg", "Magpie"]);
  assert.notEqual(find(o.render(m.cx), "wire-core-claude-anthropic"), null);

  o.cycleStageStyle(m.cx);
  assert.equal(o.stageStyle, "minimal");
  assert.equal(store.data.get("routing.stageStyle"), "minimal");
  assert.deepEqual(texts(find(o.render(m.cx), "stage-style-toggle")), ["Minimal"]);
  assert.notEqual(find(o.render(m.cx), "wire-core-claude-anthropic"), null);

  // Demo mode isolates storage preferences
  const demoView = m.make({ demo: true });
  await demoView.loadDemo(m.cx);
  demoView.cycleStageStyle(m.cx);
  assert.equal(demoView.stageStyle, "stream");
  assert.equal(store.data.get("routing.stageStyle"), "minimal", "demo cycle never mutates persisted preference");
});

test("display capitalization preserves internal IDs and compact right chip keeps model untruncated", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 246, height: 600 } });
  o.agents = [
    { id: "alma", color: "#849e4a" },
    { id: "codex", color: "#5e95d7" },
    { id: "agy", color: "#00a6b0" },
    { id: "mybot", color: "#d97757" },
  ];
  o.accounts = [
    { key: "codex", name: "Codex", model: "codex/gpt-6.2-sol" },
    { key: "openrouter", name: "OpenRouter", model: "qwen/qwen-3" },
  ];
  o.routes.set(1, {
    id: 1,
    agent: "alma",
    model: "codex/gpt-6.2-sol",
    served: "codex/gpt-6.2-sol",
    done: false,
    tries: [{ id: "codex", name: "Codex", done: false }],
  });

  const tree = o.render(m.cx);
  // Element IDs keep internal IDs while display labels are capitalized
  assert.ok(texts(find(tree, "agent-pill-alma")).includes("Alma"));
  assert.ok(texts(find(tree, "agent-pill-codex")).includes("Codex"));
  assert.ok(texts(find(tree, "agent-pill-agy")).includes("Agy"));
  assert.ok(texts(find(tree, "agent-pill-mybot")).includes("Mybot"));

  // Compact right chip strips matching provider prefix and fits untruncated text-only even at W=246
  assert.deepEqual(texts(find(tree, "acct-pill-codex")), ["Codex", "gpt-6.2-sol"]);

  // At standard panel width (W=320), non-matching prefixes (qwen/qwen-3) are preserved untruncated
  o.size = { width: 320, height: 600 };
  const wideTree = o.render(m.cx);
  assert.deepEqual(texts(find(wideTree, "acct-pill-openrouter")), ["OpenRouter", "qwen/qwen-3"]);

  // Filtering still matches raw lowercase agent id while chip label is capitalized
  o.selectedAgent = "alma";
  const filteredTree = o.render(m.cx);
  assert.notEqual(find(filteredTree, "req-row-1"), null);
  assert.ok(texts(find(filteredTree, "clear-filter")).includes("Alma"));

  // Inherited Object.prototype keys fall back to capitalized own IDs instead of hitting Object.prototype
  const protoO = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  protoO.agents = [
    { id: "constructor", color: "#5e95d7" },
    { id: "__proto__", color: "#849e4a" },
    { id: "toString", color: "#00a6b0" },
  ];
  protoO.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];
  protoO.routes.set(1, {
    id: 1,
    agent: "constructor",
    model: "gpt-6.2-sol",
    done: false,
    tries: [{ id: "codex", name: "Codex", done: false }],
  });
  const protoTree = protoO.render(m.cx);
  assert.ok(texts(find(protoTree, "agent-pill-constructor")).includes("Constructor"));
  assert.ok(texts(find(protoTree, "agent-pill-__proto__")).includes("__proto__"));
  assert.ok(texts(find(protoTree, "agent-pill-toString")).includes("ToString"));
  // The icon table is an object literal like any other, so a legal `constructor`
  // reaches Object.prototype's inherited members through a bare subscript and is
  // told to load an SVG named after a function. Only an own-key lookup sends it
  // down the same unknown-client path a genuinely unknown id takes, so the dot
  // it already falls back to is what still renders.
  assert.deepEqual(texts(find(protoTree, "agent-icon-constructor")), [],
    "a legal constructor id gets the unknown-client dot, not an inherited-key icon path");
  assert.deepEqual(texts(find(protoTree, "agent-icon-toString")), [],
    "a legal toString id gets the unknown-client dot too");

  protoO.selectedAgent = "constructor";
  const protoFiltered = protoO.render(m.cx);
  assert.notEqual(find(protoFiltered, "req-row-1"), null);
  assert.ok(texts(find(protoFiltered, "clear-filter")).includes("Constructor"));
});

test("account pills stay text-only without dots or icons, favor models on custom relays, and surface privacy-safe hover cards", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 246, height: 600 }, masked: true });
  o.agents = [
    { id: "codex", color: "#5e95d7" },
    { id: "alma", color: "#849e4a" },
    { id: "magpie", color: "#00a6b0" },
  ];
  o.accounts = [
    { key: "codex", provider: "codex", icon: "codex-color", name: "ChatGPT", who: "user@example.invalid", plan: "plus", kind: "oauth", model: "codex/gpt-6.1-sol" },
  ];
  o.quotas = {
    codex: {
      provider: "codex",
      name: "ChatGPT",
      accounts: [{ key: "user@example.invalid", user: "user@example.invalid", plan: "plus", left: 82, windows: [] }],
    },
  };
  o.routes.set(1, {
    id: 1,
    agent: "codex",
    model: "codex/gpt-6.1-sol",
    done: false,
    tries: [{ id: "codex", name: "ChatGPT", done: false }],
  });

  // Narrow W=246: clean text-only pill fits both ChatGPT and gpt-6.1-sol without icon, dot, or overlapping OS tooltip
  const narrowTree = o.render(m.cx);
  const narrowPill = find(narrowTree, "acct-pill-codex");
  assert.equal(find(narrowTree, "acct-dot-codex"), null);
  assert.equal(find(narrowTree, "acct-icon-codex"), null);
  assert.deepEqual(texts(narrowPill), ["ChatGPT", "gpt-6.1-sol"]);
  assert.equal(narrowPill.__node.args.tooltip, undefined, "right pill relies exclusively on #acct-hover-card with no duplicate native tooltip");
  assert.equal(find(narrowTree, "agent-pill-codex").__node.args.tooltip, undefined, "left pill relies exclusively on #agent-hover-card with no duplicate native tooltip");
  assert.equal(find(narrowTree, "acct-hover-card"), null);
  assert.equal(find(narrowTree, "agent-hover-card"), null);

  // Hovering agent-pill-codex mounts #agent-hover-card cleanly
  o.configReady = true;
  o.hoveredAgent = "codex";
  const hoverAgentTree = o.render(m.cx);
  const agentCardTxt = texts(find(hoverAgentTree, "agent-hover-card")).join(" ");
  assert.match(agentCardTxt, /Codex/);
  assert.match(agentCardTxt, /Active/);
  assert.match(agentCardTxt, /ChatGPT · codex\/gpt-6\.1-sol/);
  assert.match(agentCardTxt, /1 active/);
  assert.match(agentCardTxt, /Click pill to filter/);
  assert.doesNotMatch(agentCardTxt, /Right-click to switch/);
  assert.ok(agentCardTxt.includes("mods/routing/icons/codex-color.png"));

  // Hovering acct-pill-codex takes priority over agent-hover-card and shows masked account placeholder
  o.hoveredAcct = "codex";
  const hoverMaskedTree = o.render(m.cx);
  assert.equal(find(hoverMaskedTree, "agent-hover-card"), null);
  const cardMaskedTxt = texts(find(hoverMaskedTree, "acct-hover-card")).join(" ");
  assert.match(cardMaskedTxt, /ChatGPT/);
  assert.match(cardMaskedTxt, /codex/);
  assert.doesNotMatch(cardMaskedTxt, /Plus/, "masked hover card hides plan tier");
  assert.match(cardMaskedTxt, /OAuth/);
  assert.match(cardMaskedTxt, /codex\/gpt-6\.1-sol/);
  assert.match(cardMaskedTxt, /Hidden \(Masked\)/);
  assert.match(cardMaskedTxt, /1 active/);
  assert.match(cardMaskedTxt, /82% left/);
  assert.ok(cardMaskedTxt.includes("mods/routing/icons/codex-color.png"));
  assert.equal(cardMaskedTxt.includes("@"), false, "masked hover card never exposes email addresses");
  o.hoveredAgent = null;

  // Unmasked reveals account identity (`who`) and plan tier in #acct-hover-card
  o.masked = false;
  const hoverShownTree = o.render(m.cx);
  assert.equal(find(hoverShownTree, "acct-pill-codex").__node.args.tooltip, undefined);
  const cardShownTxt = texts(find(hoverShownTree, "acct-hover-card")).join(" ");
  assert.ok(cardShownTxt.includes("user@example.invalid"));
  assert.ok(cardShownTxt.includes("Plus"), "unmasked hover card reveals plan tier");
  assert.equal(cardShownTxt.includes("Hidden (Masked)"), false);

  // Higher-priority popovers hide #acct-hover-card cleanly
  o.hoveredQuotaProv = "codex";
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null);
  o.hoveredQuotaProv = null;
  o.gatewayMenuOpen = true;
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null);
  o.gatewayMenuOpen = false;
  o.hoveredAcct = null;
  o.masked = true;

  // gpt-6.2-astra and ChatGPT at W=246: calibrated pillTextW + water-filling fair share + native GPUI .truncate()
  // keeps ChatGPT untruncated even when writable CLI controls widen Codex to 76px, and omits max_w on the flex_1 model
  // child so no trailing dead space is left on the right edge.
  o.accounts = [
    { key: "codex", provider: "codex", icon: "codex-color", name: "ChatGPT", who: "user@example.invalid", model: "codex/gpt-6.2-astra" },
  ];
  o.configReady = false;
  assert.deepEqual(texts(find(o.render(m.cx), "acct-pill-codex")), ["ChatGPT", "gpt-6.2-astra"]);
  o.configReady = true;
  const narrowAstraTree = o.render(m.cx);
  const narrowAstraPill = find(narrowAstraTree, "acct-pill-codex");
  assert.deepEqual(texts(narrowAstraPill), ["ChatGPT", "gpt-6.2-astra"]);
  const astraSpec = o.geometry().acctLayout.rows[0];
  assert.ok(astraSpec.rowNameMax >= astraSpec.pillNameW, `W=246 preserves full ChatGPT budget (${astraSpec.rowNameMax} >= ${astraSpec.pillNameW})`);
  const [astraNameNode, , astraModelNode] = narrowAstraPill.__node.kids.map((k) => k.__node);
  assert.equal(astraNameNode.methods.has("truncate"), true, "seat name child uses native GPUI .truncate()");
  assert.equal(astraNameNode.args.min_w, 0);
  assert.equal(astraNameNode.args.max_w, astraSpec.rowNameMax);
  assert.equal(astraModelNode.methods.has("truncate"), true, "model child uses native GPUI .truncate()");
  assert.equal(astraModelNode.args.min_w, 0);
  assert.equal(astraModelNode.methods.has("max_w"), false, "flex_1 model child omits max_w so it fills to the right padding");

  // The model child must keep real pixels after the name cap: rowNameMax is
  // already budgeted against rowInnerW (divider included), so the rendered
  // name cap must equal the spec and leave positive model room without
  // subtracting DIVIDER_W again. The model holds at least its own pillTextW
  // budget whenever name+model both fit.
  const astraLayout = o.geometry().acctLayout;
  assert.equal(astraNameNode.args.max_w, astraSpec.rowNameMax, "rendered name cap equals the spec budget");
  const astraInnerW = astraLayout.acctW - astraLayout.BORDER - astraLayout.PAD_X * 2 - astraLayout.DIVIDER_W;
  assert.ok(astraInnerW - astraSpec.rowNameMax > 0,
    `name cap leaves positive model room at W=246 (${astraInnerW} - ${astraSpec.rowNameMax} > 0)`);
  assert.equal(astraModelNode.methods.has("flex_1"), true, "model child stays flex_1 so it fills the remaining room");
  if (astraSpec.pillNameW + astraSpec.pillModelW <= astraInnerW) {
    assert.ok(astraSpec.rowModelMax >= astraSpec.pillModelW,
      `fitting model keeps at least its pillTextW budget (${astraSpec.rowModelMax} >= ${astraSpec.pillModelW})`);
  }

  // Ultra-narrow W=216: water-filling splits rowInnerW fairly so neither side starves the other
  o.size = { width: 216, height: 600 };
  const ultraSpec = o.geometry().acctLayout.rows[0];
  assert.ok(Math.abs(ultraSpec.rowNameMax - ultraSpec.rowModelMax) <= 1,
    `W=216 splits budget evenly (${ultraSpec.rowNameMax} vs ${ultraSpec.rowModelMax})`);
  o.size = { width: 246, height: 600 };

  // Multiple seats on stage remain distinguishable
  o.accounts = [
    { key: "codex-a", provider: "codex", icon: "codex-color", name: "Work GPT", who: "work@example.invalid", model: "codex/gpt-6.1-sol" },
    { key: "codex-b", provider: "codex", icon: "codex-color", name: "Home GPT", who: "home@example.invalid", model: "codex/gpt-6.1-sol" },
  ];
  const dupTree = o.render(m.cx);
  const dupA = texts(find(dupTree, "acct-pill-codex-a"));
  const dupB = texts(find(dupTree, "acct-pill-codex-b"));
  assert.equal(dupA.at(-1), "gpt-6.1-sol");
  assert.equal(dupB.at(-1), "gpt-6.1-sol");
  assert.ok(dupA[0].startsWith("Work"), `Expected Work prefix to stay visible, got ${JSON.stringify(dupA)}`);
  assert.ok(dupB[0].startsWith("Home"), `Expected Home prefix to stay visible, got ${JSON.stringify(dupB)}`);

  // Custom long relay preserves full model budget while capping the long relay name via GPUI .truncate()
  o.accounts = [
    { key: "myrelay", name: "MyLongRelaySite", who: "", model: "gpt-6.1-sol" },
  ];
  const relayTree = o.render(m.cx);
  assert.equal(find(relayTree, "acct-icon-myrelay"), null);
  assert.equal(find(relayTree, "acct-dot-myrelay"), null);
  const relayPill = find(relayTree, "acct-pill-myrelay");
  assert.deepEqual(texts(relayPill), ["MyLongRelaySite", "gpt-6.1-sol"]);
  const relaySpec = o.geometry().acctLayout.rows[0];
  assert.equal(relaySpec.rowModelMax, relaySpec.pillModelW, "short model keeps full budget");
  assert.ok(relaySpec.rowNameMax < relaySpec.pillNameW && relaySpec.rowNameMax >= 40,
    `long relay name caps cleanly at ${relaySpec.rowNameMax}px (< ${relaySpec.pillNameW}px) for CoreText .truncate()`);
  assert.equal(relayPill.__node.kids[0].__node.args.max_w, relaySpec.rowNameMax);
  assert.equal(relayPill.__node.kids[0].__node.methods.has("truncate"), true);

  // Counter-example: 24 'W' name + short 'o1' model at W=400 (76px left column).
  // The name cap may never over-consume the inner width, or the flex_1 model
  // starves to ~0px while the over-wide name still claims the full cap.
  o.accounts = [{ key: "wide", name: "W".repeat(24), who: "u@example.invalid", model: "o1" }];
  o.size = { width: 400, height: 600 };
  o.render(m.cx);
  const wideSpec = o.geometry().acctLayout.rows[0];
  const wideLayout = o.geometry().acctLayout;
  const wideInnerW = wideLayout.acctW - wideLayout.BORDER - wideLayout.PAD_X * 2 - wideLayout.DIVIDER_W;
  assert.ok(wideSpec.rowNameMax <= wideInnerW - wideSpec.pillModelW,
    `name cap stays within the model reserve (${wideSpec.rowNameMax} <= ${wideInnerW - wideSpec.pillModelW})`);
  assert.ok(wideSpec.rowNameMax + wideSpec.rowModelMax <= wideInnerW,
    `name + model budgets fit rowInnerW (${wideSpec.rowNameMax} + ${wideSpec.rowModelMax} <= ${wideInnerW})`);
  const widePill = find(o.render(m.cx), "acct-pill-wide");
  const wideNameMax = widePill.__node.kids[0].__node.args.max_w;
  assert.equal(wideNameMax, wideSpec.rowNameMax, "rendered name cap equals the spec budget (no min() masking)");
  const wideModelRoom = wideInnerW - wideNameMax;
  assert.ok(wideModelRoom >= wideSpec.pillModelW,
    `flex_1 model keeps at least its pillTextW budget, never 0px (${wideModelRoom}px >= ${wideSpec.pillModelW}px)`);
  assert.ok(wideSpec.rowModelMax >= wideSpec.pillModelW,
    `short model keeps its full pillTextW budget (${wideSpec.rowModelMax} >= ${wideSpec.pillModelW})`);
});

test("two-line request rows render route badge on line 1, live telemetry phases on active line 2, and compact metrics on done rows", async () => {
  const realNow = Date.now;
  const FIXED_NOW = Date.parse("2026-11-27T10:15:30.400Z");
  const fmtClock = (ms) => {
    const d = new Date(ms);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  };
  Date.now = () => FIXED_NOW;
  try {
    const m = await loadMod();
    const o = m.make({ loaded: true, offline: "", size: { width: 320, height: 600 } });
    const t1 = fmtClock(FIXED_NOW - 5400);
    const t2 = fmtClock(FIXED_NOW - 18400);
    const t3 = fmtClock(FIXED_NOW - 31400);
    const t4 = fmtClock(FIXED_NOW - 60000);
    const t5 = fmtClock(FIXED_NOW - 2500);
    o.agents = [
      { id: "codex", color: "#5e95d7" },
      { id: "agy", color: "#00a6b0" },
    ];
    o.accounts = [
      { key: "codex", name: "Codex", model: "gpt-6.2-sol" },
      { key: "antigravity", name: "Antigravity", model: "Orchestrator (Neon)" },
    ];
    // 1. Active Waiting
    o.routes.set(1, {
      id: 1,
      agent: "codex",
      model: "codex/gpt-6.2-sol",
      served: "codex/gpt-6.2-sol",
      time: new Date(FIXED_NOW - 5400).toISOString(),
      done: false,
      prompt: { tokens: 146304 },
      tries: [{ id: "codex", name: "Codex", done: false }],
    });
    // 2. Active Thinking
    o.routes.set(2, {
      id: 2,
      agent: "codex",
      model: "codex/gpt-6.2-sol",
      served: "codex/gpt-6.2-sol",
      time: new Date(FIXED_NOW - 18400).toISOString(),
      done: false,
      firstReasoning: 1200,
      prompt: { tokens: 146304 },
      tries: [{ id: "codex", name: "Codex", done: false }],
    });
    // 3. Active Streaming
    o.routes.set(3, {
      id: 3,
      agent: "codex",
      model: "codex/gpt-6.2-sol",
      served: "codex/gpt-6.2-sol",
      time: new Date(FIXED_NOW - 31400).toISOString(),
      done: false,
      firstReasoning: 800,
      firstText: 3200,
      estTok: 4063,
      bytes: 557988,
      prompt: { tokens: 146304 },
      tries: [{ id: "codex", name: "Codex", done: false }],
    });
    // 4. Done with compact tok stat + group · model badge
    o.routes.set(4, {
      id: 4,
      agent: "agy",
      group: { ref: "agy" },
      model: "Orchestrator (Neon)",
      served: "Orchestrator (Neon)",
      time: new Date(FIXED_NOW - 60000).toISOString(),
      done: true,
      status: 200,
      tokens: 417000,
      in: 2000,
      out: 344,
      ms: 6500,
      usage: [{ in: 0, cache_read: 416656 }],
      tries: [{ id: "antigravity", name: "Antigravity", status: 200, done: true }],
    });
    // 5. Active, no route badge: timestamp still owns the end of line 1.
    o.routes.set(5, {
      id: 5,
      agent: "pig",
      model: "codex/gpt-6.2-sol",
      served: "codex/gpt-6.2-sol",
      time: new Date(FIXED_NOW - 2500).toISOString(),
      done: false,
      prompt: { tokens: 146304 },
      tries: [{ id: "codex", name: "Codex", done: false }],
    });

    const tree = o.render(m.cx);
    const row1 = texts(find(tree, "req-row-1"));
    assert.deepEqual(row1, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t1, "Waiting", "· 146k in", "5s"]);

    const row2 = texts(find(tree, "req-row-2"));
    assert.deepEqual(row2, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t2, "Thinking", "· 146k in", "18s"]);

    const row3 = texts(find(tree, "req-row-3"));
    assert.deepEqual(row3, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t3, "Streaming", "· 146k in · ~4.1k out", "31s"]);

    const row4 = texts(find(tree, "req-row-4"));
    assert.deepEqual(row4.slice(0, 6), ["mods/routing/icons/antigravity-color.png", "Agy", "→", "Antigravity", "agy · Orchestrator (Neon)", t4]);
    assert.equal(row4[6], "417k tok · 6.5s · 53 tok/s · 100% cached");

    const row5 = texts(find(tree, "req-row-5"));
    assert.deepEqual(row5, ["mods/routing/icons/pig.png", "Pig", "→", "Codex", "gpt-6.2-sol", t5, "Waiting", "· 146k in", "2s"],
      "model-only badge row keeps the timestamp as the last item on line 1");

    // Narrow width (W=246): read the row's first and second line subtrees
    // directly — the timestamp must sit inside line 1, phase/elapsed inside
    // line 2 — and assert concrete rendered fields, meaningful truncated
    // prefixes, no ellipses, and the timestamp width budget against the
    // actual fixed chrome (61px with a badge, 48px without).
    o.size = { width: 246, height: 600 };
    const rowInnerW = (o.geometry().W + 14) - 4;
    const narrowTree = o.render(m.cx);
    const line1of = (id) => texts(find(narrowTree, `req-row-${id}`).__node.kids[0]);
    const line2of = (id) => texts(find(narrowTree, `req-row-${id}`).__node.kids[1]);
    const narrowRow1 = [...line1of(1), ...line2of(1)];
    const narrowRow2 = [...line1of(2), ...line2of(2)];
    const narrowRow3 = [...line1of(3), ...line2of(3)];
    const narrowRow4 = [...line1of(4), ...line2of(4)];
    const narrowRow5 = [...line1of(5), ...line2of(5)];

    assert.deepEqual(narrowRow1, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t1, "Waiting", "· 146k in", "5s"]);
    assert.deepEqual(narrowRow2, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t2, "Thinking", "· 146k in", "18s"]);
    assert.deepEqual(narrowRow3, ["mods/routing/icons/codex-color.png", "Codex", "→", "Codex", "gpt-6.2-sol", t3, "Streaming", "· 146k in · ~4.1k out", "31s"],
      "the streaming row's output-token text survives verbatim at W=246");

    assert.equal(narrowRow4[0], "mods/routing/icons/antigravity-color.png");
    assert.equal(narrowRow4[1], "Agy");
    assert.equal(narrowRow4[2], "→");
    assert.equal(narrowRow4[3], "Antigravity", "short enough provider name stays untruncated on line 1");
    assert.ok(narrowRow4[4].startsWith("agy · Orche") && narrowRow4[4].endsWith("\u2026")
      && "agy · Orchestrator (Neon)".startsWith(narrowRow4[4].slice(0, -1)),
      `expected meaningful ellipsis-truncated prefix of badge at W=246, got ${narrowRow4[4]}`);
    assert.equal(narrowRow4[5], t4, "timestamp stays present at index 5 on line 1");
    assert.equal(narrowRow4[6], "417k tok · 6.5s · 53 tok/s · 100% cached");

    assert.deepEqual(narrowRow5, ["mods/routing/icons/pig.png", "Pig", "→", "Codex", "gpt-6.2-sol", t5, "Waiting", "· 146k in", "2s"],
      "model-only badge row keeps the timestamp as the last item on line 1 at W=246");

    // Row shape per line subtree: line 1 = [icon, agent, "→", acct, badge, time]
    // with a badge, [icon, agent, "→", acct, time] without one;
    // line 2 = active [phase, meta, elapsed] / done [stat, ...].
    const rowsById = [
      [1, t1, "Waiting", "5s"],
      [2, t2, "Thinking", "18s"],
      [3, t3, "Streaming", "31s"],
      [5, t5, "Waiting", "2s"],
    ];
    for (const [id, ts, phase, elapsed] of rowsById) {
      const l1 = line1of(id), l2 = line2of(id);
      assert.ok(l1.includes(ts), `row ${id}: timestamp ${ts} sits inside the line-1 subtree`);
      assert.ok(!l2.includes(ts), `row ${id}: timestamp does not leak into line 2`);
      assert.ok(l2.includes(phase), `row ${id}: phase ${phase} sits inside the line-2 subtree`);
      assert.ok(l2.includes(elapsed), `row ${id}: elapsed ${elapsed} sits inside the line-2 subtree`);
      assert.ok(!l1.includes(phase) && !l1.includes(elapsed), `row ${id}: phase/elapsed stay out of line 1`);
    }
    {
      const l1 = line1of(4), l2 = line2of(4);
      assert.ok(l1.includes(t4), `row 4: timestamp ${t4} sits inside the line-1 subtree`);
      assert.ok(!l2.includes(t4), "row 4: timestamp does not leak into line 2");
      assert.ok(l2.includes("417k tok · 6.5s · 53 tok/s · 100% cached"),
        "row 4: done-row stat with duration sits inside the line-2 subtree");
    }

    for (const [id, l1, rt] of [[1, line1of(1), narrowRow1], [2, line1of(2), narrowRow2], [3, line1of(3), narrowRow3], [4, line1of(4), narrowRow4], [5, line1of(5), narrowRow5]]) {
      assert.ok(!rt.some((s) => s.includes("...")), `row ${id} never uses ASCII triple-dot ellipses at W=246`);
      const hasBadge = l1.length === 6;
      assert.equal(l1.length, hasBadge ? 6 : 5, `row ${id} line 1 shape matches its badge presence`);
      const timeIdx = l1.length - 1;
      const badgeIdx = hasBadge ? 4 : -1;
      // Fixed chrome measured off the row's flex children: icon 13 + arrow 10
      // + spacer min 2 + dot 5 + gaps (6×3=18, or 7×3=21 once the badge joins)
      // + badge shell (px 8 + border 2 = 10) = 48px, or 61px with a badge.
      const fixedChrome = hasBadge ? 61 : 48;
      const line1Used = fixedChrome + o.estTextW(l1[timeIdx], 10, false) +
        o.estTextW(l1[1], 11.5, true) + o.estTextW(l1[3], 11, true) +
        (hasBadge ? o.estTextW(l1[badgeIdx], 9.5, false) : 0);
      assert.ok(line1Used <= rowInnerW, `row ${id} line 1 width (${line1Used}px) fits within container (${rowInnerW}px) so timestamp is never clipped`);
    }
  } finally {
    Date.now = realNow;
  }
});

test("request row line 1 model badge fits common model names untruncated at narrow widths and exposes full tooltip when truncated", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 246, height: 600 } });
  const rowInnerW = (o.geometry().W + 14) - 4;
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "codex", provider: "codex", name: "ChatGPT", model: "codex/gpt-6.2-astra" }];
  const t = "2026-11-30T07:13:49.000Z";
  const samples = [
    { id: 1, model: "gpt-6.2-astra", expectFull: true },
    { id: 2, model: "gpt-5.4-codex", expectFull: true },
    { id: 3, model: "gemini-2.5-pro", expectFull: true },
    { id: 4, model: "claude-sonnet-4-5-20250929", expectFull: false },
  ];
  for (const s of samples) {
    o.routes.set(s.id, {
      id: s.id,
      agent: "codex",
      model: s.model,
      served: s.model,
      time: t,
      done: true,
      status: 200,
      tokens: 180000,
      ms: 6600,
      tries: [{ id: "codex", name: "ChatGPT", done: true, status: 200 }],
    });
  }
  const tree = o.render(m.cx);
  for (const s of samples) {
    const l1Node = find(tree, `req-row-${s.id}`).__node.kids[0];
    const l1 = texts(l1Node);
    assert.equal(l1[1], "Codex");
    assert.equal(l1[3], "ChatGPT");
    if (s.expectFull) {
      assert.equal(l1[4], s.model, `${s.model} fits untruncated on narrow line 1`);
    } else {
      assert.ok(l1[4].length < s.model.length && l1[4].endsWith("\u2026") && s.model.startsWith(l1[4].slice(0, -1)));
      const badgeEl = l1Node.__node.kids.find((k) => texts(k).includes(l1[4]));
      assert.equal(badgeEl?.__node?.args?.tooltip, s.model, "truncated badge carries full model name in tooltip");
    }
    const line1Used = 61 + o.estTextW(l1[5], 10, false) + o.estTextW(l1[1], 11.5, true) + o.estTextW(l1[3], 11, true) + o.estTextW(l1[4], 9.5, false);
    assert.ok(line1Used <= rowInnerW, `row ${s.id} fits within ${rowInnerW}px (used ${line1Used}px)`);
  }
});

test("rgba clamps non-finite and out-of-range alpha into a valid two-digit hex channel", async () => {
  // rgba() is a module-local function, so it is exercised through the exact
  // source slice the mod itself ships (the same lines the harness loads).
  const src = fs.readFileSync(path.join(ROOT, "mods/routing/utils.js"), "utf8");
  const lruStart = src.indexOf("export class LruMap ");
  const lruEnd = src.indexOf("export class VersionedMap ", lruStart);
  const start = src.indexOf("export const rgba = ");
  const end = src.indexOf("};", start) + 2;
  assert.ok(lruStart >= 0 && lruEnd > lruStart && start >= 0 && end > start, "utils.js still defines LruMap and rgba");
  const rgba = new Function(`${src.slice(lruStart, lruEnd).replace(/^export /, "")}\n${src.slice(start, end).replace(/^export /, "")}; return rgba;`)();

  for (const a of [NaN, Infinity, -Infinity]) {
    assert.equal(rgba("#d97757", a), "#d9775700", `non-finite alpha ${a} clamps to 00`);
  }
  assert.equal(rgba("#d97757", -0.4), "#d9775700", "alpha below 0 clamps to 00");
  assert.equal(rgba("#d97757", 2.5), "#d97757ff", "alpha above 1 clamps to ff");
  assert.equal(rgba("#d97757", 0), "#d9775700");
  assert.equal(rgba("#d97757", 1), "#d97757ff");
  assert.equal(rgba("#d97757", 0.5), "#d9775780", "in-range alpha keeps the old rounding");
  for (const a of [0.14, 0.24, 0.48, 0.88, 0.95]) {
    assert.match(rgba("#00a6b0", a), /^#00a6b0[0-9a-f]{2}$/, "every output stays an 8-digit hex color");
  }
});

test("estTextW memoizes while matching the pre-optimization widths exactly, fitText truncates identically", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });

  // The per-codepoint semantic the regex loop had before the charCodeAt
  // rewrite: same calibration coefficients, code points counted once.
  const refEstW = (s, px, bold = false) => {
    let w = 0;
    for (const ch of String(s || "")) {
      const c = ch.charCodeAt(0);
      if (c > 255) w += px * 1.00;
      else if (/[mw]/.test(ch)) w += px * 0.80;
      else if (/[MWGOQD]/.test(ch)) w += px * 0.78;
      else if (/[A-Z]/.test(ch)) w += px * 0.67;
      else if (/[0-9]/.test(ch)) w += px * 0.56;
      else if (ch === "-") w += px * 0.38;
      else if (/[iIl.,:;|!()[\] tfrj]/.test(ch)) w += px * 0.33;
      else if (ch === "%") w += px * 0.78;
      else w += px * 0.53;
    }
    if (bold) w *= 1.04;
    return w > 0 ? Math.ceil(w) + 1 : 0;
  };

  // Every single character settles in exactly the same bucket as the old regexes
  const allChars = Array.from({ length: 0x2ff }, (_, i) => String.fromCharCode(i)).join("");
  assert.equal(o.estTextW(allChars, 11, false), refEstW(allChars, 11, false), "ASCII/Latin-1 bucket equivalence");
  assert.equal(o.estTextW(allChars, 9.5, true), refEstW(allChars, 9.5, true), "bold bucket equivalence");

  // Mixed scripts: wide CJK and astral code points counted once, ASCII narrow/wide letters
  for (const s of ["中文宽度测试", "Orchestrator (Neon)", "qwen/qwen-3-32b", "StepFun (China)", "gpt-6.2-sol", "100%", "MWmw", "a😀b", "codex/gpt-6.2",
    // a lone high surrogate is its own wide code unit and must not swallow
    // the ASCII letter after it (for..of yields replacement semantics)
    "\uD800A"]) {
    for (const [px, bold] of [[11, true], [9.5, false], [10, false]]) {
      assert.equal(o.estTextW(s, px, bold), refEstW(s, px, bold), `width of ${JSON.stringify(s)} matches`);
    }
  }
  assert.equal(o.estTextW("中文", 11), 23, "two wide glyphs: 2×11×1.00 ceil + 1");
  assert.equal(o.estTextW("MW", 11), 19, "MW at 0.78px each");
  assert.equal(o.estTextW("100%", 10), 26, "digits at 0.56, percent at 0.78");
  assert.equal(o.estTextW("", 11), 0, "empty string is zero-width");

  // Memoization: a repeated call is a cache hit returning the identical value
  const before = o._estWCache.size;
  assert.ok(before > 0, "estW cache holds the measurements above");
  assert.equal(o.estTextW("中文宽度测试", 11, true), refEstW("中文宽度测试", 11, true));
  assert.equal(o._estWCache.size, before, "cache hit does not grow the memo table");
  const freshKeyHits = o._estWCache.size;
  o.estTextW("never-seen-string", 11, false);
  assert.equal(o._estWCache.size, freshKeyHits + 1, "a miss stores exactly one new entry");

  // fitText: truncated strings append ellipsis when space permits, never exceed budget, cache repeats identically
  const budget = 45;
  const cut = o.fitText("StepFun (China)", 11, budget, true);
  assert.ok(cut.endsWith("\u2026") && "StepFun (China)".startsWith(cut.slice(0, -1)) && cut.length < "StepFun (China)".length);
  assert.ok(o.estTextW(cut, 11, true) <= budget, "truncated prefix fits inside the budget");
  assert.equal(o.fitText("StepFun (China)", 11, budget, true), cut, "cached truncation repeats identically");
  assert.equal(o.fitText("short", 11, 500), "short", "a fitting string passes through whole");
  assert.equal(o.fitText("anything", 11, 0), "", "zero budget truncates to empty");
  // When budget cannot fit 1 char + ellipsis, falls back without bare ellipsis
  const tiny = o.fitText("OpenCode", 11, 14, true);
  assert.ok(!tiny.includes("\u2026") && "OpenCode".startsWith(tiny) && o.estTextW(tiny, 11, true) <= 14);

  // Across an integer boundary in either order: estTextW is always an
  // integer, so a fractional budget of W - 0.2 truncates exactly like
  // floor(W) - 1 — never like W. With a rounded cache key the first call's
  // answer would be served to the second budget, in both directions.
  // (A fresh instance per order: the wrong-key entries would poison the
  // cache between the two sequences.)
  const probe = () => {
    const probeInstance = m.make({ loaded: true, offline: "" });
    const probeW = probeInstance.estTextW("abcdefgh", 11, false);
    assert.ok(Number.isInteger(probeW) && probeW > 0, "estTextW only ever answers positive integers");
    return { inst: probeInstance, s: "abcdefgh", W: probeW };
  };
  for (const order of ["int-then-frac", "frac-then-int"]) {
    const { inst, s, W } = probe();
    const calls = order === "int-then-frac"
      ? [inst.fitText(s, 11, W, false), inst.fitText(s, 11, W - 0.2, false)]
      : [inst.fitText(s, 11, W - 0.2, false), inst.fitText(s, 11, W, false)];
    const [full, trimmed] = order === "int-then-frac" ? calls : [calls[1], calls[0]];
    assert.equal(full, s, `${order}: budget ${W} fits the whole string`);
    assert.notEqual(trimmed, s, `${order}: budget ${W - 0.2} truncates — estTextW only answers integers, so a width of ${W} never fits under ${W - 0.2}`);
    assert.ok(trimmed.endsWith("\u2026") && trimmed.length < s.length && s.startsWith(trimmed.slice(0, -1)), `${order}: the truncation is a real prefix with ellipsis`);
    assert.ok(inst.estTextW(trimmed, 11, false) <= W - 0.2, `${order}: the truncated prefix fits inside its own fractional budget`);
  }
});

test("stream renders active wires through cached curves and spends one filament fill per spark", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  o.agents = [
    { id: "claude", color: "#d97757" },
    { id: "codex", color: "#5e95d7" },
    { id: "pi", color: "#849e4a" },
    { id: "pig", color: "#00a6b0" },
  ];
  o.accounts = [
    { key: "anthropic", name: "Anthropic", model: "claude-sonnet-4" },
    { key: "openai", name: "OpenAI", model: "gpt-6.2-sol" },
    { key: "anyrouter", name: "AnyRouter", model: "claude-fable-5-2" },
    { key: "devin", name: "Devin", model: "swe-2" },
  ];
  // pig -> anthropic is deliberately CROSSED (agent row 3, account row 0):
  // a same-row wire is drawn as one straight line_to, but a cross-line wire
  // exercises the cubic-bezier branch of makeCurve, which is what the cold /
  // hot frame geometry assertions below need.
  const pairs = [["claude", "anthropic"], ["codex", "openai"], ["pi", "anyrouter"], ["pig", "anthropic"]];
  // estTok puts every wire in the streaming stage: three sparks each, so the
  // per-frame build counts below are the full-spark ones.
  pairs.forEach(([a, k], i) => o.routes.set(i + 1, {
    id: i + 1,
    agent: a,
    model: "m",
    done: false,
    estTok: 100,
    tries: [{ id: k, name: k, done: false }],
  }));

  // These wires are long enough for a full filament travel: poly.L is 254px,
  // far past the 12px floor a spark needs.
  for (const [a, k] of pairs) {
    const c = o.curveBetween(o.agentIndex(a), o.acctIndex(k));
    assert.ok(o.flat([c.seg]).L > 12, "fixture wires are long enough to carry spark filaments");
  }

  const realNow = Date.now;
  // the cross-line wire's two static pieces: the glow at width 3.0 and the
  // core at width 1.0, both full curves from the agent port (x0, y0) to the
  // account dot (x3, y3) with y0 !== y3 — the cubic-bezier branch.
  const crossC = o.curveBetween(o.agentIndex("pig"), o.acctIndex("anthropic"));
  assert.notEqual(crossC, null, "the crossed pair has a curve");
  assert.notEqual(crossC.y0, crossC.y3, "the crossed pair's endpoints are on different rows");
  const staticWidths = [3.0, 1.0];
  // static pieces of the crossed wire in a window of the PathBuilder log:
  // same start, same end, one of the static widths, and more than a bare
  // move+line (the cubic carries two control points)
  const crossStatics = (from, to) => m.paths.slice(from, to).filter((p) =>
    staticWidths.includes(p.width) &&
    p.ops.length >= 2 &&
    p.ops[0][0] === "move_to" &&
    Math.abs(p.ops[0][1] - crossC.x0) < 0.05 &&
    Math.abs(p.ops[0][2] - crossC.y0) < 0.05 &&
    // gpui's cubic_bezier_to takes the END point first and the control
    // points after it, so the endpoint of the last op is always its first
    // coordinate pair, whatever the op kind
    Math.abs(p.ops.at(-1)[1] - crossC.x3) < 0.05 &&
    Math.abs(p.ops.at(-1)[2] - crossC.y3) < 0.05);
  try {
    // Curve/flatten caches: the first render tessellates each wire once,
    // the second render at the same geometry paints fully from cache.
    let flatCalls = 0;
    const origFlat = o.flat.bind(o);
    o.flat = (...a) => { flatCalls++; return origFlat(...a); };
    Date.now = () => 500;
    const mark1 = m.paths.length;
    const tree1 = o.render(m.cx);
    const coldMark = m.paths.length;
    const firstPass = flatCalls;
    const tree2 = o.render(m.cx);
    const hotMark = m.paths.length;
    assert.equal(flatCalls - firstPass, 0, "second render tessellates zero wires: getFlat serves the cache");
    assert.ok(o._flatCache.size > 0 && o._curveCache.size > 0, "polyline and path caches are populated");
    assert.equal(nodeCount(tree2), nodeCount(tree1), "cached paint output is identical to the uncached one");

    // Cold frame: the crossed wire's glow and core were built exactly once
    // each, as real cubics ending at the account dot.
    const coldStatics = crossStatics(mark1, coldMark);
    assert.equal(coldStatics.filter((p) => p.width === 3.0).length, 1, "cold frame builds the crossed glow once");
    assert.equal(coldStatics.filter((p) => p.width === 1.0).length, 1, "cold frame builds the crossed core once");
    for (const p of coldStatics) {
      assert.ok(p.ops.some(([op]) => op === "cubic_bezier_to"), "a cross-line wire is drawn as a cubic, not a line");
    }
    // Hot frame at the same geometry: NOT ONE static piece of the crossed
    // wire is rebuilt — the cache served the exact same curve.
    const hotStatics = crossStatics(coldMark, hotMark);
    assert.equal(hotStatics.length, 0, "hot frame rebuilds no static curve of the crossed wire: makeCurve's cache hit is real");

    // And what paint_path actually received, in both frames, is the same
    // geometry: identical endpoints and widths for both static pieces. The
    // pieces are taken out by their own node ids -- wire-glow-pig-anthropic
    // and wire-core-pig-anthropic -- so the glow's 3.0 and the core's 1.0
    // can never be mixed up or swapped, the way a width-only filter could
    // silently trade one for the other.
    const paintPathOf = (tree, id) => {
      const el = find(tree, id);
      assert.notEqual(el, null, `${id} is drawn`);
      const found = [];
      const seen = new Set();
      const walk = (v) => {
        if (v == null || typeof v !== "object" && typeof v !== "function") return;
        if (Array.isArray(v)) { v.forEach(walk); return; }
        const n = v.__node;
        if (!n || seen.has(n)) return;
        seen.add(n);
        if (n.paintPath?.__path) {
          found.push({ width: n.paintPath.__path.width, ops: n.paintPath.__path.ops.map((o) => [...o]) });
        }
        n.kids.forEach(walk);
      };
      walk(el);
      return found;
    };
    const staticPieces = (tree) => {
      const glow = paintPathOf(tree, "wire-glow-pig-anthropic");
      assert.equal(glow.length, 1, "the glow node carries exactly one paint_path");
      assert.equal(glow[0].width, 3.0, "the glow of the crossed wire is stroked 3.0 wide");
      const core = paintPathOf(tree, "wire-core-pig-anthropic");
      assert.equal(core.length, 1, "the core node carries exactly one paint_path");
      assert.equal(core[0].width, 1.0, "the core of the crossed wire is stroked 1.0 wide");
      return { glow: glow[0], core: core[0] };
    };
    const coldPieces = staticPieces(tree1);
    const hotPieces = staticPieces(tree2);
    for (const [piece, p] of [["glow", coldPieces.glow], ["core", coldPieces.core]]) {
      // the endpoint coordinates themselves, for the record: the wire leaves
      // the pig port at row 3 and lands on the anthropic dot at row 0
      assert.ok(Math.abs(p.ops[0][1] - crossC.x0) < 0.05 && Math.abs(p.ops[0][2] - crossC.y0) < 0.05,
        `the ${piece} starts at the agent's port`);
      assert.ok(Math.abs(p.ops.at(-1)[1] - crossC.x3) < 0.05 && Math.abs(p.ops.at(-1)[2] - crossC.y3) < 0.05,
        `the ${piece} ends at the account's dot`);
      assert.ok(p.ops.some(([op]) => op === "cubic_bezier_to"), `the ${piece} is drawn as a cubic, not a line`);
    }
    assert.deepEqual(hotPieces, coldPieces,
      "hot frame paints the crossed wire's glow and core with endpoints, control points and widths byte-identical to the cold frame");

    for (const [a, k] of pairs) {
      assert.notEqual(find(tree1, `wire-core-${a}-${k}`), null, `${a} -> ${k} stream wire is drawn`);
    }

    // Per-frame path builds are what a frame spends on curves. With the
    // stroked slice fan gone, a hot frame builds nothing but the sparks'
    // single-fill filaments — one per spark in motion, never a stroked piece.
    // The old implementation spent up to seven stroked builds per pulse per
    // wire (a two-segment bloom plus a five-slice taper, doubled for the
    // half-phase pulse on uncrowded stages).
    const hotBuilds = (t) => {
      Date.now = () => t;
      const from = m.paths.length;
      o.render(m.cx);
      return m.paths.slice(from);
    };
    for (const t of [200, 400, 600, 900, 1200]) {
      const builds = hotBuilds(t);
      assert.ok(builds.length > 0, `at t=${t} the live wires draw spark filaments`);
      assert.ok(builds.every((p) => p.fill && p.width === null),
        `at t=${t} every hot build is a filament fill: no stroked piece is rebuilt`);
      assert.ok(builds.length <= 12,
        `at t=${t} at most one filament per spark: ${builds.length} builds for four live wires`);
    }
  } finally {
    Date.now = realNow;
  }
});

test("fmtElapsed stops sub-second ms flicker while fmtMs keeps millisecond precision", async () => {
  const m = await loadMod();
  const o = m.make();
  assert.equal(o.fmtElapsed(0), "<1s");
  assert.equal(o.fmtElapsed(250), "<1s");
  assert.equal(o.fmtElapsed(999), "<1s");
  assert.equal(o.fmtElapsed(5400), "5s");
  assert.equal(o.fmtElapsed(90000), "1.5m");
  assert.equal(o.fmtMs(250), "250ms");
});

test("minimal stage style skips intermediate fly-frame redraws without dropping flow themes", async () => {
  const m = await loadMod({ home: ROOT, store: storage() });
  const timers = [];
  m.cx.timer.every = (ms, fn) => timers.push({ ms, fn });
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  const frameTimer = timers.find((t) => t.ms === 33);
  assert.ok(frameTimer, "registers 33ms (~30 FPS) animation frame timer");

  // Freeze the wall clock so both manual frame callbacks read the same now:
  // a paused process (≥ 4.9s since t0) would otherwise flip the flight
  // fly → held inside the first frame and redraw for the wrong reason.
  const realNow = Date.now;
  const FIXED_NOW = realNow();
  Date.now = () => FIXED_NOW;
  try {
    const now = FIXED_NOW;
    o.agents = [{ id: "codex", color: "#5e95d7" }];
    o.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];
    o.routes.set(1, {
      id: 1,
      agent: "codex",
      done: false,
      time: new Date(now - 5000).toISOString(),
      tries: [{ id: "codex", name: "Codex", done: false }],
    });
    o.flights.set(1, {
      id: 1,
      agent: "codex",
      color: "#5e95d7",
      seat: "codex",
      state: "fly",
      phase: "out",
      tryIndex: 0,
      segs: [[70, 32, 140, 32, 140, 32, 210, 32]],
      ms: 5000,
      t0: now - 100,
      bird: "req",
      birdT0: now - 100,
      awayT0: null,
    });
    o.lastSecTick = now;

    // Minimal skips intermediate fly-frame notify() calls
    o.stageStyle = "minimal";
    const minBefore = m.cx.redraws;
    o.onFrameTick(m.cx);
    assert.equal(m.cx.redraws, minBefore, "minimal skips unnecessary fly redraws");

    // Stream animates at 33ms
    o.stageStyle = "stream";
    const streamBefore = m.cx.redraws;
    o.onFrameTick(m.cx);
    assert.equal(m.cx.redraws, streamBefore + 1, "stream triggers frame redraw while flying");
  } finally {
    Date.now = realNow;
  }
});

test("expanded diagnostic card shows prompt composition, timing waterfall, affinity, and masking while keeping try list last", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];
  o.routes.set(10, {
    id: 10,
    agent: "codex",
    model: "codex/gpt-6.2-sol",
    served: "gpt-6.2-sol",
    effort: "max",
    time: new Date("2026-11-28T08:00:00Z").toISOString(),
    done: true,
    status: 200,
    tokens: 148000,
    in: 400,
    out: 1300,
    ttft: 11200,
    firstReasoning: 700,
    firstText: 11200,
    flow: 2700,
    masking: 380,
    ms: 14280,
    usage: [{ in: 400, cache_read: 146000 }],
    prompt: {
      window: 500000,
      tokens: 146304,
      turns: 66,
      parts: [
        { kind: "system", tokens: 15284 },
        { kind: "results", tokens: 74210 },
        { kind: "chat", tokens: 35278 },
        { kind: "tools", tokens: 10146 },
      ],
    },
    affinity: { kept: true, cacheRead: 132736, why: "turn" },
    masked: { n: 14, kinds: { SECRET: 6, PASSWORD: 1 } },
    tries: [{ id: "codex", name: "Codex", status: 200, ms: 13900, done: true }],
  });
  o.expandedRouteId = 10;

  const row = texts(find(o.render(m.cx), "req-row-10"));
  assert.ok(row.includes("Context"), row.join(" | "));
  assert.ok(row.includes("146k / 500k"), row.join(" | "));
  assert.ok(row.includes("29%"), row.join(" | "));
  assert.ok(row.some((s) => s.includes("66t")), row.join(" | "));
  assert.ok(row.includes("Timing"), row.join(" | "));
  assert.ok(row.includes("14.3s total"), row.join(" | "));
  assert.ok(row.some((s) => s.includes("results 51%")), row.join(" | "));
  assert.ok(row.some((s) => s.includes("Mask 380ms")), row.join(" | "));
  assert.ok(row.some((s) => s.includes("Think 10.5s")), row.join(" | "));
  assert.ok(row.some((s) => s.includes("Stream 2.7s")), row.join(" | "));
  assert.ok(row.includes("Affinity kept (133k)"), row.join(" | "));
  assert.ok(row.includes("14 masked (6 SECRET · 1 PASSWORD)"), row.join(" | "));
  assert.ok(row.includes("effort max"), row.join(" | "));
  assert.deepEqual(row.slice(-3), ["#1", "Codex", "200 · 13.9s"], "tries remain last inside detailBlock");
});

test("semantic error rows and header status filters toggle active/error buckets cleanly", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];
  o.routes.set(1, {
    id: 1, agent: "codex", model: "codex/gpt-6.2-sol", served: "gpt-6.2-sol",
    time: new Date("2026-11-28T08:00:00Z").toISOString(),
    done: false, tries: [{ id: "codex", name: "Codex", done: false }],
  });
  o.routes.set(2, {
    id: 2, agent: "codex", model: "codex/gpt-6.2-sol", served: "gpt-6.2-sol",
    time: new Date("2026-11-28T07:59:00Z").toISOString(),
    done: true, status: 429, tokens: 0, ms: 11700,
    tries: [{ id: "codex", name: "Codex", status: 429, ms: 11700, done: true }],
  });
  o.routes.set(3, {
    id: 3, agent: "codex", model: "codex/gpt-6.2-sol", served: "gpt-6.2-sol",
    time: new Date("2026-11-28T07:58:00Z").toISOString(),
    done: true, status: 200, tokens: 12000, ms: 3200, in: 100, out: 200,
    tries: [{ id: "codex", name: "Codex", status: 200, ms: 3200, done: true }],
  });

  const treeAll = o.render(m.cx);
  assert.ok(texts(find(treeAll, "filter-errors")).includes("1 err"));
  assert.ok(texts(find(treeAll, "filter-active")).includes("1 active"));
  assert.ok(texts(find(treeAll, "req-row-2")).includes("429 Rate Limit · 11.7s"));

  o.statusFilter = "error";
  const treeErr = o.render(m.cx);
  assert.equal(find(treeErr, "req-row-1"), null);
  assert.notEqual(find(treeErr, "req-row-2"), null);
  assert.equal(find(treeErr, "req-row-3"), null);

  o.statusFilter = "active";
  const treeAct = o.render(m.cx);
  assert.notEqual(find(treeAct, "req-row-1"), null);
  assert.equal(find(treeAct, "req-row-2"), null);

  // Without any failed routes, filter-errors chip disappears cleanly
  o.statusFilter = null;
  o.routes.delete(2);
  assert.equal(find(o.render(m.cx), "filter-errors"), null);
});

test("magpie CLI quick-switch menus parse agent status, models, and effort and dispatch CLI commands", async () => {
  const calls = [];
  let mockModel = "codex/gpt-6.2-sol";
  let mockEffort = "max";
  const execMock = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const raw = args.join(" ");
    if (raw.includes("'models' 'codex'") || raw === "models codex") {
      return {
        code: 0,
        stdout: [
          "  Codex",
          "  codex/gpt-6.2-sol       GPT-6.2-Sol  low/medium/high/xhigh/max/ultra",
          "  codex/gpt-6-astra       GPT-6-Astra  low/medium/high/xhigh/max",
          "  codex is shown only the models picked for it: 45 not picked",
          "  Codex: 6 more models in its list, not exposed (not picked): old-model",
        ].join("\n"),
      };
    }
    const effMatch = /magpie 'codex' 'effort' '([^']+)'/.exec(raw);
    if (effMatch) {
      mockEffort = effMatch[1];
      return { code: 0, stdout: "" };
    }
    const modMatch = /magpie 'codex' '([^']+)'/.exec(raw);
    if (modMatch) {
      mockModel = modMatch[1];
      return { code: 0, stdout: "" };
    }
    if (raw.includes("magpie 'codex'") || raw === "codex") {
      const short = mockModel.replace(/^codex\//, "");
      return { code: 0, stdout: `  Codex  ${short}  ·  effort ${mockEffort}  ·  memories ${mockModel}  ~/.codex/config.toml\n` };
    }
    return { code: 0, stdout: "" };
  };

  const m = await loadMod({ home: ROOT, exec: execMock });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 368, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];

  await o.openAgentMenu("codex", 0, m.cx);
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.equal(o.agentMenu.currentEffort, "max");
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6.2-sol", "codex/gpt-6-astra"]);

  const popTree = o.render(m.cx);
  assert.notEqual(find(popTree, "agent-menu-popover"), null);
  assert.notEqual(find(popTree, "effort-medium"), null);
  assert.notEqual(find(popTree, "pick-model-codex/gpt-6-astra"), null);

  await o.setAgentEffort("codex", "medium", m.cx);
  assert.equal(o.agentMenu.currentEffort, "medium");
  await o.setAgentModel("codex", "codex/gpt-6-astra", m.cx);
  assert.equal(o.agentMenu.currentModel, "gpt-6-astra");
  assert.ok(calls.some((c) => c.join(" ").includes("'codex' 'effort' 'medium'")));
  assert.ok(calls.some((c) => c.join(" ").includes("'codex' 'codex/gpt-6-astra'")));

  o.closeMenus(m.cx);
  o.offline = "offline";
  assert.notEqual(find(o.render(m.cx), "gateway-toggle"), null, "gateway switcher stays available while offline");
});

test("gateway menu opens while offline, configError, or Direct URL, syncs narrow offline width, and survives poll() 4s errors", async () => {
  let zoom = 1.25;
  const backoffEntered = deferred();
  const m = await loadMod({
    settings: () => ({ zoom }),
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("/v1/magpie/trace")) throw new Error("curl: (7) connection refused");
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = (ms) => (ms >= 4000 ? (backoffEntered.resolve(), new Promise(() => {})) : Promise.resolve());
  const o = m.make({ configReady: true, offline: "Local trace error: refused", configError: true, _diskConfigCorrupt: true });

  // Offline narrow sidebar updates geometry width from #routing-main on_size_change instead of sticking at 336.
  find(o.render(m.cx), "routing-main").__node.args.on_size_change({ width: 300, height: 500 }, m.cx);
  assert.equal(o.geometry().W, 240);
  find(o.render(m.cx), "gateway-toggle").__node.args.on_click({}, m.cx);
  const offPop = find(o.render(m.cx), "gateway-menu-popover");
  assert.ok(offPop, "gateway menu renders while offline and configError=true");
  assert.equal(offPop.__node.args.w, 220, "clamps width to narrow offline viewport (240 - 20)");
  assert.ok(find(offPop, "gateway-config-warning"));

  // Expand add-gateway form while offline, then let poll() hit an offline error:
  // agentMenu closes, but gatewayMenuOpen + addGatewayOpen remain untouched!
  find(offPop, "open-add-gateway").__node.args.on_click({}, m.cx);
  o._gwHostInput.set_value("my-vps", m.cx);
  o.configError = false;
  o.agentMenu = { agent: "codex", cliAgent: "codex", gen: 1, loading: false, models: [] };
  void o.poll(m.cx);
  await backoffEntered.promise;
  assert.equal(o.agentMenu, null, "poll() offline error closes stale agentMenu");
  assert.equal(o.gatewayMenuOpen, true, "poll() offline error never closes gatewayMenuOpen");
  assert.equal(o.addGatewayOpen, true, "poll() offline error never collapses add-gateway-form");
  assert.equal(o._gwHostInput.value(), "my-vps", "in-progress user input survives poll() retry");

  // Short (220px) & narrow (240px) viewport: add-gateway form scrolls without clipping, and long machine chips truncate.
  const longHost = "node-" + "x".repeat(96);
  Object.assign(o, { panelHeight: 220, hcMachines: [longHost], addGatewayOpen: false });
  const chipNode = find(o.render(m.cx), `quick-add-machine-${longHost}`).__node;
  assert.ok(chipNode.methods.has("truncate") && chipNode.args.max_w === 200, "101-char machine chip truncates inside 220px popover");
  Object.assign(o, { addGatewayOpen: true, addGatewayError: "Invalid Gateway URL" });
  const shortTree = o.render(m.cx);
  const shortPop = find(shortTree, "gateway-menu-popover");
  assert.ok(shortPop.__node.methods.has("overflow_y_scroll") && shortPop.__node.methods.has("overflow_x_hidden") && !shortPop.__node.methods.has("overflow_hidden"));
  assert.equal(find(shortPop, "gateway-menu-list"), null, "hides list when maxH < 260 and add form is open");
  for (const id of ["add-gateway-form", "add-gateway-error", "cancel-add-gateway", "submit-add-gateway"]) {
    assert.notEqual(find(shortPop, id), null, `${id} remains reachable at panelHeight=220`);
  }
  o.close();
});

test("legacy & BOM config.json migrate losslessly, serialize concurrent CAS writes, and protect corrupt config.json (.bak on save)", async () => {
  const bomHome = tmpdir("gw-bom");
  const cfgPath = path.join(bomHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const initialRaw = `\uFEFF${JSON.stringify({ remote: "columbus", mine: true, stageStyle: "stream" })}`;
  fs.writeFileSync(cfgPath, initialRaw, "utf8");
  const casExpected = [];
  let injectConflictOnce = true;
  const mBom = await loadMod({
    home: bomHome,
    exec: async () => ({ code: 0, stdout: "{}" }),
    writeTextFile: async (p, text, expected) => {
      casExpected.push(expected);
      if (injectConflictOnce && expected === initialRaw) {
        injectConflictOnce = false;
        fs.writeFileSync(p, `\uFEFF${JSON.stringify({ remote: "columbus", mine: true, externalKey: 42 })}`, "utf8");
        throw new Error("stale snapshot");
      }
      const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
      assert.equal(cur, expected, "CAS expected matches exact disk bytes including BOM");
      fs.writeFileSync(p, text, "utf8");
      return null;
    },
  });
  const ob = mBom.make({ offline: "" });
  await ob.initTarget(mBom.cx);
  assert.equal(ob.remote, "columbus");
  assert.equal(ob.gateways.length, 2, "materializes Localhost + legacy remote");
  assert.equal(JSON.parse(mBom.store.getItem("routing.gateways")).activeGateway, "remote-columbus", "valid initTarget syncs localStorage backup");
  await ob.selectGateway("local", mBom.cx);
  assert.equal(casExpected[0], initialRaw, "first CAS attempt preserves leading \\uFEFF in expected");
  assert.equal(ob.gateways.length, 2, "switching to Localhost never drops migrated remote entry");
  const savedBom = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(savedBom.activeGateway, "local");
  assert.equal(savedBom.remote, null);
  assert.equal(savedBom.mine, true);
  assert.equal(savedBom.externalKey, 42, "CAS retry merges concurrent external keys");

  const concHome = tmpdir("gw-conc");
  const mConc = await loadMod({ home: concHome, exec: async () => ({ code: 0, stdout: "{}" }) });
  const oc = mConc.make({ configReady: true });
  await Promise.all([
    oc.quickAddMachine("box-a", mConc.cx),
    oc.quickAddMachine("box-b", mConc.cx),
  ]);
  const concDisk = JSON.parse(fs.readFileSync(path.join(concHome, "mods/routing/config.json"), "utf8"));
  assert.equal(concDisk.activeGateway, "remote-box-b");
  assert.deepEqual(concDisk.gateways.map((g) => g.id), ["local", "remote-box-a", "remote-box-b"]);

  const mReload = await loadMod({ home: tmpdir("gw-nocfg-reload"), store: mConc.store, exec: async () => ({ code: 0, stdout: "{}" }) });
  const or = mReload.make();
  await or.initTarget(mReload.cx);
  assert.equal(or.remote, "box-b", "restores gateways from localStorage when config.json is absent");

  const badHome = tmpdir("gw-corrupt");
  const badCfg = path.join(badHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(badCfg), { recursive: true });
  const brokenText = "{ broken: json // user hand-edited";
  fs.writeFileSync(badCfg, brokenText, "utf8");
  const mBad = await loadMod({ home: badHome, exec: async () => ({ code: 0, stdout: "{}" }) });
  const preservedBackup = JSON.stringify({ activeGateway: "remote-kept", gateways: [{ id: "remote-kept", kind: "remote", remote: "kept-box" }] });
  mBad.store.setItem("routing.gateways", preservedBackup);
  const oBad = mBad.make();
  await oBad.initTarget(mBad.cx);
  assert.equal(oBad.configError, true);
  assert.equal(oBad._diskConfigCorrupt, true);
  assert.equal(mBad.store.getItem("routing.gateways"), preservedBackup, "corrupt config.json never overwrites localStorage on initTarget");

  await oBad.selectGateway("local", mBad.cx);
  assert.equal(oBad.configError, false, "memory switch to Localhost clears runtime configError");
  assert.equal(fs.readFileSync(badCfg, "utf8"), brokenText, "selecting Localhost never overwrites corrupt config.json");
  assert.equal(mBad.store.getItem("routing.gateways"), preservedBackup, "selecting Localhost on corrupt disk never wipes localStorage backup");
  assert.equal(fs.existsSync(`${badCfg}.bak`), false);

  await oBad.quickAddMachine("rescue-host", mBad.cx);
  assert.equal(fs.readFileSync(`${badCfg}.bak`, "utf8"), brokenText, "explicit save backs up corrupt config.json to .bak");
  assert.equal(JSON.parse(fs.readFileSync(badCfg, "utf8")).remote, "rescue-host");
  assert.equal(oBad._diskConfigCorrupt, false);

  // Fail-closed gateway validation: broken modern/legacy configs never unlock :3425 CLI, never pollute gateways,
  // never fire curl in poll/refreshAll/fetchQuotas, and allow one-click recovery back to Localhost.
  for (const [label, badObj, expRemote] of [
    ["modern-remote-bad-url", { activeGateway: "r1", gateways: [{ id: "r1", kind: "remote", remote: "columbus", baseUrl: "/" }] }, null],
    ["modern-url-cred", { activeGateway: "u1", gateways: [{ id: "u1", kind: "url", baseUrl: "http://user:secret@10.0.0.8:3425?token=1" }] }, null],
    ["modern-missing-active", { activeGateway: "ghost-id", gateways: [] }, null],
    ["legacy-bad-host", { remote: "-bad-flag" }, null],
    ["legacy-remote-bad-url", { remote: "columbus", baseUrl: "/" }, "columbus"],
    ["legacy-url-cred", { baseUrl: "http://user:secret@10.0.0.8:3425?token=1" }, null],
    ["gateways-non-array", { gateways: {} }, null],
    ["orphan-active-gateway", { activeGateway: "prod-gw" }, null],
    ["blank-active-gateway", { activeGateway: "   ", gateways: [] }, null],
    ["remote-non-string", { remote: [] }, null],
    ["remote-item-blank-baseurl", { activeGateway: "r1", gateways: [{ id: "r1", kind: "remote", remote: "columbus", baseUrl: "   " }] }, null],
    ["remote-item-empty-baseurl", { activeGateway: "r1", gateways: [{ id: "r1", kind: "remote", remote: "columbus", baseUrl: "" }] }, null],
    ["local-item-empty-baseurl", { activeGateway: "local", gateways: [{ id: "local", kind: "local", baseUrl: "" }] }, null],
  ]) {
    const fh = tmpdir(`gw-fc-${label}`);
    fs.mkdirSync(path.join(fh, "mods/routing"), { recursive: true });
    fs.writeFileSync(path.join(fh, "mods/routing/config.json"), JSON.stringify(badObj));
    let curlCount = 0;
    const mFc = await loadMod({
      home: fh,
      exec: async (cmd, args = []) => {
        if (cmd === "curl" && !args.join(" ").includes("github.com")) curlCount += 1;
        return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' };
      },
    });
    mFc.store.setItem("routing.gateways", preservedBackup);
    const oFc = mFc.make({ offline: "" });
    await oFc.initTarget(mFc.cx);
    assert.ok(oFc.configError && oFc._diskConfigCorrupt && oFc.activeGatewayId === "" && !oFc.cliControlState().targetOk && !oFc.cliControlState().writable, `${label}: invalidTarget/configError/writable=false`);
    assert.equal(mFc.store.getItem("routing.gateways"), preservedBackup, `${label}: preserves localStorage backup on initTarget`);
    assert.equal(oFc.remote, expRemote, `${label}: remote`);
    assert.deepEqual(oFc.gateways.map((g) => g.id), ["local"], `${label}: zero polluted gateways`);
    await oFc.refreshAll(mFc.cx);
    await oFc.fetchQuotas(mFc.cx);
    const pollFc = oFc.poll(mFc.cx);
    await flushMicrotasks(4);
    assert.equal(oFc.offline, "Invalid gateway configuration", `${label}: poll fail-closed`);
    assert.equal(curlCount, 0, `${label}: zero curl calls on invalid target`);
    oFc.gatewayMenuOpen = true;
    assert.equal(texts(find(oFc.render(mFc.cx), "pick-gateway-local")).includes("active"), false, `${label}: Localhost not marked active while invalid`);
    await oFc.selectGateway("local", mFc.cx);
    assert.ok(!oFc.configError && oFc.activeGatewayId === "local" && oFc.baseUrl === "http://127.0.0.1:3425", `${label}: Localhost recovery`);
    assert.equal(mFc.store.getItem("routing.gateways"), preservedBackup, `${label}: Localhost recovery preserves localStorage backup`);
    oFc.close();
    await pollFc;
  }
});

test("CLI controls enforce configReady, loopback baseUrl/remote target, and CLI agent allowlist + per-agent write locks", async () => {
  const cliCmds = [];
  let releaseModelWrite;
  let modelWriteCount = 0;
  let resolveSlowLoad;
  const execMock = async (_cmd, args) => {
    const raw = args.join(" ");
    cliCmds.push(raw);
    if (raw.includes("'claude' 'claude/sonnet'")) {
      modelWriteCount += 1;
      await new Promise((res) => { releaseModelWrite = res; });
      return { code: 0, stdout: "" };
    }
    if (raw.includes("'models' 'claude'")) {
      return { code: 0, stdout: "  Claude Code\n  claude/sonnet  Claude Sonnet  low/medium/high\n" };
    }
    if (raw.includes("'claude' 'effort'")) {
      return { code: 0, stdout: "" };
    }
    if (raw.includes("'claude'") && !raw.includes("models")) {
      return { code: 0, stdout: "  Claude Code  sonnet  ·  effort high  ~/.claude.json\n" };
    }
    if (raw.includes("'opencode'") && !raw.includes("models")) {
      if (raw.includes("first")) return { code: 0, stdout: "" };
      return new Promise((res) => {
        resolveSlowLoad = () => res({ code: 0, stdout: "  OpenCode  stale-model\n" });
      });
    }
    if (raw.includes("'models' 'opencode'")) {
      return { code: 0, stdout: "  OpenCode\n  opencode/fresh  Fresh Model  low/high\n" };
    }
    return { code: 0, stdout: "  Work  codex gpt-6.2-sol\n" };
  };

  const m = await loadMod({ home: ROOT, exec: execMock });
  const o = m.make({ loaded: true, offline: "" });

  // 1. Gated before configReady, on remote non-loopback gateway, or on non-default baseUrl
  o.configReady = false;
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  o.configReady = true;
  o.remote = "prod-box";
  o.baseUrl = "http://10.0.0.5:3425";
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  o.remote = null;
  o.baseUrl = "http://127.0.0.1:4444";
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  // Non-agent IDs never dispatch CLI even when loopback target is ready; loopback localhost alias is accepted
  o.baseUrl = "http://localhost:3425/";
  for (const bogus of ["magpie", "remote-magpie", "agent", "?"]) {
    await o.openAgentMenu(bogus, 0, m.cx);
  }
  assert.equal(cliCmds.length, 0);

  // Alias "claude-code" resolves to canonical "claude"
  await o.openAgentMenu("claude-code", 0, m.cx);
  assert.ok(cliCmds.some((s) => s.includes("'models' 'claude'")));
  assert.equal(o.agentMenu.cliAgent, "claude");

  // 2. Per-agent write lock survives closeMenus + reopen and rejects concurrent writes
  const writeP = o.setAgentModel("claude-code", "claude/sonnet", m.cx);
  assert.equal(o.agentWrites.has("claude"), true);
  o.closeMenus(m.cx);
  assert.equal(o.agentMenu, null);
  assert.equal(o.agentWrites.has("claude"), true);

  await o.openAgentMenu("claude", 0, m.cx);
  assert.equal(o.agentMenu.busy, "claude/sonnet");
  await o.setAgentModel("claude", "claude/sonnet", m.cx);
  await o.setAgentEffort("claude", "low", m.cx);
  assert.equal(modelWriteCount, 1);
  assert.equal(cliCmds.some((s) => s.includes("'effort' 'low'")), false);

  releaseModelWrite();
  await writeP;
  assert.equal(o.agentWrites.has("claude"), false);
  assert.equal(o.agentMenu.busy, "");

  // 3. Stale async openAgentMenu load superseded by closeMenus + opening another menu is discarded
  const slowOpen = o.openAgentMenu("oc", 0, m.cx);
  o.closeMenus(m.cx);
  await o.openAgentMenu("claude", 1, m.cx);
  const currentMenu = o.agentMenu;
  resolveSlowLoad?.();
  await slowOpen;
  assert.equal(o.agentMenu, currentMenu);
  assert.equal(o.agentMenu.cliAgent, "claude");

  // 4. "pi-desktop" is its own CLI, not an alias of "pi": the pill's ⋯ click
  // passes the agent id through to the real CLI token 'pi-desktop', for both the
  // model read and the model write, never the bare 'pi' token. One panel and one
  // command recorder cover both directions.
  const piDesktopCmds = [];
  const mPi = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const raw = args.join(" ");
      piDesktopCmds.push(raw);
      if (raw.includes("'models' 'pi-desktop'")) {
        return { code: 0, stdout: "  Pi Desktop\n  pi-desktop/sonnet  Pi Sonnet  low/high\n" };
      }
      if (raw.includes("'pi-desktop' 'pi-desktop/sonnet'")) return { code: 0, stdout: "" };
      if (raw.includes("'pi-desktop'")) return { code: 0, stdout: "  Pi Desktop  sonnet  ·  effort high  ~/.pi/config.json\n" };
      return { code: 0, stdout: "" };
    },
  });
  const oPi = mPi.make({ loaded: true, offline: "", configReady: true, size: { width: 320, height: 480 } });
  oPi.agents = [{ id: "pi-desktop", color: "#849e4a" }];
  oPi.hoveredAgent = "pi-desktop";
  mPi.cx.spawns.length = 0; // drop the boot poll task; it can reset an opened menu
  const pillTree = oPi.render(mPi.cx);
  const menuBtn = find(pillTree, "agent-menu-btn-pi-desktop");
  assert.notEqual(menuBtn, null, "the hovered pi-desktop pill carries the ⋯ quick-switch button");
  menuBtn.__node.args.on_click({}, mPi.cx);
  while (mPi.cx.spawns.length) await mPi.cx.spawns.shift()(mPi.cx);
  assert.equal(oPi.agentMenu?.cliAgent, "pi-desktop", "clicking ⋯ opens the menu for pi-desktop itself");
  assert.ok(piDesktopCmds.some((s) => s.includes("'models' 'pi-desktop'")), "the clicked pill reads pi-desktop's models, not pi's");

  // Same panel, same recorder: the write also targets pi-desktop, never bare pi
  await oPi.setAgentModel("pi-desktop", "pi-desktop/sonnet", mPi.cx);
  assert.ok(piDesktopCmds.some((s) => s.includes("'pi-desktop' 'pi-desktop/sonnet'")), "the model write goes to pi-desktop");
  assert.equal(piDesktopCmds.some((s) => /'pi'/.test(s)), false, "no CLI call ever targets bare 'pi'");
  oPi.close();
});

test("a failed busy-state sleep clears the quota refresh slot and permits a retry", async () => {
  const m = await loadMod({ exec: async () => ({ code: 0, stdout: '{"data":[]}' }) });
  const o = m.make();
  await assert.rejects(o.fetchQuotas({ sleep: async () => { throw new Error("sleep interrupted"); }, notify() {} }),
    /sleep interrupted/);
  assert.equal(o.quotaInFlight, null);
  assert.equal(o.quotaBusy, false);
  o.quotasAt = 1;
  await o.fetchQuotas(m.cx);
  assert.ok(o.quotasAt > 1);
});

test("masked privacy redacts quota errors and error notifications, and fetchQuotas/refreshAll synchronize safely", async () => {
  const realNow = Date.now;
  let now = Date.parse("2026-11-28T08:00:00Z");
  Date.now = () => now;
  try {
    let quotaCalls = 0;
    let releaseQuota;
    let quotaPayload = { error: { message: "gateway temporarily down" } };
    let tracePayload = {
      object: "trace",
      seq: 5,
      pid: 101,
      totals: { requests: 2, rerouted: 0, errors: 1 },
      routes: [{
        id: 201,
        agent: "codex",
        provider: "anthropic",
        done: true,
        status: 429,
        time: new Date(now).toISOString(),
        ms: 500,
        tries: [{ id: "acct-7", who: "secret@corp.com", provider: "anthropic", done: true, status: 429 }],
      }],
      ids: [201],
    };

    const m = await loadMod({
      home: ROOT,
      exec: async (_cmd, args) => {
        const u = args.find((x) => String(x).includes("http://")) || "";
        if (u.includes("/quotas")) {
          quotaCalls += 1;
          await new Promise((res) => { releaseQuota = res; });
          return { code: 0, stdout: JSON.stringify(quotaPayload) };
        }
        return { code: 0, stdout: JSON.stringify(tracePayload) };
      },
    });
    const o = m.make({ loaded: true, offline: "", seq: 10, pid: 101 });
    o.quotas = { codex: { name: "Codex", accounts: [{ left: 0, allow: [{ label: "5h", left: 0 }] }] } };

    // Concurrent fetchQuotas calls coalesce single-flight; { error } payload preserves existing quotas
    const q1 = o.fetchQuotas(m.cx);
    const q2 = o.fetchQuotas(m.cx);
    await new Promise((r) => setTimeout(r, 0));
    releaseQuota();
    await assert.rejects(q1, /gateway temporarily down/);
    await assert.rejects(q2, /gateway temporarily down/);
    assert.equal(quotaCalls, 1);
    assert.ok(o.quotas.codex, "a failed quota request never discards the last readings");

    // refreshAll with seq rollback (5 < 10) clears stale routes & notifiedErrors and notifies once with masked target
    o.routes.set(1, { id: 1, done: true, status: 200 });
    o.notifiedErrors.add(201);
    quotaPayload = {
      data: [{
        provider: "anthropic",
        name: "Anthropic",
        user: "secret@corp.com",
        error: "403 forbidden for secret@corp.com",
        windows: [],
      }],
    };
    const refreshP = o.refreshAll(m.cx);
    await refreshP;
    const bgQ = o.quotaInFlight;
    releaseQuota?.();
    await bgQ;
    assert.equal(o.routes.has(1), false);
    assert.equal(o.routes.has(201), true);
    assert.equal(m.notes.length, 1);
    assert.equal(m.notes[0].body.includes("secret@corp.com"), false);
    assert.match(m.notes[0].body, /Codex → anthropic \(429 Rate Limit\)/);

    // Same seat outside top-6 on-stage slots uses layout-independent seat key for 2m cooldown
    o.accounts = [];
    o.maybeAlertError({
      id: 202,
      agent: "codex",
      provider: "anthropic",
      done: true,
      status: 500,
      tries: [{ id: "acct-7", who: "secret@corp.com", provider: "anthropic", done: true, status: 500 }],
    }, now + 30_000);
    assert.equal(m.notes.length, 1);

    // Hover card error redaction toggles cleanly with masked flag
    o.masked = true;
    o.quotas = {
      anthropic: {
        name: "Anthropic",
        accounts: [{ key: "u:s", user: "secret@corp.com", error: "403 forbidden for secret@corp.com", windows: [] }],
      },
    };
    o.quotaOpen = false;
    o.hoveredQuotaProv = "anthropic";
    const maskedCard = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
    assert.equal(maskedCard.includes("secret@corp.com"), false);
    assert.match(maskedCard, /Error \(403\)/);

    o.masked = false;
    const unmaskedCard = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
    assert.match(unmaskedCard, /403 forbidden for secret@corp\.com/);

    // a masked provider whose own label carries an account address never
    // shows it in a quota notification either: the title falls back to a
    // bare "Provider" while the internal key and cooldown keep the real id
    o.masked = true;
    o.quotas = { acme: { name: "secret@corp.com", accounts: [{ allow: [{ label: "5h", left: 8 }] }] } };
    const quotaNotes = m.notes.length;
    o.recordQuotaTelemetry(now);
    assert.equal(m.notes.length, quotaNotes + 1, "the low-quota alert still fires");
    assert.equal(m.notes[m.notes.length - 1].title.includes("@"), false, "no account address in the masked quota alert");
    assert.match(m.notes[m.notes.length - 1].title, /Low Quota: Provider/, "the masked quota alert falls back to a bare provider class");
    assert.ok(o.prevQuotaTier.has("acme"), "the internal provider key is unchanged");
  } finally {
    Date.now = realNow;
  }
});

test("tightestQuotaLeft handles multi-pool accounts, {left:0} hover card, stale burn-rate pruning, statusFilter auto-reset, and removed routing-tab-dot", async () => {
  const realNow = Date.now;
  let now = Date.parse("2026-11-28T08:00:00Z");
  Date.now = () => now;
  try {
    const m = await loadMod({ home: ROOT });
    const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });

    // Multi-pool complementary accounts & single-account partial exhaustion never false-exhaust
    assert.equal(o.tightestQuotaLeft({
      accounts: [
        { allow: [{ label: "Claude", left: 0 }, { label: "Gemini", left: 80 }] },
        { allow: [{ label: "Claude", left: 80 }, { label: "Gemini", left: 0 }] },
      ],
    }), 80);
    assert.equal(o.tightestQuotaLeft({
      accounts: [{ allow: [{ label: "Claude", left: 0 }, { label: "Gemini", left: 80 }] }],
    }), 80);
    assert.equal(o.tightestQuotaLeft({
      accounts: [{ allow: [{ label: "Claude", left: 0 }, { label: "Gemini", left: 0 }] }],
    }), 0);

    // { left: 0, windows: [] } shows Exhausted instead of Ready in collapsed hover card
    o.quotas = { codex: { name: "Codex", accounts: [{ key: "a", left: 0, windows: [], allow: [{ label: "5h", left: 0 }] }] } };
    o.quotaOpen = false;
    o.hoveredQuotaProv = "codex";
    const cardTxt = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
    assert.match(cardTxt, /Exhausted/);
    assert.equal(/\bReady\b/.test(cardTxt), false);

    // Quota escalation 12% -> 0% fires immediately even inside 15m cooldown; >60m burn rate expires on read
    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 30 }] }] } };
    o.recordQuotaTelemetry(now);
    now += 30 * 60 * 1000;
    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 12 }] }] } };
    o.recordQuotaTelemetry(now);
    assert.equal(m.notes.length, 1);
    assert.match(m.notes[0].title, /Low Quota/);
    assert.ok(o.burnRateOf("codex", now));

    now += 5 * 60 * 1000;
    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 0 }] }] } };
    o.recordQuotaTelemetry(now);
    assert.equal(m.notes.length, 2);
    assert.match(m.notes[1].title, /Quota Exhausted/);

    // Advance 61 minutes without new quota samples -> stale history is pruned on burnRateOf read
    now += 61 * 60 * 1000;
    assert.equal(o.burnRateOf("codex", now), null);

    // Overlapping computeTimingPhases durations stay unscaled
    o.routes.set(1, {
      id: 1,
      agent: "codex",
      done: true,
      status: 200,
      ms: 1000,
      masking: 400,
      firstReasoning: 100,
      firstText: 600,
      flow: 600,
      tries: [{ id: "c", name: "Codex", status: 200, ms: 900, done: true, net: { tls: 300 } }],
    });
    o.expandedRouteId = 1;
    const rowTxt = texts(find(o.render(m.cx), "req-row-1")).join(" ");
    assert.match(rowTxt, /Mask 400ms/);
    assert.match(rowTxt, /Net 300ms/);
    assert.match(rowTxt, /Think 500ms/);
    assert.match(rowTxt, /Stream 600ms/);

    // statusFilter auto-resets to null when 0 matching errors remain, and routing.status is never published
    o.offline = "";
    o.statusFilter = "error";
    o.routes.clear();
    o.render(m.cx);
    assert.equal(o.statusFilter, null);
    assert.equal(m.shared.has("routing.status"), false);

    // Verify mods/tabs-routing never renders routing-tab-dot regardless of routing.status
    const tvMod = await loadTabsMod({
      spaces: () => [{ id: "sp1", active: true, tabs: [{ id: "t1", name: "Tab 1", active: true }] }],
      panes: () => [],
      layout: () => ({
        id: "root",
        children: [
          { id: "panel", hidden: false, children: [] },
          { id: "panel-body", active: "files", children: [] },
        ],
      }),
      shared: { "routing.status": { active: 2, recentErr: true, lowQuota: true, offline: true } },
    });
    const tv = new tvMod.Tabs();
    tv.init({}, m.cx);
    assert.equal(find(tv.render(m.cx), "routing-tab-dot"), null);
    tvMod.shared.set("routing.status", { active: 1, recentErr: true, lowQuota: true });
    assert.equal(find(tv.render(m.cx), "routing-tab-dot"), null);
  } finally {
    Date.now = realNow;
  }
});

test("quota burn-rate calculation and proactive error/quota alert cooldowns behave cleanly", async () => {
  const realNow = Date.now;
  let now = Date.parse("2026-11-28T08:00:00Z");
  Date.now = () => now;
  try {
    const store = storage();
    const m = await loadMod({ home: ROOT, store });
    const o = m.make({ loaded: true, offline: "" });
    assert.equal(o.alertsEnabled, true);

    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 30 }] }] } };
    o.recordQuotaTelemetry(now);
    assert.equal(m.notes.length, 0);

    // 30m later, quota drops by 18% -> burn ~36%/h and crosses <=15% alert threshold
    now += 30 * 60 * 1000;
    o.quotas = {
      codex: {
        name: "Codex",
        accounts: [{
          key: "codex-main",
          alias: "Pro",
          balance: "62500 credits",
          left: 12,
          windows: [{ name: "7 days", used: 88, remaining: 12, resetsAt: "2026-11-28T11:30:00Z" }],
          allow: [{ label: "7d", left: 12 }],
        }],
      },
    };
    o.recordQuotaTelemetry(now);
    const rate = o.burnRateOf("codex", now);
    assert.equal(rate.pctPerHr, 36);
    assert.equal(m.notes.length, 1);
    assert.match(m.notes[0].title, /Low Quota: Codex/);
    assert.match(m.notes[0].body, /12% remaining · ~36%\/h/);

    // Collapsed quota hover card shows structured window details + burn rate without blocking backdrop or overlapping OS tooltip
    o.quotaOpen = false;
    o.hoveredQuotaProv = "codex";
    const hoverTree = o.render(m.cx);
    assert.equal(find(hoverTree, "popover-backdrop"), null);
    assert.equal(find(hoverTree, "quota-chip-codex").__node.args.tooltip, undefined, "summary chip avoids duplicate native tooltip over #quota-hover-card");
    const hoverCard = find(hoverTree, "quota-hover-card");
    assert.notEqual(hoverCard, null);
    assert.doesNotMatch(texts(hoverCard).join(" "), /62500 credits/, "Masked hover card hides account balance");
    assert.match(texts(hoverCard).join(" "), /~36%\/h/);
    o.masked = false;
    assert.match(texts(find(o.render(m.cx), "quota-hover-card")).join(" "), /62500 credits/, "Shown hover card reveals account balance");
    o.masked = true;

    // Expanded quota view hides hover card and renders inline burn-rate badge on provider header
    o.quotaOpen = true;
    const expandedTree = o.render(m.cx);
    assert.equal(find(expandedTree, "quota-hover-card"), null);
    assert.match(texts(find(expandedTree, "quota-prov-hdr-codex")).join(" "), /~36%\/h/);

    // Repeat within 15m cooldown (without exhaustion escalation) -> no duplicate notification
    now += 5 * 60 * 1000;
    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 10 }] }] } };
    o.recordQuotaTelemetry(now);
    assert.equal(m.notes.length, 1);

    // Failed route fires one notification per cooldown (even before muting)
    o.maybeAlertError({ id: 99, agent: "codex", provider: "codex", done: true, status: 429 }, now);
    assert.equal(m.notes.length, 2);
    assert.match(m.notes[1].body, /Codex → codex \(429 Rate Limit\)/);

    o.maybeAlertError({
      id: 98,
      agent: "codex",
      provider: "codex",
      done: true,
      status: 500,
      tries: [{ id: "codex-a", provider: "codex", done: true, status: 500 }],
    }, now + 30 * 1000);
    o.maybeAlertError({
      id: 101,
      agent: "codex",
      provider: "codex",
      done: true,
      status: 502,
      tries: [{ id: "codex-a", provider: "codex", done: true, status: 502 }],
    }, now + 60 * 1000);
    assert.equal(m.notes.length, 3);

    // Muting persists and suppresses notifications
    o.toggleAlerts(m.cx);
    assert.equal(o.alertsEnabled, false);
    assert.equal(store.data.get("routing.alerts"), "false");
    now += 20 * 60 * 1000;
    o.maybeAlertError({ id: 100, agent: "codex", provider: "codex", done: true, status: 500 }, now);
    assert.equal(m.notes.length, 3);
  } finally {
    Date.now = realNow;
  }
});

test("initTarget treats a missing config.json as default-local, strips a BOM, and never falls back on invalid JSON", async () => {
  // 1. No config.json at all: default local gateway, CLI controls live,
  //    local profile listing runs — unchanged behavior for unconfigured installs
  const noCfgHome = tmpdir("nocfg");
  const execLog = [];
  const m = await loadMod({
    home: noCfgHome,
    exec: async (_cmd, args) => { execLog.push(args.join(" ")); return { code: 0, stdout: "" }; },
  });
  const o = m.make({ offline: "" });
  await o.initTarget(m.cx);
  assert.equal(o.configReady, true);
  assert.equal(o.configError, false);
  assert.equal(o.cliControlState().targetOk, true);
  assert.equal(o.cliControlState().writable, true);
  assert.equal(o.activeGatewayId, "local");

  // 2. A config written by Windows PowerShell 5.1 carries a UTF-8 BOM; it parses
  const bomHome = tmpdir("bomcfg");
  fs.mkdirSync(path.join(bomHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(bomHome, "mods/routing/config.json"), "\uFEFF" + JSON.stringify({ label: "bom-gateway" }));
  const mBom = await loadMod({
    home: bomHome,
    exec: async () => ({ code: 0, stdout: "" }),
  });
  const ob = mBom.make({ offline: "" });
  await ob.initTarget(mBom.cx);
  assert.equal(ob.remoteLabel, "bom-gateway", "a BOM-prefixed config.json parses after stripping the BOM");
  assert.equal(ob.configError, false);

  // 3. config.json exists but is not JSON: never treat the install as
  //    unconfigured — CLI controls are off and no local magpie is probed
  const badHome = tmpdir("badcfg");
  fs.mkdirSync(path.join(badHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(badHome, "mods/routing/config.json"), "{ not json !!!");
  const badLog = [];
  const mBad = await loadMod({
    home: badHome,
    exec: async (_cmd, args) => { badLog.push(args.join(" ")); return { code: 0, stdout: "" }; },
  });
  const oBad = mBad.make({ offline: "" });
  await oBad.initTarget(mBad.cx);
  assert.equal(oBad.configError, true);
  const ctl = oBad.cliControlState();
  assert.equal(ctl.targetOk, false);
  assert.equal(ctl.writable, false);
  assert.match(ctl.reason, /invalid/);
  assert.equal(oBad._diskConfigCorrupt, true);

  // 4. A zero-byte config.json is an unreadable config, not an unconfigured
  //    install: CLI controls stay off and no default-local magpie is probed
  const zeroHome = tmpdir("zerocfg");
  fs.mkdirSync(path.join(zeroHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(zeroHome, "mods/routing/config.json"), "");
  const zeroLog = [];
  const mZero = await loadMod({
    home: zeroHome,
    exec: async (_cmd, args) => { zeroLog.push(args.join(" ")); return { code: 0, stdout: "" }; },
  });
  const oZero = mZero.make({ offline: "" });
  await oZero.initTarget(mZero.cx);
  assert.equal(oZero.configError, true, "a zero-byte config never falls back to the default local gateway");
  assert.equal(oZero.cliControlState().writable, false);
  assert.equal(oZero._diskConfigCorrupt, true);

  // whitespace-only (even under a BOM) is the same: no config content was ever written
  const wsHome = tmpdir("wscfg");
  fs.mkdirSync(path.join(wsHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(wsHome, "mods/routing/config.json"), "\uFEFF  \n\t ");
  const mWs = await loadMod({ home: wsHome, exec: async () => ({ code: 0, stdout: "" }) });
  const oWs = mWs.make({ offline: "" });
  await oWs.initTarget(mWs.cx);
  assert.equal(oWs.configError, true, "a whitespace-only config never falls back to the default local gateway");

  // 5. A read failure that is not "no such file" (config.json is a directory,
  //    or the harness's host throws EACCES) is a broken install: CLI controls
  //    off. Only a genuinely absent file means the default local gateway.
  const dirHome = tmpdir("dircfg");
  fs.mkdirSync(path.join(dirHome, "mods/routing/config.json"), { recursive: true });
  const dirLog = [];
  const mDir = await loadMod({
    home: dirHome,
    exec: async (_cmd, args) => { dirLog.push(args.join(" ")); return { code: 0, stdout: "" }; },
  });
  const oDir = mDir.make({ offline: "" });
  await oDir.initTarget(mDir.cx);
  assert.equal(oDir.configError, true, "a config path that is a directory never falls back to default-local");
  assert.equal(oDir.cliControlState().writable, false);
  assert.equal(oDir._diskConfigCorrupt, false);

  // a host spelling of a permission error (no ENOENT in code or message) is the same
  const mAcc = await loadMod({ home: tmpdir("acccfg"), exec: async () => ({ code: 0, stdout: "" }) });
  mAcc.env.readTextFile = async () => { const e = new Error("EACCES: permission denied, open '/x/config.json'"); e.code = "EACCES"; throw e; };
  const oAcc = mAcc.make({ offline: "" });
  await oAcc.initTarget(mAcc.cx);
  assert.equal(oAcc.configError, true, "a permission failure never falls back to default-local");

  // …while a plain "file not found" message without a code still means unconfigured
  const mMiss = await loadMod({ home: tmpdir("misscfg"), exec: async () => ({ code: 0, stdout: "" }) });
  mMiss.env.readTextFile = async () => { throw new Error("no such file or directory"); };
  const oMiss = mMiss.make({ offline: "" });
  await oMiss.initTarget(mMiss.cx);
  assert.equal(oMiss.configError, false, "a not-found spelling without a code is still an unconfigured install");
  assert.equal(oMiss.cliControlState().writable, true);

  // a structured code is never overridden by the message: an EACCES whose
  // path spells "not found" is still a broken install, not an absent file
  const mAccPath = await loadMod({ home: tmpdir("accpathcfg"), exec: async () => ({ code: 0, stdout: "" }) });
  mAccPath.env.readTextFile = async () => { const e = new Error("EACCES: permission denied, open '/home/x/not found/config.json'"); e.code = "EACCES"; throw e; };
  const oAccPath = mAccPath.make({ offline: "" });
  await oAccPath.initTarget(mAccPath.cx);
  assert.equal(oAccPath.configError, true, "EACCES stays a broken install even when its path spells 'not found'");
  assert.equal(oAccPath.cliControlState().writable, false);

  // 6. A config that parses but is no object ([] parses fine) is no config
  //    either: CLI controls off, no default-local magpie probed
  const arrHome = tmpdir("arrcfg");
  fs.mkdirSync(path.join(arrHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(arrHome, "mods/routing/config.json"), "[]");
  const arrLog = [];
  const mArr = await loadMod({
    home: arrHome,
    exec: async (_cmd, args) => { arrLog.push(args.join(" ")); return { code: 0, stdout: "" }; },
  });
  const oArr = mArr.make({ offline: "" });
  await oArr.initTarget(mArr.cx);
  assert.equal(oArr.configError, true, "a JSON array is no config either");
  assert.equal(oArr.cliControlState().writable, false);
  assert.equal(oArr._diskConfigCorrupt, true);
});

test("parallel writes across different agents succeed while throwing notify never jams agent write locks", async () => {
  const cmds = [];
  const pending = { claude: [], opencode: [] };
  const release = (k) => { const rs = pending[k].splice(0); rs.forEach((r) => r()); return rs.length; };
  const execMock = async (_cmd, args) => {
    const raw = args.join(" ");
    cmds.push(raw);
    if (raw.includes("'claude' 'claude/sonnet'")) {
      await new Promise((res) => pending.claude.push(res));
      return { code: 0, stdout: "" };
    }
    if (raw.includes("'opencode' 'opencode/fresh'")) {
      await new Promise((res) => pending.opencode.push(res));
      return { code: 0, stdout: "" };
    }
    if (raw.includes("effort")) return { code: 0, stdout: "" };
    return { code: 0, stdout: "  Claude Code  sonnet  ·  effort high  ~/.claude.json\n" };
  };
  const m = await loadMod({ home: ROOT, exec: execMock });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  o.agentMenu = { cliAgent: "claude", busy: "", error: "" };

  const writeP = o.setAgentModel("claude", "claude/sonnet", m.cx);
  const ocWriteP = o.setAgentModel("oc", "opencode/fresh", m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(cmds.some((s) => s.includes("'opencode' 'opencode/fresh'")), "a different agent's write is never blocked");
  assert.equal(o.agentWrites.size, 2);
  release("opencode");
  await ocWriteP;
  release("claude");
  await writeP;
  assert.equal(o.agentWrites.size, 0);

  const mLock = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const ol = mLock.make({ loaded: true, offline: "", configReady: true });
  let armed = true;
  const origNotify = mLock.cx.notify;
  mLock.cx.notify = () => { if (armed) { armed = false; throw new Error("redraw exploded"); } origNotify(); };
  await ol.setAgentModel("claude", "claude/sonnet", mLock.cx);
  assert.equal(ol.agentWrites.size, 0, "a throwing notify never jams the model-write lock");
  armed = true;
  await ol.setAgentEffort("claude", "low", mLock.cx);
  assert.equal(ol.agentWrites.size, 0, "a throwing notify never jams the effort-write lock");
});

test("gateway switcher covers hc machine ls quick-add, InputState contract/focus/Escape/release, URL & host validation, and active deletion fallback", async () => {
  let hcCallsInCheck = 0;
  const mCheck = await loadMod({
    checking: () => true,
    hc: async () => { hcCallsInCheck += 1; return { code: 0, stdout: '{"machines":["vps"]}', stderr: "" }; },
  });
  const oCheck = mCheck.make({ gatewayMenuOpen: true, addGatewayOpen: true });
  assert.doesNotThrow(() => oCheck.render(mCheck.cx));
  assert.equal(oCheck._gwHostInput, null);
  await oCheck.loadHcMachines(mCheck.cx);
  assert.equal(hcCallsInCheck, 0);

  const InputMod = mCheck.mods["gpui-base"];
  const probeState = InputMod.InputState.new({ value: "x" });
  for (const forbidden of ["on_key_down", "on_mouse_down", "track_focus"]) {
    assert.throws(() => InputMod.Input.new(probeState)[forbidden](() => {}), /forbidden by GPUI host contract/);
  }
  probeState.release();
  assert.throws(() => probeState.value(), /after release/);

  const home = tmpdir("gw-ui");
  const m = await loadMod({
    home,
    theme: { accent: "#2563eb", border: "#d0d7de", dim: "#6e7781", muted: "#57606a", foreground: "#1f2328", selected: "#eaeef2", hover: "#f3f4f6" },
    exec: async () => ({ code: 0, stdout: "{}" }),
    hc: async (args) => {
      assert.deepEqual(args, ["machine", "ls", "--json"]);
      return {
        code: 0,
        stdout: JSON.stringify({
          machines: [
            { name: "local-self", local: true },
            { name: "columbus" },
            { name: "mac-studio" },
            { name: "-bad-flag" },
          ],
        }),
        stderr: "",
      };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  m.cx.spawns.length = 0;
  const localGw = find(o.render(m.cx), "gateway-toggle").__node;
  localGw.args.on_click({}, m.cx);
  while (m.cx.spawns.length) await m.cx.spawns.shift()(m.cx);

  let pop = find(o.render(m.cx), "gateway-menu-popover");
  assert.equal(find(pop, "quick-add-machine-local-self"), null, "skips local:true machines");
  assert.equal(find(pop, "quick-add-machine--bad-flag"), null, "skips unsafe machine names");
  assert.ok(find(pop, "quick-add-machine-columbus") && find(pop, "quick-add-machine-mac-studio"));

  find(pop, "quick-add-machine-columbus").__node.args.on_click({}, m.cx);
  while (m.cx.spawns.length) await m.cx.spawns.shift()(m.cx);
  assert.equal(o.remote, "columbus");
  assert.equal(o.gatewayMenuOpen, false);
  const restGw = find(o.render(m.cx), "gateway-toggle").__node;
  o.configError = true;
  const errColor = find(o.render(m.cx), "gateway-toggle").__node.args.text_color;
  o.configError = false;

  find(o.render(m.cx), "gateway-toggle").__node.args.on_click({}, m.cx);
  const openTree = o.render(m.cx);
  const openGw = find(openTree, "gateway-toggle").__node;
  pop = find(openTree, "gateway-menu-popover");
  assert.deepEqual(
    [
      localGw.args.text_color,
      localGw.kids[0].__node.args.bg,
      localGw.kids[1].__node.args.text_color,
      restGw.args.text_color,
      restGw.kids[0].__node.args.bg,
      restGw.kids[1].__node.args.text_color,
      restGw.kids[2].__node.args.text_color,
      errColor,
      openGw.args.bg,
      openGw.args.text_color,
      openGw.kids[2].__node.args.text_color,
      openGw.methods.has("border"),
      find(pop, "open-add-gateway").__node.args.text_color,
    ],
    ["#6e7781", "#34d399", "#6e7781", "#1f2328", "#6e7781", undefined, "#6e7781", "#e26a6a", "#eaeef2", "#1f2328", "#1f2328", false, "#57606a"],
  );
  assert.equal(find(pop, "quick-add-machine-columbus"), null, "already-added machine hidden from quick-add");
  find(pop, "open-add-gateway").__node.args.on_click({}, m.cx);
  assert.equal(o._gwHostInput.is_focused(), true);
  for (const st of [o._gwHostInput, o._gwRemotePortInput, o._gwUrlInput, o._gwNameInput]) {
    assert.ok(st.placeholder.length > 0 && st.placeholder.length <= 24, `compact placeholder: ${st.placeholder}`);
  }
  const assertStyledInput = (wrapEl, wantBorder) => {
    const wn = wrapEl?.__node;
    const cn = wn?.kids?.[0]?.__node;
    assert.ok(wn && cn?.label === "Input" && wn.methods.has("border") && wn.methods.has("overflow_hidden") && cn.methods.has("overflow_hidden"));
    assert.deepEqual([wn.args.h, wn.args.text_size, wn.args.min_w, wn.args.border_color, cn.args.text_size, cn.args.min_w], [25, 9.5, 0, wantBorder, 9.5, 0]);
  };
  pop = find(o.render(m.cx), "gateway-menu-popover");
  assert.ok(pop.__node.args.text_size === 9.5 && pop.__node.methods.has("overflow_hidden") && !pop.__node.methods.has("overflow_y_scroll"));
  assertStyledInput(find(pop, "gw-host-input-wrap"), "#2563eb");
  assertStyledInput(find(pop, "gw-remote-port-input-wrap"), "#d0d7de");
  assertStyledInput(find(pop, "gw-name-input-wrap"), "#d0d7de");
  let nameFocusCalls = 0;
  o._gwNameInput.on("focus", () => { nameFocusCalls += 1; });
  o._gwHostInput.blur(m.cx);
  find(o.render(m.cx), "gw-name-input-wrap").__node.args.on_click({}, m.cx);
  assert.equal(nameFocusCalls, 1, "unfocused wrapper click focuses InputState");
  find(o.render(m.cx), "gw-name-input-wrap").__node.args.on_click({}, m.cx);
  assert.equal(nameFocusCalls, 1, "focused wrapper click never re-fires focus()");
  assertStyledInput(find(o.render(m.cx), "gw-host-input-wrap"), "#d0d7de");
  assertStyledInput(find(o.render(m.cx), "gw-name-input-wrap"), "#2563eb");
  find(o.render(m.cx), "gw-remote-port-input-wrap").__node.args.on_click({}, m.cx);
  assert.equal(o._gwRemotePortInput.is_focused(), true);
  assertStyledInput(find(o.render(m.cx), "gw-remote-port-input-wrap"), "#2563eb");
  assertStyledInput(find(o.render(m.cx), "gw-name-input-wrap"), "#d0d7de");
  o._gwRemotePortInput.blur(m.cx);
  o._gwHostInput.focus(m.cx);
  o._menuFocus.focused = false;
  m.cx.advance(0);
  assert.equal(o._menuFocus.focused, false, "0ms menu timer never steals focus while addGatewayOpen is true");

  for (const badHost of ["", "-inject", "user@host", "host:22", "127.0.0.1", "a..b"]) {
    o._gwHostInput.set_value(badHost);
    assert.equal(await o.submitAddGateway(m.cx), false, `rejects invalid host: ${badHost}`);
    assert.ok(find(o.render(m.cx), "add-gateway-error"));
  }
  o._gwHostInput.set_value("ok-host", m.cx);
  assert.equal(o.addGatewayError, "", "typing clears validation error");

  find(o.render(m.cx), "gw-mode-url").__node.args.on_click({}, m.cx);
  assert.equal(o.addGatewayMode, "url");
  assert.equal(o._gwHostInput.is_focused(), false);
  assert.equal(o._gwRemotePortInput.is_focused(), false);
  assert.equal(o._gwUrlInput.is_focused(), true);
  assertStyledInput(find(o.render(m.cx), "gw-url-input-wrap"), "#2563eb");

  find(o.render(m.cx), "gw-mode-remote").__node.args.on_click({}, m.cx);
  find(o.render(m.cx), "gw-remote-port-input-wrap").__node.args.on_click({}, m.cx);
  assert.equal(o._gwRemotePortInput.is_focused(), true);
  find(o.render(m.cx), "gw-mode-url").__node.args.on_click({}, m.cx);
  assert.equal(o._gwRemotePortInput.is_focused(), false);
  assert.equal(o._gwUrlInput.is_focused(), true);

  for (const badUrl of [
    "", "-K/etc/passwd", "ftp://example.com:3425", "file:///etc/passwd",
    "http://user:pass@example.com:3425", "http://example.com:3425?token=1",
    "http://example.com:3425#frag", "http://example.com:3425\\bad",
    "http://example.com:3425/{a,b}", "http://example.com:3425/[1-2]",
    "http://example.com:0", "http://example.com:70000", "http://999.1.1.1:3425",
  ]) {
    o._gwUrlInput.set_value(badUrl);
    assert.equal(await o.submitAddGateway(m.cx), false, `rejects unsafe URL: ${badUrl}`);
  }

  o._gwUrlInput.set_value("10.0.0.8:3425");
  o._gwNameInput.set_value("LAN Relay");
  o._gwUrlInput.emit("submit", {}, m.cx);
  while (m.cx.spawns.length) await m.cx.spawns.shift()(m.cx);
  assert.equal(o.baseUrl, "http://10.0.0.8:3425");
  assert.equal(o.explicitBaseUrl, true);
  const lanId = o.activeGatewayId;

  const countBeforeLoopback = o.gateways.length;
  o.toggleGatewayMenu(m.cx);
  o.openAddGatewayForm(m.cx);
  o.setAddGatewayMode("url", m.cx);
  o._gwUrlInput.set_value("http://[::1]:3425/");
  await o.submitAddGateway(m.cx);
  assert.equal(o.activeGatewayId, "local");
  assert.equal(o.gateways.length, countBeforeLoopback, "default loopback URL reuses built-in local entry");

  o.toggleGatewayMenu(m.cx);
  o.openAddGatewayForm(m.cx);
  assert.equal(o._gwUrlInput.is_focused(), true);
  find(o.render(m.cx), "gw-url-input-wrap").__node.args.on_key_down({ key: "Escape" }, m.cx);
  assert.equal(o.addGatewayOpen, false);
  assert.equal(o.gatewayMenuOpen, true);
  assert.equal(o._gwUrlInput.is_focused(), false);
  find(o.render(m.cx), "gateway-menu-popover").__node.args.on_key_down({ key: "Escape" }, m.cx);
  assert.equal(o.gatewayMenuOpen, false);

  await o.selectGateway(lanId, m.cx);
  o.toggleGatewayMenu(m.cx);
  pop = find(o.render(m.cx), "gateway-menu-popover");
  assert.equal(find(pop, "del-gateway-local"), null, "built-in Localhost cannot be deleted");
  const delBtn1 = find(pop, `del-gateway-${lanId}`);
  assert.equal(delBtn1.__node.args.h, 20, "delete button expands hitbox height to 20px");
  assert.deepEqual(texts(delBtn1), ["×"]);
  delBtn1.__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(o._pendingDeleteGatewayId, lanId, "first click arms inline confirmation");
  assert.equal(o.activeGatewayId, lanId, "first click does not delete yet");
  const popConfirm = find(o.render(m.cx), "gateway-menu-popover");
  const delBtn2 = find(popConfirm, `del-gateway-${lanId}`);
  assert.deepEqual(texts(delBtn2), ["Remove?"]);
  delBtn2.__node.args.on_click({ stop_propagation() {} }, m.cx);
  while (m.cx.spawns.length) await m.cx.spawns.shift()(m.cx);
  assert.equal(o._pendingDeleteGatewayId, null);
  assert.equal(o.activeGatewayId, "local");
  assert.equal(o.baseUrl, "http://127.0.0.1:3425");

  const hostInputRef = o._gwHostInput;
  o.close();
  assert.equal(o._gwHostInput, null);
  assert.equal(o._gwRemotePortInput, null);
  assert.equal(o._gwUrlInput, null);
  assert.equal(o._gwNameInput, null);
  assert.throws(() => hostInputRef.value(), /after release/);
  assert.doesNotThrow(() => o.render(m.cx));
});

test("masked agent-menu failures never leak stderr or exception text, only a classed summary", async () => {
  let mode = "fail";
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const raw = args.join(" ");
      if (mode === "throw") throw new Error("spawn /home/secret-person/bin/magpie ENOENT");
      if (raw.includes("'claude' 'effort'")) {
        return { code: 3, stderr: "magpie: cannot write /home/secret-person/.claude.json" };
      }
      if (raw.includes("'claude' 'claude/sonnet'")) {
        return { code: 2, stderr: "magpie: unknown model, see /home/secret-person/.config/magpie" };
      }
      if (raw.includes("'models'")) {
        return { code: 0, stdout: "  Claude Code\n  claude/sonnet  Claude Sonnet  low/medium/high\n" };
      }
      return { code: 0, stdout: "  Claude Code  sonnet  ·  effort high  ~/.claude.json\n" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 368, height: 600 } });
  o.masked = true;

  // the initial load itself fails: no stack, no path, a classed summary
  mode = "throw";
  await o.openAgentMenu("claude", 0, m.cx);
  assert.equal(o.agentMenu.error, "Failed to load agent status", "a load exception is a classed summary while masked");
  assert.equal(o.agentMenu.error.includes("secret-person"), false);

  // CLI failures: the menu error carries the class and the exit code, never stderr
  mode = "fail";
  await o.openAgentMenu("claude", 0, m.cx);
  await o.setAgentModel("claude", "claude/sonnet", m.cx);
  assert.equal(o.agentMenu.error, "Failed to switch model (exit 2)", "a model failure is a classed summary with the exit code");
  assert.equal(o.agentMenu.error.includes("secret-person"), false, "stderr paths never surface in the masked menu");
  assert.equal(o.agentMenu.error.includes("unknown model"), false, "stderr text never surfaces in the masked menu");

  await o.setAgentEffort("claude", "low", m.cx);
  assert.equal(o.agentMenu.error, "Failed to set effort (exit 3)", "an effort failure is a classed summary with the exit code");
  assert.equal(o.agentMenu.error.includes("secret-person"), false);

  // unmasked keeps the CLI's own words
  o.masked = false;
  await o.setAgentModel("claude", "claude/sonnet", m.cx);
  assert.match(o.agentMenu.error, /unknown model/, "unmasked still shows the CLI's own error text");

  // an exception mid-write is a classed summary too
  o.masked = true;
  mode = "throw";
  await o.setAgentModel("claude", "claude/sonnet", m.cx);
  assert.equal(o.agentMenu.error, "Failed to switch model", "a write exception is a classed summary while masked");
  assert.equal(o.agentMenu.error.includes("secret-person"), false);
});

test("agent menu renders its write-in-flight disable state", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const raw = args.join(" ");
      if (raw.includes("'models'")) {
        return { code: 0, stdout: "  Claude Code\n  claude/sonnet  Claude Sonnet  low/medium/high\n" };
      }
      return { code: 0, stdout: "  Claude Code  sonnet  ·  effort high  ~/.claude.json\n" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 368, height: 600 } });
  o.agents = [{ id: "claude", color: "#5e95d7" }];

  await o.openAgentMenu("claude", 0, m.cx);

  let tree = o.render(m.cx);
  let row = find(tree, "pick-model-claude/sonnet");
  assert.ok(row.__node.methods.has("on_click"), "an idle model row is clickable");
  assert.ok(!row.__node.methods.has("opacity"), "an idle model row is undimmed");
  assert.equal(find(tree, "effort-medium").__node.methods.has("on_click"), true, "an idle effort row is clickable");

  o.agentWrites.set("claude", { op: "claude/sonnet", seq: 1 });
  tree = o.render(m.cx);
  row = find(tree, "pick-model-claude/sonnet");
  assert.ok(!row.__node.methods.has("on_click"), "an agent write in flight deadens the model rows");
  assert.equal(row.__node.args.opacity, 0.55, "an agent write in flight dims the model rows");
  const effRow = find(tree, "effort-medium");
  assert.ok(!effRow.__node.methods.has("on_click"), "an agent write in flight deadens the effort rows");
  assert.equal(effRow.__node.args.opacity, 0.55, "an agent write in flight dims the effort rows");
  assert.ok(texts(find(tree, "agent-menu-popover")).includes("Applying…"), "the busy banner explains the dead rows");
  o.agentWrites.clear();
  tree = o.render(m.cx);
  row = find(tree, "pick-model-claude/sonnet");
  assert.ok(row.__node.methods.has("on_click"), "the rows go live again once the write is over");
});

test("Masked protects identities produced by seatEntry across the Stage and Requests", async () => {
  const m = await loadMod();
  const { cx } = m;
  const o = m.make({ loaded: true, offline: "", size: { width: 420, height: 600 } });
  for (const who of ["sample-account-481", "sample@example.invalid"]) {
    const r = { id: 1, agent: "codex", model: "test-model", done: true, tries: [{ who, done: true }] };
    o.routes.set(r.id, r);
    o.recompute();
    assert.equal(o.acctOf(who).name, who, "seatEntry fell back to the account identity");
    o.selectedAcct = who;
    o.hoveredAcct = who;
    o.expandedRouteId = r.id;
    const render = () => o.render(cx);
    o.masked = true;
    const masked = render();
    assert.equal(o.geometry().acctLayout.rows[0].nameW, o.estTextW("Provider", 11, true));
    for (const id of [`acct-pill-${who}`, "acct-hover-card", `req-row-${r.id}`, "clear-filter"]) {
      const node = find(masked, id);
      assert.ok(node, `${id} is rendered and the selected key still matches`);
      assert.match(texts(node).join(" "), /Provider/);
      assert.ok(!texts(node).join(" ").includes(who));
    }
    o.masked = false;
    const shown = render();
    assert.ok(texts(find(shown, "acct-hover-card")).includes(who));
    assert.ok(texts(find(shown, "clear-filter")).includes(who));
    assert.equal(o.geometry().acctLayout.rows[0].nameW, o.estTextW(who, 11, true));
  }

  const id = "sample-account-481";
  const r = { id: 1, agent: "codex", provider: id, model: "test-model", done: true, tries: [{ id }] };
  o.routes.set(r.id, r);
  o.recompute();
  assert.equal(o.acctOf(id).nameIsIdentity, true);
  o.hoveredAcct = null;
  hover(o, cx, "agent-pill-codex");
  const agentRoute = () => texts(find(o.render(cx), "agent-hover-card"))
    .filter((text) => text.endsWith(" · test-model"));
  o.masked = false;
  assert.deepEqual(agentRoute(), [`${id} · test-model`], "Shown keeps the identity fallback");
  o.masked = true;
  assert.ok(texts(find(o.render(cx), `acct-pill-${id}`)).includes("Provider"));
  assert.deepEqual(agentRoute(), ["Provider · test-model"], "Masked hides the identity repeated as the route provider");
  r.provider = "Anthropic";
  assert.deepEqual(agentRoute(), ["Anthropic · test-model"], "Masked keeps an independent provider label");
});

test("masked account labels never show an address-bearing alias while chosen aliases stay visible everywhere", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });

  // safeAcctAlias: the shared rule
  o.masked = true;
  assert.equal(o.safeAcctAlias({ alias: "secret@corp.com", user: "x" }), "", "an @-bearing alias is refused");
  assert.equal(o.safeAcctAlias({ alias: "secret@corp.com", user: "secret@corp.com" }), "");
  assert.equal(o.safeAcctAlias({ user: "sample-user", alias: "Sample-User" }), "",
    "an alias that is the address spelled again is refused whatever the casing — it leaks exactly what masked mode hides");
  assert.equal(o.safeAcctAlias({ user: "sample-user", alias: "Sample-User2" }), "Sample-User2",
    "a genuinely different casing twin is a chosen name and stays");
  assert.equal(o.safeAcctAlias({ alias: "Ultra", user: "secret@corp.com" }), "Ultra", "a chosen name carries no address");
  o.masked = false;
  assert.equal(o.safeAcctAlias({ alias: "secret@corp.com", user: "x" }), "secret@corp.com", "unmasked shows the alias as-is");

  // The hover card of a masked multi-account provider falls back to Account N
  o.masked = true;
  o.quotas = {
    anthropic: {
      name: "Anthropic",
      accounts: [
        { key: "u:a", num: 1, user: "one@corp.com", alias: "one@corp.com", left: 80, windows: [], allow: [{ label: "5h", left: 80 }] },
        { key: "u:b", num: 2, user: "two@corp.com", alias: "Ultra", left: 90, windows: [], allow: [{ label: "5h", left: 90 }] },
      ],
    },
  };
  o.quotaOpen = false;
  o.hoveredQuotaProv = "anthropic";
  const card = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
  assert.equal(card.includes("one@corp.com"), false, "no address in the masked hover card");
  assert.match(card, /Account 1/, "refused alias falls back to Account N");
  assert.match(card, /Ultra/, "a chosen alias still shows in the hover card");

  // The expanded account rows in the open panel share the same rule
  o.quotaOpen = true;
  o.expandedProviders = new Set(["anthropic"]);
  const panelTxt = texts(o.render(m.cx)).join(" ");
  assert.equal(panelTxt.includes("one@corp.com"), false, "no address in the expanded masked rows");
  assert.match(panelTxt, /Ultra/, "chosen alias shows in the expanded rows");

  // single account, no multiple numbering: the bare "Account" fallback
  o.quotas = {
    anthropic: {
      name: "Anthropic",
      accounts: [{ key: "u:a", num: 1, user: "x", alias: "one@corp.com", left: 80, windows: [], allow: [{ label: "5h", left: 80 }] }],
    },
  };
  o.quotaOpen = false;
  const solo = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
  assert.equal(solo.includes("one@corp.com"), false);
  assert.match(solo, /Account/, "single-account fallback is the bare Account label");
});

test("masked error notifications name only the provider class and HTTP reason, never the try name", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "" });
  o.masked = true;
  const now = Date.parse("2026-11-28T08:00:00Z");
  o.maybeAlertError({
    id: 301,
    agent: "codex",
    provider: "anthropic",
    done: true,
    status: 500,
    tries: [{ id: "acct-7", name: "WorkAcct", who: "secret@corp.com", provider: "anthropic", done: true, status: 500 }],
  }, now);
  assert.equal(m.notes.length, 1);
  assert.equal(m.notes[0].body.includes("WorkAcct"), false, "even a non-email try name stays out of the masked notification");
  assert.equal(m.notes[0].body.includes("secret@corp.com"), false);
  assert.match(m.notes[0].body, /Codex → anthropic \(500 Server Error\)/, "provider class + status reason only");

  // unmasked still names the account
  o.masked = false;
  o.maybeAlertError({
    id: 302,
    agent: "codex",
    provider: "anthropic",
    done: true,
    status: 502,
    tries: [{ id: "acct-8", name: "WorkAcct", who: "secret@corp.com", provider: "anthropic", done: true, status: 502 }],
  }, now + 150_000);
  assert.equal(m.notes.length, 2);
  assert.match(m.notes[1].body, /WorkAcct/);

  // a provider string that itself carries an account address is no provider
  // class either: masked mode falls back to the try's clean provider, and
  // drops the address entirely when even that carries one
  o.masked = true;
  o.maybeAlertError({
    id: 303,
    agent: "codex",
    provider: "secret@corp.com",
    done: true,
    status: 503,
    tries: [{ id: "acct-9", who: "secret@corp.com", provider: "anthropic", done: true, status: 503 }],
  }, now + 300_000);
  assert.equal(m.notes.length, 3);
  assert.equal(m.notes[2].body.includes("secret@corp.com"), false, "an @-bearing provider never reaches the notification");
  assert.match(m.notes[2].body, /Codex → anthropic \(503 Unavailable\)/, "the try's clean provider class stands in");

  const o2 = m.make({ loaded: true, offline: "" });
  o2.masked = true;
  o2.maybeAlertError({
    id: 304,
    agent: "codex",
    provider: "secret@corp.com",
    done: true,
    status: 500,
    tries: [{ id: "acct-9", provider: "second@corp.com", done: true, status: 500 }],
  }, now + 450_000);
  assert.equal(m.notes.length, 4);
  assert.equal(m.notes[3].body.includes("@"), false, "no address-bearing fallback survives either");
  assert.match(m.notes[3].body, /Codex → provider \(500 Server Error\)/, "the bare provider class is the last resort");

  // a provider string that IS the try's account name (any casing) is no
  // provider class either: the clean try-provider class stands in —
  // "WorkAcct" itself never reaches the notification
  const o3 = m.make({ loaded: true, offline: "" });
  o3.masked = true;
  o3.maybeAlertError({
    id: 305,
    agent: "codex",
    provider: "workacct",
    done: true,
    status: 500,
    tries: [{ id: "acct-10", name: "WorkAcct", who: "secret@corp.com", provider: "anthropic", done: true, status: 500 }],
  }, now + 600_000);
  assert.equal(m.notes.length, 5);
  assert.equal(m.notes[4].body.includes("WorkAcct"), false, "the account-named provider never reaches the masked notification");
  assert.equal(m.notes[4].body.includes("workacct"), false, "not in any casing either");
  assert.match(m.notes[4].body, /Codex → anthropic \(500 Server Error\)/, "the clean try-provider class stands in for the account-named provider");
});

test("cross-restart trace replies through the real refresh path: adoption resets once, stale generations never apply", async () => {
  // Driven through refreshAll — the production call site — so the sentAfter/
  // sentGen capture at send time is what the test exercises, not a hand-picked
  // option object. The one thing refreshAll cannot produce is two overlapping
  // replies (it single-flights): the production overlap is the long-poll loop's
  // in-flight request crossing a restart. Those two stale replies are applied
  // with exactly the option shape poll()/refreshAll pass, noted inline.
  let tracePayload = null;
  const traceCalls = [];
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const u = args.find((x) => String(x).includes("http://")) || "";
      if (u.includes("/quotas")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      traceCalls.push(u);
      return { code: 0, stdout: JSON.stringify(tracePayload) };
    },
  });
  const o = m.make({ loaded: true, offline: "", seq: 49, pid: 100 });
  const tr = (pid, seq, routes, ids) => ({ object: "trace", pid, seq, routes, ids, totals: { requests: 1, rerouted: 0, errors: 0 } });
  const doneRoute = (id, agent = "codex") => ({
    id, agent, done: true, status: 200, time: new Date().toISOString(), ms: 100,
    tries: [{ id: `seat-${id}`, done: true, status: 200 }],
  });

  // generation 0, pid 100 owns the stage — the request goes out with after=49,
  // the sequence number read off the live state at send time
  tracePayload = tr(100, 50, [doneRoute(1)], [1]);
  await o.refreshAll(m.cx);
  assert.ok(traceCalls[0].includes("after=49"), "the call site captures the live seq at send time");
  assert.equal(o.traceGen, 0, "same-process data is no generation change");
  assert.ok(o.routes.has(1));

  // The gateway restarts as pid 200. The FIRST answer of the new process — its
  // request went out before any generation change, sentGen 0 == traceGen 0 —
 // starts generation 1 and clears the old routes exactly once.
  tracePayload = tr(200, 10, [doneRoute(50)], [50]);
  await o.refreshAll(m.cx);
  assert.equal(o.pid, 200);
  assert.equal(o.traceGen, 1, "adopting the new process is one generation change");
  assert.equal(o.routes.has(1), false, "the old generation's routes are cleared once");
  assert.ok(o.routes.has(50));

  // The new process carries on: its next answer went out with sentGen 1 —
  // the generation now in charge — applies in full, with no second clear.
  tracePayload = tr(200, 11, [doneRoute(50), doneRoute(51)], [50, 51]);
  await o.refreshAll(m.cx);
  assert.equal(o.traceGen, 1, "routine answers of the adopted process never reset the generation again");
  assert.equal(o.seq, 11);
  assert.ok(o.routes.has(51), "same-generation data is applied, not dropped");

  // A reply of the DEAD process crosses the adoption (the long-poll overlap):
  // its request went out at sentGen 0, so it is dropped outright — even though
  // it carries new-process-looking data, and even though it is a real trace.
  o.applyTraceSnapshot(tr(100, 52, [doneRoute(1), doneRoute(2)], [1, 2]), m.cx, { sentAfter: 50, sentGen: 0 });
  assert.equal(o.seq, 11, "a stale-generation reply never rolls seq back");
  assert.equal(o.pid, 200, "a stale-generation reply never rolls pid back");
  assert.equal(o.routes.has(1), false, "dead-generation routes never overwrite the live one");
  assert.equal(o.routes.has(2), false);
  assert.ok(o.routes.has(51), "the live generation's routes survive the stale reply");

  // Same-pid restart: the gateway comes back with the pid unchanged (pid reuse,
  // or a supervisor keeping the slot) and its sequence starts over. The answer
  // that reports it went out at sentGen 1 == traceGen 1, so it applies — and
  // the reset seq is what starts generation 2 and clears exactly once.
  tracePayload = tr(200, 3, [doneRoute(70)], [70]);
  await o.refreshAll(m.cx);
  assert.equal(o.traceGen, 2, "a same-pid restart is a generation change too: the seq reset gives it away");
  assert.equal(o.seq, 3);
  assert.equal(o.routes.has(50), false, "the pre-restart routes are cleared once");
  assert.ok(o.routes.has(70));

  // The lingering pre-restart reply of that same pid — captured at sentGen 1
  // before the restart was known — is a generation behind now: dropped, however
  // genuine its process id looks.
  o.applyTraceSnapshot(tr(200, 4, [doneRoute(50), doneRoute(71)], [50, 71]), m.cx, { sentAfter: 3, sentGen: 1 });
  assert.equal(o.seq, 3, "the same-pid stale reply never rolls seq forward over the restart");
  assert.equal(o.routes.has(50), false, "pre-restart routes of the same pid never come back");
  assert.equal(o.routes.has(71), false);
  assert.ok(o.routes.has(70), "the post-restart generation survives the stale reply");

  // No restart anywhere: an ordinary newer snapshot of the live generation applies at once.
  tracePayload = tr(200, 4, [doneRoute(70), doneRoute(71)], [70, 71]);
  await o.refreshAll(m.cx);
  assert.equal(o.seq, 4, "routine same-generation updates apply immediately");
  assert.equal(o.traceGen, 2);
  assert.ok(o.routes.has(71));

  // The production overlap in full: a long-poll request of the old generation
  // is genuinely still in flight when refreshAll adopts the new gateway. Its
  // late answer — non-trace, unparseable, or a refusal — describes the dead
  // process and must never take the live one off the air.
  const pending = [];
  let pollError = null;
  const m2 = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const u = args.find((x) => String(x).includes("http://")) || "";
      if (u.includes("/quotas")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      if (u.includes("wait=1")) {
        await new Promise((res) => pending.push(res));
        if (pollError) throw new Error(pollError);
        return { code: 0, stdout: JSON.stringify({ error: { message: "old gateway gone" } }) };
      }
      return { code: 0, stdout: JSON.stringify(tracePayload) };
    },
  });
  const op = m2.make({ loaded: true, offline: "", seq: 49, pid: 100 });
  void op.poll(m2.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pending.length, 1, "the long-poll request of generation 0 is genuinely in flight");

  // the restart lands through the real refresh path while the poll hangs
  tracePayload = tr(200, 10, [doneRoute(90)], [90]);
  await op.refreshAll(m2.cx);
  assert.equal(op.traceGen, 1, "the new process is adopted while the old poll is still out");
  assert.ok(op.routes.has(90), "the live gateway's routes are applied");
  assert.equal(op.loaded, true);
  assert.equal(op.offline, "");

  // the stale poll answers with a non-trace error body: dropped outright —
  // the live gateway is not written offline and its rows are not cleared
  pending.splice(0).forEach((res) => res());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(op.offline, "", "a stale-generation non-trace reply never takes the new gateway offline");
  assert.equal(op.loaded, true, "the live stage stays loaded");
  assert.ok(op.routes.has(90), "the live routes survive the stale reply");

  // a stale REFUSAL (the dead process is unreachable) is dropped the same way
  pollError = "old gateway unreachable";
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(pending.length >= 1, "the poll loop re-armed after the dropped non-trace answer");
  pending.splice(0).forEach((res) => res());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(op.offline, "", "a stale-generation refusal never takes the new gateway offline either");
  assert.equal(op.loaded, true);
  assert.ok(op.routes.has(90));
  pollError = null;
});

test("providers gone from a valid quota snapshot lose their burn-rate history and alert tier; invalid payloads keep everything", async () => {
  const realNow = Date.now;
  let now = Date.parse("2026-11-28T08:00:00Z");
  Date.now = () => now;
  try {
    const m = await loadMod({ home: ROOT });
    const o = m.make({ loaded: true, offline: "" });

    o.quotas = {
      codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 30 }] }] },
      gemini: { name: "Gemini", accounts: [{ allow: [{ label: "5h", left: 40 }] }] },
    };
    o.recordQuotaTelemetry(now);
    now += 30 * 60 * 1000;
    o.recordQuotaTelemetry(now);
    assert.ok(o.quotaHistory.has("codex") && o.quotaHistory.has("gemini"));
    assert.ok(o.prevQuotaTier.has("codex") && o.prevQuotaTier.has("gemini"));

    // a valid snapshot without gemini: its history AND its tier are gone
    o.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 25 }] }] } };
    o.recordQuotaTelemetry(now);
    assert.ok(!o.quotaHistory.has("gemini"), "vanished provider loses its burn-rate history");
    assert.ok(!o.prevQuotaTier.has("gemini"), "vanished provider loses its alert tier");
    assert.ok(!o.prevQuotaLeft.has("gemini"), "vanished provider loses its previous reading");
    assert.ok(o.quotaHistory.has("codex"), "surviving providers are untouched");

    // a valid EMPTY snapshot: everything is cleaned
    o.quotas = o.groupQuotaEntries([], now);
    assert.deepEqual(Object.keys(o.quotas), []);
    o.recordQuotaTelemetry(now);
    assert.equal(o.quotaHistory.size, 0, "a valid empty snapshot clears every provider");
    assert.equal(o.prevQuotaTier.size, 0);

    // an invalid payload never reaches recordQuotaTelemetry: the last state stands
    const m2 = await loadMod({
      home: ROOT,
      exec: async () => ({ code: 0, stdout: JSON.stringify({ error: { message: "bad payload" } }) }),
    });
    const o2 = m2.make({ loaded: true, offline: "" });
    o2.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 30 }] }] } };
    o2.recordQuotaTelemetry(now);
    const histBefore = o2.quotaHistory.get("codex").length;
    await assert.rejects(o2.fetchQuotas(m2.cx), /bad payload/);
    assert.ok(o2.quotaHistory.has("codex"));
    assert.equal(o2.quotaHistory.get("codex").length, histBefore, "a failed fetch changes nothing");

    // burnRateOf prunes a stale provider out of quotaHistory on read — and
    // the cleanup must then still find the residue in the other two tables:
    // the scan is over the union of all three, or a re-added provider would
    // inherit a decline tier its history no longer explains
    const o3 = m.make({ loaded: true, offline: "" });
    o3.quotas = { codex: { name: "Codex", accounts: [{ allow: [{ label: "5h", left: 10 }] }] } };
    o3.recordQuotaTelemetry(now);
    assert.ok(o3.prevQuotaTier.has("codex"), "the provider carries an alert tier while present");
    now += 61 * 60 * 1000;
    o3.burnRateOf("codex", now); // read-side pruning: quotaHistory drops the stale points
    assert.equal(o3.quotaHistory.has("codex"), false, "burnRateOf pruned the stale history on read");
    assert.ok(o3.prevQuotaTier.has("codex") && o3.prevQuotaLeft.has("codex"),
      "the tier and the previous reading survive the read-side prune — until the cleanup pass");
    o3.quotas = {};
    o3.recordQuotaTelemetry(now);
    assert.equal(o3.prevQuotaTier.has("codex"), false, "the residue tier is cleaned even with no history entry left to scan");
    assert.equal(o3.prevQuotaLeft.has("codex"), false, "the residue reading is cleaned even with no history entry left to scan");
  } finally {
    Date.now = realNow;
  }
});

test("expanded account bars read a reported {left: 0, windows: []} as Exhausted, aligned with the hover card", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });
  const mkQuotas = (left) => ({
    codex: {
      name: "Codex",
      accounts: [
        { key: "u:a", num: 1, alias: "Pro", user: "one@corp.com", left, windows: [], allow: [{ label: "5h", left }] },
        { key: "u:b", num: 2, alias: "Ultra", user: "two@corp.com", left: 80, windows: [], allow: [{ label: "5h", left: 80 }] },
      ],
    },
  });
  o.masked = true;
  o.quotaOpen = true;
  o.expandedProviders = new Set(["codex"]);
  o.expandedAccounts = new Set(["codex::u:a"]);

  o.quotas = mkQuotas(0);
  const zeroTxt = texts(o.render(m.cx)).join(" ");
  assert.match(zeroTxt, /Exhausted/, "an account at exactly 0 reads as exhausted in the expanded bars");
  assert.equal(zeroTxt.includes("Plenty Of Juice"), false, "never the green plenty-of-juice line");

  o.quotas = mkQuotas(0.4);
  const fracTxt = texts(o.render(m.cx)).join(" ");
  assert.match(fracTxt, /Exhausted/, "0.4 rounds to 0, so it is exhausted — the same rounding the hover card uses");

  o.quotas = mkQuotas(3);
  const someTxt = texts(o.render(m.cx)).join(" ");
  assert.equal(someTxt.includes("Exhausted"), false, "a remaining share is not exhausted");
});

test("adaptive light-theme status palette, narrow model-only badge fallback, and P2 interaction hints", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 340, height: 600 } });

  // 1. P0: quotaRead switches to AA high-contrast colors on light theme while preserving dark defaults
  const lightRead = o.quotaRead([{ left: 80 }, { left: 20 }, { left: 5 }], false, { surface: "#ffffff" });
  const darkRead = o.quotaRead([{ left: 80 }, { left: 20 }, { left: 5 }], false, { surface: "#1c1d21" });
  assert.equal(lightRead.segs[0].color, "#dc2626");
  assert.equal(darkRead.segs[0].color, "#e26a6a");
  const lightOk = o.quotaRead([{ left: 80 }], false, { surface: "#ffffff" });
  assert.equal(lightOk.segs[0].color, "#15803d");

  // 2. P1: when group + model would starve the model name below 26px, show clean model name alone
  o.agents = [{ id: "claude", color: "#d97757" }, { id: "pi", color: "#5aa66c" }];
  o.accounts = [{ key: "ai-studio", name: "Google AI Studio", model: "gemini-2.5-pro" }];
  o.size = { width: 290, height: 600 };
  o.routes.set(1, {
    id: 1,
    agent: "pi",
    group: { ref: "group/very-long-coding-pool" },
    model: "group/very-long-coding-pool",
    served: "gemini-2.5-pro",
    provider: "Google AI Studio",
    time: new Date().toISOString(),
    done: true,
    status: 200,
    tokens: 1200,
    ms: 900,
    tries: [{ id: "ai-studio", name: "Google AI Studio", status: 200, ms: 900, done: true }],
  });

  // 3. P2: hovered CLI-capable agent shows `⋯`, clickable local gateway shows `↗`
  o.hoveredAgent = "claude";
  const tree = o.render(m.cx);
  assert.ok(texts(find(tree, "req-row-1")).includes("gemini-2.5-pro"), "clean model name survives without group truncation");
  assert.ok(texts(find(tree, "agent-pill-claude")).includes("⋯"), "hovered CLI agent pill shows ⋯ hint");
  // The permanent ↗ beside the title is gone: the title now carries it in its
  // hover tooltip instead, so the resting header stays one quiet line.
  assert.ok(!texts(find(tree, "open-magpie")).includes("↗"), "no permanent ↗ glyph beside the title");
  assert.match(find(tree, "open-magpie").__node.args.tooltip, /Open Magpie ↗/);
  assert.ok(find(tree, "open-magpie").__node.methods.has("cursor_pointer"), "a clickable gateway still marks the title clickable");
  const openMagpieNode = find(tree, "open-magpie").__node;
  assert.equal(openMagpieNode.args.text_color, "#808080", "parent #open-magpie owns base text_color so hover can override");
  assert.equal(openMagpieNode.kids[0].__node.methods.has("text_color"), false, "Magpie title child inherits hover text_color");

  // 4. P2 anti-cases: non-CLI agent or remote (non-writable) mode suppresses `⋯`
  o.agents = [{ id: "unknown-bot", color: "#5aa66c" }];
  o.hoveredAgent = "unknown-bot";
  const nonCliTree = o.render(m.cx);
  assert.equal(texts(find(nonCliTree, "agent-pill-unknown-bot")).includes("⋯"), false, "non-CLI agent never shows ⋯");

  o.agents = [{ id: "claude", color: "#d97757" }];
  o.hoveredAgent = "claude";
  o.remote = "prod-box";
  o.baseUrl = "http://10.0.0.5:3425";
  const remoteTree = o.render(m.cx);
  assert.equal(texts(find(remoteTree, "agent-pill-claude")).includes("⋯"), false, "non-writable remote mode suppresses ⋯");
  assert.ok(!texts(find(remoteTree, "open-magpie")).includes("↗"), "non-clickable remote gateway omits ↗");
  assert.doesNotMatch(find(remoteTree, "open-magpie").__node.args.tooltip, /Open Magpie ↗/);
  assert.ok(!find(remoteTree, "open-magpie").__node.methods.has("cursor_pointer"), "and the title is not clickable there");
});

test("full light-theme render() handles short/alpha/invalid hexes, narrow fallbackBadge, Timing contrast, and diagnostic edge cases", async () => {
  // surface="#ffffff14" (low alpha <0.5 -> skipped) + background="#fff" (3-digit light hex -> light theme!)
  const m = await loadMod({
    home: ROOT,
    theme: { surface: "#ffffff14", background: "#fff", border: "#e0e2e8", foreground: "#18181b", muted: "#52525b", dim: "#71717a", accent: "#2563eb", raised: "#f1f2f5", canvas: "#f6f7f9", selected: "#dbeafe" },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 246, height: 600 } });

  // Invalid/transparent hex edge cases and `canvas` / `raised` fallback in quotaRead
  assert.equal(o.quotaRead([{ left: 80 }], false, { surface: "transparent", background: "#fff" }).segs[0].color, "#15803d");
  assert.equal(o.quotaRead([{ left: 80 }], false, { surface: "#ffffff14", canvas: "#f6f7f9" }).segs[0].color, "#15803d");
  assert.equal(o.quotaRead([{ left: 80 }], false, { surface: "transparent", canvas: "#ffffff14", raised: "#f1f2f5", background: "#111" }).segs[0].color, "#15803d");
  assert.equal(o.quotaRead([{ left: 80 }], false, { surface: "#f_", background: "#111" }).segs[0].color, "#34d399");

  o.agents = [{ id: "antigravity", color: "#5aa66c" }, { id: "codex", color: "#858ad7" }];
  o.accounts = [{ key: "ai-studio", name: "Google AI Studio", model: "gemini-2.5-pro" }];

  // Route 1: active at narrow width (long agent+provider drops badge off line 1 -> fallbackBadge on line 2 uses preferModelOnly)
  o.routes.set(1, {
    id: 1,
    agent: "antigravity",
    group: { ref: "group/very-long-routing-pool" },
    model: "group/very-long-routing-pool",
    served: "gemini-2.5-pro",
    provider: "Google AI Studio",
    time: new Date().toISOString(),
    done: false,
    tries: [{ id: "ai-studio", name: "Google AI Studio", done: false }],
  });
  // Route 2: done + expanded with pWin=0 (Prompt), decimal ms (fmtMs rounds), light-theme Timing colors
  o.routes.set(2, {
    id: 2,
    agent: "codex",
    model: "gpt-5.4",
    served: "gpt-5.4",
    time: new Date(Date.now() - 5000).toISOString(),
    done: true,
    status: 200,
    tokens: 5000,
    in: 4000,
    out: 1000,
    ms: 423.7,
    masking: 40,
    ttft: 140,
    prompt: { tokens: 4000, window: 0, turns: 5, parts: [{ kind: "chat", tokens: 4000 }] },
    tries: [{ id: "ai-studio", name: "Google AI Studio", status: 200, ms: 423.7, done: true }],
  });
  // Route 3: done + failed so filter-active + filter-errors both render at W=246 without recent clutter
  o.routes.set(3, {
    id: 3,
    agent: "codex",
    model: "gpt-5.4",
    served: "gpt-5.4",
    time: new Date(Date.now() - 10000).toISOString(),
    done: true,
    status: 429,
    tokens: 0,
    ms: 500,
    tries: [{ id: "ai-studio", name: "Google AI Studio", status: 429, ms: 500, done: true }],
  });
  o.expandedRouteId = 2;

  const tree = o.render(m.cx);
  const r1Line2 = texts(find(tree, "req-row-1").__node.kids[1]);
  assert.ok(r1Line2.includes("Waiting"), "W=246 active row shows phase on line 2");
  // Now force line-1 badge overflow (W=165, long provider) to test line-2 fallbackBadge preferModelOnly
  o.size = { width: 165, height: 600 };
  o.accounts = [{ key: "ai-studio", name: "Enterprise AI Gateway", model: "gemini-2.5-pro" }];
  o.routes.get(1).provider = "Enterprise AI Gateway";
  o.routes.get(1).tries[0].name = "Enterprise AI Gateway";
  const narrowTree = o.render(m.cx);
  const narrowL2 = texts(find(narrowTree, "req-row-1").__node.kids[1]);
  assert.ok(narrowL2.includes("gemini-2.5-pro"), `line 2 fallbackBadge preserves clean model at W=165: ${narrowL2.join(" | ")}`);
  o.size = { width: 246, height: 600 };
  const r2Row = find(tree, "req-row-2");
  const r2Text = texts(r2Row);
  const collectBgs = (n, out = []) => {
    const nd = n?.__node;
    if (!nd) return out;
    if (nd.args?.bg !== undefined) out.push(nd.args.bg);
    for (const k of nd.kids || []) collectBgs(k, out);
    return out;
  };
  const r2Bgs = collectBgs(r2Row);
  assert.ok(r2Text.includes("Prompt"), "pWin=0 switches title from Context to Prompt");
  assert.ok(r2Text.includes("424ms total"), `Timing header rounds decimal ms: ${r2Text.join(" | ")}`);
  assert.ok(r2Bgs.includes("#94a3b8"), "light theme Timing Mask bar uses #94a3b8");
  assert.ok(r2Bgs.includes("#64748b"), "light theme Timing Net bar uses #64748b");
  assert.ok(r2Bgs.includes("#2563eb"), "light theme Timing Stream bar uses #2563eb");
  assert.equal(find(tree, "filter-active").__node.args.text_color, "#b45309", "light theme active filter uses #b45309");
  assert.equal(find(tree, "filter-errors").__node.args.text_color, "#dc2626", "light theme error filter uses #dc2626");
  assert.equal(texts(tree).includes("2 recent"), false, "narrow W=246 hides `recent` text when active/err capsules are shown");
  assert.notEqual(find(tree, "toggle-masked"), null, "Masked toggle remains rendered at W=246");

  // Selected + hovered CLI agent pill matches selected background (`t.selected`) on its `⋯` badge
  o.selectedAgent = "codex";
  o.hoveredAgent = "codex";
  const selTree = o.render(m.cx);
  const codexPill = find(selTree, "agent-pill-codex").__node;
  const hintKid = codexPill.kids.find((k) => texts(k).includes("⋯"));
  assert.ok(hintKid, "selected + hovered CLI agent pill renders ⋯ hint");
  assert.equal(hintKid.__node.args.bg, "#dbeafe", "⋯ badge background matches t.selected when pill is selected");

  // Light-theme green dots use harmonized pal.okDot (#16a34a) while text keeps AA pal.ok (#15803d),
  // and non-routing kind badges (e.g. "guardian") use high-contrast indigo accents in row and detail drawer
  o.routes.set(3, {
    id: 3, agent: "codex", kind: "guardian", model: "gpt-6.2-sol", served: "gpt-6.2-sol",
    provider: "ChatGPT", time: new Date().toISOString(), done: true, status: 200, tokens: 1200, ms: 500,
    tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 500, done: true }],
  });
  o.routes.set(4, {
    id: 4, agent: "codex", kind: "routing", model: "gpt-6.2-astra", served: "gpt-6.2-astra",
    provider: "ChatGPT", time: new Date().toISOString(), done: true, status: 200, tokens: 1500, ms: 600,
    tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 600, done: true }],
  });
  o.selectedAgent = null;
  o.hoveredAgent = null;
  o.expandedRouteId = 3;
  const lightDotTree = o.render(m.cx);
  assert.equal(find(lightDotTree, "req-dot-3").__node.args.bg, "#16a34a", "light theme ok req-dot uses #16a34a");
  assert.equal(find(lightDotTree, "gateway-toggle-dot").__node.args.bg, "#16a34a", "light theme gateway dot uses #16a34a");
  const reqKind3 = find(lightDotTree, "req-kind-3");
  assert.ok(reqKind3, "guardian row renders #req-kind-3");
  assert.deepEqual(texts(reqKind3), ["guard"]);
  assert.equal(reqKind3.__node.args.text_color, "#4338CA");
  assert.equal(reqKind3.__node.methods.has("font_medium"), true);
  const detailKind3 = find(lightDotTree, "detail-kind-3");
  assert.ok(detailKind3, "expanded guardian detail renders #detail-kind-3");
  assert.deepEqual(texts(detailKind3), ["guardian"]);
  assert.equal(detailKind3.__node.args.text_color, "#4338CA");
  assert.equal(detailKind3.__node.methods.has("font_medium"), true);
  assert.equal(find(lightDotTree, "req-kind-4"), null, "plain routing row omits #req-kind-4");
  o.expandedRouteId = 4;
  const routingDetailTree = o.render(m.cx);
  const detailKind4 = find(routingDetailTree, "detail-kind-4");
  assert.ok(detailKind4, "expanded routing detail renders #detail-kind-4");
  assert.equal(detailKind4.__node.args.text_color, "#18181b", "plain routing detail badge uses t.foreground");

  // Dark theme keeps #34d399 dots and uses #A5B4FC indigo for guardian kind badges
  const mDark = await loadMod({ home: ROOT });
  const oDark = mDark.make({ loaded: true, offline: "", configReady: true, size: { width: 320, height: 600 } });
  oDark.routes.set(3, {
    id: 3, agent: "codex", kind: "guardian", model: "gpt-6.2-sol", served: "gpt-6.2-sol",
    provider: "ChatGPT", time: new Date().toISOString(), done: true, status: 200, tokens: 1200, ms: 500,
    tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 500, done: true }],
  });
  oDark.expandedRouteId = 3;
  const darkTree = oDark.render(mDark.cx);
  assert.equal(find(darkTree, "req-dot-3").__node.args.bg, "#34d399", "dark theme ok req-dot stays #34d399");
  assert.equal(find(darkTree, "req-kind-3").__node.args.text_color, "#A5B4FC", "dark theme guardian row badge uses #A5B4FC");
  assert.equal(find(darkTree, "detail-kind-3").__node.args.text_color, "#A5B4FC", "dark theme guardian detail badge uses #A5B4FC");

  // Light-theme quota windows: a healthy window fills with pal.okDot (#16a34a)
  // and prints its percentage in AA pal.ok text (#15803d), while a 10 <= left
  // < 30 warning window keeps pal.warn (#b45309) — never the pulse yellow.
  o.quotaOpen = true;
  o.expandedProviders = new Set(["codex"]);
  o.expandedAccounts = new Set(["codex::u:w"]);
  const mkWarnQuotas = (left) => ({
    codex: {
      name: "Codex",
      accounts: [{ key: "u:w", num: 1, left, windows: [{ name: "5h", left, remaining: left }], allow: [{ label: "5h", left }] }],
    },
  });
  o.quotas = mkWarnQuotas(80);
  const okBars = o.render(m.cx);
  const okFill = collectBgs(find(okBars, "quota-body"));
  assert.ok(okFill.includes("#16a34a"), `light theme left=80 window bar fills with pal.okDot #16a34a: ${okFill.join(",")}`);
  assert.ok(texts(okBars).includes("80%"), "light theme left=80 window prints 80%");
  const pctNode = (() => {
    const out = [];
    const walk = (n) => {
      const nd = n?.__node;
      if (!nd) return;
      if (nd.args?.text_color === "#15803d" && texts(n).join(" ").includes("80%")) out.push(nd.args.text_color);
      for (const k of nd.kids || []) walk(k);
    };
    walk(find(okBars, "quota-body"));
    return out;
  })();
  assert.deepEqual(pctNode, ["#15803d"], "light theme window percentage text uses AA pal.ok #15803d");

  o.quotas = mkWarnQuotas(20);
  const warnBars = o.render(m.cx);
  assert.ok(collectBgs(find(warnBars, "quota-body")).includes("#b45309"),
    "light theme left=20 window bar warns with pal.warn #b45309, not the pulse color");
  assert.equal(collectBgs(find(warnBars, "quota-body")).includes("#d97706"), false,
    "light theme warn window never uses the dark-theme pulse #d97706");

  // Dark theme: left=20 bar fill and warning text stay pal.warn (#d4b06a)
  oDark.quotaOpen = true;
  oDark.expandedProviders = new Set(["codex"]);
  oDark.expandedAccounts = new Set(["codex::u:w"]);
  oDark.quotas = mkWarnQuotas(20);
  const darkWarnTree = oDark.render(mDark.cx);
  const darkWarnBgs = collectBgs(darkWarnTree);
  assert.ok(darkWarnBgs.includes("#d4b06a"), "dark theme left=20 window bar warns with pal.warn #d4b06a, not pal.pulse #facc15");
  assert.equal(darkWarnBgs.includes("#facc15"), false, "dark theme warn window never switches to the pulse color");
});

test("checking() guard suppresses spawns, timers, and exec calls during herdr-app check", async () => {
  let execCount = 0;
  const m = await loadMod({
    home: ROOT,
    checking: () => true,
    exec: async () => { execCount += 1; return { code: 0, stdout: "" }; },
  });
  const o = m.make();
  assert.equal(m.cx.spawns.length, 0, "checking() registers no background spawns");
  assert.equal(m.cx.timers.length, 0, "checking() registers no background timers");
  assert.equal(execCount, 0, "checking() runs zero exec calls");
  assert.doesNotThrow(() => o.render(m.cx));
});

test("visibility-aware frame timer and polling pause when hidden and resume immediately on reveal", async () => {
  let winVisible = false;
  let layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  const execCalls = [];
  const quotaSleeps = [];
  let traceWaitDef = null;
  let onTraceWait = null;
  let onQuotaSleep = null;
  let quotaCount = 0;

  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    layout: () => layoutDoc,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      execCalls.push(joined);
      if (joined.includes("/v1/magpie/quotas")) {
        quotaCount += 1;
        return { code: 0, stdout: JSON.stringify({ data: [] }) };
      }
      if (joined.includes("/v1/magpie/trace")) {
        traceWaitDef = deferred();
        onTraceWait?.();
        await traceWaitDef.promise;
        return { code: 0, stdout: JSON.stringify({ object: "trace", seq: 1, totals: { requests: 0, rerouted: 0, errors: 0 }, routes: [] }) };
      }
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = (ms) => {
    if (ms >= 60000) {
      return new Promise((res) => {
        quotaSleeps.push({ ms, res });
        onQuotaSleep?.();
      });
    }
    return Promise.resolve();
  };

  const o = m.make({ configReady: true, offline: "" });
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);
  assert.ok(frameTimer, "33ms frame timer registered");

  let parkedCount = 0;
  let parkedTarget = 0;
  let parkedSignal = null;
  const origWait = o.waitForResume.bind(o);
  o.waitForResume = () => {
    parkedCount += 1;
    if (parkedTarget && parkedCount >= parkedTarget) parkedSignal?.resolve();
    return origWait();
  };
  const nextParked = async (target, fn) => {
    parkedCount = 0;
    parkedTarget = target;
    const d = deferred();
    parkedSignal = d;
    fn();
    await d.promise;
    parkedSignal = null;
  };

  // Give an active route so frame timer would normally tick once a second
  o.routes.set(1, { id: 1, agent: "claude", time: new Date(Date.now() - 2000).toISOString(), done: false, tries: [] });
  o.lastSecTick = 0;
  const beforeDraw = m.cx.redraws;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while window.visible === false");

  // Window visible, but panel hidden -> still skips
  winVisible = true;
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "routing", content: { mod: "routing" } }] }] };
  o._visCache.at = 0;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while panel is hidden");

  // Panel shown, but stack active is "files" -> skips
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "files", children: [{ id: "files", content: { mod: "files" } }, { id: "routing", content: { mod: "routing" } }] }] }] };
  o._visCache.at = 0;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while another tab in panel-body is active");

  // Layout has no routing entry (standalone/bridge/minimal layout) -> allowed
  layoutDoc = { id: "root", children: [] };
  o._visCache.at = 0;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, beforeDraw + 1, "runs frame redraw when routing is visible or absent from layout");

  // poll() & pollQuota() park cleanly while hidden with !alertsEnabled
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "routing", content: { mod: "routing" } }] }] };
  o.alertsEnabled = false;
  await nextParked(2, () => {
    void o.poll(m.cx);
    void o.pollQuota(m.cx);
  });
  assert.equal(o.pollPaused, true, "poll parks while panel is hidden with alerts off");
  assert.equal(o.quotaPaused, true, "pollQuota parks while panel is hidden with alerts off");
  assert.equal(execCalls.length, 0, "zero exec calls while paused");

  // Toggling alerts on while window is visible (with backgroundPolling="all") wakes paused loops immediately
  o.backgroundPolling = "all";
  const wakeTrace1 = deferred();
  const wakeQuota1 = deferred();
  onTraceWait = () => wakeTrace1.resolve();
  onQuotaSleep = () => wakeQuota1.resolve();
  o.toggleAlerts(m.cx);
  await Promise.all([wakeTrace1.promise, wakeQuota1.promise]);
  assert.equal(quotaCount, 1, "pollQuota woke on alertsEnabled toggle");
  assert.equal(quotaSleeps.at(-1)?.ms, 300000, "uses slowed 5m quota interval while panel is hidden with alerts ON");
  assert.ok(traceWaitDef, "poll woke and sent trace request");
  assert.equal(o.pollPaused, false);

  // Now hide window entirely and resolve pending trace & quota sleeps -> both loops park cleanly
  winVisible = false;
  await nextParked(2, () => {
    traceWaitDef.resolve();
    traceWaitDef = null;
    quotaSleeps.splice(0).forEach((s) => s.res());
  });
  assert.equal(o.pollPaused, true, "poll parks again when window becomes invisible");
  assert.equal(o.quotaPaused, true, "pollQuota parks again when window becomes invisible");

  // Revealing panel wakes both loops on heartbeat without mutating host scheduling inside render()
  winVisible = true;
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  const wakeTrace2 = deferred();
  const wakeQuota2 = deferred();
  onTraceWait = () => wakeTrace2.resolve();
  onQuotaSleep = () => wakeQuota2.resolve();
  o._lastHiddenProbeAt = 0;
  o.onIdleHeartbeat(m.cx);
  await Promise.all([wakeTrace2.promise, wakeQuota2.promise]);
  assert.equal(o.pollPaused, false, "heartbeat wakes paused poll when panel becomes visible");
  assert.equal(quotaCount, 2, "heartbeat wakes paused pollQuota too");
  assert.equal(quotaSleeps.at(-1)?.ms, 60000, "restores 60s quota interval while panel is visible");
  assert.ok(traceWaitDef, "resumed trace polling after render");

  // Park both background loops before exiting test cleanly
  winVisible = false;
  await nextParked(2, () => {
    traceWaitDef.resolve();
    quotaSleeps.splice(0).forEach((s) => s.res());
  });
});

test("gateway.json auto-discovery adopts dynamic loopback ports for telemetry while scoping CLI writes to default local gateway", async () => {
  const noCfgHome = tmpdir("gwdisc");
  const m = await loadMod({
    home: noCfgHome,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        return { code: 0, stdout: JSON.stringify({ addr: "0.0.0.0:4425", pid: 991, serves: "app", version: "0.1.5000" }), stderr: "" };
      }
      if (joined.includes("providers.json")) return { code: 0, stdout: "{}" };
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ offline: "" });
  await o.initTarget(m.cx);
  assert.equal(o.baseUrl, "http://127.0.0.1:4425", "normalizes 0.0.0.0:4425 from gateway.json to 127.0.0.1:4425");
  assert.equal(o.remoteLabel, "localhost · 127.0.0.1:4425");
  // Auto-discovered custom loopback port restores CLI controls when !explicitBaseUrl
  assert.equal(o.cliControlState().targetOk, true, "discovered custom loopback port enables CLI controls");
  assert.equal(o.cliControlState().writable, false, "writable stays false while reconnecting");
  o.offline = "";
  assert.equal(o.cliControlState().writable, true, "writable unlocks once connected");

  // gateway.json pointing at default port 3425 (via 0.0.0.0:3425) keeps CLI controls enabled
  const mDef = await loadMod({
    home: tmpdir("gwdef"),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        return { code: 0, stdout: JSON.stringify({ addr: "0.0.0.0:3425", pid: 992 }), stderr: "" };
      }
      if (joined.includes("providers.json")) return { code: 0, stdout: "{}" };
      return { code: 0, stdout: "" };
    },
  });
  const oDef = mDef.make({ offline: "" });
  await oDef.initTarget(mDef.cx);
  assert.equal(oDef.baseUrl, "http://127.0.0.1:3425");
  assert.equal(oDef.cliControlState().targetOk, true);
  assert.equal(oDef.cliControlState().writable, true);

  // Explicit baseUrl in config.json wins over gateway.json
  const expHome = tmpdir("gwexp");
  fs.mkdirSync(path.join(expHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(expHome, "mods/routing/config.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:3999" }));
  let probedGw = false;
  const mExp = await loadMod({
    home: expHome,
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("gateway.json")) probedGw = true;
      return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) };
    },
  });
  const oExp = mExp.make({ offline: "" });
  await oExp.initTarget(mExp.cx);
  assert.equal(oExp.baseUrl, "http://127.0.0.1:3999");
  assert.equal(probedGw, false, "explicit baseUrl skips gateway.json probe");
  assert.equal(oExp.cliControlState().targetOk, false, "explicit non-default loopback port keeps CLI controls read-only");
  assert.equal(oExp.cliControlState().writable, false);

  // Rejects non-loopback gateway.json addresses, accepts [::]:4525 & :4525
  for (const [payload, expected] of [
    ['{"addr":"10.0.0.9:3425"}', "http://127.0.0.1:3425"],
    ['{"url":"https://evil.test:3425"}', "http://127.0.0.1:3425"],
    ['{"addr":"[::]:4525"}', "http://127.0.0.1:4525"],
    ['{"addr":"[::1]:4625"}', "http://[::1]:4625"],
    ['{"addr":":4725"}', "http://127.0.0.1:4725"],
  ]) {
    const mCase = await loadMod({
      home: tmpdir("gwcase"),
      exec: async () => ({ code: 0, stdout: payload }),
    });
    const oCase = mCase.make({ configReady: true });
    await oCase.discoverGateway();
    assert.equal(oCase.baseUrl, expected, payload);
  }

  // allowReset distinguishes missing (exit 3) vs transient read error / empty / corrupt JSON
  for (const badRes of [
    { code: 1, stdout: "", stderr: "EACCES" },
    { code: 0, stdout: "" },
    { code: 0, stdout: "{corrupt" },
  ]) {
    const mKeep = await loadMod({ exec: async () => badRes });
    const oKeep = mKeep.make({ configReady: true, baseUrl: "http://127.0.0.1:4425", discoveredBaseUrl: "http://127.0.0.1:4425" });
    assert.equal(await oKeep.discoverGateway({ allowReset: true }), false);
    assert.equal(oKeep.baseUrl, "http://127.0.0.1:4425", `preserves target on ${JSON.stringify(badRes)}`);
  }

  const mGone = await loadMod({ exec: async () => ({ code: 3, stdout: "" }) });
  const oGone = mGone.make({ configReady: true, baseUrl: "http://127.0.0.1:4425", discoveredBaseUrl: "http://127.0.0.1:4425" });
  assert.equal(await oGone.discoverGateway({ allowReset: true }), true);
  assert.equal(oGone.baseUrl, "http://127.0.0.1:3425", "resets to DEFAULT_BASE_URL only when file is missing (exit 3)");
});

test("Unix shell probe classifies missing files vs unsearchable parents, unreadable files, and empty roots using real filesystem state", async () => {
  if (process.platform === "win32") return;
  const xdg = tmpdir("gwreal");
  const magpieDir = path.join(xdg, "magpie");
  const gwPath = path.join(magpieDir, "gateway.json");

  let probeEnv = { PATH: process.env.PATH, XDG_CONFIG_HOME: xdg, HOME: xdg };
  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const r = spawnSync(cmd, args, { env: probeEnv, encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
    },
  });
  const o = m.make({ configReady: true, baseUrl: "http://127.0.0.1:4425", discoveredBaseUrl: "http://127.0.0.1:4425" });

  try {
    // 1. Traversable XDG root without magpie/ subdir -> missing (reset allowed)
    assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "missing");

    // 2. Empty magpie/ dir without gateway.json -> missing
    fs.mkdirSync(magpieDir, { recursive: true });
    assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "missing");

    // 3. Real readable gateway.json -> ok
    fs.writeFileSync(gwPath, JSON.stringify({ addr: "127.0.0.1:4425" }));
    const okRes = await o.readMagpieConfigFile("gateway.json");
    assert.equal(okRes.status, "ok");

    // 4. Unset XDG and empty HOME -> error (never missing!)
    const prevEnv = probeEnv;
    probeEnv = { PATH: process.env.PATH, HOME: "" };
    assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "error");
    assert.equal(await o.discoverGateway({ allowReset: true }), false);
    assert.equal(o.baseUrl, "http://127.0.0.1:4425");
    probeEnv = prevEnv;

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      // 5. Unreadable gateway.json -> error
      fs.chmodSync(gwPath, 0o000);
      assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "error");
      assert.equal(await o.discoverGateway({ allowReset: true }), false);
      assert.equal(o.baseUrl, "http://127.0.0.1:4425");
      fs.chmodSync(gwPath, 0o600);

      // 6. Unsearchable parent magpie/ directory -> MUST be error (never exit 3 / missing)
      fs.chmodSync(magpieDir, 0o000);
      assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "error");
      assert.equal(await o.discoverGateway({ allowReset: true }), false);
      assert.equal(o.baseUrl, "http://127.0.0.1:4425", "unsearchable parent never resets custom port to default 3425");
      fs.chmodSync(magpieDir, 0o700);

      // 7. Unsearchable XDG root -> MUST be error
      fs.chmodSync(xdg, 0o000);
      assert.equal((await o.readMagpieConfigFile("gateway.json")).status, "error");
      assert.equal(await o.discoverGateway({ allowReset: true }), false);
      assert.equal(o.baseUrl, "http://127.0.0.1:4425");
    }
  } finally {
    try { fs.chmodSync(xdg, 0o700); } catch (_) {}
    try { fs.chmodSync(magpieDir, 0o700); } catch (_) {}
    try { fs.chmodSync(gwPath, 0o600); } catch (_) {}
  }
});

test("retryGateway and startMagpie handle Unix daemon fallback, Windows Start-Process, masked errors, and trace recovery", async () => {
  // Unix: daemon start non-zero falls back to nohup magpie tray -> discovers port -> trace succeeds
  const unixCalls = [];
  let gatewayStarted = false;
  const mUnix = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const joined = args.join(" ");
      unixCalls.push([cmd, joined]);
      if (joined.includes("'daemon' 'start'")) return { code: 1, stdout: "", stderr: "service not installed" };
      if (joined.includes("nohup magpie tray")) { gatewayStarted = true; return { code: 0, stdout: "", stderr: "" }; }
      if (joined.includes("gateway.json")) {
        return { code: 0, stdout: gatewayStarted ? JSON.stringify({ addr: "127.0.0.1:4425" }) : "" };
      }
      if (joined.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: JSON.stringify({ object: "trace", seq: 1, totals: { requests: 1, rerouted: 0, errors: 0 }, routes: [] }) };
      }
      if (joined.includes("/v1/magpie/quotas")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      return { code: 0, stdout: "" };
    },
  });
  const oUnix = mUnix.make({ configReady: true, offline: "Remote trace error: refused", failCount: 3 });
  assert.equal(await oUnix.startMagpie(mUnix.cx), true);
  assert.ok(unixCalls.some(([, j]) => j.includes("'daemon' 'start'")), "tries daemon start first");
  assert.ok(unixCalls.some(([, j]) => j.includes("command -v magpie") && j.includes("nohup magpie tray")), "falls back to detached tray");
  assert.equal(oUnix.baseUrl, "http://127.0.0.1:4425", "discovers new port after launch");
  assert.equal(oUnix.offline, "", "trace recovery clears offline state");

  // Masked vs unmasked error surface when CLI missing or fails (stored structured & formatted at render time)
  const mMiss = await loadMod({ exec: async () => ({ code: 127, stdout: "", stderr: "/Users/me/.secret/bin: not found" }) });
  const oMiss = mMiss.make({ configReady: true, offline: "err", failCount: 3, masked: true });
  assert.equal(await oMiss.startMagpie(mMiss.cx), false);
  assert.equal(oMiss.formatStartGatewayError(), "magpie CLI not found on PATH");

  const mFail = await loadMod({ exec: async () => ({ code: 2, stdout: "", stderr: "/Users/alice/secret/path boom" }) });
  const oFail = mFail.make({ configReady: true, offline: "err", failCount: 3, masked: true });
  assert.equal(await oFail.startMagpie(mFail.cx), false);
  assert.equal(oFail.formatStartGatewayError(), "Failed to start Magpie (exit 2)");
  oFail.masked = false;
  assert.equal(oFail.formatStartGatewayError(), "/Users/alice/secret/path boom");

  // retryGateway stays in recovery state when gateway still unreachable
  const oRetry = mFail.make({ configReady: true, offline: "Connection refused", failCount: 3 });
  assert.equal(await oRetry.retryGateway(mFail.cx), false);
  assert.ok(oRetry.failCount >= 1);
  assert.equal(oRetry.offline, "Connection refused");

  // Windows Start-Process launch
  const winCalls = [];
  const mWin = await loadMod({
    window: () => ({ platform: "windows", visible: true }),
    exec: async (cmd, args = []) => {
      winCalls.push([cmd, ...args]);
      if (cmd === "powershell.exe" && args.join(" ").includes("Get-Command magpie")) return { code: 0, stdout: "", stderr: "" };
      if (cmd === "curl" && args.join(" ").includes("/v1/magpie/trace")) {
        return { code: 0, stdout: JSON.stringify({ object: "trace", seq: 1, totals: { requests: 0, rerouted: 0, errors: 0 }, routes: [] }) };
      }
      if (cmd === "curl" && args.join(" ").includes("/v1/magpie/quotas")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      return { code: 0, stdout: "" };
    },
  });
  const oWin = mWin.make({ configReady: true, offline: "err", failCount: 3 });
  assert.equal(await oWin.startMagpie(mWin.cx), true);
  assert.ok(winCalls.some((c) => c[0] === "powershell.exe" && c.join(" ").includes("Start-Process")), "Windows launches via PowerShell Start-Process");
  assert.ok(!winCalls.some((c) => c[0] === "sh"), "never invokes sh on Windows");
});

test("repeated repaints and frame ticks never abort timed pollQuota or poll failure backoff sleeps early", async () => {
  let winVisible = true;
  const sleeps = [];
  const backoffEntered = deferred();
  const quotaEntered = deferred();
  let traceCount = 0;
  let quotaCount = 0;
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("/v1/magpie/quotas")) {
        quotaCount += 1;
        return { code: 0, stdout: JSON.stringify({ data: [] }) };
      }
      if (joined.includes("/v1/magpie/trace")) {
        traceCount += 1;
        throw new Error("trace unreachable");
      }
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = (ms) => {
    if (ms < 4000) return Promise.resolve();
    return new Promise((res) => {
      sleeps.push({ ms, res });
      if (ms === 4000) backoffEntered.resolve();
      if (ms === 60000) quotaEntered.resolve();
    });
  };

  const o = m.make({ configReady: true, offline: "" });
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);
  void o.poll(m.cx);
  void o.pollQuota(m.cx);
  await Promise.all([backoffEntered.promise, quotaEntered.promise]);
  assert.equal(traceCount, 1);
  assert.equal(quotaCount, 1);

  // Repaint and tick frames repeatedly while visible: neither sleep may wake early
  for (let i = 0; i < 10; i++) {
    o.render(m.cx);
    o.onFrameTick(m.cx);
  }
  await flushMicrotasks();
  assert.equal(traceCount, 1, "repaints never defeat poll 4s failure backoff");
  assert.equal(quotaCount, 1, "repaints never defeat pollQuota 60s interval");

  // Park cleanly on explicit waitForResume signals
  const pDone = deferred();
  let parked = 0;
  const origWait = o.waitForResume.bind(o);
  o.waitForResume = () => { if (++parked >= 2) pDone.resolve(); return origWait(); };
  winVisible = false;
  sleeps.splice(0).forEach((s) => s.res());
  await pDone.promise;
});

test("explicit invalid/non-local baseUrl or pre-discovery state disables targetOk with zero exec calls", async () => {
  // 1. Pre-discovery window (#5): configReady=true + targetDiscovering=true -> Open Panel not clickable
  const preDiscDef = deferred();
  const preCalls = [];
  const mPre = await loadMod({
    home: tmpdir("predisc"),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      preCalls.push(joined);
      if (joined.includes("gateway.json")) {
        await preDiscDef.promise;
        return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) };
      }
      return { code: 0, stdout: "{}" };
    },
  });
  const oPre = mPre.make({ offline: "" });
  const initP = oPre.initTarget(mPre.cx);
  await flushMicrotasks();
  assert.equal(oPre.targetDiscovering, true, "marked discovering while awaiting initial gateway.json");
  assert.equal(oPre.cliControlState().targetOk, false, "targetOk stays false before initial discovery completes");
  const openBtnWhileDiscovering = find(oPre.render(mPre.cx), "open-magpie")?.__node;
  assert.ok(!openBtnWhileDiscovering?.args?.on_click, "#open-magpie is not clickable while discovering");
  assert.ok(!openBtnWhileDiscovering?.methods?.has("cursor_pointer"), "and shows no pointer cursor while discovering");
  const callsBeforeOpen = preCalls.length;
  await oPre.openMagpiePanel(mPre.cx);
  assert.equal(preCalls.length, callsBeforeOpen, "openMagpiePanel refuses to execute while discovering");
  preDiscDef.resolve();
  await initP;
  assert.equal(oPre.targetDiscovering, false);
  assert.equal(oPre.baseUrl, "http://127.0.0.1:4425");
  assert.equal(oPre.cliControlState().targetOk, true, "resolved auto-discovered loopback port enables CLI controls");

  // 2. Explicit non-local baseUrl blocks Start Magpie
  const nonLocalHome = tmpdir("nonlocal");
  fs.mkdirSync(path.join(nonLocalHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(nonLocalHome, "mods/routing/config.json"), JSON.stringify({ baseUrl: "http://10.0.0.5:3425" }));
  let startExecs = 0;
  const m = await loadMod({
    home: nonLocalHome,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (!joined.includes("providers.json") && !joined.includes("github.com")) startExecs += 1;
      return { code: 0, stdout: "{}" };
    },
  });
  const o = m.make({ offline: "Remote trace error: unreachable", failCount: 3 });
  await o.initTarget(m.cx);
  startExecs = 0;
  assert.equal(find(o.render(m.cx), "start-magpie"), null, "explicit non-local baseUrl hides Start Magpie button");
  assert.equal(await o.startMagpie(m.cx), false);
  assert.equal(startExecs, 0, "explicit non-local baseUrl performs zero exec calls");

  // 3. Explicit-but-invalid baseUrl ("/" or whitespace) never falls back to DEFAULT_BASE_URL (#7)
  for (const rawUrl of ["/", "   "]) {
    const badUrlHome = tmpdir("badurl");
    fs.mkdirSync(path.join(badUrlHome, "mods/routing"), { recursive: true });
    fs.writeFileSync(path.join(badUrlHome, "mods/routing/config.json"), JSON.stringify({ baseUrl: rawUrl }));
    let execs = 0;
    const mBad = await loadMod({
      home: badUrlHome,
      exec: async (_cmd, args = []) => {
        const j = args.join(" ");
        if (!j.includes("providers.json") && !j.includes("github.com")) execs += 1;
        return { code: 0, stdout: "" };
      },
    });
    const oBad = mBad.make({ offline: "err", failCount: 3 });
    await oBad.initTarget(mBad.cx);
    assert.equal(oBad.explicitBaseUrl, true);
    assert.equal(oBad.cliControlState().targetOk, false, `${JSON.stringify(rawUrl)} refuses default fallback`);
    assert.equal(find(oBad.render(mBad.cx), "start-magpie"), null);
    execs = 0;
    assert.equal(await oBad.startMagpie(mBad.cx), false);
    assert.equal(execs, 0);
  }
});

test("hidden panel with alerts enabled bounds routes <= 60 without rescanning unchanged flights every frame", async () => {
  let layoutCalls = 0;
  let winVisible = true;
  const layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "files", children: [{ id: "files", content: { mod: "files" } }, { id: "routing", content: { mod: "routing" } }] }] }] };
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    layout: () => { layoutCalls += 1; return layoutDoc; },
  });
  const o = m.make({ configReady: true, offline: "", loaded: true, pid: 100, seq: 1 });
  o.alertsEnabled = true;
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);

  let seq = 2;
  for (let id = 1; id <= 61; id++) {
    o.applyTraceSnapshot({
      object: "trace",
      pid: 100,
      seq: seq++,
      totals: { requests: id, rerouted: 0, errors: id === 61 ? 1 : 0 },
      routes: [{
        id,
        agent: "claude",
        model: "claude-sonnet",
        status: null,
        done: false,
        time: new Date().toISOString(),
        tries: [{ provider: "anthropic", who: "u1", ok: true }],
      }],
    }, m.cx);
    o.onFrameTick(m.cx);
    o.applyTraceSnapshot({
      object: "trace",
      pid: 100,
      seq: seq++,
      totals: { requests: id, rerouted: 0, errors: id === 61 ? 1 : 0 },
      routes: [{
        id,
        agent: "claude",
        model: "claude-sonnet",
        status: id === 61 ? 500 : 200,
        done: true,
        time: new Date().toISOString(),
        tries: [{ provider: "anthropic", who: "u1", ok: id !== 61 }],
      }],
    }, m.cx);
    o.onFrameTick(m.cx);
  }
  assert.ok(o.routes.size <= 60, `routes capped <= 60 when hidden with alerts on (got ${o.routes.size})`);
  assert.equal(o.flights.size, 0, "completed flights do not accumulate while hidden");
  assert.equal(m.notes.length, 1, "error alerts still fire while routing panel is hidden");

  // Steady-state hidden ticks throttle layout() probes within VIS_POLL_MS (re-probing only after timeout/force) and skip redundant flight scans
  let retireCalls = 0;
  const origRetire = o.retireHiddenFlights.bind(o);
  o.retireHiddenFlights = () => { retireCalls += 1; return origRetire(); };
  o._visCache.at = 0;
  layoutCalls = 0;
  o.onFrameTick(m.cx);
  o.onFrameTick(m.cx);
  o.onFrameTick(m.cx);
  assert.equal(layoutCalls, 1, "steady-state hidden frames within 250ms coalesce layout() to one probe");
  assert.equal(retireCalls, 0, "steady-state hidden frames do not rescan flights");

  winVisible = false;
  layoutCalls = 0;
  o.onFrameTick(m.cx);
  assert.equal(layoutCalls, 0, "minimized window skips layout() altogether");
});

test("window restore while routing tab stays hidden wakes paused background polling without spuriously redrawing", async () => {
  let winVisible = true;
  const layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "files", children: [{ id: "files", content: { mod: "files" } }, { id: "routing", content: { mod: "routing" } }] }] }] };
  let traceWaitDef = null;
  let onTraceWait = null;
  let onQuotaSleep = null;
  const quotaSleeps = [];
  let traceCalls = 0;
  let quotaCalls = 0;
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    layout: () => layoutDoc,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("/v1/magpie/quotas")) {
        quotaCalls += 1;
        return { code: 0, stdout: JSON.stringify({ data: [] }) };
      }
      if (joined.includes("/v1/magpie/trace")) {
        traceCalls += 1;
        traceWaitDef = deferred();
        onTraceWait?.();
        await traceWaitDef.promise;
        return { code: 0, stdout: JSON.stringify({ object: "trace", pid: 100, seq: traceCalls, totals: { requests: 0, rerouted: 0, errors: 0 }, routes: [] }) };
      }
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = (ms) => (ms >= 60000
    ? new Promise((res) => { quotaSleeps.push({ ms, res }); onQuotaSleep?.(); })
    : Promise.resolve());

  const o = m.make({ configReady: true, offline: "", backgroundPolling: "all" });
  o.alertsEnabled = true;
  const t1 = deferred(), q1 = deferred();
  onTraceWait = () => t1.resolve();
  onQuotaSleep = () => q1.resolve();
  void o.poll(m.cx);
  void o.pollQuota(m.cx);
  await Promise.all([t1.promise, q1.promise]);
  assert.equal(traceCalls, 1);
  assert.equal(quotaCalls, 1);

  // Minimize window and release in-flight awaits -> both loops park
  let parked = 0;
  const bothParked = deferred();
  const origWait = o.waitForResume.bind(o);
  o.waitForResume = () => { if (++parked >= 2) bothParked.resolve(); return origWait(); };
  winVisible = false;
  traceWaitDef.resolve();
  traceWaitDef = null;
  quotaSleeps.splice(0).forEach((s) => s.res());
  await bothParked.promise;
  assert.equal(o.pollPaused, true);
  assert.equal(o.quotaPaused, true);

  // Restore window while routing remains hidden on active:"files"; fire the
  // registered frame timer callback (no render()) so registration, cancellation
  // and the generation check are all exercised for real.
  winVisible = true;
  const t2 = deferred(), q2 = deferred();
  onTraceWait = () => t2.resolve();
  onQuotaSleep = () => q2.resolve();
  const frameTimerEntry = m.cx.timers.filter((t) => t.ms === 33).at(-1);
  assert.ok(frameTimerEntry, "registered 33ms frame timer exists");
  const redrawsBefore = m.cx.redraws;
  frameTimerEntry.fn(m.cx);
  assert.equal(frameTimerEntry.canceled, true,
    "the registered frame callback stops the loop while the panel is hidden");
  assert.equal(m.cx.redraws, redrawsBefore, "frame timer itself skips panel redraw while hidden");
  await Promise.all([t2.promise, q2.promise]);
  assert.equal(o.pollPaused, false, "poll wakes immediately on window restore even while routing tab is hidden");
  assert.equal(o.quotaPaused, false, "pollQuota wakes immediately on window restore even while routing tab is hidden");
  assert.equal(traceCalls, 2);
  assert.equal(quotaCalls, 2);

  parked = 0;
  const endParked = deferred();
  o.waitForResume = () => { if (++parked >= 2) endParked.resolve(); return origWait(); };
  winVisible = false;
  traceWaitDef.resolve();
  quotaSleeps.splice(0).forEach((s) => s.res());
  await endParked.promise;
});

test("concurrent discovery commits in sequence order and stale poll failure never overwrites or resets a recovered custom target", async () => {
  // Part A: Reverse-resolving deferred discoverGateway probes
  const gwResolvers = [];
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("gateway.json")) {
        return new Promise((res) => gwResolvers.push(res));
      }
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ configReady: true, offline: "" });
  const p1 = o.discoverGateway();
  const p2 = o.discoverGateway();
  assert.equal(gwResolvers.length, 2);
  gwResolvers[1]({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4525" }) });
  assert.equal(await p2, true);
  assert.equal(o.baseUrl, "http://127.0.0.1:4525");

  gwResolvers[0]({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) });
  assert.equal(await p1, false, "stale slower discovery probe never overwrites newer target");
  assert.equal(o.baseUrl, "http://127.0.0.1:4525");

  // Part B (#1): Discovered non-default port 4425 hits 3rd poll failure -> awaits discoverGateway({ allowReset: true });
  // manual refreshAll recovers on 4425 while delayed probe later reports `missing` (exit 3) -> MUST NOT reset to 3425 or wipe routes!
  let winVisible = true;
  const gwProbeEntered = deferred();
  const gwProbeResult = deferred();
  let pollMode = "fail";
  const mPoll = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        gwProbeEntered.resolve();
        return gwProbeResult.promise;
      }
      if (joined.includes("/v1/magpie/quotas")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      if (joined.includes("/v1/magpie/trace")) {
        if (pollMode === "fail" && joined.includes("wait=1")) throw new Error("transient failure");
        if (pollMode === "hang") return new Promise(() => {});
        return {
          code: 0,
          stdout: JSON.stringify({
            object: "trace",
            pid: 100,
            seq: 5,
            totals: { requests: 1, rerouted: 0, errors: 0 },
            routes: [{ id: 88, agent: "claude", done: true, status: 200, tries: [] }],
          }),
        };
      }
      return { code: 0, stdout: "" };
    },
  });
  const op = mPoll.make({
    configReady: true,
    baseUrl: "http://127.0.0.1:4425",
    discoveredBaseUrl: "http://127.0.0.1:4425",
    loaded: true,
    offline: "",
    pid: 100,
    seq: 4,
    failCount: 2,
  });
  op.routes.set(1, { id: 1, agent: "claude", done: true, status: 200, tries: [] });
  void op.poll(mPoll.cx);
  await gwProbeEntered.promise;

  // Manual refreshAll recovers on custom port 4425 while delayed missing probe is still out
  pollMode = "recover";
  await op.refreshAll(mPoll.cx);
  assert.equal(op.loaded, true);
  assert.equal(op.offline, "");
  assert.ok(op.routes.has(88));

  // Resolve delayed gateway.json probe with `missing` (exit 3) -> MUST NOT tear down 4425!
  const parked = deferred();
  op.waitForResume = () => { parked.resolve(); return new Promise(() => {}); };
  pollMode = "hang";
  winVisible = false;
  gwProbeResult.resolve({ code: 3, stdout: "" });
  await parked.promise;
  assert.equal(op.baseUrl, "http://127.0.0.1:4425", "stale failure probe never resets recovered custom target back to 3425");
  assert.equal(op.discoveredBaseUrl, "http://127.0.0.1:4425");
  assert.equal(op.loaded, true, "stale poll failure must not clear loaded after recovery");
  assert.equal(op.offline, "", "stale poll failure must not overwrite offline after recovery");
  assert.ok(op.routes.has(88), "recovered routes stay intact");
});

test("switching gateways isolates in-flight single-flight slots, routes, icons, drag state, CLI tails, and quota wakeups", async () => {
  const aQuotaEntered = deferred(), aQuotaRes = deferred();
  const aTraceEntered = deferred(), aTraceRes = deferred();
  const bQuotaEntered = deferred(), bQuotaRes = deferred();
  const bTraceEntered = deferred(), bTraceRes = deferred();
  let gwPort = 4525;
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        return { code: 0, stdout: JSON.stringify({ addr: `127.0.0.1:${gwPort}` }) };
      }
      if (joined.includes("providers.json")) {
        return { code: 0, stdout: JSON.stringify({ providers: [{ id: "localprov", icon: "anthropic" }] }) };
      }
      if (joined.includes("3425/v1/magpie/quotas")) { aQuotaEntered.resolve(); return aQuotaRes.promise; }
      if (joined.includes("3425/v1/magpie/trace")) { aTraceEntered.resolve(); return aTraceRes.promise; }
      if (joined.includes("4525/v1/magpie/quotas")) { bQuotaEntered.resolve(); return bQuotaRes.promise; }
      if (joined.includes("4525/v1/magpie/trace")) { bTraceEntered.resolve(); return bTraceRes.promise; }
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = async () => {};

  const o = m.make({ configReady: true, loaded: true, offline: "", pid: 100, seq: 10 });
  await o.discoverProviders();
  o.applyTraceSnapshot({
    object: "trace",
    pid: 100,
    seq: 11,
    totals: { requests: 1, rerouted: 0, errors: 0 },
    routes: [{ id: 1, agent: "claude", done: true, status: 200, tries: [], order: [{ provider: "sharedprov", icon: "openai" }] }],
  }, m.cx);
  o.quotas = { claude: { name: "Claude", accounts: [{ allow: [{ label: "5h", left: 50 }] }] } };
  o.quotaHistory.set("claude", [{ at: Date.now(), left: 50 }]);
  o.prevQuotaLeft.set("claude", 50);
  o.dragProvider = "claude";
  o.overProvider = "codex";
  o.dragAcct = { prov: "claude", key: "a1" };
  o.overAcct = "a2";

  const pQuotaA = o.fetchQuotas(m.cx);
  const pTraceA = o.refreshAll(m.cx);
  await Promise.all([aQuotaEntered.promise, aTraceEntered.promise]);

  assert.equal(await o.discoverGateway(), true);
  assert.equal(o.baseUrl, "http://127.0.0.1:4525");
  assert.equal(o.routes.size, 0, "routes cleared on target switch");
  assert.equal(o.pid, null, "pid cleared on target switch");
  assert.deepEqual(o.quotas, Object.create(null), "quotas cleared on target switch");
  assert.equal(o.quotaHistory.size, 0, "quotaHistory cleared on target switch");
  assert.equal(o.prevQuotaLeft.size, 0, "prevQuotaLeft cleared on target switch");
  assert.equal(o.providerIcons.get("localprov"), "anthropic", "installed providers.json icon survives switch");
  assert.equal(o.providerIcons.has("sharedprov"), false, "target-learned icon cleared on switch");
  assert.equal(o.dragProvider, null, "provider drag source cleared on switch");
  assert.equal(o.overProvider, null);
  assert.equal(o.dragAcct, null, "account drag source cleared on switch");
  assert.equal(o.overAcct, null);

  // Start B BEFORE releasing A so A's `finally` runs while B is genuinely in flight!
  const pQuotaB = o.fetchQuotas(m.cx);
  const slotQuotaB = o.quotaInFlight;
  const pTraceB = o.refreshAll(m.cx);
  const slotTraceB = o.traceInFlight;
  await Promise.all([bQuotaEntered.promise, bTraceEntered.promise]);
  assert.ok(slotQuotaB && o.quotaInFlight === slotQuotaB);
  assert.ok(slotTraceB && o.traceInFlight === slotTraceB);

  aQuotaRes.resolve({ code: 0, stdout: JSON.stringify({ data: [{ provider: "claude", user: "a@example.com", windows: [{ name: "5 hours", remaining: 99 }] }] }) });
  aTraceRes.resolve({ code: 0, stdout: JSON.stringify({ object: "trace", pid: 100, seq: 12, totals: { requests: 1, rerouted: 0, errors: 0 }, routes: [{ id: 99, agent: "claude", done: true, status: 200, tries: [] }] }) });
  await Promise.all([pQuotaA, pTraceA]);

  // Crucial invariant: late A's `finally` MUST NOT clear B's active slots!
  assert.equal(o.quotaInFlight, slotQuotaB, "late A quota never clears B's active single-flight slot");
  assert.equal(o.traceInFlight, slotTraceB, "late A trace never clears B's active single-flight slot");
  assert.equal(o.quotaBusy, true);
  assert.equal(o.traceBusy, true);
  assert.ok(!o.quotas.claude && !o.routes.has(99), "late A payloads dropped");

  bQuotaRes.resolve({ code: 0, stdout: JSON.stringify({ data: [{ provider: "codex", user: "b@example.com", windows: [{ name: "5 hours", remaining: 80 }] }] }) });
  bTraceRes.resolve({ code: 0, stdout: JSON.stringify({ object: "trace", pid: 100, seq: 1, totals: { requests: 1, rerouted: 0, errors: 0 }, routes: [{ id: 2, agent: "codex", done: true, status: 200, tries: [] }] }) });
  await Promise.all([pQuotaB, pTraceB]);
  assert.ok(o.quotas.codex && !o.quotas.claude);
  assert.ok(o.routes.has(2) && !o.routes.has(99));
  assert.equal(o.quotaBusy, false);
  assert.equal(o.traceBusy, false);

  // CLI writes in flight across switch release locks cleanly without stale UI write-backs / follow-up status queries
  const modelEntered = deferred(), modelRes = deferred();
  const cliAfterSwitch = [];
  const mCli = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("'claude' 'claude/sonnet'")) { modelEntered.resolve(); return modelRes.promise; }
      cliAfterSwitch.push(joined);
      return { code: 0, stdout: "" };
    },
  });
  const oc2 = mCli.make({ configReady: true, loaded: true, offline: "" });
  const pMod = oc2.setAgentModel("claude", "claude/sonnet", mCli.cx);
  await modelEntered.promise;
  oc2.switchTarget("http://127.0.0.1:4525", mCli.cx);
  cliAfterSwitch.length = 0;
  modelRes.resolve({ code: 0, stdout: "" });
  await pMod;
  assert.equal(oc2.agentWrites.size, 0, "agent write lock still releases cleanly");
  assert.equal(cliAfterSwitch.length, 0, "stale setAgentModel skips follow-up local status query after switch");
  assert.equal(mCli.notes.length, 0, "stale setAgentModel fires zero toasts after switch");

  // Cross-gateway switch isolates slow initTarget discovery, stale discoverProviders icons, hanging 35s pollEpoch,
  // hardens curl flags (-g --proto =http,https -- url), and enforces masked Direct URL / IP / hostname privacy.
  const slowDiscEntered = deferred(), slowDiscGate = deferred();
  const slowProvEntered = deferred(), slowProvGate = deferred();
  const longPollAEntered = deferred(), longPollAGate = deferred();
  const longPollBDone = deferred();
  const curlInvocations = [];
  const isoHome = tmpdir("gw-iso");
  fs.mkdirSync(path.join(isoHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(isoHome, "mods/routing/config.json"), JSON.stringify({
    activeGateway: "remote-slow",
    gateways: [
      { id: "remote-slow", kind: "remote", remote: "slow-ssh" },
      { id: "url-secret", kind: "url", baseUrl: "https://relay.secret-corp.internal:8443/gw" },
      { id: "url-named", kind: "url", name: "HK-Relay", baseUrl: "http://198.51.100.42:3425" },
    ],
  }));
  const mIso = await loadMod({
    home: isoHome,
    exec: async (cmd, args = [], opts = {}) => {
      if (cmd === "curl" && !args.some((a) => String(a).includes("github.com"))) curlInvocations.push({ args, opts });
      const joined = args.join(" ");
      if (opts?.on === "slow-ssh" && joined.includes("gateway.json")) {
        slowDiscEntered.resolve();
        await slowDiscGate.promise;
        return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4999" }), stderr: "" };
      }
      if (opts?.on === "slow-ssh" && joined.includes("providers.json")) {
        slowProvEntered.resolve();
        await slowProvGate.promise;
        return { code: 0, stdout: JSON.stringify({ providers: [{ id: "poison-prov", icon: "openai" }] }), stderr: "" };
      }
      if (cmd === "curl" && args.at(-1)?.includes("relay.secret-corp.internal") && args.at(-1)?.includes("wait=1")) {
        longPollAEntered.resolve();
        return longPollAGate.promise;
      }
      if (cmd === "curl" && args.at(-1)?.includes("198.51.100.42") && args.at(-1)?.includes("/v1/magpie/trace")) {
        longPollBDone.resolve();
        return { code: 6, stdout: "", stderr: "curl: (6) Could not resolve host: relay.secret-corp.internal (198.51.100.42 https://relay.secret-corp.internal:8443/gw)" };
      }
      if (cmd === "curl" && args.at(-1)?.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: `${JSON.stringify({ object: "trace", seq: 1, totals: { requests: 1, rerouted: 0, errors: 0 }, routes: [] })}\n__HM_HTTP_STATUS__:200`, stderr: "" };
      }
      if (cmd === "curl" && args.at(-1)?.includes("/v1/magpie/quotas")) {
        return { code: 0, stdout: `${JSON.stringify({ data: [] })}\n__HM_HTTP_STATUS__:200`, stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  mIso.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oIso = mIso.make();
  const initP = oIso.initTarget(mIso.cx);
  await slowDiscEntered.promise;
  assert.equal(oIso.configReady, true, "initTarget marks configReady immediately before slow remote discovery settles");

  const staleProvEpoch = oIso.targetEpoch;
  const staleProvP = oIso.discoverProviders(staleProvEpoch);
  await slowProvEntered.promise;
  await oIso.selectGateway("url-secret", mIso.cx);
  slowDiscGate.resolve();
  slowProvGate.resolve();
  await Promise.all([initP, staleProvP]);
  assert.equal(oIso.activeGatewayId, "url-secret", "slow initTarget discovery never overwrites newer gateway switch");
  assert.equal(oIso.baseUrl, "https://relay.secret-corp.internal:8443/gw");
  assert.equal(oIso.providerIcons.has("poison-prov"), false, "stale discoverProviders never pollutes new gateway icons");

  assert.ok(curlInvocations.length >= 2);
  for (const inv of curlInvocations) {
    assert.deepEqual(inv.args.slice(0, 4), ["-g", "--proto", "=http,https", "-sS"]);
    assert.equal(inv.args.at(-2), "--");
  }
  oIso.masked = true;
  oIso.gatewayMenuOpen = true;
  const maskedTree = oIso.render(mIso.cx);
  const fullMaskedDump = [
    texts(maskedTree).join(" "),
    find(maskedTree, "gateway-toggle").__node.args.tooltip,
    find(maskedTree, "open-magpie").__node.args.tooltip,
  ].join(" | ");
  assert.equal(texts(find(maskedTree, "gateway-toggle-label")).join(""), "Remote URL");
  assert.doesNotMatch(fullMaskedDump, /secret-corp|8443|198\.51\.100\.42/, "masked UI/tooltips/menu leak zero domains or non-loopback IPs");
  assert.match(find(maskedTree, "gateway-toggle").__node.args.tooltip, /^https:\/\/••• · Switch gateway$/);

  oIso.masked = false;
  assert.match(find(oIso.render(mIso.cx), "gateway-toggle").__node.args.tooltip, /https:\/\/relay\.secret-corp\.internal:8443\/gw/);
  oIso.masked = true;
  oIso.gatewayMenuOpen = false;

  oIso.loaded = true;
  const oldPollP = oIso.poll(mIso.cx);
  await longPollAEntered.promise;
  await oIso.selectGateway("url-named", mIso.cx);
  await longPollBDone.promise;
  await flushMicrotasks(8);
  assert.equal(texts(find(oIso.render(mIso.cx), "gateway-toggle-label")).join(""), "HK-Relay", "custom Direct URL name shown while masked");
  assert.match(find(oIso.render(mIso.cx), "gateway-toggle").__node.args.tooltip, /^HK-Relay · http:\/\/••• · Switch gateway$/);
  assert.match(oIso.offline, /Remote trace error:.*\[redacted-host\].*\[redacted-url\]/);
  assert.doesNotMatch(oIso.offline, /secret-corp|198\.51\.100\.42/, "masked curl error redacts hostnames, URLs, and non-127.0.0.1 IPv4");

  longPollAGate.resolve({
    code: 0,
    stdout: `${JSON.stringify({ object: "trace", seq: 99, routes: [{ id: 777, agent: "codex", done: true, status: 200, tries: [] }] })}\n__HM_HTTP_STATUS__:200`,
    stderr: "",
  });
  await oldPollP;
  assert.equal(oIso.routes.has(777), false, "retired pollEpoch drops late long-poll snapshot from previous gateway");

  oIso.offline = "Connecting to Magpie…";
  oIso.failCount = 0;
  await oIso.retryGateway(mIso.cx);
  assert.equal(oIso.offline, "Magpie gateway unreachable", "masked retryGateway omits non-loopback baseUrl");
  oIso.close();

  // Bare IPv6, c-ares/OpenSSL domain redaction, extraHost scrubbing, and HH:MM:SS timestamp preservation.
  let diagErr = "";
  const mRed = await loadMod({
    exec: async () => ({ code: 60, stdout: "", stderr: diagErr }),
  });
  mRed.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oRed = mRed.make({
    configReady: true,
    baseUrl: "https://edge-gw.corp.internal:8443",
    explicitBaseUrl: true,
    masked: true,
  });
  diagErr = "Could not resolve: dns-a.corp.internal; subject name 'cert.corp.internal' != common name '*.corp.internal'; Immediate connect fail for 2001:db8::dead:beef: err; connect to 2001:0db8:85a3:0000:0000:8a2e:0370:7334 port 8443; fe80::1 ::1 14:05:09 EDGE-GW.CORP.INTERNAL";
  const pRed = oRed.poll(mRed.cx);
  await flushMicrotasks(6);
  assert.doesNotMatch(oRed.offline, /corp\.internal|2001:|fe80::1/i);
  assert.match(oRed.offline, /\[redacted-host\] ::1 14:05:09 \[redacted-host\]$/);
  oRed.offline = "";
  oRed.loaded = true;
  const fixedTs = new Date(2026, 11, 6, 14, 5, 9).toISOString();
  oRed.routes.set(51, {
    id: 51, agent: "claude", model: "edge-gw.corp.internal/gpt-5", done: true, status: 200,
    ms: 120, tokens: 80, time: fixedTs, tries: [{ id: "t1", name: "openai", status: 200, ms: 120, done: true }],
  });
  oRed.recompute();
  oRed.expandedRouteId = 51;
  find(oRed.render(mRed.cx), "detail-copy-51").__node.args.on_click({}, mRed.cx);
  assert.match(mRed.cx.clipboard, /^14:05:09 \|/);
  assert.doesNotMatch(mRed.cx.clipboard, /edge-gw\.corp\.internal/i);
  oRed.close();
  await pRed;

  // Boot coroutine: slow remote gateway.json discovery still loads modVersion immediately and switching to Localhost starts live loops without stall.
  const bootHome = tmpdir("gw-boot-slow");
  fs.mkdirSync(path.join(bootHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(bootHome, "mods/routing/VERSION"), "0.15.0\n");
  fs.writeFileSync(path.join(bootHome, "mods/routing/config.json"), JSON.stringify({ remote: "hung-ssh" }));
  const bootDiscEntered = deferred(), bootDiscGate = deferred();
  let localLongPolls = 0, localQuotaFetches = 0;
  const mBoot = await loadMod({
    home: bootHome,
    exec: async (cmd, args = [], opts = {}) => {
      const j = args.join(" ");
      if (opts?.on === "hung-ssh" && j.includes("gateway.json")) { bootDiscEntered.resolve(); await bootDiscGate.promise; return { code: 0, stdout: "" }; }
      if (cmd === "curl" && args.at(-1)?.includes("127.0.0.1:3425/v1/magpie/trace") && args.at(-1)?.includes("wait=1")) {
        localLongPolls += 1;
        return new Promise(() => {});
      }
      if (cmd === "curl" && args.at(-1)?.includes("127.0.0.1:3425/v1/magpie/trace")) {
        return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' };
      }
      if (cmd === "curl" && args.at(-1)?.includes("127.0.0.1:3425/v1/magpie/quotas")) {
        localQuotaFetches += 1;
        return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200' };
      }
      return { code: 0, stdout: "" };
    },
  });
  mBoot.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oBoot = mBoot.make();
  const bootTaskP = mBoot.cx.spawns.shift()(mBoot.cx);
  await bootDiscEntered.promise;
  await flushMicrotasks(6);
  assert.equal(oBoot.modVersion, "0.15.0", "modVersion loads before slow remote gateway.json settles");
  assert.equal(oBoot._livePolling, false);
  await oBoot.selectGateway("local", mBoot.cx);
  await flushMicrotasks(8);
  assert.equal(oBoot._livePolling, true, "switching gateway mid-boot starts live loops immediately");
  assert.equal(oBoot.pollEpoch, 1, "single exclusive pollEpoch allocated");
  assert.equal(localLongPolls, 1, "local long-poll active immediately");
  assert.ok(localQuotaFetches >= 1, "local quota loop active immediately");
  bootDiscGate.resolve();
  await bootTaskP;
  await flushMicrotasks(4);
  assert.equal(oBoot.pollEpoch, 1, "boot completion never spawns duplicate poll loop");
  oBoot.close();

  // First-read window: switching gateways while initial config.json readTextFile is hung never deadlocks configReady/modVersion or clobbers corrupt disk.
  const hangHome = tmpdir("gw-boot-read-hang");
  const hangCfgPath = path.join(hangHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(hangCfgPath), { recursive: true });
  fs.writeFileSync(path.join(hangHome, "mods/routing/VERSION"), "0.15.0\n");
  fs.writeFileSync(hangCfgPath, '{"remote":"-bad-flag"}');
  const firstReadEntered = deferred(), firstReadGate = deferred();
  let cfgReads = 0;
  const mHang = await loadMod({
    home: hangHome,
    exec: async (cmd, args = []) => {
      if (cmd === "curl" && args.at(-1)?.includes("wait=1")) return new Promise(() => {});
      if (cmd === "curl" && args.at(-1)?.includes("/v1/magpie/quotas")) return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200' };
      return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' };
    },
  });
  mHang.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const origRead = mHang.env.readTextFile;
  mHang.env.readTextFile = async (p) => {
    if (p.endsWith("config.json") && ++cfgReads === 1) {
      firstReadEntered.resolve();
      const snap = fs.readFileSync(p, "utf8");
      await firstReadGate.promise;
      return snap;
    }
    return origRead(p);
  };
  const keptBackup = JSON.stringify({ activeGateway: "remote-kept", gateways: [{ id: "remote-kept", kind: "remote", remote: "kept" }] });
  mHang.store.setItem("routing.gateways", keptBackup);
  const oHang = mHang.make({ offline: "", pollPaused: true });
  try {
    const hangBootP = mHang.cx.spawns.shift()(mHang.cx);
    await firstReadEntered.promise;
    await oHang.quickAddMachine("fast-box", mHang.cx);
    await oHang.selectGateway("local", mHang.cx);
    oHang.offline = "";
    firstReadGate.resolve();
    await hangBootP;
    await flushMicrotasks(6);
    assert.equal(oHang.configReady, true, "early gateway switch unlocks configReady without waiting for hung initTarget");
    assert.equal(oHang.pollPaused, false, "new poll epoch clears stale pollPaused");
    assert.equal(oHang.cliControlState().writable, true, "CLI controls unlock after early switch to Localhost");
    assert.equal(oHang.modVersion, "0.15.0", "early gateway switch still loads modVersion");
    assert.equal(oHang._diskConfigCorrupt, false);
    assert.equal(fs.readFileSync(`${hangCfgPath}.bak`, "utf8"), '{"remote":"-bad-flag"}');
    assert.equal(JSON.parse(fs.readFileSync(hangCfgPath, "utf8")).activeGateway, "local");
  } finally {
    oHang.close();
  }
  fs.writeFileSync(hangCfgPath, '{"remote":"-bad-flag"}');
  mHang.store.setItem("routing.gateways", keptBackup);
  const oRace = mHang.make({ offline: "" });
  try {
    const oInitCorrupt = mHang.make({ offline: "", gatewaySwitchSeq: 0 });
    const pInitCorrupt = oInitCorrupt.initTarget(mHang.cx);
    oInitCorrupt.gatewaySwitchSeq = 1;
    await pInitCorrupt;
    assert.equal(oInitCorrupt._diskConfigCorrupt, true, "superseded initTarget still marks unhealed corrupt disk");
    oInitCorrupt.close();
    assert.equal(await oRace.persistGatewaysConfig({ allowOverwriteCorrupt: false }), false);
    assert.equal(oRace._diskConfigCorrupt, true);
    assert.equal(fs.readFileSync(hangCfgPath, "utf8"), '{"remote":"-bad-flag"}');
    assert.equal(mHang.store.getItem("routing.gateways"), keptBackup);
  } finally {
    oRace.close();
  }

  // Corrupt disk + unawaited quickAddMachine("columbus") followed by selectGateway("local") while repair write is in flight:
  // selectGateway("local") queues behind the repair in _configWriteChain and persists activeGateway="local" + columbus.
  const chainHome = tmpdir("gw-corrupt-chain");
  const chainCfg = path.join(chainHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(chainCfg), { recursive: true });
  fs.writeFileSync(chainCfg, "{ corrupt", "utf8");
  const repairWriteEntered = deferred(), repairWriteGate = deferred();
  let cfgWriteCalls = 0;
  const mChain = await loadMod({
    home: chainHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
    writeTextFile: async (p, text, expected) => {
      const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
      assert.equal(cur, expected);
      if (path.resolve(p) === path.resolve(chainCfg) && ++cfgWriteCalls === 1) {
        repairWriteEntered.resolve();
        await repairWriteGate.promise;
      }
      fs.writeFileSync(p, String(text), "utf8");
      return null;
    },
  });
  const oChain = mChain.make({ offline: "" });
  try {
    await oChain.initTarget(mChain.cx);
    assert.equal(oChain._diskConfigCorrupt, true);
    const pAdd = oChain.quickAddMachine("columbus", mChain.cx);
    await repairWriteEntered.promise;
    const pLocal = oChain.selectGateway("local", mChain.cx);
    repairWriteGate.resolve();
    await Promise.all([pAdd, pLocal]);
    const healedDisk = JSON.parse(fs.readFileSync(chainCfg, "utf8"));
    assert.equal(healedDisk.activeGateway, "local", "queued selectGateway('local') persists after corrupt-disk repair");
    assert.deepEqual(healedDisk.gateways.map((g) => g.id), ["local", "remote-columbus"]);
  } finally {
    oChain.close();
  }
});

test("pollQuota immediately re-queries after target switch during fetch and shortens 300s sleep on reveal transition", async () => {
  let winVisible = true;
  let layoutDoc = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "routing", content: { mod: "routing" } }] }] };
  const qAEntered = deferred(), qARes = deferred();
  const qBEntered = deferred();
  const sleeps = [];
  let qASleepEntered = deferred();

  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: winVisible }),
    layout: () => layoutDoc,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("3425/v1/magpie/quotas")) {
        qAEntered.resolve();
        return qARes.promise;
      }
      if (joined.includes("4525/v1/magpie/quotas")) {
        qBEntered.resolve();
        return { code: 0, stdout: JSON.stringify({ data: [] }) };
      }
      return { code: 0, stdout: "" };
    },
  });
  m.cx.sleep = (ms) => {
    if (ms < 10000) return Promise.resolve();
    return new Promise((res) => {
      sleeps.push({ ms, res });
      qASleepEntered.resolve();
    });
  };

  const o = m.make({ configReady: true, offline: "", backgroundPolling: "all" });
  o.alertsEnabled = true;
  void o.pollQuota(m.cx);
  await qAEntered.promise;

  // Target switches while pollQuota is awaiting A's fetch (no sleep waiter registered yet!)
  o.switchTarget("http://127.0.0.1:4525", m.cx);
  qARes.resolve({ code: 0, stdout: JSON.stringify({ data: [] }) });
  await qBEntered.promise;
  assert.equal(sleeps.length, 0, "switch during fetchQuotas skips 300s/60s sleep and queries B immediately");

  // Wait for B's 300s background sleep while hidden, then reveal panel via heartbeat -> shortens to 60s foreground sleep!
  await qASleepEntered.promise;
  assert.equal(sleeps.at(-1)?.ms, 300000);
  qASleepEntered = deferred();
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  o._lastHiddenProbeAt = 0;
  o.onIdleHeartbeat(m.cx);
  await qASleepEntered.promise;
  assert.ok(sleeps.at(-1)?.ms <= 60000, `reveal shortens background 300s sleep to <= 60s (got ${sleeps.at(-1)?.ms})`);

  // Repeated render while visible never wakes the 60s sleep again
  const countBefore = sleeps.length;
  o.render(m.cx);
  o.render(m.cx);
  await flushMicrotasks();
  assert.equal(sleeps.length, countBefore, "subsequent visible renders never wake the foreground quota sleep");

  const parked = deferred();
  o.waitForResume = () => { parked.resolve(); return new Promise(() => {}); };
  winVisible = false;
  sleeps.splice(0).forEach((s) => s.res());
  await parked.promise;
});

test("startMagpie and retryGateway isolate async tails across target switches, fallback gating, Retry visibility, and demo Retry", async () => {
  // 1. Throwing notify never jams startingGateway lock
  const mLock = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const oLock = mLock.make({ configReady: true, offline: "err", failCount: 3 });
  let armed = true;
  const origNotify = mLock.cx.notify;
  mLock.cx.notify = () => { if (armed) { armed = false; throw new Error("redraw exploded"); } origNotify(); };
  assert.equal(await oLock.startMagpie(mLock.cx), false);
  assert.equal(oLock.startingGateway, false, "throwing notify never jams startingGateway");

  // 2. While `daemon start` awaits, target switches to read-only 4525 -> Unix fallback NEVER runs `nohup magpie tray`
  const dsEntered = deferred(), dsRes = deferred();
  let launchedTray = false;
  const mSwitch = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("'daemon' 'start'")) { dsEntered.resolve(); return dsRes.promise; }
      if (joined.includes("nohup magpie tray")) { launchedTray = true; return { code: 0, stdout: "" }; }
      return { code: 0, stdout: "" };
    },
  });
  const oSwitch = mSwitch.make({ configReady: true, offline: "Remote trace error", failCount: 3 });
  const pStart = oSwitch.startMagpie(mSwitch.cx);
  await dsEntered.promise;
  oSwitch.switchTarget("http://127.0.0.1:4525", mSwitch.cx);
  dsRes.resolve({ code: 2, stdout: "", stderr: "daemon exit 2" });
  assert.equal(await pStart, false);
  assert.equal(launchedTray, false, "switch to read-only target blocks Unix tray fallback");
  assert.equal(oSwitch.startGatewayError, null, "stale failed Start never populates startGatewayError onto new target");

  // 3. Unix detached fallback (`daemon start` exits 1, `nohup magpie tray` exits 0) writes gateway.json 4425 that stays unreachable
  // -> returns false with pending hint, and BOTH Retry button AND pending hint render visibly!
  const fbCalls = [];
  const mPending = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      fbCalls.push(joined);
      if (joined.includes("'daemon' 'start'")) return { code: 1, stdout: "" };
      if (joined.includes("nohup magpie tray")) return { code: 0, stdout: "" };
      if (joined.includes("gateway.json")) return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) };
      if (joined.includes("/v1/magpie/trace")) throw new Error("connection refused");
      return { code: 0, stdout: "" };
    },
  });
  const oPending = mPending.make({ configReady: true, offline: "Remote trace error: connection refused", failCount: 3 });
  assert.equal(await oPending.startMagpie(mPending.cx), false);
  assert.ok(fbCalls.some((s) => s.includes("nohup magpie tray")), "exercised Unix detached tray fallback");
  assert.equal(oPending.baseUrl, "http://127.0.0.1:4425");
  assert.deepEqual(oPending.startGatewayError, { kind: "pending" });
  assert.equal(oPending.formatStartGatewayError(), "Start requested — gateway not reachable yet; click Retry");
  const pendingTree = oPending.render(mPending.cx);
  assert.deepEqual(texts(find(pendingTree, "offline-retry")), ["Retry"], "Retry remains visible after Start-driven switch");
  assert.deepEqual(texts(find(pendingTree, "start-magpie-error")), ["Start requested — gateway not reachable yet; click Retry"]);

  // 4. Retry tail: Retry moving A->B failure resets failCount to 1 (does NOT inherit A's prevFails)
  const mRetryMove = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("gateway.json")) return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) };
      if (j.includes("/v1/magpie/trace")) throw new Error("unreachable");
      return { code: 0, stdout: "" };
    },
  });
  const oRetryMove = mRetryMove.make({ configReady: true, offline: "Old error on 3425", failCount: 5 });
  assert.equal(await oRetryMove.retryGateway(mRetryMove.cx), false);
  assert.equal(oRetryMove.failCount, 1, "moving targets during Retry starts failCount fresh at 1");
  assert.equal(oRetryMove.offline, "Magpie gateway unreachable (http://127.0.0.1:4425)");
  // The tooltip only promises re-discovery where discovery is reachable. This
  // fixture has no config.json, so discovery is allowed and the tooltip says so.
  const retryTip = find(oRetryMove.render(mRetryMove.cx), "offline-retry")?.__node?.args?.tooltip;
  assert.equal(retryTip, "Re-discover gateway.json & retry trace connection",
    "a discoverable target's Retry still promises re-discovery");
  // An explicit baseUrl is the other side: retryGateway() skips
  // discoverGateway() for it, so the tooltip must not claim otherwise.
  oRetryMove.explicitBaseUrl = "http://127.0.0.1:3425";
  const explicitTip = find(oRetryMove.render(mRetryMove.cx), "offline-retry")?.__node?.args?.tooltip;
  assert.equal(explicitTip, "Retry trace connection",
    "an explicitly configured baseUrl does not promise re-discovery it cannot do");
  oRetryMove.explicitBaseUrl = "";
  oRetryMove.configError = "config.json is invalid";
  const brokenTip = find(oRetryMove.render(mRetryMove.cx), "offline-retry")?.__node?.args?.tooltip;
  assert.equal(brokenTip, "Retry trace connection",
    "a broken config does not promise re-discovery it cannot do");

  // 5. Demo mode Retry reloads demo.json with zero network/exec calls
  const demoHome = tmpdir("demoretry");
  fs.mkdirSync(path.join(demoHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(demoHome, "mods/routing/config.json"), JSON.stringify({ demo: true }));
  let demoExecs = 0;
  const mDemo = await loadMod({
    home: demoHome,
    exec: async () => { demoExecs += 1; return { code: 0, stdout: "" }; },
  });
  const oDemo = mDemo.make();
  await oDemo.initTarget(mDemo.cx);
  assert.equal(oDemo.demo, true);
  assert.ok(oDemo.offline.startsWith("demo.json:"), "missing demo.json surfaces error");

  fs.writeFileSync(
    path.join(demoHome, "mods/routing/demo.json"),
    JSON.stringify({ routes: [{ id: 7, agent: "claude", done: true, status: 200, tries: [] }], quotas: [] }),
  );
  assert.equal(await oDemo.retryGateway(mDemo.cx), true, "Retry reloads demo.json once present");
  assert.equal(oDemo.offline, "");
  assert.equal(oDemo.loaded, true);
  assert.equal(oDemo.routes.has(7), true);
  assert.equal(demoExecs, 0, "demo Retry never runs exec");
});

test("a queued recovery click is dropped once the target answers, moves, or switches away", async () => {
  // The recovery buttons bind the target and its recovery generation at click
  // time and re-read both before acting: the click is queued, and between the
  // click and the task the gateway can answer, move, or be switched away from.
  // Every case below drives the real on_click from the rendered tree and then
  // awaits the task the host's spawn queue captured, so what is asserted is the
  // code path the panel runs, not a helper called directly.
  const click = async (m, o, id) => {
    const el = find(o.render(m.cx), id);
    assert.notEqual(el, null, `${id} is on the offline stage`);
    const before = m.cx.spawns.length;
    el.__node.args.on_click({}, m.cx);
    const queued = m.cx.spawns.slice(before);
    assert.equal(queued.length, 1, `${id} queues exactly one task`);
    await queued[0](m.cx);
  };
  const stage = async (m, over = {}) => m.make({ configReady: true, offline: "Remote trace error: refused", failCount: 3, ...over });

  // 1. Stale Start: the default gateway answers between the click and the task,
  //    so nothing is launched and the recovered state is left alone.
  const mStart = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const oStart = await stage(mStart);
  let startCalls = 0;
  oStart.startMagpie = async () => { startCalls += 1; return true; };
  const spawnsBefore = mStart.cx.spawns.length;
  find(oStart.render(mStart.cx), "start-magpie").__node.args.on_click({}, mStart.cx);
  const startTask = mStart.cx.spawns.at(-1);
  assert.equal(mStart.cx.spawns.length - spawnsBefore, 1,
    "the Start click queues exactly one recovery task");
  assert.equal(typeof startTask, "function", "the queued Start task is runnable");
  // The gateway answers: a fresh trace clears offline and bumps the ok-seq.
  oStart.applyTraceSnapshot(TRACE, mStart.cx, { fromPoll: false });
  assert.equal(oStart.offline, "", "the target is reachable again before the task runs");
  await startTask(mStart.cx);
  assert.equal(startCalls, 0, "a stale Start never launches the CLI");
  assert.equal(oStart.startGatewayError, null, "and writes no Start error onto the recovered target");

  // 2. Stale Retry, the same shape: a successful trace before the task runs.
  const mRetry = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const oRetry = await stage(mRetry);
  let retryCalls = 0;
  oRetry.retryGateway = async () => { retryCalls += 1; return true; };
  find(oRetry.render(mRetry.cx), "offline-retry").__node.args.on_click({}, mRetry.cx);
  const retryTask = mRetry.cx.spawns.at(-1);
  oRetry.applyTraceSnapshot(TRACE, mRetry.cx, { fromPoll: false });
  await retryTask(mRetry.cx);
  assert.equal(retryCalls, 0, "a stale Retry never re-reads gateway.json");

  // 3. Recovering and then dropping again: the fresh offline state still counts
  //    as a fault for a *new* click, so a Retry after a re-drop is not the
  //    stale one and does run.
  oRetry.offline = "Remote trace error: refused";
  oRetry.failCount = 3;
  await click(mRetry, oRetry, "offline-retry");
  assert.equal(retryCalls, 1, "a Retry clicked on the re-dropped target really ran");
  assert.equal(oRetry.offline, "Remote trace error: refused", "the stub left the target offline, as a still-broken gateway would");
  // 4. A target switch between the click and the task: the intent belonged to
  //    the target that was in charge then, so it is dropped rather than acting
  //    on whatever the switch left behind.
  const mSwitch = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const oSwitch = await stage(mSwitch);
  let switchedRetry = 0;
  oSwitch.retryGateway = async () => { switchedRetry += 1; return true; };
  find(oSwitch.render(mSwitch.cx), "offline-retry").__node.args.on_click({}, mSwitch.cx);
  const switchTask = mSwitch.cx.spawns.at(-1);
  oSwitch.switchTarget("http://127.0.0.1:4599", mSwitch.cx);
  await switchTask(mSwitch.cx);
  assert.equal(switchedRetry, 0, "the switch alone stops the Retry from running");

  // 5. Demo Retry stays a pure re-read of demo.json: it re-reads the fixture,
  //    and never touches exec at all.
  const demoHome = tmpdir("queued-demo");
  fs.mkdirSync(path.join(demoHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(demoHome, "mods/routing/config.json"), JSON.stringify({ demo: true }));
  fs.writeFileSync(path.join(demoHome, "mods/routing/demo.json"),
    JSON.stringify({ routes: [{ id: 9, agent: "claude", done: true, status: 200, tries: [] }], quotas: [] }));
  let demoExecs = 0;
  const mDemoQ = await loadMod({ home: demoHome, exec: async () => { demoExecs += 1; return { code: 0, stdout: "" }; } });
  const oDemoQ = mDemoQ.make();
  await oDemoQ.initTarget(mDemoQ.cx);
  assert.equal(oDemoQ.demo, true);
  assert.equal(oDemoQ.offline, "", "a demo stage with a readable demo.json is not offline");
  // The same drop still applies in demo mode: an offline demo that recovers
  // before the task runs must not re-read demo.json a second time.
  oDemoQ.offline = "demo.json: broken";
  let demoLoads = 0;
  const realLoadDemo = oDemoQ.loadDemo.bind(oDemoQ);
  oDemoQ.loadDemo = async (cx) => { demoLoads += 1; return realLoadDemo(cx); };
  find(oDemoQ.render(mDemoQ.cx), "offline-retry").__node.args.on_click({}, mDemoQ.cx);
  const demoTask = mDemoQ.cx.spawns.at(-1);
  oDemoQ.offline = "";
  oDemoQ.traceOkSeq += 1;
  await demoTask(mDemoQ.cx);
  assert.equal(demoLoads, 0, "and demo.json is not re-read for it");
  assert.equal(demoExecs, 0, "a demo Retry never runs exec, queued or not");
});

test("a queued Start does not launch while Retry is connecting without a fault", async () => {
  // The default local gateway, offline for real, and two clicks on the same
  // card: Retry first, Start second. Both clicks queue; only Retry has run, and
  // the real retryGateway() has parked the card on "Connecting to Magpie…"
  // before its first await — the failure count cleared, no Start error, the
  // card redrawn. At that moment the card has hidden both buttons, so the
  // second click's Start must not launch a CLI on the strength of a target the
  // panel has no evidence is down.
  //
  // Everything below runs the panel's own path: the real on_click from the
  // rendered tree, the real spawnRecovery queue, the real retryGateway() —
  // with the discovery it calls parked on a promise this test holds. What the
  // Start task would have done is counted on the recorded daemon/tray commands
  // and on an entry probe, never on a button's absence.
  const gw = deferred(), entered = deferred();
  const cli = [];      // every `magpie …` command, in order
  const launch = [];   // what the Start path entered at all
  // gateway.json is held for the Retry's read and answers immediately after:
  // a Start that gets past the guard has to settle, not park, so a regression
  // fails an assertion instead of hanging the run.
  let holdGw = true;
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      // Discovery parks: the Retry is held exactly where the real code waits
      // for gateway.json, which is before its first await of any trace.
      if (joined.includes("gateway.json")) {
        if (!holdGw) return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:3425" }) };
        entered.resolve();
        return gw.promise;
      }
      if (joined.includes("/v1/magpie/trace")) throw new Error("connection refused");
      if (joined.includes("/v1/magpie/")) return { code: 0, stdout: JSON.stringify({ data: [] }) };
      if (joined.includes("magpie")) { cli.push(joined); return { code: 0, stdout: "" }; }
      return { code: 0, stdout: "" };
    },
  });
  // The real Start path: startMagpie() itself, with the CLI it would run stubbed
  // out at the command level above (a `magpie …` that answers success), so the
  // probe is the entry to startMagpie rather than a replacement for it.
  const realStartMagpie = m.Routing.prototype.startMagpie;
  m.Routing.prototype.startMagpie = async function patched(cx) {
    launch.push("startMagpie");
    return realStartMagpie.call(this, cx);
  };
  const o = m.make({ configReady: true, offline: "Remote trace error: connection refused", failCount: 3 });
  assert.equal(o.cliControlState().targetOk, true, "the default local gateway is this machine's to manage");
  const redrawsBefore = m.cx.redraws;

  // Click 1: Retry. The click queues the task; it has not run yet.
  const spawnsAtStart = m.cx.spawns.length;
  find(o.render(m.cx), "offline-retry").__node.args.on_click({}, m.cx);
  assert.equal(m.cx.spawns.length - spawnsAtStart, 1, "the Retry click queues exactly one task");
  const retryTask = m.cx.spawns.at(-1);
  // Click 2: Start, still on the drawn card. It queues behind the first one.
  const afterRetryClick = m.cx.spawns.length;
  find(o.render(m.cx), "start-magpie").__node.args.on_click({}, m.cx);
  assert.equal(m.cx.spawns.length, afterRetryClick + 1, "the Start click queues behind it, exactly one more task");
  const startTask = m.cx.spawns.at(-1);

  // Run Retry. The real retryGateway() clears the fault, writes the wait text,
  // redraws — and then parks on discovery, which this test holds. The parked
  // promise is held open for the rest of the test and closed before returning,
  // so the Retry's own tail always runs to the end.
  const retryRun = retryTask(m.cx);
  await entered.promise;
  await flushMicrotasks();
  assert.equal(o.offline, "Connecting to Magpie…", "the Retry parked the card on its first connect");
  assert.equal(o.failCount, 0, "and cleared the failure count on the way in");
  assert.equal(o.startGatewayError, null, "and left no Start error behind");
  assert.ok(m.cx.redraws > redrawsBefore, "and asked for a repaint, so the card was redrawn");
  const parked = o.render(m.cx);
  assert.equal(find(parked, "offline-retry"), null,
    "the redrawn card hides Retry while it waits on that connect");
  assert.equal(find(parked, "start-magpie"), null,
    "and hides Start beside it, so nothing on screen still offers either");
  const parkedTexts = texts(parked).join(" | ");
  assert.ok(parkedTexts.includes("Connecting to Magpie…"), parkedTexts);
  // The Retry now holds the only parked gateway.json read, so later ones answer
  // immediately: a Start that wrongly gets past the guard below settles on a
  // real command instead of parking, which makes a regression fail an
  // assertion rather than hang the run.
  holdGw = false;
  // The epoch and ok-seq are the recovery generation the click bound, so a
  // dropped task must be dropped for the wait — not because the target moved.
  const epochAtClick = o.targetEpoch, okSeqAtClick = o.traceOkSeq;

  // The queued Start runs now, while the Retry is still parked. It is
  // dropped: the queue's own task answers false, and the Start path is never
  // entered, so nothing at all records a launch.
  assert.equal(await startTask(m.cx), undefined, "the queued Start task itself answers with nothing");
  assert.equal(launch.length, 0, "and never entered startMagpie at all");
  assert.deepEqual(cli, [], "so no magpie daemon/tray command was run");
  assert.equal(o.startGatewayError, null, "and it wrote no Start error onto the parked card");
  assert.equal(o.startingGateway, false, "and left no start in progress");
  assert.equal(o.offline, "Connecting to Magpie…", "the Retry's wait text is untouched");
  assert.equal(o.failCount, 0, "as is its cleared failure count");
  assert.equal(o.targetEpoch, epochAtClick, "the queued Start did not bump the target epoch");
  assert.equal(o.traceOkSeq, okSeqAtClick, "nor the ok-sequence");

  // Close the Retry out: its parked read answers a move to the default address,
  // which is no move at all, so the Retry's own trace refresh runs and fails —
  // the card settles on a real fault again, with the buttons back.
  gw.resolve({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:3425" }) });
  await retryRun;
  assert.notEqual(o.offline, "Connecting to Magpie…", "the finished Retry leaves the wait text behind");
  assert.ok(o.failCount >= 1, "and settles on a real, retryable failure");
  const settled = o.render(m.cx);
  assert.notEqual(find(settled, "offline-retry"), null, "so Retry is offered again");
  assert.notEqual(find(settled, "start-magpie"), null, "and so is Start");
  assert.equal(launch.length, 0, "nothing launched the CLI while the Retry was parked");
});

test("an offline Retry re-issues the trace on every target, while only a local target may launch the CLI", async () => {
  // Retry is the read-only half of offline recovery: it re-reads gateway.json
  // (or just reconnects, where discovery is skipped) and re-issues a trace, so
  // it must be live for every offline target. Start is the half that needs a
  // gateway this machine may launch the CLI against, so it stays behind the
  // default local gateway alone. Both halves are driven through the rendered
  // tree's own on_click, and the positive cases count the work they really did.
  const HOME = ROOT;
  // A trace that fails and a gateway.json read that answers nothing: the
  // fixture both halves run against, with every exec recorded.
  const harness = async ({ baseUrl, remote, explicit, config }) => {
    const home = tmpdir("recovery");
    if (config != null) {
      fs.mkdirSync(path.join(home, "mods/routing"), { recursive: true });
      fs.writeFileSync(path.join(home, "mods/routing/config.json"), JSON.stringify(config));
    }
    const calls = { traces: 0, gateway: 0, cli: 0, other: 0 };
    const m = await loadMod({
      home,
      exec: async (cmd, args = []) => {
        const j = args.join(" ");
        if (j.includes("/v1/magpie/trace")) { calls.traces += 1; throw new Error("unreachable"); }
        if (j.includes("/v1/magpie/")) { calls.other += 1; return { code: 0, stdout: "" }; }
        if (j.includes("gateway.json")) { calls.gateway += 1; return { code: 3, stdout: "", stderr: "" }; }
        if (j.includes("magpie")) { calls.cli += 1; return { code: 0, stdout: "", stderr: "" }; }
        calls.other += 1;
        return { code: 0, stdout: "" };
      },
    });
    const o = m.make({ configReady: true, offline: "Remote trace error: refused", failCount: 3 });
    if (remote) { o.remote = remote; o.remoteLabel = `${remote} · host:port`; }
    if (baseUrl) o.baseUrl = baseUrl;
    if (explicit) o.explicitBaseUrl = explicit;
    return { m, o, calls, click: (id) => find(o.render(m.cx), id)?.__node?.args?.on_click };
  };
  const runQueued = async (m) => m.cx.spawns.at(-1)(m.cx);

  // 1. The real offline default local gateway: a Start is recorded, and it is
  //    the one that really launched the CLI.
  const local = await harness({});
  assert.equal(local.o.cliControlState().targetOk, true, "the default local gateway is this machine's to manage");
  assert.notEqual(local.click("start-magpie"), undefined, "Start Magpie is offered on it");
  local.click("start-magpie")({}, local.m.cx);
  await runQueued(local.m);
  assert.ok(local.calls.cli > 0, `Start really ran the magpie CLI (${local.calls.cli} call(s))`);

  // 2. Every other offline target: Retry re-issues the trace, Start is absent.
  //    A remote gateway and a non-default local one are not this machine's to
  //    manage, so Start is absent there while Retry still runs. An explicitly
  //    configured address is the third case, and the interesting one: writing
  //    `http://127.0.0.1:3425` explicitly skips re-discovery, but it does not
  //    disable local management — the default local address is still this
  //    machine's gateway — so Start stays offered there. Re-reading gateway.json
  //    is harmless for a remote target and still happens; only an explicit
  //    baseUrl or a broken config skips it.
  const cases = [
    { name: "a remote gateway", over: { remote: "box", baseUrl: "http://10.0.0.5:3425" }, discovery: true, start: false },
    { name: "a non-default local gateway", over: { baseUrl: "http://127.0.0.1:4425" }, discovery: true, start: false },
    { name: "an explicitly configured local address", over: { explicit: "http://127.0.0.1:3425" }, discovery: false, start: true },
  ];
  for (const c of cases) {
    const h = await harness(c.over);
    assert.equal(h.o.cliControlState().targetOk, c.start, `${c.name}: local management is ${c.start ? "offered" : "not offered"}`);
    if (c.start) {
      assert.notEqual(h.click("start-magpie"), undefined, `${c.name} still offers Start`);
    } else {
      assert.equal(h.click("start-magpie"), undefined, `${c.name} offers no Start button, so no CLI can be launched from it`);
    }
    assert.notEqual(h.click("offline-retry"), undefined, `${c.name} still offers Retry`);
    const before = { traces: h.calls.traces, gateway: h.calls.gateway, cli: h.calls.cli };
    h.click("offline-retry")({}, h.m.cx);
    await runQueued(h.m);
    assert.ok(h.calls.traces > before.traces,
      `${c.name}: Retry really re-issued a trace (${before.traces} -> ${h.calls.traces})`);
    assert.equal(h.calls.cli, before.cli, `${c.name}: the Retry ran no magpie CLI command`);
    if (c.discovery) {
      assert.ok(h.calls.gateway > before.gateway, `${c.name}: Retry re-read gateway.json as its tooltip promises`);
    } else {
      assert.equal(h.calls.gateway, before.gateway, `${c.name}: Retry skips re-discovery, as its tooltip says`);
    }
  }
});

test("a just-recovered target never earns a duplicate tray, a Start switch, or a stuck Connecting Retry", async () => {
  // 1. The default gateway brings itself back while `daemon start` is still
  //    pending: a successful trace must keep the Unix tray fallback from
  //    running at all, instead of leaving a second copy of the daemon.
  const ds = deferred(), dsRes = deferred();
  let trayLaunches = 0;
  const f1 = await fixture({
    "'daemon' 'start'": () => { ds.resolve(); return dsRes.promise; },
    "nohup magpie tray": () => { trayLaunches += 1; return { code: 0, stdout: "" }; },
  });
  const o1 = f1.stage();
  const p1 = o1.startMagpie(f1.m.cx);
  await ds.promise;
  o1.applyTraceSnapshot(TRACE, f1.m.cx, { fromPoll: false });
  assert.equal(o1.offline, "", "the default target is reachable again");
  dsRes.resolve({ code: 2, stdout: "", stderr: "daemon start refused" });
  assert.equal(await p1, false, "a recovered Start reports no further work");
  assert.equal(trayLaunches, 0, "zero tray fallback once the gateway recovered on its own");
  assert.equal(o1.startGatewayError, null, "no stale Start error on a recovered target");

  // 1b. The gateway recovers during discovery, then drops again: the Start
  //     that sampled the pre-recovery ok-seq must not resample it and park a
  //     "pending" error on a target that already answered.
  const dropped = deferred();
  const f1b = await fixture({
    "'daemon' 'start'": () => ({ code: 0, stdout: "" }),
    "/v1/magpie/trace": () => { dropped.resolve(); throw new Error("gateway gone again"); },
  }, { holdGw: true });
  // A poll that fails once and then parks on its 4s backoff: the real path
  // that takes a recovered target back offline.
  f1b.m.cx.sleep = (ms) => (ms > 3000 ? new Promise(() => {}) : Promise.resolve());
  const o1b = f1b.stage({ alertsEnabled: true });
  const p1b = o1b.startMagpie(f1b.m.cx);
  await f1b.entered;
  assert.ok(o1b.applyTraceSnapshot(TRACE, f1b.m.cx, { fromPoll: false }), "the gateway recovered once");
  assert.equal(o1b.offline, "", "and it reads as reachable");
  void o1b.poll(f1b.m.cx);
  await dropped.promise;
  // The JS timeout race adds a microtask hop before the rejection reaches
  // poll()'s backoff path; let the failed trace settle before asserting.
  await flushMicrotasks(12);
  assert.notEqual(o1b.offline, "", "the next failed poll takes it back offline");
  f1b.release("127.0.0.1:4499");
  assert.equal(await p1b, false, "Start reports no further work on the offline target");
  assert.equal(o1b.startGatewayError, null, "the recovered-then-lost target never gets a Start error");

  // 2. The gateway recovers while `discoverGateway` reads gateway.json: the
  //    late result must not switch the target out from under that recovery.
  const f2 = await fixture({ "'daemon' 'start'": () => ({ code: 0, stdout: "" }) }, { holdGw: true });
  f2.m.cx.sleep = async () => {};
  const o2 = f2.stage();
  const p2 = o2.startMagpie(f2.m.cx);
  await f2.entered;
  o2.applyTraceSnapshot(TRACE, f2.m.cx, { fromPoll: false });
  f2.release("127.0.0.1:4499");
  assert.equal(await p2, true, "Start settles on the recovered target");
  assert.equal(o2.baseUrl, "http://127.0.0.1:3425", "the late discovery result never switches away from the recovered default target");
  assert.equal(o2.offline, "", "and it stays reachable");

  // 3. Retry moves A->B while A recovers and B's first refresh fails: B must
  //    leave "Connecting to Magpie…" with a fresh, retryable failure — never
  //    parked in Connecting because A's recovery looked like B's answer.
  const f3 = await fixture({}, { holdGw: true });
  const o3 = f3.stage({ failCount: 5 });
  const p3 = o3.retryGateway(f3.m.cx);
  await f3.entered;
  // The old target answers while the new one's port is being read: a real
  // snapshot of the pre-move target, exactly the window the tail must ignore.
  const oldRecovered = o3.applyTraceSnapshot(TRACE, f3.m.cx, { fromPoll: false });
  assert.ok(oldRecovered && o3.offline === "", "the old target recovered during discovery");
  f3.release("127.0.0.1:4599");
  assert.equal(await p3, false, "Retry reports the new target as unreachable");
  assert.equal(o3.baseUrl, "http://127.0.0.1:4599", "Retry did move to the discovered target");
  assert.notEqual(o3.offline, "Connecting to Magpie…", "the new target never sticks on Connecting");
  assert.equal(o3.failCount, 1, "the moved target starts a fresh, retryable failure");
  assert.notEqual(find(o3.render(f3.m.cx), "offline-retry"), null, "Retry stays offered on the moved target");
});

test("a 300s background quota sleep still shortens when the panel was already visible", async () => {
  // Every quota interval is long; only the fetch's 800ms busy delay is short.
  // Anything above a second is held, so no test time is spent sleeping.
  const quotaSleeps = [];
  const bgSleep = deferred();
  let onSleep = null;
  // The panel is hidden, so pollQuota parks in the 300s background interval
  // while alerts keep it awake.
  const { m, quotas } = await fixture({}, { hidden: true });
  m.cx.sleep = (ms) => {
    if (ms <= 1000) return Promise.resolve();
    let res;
    const p = new Promise((r) => { res = r; });
    quotaSleeps.push({ ms, res, p });
    onSleep?.();
    return p;
  };

  // A clock the test can walk forward, restored whatever happens below.
  const realNow = Date.now;
  let clock = 1700000000000;
  Date.now = () => clock;
  const o = m.make({ configReady: true, offline: "", alertsEnabled: true, backgroundPolling: "all" });
  try {
    // The panel reported visible last time round — the exact state the
    // shortening used to miss.
    o._lastPanelVisible = true;
    const loop = o.pollQuota(m.cx);
    onSleep = () => bgSleep.resolve();
    await bgSleep.promise;
    assert.equal(quotaSleeps.length, 1, "the hidden fetch parked in one background sleep");
    assert.equal(quotaSleeps[0].ms, 300000, "that sleep is the 300s background interval");
    assert.equal(o._quotaSleepIsBg, true, "the sleep is flagged as background");

    // Becoming visible shortens the parked sleep even though _lastPanelVisible
    // was already true before the call.
    o.syncVisibility(true, true);
    assert.equal(o._quotaSleepShortened, true, "the background sleep is marked shortened");

    // 10s into the 300s: the shortened wait is what is left of the 60s
    // foreground interval, not a fresh 60s after another fetch.
    clock += 10000;
    const shortened = deferred();
    onSleep = () => { if (quotaSleeps.length >= 2) shortened.resolve(); };
    o.isPanelVisible = () => true;
    await shortened.promise;
    assert.equal(quotas.fetches, 1, "the shortened wait never re-fetched the quotas");
    const second = quotaSleeps[1];
    assert.equal(second.ms, 50000, `the shortened wait is the remainder of 60s, not a new 60s (got ${second.ms})`);

    // A repeat reveal must not wake the already-shortened 50s sleep again.
    let woke = false;
    void second.p.then(() => { woke = true; });
    const waiters = [...o._quotaSleepWaiters];
    o.syncVisibility(true, true);
    await flushMicrotasks(16);
    assert.equal(woke, false, "an already-visible panel does not wake the shortened sleep again");
    assert.equal(o._quotaSleepWaiters.size, waiters.length, "and its waiter set is untouched");
    assert.equal([...o._quotaSleepWaiters][0], waiters[0], "by the same waiter reference");
    assert.equal(quotas.fetches, 1, "and the quotas were not queried again");
    assert.equal(quotaSleeps.length, 2, "and no third sleep is queued");

    // Park the loop cleanly so no background work outlives the test: a
    // waitForResume that throws a sentinel, and the loop's own promise that
    // catches it.
    const PARK = Symbol("park");
    o.waitForResume = () => { throw PARK; };
    o.alertsEnabled = false;
    quotaSleeps.splice(1).forEach((s) => s.res());
    await loop.catch((e) => {
      if (e !== PARK) throw e;
    });
  } finally {
    Date.now = realNow;
    quotaSleeps.forEach((s) => s.res());
  }
});

test("a hidden repaint of the demo stage keeps demo.json's finished flights", async () => {
  const { m } = await fixture({}, { hidden: true });
  const o = m.make({ demo: true });
  await o.loadDemo(m.cx);
  const finished = [...o.flights.values()].find((f) => o.routes.get(f.id)?.done);
  assert.ok(finished, "demo.json holds a flight whose request already finished");
  const { id: finishedId, state: finishedState, seat: finishedSeat } = finished;

  // Hide the panel and repaint: the demo picture must survive intact.
  assert.equal(o.isPanelVisible(), false, "the panel is hidden");
  assert.doesNotThrow(() => o.render(m.cx));
  assert.ok(o.flights.has(finishedId), "the finished flight survives a hidden repaint");
  assert.equal(o.flights.get(finishedId).state, finishedState, "and keeps its completed animation state");
  assert.equal(o.flights.get(finishedId).seat, finishedSeat, "and keeps the seat it landed on");
});

// ---------------------------------------------------------------------------
// Stream theme: which wires the travelling beam belongs to, and how a focus
// changes it. Every (width, color) a frame painted, in draw order: a beam
// slice's alpha rides in the colour's last two hex digits, so a dimmed layer
// shows up as a smaller alpha channel, and a beam's presence shows up as a set
// of narrow slices along the curve that a plain line never produces.
// ---------------------------------------------------------------------------

// Everything a frame painted, in draw order. A stroked path keeps its width,
// colour and geometry; a filled dot keeps its bg colour and the opacity its
// ancestors left it. A dot's total alpha is its own colour channel times that
// inherited opacity — the two are separate multipliers, so a dot painted under
// a dimmed parent is dimmer than its colour alone says.
function frameItems(tree) {
  const seen = new Set();
  const out = [];
  const walk = (v, inherited) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, inherited)); return; }
    const n = v.__node;
    if (!n || seen.has(n)) return;
    seen.add(n);
    const op = typeof n.args?.opacity === "number" ? inherited * n.args.opacity : inherited;
    if (n.paintPath) {
      out.push({ kind: "path", width: n.paintPath.__path.width, color: n.paintColor, ops: n.paintPath.__path.ops, opacity: op, node: n });
    } else if (typeof n.args?.bg === "string") {
      out.push({ kind: "dot", bg: n.args.bg, opacity: op, methods: [...n.methods], id: n.id, node: n });
    }
    n.kids.forEach((k) => walk(k, op));
  };
  walk(tree, 1);
  return out;
}

// Every stroked path a frame painted, in draw order — the paths only. The dots
// a wire paints (its specular head, its ports) are read through frameItems.
function paintedWires(tree) {
  return frameItems(tree).filter((it) => it.kind === "path");
}

// The alpha channel of a `#rrggbbaa` colour the mod painted, as 0..1.
const paintAlpha = (c) => parseInt(String(c).slice(7, 9), 16) / 255;

// Every paint_path op set a subtree painted, in draw order. One walk serves
// both wireDrawing and wireFrame: a node is visited once even when it is
// reachable by two routes, and a node that paints nothing contributes nothing.
function paintOpsOf(el) {
  const seen = new Set();
  const out = [];
  const walk = (v) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node;
    if (!n || seen.has(n)) return;
    seen.add(n);
    if (n.paintPath) out.push(n.paintPath.__path.ops);
    n.kids.forEach(walk);
  };
  walk(el);
  return out;
}

// What one wire drew. The glow and core nodes carry the wire's id, and a
// spark's filaments are pushed into the stage's children right after them, so
// a wire's own drawing is everything painted from its glow node up to the next
// wire's glow node. A static historical line paints exactly its glow and core
// and no filaments at all.
function wireDrawing(paint, tree, agent, key) {
  const core = find(tree, `wire-core-${agent}-${key}`);
  const glow = find(tree, `wire-glow-${agent}-${key}`);
  if (!core) return { drawn: false, glow: false, slices: [], core: null, all: [] };
  const own = new Set([...paintOpsOf(glow), ...paintOpsOf(core)]);
  const start = paint.findIndex((p) => own.has(p.ops));
  const nextGlow = paint.findIndex((p, i) => i > start && p.width === 3.0);
  const scope = nextGlow < 0 ? paint.slice(start) : paint.slice(start, nextGlow);
  return {
    drawn: true,
    glow: glow !== null,
    slices: scope.filter((p) => p.width !== 3.0 && p.width !== 1.0),
    core: scope.find((p) => p.width === 1.0),
    all: scope,
  };
}

// The whole of what one wire painted, paths and dots together, in draw order —
// so a dot can be matched to the wire whose pulse painted it.
function wireFrame(tree, agent, key) {
  const items = frameItems(tree);
  const own = new Set(paintOpsOf(find(tree, `wire-glow-${agent}-${key}`)));
  const start = items.findIndex((p) => p.kind === "path" && own.has(p.ops));
  const nextGlow = items.findIndex((p, i) => i > start && p.kind === "path" && p.width === 3.0);
  return nextGlow < 0 ? items.slice(start) : items.slice(start, nextGlow);
}

// A dot's total alpha: its own colour channel times the opacity its ancestors
// left it. A rounded div under a dimmed parent is dimmer than its colour says.
const dotAlpha = (it) => paintAlpha(it.bg) * it.opacity;

// A wire's specular head core: the white kernel dot the frame paints at a
// spark's head. It is identified by the shape and colour the product draws —
// a rounded, absolutely-placed dot with a numeric size and a pure white bg —
// never by an id the test would have to add to the product.
const headCores = (items) => items.filter((it) => it.kind === "dot"
  && it.methods.includes("rounded")
  && it.methods.includes("absolute")
  && typeof it.node.args?.size === "number"
  && /^#ffffff/i.test(String(it.bg)));

// A wire's arrival ring, the moment its pulse lands. The product draws it as an
// absolutely-placed rounded div with a 1px border and a border colour, sized and
// centred on the wire's own end point — no id, so it is matched on the shape the
// frame asked for and then located by that centre. frameItems keeps dots with a
// bg colour; a border-only ring has none, so it is collected from the node's own
// arguments. Its effective alpha is the border colour's channel times the
// opacity its ancestors left it, the same two multipliers a dot uses.
function ringItems(tree) {
  const out = [];
  const walk = (v, inherited) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, inherited)); return; }
    const n = v.__node;
    if (!n) return;
    const op = typeof n.args?.opacity === "number" ? inherited * n.args.opacity : inherited;
    if (n.args?.border_color != null && n.methods?.has("absolute") && typeof n.args?.size === "number") {
      out.push({ color: n.args.border_color, size: n.args.size, left: n.args.left, top: n.args.top, opacity: op });
    }
    (n.kids || []).forEach((k) => walk(k, op));
  };
  walk(tree, 1);
  return out;
}
// A ring's total alpha: the border colour's channel times the inherited opacity.
const ringAlpha = (it) => paintAlpha(it.color) * it.opacity;
// A ring's centre, from where the frame placed it and how big it drew it.
const ringCentre = (it) => [it.left + it.size / 2, it.top + it.size / 2];

// Every point a painted path passes through, in order — a stroked path's own
// geometry is what ties a slice to the wire it belongs to.
function pathPoints(p) {
  const pts = [];
  for (const op of p.ops) for (let i = 1; i < op.length; i += 2) pts.push([op[i], op[i + 1]]);
  return pts;
}

// A wire's own curve, as the frame would build it: the S from the agent's port
// to the account's dot. A full-length paint path is the core line or the glow,
// both of which span it exactly — a beam slice only ever spans part of it.
function wireCurve(o, agent, key) {
  return o.curveBetween(o.agentIndex(agent), o.acctIndex(key), o.geometry());
}

// Every stroked path a frame painted that spans this wire's whole curve, end to
// end. A wire that is on the stage paints at least one such path — its core line
// under stream, its glow above it. A wire that is not on stage paints none, and
// the only honest proof of that is the absence of the geometry: an absent node id
// says nothing about a path the frame could still have drawn.
function fullLengthPaths(paint, curve) {
  if (!curve) return [];
  const same = (a, b) => Math.abs(a - b) < 0.05;
  return paint.filter((p) => {
    const pts = pathPoints(p);
    return pts.length > 0
      && same(pts[0][0], curve.x0) && same(pts[0][1], curve.y0)
      && same(pts.at(-1)[0], curve.x3) && same(pts.at(-1)[1], curve.y3);
  });
}

// Assert a wire drew no full-length piece at all: not the id-carrying core, not
// an id-less plain line, not a glow. Absence is proven on the geometry.
function assertNoWirePainted(paint, o, agent, key, why) {
  const curve = wireCurve(o, agent, key);
  assert.ok(curve, `${agent} -> ${key} has a curve to look for`);
  const spans = fullLengthPaths(paint, curve);
  assert.equal(spans.length, 0,
    `${why}: no full-length path spans ${agent} -> ${key} (found ${spans.map((s) => `w=${s.width}`).join(", ") || "none"})`);
}

// Three agents / three accounts: enough rows that two live wires and a focus
// lifted historical wire can all coexist without sharing a row.
function streamStage() {
  return {
    agents: [
      { id: "claude", color: "#d97757" },
      { id: "codex", color: "#5e95d7" },
      { id: "pi", color: "#849e4a" },
    ],
    accounts: [
      { key: "anthropic", name: "Anthropic", model: "claude-sonnet-4" },
      { key: "openai", name: "OpenAI", model: "gpt-6.2-sol" },
      { key: "anyrouter", name: "AnyRouter", model: "claude-fable-5-2" },
    ],
  };
}

test("regression: completed held/waitDone flights never blink off before their final transition", async () => {
  const m = await loadMod();
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    for (const style of ["stream", "minimal", "magpie"]) {
      for (const state of ["held", "waitDone"]) {
        const o = m.make({ loaded: true, offline: "", stageStyle: style });
        const s = streamStage();
        o.agents = s.agents; o.accounts = s.accounts;
        const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: true, status: 200 }] };
        o.routes.set(r.id, r);
        o.start(r);
        const f = o.flights.get(r.id);
        Object.assign(f, { state, phase: "out", seat: "anthropic", held: state === "held" });
        assert.equal(o.stageRenderState().hasLive, true);
        r.done = true;
        const completed = o.stageRenderState();
        assert.ok(completed.liveAgents.has("claude"), "completion keeps the agent ON");
        assert.ok(completed.liveSeats.has("anthropic"));
        assert.equal(completed.hasLive, true);
        o.advance(f, now);
        assert.equal(f.state, "gone", `${style} retires completed ${state} flight without invisible return`);
        assert.equal(o.ticks.size, 0, `${style} has no invisible return or delayed text tick`);
      }
    }
  } finally { Date.now = realNow; }
});

test("stream transitions: start fades a wire in and launches its primary spark from the agent", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r);
    o.start(r);
    const alphaAt = (dt) => {
      now = 100000 + dt;
      const tree = o.render(m.cx);
      const core = wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core;
      assert.ok(core, "even the first transparent frame owns the wire");
      assert.equal(ringItems(tree).length, 0, "a fresh primary spark cannot arrive at the account yet");
      return { tree, alpha: paintAlpha(core.color) };
    };
    const first = alphaAt(0), middle = alphaAt(190), full = alphaAt(380);
    assert.equal(first.alpha, 0, "start, not cold route construction, seeds a transparent birth");
    assert.ok(middle.alpha > first.alpha && middle.alpha < full.alpha);
    assert.ok(Math.abs(middle.alpha - 0.24 * 0.875) <= 1 / 255);
    assert.ok(Math.abs(full.alpha - 0.24) <= 1 / 255);
    const heads = headCores(wireFrame(full.tree, "claude", "anthropic"));
    assert.equal(heads.length, 1, "waiting route draws its primary particle only");
    const c = wireCurve(o, "claude", "anthropic");
    const x = heads[0].node.args.left + heads[0].node.args.size / 2;
    const u = (380 / 3200) / 0.84;
    const p = 4 * u * u * u;
    assert.ok(Math.abs(x - (c.x0 + p * (c.x3 - c.x0))) < 0.5, "primary head advances from u=0, not the wall-clock phase");
    assert.ok(x > c.x0 && x < c.x0 + (c.x3 - c.x0) * 0.05);
    assert.equal(o._pendingBirthAgents.size, 0, "birth marker is consumed once");
  } finally { Date.now = realNow; }
});

test("stream transitions: completed wires keep moving while fading for 520ms then stop the frame loop", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r); o.start(r);
    o.render(m.cx);
    now += 600;
    o.render(m.cx);
    Object.assign(o.flights.get(r.id), { state: "held", phase: "out", seat: "anthropic" });
    r.done = true; Object.assign(r.tries[0], { done: true, status: 200 });
    o._stepFrame(m.cx);
    assert.equal(o.flights.size, 0, "no 1680ms invisible back flight remains");
    const exitAt = now;
    let prev = Infinity, prevX = -Infinity;
    for (const dt of [0, 130, 260, 390, 519]) {
      now = exitAt + dt;
      const tree = o.render(m.cx);
      const core = wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core;
      assert.ok(core, "exit track remains until its deadline");
      const alpha = paintAlpha(core.color);
      assert.ok(alpha <= prev, "track opacity decreases monotonically"); prev = alpha;
      assert.ok(Math.abs(alpha - 0.24 * Math.pow(1 - dt / 520, 2)) <= 1 / 255);
      const heads = headCores(wireFrame(tree, "claude", "anthropic"));
      assert.equal(heads.length, 1, "the exiting particle is not hard-cut");
      const x = heads[0].node.args.left + heads[0].node.args.size / 2;
      assert.ok(x > prevX, "the particle keeps sliding during fade"); prevX = x;
      assert.equal(o.needsFrameLoop(), true);
    }
    now = exitAt + 520;
    const redraws = m.cx.redraws;
    o._stepFrame(m.cx);
    assert.ok(m.cx.redraws > redraws, "expiry repaints the final invisible frame");
    assert.equal(find(o.render(m.cx), "wire-core-claude-anthropic"), null);
    assert.equal(o._wireAnim.size, 0);
    assert.equal(o.needsFrameLoop(), false);
    assert.equal(o._frameTimerActive, false);
    assert.equal(o.ticks.size, 0);
    o.hoveredAgent = "claude";
    o.render(m.cx);
    assert.equal(o.needsFrameLoop(), false, "T8: finished historical hover stays static");
  } finally { Date.now = realNow; }
});

test("stage transitions: idle pills interpolate both directions, retarget smoothly and settle on clock rollback", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const opacity = () => {
      const tree = o.render(m.cx);
      const agent = find(tree, "agent-pill-codex").__node.args.opacity ?? 1;
      assert.equal(find(tree, "acct-pill-openai").__node.args.opacity ?? 1, agent, "both columns share the same interpolated dim");
      return agent;
    };
    assert.equal(opacity(), 1, "cold idle is seeded immediately");
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(1, r);
    assert.equal(opacity(), 1, "target switch does not snap opacity");
    now += 140;
    const dimming = opacity();
    assert.ok(Math.abs(dimming - (1 + (0.48 - 1) * 0.875)) < 1e-9);
    r.done = true;
    assert.equal(opacity(), dimming, "mid-transition retarget starts from the currently drawn opacity");
    assert.equal(o.needsFrameLoop(), true, "dim alone earns frames after traffic ends");
    now += 140;
    assert.ok(opacity() > dimming && opacity() < 1);
    now += 140;
    assert.equal(opacity(), 1);
    assert.equal(o._stageDim.at, 0, "Pill dim itself finishes at 280ms");
    // This stream fixture also owns a 520ms wire exit. Finish that clock
    // before asserting total quiescence; do not confuse it with Pill dim.
    now += 240;
    o._stepFrame(m.cx);
    assert.equal(o.needsFrameLoop(), false);
    r.done = false;
    opacity(); now += 280;
    assert.equal(opacity(), 0.48);
    r.done = true; opacity(); now -= 1;
    o._stepFrame(m.cx);
    assert.equal(opacity(), 1, "clock rollback converges straight to the target");
    assert.equal(o.needsFrameLoop(), false);
    assert.equal(o._stageDim.at, 0);
  } finally { Date.now = realNow; }
});

test("regression C1: last-live pills stay bright while previously idle pills recover", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", masked: false, size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  o.accounts[0].plan = "max20x";
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r);
    let tree = o.render(m.cx);
    assert.equal(find(tree, "agent-pill-codex").__node.args.opacity, 0.48);
    r.done = true;
    const exitAt = now;
    for (const dt of [0, 140, 280]) {
      now = exitAt + dt;
      tree = o.render(m.cx);
      for (const id of ["agent-pill-claude", "acct-pill-anthropic", "acct-plan-anthropic"]) {
        const el = find(tree, id);
        assert.ok(el, id + " is visible");
        assert.equal(el.__node.args.opacity, undefined, id + " never dips below its default opacity");
        if (id.startsWith("acct-plan-")) {
          assert.equal(el.__node.kids[el.__node.kids.length - 1].__node.args.opacity, undefined, id + " text child never dips below its default opacity");
        }
      }
      const idle = 0.48 + 0.52 * (1 - Math.pow(1 - dt / 280, 3));
      assert.ok(Math.abs((find(tree, "agent-pill-codex").__node.args.opacity ?? 1) - idle) < 1e-9);
      assert.ok(Math.abs((find(tree, "acct-pill-openai").__node.args.opacity ?? 1) - idle) < 1e-9);
    }
    assert.equal(o._stageDim.exemptAgents.size, 0, "settled rise retires exemptions");
    assert.equal(o._stageDim.exemptSeats.size, 0);
    r.done = false; o.render(m.cx); now += 280; o.render(m.cx);
    r.done = true; o.render(m.cx);
    assert.ok(o._stageDim.exemptAgents.has("claude"));
    r.done = false; o.render(m.cx);
    assert.equal(o._stageDim.exemptAgents.size, 0, "a new dim target clears the prior rise");
    assert.equal(o._stageDim.exemptSeats.size, 0);
  } finally { Date.now = realNow; }
});

test("regression C2: expired or rolled-back exits restart before frame cleanup", async (t) => {
  for (const dt of [520, -1]) await t.test("reactivate at exitAt " + (dt >= 0 ? "+" : "") + dt, async () => {
    const m = await loadMod();
    const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
    const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
    const realNow = Date.now;
    let now = 100000;
    Date.now = () => now;
    try {
      const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
      o.routes.set(r.id, r); o.start(r); o.render(m.cx);
      now += 600; o.render(m.cx);
      r.done = true; o.flights.clear(); o.render(m.cx);
      const e = o._wireAnim.get("claude\u0000anthropic"), exitAt = e.exitAt;
      assert.equal(exitAt, now);
      now = exitAt + dt;
      const next = { id: 2, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
      o.routes.set(next.id, next); o.start(next);
      let tree = o.render(m.cx); // Deliberately no _stepFrame() between exit and reactivation.
      assert.equal(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color), 0);
      assert.equal(e.birthAt, now); assert.equal(e.originAt, now); assert.equal(e.exitAt, 0);
      now += 380; tree = o.render(m.cx);
      assert.ok(Math.abs(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color) - 0.24) <= 1 / 255);
      const heads = headCores(wireFrame(tree, "claude", "anthropic"));
      assert.equal(heads.length, 1);
      const c = wireCurve(o, "claude", "anthropic");
      const p = 4 * Math.pow(380 / 3200 / 0.84, 3);
      assert.ok(Math.abs(heads[0].node.args.left + heads[0].node.args.size / 2 - (c.x0 + p * (c.x3 - c.x0))) < 0.5);
    } finally { Date.now = realNow; }
  });
});

test("regression C3: hover preserves moving exits and a static history track never blinks on start", async (t) => {
  for (const scenario of ["exiting", "static"]) await t.test(scenario, async () => {
    const m = await loadMod();
    const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
    const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
    const realNow = Date.now;
    let now = 100000;
    Date.now = () => now;
    try {
      const r = { id: 1, agent: "claude", done: scenario === "static", tries: [{ id: "anthropic", done: scenario === "static" }] };
      o.routes.set(r.id, r);
      if (scenario === "exiting") {
        o.start(r); o.render(m.cx); now += 600; o.render(m.cx);
        r.done = true; o.flights.clear(); o.render(m.cx);
        const e = o._wireAnim.get("claude\u0000anthropic"), exitAt = e.exitAt, birthAt = e.birthAt, originAt = e.originAt;
        now = exitAt + 200;
        o.hoveredAgent = "claude";
        let tree = o.render(m.cx);
        assert.equal(e.exitAt, exitAt, "hover cannot erase the exit clock");
        assert.equal(e.birthAt, birthAt); assert.equal(e.originAt, originAt);
        const alpha = paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color);
        assert.ok(Math.abs(alpha - 0.24 * Math.pow(1 - 200 / 520, 2)) <= 1 / 255);
        const heads = headCores(wireFrame(tree, "claude", "anthropic"));
        assert.equal(heads.length, 1, "hover keeps the sliding particle");
        const x = heads[0].node.args.left + heads[0].node.args.size / 2;
        o.hoveredAgent = null; now = exitAt + 300; tree = o.render(m.cx);
        const later = wireDrawing(paintedWires(tree), tree, "claude", "anthropic");
        assert.ok(later.core, "moving exit survives mouse leave");
        assert.ok(Math.abs(paintAlpha(later.core.color) - 0.24 * Math.pow(1 - 300 / 520, 2)) <= 1 / 255);
        const laterHeads = headCores(wireFrame(tree, "claude", "anthropic"));
        assert.equal(laterHeads.length, 1);
        assert.ok(laterHeads[0].node.args.left + laterHeads[0].node.args.size / 2 > x);
        now = exitAt + 520; tree = o.render(m.cx);
        assertNoWirePainted(paintedWires(tree), o, "claude", "anthropic", "exit naturally finishes after hover");
      } else {
        o.hoveredAcct = "anthropic";
        let tree = o.render(m.cx);
        assert.ok(Math.abs(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color) - 0.55) <= 1 / 255);
        assert.equal(headCores(wireFrame(tree, "claude", "anthropic")).length, 0);
        const next = { id: 2, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
        o.routes.set(next.id, next); o.start(next); tree = o.render(m.cx);
        assert.ok(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color) >= 0.24 - 1 / 255,
          "an already-visible history track cannot drop to transparent on start");
        assert.equal(o._wireAnim.get("claude\u0000anthropic").originAt, now);
        now += 380; tree = o.render(m.cx);
        assert.equal(headCores(wireFrame(tree, "claude", "anthropic")).length, 1, "new primary particle slides out from the agent");
      }
    } finally { Date.now = realNow; }
  });
});

test("regression C4: same-snapshot starts for one agent fade both seat wires in", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    o.applyTraceSnapshot({ object: "trace", seq: 1, routes: [
      { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] },
      { id: 2, agent: "claude", done: false, tries: [{ id: "openai", done: false }] },
    ] }, m.cx);
    assert.equal(o.flights.size, 2, "snapshot really starts both routes");
    let tree = o.render(m.cx);
    for (const key of ["anthropic", "openai"]) {
      assert.equal(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", key).core.color), 0, key + " has its own transparent entrance");
      assert.equal(o._wireAnim.get("claude\u0000" + key).originAt, now);
    }
    assert.equal(o._pendingBirthAgents.size, 0, "agent marker is consumed after both pairs");
    now += 190; tree = o.render(m.cx);
    for (const key of ["anthropic", "openai"]) {
      assert.ok(Math.abs(paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", key).core.color) - 0.24 * 0.875) <= 1 / 255);
    }
  } finally { Date.now = realNow; }
});

test("regression C5: style cycling retires exits and dim state without ghost wires or idle frames", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r); o.render(m.cx);
    r.done = true; o.render(m.cx);
    assert.equal(o._wireAnim.size, 1, "fixture owns an ongoing exit");
    assert.equal(o._stageDim.to, 1); assert.equal(o._stageDim.at, now);
    for (const style of ["magpie", "minimal", "stream"]) {
      o.cycleStageStyle(m.cx);
      assert.equal(o.stageStyle, style);
      assert.equal(o._wireAnim.size, 0, "cycle immediately clears exits");
      assert.equal(o._pendingBirthAgents.size, 0); assert.equal(o._wirePhase.size, 0);
      assert.equal(o._stageDim.at, 0); assert.equal(o._stageDim.seeded, false);
      for (const key of ["prevLiveAgents", "prevLiveSeats", "exemptAgents", "exemptSeats"]) assert.equal(o._stageDim[key].size, 0);
      assert.equal(o.needsFrameLoop(), false, "style cycle has no idle animation work");
    }
    const tree = o.render(m.cx);
    assertNoWirePainted(paintedWires(tree), o, "claude", "anthropic", "stream does not revive an old exit");
    assert.equal(find(tree, "agent-pill-codex").__node.args.opacity, undefined);
    assert.equal(o.needsFrameLoop(), false);
    o.onFrameTick(m.cx); // The recorder never fires repeating timers on its own.
    assert.equal(o._frameTimerActive, false, "the existing timer stops on its next callback");
  } finally { Date.now = realNow; }
});

test("regression C6: held focus crosses exit expiry without reviving history or idle frames", async (t) => {
  for (const frameFirst of [true, false]) for (const focus of ["hoveredAgent", "hoveredAcct"]) {
    await t.test((frameFirst ? "frame then render" : "direct render") + " / " + focus, async () => {
      const m = await loadMod();
      const o = m.make({ loaded: true, offline: "", stageStyle: "stream", size: { width: 500, height: 600 } });
      const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
      const realNow = Date.now;
      let now = 100000;
      Date.now = () => now;
      try {
        const pair = "claude\u0000anthropic", focused = focus === "hoveredAgent" ? "claude" : "anthropic";
        const alpha = (tree) => paintAlpha(wireDrawing(paintedWires(tree), tree, "claude", "anthropic").core.color);
        const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
        o.routes.set(r.id, r); o.start(r); o.render(m.cx);
        now += 600; o.render(m.cx);
        o[focus] = focused; r.done = true; o.flights.clear(); o.render(m.cx);
        const exitAt = o._wireAnim.get(pair).exitAt;
        now = exitAt + 519;
        const before = alpha(o.render(m.cx));
        assert.ok(before <= 1 / 255, "the held-focus wire has faded to near zero");
        assert.equal(o.needsFrameLoop(), true, "the last exit millisecond still owns frames");
        now = exitAt + 520;
        if (frameFirst) o._stepFrame(m.cx);
        let tree = o.render(m.cx);
        assert.ok(!find(tree, "wire-core-claude-anthropic"), "expiry must not revive a 0.55 history track under held focus");
        assert.ok(!find(tree, "wire-glow-claude-anthropic"), "settled history has no glow");
        assert.ok(!find(tree, "port-live-s:anthropic"), "settled history has no historical port");
        assert.equal(o._wireAnim.get(pair).exitSettled, true);
        assert.equal(o._wireAnim.get(pair).exitAt, 0); assert.equal(o._wireAnim.get(pair).birthAt, 0);
        assert.equal(o.needsFrameLoop(), false, "settled held focus never spins at 30 FPS");
        assert.ok(!find(o.render(m.cx), "wire-core-claude-anthropic"), "a second held-focus render stays invisible");
        assert.equal(o.needsFrameLoop(), false);

        const next = { id: 2, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
        o.routes.set(next.id, next); o.start(next); tree = o.render(m.cx);
        assert.equal(alpha(tree), 0, "a request on the settled pair starts at transparent zero");
        assert.equal(o._wireAnim.get(pair).exitSettled, false);
        assert.equal(o._wireAnim.get(pair).birthAt, now); assert.equal(o._wireAnim.get(pair).originAt, now);
        now += 190; assert.ok(Math.abs(alpha(o.render(m.cx)) - 0.24 * 0.875) <= 1 / 255);
        now += 190; assert.ok(Math.abs(alpha(o.render(m.cx)) - 0.24) <= 1 / 255);
        next.done = true; o.flights.clear(); o.render(m.cx);
        now += 520; if (frameFirst) o._stepFrame(m.cx); o.render(m.cx);
        assert.equal(o._wireAnim.get(pair).exitSettled, true);
        o[focus] = null; o.render(m.cx);
        assert.equal(o._wireAnim.has(pair), false, "leaving focus retires the settled marker immediately");
        o[focus] = focused; tree = o.render(m.cx);
        assert.ok(Math.abs(alpha(tree) - 0.55) <= 1 / 255, "a later deliberate hover can lift static history normally");
        assert.equal(headCores(wireFrame(tree, "claude", "anthropic")).length, 0);
        assert.equal(o.needsFrameLoop(), false, "deliberate historical hover stays static");
      } finally { o.close(); Date.now = realNow; }
    });
  }
});

test("regression C7: new traffic interrupts pill recovery from each pill's actual opacity", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", masked: false, size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  o.accounts[0].plan = "max20x";
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r); o.render(m.cx);
    r.done = true; o.render(m.cx);
    now += 16;
    let tree = o.render(m.cx);
    // The notch mask never dims; its text child carries the pill alpha instead.
    const opacity = (tree, id) => {
      const el = find(tree, id); assert.ok(el, id + " exists");
      const node = id.startsWith("acct-plan-") ? el.__node.kids[el.__node.kids.length - 1].__node : el.__node;
      return node.args.opacity ?? 1;
    };
    const exemptIds = ["agent-pill-claude", "acct-pill-anthropic", "acct-plan-anthropic"];
    const idleIds = ["agent-pill-pi", "acct-pill-anyrouter"];
    for (const id of exemptIds) assert.equal(opacity(tree, id), 1);
    const current = opacity(tree, idleIds[0]);
    assert.ok(current > 0.48 && current < 0.6, "other idle pills have only recovered to about 0.56");
    const next = { id: 2, agent: "codex", done: false, tries: [{ id: "openai", done: false }] };
    o.routes.set(next.id, next); o.start(next); tree = o.render(m.cx);
    for (const id of exemptIds) assert.equal(opacity(tree, id), 1, id + " must not jump to the global recovery opacity");
    for (const id of idleIds) assert.equal(opacity(tree, id), current);
    const dimAt = now;
    for (const dt of [16, 140, 279, 280]) {
      now = dimAt + dt; tree = o.render(m.cx);
      const k = 1 - Math.pow(1 - dt / 280, 3);
      for (const id of exemptIds) assert.ok(Math.abs(opacity(tree, id) - (1 - 0.52 * k)) < 1e-9, id + " dims smoothly from 1");
      for (const id of idleIds) assert.ok(Math.abs(opacity(tree, id) - (current + (0.48 - current) * k)) < 1e-9, id + " keeps its own global start");
    }
    assert.equal(o._stageDim.exemptAgents.size, 0); assert.equal(o._stageDim.exemptSeats.size, 0);
    assert.equal(o._stageDim.exemptFrom, null, "expiry clears the dedicated start");

    // Re-interrupt a dedicated dim: old exemptions resume their actual alpha,
    // while the newly finished codex/openai pills start their rise at 1.
    next.done = true; o.flights.clear(); o.render(m.cx); now += 16; o.render(m.cx);
    r.done = false; o.start(r); o.render(m.cx); now += 140; tree = o.render(m.cx);
    const codexIds = ["agent-pill-codex", "acct-pill-openai"];
    const dedicated = opacity(tree, codexIds[0]);
    assert.ok(Math.abs(dedicated - (1 - 0.52 * 0.875)) < 1e-9);
    r.done = true; o.flights.clear(); tree = o.render(m.cx);
    for (const id of codexIds) assert.equal(opacity(tree, id), dedicated, id + " reverses without snapping back to 1");
    for (const id of exemptIds) assert.equal(opacity(tree, id), 1, id + " has just gone offline and stays bright");
    now += 140; tree = o.render(m.cx);
    for (const id of codexIds) assert.ok(Math.abs(opacity(tree, id) - (dedicated + (1 - dedicated) * 0.875)) < 1e-9);
    for (const id of exemptIds) assert.equal(opacity(tree, id), 1);
    now += 140; o._stepFrame(m.cx); o.render(m.cx);
    assert.equal(o._stageDim.exemptFrom, null); assert.equal(o._stageDim.exemptAgents.size, 0); assert.equal(o._stageDim.exemptSeats.size, 0);
    r.done = false; o.render(m.cx); now += 280; o.render(m.cx);
    r.done = true; o.render(m.cx); now -= 1; o._stepFrame(m.cx);
    assert.equal(o._stageDim.exemptFrom, null); assert.equal(o._stageDim.exemptAgents.size, 0); assert.equal(o._stageDim.exemptSeats.size, 0);
    r.done = false; o.render(m.cx); now += 280; o.render(m.cx); r.done = true; o.render(m.cx);
    o.resetStageTransitions();
    assert.equal(o._stageDim.exemptFrom, null); assert.equal(o._stageDim.exemptAgents.size, 0); assert.equal(o._stageDim.exemptSeats.size, 0);
  } finally { o.close(); Date.now = realNow; }
});

test("regression C8: pills going offline during hover recovery stay at their live opacity", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "stream", masked: false, size: { width: 500, height: 600 } });
  const s = streamStage(); o.agents = s.agents; o.accounts = s.accounts;
  o.accounts[0].plan = "max20x";
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const r = { id: 1, agent: "claude", done: false, tries: [{ id: "anthropic", done: false }] };
    o.routes.set(r.id, r); o.start(r); o.render(m.cx);
    now += 280;
    let tree = o.render(m.cx);
    assert.equal(find(tree, "agent-pill-codex").__node.args.opacity, 0.48, "idle pills have settled dim");
    o.hoveredAgent = "pi"; tree = o.render(m.cx);
    const riseAt = now, d = o._stageDim;
    assert.equal(d.to, 1); assert.equal(d.at, riseAt, "hover starts recovery while claude is live");
    assert.equal(find(tree, "agent-pill-claude").__node.args.opacity, undefined);
    assert.equal(find(tree, "agent-pill-codex").__node.args.opacity, 0.48);
    now += 16; r.done = true; o.flights.clear(); tree = o.render(m.cx);
    for (const id of ["agent-pill-claude", "acct-pill-anthropic", "acct-plan-anthropic"]) {
      const el = find(tree, id);
      assert.ok(el, id + " exists");
      assert.equal(el.__node.args.opacity, undefined, id + " stays at default opacity instead of global recovery");
      if (id.startsWith("acct-plan-")) {
        assert.equal(el.__node.kids[el.__node.kids.length - 1].__node.args.opacity, undefined, id + " text child stays at default opacity instead of global recovery");
      }
    }
    const idle = 0.48 + 0.52 * (1 - Math.pow(1 - 16 / 280, 3));
    assert.ok(Math.abs(find(tree, "agent-pill-codex").__node.args.opacity - idle) < 1e-9, "originally idle pills still interpolate");
    assert.deepEqual([...d.exemptAgentFrom], [["claude", 1]], "late exemptions retain their actual start");
    assert.deepEqual([...d.exemptSeatFrom], [["anthropic", 1]]);
    now = riseAt + 280; tree = o.render(m.cx);
    assert.equal(find(tree, "agent-pill-codex").__node.args.opacity, undefined, "recovery settles at full opacity");
    for (const key of ["exemptAgents", "exemptSeats", "exemptAgentFrom", "exemptSeatFrom"]) assert.equal(d[key].size, 0, key + " expires");
    assert.equal(d.exemptFrom, null); assert.equal(d.at, 0);
  } finally { o.close(); Date.now = realNow; }
});

test("stream draws every visible live wire with sparks, and a focus only dims the rest", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // Two distinct live wires, plus a third agent whose only route is finished:
  // that wire reaches the stage only while its own agent or seat is focused.
  // estTok puts both live wires in the streaming stage (three sparks each).
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, estTok: 100, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, estTok: 100, tries: [{ id: "anyrouter", name: "b", done: false }] });
  o.routes.set(3, { id: 3, agent: "codex", model: "m", done: true, status: 200, tries: [{ id: "openai", name: "c", done: true, status: 200 }] });

  // A spark's filaments depend on where along the wire they sit, so the clock
  // is pinned to an instant mid-travel: what is compared below is which layers
  // exist and how bright they are, not where a spark happens to be.
  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 600;
  Date.now = () => FIXED;
  try {
    // No focus: both live wires are full-brightness spark carriers, and the
    // finished one is not on the stage at all — a focus must never invent a
    // visible wire.
    const noFocus = o.render(m.cx);
    const noFocusPaint = paintedWires(noFocus);
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const w = wireDrawing(noFocusPaint, noFocus, a, k);
      assert.ok(w.drawn, `${a} -> ${k} is drawn with no focus`);
      assert.ok(w.glow, `${a} -> ${k} has a glow node with no focus`);
      assert.ok(w.slices.length > 0, `${a} -> ${k} draws spark filaments with no focus`);
    }
    // Not on the stage means no geometry of its own at all: not the id-carrying
    // core, not an id-less plain line, not a glow. An absent node id says
    // nothing about a path the frame could still have drawn.
    assertNoWirePainted(noFocusPaint, o, "codex", "openai",
      "unfocused history draws no path");

    // Focus claude: the matched wire keeps its brightness while the other live
    // wire is dimmed but still carries sparks — the defect that hid it entirely.
    o.hoveredAgent = "claude";
    const focused = o.render(m.cx);
    const focusedPaint = paintedWires(focused);
    const matched = wireDrawing(focusedPaint, focused, "claude", "anthropic");
    const other = wireDrawing(focusedPaint, focused, "pi", "anyrouter");
    assert.ok(matched.glow, "the focused wire keeps its glow node");
    assert.ok(matched.slices.length > 0, "the focused wire keeps its sparks");
    assert.ok(other.glow, "the other live wire still has a glow node under stream");
    assert.ok(other.slices.length > 0, "the other live wire still draws sparks while another agent is focused");

    // dimFactor is a fixed colour factor: every layer of the unfocused wire is
    // dimmer than the focused one, its core line and head core included. Both
    // wires sit at the same instant, so the same layer type differs only by
    // that factor — the unfocused core sits below the focused one.
    assert.ok(paintAlpha(other.core.color) < paintAlpha(matched.core.color),
      `unfocused core alpha ${paintAlpha(other.core.color)} is below focused ${paintAlpha(matched.core.color)}`);
    // The specular head is the white kernel dot, not a stroke. Both live wires
    // drew a head at this instant; the unfocused wire's is dimmer, and its head
    // still sits on the wire's own curve: its centre lies on the line between
    // the agent's port and the account's dot, which is what ties it to this wire
    // rather than to the one drawn beside it.
    const headA = headCores(wireFrame(focused, "claude", "anthropic"));
    const headB = headCores(wireFrame(focused, "pi", "anyrouter"));
    assert.ok(headA.length > 0, "the focused wire drew its head core");
    assert.ok(headB.length > 0, "the unfocused wire drew its head core");
    const centre = (it) => [it.node.args.left + it.node.args.size / 2, it.node.args.top + it.node.args.size / 2];
    const curve = wireCurve(o, "claude", "anthropic");
    const [hx, hy] = centre(headA[0]);
    assert.ok(hx >= curve.x0 && hx <= curve.x3 && Math.abs(hy - curve.y0) < 0.5,
      `the focused head sits on its own wire at (${hx.toFixed(1)}, ${hy.toFixed(1)})`);
    assert.ok(dotAlpha(headB[0]) < dotAlpha(headA[0]),
      `unfocused head alpha ${dotAlpha(headB[0]).toFixed(4)} is below focused ${dotAlpha(headA[0]).toFixed(4)}`);

    // Move the focus off (select the third agent): the finished wire it lifts is
    // a static lit track of its own — no sparks for history — distinguishable
    // from the live ones by its brightened core.
    o.hoveredAgent = null;
    o.selectedAgent = "codex";
    const selected = o.render(m.cx);
    const selectedPaint = paintedWires(selected);
    const lifted = wireDrawing(selectedPaint, selected, "codex", "openai");
    assert.ok(lifted.glow, "the selected agent's finished wire is lifted onto the stage with a glow node");
    assert.equal(lifted.slices.length, 0, "the lifted historical wire carries no sparks: history is static");
    // Its emphasis is its own: the historical wire is matched by the selection,
    // so its track brightens to 0.55, well above the dimmed unfocused live one.
    const dimmedLive = wireDrawing(selectedPaint, selected, "claude", "anthropic");
    assert.ok(Math.abs(paintAlpha(lifted.core.color) - 0.55) < 1.5 / 255,
      `the matched historical track brightens to 0.55 (got ${paintAlpha(lifted.core.color).toFixed(4)})`);
    assert.ok(paintAlpha(lifted.core.color) > paintAlpha(dimmedLive.core.color),
      "the selected historical wire outshines the live wire the selection did not match");

    // Ports keep their original predicate: a live port that reaches a matched
    // wire keeps its id and its static dot, and a live wire the focus did not
    // match loses it — the same rule the spark change applied.
    assert.notEqual(find(focused, "port-live-a:claude"), null, "the focused live wire's port keeps its live dot");
    assert.equal(find(focused, "port-live-a:pi"), null,
      "the unfocused live wire's port does not claim a live dot just because stream dims a wire onto it");
  } finally {
    Date.now = realNow;
  }
});

test("stream's static glow carries no loop, and the arrival ripple grows and fades to zero", async () => {
  // The two layers this pins are drawn without an id and without a colour a test
  // could reuse: the glow is a static halo node that must carry no breathing
  // spec, and the arrival ripple is a bordered div sized and centred on the
  // wire's end. Both are read back from the node the frame built, so what is
  // asserted is what was asked for rather than what a later change left behind.
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // Two streaming wires: estTok gives each three sparks on a 3200ms period.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, estTok: 100, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, estTok: 100, tries: [{ id: "anyrouter", name: "b", done: false }] });

  const realNow = Date.now;
  // One instant inside the primary spark's arrival ripple, pinned so the
  // ripple's phase — and so its size and alpha — is not left to chance.
  // claude -> anthropic holds wire phase 0, so at 2880ms into the 3200ms
  // period its primary particle sits at u = 0.9: rt = (0.9 - 0.76) / 0.24.
  const FIXED = 1_700_000_000_000 + 2880;
  Date.now = () => FIXED;
  try {
    const tree = o.render(m.cx);

    // --- the glow is static: no breathing loop on any wire node ---
    // The old implementation breathed the glow through a GPUI .loop("opacity")
    // on top of the JS frame animation; the spark refactor removed that second
    // animated layer, and a glow node that grows a loop back would fail here.
    const glowPaint = (el) => {
      const out = [];
      const seen = new Set();
      const walk = (v) => {
        if (v == null || typeof v !== "object" && typeof v !== "function") return;
        if (Array.isArray(v)) { v.forEach(walk); return; }
        const n = v.__node;
        if (!n || seen.has(n)) return;
        seen.add(n);
        if (n.paintPath) out.push({ width: n.paintPath.__path.width, color: n.paintColor });
        n.kids.forEach(walk);
      };
      walk(el);
      return out;
    };
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const glow = find(tree, `wire-glow-${a}-${k}`);
      assert.notEqual(glow, null, `${a} -> ${k} has a glow node`);
      assert.equal(glow.__node.args?.loop ?? null, null,
        `${a} -> ${k}'s glow is a static halo: no .loop("opacity") on top of the spark animation`);
      const painted = glowPaint(glow);
      assert.equal(painted.length, 1, `${a} -> ${k}'s glow paints exactly one path`);
      assert.equal(painted[0].width, 3.0, `${a} -> ${k}'s glow is the 3.0-wide base halo`);
      assert.ok(Math.abs(paintAlpha(painted[0].color) - 0.055) < 1.5 / 255,
        `${a} -> ${k}'s glow sits at its restrained 0.055 alpha (got ${paintAlpha(painted[0].color).toFixed(4)})`);
    }

    // --- the arrival ripple, at the instant this wire's primary spark lands ---
    const rings = ringItems(tree);
    assert.ok(rings.length > 0, "an arriving spark paints a ripple");
    // Which wire it belongs to: the ripple is centred on the wire's own end
    // point, so it is matched by position rather than by an id the product has
    // no reason to carry.
    const curve = wireCurve(o, "claude", "anthropic");
    const [cx3, cy3] = [curve.x3, curve.y3];
    const ring = rings.find((it) => {
      const [rx, ry] = ringCentre(it);
      return Math.abs(rx - cx3) < 0.75 && Math.abs(ry - cy3) < 0.75;
    });
    assert.ok(ring, `a ripple is centred on claude -> anthropic's end point (${cx3.toFixed(1)}, ${cy3.toFixed(1)});`
      + ` got ${rings.map((it) => ringCentre(it).map((v) => v.toFixed(1)).join(",")).join(" | ")}`);
    // It is really drawn: a 1px border, the width the product asks for.
    assert.ok(ring.size > 0, `the ripple is the bordered div the frame built (size ${ring.size.toFixed(2)})`);
    // Its numbers are recomputed from the pinned instant: at u = 0.9 the
    // ripple has grown to 4.4 + re * 10 and faded to (1 - rt)^2 * 0.45 — the
    // product's own fade, not a range check. A dropped or doubled multiply is
    // orders of magnitude outside the hex quantum (1/255).
    const rt = (0.9 - 0.76) / 0.24;
    const re = 1 - Math.pow(1 - rt, 3);
    const expectedSize = 4.4 + re * 10.0;
    const expectedAlpha = Math.pow(1 - rt, 2) * 0.45;
    assert.ok(Math.abs(ring.size - expectedSize) < 0.05,
      `the ripple has grown to its u = 0.9 size (${ring.size.toFixed(2)} vs ${expectedSize.toFixed(2)})`);
    const a = ringAlpha(ring);
    assert.ok(Math.abs(a - expectedAlpha) < 1.5 / 255,
      `the ripple's alpha is (1 - rt)^2 * 0.45 at u = 0.9 (got ${a.toFixed(6)}, expected ${expectedAlpha.toFixed(6)})`);
    // The clock is restored after each sample: the samples below are taken
    // at FIXED, and a helper that left the clock moved would silently compare
    // three different instants.
    const sizeAt = (t) => {
      Date.now = () => t;
      const found = ringItems(o.render(m.cx)).find((it) => {
        const [rx, ry] = ringCentre(it);
        return Math.abs(rx - cx3) < 0.75 && Math.abs(ry - cy3) < 0.75;
      });
      Date.now = () => FIXED;
      return found;
    };
    const earlier = sizeAt(FIXED - 320); // u = 0.8, early in the fade
    const later = sizeAt(FIXED + 256);   // u = 0.98, near the end
    assert.ok(earlier && later, "the ripple exists across the fade, not at one instant only");
    assert.ok(earlier.size < ring.size && ring.size < later.size,
      `the ripple grows through the fade (${earlier.size.toFixed(2)} < ${ring.size.toFixed(2)} < ${later.size.toFixed(2)})`);
    // The same fade dims it: alpha falls as the size grows, so the two are
    // the one animation rather than two independent ones.
    assert.ok(ringAlpha(earlier) > a && a > ringAlpha(later),
      `the ripple fades as it grows (${ringAlpha(earlier).toFixed(4)} > ${a.toFixed(4)} > ${ringAlpha(later).toFixed(4)})`);
    // And it fades to exactly zero before the cycle wraps: at u = 0.995 the
    // border channel quantises to nothing, so nothing snaps at the wrap.
    const nearEnd = sizeAt(1_700_000_000_000 + 3184);
    assert.ok(nearEnd && ringAlpha(nearEnd) === 0,
      `the ripple reaches zero alpha as u -> 1 (got ${nearEnd ? ringAlpha(nearEnd).toFixed(4) : "missing"})`);

    // A focus dims the ripple with the rest of the wire, by the same colour
    // factor: the ripple's alpha is the unfocused one scaled down, and its
    // geometry is untouched.
    o.hoveredAgent = "pi";
    const dimmedTree = o.render(m.cx);
    const dimmedRing = ringItems(dimmedTree).find((it) => {
      const [rx, ry] = ringCentre(it);
      return Math.abs(rx - cx3) < 0.75 && Math.abs(ry - cy3) < 0.75;
    });
    assert.ok(dimmedRing, "the unfocused wire's ripple is still drawn");
    assert.ok(Math.abs(dimmedRing.size - ring.size) < 1e-9,
      "dimming changes the ripple's colour, never its geometry");
    // The dim is the same colour factor the rest of the wire uses — 0.16 for
    // a wire the focus did not match — so the ripple's alpha is the unfocused
    // one times exactly that, not merely "smaller".
    assert.ok(Math.abs(ringAlpha(dimmedRing) - a * 0.16) < 1.5 / 255,
      `the unfocused ripple is the focused one scaled by the wire's own dim factor`
      + ` (${ringAlpha(dimmedRing).toFixed(6)} vs ${(a * 0.16).toFixed(6)})`);

    // The static glow dims with the wire the same way: the unfocused frame
    // keeps the halo node but paints it at 0.055 * 0.16, never at a doubled
    // factor and never left bright while the rest of the wire dims.
    const quietGlowPaint = glowPaint(find(dimmedTree, "wire-glow-claude-anthropic"));
    assert.equal(quietGlowPaint.length, 1, "the dimmed wire's glow still paints once");
    assert.ok(Math.abs(paintAlpha(quietGlowPaint[0].color) - 0.055 * 0.16) < 1.5 / 255,
      `the unfocused glow dims once: ${paintAlpha(quietGlowPaint[0].color).toFixed(4)} vs ${0.055 * 0.16}`);
  } finally {
    Date.now = realNow;
  }
});

test("stream hues a legal-but-special agent id from the palette's own keys, not an inherited one", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  // The special-named agent holds a row of its own on the stage.
  o.agents = [...s.agents, { id: "constructor", color: s.agents[0].color }];
  o.accounts = s.accounts;
  // `constructor` is a key Object.prototype owns. An agent may be called that:
  // agent ids are free-form strings from the gateway. hueOf() must still give
  // the wire a real palette colour and a real beam.
  o.routes.set(1, {
    id: 1, agent: "constructor", model: "m", done: false,
    tries: [{ id: "anthropic", name: "a", done: false }],
  });

  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 200;
  Date.now = () => FIXED;
  try {
    const tree = o.render(m.cx);

    const w = wireDrawing(paintedWires(tree), tree, "constructor", "anthropic");
    assert.ok(w.glow, "the special-named agent's wire has a glow node");
    // The wire's own colour is a palette entry — not the undefined one HUES[<inherited key>]
    // would yield. Every painted layer is a full rgba colour in that hue; the
    // bare hue itself survives on the live port dot.
    for (const p of w.all) {
      assert.ok(/^#[0-9a-f]{8}$/i.test(String(p.color)),
        `layer width ${p.width} painted a full rgba colour, got ${p.color}`);
    }
    // The port dot for that wire is painted in the wire's own palette hue.
    const port = find(tree, "port-live-a:constructor");
    assert.notEqual(port, null, "the special-named agent's port is painted");
    const hue = port.__node.args.bg;
    assert.ok(/^#[0-9a-f]{6}$/i.test(hue), `the wire's hue is a palette hex, got ${hue}`);
    assert.notEqual(hue, "#ffffee", "the hue is not the all-channel fallback");
    for (const p of w.all) {
      assert.ok(String(p.color).toLowerCase().startsWith(hue.toLowerCase()),
        `layer paints the wire's own palette hue, got ${p.color}`);
    }
  } finally {
    Date.now = realNow;
  }
});

test("stream lifts a focused historical wire as a static lit track and leaves the other history alone", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // Only finished routes: claude -> anthropic and pi -> anyrouter. Nothing is
  // in flight, so a wire is on stage only where a focus lifts it out of history.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: true, status: 200, tries: [{ id: "anthropic", name: "a", done: true, status: 200 }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: true, status: 200, tries: [{ id: "anyrouter", name: "b", done: true, status: 200 }] });

  o.hoveredAgent = "claude";
  const byAgent = o.render(m.cx);
  const matched = wireDrawing(paintedWires(byAgent), byAgent, "claude", "anthropic");
  assert.ok(matched.glow, "the focused historical wire has a glow node");
  assert.equal(matched.slices.length, 0, "the focused historical wire carries no sparks: history is static");
  // Its track is the one layer the focus brightens: a matched historical line
  // sits at 0.55 instead of the plain 0.24.
  assert.ok(Math.abs(paintAlpha(matched.core.color) - 0.55) < 1.5 / 255,
    `the matched historical track brightens to 0.55 (got ${paintAlpha(matched.core.color).toFixed(4)})`);
  // The other pair is not on the stage at all: nothing spans its curve, not the
  // id-carrying core and not an id-less plain line either.
  const byAgentPaint = paintedWires(byAgent);
  assertNoWirePainted(byAgentPaint, o, "pi", "anyrouter",
    "a historical wire of an unfocused agent is not lifted onto the stage");
  assert.equal(find(byAgent, "wire-core-pi-anyrouter"), null,
    "the unfocused historical wire has no id-carrying core either");

  // The same lift through the account side of the focus.
  o.hoveredAgent = null;
  o.hoveredAcct = "anyrouter";
  const byAcct = o.render(m.cx);
  const acctMatched = wireDrawing(paintedWires(byAcct), byAcct, "pi", "anyrouter");
  assert.ok(acctMatched.glow, "focusing the account seat gives its historical wire a glow node");
  assert.equal(acctMatched.slices.length, 0, "the account-focused historical wire carries no sparks either");
  const byAcctPaint = paintedWires(byAcct);
  assertNoWirePainted(byAcctPaint, o, "claude", "anthropic",
    "the other agent's historical wire is not lifted by an account focus");
  assert.equal(find(byAcct, "wire-core-claude-anthropic"), null,
    "the other agent's historical wire has no id-carrying core either");
});

test("stream dims a returning wire's track exactly once, and invents no history", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // claude -> anthropic is a packet flying home: the route is finished, so the
  // wire reaches the stage as live:false — the only reason it is drawn at all
  // is that Stream draws every wire it can see. It carries no sparks: history
  // is a static lit track.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: true, status: 200, tries: [{ id: "anthropic", name: "a", done: true, status: 200 }] });
  const home = o.curveBetween(o.agentIndex("claude"), o.acctIndex("anthropic"));
  assert.ok(home, "the returning wire has a curve");
  o.flights.set(1, {
    id: 1, agent: "claude", color: "#d97757", seat: "anthropic",
    state: "fly", phase: "back", tryIndex: 0,
    segs: [[home.x3, home.y3, home.mx, home.y3, home.mx, home.y0, home.x0, home.y0]],
    ms: 5000, t0: 0, bird: "res", birdT0: 0, awayT0: null,
    back: true, err: false, held: false, swapped: false,
  });
  // pi -> anyrouter is history with no packet in the air: nothing lifts it.
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: true, status: 200, tries: [{ id: "anyrouter", name: "b", done: true, status: 200 }] });

  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 200;
  Date.now = () => FIXED;
  try {
    // Focused: the returning wire is matched, so it is at full brightness.
    o.hoveredAgent = "claude";
    const focusedTree = o.render(m.cx);
    const focused = wireDrawing(paintedWires(focusedTree), focusedTree, "claude", "anthropic");
    assert.ok(focused.glow, "the returning wire has a glow node while its own agent is focused");
    assert.equal(focused.slices.length, 0, "the returning wire carries no sparks: it is not live");
    // The history with no packet in the air is not on the stage: nothing spans
    // its curve, neither an id-carrying core nor an id-less plain line.
    const focusedPaint = paintedWires(focusedTree);
    assertNoWirePainted(focusedPaint, o, "pi", "anyrouter",
      "a historical wire with no packet in the air is not on the stage");
    assert.equal(find(focusedTree, "wire-core-pi-anyrouter"), null,
      "it has no id-carrying core either");

    // Another agent hovered: the same wire, at the same instant, unfocused.
    o.hoveredAgent = "codex";
    const dimmedTree = o.render(m.cx);
    const dimmed = wireDrawing(paintedWires(dimmedTree), dimmedTree, "claude", "anthropic");
    assert.ok(dimmed.glow, "the returning wire keeps its glow while another agent is hovered");
    assert.equal(dimmed.slices.length, 0, "the returning wire keeps no sparks while another agent is hovered");
    const dimmedPaint = paintedWires(dimmedTree);
    assertNoWirePainted(dimmedPaint, o, "pi", "anyrouter",
      "hovering another agent does not lift a wire that has no packet in the air");
    assert.equal(find(dimmedTree, "wire-core-pi-anyrouter"), null,
      "it has no id-carrying core either");

    // The dim factor rides on every final colour once, so each layer's alpha is
    // the focused one times that factor — not that factor twice. Both frames
    // are the same wire at the same instant, so the layers sit at the same
    // places: the only thing that may differ is how bright they are. The glow's
    // base is match-independent, so it dims by exactly 0.16; the core's base
    // changes with the match — a lifted historical line brightens to 0.55 while
    // matched and sits at 0.24 while not — so its dimmed value is the 0.24 base
    // times 0.16, never the square of the factor.
    const STEP = 1 / 255; // rgba() quantises to one 8-bit channel
    const near = (a, b) => Math.abs(a - b) <= 1.5 * STEP;
    // A path's total alpha is its colour channel times the opacity its
    // ancestors left it — never a bare constant standing in for an opacity the
    // frame did record. The returning wire draws its glow and core only.
    const effAlpha = (it) => paintAlpha(it.color) * it.opacity;
    assert.equal(focused.all.length, 2, "the focused frame painted the glow and the core only");
    assert.equal(dimmed.all.length, focused.all.length, "the dimmed frame paints the same layers");
    const glowF = focused.all.find((p) => p.width === 3.0);
    const glowD = dimmed.all.find((p) => p.width === 3.0);
    assert.ok(glowF && glowD, "both frames painted the glow");
    assert.ok(near(effAlpha(glowD), effAlpha(glowF) * 0.16),
      `the glow dims once: ${effAlpha(glowD).toFixed(4)} is about ${(effAlpha(glowF) * 0.16).toFixed(4)}, not its square`);
    const coreF = focused.all.find((p) => p.width === 1.0);
    const coreD = dimmed.all.find((p) => p.width === 1.0);
    assert.ok(coreF && coreD, "both frames painted the core");
    assert.ok(near(effAlpha(coreF), 0.55),
      `the matched historical track brightens to 0.55 (got ${effAlpha(coreF).toFixed(4)})`);
    assert.ok(near(effAlpha(coreD), 0.24 * 0.16),
      `the unmatched core sits at its 0.24 base times the dim factor (got ${effAlpha(coreD).toFixed(4)})`);
  } finally {
    Date.now = realNow;
  }
});

test("stream spark phase is a stable per-wire identity, so a focus never re-phases a live spark", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // Both live wires stream: three sparks each on a 3200ms period.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, estTok: 100, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, estTok: 100, tries: [{ id: "anyrouter", name: "b", done: false }] });

  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 300;
  Date.now = () => FIXED;
  try {
    const beforeTree = o.render(m.cx);
    const beforePaint = paintedWires(beforeTree);
    assert.ok(beforePaint.length > 0, "the stage drew sparks before the focus");
    // A focus on another agent lifts its historical wire to the front of
    // orderedWires, which is exactly the reorder that used to re-phase every
    // live pulse on the stage.
    o.routes.set(3, { id: 3, agent: "codex", model: "m", done: true, status: 200, tries: [{ id: "openai", name: "c", done: true, status: 200 }] });
    o.hoveredAgent = "codex";
    const afterTree = o.render(m.cx);
    const afterPaint = paintedWires(afterTree);
    assert.ok(find(afterTree, "wire-glow-codex-openai") !== null,
      "the focus lifted one more wire onto the stage");
    // A wire's filaments are its spark geometry: everything painted between its
    // glow node and the next wire's glow node. The comparison is on this wire's
    // own filaments — never on a stage-level list — so an empty set on either
    // side is an error rather than a match. Sparks past their travel window draw
    // no filament, so only the sparks in motion are compared; what must not move
    // is the phase identity that places them.
    const geometry = (w) => w.slices.map((p) => p.ops);
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const beforeW = wireDrawing(beforePaint, beforeTree, a, k);
      const afterW = wireDrawing(afterPaint, afterTree, a, k);
      // Both sides must be the same non-empty filament set before anything is
      // compared: two empty arrays would agree for the wrong reason.
      const beforeFil = geometry(beforeW), afterFil = geometry(afterW);
      assert.ok(beforeFil.length > 0,
        `${a} -> ${k} drew its sparks' filaments before the focus`);
      assert.ok(afterFil.length > 0,
        `${a} -> ${k} still drew its sparks' filaments after the focus`);
      assert.equal(afterFil.length, beforeFil.length,
        `${a} -> ${k} drew the same number of filaments before and after`);
      // The filament geometry is where along the wire each spark sits, so it must
      // be identical on both sides: a re-phased spark would draw somewhere else.
      assert.deepEqual(afterFil, beforeFil,
        `${a} -> ${k} keeps its spark phase across the focus that reordered the stage`);
      assert.ok(paintAlpha(afterW.core.color) < paintAlpha(beforeW.core.color),
        `${a} -> ${k} is dimmed while another agent is focused, as the wire rule says`);
    }
  } finally {
    Date.now = realNow;
  }
});

test("stream stops repainting a focus that has nothing to draw; minimal and magpie keep in-flight pacing", async () => {
  const m = await loadMod({ home: ROOT });
  const timers = [];
  m.cx.timer.every = (ms, fn) => timers.push({ ms, fn });
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  const frameTimer = timers.find((t) => t.ms === 33);
  assert.ok(frameTimer, "registers the 33ms frame timer");

  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // A finished route only: nothing is in flight, so nothing travels.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: true, status: 200, tries: [{ id: "anthropic", name: "a", done: true, status: 200 }] });
  o.lastSecTick = Date.now() + 5000;

  // Stream: focusing the seat that owns that history brightens its track once —
  // through the hover notify's immediate repaint — and never feeds the frame
  // loop. needsFrameLoop() stays false, so a tick repaints nothing: the 30 FPS
  // idle spin a focused history wire used to cause is gone.
  o.stageStyle = "stream";
  o.hoveredAcct = "anthropic";
  const litTree = o.render(m.cx);
  assert.equal(o.needsFrameLoop(), false,
    "a focus over finished history alone never earns a frame loop");
  const litCore = wireDrawing(paintedWires(litTree), litTree, "claude", "anthropic").core;
  assert.ok(litCore && Math.abs(paintAlpha(litCore.color) - 0.55) < 1.5 / 255,
    "the focused historical track brightens to 0.55 on the immediate repaint");
  const streamBefore = m.cx.redraws;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, streamBefore, "stream stays still for a focus with nothing in flight");

  // Focusing an agent with no route on stage at all: nothing to draw, so the
  // idle stage stays still instead of repainting an empty sky forever.
  o.hoveredAcct = null;
  o.hoveredAgent = "codex";
  o.render(m.cx);
  const idleBefore = m.cx.redraws;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, idleBefore, "stream stays still when the focus owns no drawable wire");

  // The same focus while the gateway is offline: the stage card is not even
  // mounted, so nothing a focus could draw exists and the tick stays still.
  // The focus is a real one — claude owns a finished route on this stage — so
  // what stops the repaint is the unmounted stage, not an empty focus.
  o.hoveredAgent = "claude";
  o.offline = "Connecting to Magpie…";
  const offlineTree = o.render(m.cx);
  assert.equal(find(offlineTree, "stage-card"), null,
    "the offline stage does not mount the stage card, so no wire can be drawn");
  assert.equal(find(offlineTree, "wire-glow-claude-anthropic"), null,
    "no wire is painted while the stage is unmounted");
  const offlineBefore = m.cx.redraws;
  o.onFrameTick(m.cx);
  assert.equal(m.cx.redraws, offlineBefore,
    "stream does not repaint for a focus while the stage is unmounted");
  o.offline = "";

  // Minimal and Magpie never animate a focus: their pacing is in-flight only.
  for (const style of ["minimal", "magpie"]) {
    o.stageStyle = style;
    o.hoveredAgent = "claude";
    o.render(m.cx);
    const before = m.cx.redraws;
    o.onFrameTick(m.cx);
    assert.equal(m.cx.redraws, before, `${style} does not repaint for a focus with nothing in flight`);
  }
});

test("an offline stage with a live unfinished route paints nothing for three frames and still holds the route", async () => {
  // An active request is exactly the case a repaint would be tempting for: it is
  // the state that makes a live stage animate. The stage card is not mounted
  // while the gateway is offline, so the frame must build no wire geometry for
  // it and must not invent fast frames — and the route itself must survive the
  // whole outage untouched, ready for the reconnect that draws it again.
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // A route that is *not* done — the shape of traffic a healthy stage animates.
  // No flight is built for it here: what the outage has to preserve is the
  // unfinished route itself, which is what the next connected frame redraws.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, tries: [{ id: "anthropic", name: "a", done: false }] });
  const routeBefore = o.routes.get(1);

  // The stage card being unmounted is the visible half; the frame must not even
  // build the wire list for it. That is counted on the instance's own
  // stageWires — the proxy calls the original and returns its answer unchanged,
  // so what is measured is how many times a frame asked for the wires at all.
  // A guard that only skipped mounting would still spend every frame here.
  const realStageWires = o.stageWires.bind(o);
  let wireBuilds = 0;
  o.stageWires = (...args) => { wireBuilds += 1; return realStageWires(...args); };

  // The clock is pinned so the three frames below are three real frame ticks at
  // the same instant, not three different animation phases that could each
  // decide something new. The pin lands a quarter into the wire's 3200ms
  // waiting period, so its one spark is mid-travel and the online frame really
  // draws.
  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 800;
  Date.now = () => FIXED;
  o.lastSecTick = FIXED;
  try {
    // Online first: the frame is running and the live wire is on stage, which is
    // the state the outage is compared against.
    o.stageStyle = "stream";
    const onlineTree = o.render(m.cx);
    assert.notEqual(find(onlineTree, "stage-card"), null, "the online stage mounts the stage card");
    const onlineWire = wireDrawing(paintedWires(onlineTree), onlineTree, "claude", "anthropic");
    assert.ok(onlineWire.drawn, "the live unfinished route is drawn while the gateway answers");
    assert.ok(onlineWire.slices.length > 0, "and its spark draws a filament, not just a track");
    assert.ok(wireBuilds > 0, "the connected frame really builds the wire list it draws");
    const buildsOnline = wireBuilds;

    // Now the gateway drops. The route and its flight are still there.
    o.offline = "Remote trace error: refused";
    const offlineTree = o.render(m.cx);
    assert.equal(find(offlineTree, "stage-card"), null,
      "the offline stage does not mount the stage card");
    assert.equal(wireBuilds, buildsOnline,
      "the offline frame builds no wire list for the stage it does not mount");
    assert.equal(o.routes.has(1), true, "the unfinished route survives the outage");
    assert.equal(o.routes.get(1).done, false, "and stays unfinished");
    // No geometry is invented for the wire that is not on stage: not the
    // id-carrying core, not an id-less plain line, not a glow node. Absence of
    // an id proves nothing, so the proof is that no path spans the curve.
    const curve = wireCurve(o, "claude", "anthropic");
    assert.ok(curve, "the wire's curve is still computable, so the test is checking a real one");
    assertNoWirePainted(paintedWires(offlineTree), o, "claude", "anthropic",
      "an offline stage paints no path for the live wire");
    assert.equal(find(offlineTree, "wire-glow-claude-anthropic"), null,
      "no glow node is built for the live wire while the stage is unmounted");
    assert.equal(find(offlineTree, "wire-core-claude-anthropic"), null,
      "no core node is built for the live wire while the stage is unmounted");

    // Three frame ticks at the pinned instant: no extra fast frames are asked
    // for, because there is nothing on stage to animate. Drive the registered
    // frame timer callback itself so registration, cancellation and the
    // generation check are exercised for real, not bypassed.
    const redrawsBefore = m.cx.redraws;
    const frameTimerEntry = m.cx.timers.filter((t) => t.ms === 33).at(-1);
    assert.ok(frameTimerEntry, "registers the 33ms frame timer");
    const buildsOffline = wireBuilds;
    for (let i = 0; i < 3; i += 1) {
      Date.now = () => FIXED + i;
      o.render(m.cx);
      frameTimerEntry.fn(m.cx);
    }
    assert.equal(wireBuilds, buildsOffline,
      "three offline frames build no wire list for the wire that is not on stage");
    assert.equal(m.cx.redraws, redrawsBefore,
      "three offline frames ask for no repaint while the stage is unmounted");
    assert.equal(frameTimerEntry.canceled, true,
      "the offline frame loop is canceled, not merely idle");
    assert.equal(o.routes.get(1), routeBefore, "the route object itself is never replaced by the outage");

    // The reconnect draws it again: the same wire, as a beam, on a mounted stage.
    // The same instance rebuilds the wire list it refused to build offline, and
    // its frame timer keeps the frames coming — the tick repaints for real.
    o.offline = "";
    const backTree = o.render(m.cx);
    assert.notEqual(find(backTree, "stage-card"), null, "the reconnect mounts the stage card again");
    assert.ok(wireBuilds > buildsOffline, "the reconnected frame builds the wire list again");
    const backWire = wireDrawing(paintedWires(backTree), backTree, "claude", "anthropic");
    assert.ok(backWire.drawn, "the live unfinished route is drawn again after the reconnect");
    assert.ok(backWire.slices.length > 0, "and its spark draws a filament again");
    // The reconnect re-arms the loop through the registered 500ms heartbeat, and
    // the rebuilt (not canceled) 33ms callback must then drive a real repaint.
    const heartbeatEntry = m.cx.timers.find((t) => t.ms === 500);
    assert.ok(heartbeatEntry, "registers the 500ms idle heartbeat");
    heartbeatEntry.fn(m.cx);
    const backTimerEntry = m.cx.timers.filter((t) => t.ms === 33 && !t.canceled).at(-1);
    assert.ok(backTimerEntry, "the reconnected heartbeat re-arms the 33ms frame timer");
    assert.notEqual(backTimerEntry, frameTimerEntry,
      "the reconnected 33ms callback is a newly created entry, not the canceled offline one");
    assert.equal(frameTimerEntry.canceled, true, "the offline frame entry stays canceled");
    const redrawsBack = m.cx.redraws;
    backTimerEntry.fn(m.cx);
    assert.equal(m.cx.redraws, redrawsBack + 1,
      "the reconnected stage's rebuilt frame timer still drives a repaint");
  } finally {
    Date.now = realNow;
  }
});

test("stream spark counts follow the wire stage and downgrade under high concurrency", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // One wire per stage semantics, read straight off the route's own fields —
  // the same phases the request list shows: bytes flowing, mid-reasoning, or
  // open with nothing yet.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, estTok: 100, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "codex", model: "m", done: false, firstReasoning: 900, bytes: 512, estTok: 16, tries: [{ id: "openai", name: "c", done: false }] });
  o.routes.set(3, { id: 3, agent: "pi", model: "m", done: false, tries: [{ id: "anyrouter", name: "b", done: false }] });

  const stageOf = (agent, key) =>
    o.stageWires().find((w) => w.agent === agent && w.key === key)?.stage;
  assert.equal(stageOf("claude", "anthropic"), "streaming");
  assert.equal(stageOf("codex", "openai"), "thinking");
  assert.equal(stageOf("pi", "anyrouter"), "waiting");

  const realNow = Date.now;
  try {
    // Sample a full 3.2s window at 10ms steps — the single 3200ms period
    // comes back around — and keep the busiest instant per wire: streaming
    // carries three sparks, thinking two, waiting one. A spark past its
    // travel window draws no filament, so only the busiest instant proves the
    // stage's spark budget.
    const maxFil = new Map([
      ["claude|anthropic", 0], ["codex|openai", 0], ["pi|anyrouter", 0],
    ]);
    for (let k = 0; k < 320; k++) {
      Date.now = () => 1_700_000_000_000 + k * 10;
      const tree = o.render(m.cx);
      const paint = paintedWires(tree);
      for (const [a, key] of [["claude", "anthropic"], ["codex", "openai"], ["pi", "anyrouter"]]) {
        maxFil.set(`${a}|${key}`, Math.max(maxFil.get(`${a}|${key}`),
          wireDrawing(paint, tree, a, key).slices.length));
      }
    }
    assert.equal(maxFil.get("claude|anthropic"), 3, "the streaming wire carries three sparks at its busiest");
    assert.equal(maxFil.get("codex|openai"), 2, "the thinking wire carries two sparks at its busiest");
    assert.equal(maxFil.get("pi|anyrouter"), 1, "the waiting wire carries one spark");

    // A clock rewind (negative animNow) must wrap the phase back into
    // [0, period): a raw JS `%` keeps the dividend's sign, so every spark
    // would sit at u < 0 and vanish. One full negative period at 10ms steps
    // still reaches each wire's busiest instant, and no particle geometry
    // goes non-finite along the way.
    const negFil = new Map([
      ["claude|anthropic", 0], ["codex|openai", 0], ["pi|anyrouter", 0],
    ]);
    let nanPainted = false;
    let coordsChecked = 0;
    for (let k = 0; k < 330; k++) {
      Date.now = () => -3300 + k * 10;
      const tree = o.render(m.cx);
      const paint = paintedWires(tree);
      for (const [a, key] of [["claude", "anthropic"], ["codex", "openai"], ["pi", "anyrouter"]]) {
        const d = wireDrawing(paint, tree, a, key);
        negFil.set(`${a}|${key}`, Math.max(negFil.get(`${a}|${key}`), d.slices.length));
        for (const sl of d.slices) {
          for (const op of sl.ops) {
            for (const n of op.slice(1)) {
              coordsChecked++;
              if (typeof n === "number" && !Number.isFinite(n)) nanPainted = true;
            }
          }
        }
      }
    }
    assert.ok(coordsChecked > 0, "the rewound-clock sweep inspected a non-zero number of particle coordinates");
    assert.equal(nanPainted, false, "a rewound clock paints no non-finite particle geometry");
    assert.equal(negFil.get("claude|anthropic"), 3, "the streaming wire still carries three sparks after the rewind");
    assert.equal(negFil.get("codex|openai"), 2, "the thinking wire still carries two after the rewind");
    assert.equal(negFil.get("pi|anyrouter"), 1, "and the waiting wire one after the rewind");

    // High-concurrency downgrade: five live streaming wires already cross the
    // four-wire line, so each carries at most two sparks; nine cross eight and
    // carry at most one. The stage caps (4 agents, 6 accounts) still hold.
    const crowd = (pairs) => {
      const inst = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
      inst.stageStyle = "stream";
      const agentIds = [...new Set(pairs.map(([a]) => a))];
      const acctKeys = [...new Set(pairs.map(([, k]) => k))];
      inst.agents = agentIds.map((id) => ({ id, color: "#5e95d7" }));
      inst.accounts = acctKeys.map((key) => ({ key, name: key, model: "m" }));
      pairs.forEach(([a, k], i) => inst.routes.set(i + 1, {
        id: i + 1, agent: a, model: "m", done: false, estTok: 100,
        tries: [{ id: k, name: k, done: false }],
      }));
      let maxPerWire = 0;
      for (let k = 0; k < 24; k++) {
        Date.now = () => 1_700_000_000_000 + 600 + k * 100;
        const tree = inst.render(m.cx);
        const paint = paintedWires(tree);
        for (const w of inst.stageWires()) {
          if (!w.live) continue;
          maxPerWire = Math.max(maxPerWire, wireDrawing(paint, tree, w.agent, w.key).slices.length);
        }
      }
      return maxPerWire;
    };
    const five = crowd([["claude", "anthropic"], ["claude", "openai"],
      ["codex", "anthropic"], ["codex", "openai"], ["pi", "anthropic"]]);
    assert.ok(five >= 1 && five <= 2,
      `five live wires downgrade each wire to at most two sparks (got ${five})`);
    const nine = crowd([["claude", "anthropic"], ["claude", "openai"], ["claude", "anyrouter"],
      ["codex", "anthropic"], ["codex", "openai"], ["codex", "anyrouter"],
      ["pi", "anthropic"], ["pi", "openai"], ["pi", "anyrouter"]]);
    assert.ok(nine >= 1 && nine <= 1,
      `nine live wires downgrade each wire to a single spark (got ${nine})`);
  } finally {
    Date.now = realNow;
  }
});

test("stream keeps a bright white kernel in the spark head under the light theme", async () => {
  const m = await loadMod({ theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" } });
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "claude-sonnet-4" }];
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, estTok: 100, tries: [{ id: "anthropic", name: "a", done: false }] });

  const realNow = Date.now;
  // u = 0.3 puts the primary spark mid-travel with its envelope saturated
  // (env = 1), so the head's alphas are the product's own constants.
  const FIXED = 1_700_000_000_000 + 960;
  Date.now = () => FIXED;
  try {
    const tree = o.render(m.cx);
    const frame = wireFrame(tree, "claude", "anthropic");
    const heads = headCores(frame);
    assert.ok(heads.length > 0, "the streaming wire drew a spark head");
    // The light theme's kernel: a 1.8px pure-white dot at 0.92 alpha — the
    // highest-contrast layer of the head, kept bright where a dark theme
    // would spend its contrast on a bigger coloured core.
    const kernel = heads.find((it) => Number(it.node.args?.size) === 1.8);
    assert.ok(kernel, "the light-theme head carries a 1.8px white kernel");
    assert.ok(Math.abs(dotAlpha(kernel) - 0.92) < 1.5 / 255,
      `the white kernel stays bright at 0.92 alpha (got ${dotAlpha(kernel).toFixed(4)})`);
    // Its contrast against the layers around it: the coloured outer core is
    // dimmer than the kernel, and the soft head glow dimmer still.
    const outer = frame.find((it) => it.kind === "dot" && Number(it.node.args?.size) === 3.8);
    assert.ok(outer && !/^#ffffff/i.test(String(outer.bg)), "the 3.8px outer core is coloured, not white");
    assert.ok(dotAlpha(kernel) > dotAlpha(outer),
      `the kernel outshines the coloured outer core (${dotAlpha(kernel).toFixed(4)} > ${dotAlpha(outer).toFixed(4)})`);
    const glowDot = frame.find((it) => it.kind === "dot" && Number(it.node.args?.size) === 8.4);
    assert.ok(glowDot, "the primary spark's 8.4px soft glow is drawn");
    assert.ok(dotAlpha(kernel) > dotAlpha(glowDot),
      `the kernel outshines the soft head glow (${dotAlpha(kernel).toFixed(4)} > ${dotAlpha(glowDot).toFixed(4)})`);
  } finally {
    Date.now = realNow;
  }
});

test("stage-card on_hover(false) clears hoveredAgent and hoveredAcct and unmounts hover cards", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 320, height: 600 }, masked: true });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [
    { key: "codex", provider: "codex", icon: "codex-color", name: "ChatGPT", who: "user@example.invalid", plan: "plus", kind: "oauth", model: "codex/gpt-6.1-sol" },
  ];
  o.stageHovered = true;
  o.hoveredAgent = "codex";
  const agentTree = o.render(m.cx);
  assert.ok(find(agentTree, "agent-hover-card"), "agent-hover-card renders while hoveredAgent is set");

  const stageCard = find(agentTree, "stage-card");
  stageCard.__node.args.on_hover(true, m.cx);
  assert.equal(o.hoveredAgent, "codex", "stage-card on_hover(true) keeps hoveredAgent");
  stageCard.__node.args.on_hover(false, m.cx);
  assert.equal(o.stageHovered, false, "stage-card on_hover(false) clears stageHovered");
  assert.equal(o.hoveredAgent, null, "stage-card on_hover(false) clears hoveredAgent");
  assert.equal(find(o.render(m.cx), "agent-hover-card"), null, "agent-hover-card disappears after stage-card hover leave");

  o.stageHovered = true;
  o.hoveredAcct = "codex";
  const acctTree = o.render(m.cx);
  assert.ok(find(acctTree, "acct-hover-card"), "acct-hover-card renders while hoveredAcct is set");
  find(acctTree, "stage-card").__node.args.on_hover(false, m.cx);
  assert.equal(o.hoveredAcct, null, "stage-card on_hover(false) clears hoveredAcct");
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null, "acct-hover-card disappears after stage-card hover leave");
});

test("root view on_hover(false) clears stageHovered, hoveredAgent, hoveredAcct, and hoveredQuotaProv", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", quotaOpen: false, size: { width: 320, height: 600 }, masked: true });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [
    { key: "codex", provider: "codex", icon: "codex-color", name: "ChatGPT", who: "user@example.invalid", plan: "plus", kind: "oauth", model: "codex/gpt-6.1-sol" },
  ];
  o.quotas = {
    codex: { provider: "codex", name: "ChatGPT", accounts: [{ key: "user@example.invalid", user: "user@example.invalid", left: 82, windows: [] }] },
  };
  o.stageHovered = true;
  o.hoveredAgent = "codex";
  o.hoveredAcct = "codex";
  o.hoveredQuotaProv = "codex";

  const root = o.render(m.cx);
  assert.equal(typeof root.__node.args.on_hover, "function", "root view has on_hover handler");
  root.__node.args.on_hover(true, m.cx);
  assert.equal(o.stageHovered, true, "root on_hover(true) preserves stageHovered");
  assert.equal(o.hoveredAgent, "codex", "root on_hover(true) preserves hoveredAgent");
  assert.equal(o.hoveredAcct, "codex", "root on_hover(true) preserves hoveredAcct");
  assert.equal(o.hoveredQuotaProv, "codex", "root on_hover(true) preserves hoveredQuotaProv");

  root.__node.args.on_hover(false, m.cx);
  assert.equal(o.stageHovered, false, "root on_hover(false) clears stageHovered");
  assert.equal(o.hoveredAgent, null, "root on_hover(false) clears hoveredAgent");
  assert.equal(o.hoveredAcct, null, "root on_hover(false) clears hoveredAcct");
  assert.equal(o.hoveredQuotaProv, null, "root on_hover(false) clears hoveredQuotaProv");

  const afterRoot = o.render(m.cx);
  assert.equal(find(afterRoot, "agent-hover-card"), null);
  assert.equal(find(afterRoot, "acct-hover-card"), null);
  assert.equal(find(afterRoot, "quota-hover-card"), null);
});

// --- Herdr v0.1.20 Sheet layout contract -------------------------------------
// The real layouts/Magpie.json on disk is the single source of truth for the
// Sheet structure and for the routing panel's visibility states.
function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const c of node?.children ?? []) { const f = findNode(c, id); if (f) return f; }
  return null;
}

test("Magpie.json is a v0.1.20 Sheet with bare panels and exact routing visibility", async () => {
  const layout = JSON.parse(fs.readFileSync(path.join(ROOT, "layouts/Magpie.json"), "utf8"));

  // Structure and metadata.
  assert.deepEqual(layout.cloned_from, { name: "main", version: "0.1.20" });
  assert.equal(layout.preview, "layouts/Magpie.png");
  assert.deepEqual(Object.keys(layout.options), ["pane_gaps", "sidebar_button", "space_marks", "helpers"]);
  assert.deepEqual(layout.options.pane_gaps.choices.map((c) => c.value), ["off", "4", "8", "12"]);
  const tabs = findNode(layout, "tabs");
  assert.equal(tabs.content.mod, "tabs-routing");
  assert.equal(tabs.size.px, 46);
  const main = findNode(layout, "main");
  assert.equal(main.content.pane.header.content.mod, "sheet-pane");
  assert.equal(main.content.pane.header.height, 32);
  const sheet = findNode(layout, "sheet");
  assert.deepEqual(sheet.corners.radii, [11, 11, 11, 11]);
  assert.ok(findNode(layout, "sheet-left-margin").hidden === true);
  assert.ok(findNode(layout, "sheet-right-margin"));
  assert.deepEqual(findNode(layout, "work-bottom").children, []);
  const panelBody = findNode(layout, "panel-body");
  assert.equal(panelBody.type, "stack");
  assert.equal(panelBody.active, "files");
  for (const id of ["files", "changes", "routing"]) {
    assert.deepEqual(findNode(layout, id).content.props, { bare: true }, `${id} panel is bare`);
  }

  // Visibility: default (collapsed), expanded+files, expanded+routing,
  // routing active but panel hidden, and with a pane_gaps patch merged.
  const visible = async (tree) => {
    const m = await loadMod({ layout: () => tree });
    return m.make({}).readVisibility().panelVisible;
  };
  assert.equal(await visible(JSON.parse(JSON.stringify(layout))), false, "collapsed panel hides routing");
  const expandedFiles = JSON.parse(JSON.stringify(layout));
  findNode(expandedFiles, "panel").hidden = false;
  assert.equal(await visible(expandedFiles), false, "expanded but active files hides routing");
  const expandedRouting = JSON.parse(JSON.stringify(layout));
  findNode(expandedRouting, "panel").hidden = false;
  findNode(expandedRouting, "panel-body").active = "routing";
  assert.equal(await visible(expandedRouting), true, "expanded and active routing shows routing");
  const hiddenRouting = JSON.parse(JSON.stringify(expandedRouting));
  findNode(hiddenRouting, "panel").hidden = true;
  assert.equal(await visible(hiddenRouting), false, "routing active but panel hidden hides routing");
  const patched = JSON.parse(JSON.stringify(expandedRouting));
  Object.assign(findNode(patched, "sheet"), layout.options.pane_gaps.set["8"].sheet);
  assert.equal(await visible(patched), true, "pane_gaps '8' patch keeps routing visible");
});

test("tabs-routing honours the four-stage width budget, single panes() walk and checking()-safe storage", async () => {
  const layoutTree = JSON.parse(fs.readFileSync(path.join(ROOT, "layouts/Magpie.json"), "utf8"));
  findNode(layoutTree, "panel").hidden = false;
  findNode(layoutTree, "panel-body").active = "routing";

  // One panes() call per frame: an agent-backed lead supplies a live title and
  // the single zoomed pane on the active tab supplies the sheet colour.
  let paneCalls = 0;
  const panes = () => {
    paneCalls++;
    return [
      { tab: "t1", program: { name: "shell", agent: "claude", icon: "x", key: "shell" }, title: "Live Agent Title", terminal: "shell", program_background: "#101010", zoomed: true },
    ];
  };
  const tabsMod = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "tb1", active: true }] }],
    panes, layout: () => layoutTree, theme: {},
  });
  const tv = new tabsMod.Tabs();
  tv.init({}, tabsMod.cx);

  // Feed a measured row width through on_size_change, then render and read the
  // recorder tree: which panel buttons exist and how many panes() calls a frame spends.
  const panelIds = (tree) => {
    const ids = new Set(); const seen = new Set();
    const walk = (v) => {
      if (v == null || typeof v !== "object" && typeof v !== "function") return;
      if (Array.isArray(v)) { v.forEach(walk); return; }
      const n = v.__node; if (!n || seen.has(n)) return; seen.add(n);
      if (/^panel-(routing|files|changes)$/.test(n.id ?? "")) ids.add(n.id);
      n.kids.forEach(walk);
    };
    walk(tree); return [...ids];
  };
  const renderAt = (width) => {
    // Simulate width via the instance field the row's on_size_change writes.
    tv.rowWidth = width;
    paneCalls = 0;
    const tree = tv.render(tabsMod.cx);
    return { tree, calls: paneCalls };
  };
  // We assert panes() is called exactly once per render directly.
  tv.rowWidth = 1000;
  paneCalls = 0;
  tv.render(tabsMod.cx);
  assert.equal(paneCalls, 1, "panes() walked exactly once per frame");

  // The single pass fed both label() (the agent's live title, not its program
  // name) and the active sheet colour (the zoomed pane's program_background).
  const wide = renderAt(1000);
  const allText = (() => { const out = []; const seen = new Set(); const walk = (v) => {
    if (v == null) return; if (typeof v === "string") { out.push(v); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v?.__node; if (!n || seen.has(n)) return; seen.add(n); n.kids.forEach(walk);
  }; walk(wide.tree); return out; })();
  assert.ok(allText.includes("Live Agent Title"), "agent live title drives the tab label");
  assert.ok(!allText.includes("shell"), "program name is replaced by the live title");
  const activeTab = (() => { let r = null; const seen = new Set(); const walk = (v) => {
    if (v == null || typeof v !== "object" && typeof v !== "function") return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node; if (!n || seen.has(n)) return; seen.add(n);
    if (n.id === "tab-t1") { r = v; return; } walk(n.kids);
  }; walk(wide.tree); return r; })();
  assert.equal(activeTab.__node.args.bg, "#101010", "active tab takes the zoomed pane's sheet colour");

  // Four-stage budget: labels -> icons -> routing-only -> none. rowWidth is divided by
  // zoom(=1); captions/restore are 0 (no window buttons, sidebar visible).
  const idsAt = (w) => panelIds(renderAt(w).tree).sort();
  assert.deepEqual(idsAt(1000), ["panel-changes", "panel-files", "panel-routing"], "wide: all three labelled");
  const labelsAt = (w) => texts(renderAt(w).tree);
  for (const label of ["Routing", "Files", "Changes"]) {
    assert.ok(labelsAt(1000).includes(label), `wide: panel label ${label} shown`);
    assert.ok(!labelsAt(300).includes(label), `icons stage: panel label ${label} replaced by icon`);
  }
  assert.deepEqual(idsAt(300), ["panel-changes", "panel-files", "panel-routing"], "icons stage: all three still present");
  assert.deepEqual(idsAt(210), ["panel-routing"], "routingIcon stage: only Routing remains");
  assert.deepEqual(idsAt(150), [], "smallest stage: no panel buttons");

  // checking() must not write the panel choice; a normal space switch must.
  const fresh = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [] }], panes: () => [], layout: () => layoutTree,
    checking: () => true,
  });
  const ctv = new fresh.Tabs(); ctv.init({}, fresh.cx);
  fresh.store.data.set("panels", JSON.stringify({ s1: "files" }));
  ctv.choosePanel({ id: "s1" }, "routing", fresh.cx);
  assert.equal(fresh.store.data.get("panels"), JSON.stringify({ s1: "files" }), "checking() writes nothing");
});

function sampleTabsLayout({ sidebarHidden = true, leftMarginHidden = true } = {}) {
  return {
    id: "root",
    children: [
      { id: "sidebar", hidden: sidebarHidden, size: { px: 240 } },
      { id: "sheet-left-margin", hidden: leftMarginHidden },
      { id: "panel", hidden: true, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] },
    ],
  };
}

test("tabs-routing validates #rgb/#rrggbb/#rrggbbaa, trims hex strings, and rejects low-alpha or malformed program_background colors", async () => {
  let bg = "  #abc  ";
  const m = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "tab", active: true }] }],
    panes: () => [{ tab: "t1", program: { name: "zsh", key: "zsh" }, program_background: bg }],
    layout: () => sampleTabsLayout(),
  });
  const tv = new m.Tabs();
  tv.init({}, m.cx);

  // #rgb shorthand with surrounding whitespace trimmed
  let tab = find(tv.render(m.cx), "tab-t1").__node;
  assert.equal(tab.args.bg, "#abc", "sheetColor trims surrounding whitespace");
  assert.equal(tab.args.text_color, "#000000", "light #abc selects crisp black ink");
  assert.doesNotMatch(find(tv.render(m.cx), "close-t1").__node.args.text_color, /NaN/i);

  // #rrggbbaa with high alpha (>= 0.5)
  bg = "#102030cc";
  tab = find(tv.render(m.cx), "tab-t1").__node;
  assert.equal(tab.args.bg, "#102030cc");
  assert.equal(tab.args.text_color, "#ffffff", "dark #102030cc selects crisp white ink");
  assert.doesNotMatch(find(tv.render(m.cx), "close-t1").__node.args.text_color, /NaN/i);

  // Low-alpha (#ffffff10, #fff1) and invalid color strings fall back cleanly to theme colors
  for (const bad of ["#ffffff10", "#fff1", "rgb(1, 2, 3)", "#zzzzzz", "", "notacolor"]) {
    bg = bad;
    tab = find(tv.render(m.cx), "tab-t1").__node;
    assert.equal(tab.args.bg, "#808080", `background ${JSON.stringify(bad)} falls back to theme background`);
    assert.equal(tab.args.text_color, "#808080", `background ${JSON.stringify(bad)} falls back to theme foreground`);
  }
});

test("tabs-routing deduplicates sheet-left-margin layout.show/hide across pending frames and self-heals after 1s timeout", async () => {
  let doc = sampleTabsLayout({ sidebarHidden: true, leftMarginHidden: true });
  const m = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "tab", active: true }] }],
    layout: () => doc,
  });
  const tv = new m.Tabs();
  tv.init({}, m.cx);

  // Render three consecutive frames while async layout has not updated leftMarginHidden yet.
  tv.render(m.cx);
  tv.render(m.cx);
  tv.render(m.cx);
  const marginCmds1 = m.runs.filter(([cmd, arg]) => (cmd === "layout.show" || cmd === "layout.hide") && arg?.id === "sheet-left-margin");
  assert.equal(marginCmds1.length, 1, "only dispatches layout.show once while pendingMargin is in flight");
  assert.deepEqual(marginCmds1[0], ["layout.show", { id: "sheet-left-margin" }]);

  // If host drops the update for 1000ms, timer clears pendingMargin and notifies so next render self-heals.
  const redrawsBefore = m.cx.redraws;
  m.cx.advance(1000);
  assert.equal(tv.pendingMargin, null, "1s timer clears stale pendingMargin");
  assert.equal(m.cx.redraws, redrawsBefore + 1, "1s timer triggers redraw");
  tv.render(m.cx);
  const marginCmdsRetry = m.runs.filter(([cmd, arg]) => cmd === "layout.show" && arg?.id === "sheet-left-margin");
  assert.equal(marginCmdsRetry.length, 2, "re-dispatches layout.show after 1s timeout recovery");

  // Host applies layout update, then sidebar is restored.
  doc = sampleTabsLayout({ sidebarHidden: false, leftMarginHidden: false });
  tv.render(m.cx);
  tv.render(m.cx);
  const marginCmds2 = m.runs.filter(([cmd, arg]) => cmd === "layout.hide" && arg?.id === "sheet-left-margin");
  assert.equal(marginCmds2.length, 1, "dispatches layout.hide once when sidebar becomes visible");
});

test("tabs-routing skips repeated identical on_size_change widths and coalesces per render frame", async () => {
  const m = await loadTabsMod({
    spaces: () => [{
      id: "s1",
      active: true,
      tabs: [
        { id: "t1", name: "one", active: false },
        { id: "t2", name: "two", active: true },
      ],
    }],
    layout: () => sampleTabsLayout(),
  });
  const tv = new m.Tabs();
  tv.init({}, m.cx);

  let scrolls = 0;
  tv.scroll.scroll_to_item = () => { scrolls += 1; };

  const tree = tv.render(m.cx);
  const slot1 = find(tree, "tab-slot-t1").__node;
  const slot2 = find(tree, "tab-slot-t2").__node;
  const tabScroll = find(tree, "tab-scroll").__node;

  const redrawsBefore = m.cx.redraws;
  scrolls = 0;
  slot1.args.on_size_change({ width: 90 }, m.cx);
  slot2.args.on_size_change({ width: 110 }, m.cx);
  tabScroll.args.on_size_change({ width: 320 }, m.cx);
  assert.equal(m.cx.redraws, redrawsBefore + 1, "coalesces multiple size changes in one render frame to 1 notify");
  assert.equal(scrolls, 3);

  const tree2 = tv.render(m.cx);
  const redrawsBefore2 = m.cx.redraws;
  scrolls = 0;
  find(tree2, "tab-slot-t1").__node.args.on_size_change({ width: 90 }, m.cx);
  find(tree2, "tab-slot-t2").__node.args.on_size_change({ width: 110 }, m.cx);
  find(tree2, "tab-scroll").__node.args.on_size_change({ width: 320 }, m.cx);
  assert.equal(scrolls, 0, "unchanged widths do not trigger scroll_to_item");
  assert.equal(m.cx.redraws, redrawsBefore2, "unchanged widths do not trigger cx.notify");
});

// --- P0 / P1 regression tests ------------------------------------------------

test("P0-1 & P1-6: frame timer throttles layout() probes to VIS_POLL_MS, slows unfocused animations to BG_FRAME, and tolerates clock rollback", async () => {
  let layoutCalls = 0;
  let winActive = true;
  let now = 1_000_000;
  const realNow = Date.now;
  const layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true, active: winActive }),
    layout: () => { layoutCalls += 1; return layoutDoc; },
  });
  const o = m.make({ configReady: true, offline: "", stageStyle: "stream" });
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", provider: "anthropic" }];
  o.routes.set(1, { id: 1, agent: "claude", time: new Date(now).toISOString(), done: false, tries: [{ id: "anthropic", name: "Anthropic", done: false }] });
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);

  Date.now = () => now;
  try {
    layoutCalls = 0;
    for (let i = 0; i < 10; i++) {
      now += 33;
      frameTimer.fn(m.cx);
    }
    // At t=1_000_033..1_000_330 (297ms span across 10 ticks) with VIS_POLL_MS=250: at most 2 probes, never 10.
    assert.ok(layoutCalls <= 2, `10 ticks over 330ms invoke layout() at most twice (got ${layoutCalls})`);

    // Unfocused visible window stops the 33ms frame loop entirely (Wayland lock/blur).
    winActive = false;
    o.lastSecTick = now;
    o._lastAnimDrawAt = now;
    const beforeBg = m.cx.redraws;
    now += 33;
    frameTimer.fn(m.cx);
    assert.equal(m.cx.redraws, beforeBg, "unfocused window skips pure animation redraw and stops frame timer");
    assert.equal(o._frameTimerActive, false, "unfocused window cancels 33ms frame loop");
    now += 70;
    frameTimer.fn(m.cx);
    assert.equal(m.cx.redraws, beforeBg, "unfocused window stays paused even after 100ms");

    // Restoring focus + clock rollback invalidates _visCache, lastSecTick, and _lastAnimDrawAt instead of stalling.
    winActive = true;
    o.ensureFrameTimer(m.cx);
    const activeTimer = m.cx.timers.filter((t) => t.ms === 33).at(-1);
    const callsBeforeRollback = layoutCalls;
    const redrawsBeforeRollback = m.cx.redraws;
    now -= 5000;
    activeTimer.fn(m.cx);
    assert.equal(layoutCalls, callsBeforeRollback + 1, "clock rollback re-probes layout() immediately");
    assert.equal(m.cx.redraws, redrawsBeforeRollback + 1, "clock rollback resets frame tick timestamps without freezing");
  } finally {
    Date.now = realNow;
  }
});

test("P0-2: render() and agentHoverInfo() never mutate accounts[] on unregistered seats and preserve Shown metadata", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 420, height: 600 } });
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = []; // purposefully empty while route holds an unregistered try
  o.routes.set(1, {
    id: 1,
    agent: "claude",
    provider: "anthropic",
    done: false,
    time: new Date().toISOString(),
    tries: [{ id: "seat-extra", name: "Extra Seat", who: "alice@corp.internal", provider: "anthropic", model: "anthropic/claude-3-7-sonnet", done: false }],
  });
  o.render(m.cx);
  assert.equal(o.accounts.length, 0, "render() must not push seats into accounts[] when masked");

  // Shown (masked=false) in-flight and completed rows keep unregistered seat name, model, and who without mutating accounts[].
  o.masked = false;
  o.expandedRouteId = 1;
  const activeTree = o.render(m.cx);
  assert.equal(o.accounts.length, 0, "render() must not push seats into accounts[] when Shown (in-flight)");
  const activeRowTexts = texts(find(activeTree, "req-row-1")).join(" ");
  assert.match(activeRowTexts, /Extra Seat/, "Shown in-flight row displays unregistered seat name instead of '?'");
  assert.match(activeRowTexts, /alice@corp\.internal/, "Shown in-flight row displays unregistered seat who");
  assert.match(activeRowTexts, /claude-3-7-sonnet/, "Shown in-flight row derives cleanModel from unregistered seat");

  o.routes.set(1, {
    id: 1,
    agent: "claude",
    provider: "anthropic",
    done: true,
    status: 200,
    tokens: 120,
    ms: 420,
    time: new Date().toISOString(),
    tries: [{ id: "seat-extra", name: "Extra Seat", who: "alice@corp.internal", provider: "anthropic", model: "anthropic/claude-3-7-sonnet", done: true, status: 200, ms: 420 }],
  });
  const doneTree = o.render(m.cx);
  assert.equal(o.accounts.length, 0, "render() must not push seats into accounts[] when Shown (done + expanded)");
  const doneRowTexts = texts(find(doneTree, "req-row-1")).join(" ");
  assert.match(doneRowTexts, /Extra Seat/, "Shown doneRowModel displays unregistered seat name");
  assert.match(doneRowTexts, /alice@corp\.internal/, "Shown doneRowModel displays unregistered seat who");
  const detailTexts = texts(find(doneTree, "req-detail-1")).join(" ");
  assert.match(detailTexts, /Extra Seat/, "Shown expanded tryRows displays unregistered seat name");

  const info = o.agentHoverInfo(o.agents[0]);
  assert.equal(o.accounts.length, 0, "agentHoverInfo() must not push seats into accounts[]");
  assert.match(info.routeTxt, /Extra Seat/, "hover card still formats unregistered seat metadata");
});

test("P0-3: poll() validates curl exit code, HTTP status marker, JSON errors, masked redaction, Local/Remote prefix, and mid-poll hide", async () => {
  let layoutVisible = true;
  const layoutDoc = () => ({ id: "root", children: [{ id: "panel", hidden: !layoutVisible, children: [{ id: "routing", content: { mod: "routing" } }] }] });

  const runPollStep = async ({ remote = null, masked = true, replyFn }) => {
    const m = await loadMod({
      layout: layoutDoc,
      exec: async () => replyFn(),
    });
    const o = m.make({ configReady: true, offline: "", remote, masked, baseUrl: "http://127.0.0.1:3425" });
    o.routes.clear();
    m.cx.sleep = () => new Promise(() => {}); // park after first poll failure
    void o.poll(m.cx);
    await new Promise((r) => setTimeout(r, 15));
    return o;
  };

  // 1. Local HTTP 502 HTML page reported via curl -w marker (masked=true -> HTTP 502 Bad Gateway)
  const o502 = await runPollStep({
    replyFn: async () => ({ code: 0, stdout: "<html><body>502 Bad Gateway internal-node</body></html>\n__HM_HTTP_STATUS__:502", stderr: "" }),
  });
  assert.equal(o502.offline, "Local trace error: HTTP 502 Bad Gateway", "masked HTTP 502 shows clean status reason without raw HTML body");

  // 2. HTTP 401 JSON error: masked=true redacts body to HTTP 401 Unauthorized; masked=false extracts error.message
  const err401Payload = `${JSON.stringify({ error: { message: "Invalid token tok_sensitive_demo_val for alice@corp.internal" } })}\n__HM_HTTP_STATUS__:401`;
  const o401Masked = await runPollStep({
    masked: true,
    replyFn: async () => ({ code: 0, stdout: err401Payload, stderr: "" }),
  });
  assert.equal(o401Masked.offline, "Local trace error: HTTP 401 Unauthorized", "masked HTTP 401 redacts sensitive JSON error body");

  const o401Shown = await runPollStep({
    masked: false,
    replyFn: async () => ({ code: 0, stdout: err401Payload, stderr: "" }),
  });
  assert.equal(
    o401Shown.offline,
    "Local trace error: HTTP 401: Invalid token tok_sensitive_demo_val for alice@corp.internal",
    "unmasked HTTP 401 surfaces extracted JSON error.message",
  );

  // 3. Remote curl non-zero exit code scrubs credentials/emails/tokens when masked=true
  const oRemote = await runPollStep({
    remote: "gpu-box",
    masked: true,
    replyFn: async () => ({
      code: 7,
      stdout: "",
      stderr: "curl: (7) Failed to connect http://demo_u:demo_p@127.0.0.1:3425 for alice@corp.internal (tok_sensitive_demo_val)",
    }),
  });
  assert.match(oRemote.offline, /^Remote trace error: curl: \(7\)/, "remote error keeps Remote prefix");
  assert.doesNotMatch(oRemote.offline, /demo_u|demo_p|alice@corp\.internal|tok_sensitive_demo_val/, "masked curl error scrubs URL credentials, email, and token");

  // 4. Corrupt JSON on HTTP 200 reports Invalid JSON clearly
  const oJson = await runPollStep({
    replyFn: async () => ({ code: 0, stdout: "{truncated\n__HM_HTTP_STATUS__:200", stderr: "" }),
  });
  assert.match(oJson.offline, /^Local trace error: Invalid JSON:/);

  // 5. Hiding panel while long-poll request fails skips offline escalation and parks immediately
  layoutVisible = true;
  const mHide = await loadMod({
    layout: layoutDoc,
    exec: async () => {
      layoutVisible = false;
      throw new Error("aborted on hide");
    },
  });
  const oHide = mHide.make({ configReady: true, offline: "", alertsEnabled: false });
  const parkedP = new Promise((res) => {
    const orig = oHide.waitForResume.bind(oHide);
    oHide.waitForResume = () => { res(); return orig(); };
  });
  void oHide.poll(mHide.cx);
  await parkedP;
  assert.equal(oHide.pollPaused, true, "parks cleanly when panel hides mid-poll");
  assert.equal(oHide.failCount || 0, 0, "does not escalate failCount for hidden mid-poll interruption");
  assert.equal(oHide.offline, "", "does not show trace error when panel was hidden mid-poll");
});

test("P1-7: LruMap refreshes recency on get() and set() instead of behaving as FIFO", async () => {
  const m = await loadMod();
  const o = m.make();
  const LruMap = o._estWCache.constructor;
  const lru = new LruMap(2);
  lru.put("a", 1);
  lru.put("b", 2);
  assert.equal(lru.get("a"), 1, "reading 'a' refreshes it as most recently used");
  lru.put("c", 3);
  assert.equal(lru.get("a"), 1, "'a' survives eviction after read");
  assert.equal(lru.get("b"), undefined, "cold 'b' is evicted instead");
  lru.put("a", 10);
  lru.put("d", 4);
  assert.equal(lru.get("a"), 10, "overwriting 'a' also refreshes its recency");
  assert.equal(lru.get("c"), undefined, "cold 'c' is evicted");
});

test("render error boundary catches render exceptions, redacts secrets/paths, clears caches on reset, and refreshes online state on retry", async () => {
  let traceCalls = 0, quotaCalls = 0;
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = (args || []).join(" ");
      if (joined.includes("/v1/magpie/trace")) {
        traceCalls += 1;
        return { code: 0, stdout: `${JSON.stringify({ object: "trace", pid: 1, seq: 2, totals: { requests: 2, rerouted: 0, errors: 0 }, routes: [] })}\n__HM_HTTP_STATUS__:200` };
      }
      if (joined.includes("/v1/magpie/quotas")) {
        quotaCalls += 1;
        return { code: 0, stdout: `${JSON.stringify({ data: [] })}\n__HM_HTTP_STATUS__:200` };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", size: { width: 340, height: 600 } });

  // Malformed timestamps on live and completed routes never render NaN.
  o.routes.set(1, { id: 1, agent: "codex", done: false, time: "not-a-date", tries: [{ id: "codex", done: false }] });
  o.routes.set(2, { id: 2, agent: "claude", done: true, status: 200, ms: 120, tokens: 50, time: "invalid", tries: [{ id: "anthropic", done: true, status: 200 }] });
  const okTree = o.render(m.cx);
  const okTxt = texts(okTree).join(" ");
  assert.equal(/\bNaN\b/.test(okTxt), false, "malformed route timestamps never emit NaN");
  assert.ok(o._derived && o._geoCache && o._quotaModelCache, "derived caches populated by normal render");

  // Throwing inside renderBody falls back to routing-error-boundary with redaction.
  o.selectedAgent = "codex";
  o.selectedSource = "sess-1";
  o.statusFilter = "error";
  o.expandedRouteId = 2;
  o.quotaOpen = true;
  o.dragProvider = "codex";
  o.agentMenu = { agentId: "codex", cliAgent: "codex", loading: false, busy: "", models: [], error: "" };
  const origRenderBody = o.renderBody.bind(o);
  o.renderBody = () => {
    throw new Error("boom reading /Users/alice/secret with Bearer topsecret_token_value");
  };
  const errTree = o.render(m.cx);
  const boundary = find(errTree, "routing-error-boundary");
  assert.ok(boundary, "renders routing-error-boundary instead of crashing");
  const msgTxt = texts(find(errTree, "error-boundary-message")).join(" ");
  assert.match(msgTxt, /\/Users\/\[redacted\]/);
  assert.match(msgTxt, /Bearer \[redacted\]/);
  assert.equal(msgTxt.includes("alice"), false);
  assert.equal(msgTxt.includes("topsecret_token_value"), false);

  // Clicking error-boundary-reset clears transient UI/filter state and derived caches.
  o.renderBody = origRenderBody;
  const resetBtn = find(errTree, "error-boundary-reset");
  resetBtn.__node.args.on_click({}, m.cx);
  assert.equal(o.selectedAgent, null);
  assert.equal(o.selectedSource, null);
  assert.equal(o.statusFilter, null);
  assert.equal(o.expandedRouteId, null);
  assert.equal(o.quotaOpen, false);
  assert.equal(o.dragProvider, null);
  assert.equal(o.agentMenu, null);
  assert.equal(o._derived, null, "reset clears _derived cache");
  assert.equal(o._geoCache, null, "reset clears _geoCache");
  assert.equal(o._quotaModelCache, null, "reset clears _quotaModelCache");
  assert.equal(find(o.render(m.cx), "routing-error-boundary"), null, "recovered render draws normal stage");

  // Online render crash + clicking error-boundary-retry clears caches, keeps offline === "", and refreshes trace + quotas.
  o.selectedAgent = "claude";
  o.renderBody = () => { throw new Error("transient render fault"); };
  const errTree2 = o.render(m.cx);
  o.renderBody = origRenderBody;
  const redrawsBefore = m.cx.redraws;
  m.cx.spawns.length = 0;
  find(errTree2, "error-boundary-retry").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedAgent, null, "retry clears transient filter state");
  assert.equal(o.offline, "", "online retry never traps panel in Connecting to Magpie…");
  assert.ok(m.cx.redraws > redrawsBefore, "online retry notifies immediately");
  while (m.cx.spawns.length) await m.cx.spawns.shift()(m.cx);
  assert.equal(traceCalls, 1, "online retry refreshes trace");
  assert.equal(quotaCalls, 1, "online retry refreshes quotas");
});

test("adaptive frame timer cancels when idle/hidden/demo, guards hidden start, and survives timer.every errors", async () => {
  let panelVisible = true;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: !panelVisible, content: { mod: "routing" } }] }),
  });
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });
  const initialFrame = m.cx.timers.find((t) => t.ms === 33);
  const idleTimer = m.cx.timers.find((t) => t.ms === 500);
  assert.ok(initialFrame && idleTimer, "registers 33ms frame timer and 500ms idle heartbeat");
  assert.equal(initialFrame.canceled, false);

  // With nothing animating, ticking the frame timer cancels it; synchronous renderBody never restarts it.
  initialFrame.fn(m.cx);
  assert.equal(initialFrame.canceled, true, "cancels 33ms timer when stage is completely idle");
  assert.equal(o._frameTimerActive, false);
  // In default minimal mode without shakes/ticks, idle heartbeat does NOT spin 33ms frame timer.
  o.routes.set(1, { id: 1, agent: "codex", done: false, time: new Date().toISOString(), tries: [{ id: "codex", done: false }] });
  o.render(m.cx);
  assert.equal(o._frameTimerActive, false, "renderBody never starts frame timer synchronously during render");
  idleTimer.fn(m.cx);
  assert.equal(o._frameTimerActive, false, "minimal mode without shakes/ticks avoids 33ms loop for live route");

  // 500ms heartbeat restarts the 33ms timer when visible with live work in stream/magpie mode.
  o.stageStyle = "stream";
  idleTimer.fn(m.cx);
  assert.equal(o._frameTimerActive, true, "idle heartbeat restarts 33ms loop for live route");
  const restarted = m.cx.timers.filter((t) => t.ms === 33).at(-1);
  assert.ok(restarted && restarted !== initialFrame && restarted.canceled === false);

  // Hiding the panel stops the active frame timer, and start(r) while hidden does not restart it.
  panelVisible = false;
  idleTimer.fn(m.cx);
  assert.equal(restarted.canceled, true, "hiding panel cancels active frame timer");
  assert.equal(o._frameTimerActive, false);
  o.start({ id: 2, agent: "codex", done: false, tries: [] });
  assert.equal(o._frameTimerActive, false, "start(r) while panel is hidden does not start 33ms timer");

  // Revealing the panel on heartbeat (once hidden backoff elapses) notifies immediately and restarts frame loop.
  panelVisible = true;
  o._lastHiddenProbeAt = 0;
  const redrawsBeforeReveal = m.cx.redraws;
  idleTimer.fn(m.cx);
  assert.equal(m.cx.redraws, redrawsBeforeReveal + 1, "onIdleHeartbeat notifies immediately on hidden->visible transition");
  assert.equal(o._frameTimerActive, true);
  o.stopFrameTimer();

  // timer.every throwing never deadlocks _frameTimerActive, and stopFrameTimer clears non-cancellable handles.
  const origEvery = m.cx.timer.every;
  m.cx.timer.every = () => { throw new Error("timer unavailable"); };
  o.ensureFrameTimer(m.cx);
  assert.equal(o._frameTimerActive, false, "failed timer.every leaves _frameTimerActive false");
  m.cx.timer.every = (_ms, _fn) => ({});
  o.ensureFrameTimer(m.cx);
  assert.equal(o._frameTimerActive, true);
  o.stopFrameTimer();
  assert.equal(o._frameTimerActive, false, "stopFrameTimer clears _frameTimerActive even without cancel()");
  m.cx.timer.every = origEvery;

  // Demo mode via initTarget stops both _frameTimer and _idleTimer immediately.
  const demoHome = tmpdir("demohome");
  fs.mkdirSync(path.join(demoHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(demoHome, "mods/routing/config.json"), '{"demo":true}\n');
  fs.copyFileSync(path.join(ROOT, "mods/routing/demo.json"), path.join(demoHome, "mods/routing/demo.json"));
  const mDemo = await loadMod({ home: demoHome });
  const oDemo = mDemo.make();
  await oDemo.initTarget(mDemo.cx);
  assert.equal(oDemo.demo, true);
  assert.equal(oDemo._frameTimerActive, false, "initTarget demo=true stops frame timer");
  assert.equal(oDemo._idleTimer, null, "initTarget demo=true clears idle timer");
});

test("debugPerf stays off with zero allocations and flushes opt-in diagnostics from the idle heartbeat", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  let winActive = true;

  const mOff = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true, active: winActive }),
  });
  const oOff = mOff.make({ loaded: true, offline: "" });
  let offWrites = 0;
  mOff.env.writeTextFile = async () => { offWrites += 1; return null; };
  for (let i = 0; i < 3; i++) oOff.onFrameTick(mOff.cx);
  oOff.onIdleHeartbeat(mOff.cx);
  assert.equal(oOff.debugPerf, false, "debugPerf defaults off");
  assert.equal(oOff._perf, null, "disabled diagnostics allocate no counters");
  assert.equal(offWrites, 0, "disabled diagnostics never write a log");

  const home = tmpdir("debugperf");
  fs.mkdirSync(path.join(home, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(home, "mods/routing/config.json"), JSON.stringify({ debugPerf: true, baseUrl: "http://127.0.0.1:3425" }));
  const writes = [];
  const m = await loadMod({
    home,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true, active: winActive }),
    exec: async () => ({ code: 0, stdout: "" }),
  });
  const o = m.make({ loaded: true, offline: "" });
  await o.initTarget(m.cx);
  assert.equal(o.debugPerf, true, "config.json debugPerf=true enables diagnostics");
  const realWrite = m.env.writeTextFile;
  m.env.writeTextFile = async (p, text, expected) => {
    writes.push({ p, text, expected });
    return realWrite(p, text, expected);
  };
  const realNow = Date.now;
  const realPerfNow = performance.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    performance.now = () => fakeNow;
    o.stageStyle = "stream";
    o.routes.set(1, { id: 1, agent: "codex", done: false, time: new Date(fakeNow).toISOString(), tries: [{ id: "codex", done: false }] });
    o._stageEntity = { __ent: true };
    o._stageAnimEntity = { __ent: true };
    o.notifyStageAnim = () => true;
    for (let i = 0; i < 3; i++) {
      fakeNow += 16;
      o.onFrameTick(m.cx);
    }
    winActive = false;
    fakeNow += 16;
    o.onFrameTick(m.cx);
    assert.equal(o._perfLastStop?.reason, "tick-inactive", "inactive tick records a non-empty stop reason");
    assert.equal(o._perf.lastTickAt, fakeNow, "stopping keeps the last tick timestamp for sinceTickMs");
    winActive = true;
    fakeNow += 60000;
    o.ensureFrameTimer(m.cx);
    assert.equal(o._frameTimerActive, true, "focus return restarts the frame timer");
    o.onFrameTick(m.cx);
    fakeNow += 2100;
    o.onIdleHeartbeat(m.cx);
    await flushMicrotasks(20);
    assert.ok(writes.length >= 1, "heartbeat flush writes debug-perf.log");
    assert.ok(writes.at(-1).p.endsWith("/data/routing/debug-perf.log"), "log lands under data/routing");
    assert.equal(writes.some((w) => w.p.includes("/mods/routing/debug-perf.log")), false, "log never writes under mods/routing");
    const line = JSON.parse(writes.at(-1).text.trim().split("\n").at(-1));
    for (const key of ["t", "windowMs", "ticks", "tickHz", "tickMsAvg", "tickMsMax", "tickGapMaxMs", "steps", "stepMsAvg", "stepMsMax", "delivered", "animOnly", "animFail", "heartbeats", "timerActive", "timerMs", "sinceTickMs", "active", "visible", "panel", "needsLoop", "stageEnt", "animEnt", "reqEnt", "routes", "unfinished", "oldestAgeMs", "flights", "stops", "lastStop", "tickErr"]) {
      assert.ok(Object.hasOwn(line, key), `perf line carries ${key}`);
    }
    assert.ok(line.delivered >= 1, "delivered counts _stepFrame true returns");
    assert.ok(line.animOnly >= 1, "animOnly counts successful animation-layer repaints");
    assert.ok(line.tickHz > 0, "tickHz reflects ticks in the window");
    assert.ok(line.tickGapMaxMs < 1000, "tick gap excludes the 60s stopped interval");
    assert.equal(line.tickGapMaxMs, 16, "tick gap still records active 16ms intervals");
    assert.equal(line.sinceTickMs, 2100, "sinceTickMs keeps measuring from the last tick");
    assert.ok(line.stops >= 1, "stops counts the inactive stop");
    assert.equal(line.lastStop.reason, "tick-inactive", "lastStop keeps the stop reason");
  } finally {
    performance.now = realPerfNow;
    Date.now = realNow;
  }
});

test("frame timer recovery: done handles, throwing ticks, stale heartbeat and notify fallback", async () => {
  // A visible routing panel in the layout is required for the frame watchdog
  // and heartbeat to run, exactly as in the existing adaptive-timer test.
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  const o = m.make({ loaded: true, offline: "" });
  const heartbeat = m.cx.timers.find((t) => t.ms === 500);
  assert.ok(heartbeat, "registers the 500ms idle heartbeat");
  const liveRoute = () => ({
    id: 1, agent: "codex", done: false, time: Date.now(),
    tries: [{ id: "codex", done: false }],
  });

  // 1. A host timer whose is_done() reports true is dead: both entry points
  //    reset the stuck handle and rebuild a fresh frame timer.
  o.routes.set(1, liveRoute());
  o.stageStyle = "stream";
  o.ensureFrameTimer(m.cx);
  assert.equal(o._frameTimerActive, true);
  const doneHandle = o._frameTimer;
  let doneCanceled = false;
  const doneCancel = doneHandle.cancel;
  doneHandle.cancel = () => { doneCanceled = true; doneCancel(); };
  let doneValue = true;
  doneHandle.is_done = () => doneValue;
  const timersAfterDoneStart = m.cx.timers.length;
  o.ensureFrameTimer(m.cx);
  assert.ok(o._frameTimer !== doneHandle, "ensureFrameTimer replaces a done timer handle");
  assert.equal(o._frameTimerActive, true);
  assert.equal(m.cx.timers.length, timersAfterDoneStart + 1, "only one frame timer is added");
  assert.equal(doneCanceled, true, "dead handle is cancelled before rebuild");
  const rebuilt = o._frameTimer;
  let rebuiltCanceled = false;
  const rebuiltCancel = rebuilt.cancel;
  rebuilt.cancel = () => { rebuiltCanceled = true; rebuiltCancel(); };
  doneValue = true;
  rebuilt.is_done = () => doneValue;
  o.onIdleHeartbeat(m.cx);
  assert.ok(o._frameTimer !== rebuilt && o._frameTimer !== doneHandle,
    "idle heartbeat also resets a done timer and rebuilds");
  assert.equal(o._frameTimerActive, true);
  assert.equal(rebuiltCanceled, true, "heartbeat cancels the done handle");

  // 2. A throwing onFrameTick clears _frameTimerActive immediately instead of
  //    deadlocking, and the next heartbeat re-arms the loop to keep animating.
  o.stopFrameTimer();
  o.routes.set(1, liveRoute());
  o.shakes.set("codex", Date.now());
  o.ensureFrameTimer(m.cx);
  assert.equal(o._frameTimerActive, true);
  const origStep = o._stepFrame;
  o._stepFrame = () => { throw new Error("frame boom"); };
  o.onFrameTick(m.cx);
  assert.equal(o._frameTimerActive, false, "throwing tick never leaves the active flag locked");
  assert.equal(o._lastFrameTickAt, 0, "stopped timer clears the heartbeat timestamp");
  o._stepFrame = origStep;
  o.onIdleHeartbeat(m.cx);
  assert.equal(o._frameTimerActive, true, "heartbeat self-heals a timer killed by a throwing tick");
  assert.equal(o.isFrameTimerAlive(), true, "rebuilt frame timer is alive");
  o.onFrameTick(m.cx);
  assert.equal(o._frameTimerActive, true, "subsequent frame ticks keep the rebuilt loop running");
  o.shakes.clear();

  // 3. Fake-live timer (no is_done) that has not ticked for 2s is stale: the
  //    watchdog must retire it and rebuild instead of trusting the active flag.
  o.stopFrameTimer();
  o.routes.set(1, liveRoute());
  o.ensureFrameTimer(m.cx);
  const staleHandle = o._frameTimer;
  let staleCanceled = false;
  const staleCancel = staleHandle.cancel;
  staleHandle.cancel = () => { staleCanceled = true; staleCancel(); };
  assert.equal(typeof staleHandle.is_done, "undefined", "harness timer has no is_done method");
  o._lastFrameTickAt = Date.now() - 2500;
  // First heartbeat gives an already-scheduled live callback one grace period.
  o.onIdleHeartbeat(m.cx);
  assert.equal(staleCanceled, false, "first stale heartbeat grants one grace period");
  assert.equal(o._frameStaleWarned, true, "stale flag set on first heartbeat");
  assert.equal(o._frameTimer, staleHandle, "live-looking handle preserved through grace");
  // Second heartbeat, still no tick: the silent timer is rebuilt.
  o._lastFrameTickAt = Date.now() - 2500;
  o.onIdleHeartbeat(m.cx);
  assert.equal(staleCanceled, true, "watchdog cancels the 2s-stale fake-live timer on the second heartbeat");
  assert.ok(o._frameTimer !== staleHandle && o._frameTimerActive,
    "watchdog rebuilds a fresh timer after clearing the stale one");
  o.routes.clear();

  // 4. notifyStage falls back to the live cx when the stored root cx throws;
  //    _stepFrame wakes the main view when both contexts fail. Dedicated live
  //    cx objects keep the fallback distinguishable from the stored root cx.
  const m2 = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  const o2 = m2.make({ loaded: true, offline: "" });
  const liveCx = { notifyCalls: [], notify(entity) { this.notifyCalls.push(entity); } };
  // The harness has no cx.new(), so seed the retained stage entity directly;
  // notifyStage only needs the entity identity to pass to notify().
  const stage = { id: "stage-entity" };
  o2._stageEntity = stage;
  const root = { notifyCalls: [], notify(entity) { this.notifyCalls.push(entity); } };
  o2._rootCx = root;
  const rootBefore = o2._rootCx;
  assert.equal(o2.notifyStage(liveCx), true, "healthy root cx notifies the stage entity");
  assert.deepEqual(liveCx.notifyCalls, [], "live cx is not touched while root cx works");
  assert.deepEqual(root.notifyCalls, [stage], "healthy root cx receives the stage entity");
  const origRootNotify = root.notify;
  root.notify = () => { throw new Error("stale root cx"); };
  assert.equal(o2.notifyStage(liveCx), true, "notifyStage succeeds via the live cx fallback");
  assert.deepEqual(liveCx.notifyCalls, [stage], "fallback notifies with the stage entity");
  assert.equal(o2._rootCx, rootBefore, "fallback never overwrites the stored root cx");
  liveCx.notify = () => { throw new Error("live cx also stale"); };
  assert.equal(o2.notifyStage(liveCx), false, "both contexts failing reports false");

  // The animating branch with a healthy root path consumes the draw through
  // notifyStage and never falls back to a bare no-arg wake. (The failing
  // stage case is driven through real registered callbacks below.)
  root.notify = origRootNotify;
  o2.routes.set(1, liveRoute());
  o2.stageStyle = "stream";
  o2._lastAnimDrawAt = Date.now();
  o2.lastSecTick = Date.now();
  o2.isWindowActive = () => true;
  const bareWakeCalls = [];
  const live3 = { notify(entity) { if (!entity) bareWakeCalls.push(entity); } };
  o2._stepFrame(live3);
  assert.equal(bareWakeCalls.length, 0, "working stage notify avoids the no-arg main-view fallback");
  assert.equal(o2._stageEntity, stage, "working retained stage stays retained");
});

test("generation guard: late frame callbacks after rebuild and after close are inert", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  const liveRoute = () => ({ id: 1, agent: "codex", done: false, time: Date.now(), tries: [{ id: "codex", done: false }] });
  o.routes.set(1, liveRoute());
  o.stageStyle = "stream";
  o.ensureFrameTimer(m.cx);
  const oldFn = m.cx.timers.filter((t) => t.ms === 33).at(-1).fn;
  oldFn(m.cx); // establish a tick baseline on the original generation
  const genBefore = o._frameTimerGen;

  // Rebuild via stopFrameTimer() (even with a throwing cancel): the old callback
  // must be a no-op — no tick clock advance, no _rootCx write, no new-handle cancel.
  const oldHandle = o._frameTimer;
  let cancelThrows = false;
  oldHandle.cancel = () => { if (cancelThrows) throw new Error("cancel boom"); };
  cancelThrows = true;
  o.stopFrameTimer();
  assert.equal(o._frameTimer, null, "throwing cancel is swallowed, not propagated");
  // A fresh cx whose timer.every returns a distinct handle makes the new
  // generation unmistakable and lets us watch for spurious cancellation.
  let newCanceled = false;
  const newHandle = { cancel() { newCanceled = true; } };
  const freshCx = { timer: { every: () => newHandle } };
  o._rootCx = null;
  o._pollCx = null;
  o.ensureFrameTimer(freshCx);
  assert.equal(o._frameTimer, newHandle, "new generation uses a fresh handle");
  assert.ok(o._frameTimerGen > genBefore, "stop bumps the generation");
  const tickBefore = o._lastFrameTickAt;
  o._rootCx = null;
  const origStep = o._stepFrame;
  o._stepFrame = () => { throw new Error("late callback boom"); };
  oldFn(m.cx); // late old-generation callback, whose body would throw
  o._stepFrame = origStep;
  assert.equal(o._lastFrameTickAt, tickBefore, "late callback does not advance the tick clock");
  assert.equal(o._rootCx, null, "late callback does not write _rootCx");
  assert.equal(o._frameTimer, newHandle, "late callback does not replace the new handle");
  assert.equal(newCanceled, false, "even a throwing late callback never cancels the new timer");

  // After close() the old callback is equally inert.
  o.close();
  assert.equal(o._rootCx, null, "close clears _rootCx");
  oldFn(m.cx);
  assert.equal(o._rootCx, null, "post-close late callback does not resurrect _rootCx");
});

test("clock rollback resets the watchdog baseline; one grace heartbeat keeps a live callback's handle", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.routes.set(1, { id: 1, agent: "codex", done: false, time: Date.now(), tries: [{ id: "codex", done: false }] });
  o.stageStyle = "stream";
  o.ensureFrameTimer(m.cx);
  const handle = o._frameTimer;

  // Wall clock jumps backwards: baseline is in the future.
  o._lastFrameTickAt = Date.now() + 100000;
  o._frameStaleWarned = true;
  o.onIdleHeartbeat(m.cx);
  assert.ok(o._lastFrameTickAt <= Date.now(), "rollback resets baseline to now");
  assert.equal(o._frameStaleWarned, false, "rollback clears the stale warning");
  assert.equal(o._frameTimer, handle, "rollback does not rebuild the timer");

  // Long pause: a silent handle gets exactly one heartbeat of grace.
  o._lastFrameTickAt = Date.now() - 2500;
  o._frameStaleWarned = false;
  o.onIdleHeartbeat(m.cx);
  assert.equal(o._frameStaleWarned, true, "first stale heartbeat sets the grace flag");
  assert.equal(o._frameTimer, handle, "grace preserves the live-looking handle");

  // The already-scheduled live callback fires first: warning clears, handle kept.
  const curFn = m.cx.timers.filter((t) => t.ms === 33).at(-1).fn;
  curFn(m.cx);
  assert.equal(o._frameStaleWarned, false, "a real frame tick clears the stale warning");
  assert.equal(o._frameTimer, handle, "a real frame tick keeps the same handle");
});

test("retained stage with both notify contexts dead drops the entity and wakes the main view", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.stopFrameTimer();
  const stage = { id: "stage" };
  const log = [];
  const cx = {
    notify(entity) {
      if (entity === stage) { log.push("[stage]"); throw new Error("dead stage"); }
      log.push("[]"); // no-arg: main view wake
    },
  };
  o._rootCx = cx; // host cx === live cx, so notifyStage has no second entity attempt
  o._stageEntity = stage;
  o.stageStyle = "stream";
  o.routes.set(1, { id: 1, agent: "codex", done: false, time: Date.now(), tries: [{ id: "codex", done: false }] });
  o._lastAnimDrawAt = Date.now();
  o.lastSecTick = Date.now();
  o.isWindowActive = () => true;
  o.notifyAll = () => {}; // isolate the animating branch

  o._stepFrame(cx);
  assert.deepEqual(log, ["[stage]", "[]"], "stage notify attempted first, then a no-arg main-view wake");
  assert.equal(o._stageEntity, null, "dead retained stage is dropped so renderBody falls back to inline stage");

  // Distinct _rootCx and live cx that both throw for the stage entity: both
  // stage attempts run before the no-arg main-view wake, and the entity is
  // still dropped so the next render falls back to inline stage drawing.
  const log2 = [];
  const rootDead = { notify(entity) { log2.push(entity === stage ? "[stage-root]" : "[]"); throw new Error("dead root"); } };
  const liveDead = { notify(entity) { log2.push(entity === stage ? "[stage-live]" : "[]"); throw new Error("dead live"); } };
  o._rootCx = rootDead;
  o._pollCx = null;
  o._asyncCx = liveDead; // every known parent cx is dead: no healthy fallback remains
  o._stageEntity = stage;
  o._lastAnimDrawAt = Date.now();
  o.lastSecTick = Date.now();
  o._stepFrame(liveDead);
  // Both stage attempts fail; notifyRoot stops at the first parent that
  // accepts the wake. Here rootDead throws on its no-arg wake, then liveDead
  // (the _asyncCx fallback) throws too, so the entity is still dropped.
  assert.deepEqual(log2, ["[stage-root]", "[stage-live]", "[]", "[]"],
    "both stage attempts fail, then both no-arg root wakes are attempted");
  assert.equal(o._stageEntity, null, "entity is dropped even when the two failing contexts differ");

  // With a healthy root cx, the animating branch notifies the stage again and
  // never falls back to the live cx's no-arg wake.
  o._stageEntity = stage;
  const healthyRoot = { notify(entity) { if (entity === stage) log.push("stage-ok"); } };
  const live2 = { notify() { log.push("LIVE-CALLED"); } };
  o._rootCx = healthyRoot;
  o._lastAnimDrawAt = Date.now();
  o.lastSecTick = Date.now();
  o._stepFrame(live2);
  assert.ok(log.includes("stage-ok"), "healthy root repaints the restored stage entity");
  assert.ok(!log.includes("LIVE-CALLED"), "healthy root means the live cx is not woken");
  assert.equal(o._stageEntity, stage, "healthy retained stage stays retained");
});

test("notifyAll passes the raw cx so a stale _rootCx still delivers the stage entity on show", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  const stage = { id: "stage" };
  const liveStageCalls = [];
  const liveCx = {
    notify(entity) { if (entity === stage) liveStageCalls.push(entity); },
  };
  const staleRoot = {
    notify(entity) { if (entity === stage) throw new Error("stale root"); },
  };
  o._rootCx = staleRoot;
  o._stageEntity = stage;
  o._frameTimerActive = true;
  o._frameTimer = {}; // no is_done -> treated alive
  o._lastFrameTickAt = Date.now();
  o._stageDirtyOnShow = true;
  o._lastPanelVisible = true;
  o.onIdleHeartbeat(liveCx);
  assert.deepEqual(liveStageCalls, [stage], "stage entity reaches the live cx despite the stale root");
});

test("ensureFrameTimer falls back to the live cx when the stored root timer.every throws", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.stopFrameTimer();
  const staleRoot = { timer: { every: () => { throw new Error("stale timer"); } } };
  o._rootCx = staleRoot;
  o._pollCx = null; // so rootCx(fallbackCx) resolves to the live fallback
  let liveCalls = 0;
  const liveHandle = { cancel() {}, __fromLive: true };
  const liveCx = { timer: { every: () => { liveCalls += 1; return liveHandle; } } };

  o.ensureFrameTimer(liveCx);
  assert.equal(liveCalls, 1, "live cx is used when the stale root timer.every throws");
  assert.equal(o._frameTimer, liveHandle, "timer is created on the live cx");
  assert.equal(o._frameTimerActive, true, "fallback timer is active");
});

test("_stageDirtyOnShow survives a throwing flush and is cleared on the next successful heartbeat", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.stopFrameTimer();
  o._lastPanelVisible = true;
  o._stageDirtyOnShow = true;
  const origStep = o._stepFrame;
  let stepCalls = 0;
  o._stepFrame = () => { stepCalls += 1; throw new Error("flush boom"); };
  o.onIdleHeartbeat(m.cx);
  assert.equal(stepCalls, 1, "first heartbeat attempts the show flush");
  assert.equal(o._stageDirtyOnShow, true, "throwing flush keeps the dirty flag set");
  o._stepFrame = origStep;
  o.onIdleHeartbeat(m.cx);
  assert.equal(o._stageDirtyOnShow, false, "successful flush clears the dirty flag");
});

test("minimal notifyAll releases a dead retained stage once, unregisters its host, and wakes the parent inline", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  // Real child views, with a release counter on the retained stage entity.
  let StageViewCls = null;
  m.cx.new = (Cls, initProps) => {
    if (Cls.name === "StageView") StageViewCls = Cls;
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return {
      view,
      releases: 0,
      release() { this.releases += 1; return true; },
      set_props(nextProps) { view.update?.(nextProps); },
    };
  };
  const o = m.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  const ent = o._stageEntity;
  assert.ok(ent && StageViewCls, "a retained StageView entity and its host mapping exist");
  assert.equal(o.notifyStage(m.cx), true, "the retained stage starts out reachable");

  // notify(stageEntity) throws while the no-arg parent notify succeeds. The
  // callback only records state; assertions run after notifyAll returns so a
  // throw from notifyRoot's catch cannot hide an assertion failure. Bind the
  // instrumented cx as the single known parent so notifyRoot's ordered wake
  // targets exactly that context.
  const log = [];
  const cx = {
    notify(entity) {
      if (entity === ent) { log.push("stage"); throw new Error("dead stage"); }
      if (entity) return; // the requests child is not the subject here
      log.push({ root: true, stageEntity: o._stageEntity, releaseCount: ent.releases });
    },
  };
  o._rootCx = cx;
  o._pollCx = null;
  o._asyncCx = cx;
  assert.equal(o.notifyAll(cx), true, "the parent wake-up still reports delivery");
  assert.deepEqual(log[0], "stage", "stage notify is attempted first");
  assert.equal(log.length, 2, "the parent no-arg wake follows the stage attempt");
  assert.equal(log[1].root, true, "the parent no-arg wake runs");
  assert.equal(log[1].stageEntity, null, "the entity is already dropped when the parent wakes");
  assert.equal(log[1].releaseCount, 1, "the dead entity is released before the parent wakes");
  assert.equal(o._stageEntity, null, "the dead retained stage is dropped");
  assert.equal(ent.releases, 1, "the dead entity is released exactly once");

  // STAGE_HOSTS no longer maps the host: a fresh StageView for the same host
  // renders the empty placeholder instead of the stage children.
  const probe = new StageViewCls({ hostId: o._hostId, bare: false });
  probe.init?.({ hostId: o._hostId, bare: false }, m.cx);
  const probeTree = probe.render();
  assert.equal(probeTree.__node.kids.length, 0,
    "the released host is unregistered, so StageView renders the empty placeholder");
  // renderBody() draws the stage inline instead of the dropped child.
  assert.notEqual(find(o.render(m.cx), "agent-pill-codex"), null,
    "the next frame draws the stage inline after the release");

  o.close();
  assert.equal(ent.releases, 1, "close() never double-releases the dropped entity");
});

test("a frame that reaches no notify context stops the loop and the next heartbeat repaints", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.ensureFrameTimer(m.cx);
  assert.equal(o._frameTimerActive, true, "the frame loop starts armed");
  const genBefore = o._frameTimerGen;
  const stage = { id: "stage", releases: 0, release() { this.releases += 1; return true; } };
  o._stageEntity = stage;
  o.stageStyle = "stream";
  o.routes.set(1, { id: 1, agent: "codex", done: false, time: Date.now(), tries: [{ id: "codex", done: false }] });
  o.isWindowActive = () => true;
  o._lastAnimDrawAt = Date.now();
  o.lastSecTick = Date.now();
  const origNotifyAll = o.notifyAll;
  o.notifyAll = () => {}; // isolate the animating branch from the once-per-second redraw

  const deadRoot = { notify() { throw new Error("dead root"); } };
  const deadLive = { notify() { throw new Error("dead live"); } };
  // Every known parent cx must be dead to prove the "no context reached"
  // branch; notifyRoot now also considers _asyncCx as a root fallback.
  o._rootCx = deadRoot;
  o._pollCx = null;
  o._asyncCx = deadLive;
  assert.equal(o._stepFrame(deadLive), false, "a frame that reaches no context reports no delivery");
  assert.equal(stage.releases, 1, "the dead retained stage is released on the failing frame");
  assert.equal(o._stageEntity, null, "the dead retained stage is dropped");
  assert.equal(o._frameTimerActive, false, "the failing frame stops the loop instead of feeding the watchdog");
  assert.ok(o._frameTimerGen > genBefore, "stopping the loop invalidates the old callback generation");

  // The next heartbeat runs on a live cx: it delivers a repaint and re-arms the loop.
  o.notifyAll = origNotifyAll;
  o._rootCx = m.cx;
  const redrawsBefore = m.cx.redraws;
  o.onIdleHeartbeat(m.cx);
  assert.ok(m.cx.redraws > redrawsBefore, "the heartbeat repaints through the live cx");
  assert.equal(o._frameTimerActive, true, "the heartbeat re-arms the frame loop for the live route");
  o.routes.clear();
});

test("_stageDirtyOnShow survives real notify failures and clears only after a delivered heartbeat flush", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.stopFrameTimer();
  o._lastPanelVisible = true;
  o._stageDirtyOnShow = true;
  // Every notify context throws: the flush reaches nothing and must not clear it.
  const deadCx = { notify() { throw new Error("dead notify"); } };
  const origRoot = o._rootCx;
  const origAsync = o._asyncCx;
  o._rootCx = deadCx;
  o._pollCx = null;
  o._asyncCx = deadCx;
  o.onIdleHeartbeat(deadCx);
  assert.equal(o._stageDirtyOnShow, true, "a flush that reaches no context keeps the dirty flag");
  // The next heartbeat on a live cx delivers the flush and only then clears it.
  o._rootCx = origRoot;
  o._asyncCx = origAsync;
  const redrawsBefore = m.cx.redraws;
  o.onIdleHeartbeat(m.cx);
  assert.ok(m.cx.redraws > redrawsBefore, "the recovered heartbeat delivers the show flush");
  assert.equal(o._stageDirtyOnShow, false, "the delivered flush clears the dirty flag");
});

test("backgroundPolling policy (all, quota, off) governs hidden-panel polling scopes without waking paused trace loop in quota mode", async () => {
  let traceCalls = 0;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: true, content: { mod: "routing" } }] }),
    exec: async (_cmd, args = []) => {
      if ((args || []).join(" ").includes("/v1/magpie/trace")) traceCalls += 1;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", alertsEnabled: true });

  o.backgroundPolling = "all";
  assert.equal(o.wantsTracePolling(), true);
  assert.equal(o.wantsQuotaPolling(), true);

  o.backgroundPolling = "quota";
  assert.equal(o.wantsTracePolling(), false);
  assert.equal(o.wantsQuotaPolling(), true);

  let parks = 0;
  const origWait = o.waitForResume.bind(o);
  o.waitForResume = (...args) => { parks += 1; return origWait(...args); };
  void o.poll(m.cx);
  await flushMicrotasks();
  assert.equal(o.pollPaused, true, "trace poll parks in backgroundPolling='quota' mode while hidden");
  assert.equal(parks, 1);
  o.onIdleHeartbeat(m.cx);
  await flushMicrotasks();
  assert.equal(parks, 1, "500ms idle heartbeat never wakes or spins paused trace poll in quota-only mode");
  assert.equal(traceCalls, 0, "zero trace HTTP requests issued while hidden in quota-only mode");

  o.backgroundPolling = "off";
  assert.equal(o.wantsTracePolling(), false);
  assert.equal(o.wantsQuotaPolling(), false);
});

test("menus defer focus until mount, tolerate focus errors, and quota-hover-card reads burn rate without mutating quotaHistory", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", remote: "", size: { width: 340, height: 600 } });

  // 1. openAgentMenu defers _menuFocus.focus() via timer.after(0) and survives focus() throwing.
  const openP = o.openAgentMenu("codex", 0, m.cx);
  assert.ok(o.agentMenu, "agentMenu opens synchronously before CLI status resolves");
  assert.equal(o._menuFocus.calls, 0, "focus() is deferred until popover mounts");
  m.cx.advance(0);
  assert.equal(o._menuFocus.calls, 1, "focus() runs on 0ms post-mount tick");
  await openP;

  let tree = o.render(m.cx);
  const agentPop = find(tree, "agent-menu-popover");
  assert.ok(agentPop?.__node?.methods?.has("track_focus"), "agent-menu-popover tracks focus");
  agentPop.__node.args.on_key_down({ key: "escape", keystroke: "escape" }, m.cx);
  assert.equal(o.agentMenu, null, "Escape dismisses agent-menu-popover");

  o._menuFocus.focus = () => { throw new Error("unmounted handle"); };
  await o.openAgentMenu("codex", 0, m.cx);
  m.cx.advance(0);
  assert.ok(o.agentMenu, "throwing _menuFocus.focus() never swallows openAgentMenu");
  o.closeMenus(m.cx);

  // 2. #gateway-toggle also defers focus and dismisses on Escape.
  let focusAfterToggle = 0;
  o._menuFocus.focus = () => { focusAfterToggle += 1; };
  find(o.render(m.cx), "gateway-toggle").__node.args.on_click({}, m.cx);
  assert.equal(o.gatewayMenuOpen, true);
  assert.equal(focusAfterToggle, 0, "gateway-toggle defers focus until mount");
  m.cx.advance(0);
  assert.equal(focusAfterToggle, 1, "gateway-toggle focuses after 0ms tick");
  tree = o.render(m.cx);
  const gwPop = find(tree, "gateway-menu-popover");
  assert.ok(gwPop?.__node?.methods?.has("track_focus"), "gateway-menu-popover tracks focus");
  gwPop.__node.args.on_key_down({ key: "Escape", keystroke: "escape" }, m.cx);
  assert.equal(o.gatewayMenuOpen, false, "Escape dismisses gateway-menu-popover");

  // 3. Hovering a quota summary chip never mutates quotaHistory during render.
  const oldTs = Date.now() - 90 * 60_000;
  o.quotas = { codex: { name: "Codex", accounts: [{ key: "k1", allow: [{ label: "5h", left: 75 }] }] } };
  o.quotaHistory.set("codex", [{ ts: oldTs, left: 90 }, { ts: oldTs + 60_000, left: 80 }]);
  o.quotaOpen = false;
  o.hoveredQuotaProv = "codex";
  const hoverTree = o.render(m.cx);
  assert.ok(find(hoverTree, "quota-hover-card"), "renders quota-hover-card");
  assert.equal(o.quotaHistory.get("codex")?.length, 2, "rendering quota-hover-card never prunes or mutates quotaHistory");
});

test("isSafeCliToken rejects empty, dash-prefixed, control-char, whitespace, and shell/cmd metacharacter tokens while allowing valid model ids", async () => {
  const execCalls = [];
  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      execCalls.push([cmd, ...(args || [])]);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", remote: "" });
  for (const bad of ["-evil", "", "--inject", "bad\nval", "has space", "foo&calc", "foo|bar", "foo;bar", "foo`id`", "foo$bar", "foo<bar", "foo>bar", 'foo"bar', "foo'bar", "foo%PATH%", "foo(bar)", "foo\\bar", "~/etc/passwd", "../evil", "~"]) {
    await o.setAgentModel("codex", bad, m.cx);
    await o.setAgentEffort("codex", bad, m.cx);
  }
  assert.equal(execCalls.length, 0, "unsafe CLI tokens never invoke magpie exec");

  for (const good of ["anthropic/claude-sonnet-4", "qwen3:32b", "openrouter/model:free", "~keys/openai", "claude+thinking"]) {
    execCalls.length = 0;
    await o.setAgentModel("codex", good, m.cx);
    assert.ok(execCalls.length >= 1, `valid model token ${good} is allowed`);
  }
});

test("tabs-routing deduplicates syncSidebar across pre-apply and partial-apply frames, self-heals after 1000ms, and clears on convergence", async () => {
  let mode = "rail";
  const mDedup = await loadTabsMod({
    spaces: () => [{ id: "sp1", active: true, tabs: [{ id: "t1", name: "Tab 1", active: true }] }],
    layoutOptions: () => ({ sidebar_button: mode }),
  });
  const tDedup = new mDedup.Tabs();
  tDedup.init({}, mDedup.cx);
  const hideRuns = () => mDedup.runs.filter(([cmd, p]) => cmd === "layout.hide" && p?.id === "sidebar");
  const resizeRuns = () => mDedup.runs.filter(([cmd, p]) => cmd === "layout.resize" && p?.id === "sidebar");
  const showRuns = () => mDedup.runs.filter(([cmd, p]) => cmd === "layout.show" && p?.id === "sidebar");

  // 1. Initial rail frame records previous mode without layout mutations.
  tDedup.syncSidebar({ size: { px: 76 }, hidden: false }, mDedup.cx);
  assert.equal(mDedup.runs.length, 0);

  // 2. Switch to hide: frame 1 emits layout.hide and layout.resize(268).
  mode = "hide";
  tDedup.syncSidebar({ size: { px: 76 }, hidden: false }, mDedup.cx);
  assert.equal(hideRuns().length, 1);
  assert.deepEqual(resizeRuns(), [["layout.resize", { id: "sidebar", px: 268 }]]);

  // 3. Pre-apply frame (host has not applied hide or resize yet) keeps pendingSidebar alive.
  tDedup.syncSidebar({ size: { px: 76 }, hidden: false }, mDedup.cx);
  assert.notEqual(tDedup.pendingSidebar, null, "pre-apply frame preserves pendingSidebar");

  // 4. Partial-apply frame (layout.hide applied -> hidden:true, layout.resize still pending -> px:76)
  //    does not emit a duplicate layout.resize(268).
  tDedup.syncSidebar({ size: { px: 76 }, hidden: true }, mDedup.cx);
  assert.equal(hideRuns().length, 1, "layout.hide remains at 1 call");
  assert.equal(resizeRuns().length, 1, "layout.resize remains at 1 call across partial-apply frame");
  assert.deepEqual(tDedup.pendingSidebar, { key: "hide:268", mode: "hide", targetPx: 268 });

  // 5. 1000ms self-heal timeout clears pendingSidebar when host has not converged.
  mDedup.cx.advance(1000);
  assert.equal(tDedup.pendingSidebar, null, "pendingSidebar clears after 1000ms self-heal timeout");

  // 6. Switch back to rail: holds pendingSidebar on trigger and clears immediately upon converged frame.
  mode = "rail";
  const targetRailPx = mDedup.sidebar.railWidth();
  assert.equal(targetRailPx, 44);
  tDedup.syncSidebar({ size: { px: 268 }, hidden: true }, mDedup.cx);
  assert.notEqual(tDedup.pendingSidebar, null, "rail transition sets pendingSidebar");
  assert.deepEqual(tDedup.pendingSidebar, { key: "rail:44", mode: "rail", targetPx: 44 });
  assert.equal(showRuns().length, 1);
  assert.equal(resizeRuns().at(-1)?.[1]?.px, 44);

  tDedup.syncSidebar({ size: { px: 44 }, hidden: false }, mDedup.cx);
  assert.equal(tDedup.pendingSidebar, null, "converged rail frame clears pendingSidebar immediately");
});

test("StageView retained entity stays synchronized across hover-clear, hidden recovery, quota icons, error boundary, and close()", async () => {
  let panelVisible = true;
  let zoom = 1;
  let quotaPayload = { data: [] };
  let throwStage = false;
  let healOnTraceRefresh = false;
  const layoutDoc = () => ({
    id: "root",
    children: [{
      id: "panel",
      hidden: !panelVisible,
      content: { mod: "routing" },
    }],
  });
  const m = await loadMod({
    home: ROOT,
    layout: layoutDoc,
    settings: () => ({ zoom }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("/v1/magpie/trace")) {
        if (healOnTraceRefresh) throwStage = false;
        return {
          code: 0,
          stdout: `${JSON.stringify({ object: "trace", seq: 2, totals: { requests: 2, rerouted: 0, errors: 0 }, routes: [{ id: 2, agent: "codex", model: "gpt-5", done: true, status: 200, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] }] })}\n__HM_HTTP_STATUS__:200`,
          stderr: "",
        };
      }
      if (joined.includes("/v1/magpie/quotas")) {
        return { code: 0, stdout: `${JSON.stringify(quotaPayload)}\n__HM_HTTP_STATUS__:200`, stderr: "" };
      }
      if (joined.includes("'models' 'codex'")) {
        return { code: 0, stdout: "  codex/gpt-5  GPT-5  low/high\n", stderr: "" };
      }
      if (joined.includes("'codex'")) {
        return { code: 0, stdout: "  Codex  gpt-5  ·  effort high\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const stageEnts = [];
  let rootRedraws = 0;
  let entRedraws = 0;
  let released = 0;
  let focusReleased = 0;
  m.cx.focus_handle = () => ({
    calls: 0,
    focused: false,
    focus() { this.calls += 1; this.focused = true; },
    is_focused() { return this.focused; },
    release() { focusReleased += 1; return true; },
  });
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    const ent = {
      view,
      _mounted: false,
      _retainedTree: null,
      set_props(nextProps) {
        view.update?.(nextProps);
        if (this._mounted) this._retainedTree = view.render(m.cx);
      },
      mount() {
        if (!this._mounted) {
          this._mounted = true;
          this._retainedTree = view.render(m.cx);
        }
        return this._retainedTree;
      },
      release() { released += 1; return true; },
    };
    stageEnts.push(ent);
    return ent;
  };
  m.cx.notify = (target) => {
    if (target && stageEnts.includes(target)) {
      entRedraws += 1;
      if (target._mounted) target._retainedTree = target.view.render(m.cx);
    } else {
      rootRedraws += 1;
      m.cx.redraws += 1;
    }
  };
  const renderRoot = (inst) => {
    const rootTree = inst.render(m.cx);
    const st = find(rootTree, "stage");
    if (st && st.__node.kids.includes(inst._stageEntity)) inst._stageEntity.mount();
    else if (inst._stageEntity) inst._stageEntity._mounted = false;
    return rootTree;
  };

  const o = m.make({ loaded: true, configReady: true, offline: "", size: { width: 336, height: 200 } });
  let scrollReleased = 0;
  o.requestsScroll.release = () => { scrollReleased += 1; return true; };

  o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "custom-gw", color: "#5aa66c" }];
  o.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  o.stageStyle = "stream";
  o.routes.set(1, { id: 1, agent: "custom-gw", model: "gpt-5", done: true, status: 200, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] });
  o.routes.set(2, { id: 2, agent: "codex", model: "gpt-5", done: true, status: 200, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] });
  o.hoveredAcct = "openai";
  o.lastSecTick = Date.now() + 5000;

  const rootTree = renderRoot(o);
  assert.notEqual(find(o._stageEntity._retainedTree, "wire-glow-codex-openai"), null);

  // Dynamic zoom recalculates viewportHeight from raw pixel size without re-firing on_size_change.
  find(rootTree, "routing-main").__node.args.on_size_change({ width: 336, height: 720 }, m.cx);
  assert.equal(o.viewportHeight(), 720);
  zoom = 1.5;
  assert.equal(o.viewportHeight(), 480);
  zoom = 1;

  // A focus over finished history alone earns no frames: the tick repaints
  // nothing and the loop stops instead of spinning at 30 FPS. The retained
  // StageView keeps the lit track renderRoot already painted.
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);
  const rootBefore = rootRedraws, entBefore = entRedraws;
  frameTimer.fn(m.cx);
  assert.equal(entRedraws, entBefore, "a history-only focus repaints nothing on the tick");
  assert.equal(rootRedraws, rootBefore);
  assert.equal(o.needsFrameLoop(), false, "and never earns a frame loop");

  // 1. openAgentMenu clears hover state in retained StageView tree immediately.
  o.hoveredAgent = "codex";
  o.notifyAll(m.cx);
  assert.ok(texts(find(o._stageEntity._retainedTree, "agent-pill-codex")).includes("⋯"));
  await o.openAgentMenu("codex", 0, m.cx);
  assert.equal(texts(find(o._stageEntity._retainedTree, "agent-pill-codex")).includes("⋯"), false);
  o.closeMenus(m.cx);

  // 2. Hiding panel while a completed route's return flight is in-air retires the flight silently,
  //    and re-showing refreshes retained StageView even when render() runs before onIdleHeartbeat.
  o.flights.set(2, {
    id: 2, agent: "codex", color: "#5e95d7", seat: "openai",
    state: "fly", phase: "back", tryIndex: 0, t0: Date.now(), dur: 600, segs: o.backSegs({ agent: "codex", seat: "openai" }),
  });
  o.notifyStage(m.cx);
  assert.notEqual(find(o._stageEntity._retainedTree, "wire-glow-codex-openai"), null);
  panelVisible = false;
  o._visCache.at = 0;
  o.onFrameTick(m.cx);
  assert.equal(o.flights.size, 0, "hidden tick retires finished return flight");
  assert.notEqual(find(o._stageEntity._retainedTree, "wire-glow-codex-openai"), null, "retained StageView is untouched while hidden");
  panelVisible = true;
  o._visCache.at = 0;
  o._lastHiddenProbeAt = 0;
  o.onIdleHeartbeat(m.cx);
  assert.equal(find(o._stageEntity._retainedTree, "wire-glow-codex-openai"), null, "re-showing panel flushes stale flight from retained StageView");

  // 3. fetchQuotas updates discovered providerIcons inside retained StageView.
  assert.equal(find(o._stageEntity._retainedTree, "agent-icon-custom-gw").__node.kids[0].__node.label, "div");
  quotaPayload = { data: [{ provider: "custom-gw", name: "Custom", icon: "openai", windows: [{ name: "5 hours", remaining: 80 }] }] };
  await o.fetchQuotas(m.cx);
  assert.equal(find(o._stageEntity._retainedTree, "agent-icon-custom-gw").__node.kids[0].__node.label, "svg");

  // 4. StageView render exception propagates to root #routing-error-boundary and recovers cleanly.
  const origStageState = o.stageRenderState.bind(o);
  throwStage = true;
  o.stageRenderState = () => {
    if (throwStage) throw new Error("stage boom for alice@example.com");
    return origStageState();
  };
  o.notifyStage(m.cx);
  m.cx.advance(0);
  const errTree = renderRoot(o);
  assert.notEqual(find(errTree, "routing-error-boundary"), null);
  assert.equal(o._stageEntity._mounted, false);
  assert.equal(texts(find(errTree, "error-boundary-message")).join("").includes("alice@example.com"), false);
  throwStage = false;
  find(errTree, "error-boundary-reset").__node.args.on_click({}, m.cx);
  assert.equal(find(renderRoot(o), "routing-error-boundary"), null);
  assert.notEqual(find(o._stageEntity._retainedTree, "agent-pill-codex"), null);

  // Async #error-boundary-retry unlocks even when the synchronous pre-fetch frame re-triggers _stageRenderError.
  throwStage = true;
  o.notifyStage(m.cx);
  m.cx.advance(0);
  const errBeforeRetry = renderRoot(o);
  assert.equal(o._stageEntity._mounted, false);
  healOnTraceRefresh = true;
  const retrySpawnMark = m.cx.spawns.length;
  find(errBeforeRetry, "error-boundary-retry").__node.args.on_click({}, m.cx);
  renderRoot(o);
  m.cx.advance(0);
  assert.notEqual(find(renderRoot(o), "routing-error-boundary"), null);
  assert.equal(o._stageEntity._mounted, false);
  for (const fn of m.cx.spawns.splice(retrySpawnMark)) await fn(m.cx);
  assert.equal(find(renderRoot(o), "routing-error-boundary"), null);
  assert.equal(o._stageEntity._mounted, true);
  assert.notEqual(find(o._stageEntity._retainedTree, "agent-pill-codex"), null);
  healOnTraceRefresh = false;

  // switchTarget() and offline transitions clear _stageRenderError without blocking #offline-retry.
  throwStage = true;
  o.notifyStage(m.cx);
  m.cx.advance(0);
  assert.notEqual(find(renderRoot(o), "routing-error-boundary"), null);
  assert.equal(o._stageEntity._mounted, false);
  throwStage = false;
  o.switchTarget("http://127.0.0.1:4525", m.cx);
  assert.equal(o._stageRenderError, null);
  o.failCount = 3;
  o.offline = "Remote trace error: refused";
  o._stageRenderError = new Error("stale stage error");
  const offTree = renderRoot(o);
  assert.equal(find(offTree, "routing-error-boundary"), null);
  assert.notEqual(find(offTree, "offline-retry"), null);
  assert.equal(o._stageRenderError, null);
  o.offline = "";
  assert.equal(find(renderRoot(o), "routing-error-boundary"), null);

  // update(bare) forwards props to StageView; close() cancels _updateTimer and releases handles.
  o.update({ bare: true }, m.cx);
  assert.equal(o._stageEntity.view.bare, true);
  o.brandStage = "ver";
  const updateTimer = m.cx.timers.find((t) => t.ms === 60000);
  o.close();
  assert.equal(updateTimer.canceled, true);
  assert.equal(o.brandStage, "");
  assert.equal(scrollReleased, 1);
  assert.equal(focusReleased, 1);
  // StageView + StageAnimView + RequestsView, each released exactly once.
  assert.equal(released, 3);
});

test("short viewports keep passive hover cards strictly disjoint from triggers without scroll wrappers and clamp click menus", async () => {
  const m = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const o = m.make({
    loaded: true,
    configReady: true,
    offline: "",
    remote: null,
    size: { width: 336, height: 176 },
    panelHeight: 360,
  });
  o.agents = Array.from({ length: 5 }, (_, i) => ({ id: i === 0 ? "codex" : `claude-${i}`, color: "#5e95d7" }));
  o.accounts = Array.from({ length: 5 }, (_, i) => ({ key: `acct-${i}`, name: `Acct ${i}`, provider: "openai", model: "gpt-5" }));
  o.routes.set(1, { id: 1, agent: "codex", done: true, status: 200, ms: 100, tokens: 10, tries: [{ id: "acct-0", done: true, status: 200 }] });
  const g = o.geometry();

  const assertDisjoint = (card, trigTop, trigBottom, label) => {
    const top = card.__node.args.top;
    const maxH = card.__node.args.max_h;
    assert.ok(Number.isFinite(top) && Number.isFinite(maxH) && top >= 34 && top + maxH <= 360, `${label} stays in panel (${top}..${top + maxH})`);
    assert.ok(top + maxH <= trigTop - 4 || top >= trigBottom + 4,
      `${label} [${top}, ${top + maxH}] must not overlap trigger [${trigTop - 4}, ${trigBottom + 4}]`);
  };

  // 1. Quota hover card flips above collapsed #quota-panel [56 + g.H, g.H + 114] with no #quota-hover-body scroll wrapper.
  o.quotas = {
    codex: {
      name: "Codex",
      accounts: [1, 2, 3, 4].map((i) => ({ key: `k${i}`, user: `u${i}@ex.com`, windows: [{ name: "5 hours", remaining: 80 }] })),
    },
  };
  o.quotaOpen = false;
  o.hoveredQuotaProv = "codex";
  let tree = o.render(m.cx);
  const qCard = find(tree, "quota-hover-card");
  assertDisjoint(qCard, 56 + g.H, g.H + 114, "quota-hover-card");
  assert.equal(find(qCard, "quota-hover-body"), null, "passive quota-hover-card has no unreachable scroll container");
  o.hoveredQuotaProv = null;

  // 2. Stage pill hover cards never overlap top-row (row 0) or bottom-row (row 4) pills.
  for (const idx of [0, 4]) {
    const bAcct = g.acct(idx);
    o.hoveredAcct = `acct-${idx}`;
    o.hoveredAgent = null;
    assertDisjoint(find(o.render(m.cx), "acct-hover-card"), 42 + bAcct.cy - 13, 42 + bAcct.cy + 13, `acct-hover-card row ${idx}`);

    const bAgent = g.agent(idx);
    o.hoveredAcct = null;
    o.hoveredAgent = o.agents[idx].id;
    assertDisjoint(find(o.render(m.cx), "agent-hover-card"), 42 + bAgent.cy - 13, 42 + bAgent.cy + 13, `agent-hover-card row ${idx}`);
  }
  o.hoveredAgent = null;

  // 3. Click menus clamp height, deduct error line height, mark items flex_none, and dismiss only on Escape.
  o.gateways = [{ id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" }, ...Array.from({ length: 8 }, (_, i) => ({ id: `remote-p${i}`, kind: "remote", remote: `p${i}`, baseUrl: "http://127.0.0.1:3425" }))];
  o.gatewayMenuOpen = true;
  tree = o.render(m.cx);
  assert.ok(find(tree, "gateway-menu-list").__node.methods.has("overflow_y_scroll"));
  assert.ok(find(tree, "pick-gateway-remote-p0").__node.methods.has("flex_none"));
  find(tree, "gateway-menu-popover").__node.args.on_key_down({ keystroke: "escape" }, m.cx);
  assert.equal(o.gatewayMenuOpen, false);

  o.agentMenu = {
    agent: "codex", cliAgent: "codex", rowIndex: 3, gen: 1, loading: false, busy: "", error: "switch failed",
    currentModel: "m1", currentEffort: "medium",
    models: Array.from({ length: 8 }, (_, i) => ({ id: `m${i}` })),
  };
  tree = o.render(m.cx);
  const agentPop = find(tree, "agent-menu-popover");
  const modelsList = find(agentPop, "agent-models-list");
  assert.ok(modelsList.__node.args.max_h >= 48 && modelsList.__node.args.max_h < 160);
  assert.equal(modelsList.__node.args.min_h, 0);
  assert.equal(modelsList.__node.args.flex_shrink, 1);
  assert.ok(find(agentPop, "pick-model-m0").__node.methods.has("flex_none"));
  agentPop.__node.args.on_key_down({ key: "Escape" }, m.cx);
  assert.equal(o.agentMenu, null);
});

test("expanded request detail Copy button guards clipboard failures and clears state on switchTarget", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", size: { width: 340, height: 600 } });
  o.routes.set(42, {
    id: 42,
    agent: "codex",
    model: "gpt-5",
    done: true,
    status: 200,
    ms: 850,
    ttft: 120,
    in: 1000,
    out: 200,
    tokens: 1200,
    conv: "conv-secret-123",
    time: "2026-12-05T08:00:00Z",
    prompt: { tokens: 1000, window: 10000, turns: 2, parts: [] },
    tries: [{ id: "openai", name: "OpenAI", who: "alice@example.com", done: true, status: 200, ms: 850 }],
  });
  o.expandedRouteId = 42;
  o.masked = true;

  // Throwing write_to_clipboard never sets false-positive Copied state.
  const origWrite = m.cx.write_to_clipboard;
  m.cx.write_to_clipboard = () => { throw new Error("clipboard denied"); };
  find(o.render(m.cx), "detail-copy-42").__node.args.on_click({}, m.cx);
  assert.equal(o._copiedRouteId, null);
  assert.equal(texts(find(o.render(m.cx), "detail-copy-42")).join(""), "Copy");
  m.cx.write_to_clipboard = origWrite;

  find(o.render(m.cx), "detail-copy-42").__node.args.on_click({}, m.cx);
  assert.match(m.cx.clipboard, /Codex ->/);
  assert.match(m.cx.clipboard, /Source: conv$/m);
  assert.equal(m.cx.clipboard.includes("conv-secret-123"), false);
  assert.equal(m.cx.clipboard.includes("alice@example.com"), false);
  assert.equal(texts(find(o.render(m.cx), "detail-copy-42")).join(""), "Copied");

  m.cx.advance(1500);
  assert.equal(texts(find(o.render(m.cx), "detail-copy-42")).join(""), "Copy");

  o.masked = false;
  find(o.render(m.cx), "detail-copy-42").__node.args.on_click({}, m.cx);
  assert.match(m.cx.clipboard, /conv-secret-123/);
  o.switchTarget("http://127.0.0.1:3425", m.cx);
  assert.equal(o._copiedRouteId, null);
  assert.equal(o._copiedTimer, null);
});

test("remote loopback gateway unlocks Magpie CLI agent/profile controls (including pig and 2-column models) while keeping GUI/daemon actions local-only", async () => {
  const execCalls = [];
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "windows" }),
    exec: async (cmd, args = [], opts = {}) => {
      execCalls.push({ cmd, args, opts });
      const raw = args.join(" ");
      if (raw.includes("'models' 'pig'")) {
        return {
          code: 0,
          stdout: [
            "  Pig",
            "  gugugaga/deepseek-v4.1-flash                   low/high/max",
            "  gugugaga/reasoning-pro                         off/low/high/ultra",
            "  bailian/qwen-coder             Qwen Coder      Low/Medium/High/extra_high",
            "  openai/gpt-4o                  GPT-4o          text/vision",
            "  openai/gpt-4o-mini             text/vision",
          ].join("\n"),
          stderr: "",
        };
      }
      if (raw.includes("'pig'")) {
        return { code: 0, stdout: "  Pig  gugugaga/deepseek-v4.1-flash  ·  effort high  ~/.pig/agent/settings.json\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({
    loaded: true,
    configReady: true,
    offline: "",
    remote: "columbus",
    remoteLabel: "columbus · 127.0.0.1:3425",
    baseUrl: "http://127.0.0.1:3425",
    size: { width: 340, height: 600 },
  });
  o.agents = [
    { id: "pig", color: "#5aa66c" },
    { id: "kimi-code", color: "#2e9fc9" },
    { id: "grok-build", color: "#d97757" },
    { id: "factory", color: "#858ad7" },
  ];
  assert.equal(o.cliControlState().targetOk, true);
  assert.equal(o.cliControlState().writable, true);

  // Right-click on pig pill dispatches remote CLI and parses 2-column id + efforts without mistaking efforts for label.
  const tree = o.render(m.cx);
  assert.equal(find(tree, "open-magpie").__node.args.on_click, undefined, "#open-magpie stays non-clickable on remote host");
  assert.equal(find(tree, "open-magpie").__node.args.tooltip, "columbus · 127.0.0.1:3425");
  const beforeRightClick = m.cx.spawns.length;
  find(tree, "agent-pill-pig").__node.args.on_mouse_down({}, m.cx);
  for (const fn of m.cx.spawns.splice(beforeRightClick)) await fn(m.cx);
  assert.ok(execCalls.some((c) => c.opts?.on === "columbus" && c.args.join(" ").includes("'models' 'pig'")));
  assert.deepEqual(o.agentMenu.models, [
    { id: "gugugaga/deepseek-v4.1-flash", label: "deepseek-v4.1-flash", efforts: ["low", "high", "max"] },
    { id: "gugugaga/reasoning-pro", label: "reasoning-pro", efforts: ["off", "low", "high", "ultra"] },
    { id: "bailian/qwen-coder", label: "Qwen Coder", efforts: ["low", "medium", "high", "extra_high"] },
    { id: "openai/gpt-4o", label: "GPT-4o  text/vision", efforts: [] },
    { id: "openai/gpt-4o-mini", label: "text/vision", efforts: [] },
  ]);
  assert.notEqual(find(o.render(m.cx), "effort-max"), null);

  // factory alias -> droid, kimi-code, and grok-build all get right-click handlers.
  for (const id of ["kimi-code", "grok-build", "factory"]) {
    assert.equal(typeof find(tree, `agent-pill-${id}`).__node.args.on_mouse_down, "function", `${id} enables CLI quick-switch`);
  }
  await o.openAgentMenu("factory", 3, m.cx);
  assert.equal(o.agentMenu.cliAgent, "droid");
  o.closeMenus(m.cx);

  // Local-only GUI/tray actions stay blocked on remote loopback even from Windows host.
  const callsBeforeLocalOnly = execCalls.length;
  await o.openMagpiePanel(m.cx);
  o.offline = "Remote trace error: connection refused";
  o.failCount = 3;
  assert.equal(o.hasRecoverableFault({ local: true }), false);
  assert.equal(find(o.render(m.cx), "start-magpie"), null);
  assert.equal(await o.startMagpie(m.cx), false);
  assert.equal(execCalls.length, callsBeforeLocalOnly, "openMagpiePanel/startMagpie never execute on remote host");

  // Non-loopback remote baseUrl remains read-only with host-specific reason.
  o.offline = "";
  o.remote = "box";
  o.baseUrl = "http://10.0.0.5:3425";
  const boxCtrl = o.cliControlState();
  assert.equal(boxCtrl.targetOk, false);
  assert.equal(boxCtrl.writable, false);
  assert.equal(boxCtrl.reason, "CLI controls target box http://127.0.0.1:3425 only");
});

test("StageView owner timer, remote profile tooltip, tight hover bounds, steady icons, and close() safety", async () => {
  let panelHidden = false, holdQuotas = null, holdLatest = null, holdTrace = null, quotaPayload = { data: [] }, entRedraws = 0;
  const stageEnts = [], afterCalls = [];
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: panelHidden, content: { mod: "routing" } }] }),
    exec: async (_cmd, args = []) => {
      const s = (args || []).join(" ");
      if (holdLatest && s.includes("/releases/latest")) { holdLatest.entered.resolve(); await holdLatest.gate.promise; }
      if (holdTrace && s.includes("/v1/magpie/trace")) { holdTrace.entered.resolve(); await holdTrace.gate.promise; }
      if (!s.includes("/v1/magpie/quotas")) return { code: 0, stdout: "", stderr: "" };
      if (holdQuotas) await holdQuotas.promise;
      return { code: 0, stdout: `${JSON.stringify(quotaPayload)}\n__HM_HTTP_STATUS__:200`, stderr: "" };
    },
  });
  const origAfter = m.cx.timer.after;
  const recordAfter = (ms, fn, opts) => (afterCalls.push({ ms, fn, opts }), origAfter(ms, fn, opts));
  m.cx.timer.after = recordAfter;
  m.cx.new = (Cls, p0) => {
    const view = new Cls(p0); view.init?.(p0, m.cx);
    const ent = { view, set_propsCalls: 0, set_props(p) { this.set_propsCalls += 1; view.update?.(p); }, release: () => true };
    return (stageEnts.push(ent), ent);
  };
  m.cx.notify = (target) => { if (target && stageEnts.includes(target)) entRedraws += 1; else m.cx.redraws += 1; };
  const o = m.make({ loaded: true, configReady: true, offline: "", remote: "mac-studio", remoteLabel: "mac-studio · 127.0.0.1:3425", baseUrl: "http://127.0.0.1:3425", gateways: [{ id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" }, { id: "remote-mac", kind: "remote", remote: "mac-studio", baseUrl: "http://127.0.0.1:3425" }], activeGatewayId: "remote-mac", size: { width: 336, height: 176 } });
  const tree = o.render(m.cx);
  assert.equal(find(tree, "gateway-toggle").__node.args.tooltip, "mac-studio · 127.0.0.1:3425 · Switch gateway");
  assert.deepEqual(texts(find(tree, "gateway-toggle-label")), ["mac-studio"]);
  Object.assign(o, { gateways: [{ id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" }, ...Array.from({ length: 6 }, (_, i) => ({ id: `remote-p${i}`, kind: "remote", remote: `p${i}`, baseUrl: "http://127.0.0.1:3425" }))], gatewayMenuOpen: true });
  const pList = find(o.render(m.cx), "gateway-menu-list").__node;
  assert.ok(pList.methods.has("overflow_y_scroll") && pList.args.max_h === 220 && pList.args.flex_shrink === 1);
  o.gatewayMenuOpen = false;

  const origStageState = o.stageRenderState.bind(o);
  o.stageRenderState = () => { throw new Error("stage boom"); };
  afterCalls.length = 0;
  o._stageEntity.view.render(m.cx);
  assert.equal(afterCalls.at(-1)?.opts?.owner, o);
  o._stageRenderError = null;
  m.cx.timer.after = () => { throw new Error("phase error"); };
  assert.doesNotThrow(() => o._stageEntity.view.render(m.cx));
  Object.assign(o, { stageRenderState: origStageState, _stageRenderError: null, _stageDirtyOnShow: true });
  o.render(m.cx);
  assert.equal(o._stageDirtyOnShow, true);
  m.cx.timer.after = recordAfter;
  const beforeUpd = entRedraws;
  o.update({ bare: true }, m.cx);
  assert.ok(o._stageEntity.set_propsCalls === 1 && entRedraws === beforeUpd);
  o._stageEntity.set_props = () => { throw new Error("released"); };
  o.update({ bare: false }, m.cx);
  // A failed prop sync falls back to notifyStage(), which repaints both stage children.
  assert.equal(entRedraws, beforeUpd + 2);

  o.agents = [1, 2, 3, 4].map((i) => ({ id: `codex-${i}`, color: "#5e95d7" }));
  o.accounts = [0, 1, 2, 3, 4].map((i) => ({ key: `acct-${i}`, name: `Acct ${i}`, provider: "openai", model: "gpt-5" }));
  Object.assign(o, { panelHeight: 220, hoveredAcct: "acct-0" });
  const row0Card = find(o.render(m.cx), "acct-hover-card").__node.args;
  assert.ok(row0Card.top === 42 + o.geometry().acct(0).cy + 13 + 6 && row0Card.max_h >= 110 && row0Card.top + row0Card.max_h <= 220);
  Object.assign(o, { hoveredAcct: null, accounts: [{ key: "acct-0", name: "Acct 0", provider: "openai", model: "gpt-5" }], agents: [1, 2, 3].map((i) => ({ id: `codex-${i}`, color: "#5e95d7" })), quotas: { codex: { name: "Codex", accounts: [{ key: "k1", user: "u@ex.com", windows: [{ name: "5 hours", remaining: 80 }] }] } }, hoveredQuotaProv: "codex" });
  const qCard = find(o.render(m.cx), "quota-hover-card").__node;
  assert.ok(qCard.args.top >= 34 && qCard.args.max_h >= 48 && qCard.args.top + qCard.args.max_h <= 56 + o.geometry().H - 4 && qCard.kids.some((k) => k?.__node?.methods?.has("flex_none")));
  o.panelHeight = 80;
  assert.equal(find(o.render(m.cx), "quota-hover-card"), null);
  Object.assign(o, { hoveredQuotaProv: null, hoveredAcct: "acct-0" });
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null);
  Object.assign(o, { hoveredAcct: null, panelHeight: 140, agentMenu: { agent: "codex-1", cliAgent: "codex", rowIndex: 0, gen: 1, loading: false, busy: "", error: "", currentModel: "m0", models: [{ id: "m0" }] } });
  const aPop = find(o.render(m.cx), "agent-menu-popover").__node.args;
  assert.ok(aPop.top + aPop.max_h <= 140);
  o.agentMenu = null;

  o.providerIcons.set("custom-gw", "openai");
  const ver0 = o.providerIcons._hmVer;
  o.providerIcons.set("custom-gw", "openai");
  assert.equal(o.providerIcons._hmVer, ver0);
  quotaPayload = { data: [{ provider: "new-prov", name: "New", icon: "anthropic", windows: [{ name: "5 hours", remaining: 70 }] }] };
  const entBeforeIcon = entRedraws;
  await o.fetchQuotas(m.cx);
  await o.fetchQuotas(m.cx);
  // The first fetchQuotas notifies both stage children plus RequestsView: 3.
  assert.equal(entRedraws, entBeforeIcon + 3);

  const unhandled = [], onRej = (e) => unhandled.push(e);
  process.on("unhandledRejection", onRej);
  try {
    let initClosed = false, recClosed = false, sleepClosed = false, oClosed = false;
    const oInit = m.make({ offline: "" }), recSpawns = [], oRec = m.make({ configReady: true, offline: "err", failCount: 1 });
    holdLatest = { entered: deferred(), gate: deferred() };
    await oInit.initTarget({ ...m.cx, notify: () => { if (initClosed) throw new Error("closed cx"); } });
    await holdLatest.entered.promise; initClosed = true; oInit.close(); holdLatest.gate.resolve(); holdLatest = null;
    holdTrace = { entered: deferred(), gate: deferred() };
    const recCx = { ...m.cx, spawn: (fn) => recSpawns.push(fn(recCx)), notify: () => { if (recClosed) throw new Error("closed cx"); } };
    oRec.recoverFromRenderError(recCx);
    await holdTrace.entered.promise; recClosed = true; oRec.close(); holdTrace.gate.resolve(); holdTrace = null;
    await Promise.all(recSpawns);
    const sleepEntered = deferred(), sleepGate = deferred(), oSleep = m.make({ loaded: true, configReady: true, offline: "" });
    const tailQ = oSleep.fetchQuotas({ sleep: () => (sleepEntered.resolve(), sleepGate.promise), notify: () => { if (sleepClosed) throw new Error("closed cx"); } });
    await sleepEntered.promise; sleepClosed = true; oSleep.close(); sleepGate.reject(new Error("sleep canceled on close"));
    await tailQ;
    assert.ok(oSleep.quotaInFlight === null && oSleep.quotaBusy === false);
    o.stopFrameTimer();
    panelHidden = true;
    Object.assign(o, { alertsEnabled: false, _visCache: { at: 0, winVisible: null, panelVisible: null } });
    const pollP = o.poll(m.cx), quotaP = o.pollQuota(m.cx);
    await Promise.resolve();
    holdQuotas = deferred();
    const inFlightQ = o.fetchQuotas({ ...m.cx, notify: () => { if (oClosed) throw new Error("closed cx"); } });
    oClosed = true; o.close();
    holdQuotas.resolve();
    await Promise.all([pollP, quotaP, inFlightQ]);
    await flushMicrotasks(16);
    assert.ok(unhandled.length === 0 && o.requestsScroll === null && o._menuFocus === null);
    assert.doesNotThrow(() => o.render(m.cx));
  } finally {
    process.off("unhandledRejection", onRej);
  }
});

test("unhydrated gateway switch during initial config read preserves disk/backup gateways and preferences", async () => {
  // 1. Oracle counterexample probe: valid multi-gateway config.json + stageStyle="stream" + backgroundPolling="quota"
  //    called with selectGateway("local") while initial initTarget readTextFile is hung.
  const hydHome = tmpdir("gw-unhydrated-cfg");
  const hydCfg = path.join(hydHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(hydCfg), { recursive: true });
  fs.writeFileSync(hydCfg, JSON.stringify({
    activeGateway: "r1",
    stageStyle: "stream",
    backgroundPolling: "quota",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "r1", kind: "remote", remote: "columbus" },
      { id: "u1", kind: "url", name: "LAN", baseUrl: "http://10.0.0.8:3425" },
    ],
  }, null, 2));
  const read1Entered = deferred(), read1Gate = deferred();
  let reads = 0;
  const mHyd = await loadMod({
    home: hydHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
  });
  const baseRead = mHyd.env.readTextFile;
  mHyd.env.readTextFile = async (p) => {
    if (path.resolve(p) === path.resolve(hydCfg) && ++reads === 1) {
      read1Entered.resolve();
      const raw = fs.readFileSync(p, "utf8");
      await read1Gate.promise;
      return raw;
    }
    return baseRead(p);
  };
  const oHyd = mHyd.make({ offline: "", pollPaused: true });
  try {
    const bootP = mHyd.cx.spawns.shift()(mHyd.cx);
    await read1Entered.promise;
    await oHyd.selectGateway("local", mHyd.cx);
    read1Gate.resolve();
    await bootP;
    assert.equal(oHyd.activeGatewayId, "local");
    assert.deepEqual(oHyd.gateways.map((g) => g.id), ["local", "r1", "u1"], "memory retains all 3 gateways");
    assert.equal(oHyd.stageStyle, "stream", "restores stageStyle='stream' from disk");
    assert.equal(oHyd.backgroundPolling, "quota", "restores backgroundPolling='quota' from disk");
    const savedCfg = JSON.parse(fs.readFileSync(hydCfg, "utf8"));
    assert.equal(savedCfg.activeGateway, "local");
    assert.deepEqual(savedCfg.gateways.map((g) => g.id), ["local", "r1", "u1"], "disk retains all 3 gateways");
    assert.equal(savedCfg.stageStyle, "stream");
    assert.equal(savedCfg.backgroundPolling, "quota");
    const savedBackup = JSON.parse(mHyd.store.getItem("routing.gateways"));
    assert.equal(savedBackup.activeGateway, "local");
    assert.deepEqual(savedBackup.gateways.map((g) => g.id), ["r1", "u1"], "localStorage retains custom gateways");
  } finally {
    oHyd.close();
  }

  // 2. Missing config.json + localStorage backup: early selectGateway("local") + manual cycleStageStyle preserves backup gateways.
  const bakHome = tmpdir("gw-unhydrated-bak");
  const bakCfg = path.join(bakHome, "mods/routing/config.json");
  const missEntered = deferred(), missGate = deferred();
  let missReads = 0;
  const mBak = await loadMod({
    home: bakHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
  });
  mBak.store.setItem("routing.gateways", JSON.stringify({
    activeGateway: "r1",
    gateways: [{ id: "r1", kind: "remote", remote: "columbus" }, { id: "u1", kind: "url", baseUrl: "http://10.0.0.8:3425" }],
  }));
  const baseBakRead = mBak.env.readTextFile;
  mBak.env.readTextFile = async (p) => {
    if (path.resolve(p) === path.resolve(bakCfg) && ++missReads === 1) {
      missEntered.resolve();
      await missGate.promise;
    }
    return baseBakRead(p);
  };
  const oBak = mBak.make({ offline: "", pollPaused: true });
  try {
    const bootBakP = mBak.cx.spawns.shift()(mBak.cx);
    await missEntered.promise;
    oBak.cycleStageStyle(mBak.cx);
    await oBak.selectGateway("local", mBak.cx);
    missGate.resolve();
    await bootBakP;
    assert.equal(oBak.stageStyle, "stream", "manual cycleStageStyle remains untouched");
    assert.deepEqual(oBak.gateways.map((g) => g.id), ["local", "r1", "u1"], "hydrates missing disk from localStorage backup");
    assert.deepEqual(JSON.parse(mBak.store.getItem("routing.gateways")).gateways.map((g) => g.id), ["r1", "u1"]);
  } finally {
    oBak.close();
  }

  // 3. Unhydrated add + delete + active-target dedup retains active memory id and filters deleted id.
  const dedupHome = tmpdir("gw-unhydrated-dedup");
  const dedupCfg = path.join(dedupHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(dedupCfg), { recursive: true });
  fs.writeFileSync(dedupCfg, JSON.stringify({
    activeGateway: "r-keep",
    gateways: [
      { id: "r-col", kind: "remote", name: "Prod", remote: "columbus" },
      { id: "remote-temp", kind: "remote", remote: "temp" },
      { id: "r-keep", kind: "remote", remote: "mac-studio" },
    ],
  }));
  const dEntered = deferred(), dGate = deferred();
  const mDedup = await loadMod({ home: dedupHome, exec: async () => ({ code: 0, stdout: "{}" }) });
  const baseDedupRead = mDedup.env.readTextFile;
  mDedup.env.readTextFile = async (p) => {
    if (path.resolve(p) === path.resolve(dedupCfg)) { dEntered.resolve(); await dGate.promise; }
    return baseDedupRead(p);
  };
  const oDedup = mDedup.make({ offline: "", pollPaused: true });
  try {
    const bootDedupP = mDedup.cx.spawns.shift()(mDedup.cx);
    await dEntered.promise;
    const p1 = oDedup.quickAddMachine("temp", mDedup.cx);
    const p2 = oDedup.deleteGateway("remote-temp", mDedup.cx);
    const p3 = oDedup.quickAddMachine("columbus", mDedup.cx);
    dGate.resolve();
    await Promise.all([bootDedupP, p1, p2, p3]);
    assert.equal(oDedup.activeGatewayId, "remote-columbus", "keeps active memory gateway id");
    assert.deepEqual(oDedup.gateways.map((g) => g.id), ["local", "remote-columbus", "r-keep"], "dedups columbus and drops deleted remote-temp");
    assert.equal(oDedup.gateways[1].name, "Prod", "merges custom name from seed");
  } finally {
    oDedup.close();
  }

  // 4. Tombstone symmetry: deleting temp filters custom-id seed r-temp by endpoint, while add->delete->re-add columbus survives without orphan activeGateway.
  const tombHome = tmpdir("gw-unhydrated-tomb");
  const tombCfg = path.join(tombHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(tombCfg), { recursive: true });
  fs.writeFileSync(tombCfg, JSON.stringify({
    activeGateway: "r-keep",
    gateways: [
      { id: "r-temp", kind: "remote", remote: "temp" },
      { id: "r-keep", kind: "remote", remote: "mac-studio" },
    ],
  }));
  const tEntered = deferred(), tGate = deferred();
  const mTomb = await loadMod({ home: tombHome, exec: async () => ({ code: 0, stdout: "{}" }) });
  const baseTombRead = mTomb.env.readTextFile;
  mTomb.env.readTextFile = async (p) => {
    if (path.resolve(p) === path.resolve(tombCfg)) { tEntered.resolve(); await tGate.promise; }
    return baseTombRead(p);
  };
  const oTomb = mTomb.make({ offline: "", pollPaused: true });
  try {
    const bootTombP = mTomb.cx.spawns.shift()(mTomb.cx);
    await tEntered.promise;
    const t1 = oTomb.quickAddMachine("temp", mTomb.cx);
    const t2 = oTomb.deleteGateway("remote-temp", mTomb.cx);
    const t3 = oTomb.quickAddMachine("columbus", mTomb.cx);
    const t4 = oTomb.deleteGateway("remote-columbus", mTomb.cx);
    const t5 = oTomb.quickAddMachine("columbus", mTomb.cx);
    tGate.resolve();
    await Promise.all([bootTombP, t1, t2, t3, t4, t5]);
    assert.equal(oTomb.activeGatewayId, "remote-columbus");
    assert.deepEqual(oTomb.gateways.map((g) => g.id), ["local", "r-keep", "remote-columbus"], "tombstone drops r-temp by endpoint and preserves re-added columbus");
    const tombDisk = JSON.parse(fs.readFileSync(tombCfg, "utf8"));
    assert.equal(tombDisk.activeGateway, "remote-columbus");
    assert.deepEqual(tombDisk.gateways.map((g) => g.id), ["local", "r-keep", "remote-columbus"]);
    assert.equal(oTomb._inspectDiskConfigSnapshot(mTomb.store.getItem("routing.gateways")).norm.invalidTarget, false);
  } finally {
    oTomb.close();
  }
});

test("v0.15.0 audit regressions: config normalization, redaction boundaries, switch poll isolation, menu stability, and persistence UX", async () => {
  // P0 #1: Empty string `remote: ""` remains backward-compatible for non-remote configs, while `kind: "remote"` and non-string/empty baseUrl still fail closed.
  let normZoom = 1;
  const mNorm = await loadMod({ settings: () => ({ zoom: normZoom }), exec: async () => ({ code: 0, stdout: "{}" }) });
  const oNorm = mNorm.make();
  try {
    for (const [label, cfg, expId, expUrl] of [
      ["legacy-empty-remote", { remote: "" }, "local", "http://127.0.0.1:3425"],
      ["legacy-blank-remote", { remote: "   " }, "local", "http://127.0.0.1:3425"],
      ["legacy-empty-remote-url", { remote: "", baseUrl: "http://10.0.0.5:3425" }, "url-10.0.0.5-3425", "http://10.0.0.5:3425"],
      ["item-url-empty-remote", { activeGateway: "u1", gateways: [{ id: "u1", kind: "url", remote: "", baseUrl: "http://10.0.0.5:3425" }] }, "u1", "http://10.0.0.5:3425"],
      ["item-untyped-empty-remote", { gateways: [{ id: "u2", remote: "", baseUrl: "http://10.0.0.6:3425" }], baseUrl: "http://10.0.0.6:3425" }, "u2", "http://10.0.0.6:3425"],
      ["item-local-empty-remote", { activeGateway: "local", gateways: [{ id: "local", kind: "local", remote: "" }] }, "local", "http://127.0.0.1:3425"],
    ]) {
      const snap = oNorm._inspectDiskConfigSnapshot(JSON.stringify(cfg));
      assert.equal(snap.corrupt, false, `${label}: accepted`);
      assert.equal(snap.norm.activeGatewayId, expId, `${label}: activeGatewayId`);
      assert.equal(snap.norm.active.baseUrl, expUrl, `${label}: baseUrl`);
    }
    for (const [label, badCfg] of [
      ["explicit-remote-empty", { activeGateway: "r1", gateways: [{ id: "r1", kind: "remote", remote: "" }] }],
      ["remote-non-string", { remote: [] }],
      ["empty-baseurl", { baseUrl: "" }],
    ]) {
      assert.equal(oNorm._inspectDiskConfigSnapshot(JSON.stringify(badCfg)).corrupt, true, `${label}: fails closed`);
    }

    // P0 #2: #gateway-config-warning copy matches intentional non-destructive Localhost session recovery.
    oNorm.configError = true;
    oNorm.gatewayMenuOpen = true;
    const warnTree = oNorm.render(mNorm.cx);
    assert.match(texts(find(warnTree, "gateway-config-warning")).join(" "), /session/i);
    assert.match(texts(find(warnTree, "gateway-config-warning")).join(" "), /back up & repair/i);

    // P1 #7: Normal/tall viewport has single scroll container (#gateway-menu-list only, outer overflow_hidden), short viewport swaps to outer overflow_y_scroll + overflow_x_hidden.
    oNorm.configError = false;
    oNorm.panelHeight = 600;
    oNorm.gateways.push({ id: "remote-a", kind: "remote", name: "", remote: "box-a", baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: false });
    oNorm.openAddGatewayForm(mNorm.cx);
    const tallTree = oNorm.render(mNorm.cx);
    const tallPop = find(tallTree, "gateway-menu-popover");
    const tallList = find(tallTree, "gateway-menu-list");
    assert.ok(tallPop.__node.methods.has("overflow_hidden"), "tall popover keeps outer overflow_hidden");
    assert.equal(tallPop.__node.methods.has("overflow_y_scroll"), false, "no nested double scroll on tall popover");
    assert.ok(tallList && tallList.__node.methods.has("overflow_y_scroll"), "tall list keeps overflow_y_scroll");

    oNorm.panelHeight = 220;
    const shortTree = oNorm.render(mNorm.cx);
    const shortPop = find(shortTree, "gateway-menu-popover");
    assert.equal(shortPop.__node.methods.has("overflow_y_scroll"), true);
    assert.equal(shortPop.__node.methods.has("overflow_x_hidden"), true);
    assert.equal(find(shortTree, "gateway-menu-list"), null);
    oNorm.closeMenus(mNorm.cx);

    // P1 #10: Offline #routing-main on_size_change never pollutes this.size.width while geometry().W reflects raw width / zoom.
    normZoom = 1.25;
    oNorm.offline = "Offline";
    oNorm.size = { width: 336, height: 200 };
    find(oNorm.render(mNorm.cx), "routing-main").__node.args.on_size_change({ width: 300, height: 500 }, mNorm.cx);
    assert.equal(oNorm.size.width, 336, "offline resize leaves this.size.width unpolluted");
    assert.equal(oNorm.geometry().W, 240, "offline geometry().W still tracks _rawPanelWidth / zoom");
    normZoom = 1;
    oNorm.offline = "";

    // P1 #6: InputState change only notifies root view when clearing non-empty addGatewayError.
    oNorm.gatewayMenuOpen = true;
    oNorm.openAddGatewayForm(mNorm.cx);
    oNorm.addGatewayError = "";
    const redrawBeforeClean = mNorm.cx.redraws;
    oNorm._gwHostInput.set_value("col", mNorm.cx);
    oNorm._gwHostInput.set_value("columbus", mNorm.cx);
    assert.equal(mNorm.cx.redraws, redrawBeforeClean, "typing with empty addGatewayError emits 0 redraws");
    oNorm.addGatewayError = "Validation error";
    oNorm._gwHostInput.set_value("columbus-2", mNorm.cx);
    assert.equal(oNorm.addGatewayError, "", "typing clears addGatewayError");
    assert.equal(mNorm.cx.redraws, redrawBeforeClean + 1, "clearing addGatewayError emits 1 redraw");
    oNorm._gwHostInput.set_value("columbus-3", mNorm.cx);
    assert.equal(mNorm.cx.redraws, redrawBeforeClean + 1, "subsequent typing emits 0 redraws");

    // P2 #14 & P2 #12: validateHerdrHost rejects all IPv4 addresses; submitAddGateway guards against !addGatewayOpen.
    for (const badIp of ["10.0.0.5", "192.168.1.1", "0.0.0.0", "127.0.0.1"]) {
      oNorm.addGatewayOpen = true;
      oNorm.addGatewayMode = "remote";
      oNorm._gwHostInput.set_value(badIp);
      assert.equal(await oNorm.submitAddGateway(mNorm.cx), false, `rejects IPv4 ${badIp}`);
      assert.equal(oNorm.addGatewayError, "Use Direct URL or Localhost for IP addresses.");
    }
    oNorm.closeMenus(mNorm.cx);
    oNorm._gwHostInput.set_value("ignored-when-closed");
    assert.equal(await oNorm.submitAddGateway(mNorm.cx), false, "submitAddGateway refuses when form is closed");
  } finally {
    oNorm.close();
  }

  // P0 #3: redactDiagnosticText extraHost preserves token boundaries around short hostnames like "ai".
  const mShort = await loadMod({
    exec: async () => ({ code: 7, stdout: "", stderr: "OpenAI failed connecting to ai:443 via https://ai/v1 and 2001:db8::99" }),
  });
  mShort.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oShort = mShort.make({ configReady: true, baseUrl: "https://ai", explicitBaseUrl: true, masked: true });
  const pShort = oShort.poll(mShort.cx);
  await flushMicrotasks(6);
  assert.equal(oShort.offline, "Remote trace error: OpenAI failed connecting to [redacted-host]:443 via [redacted-url] and [redacted-host]");
  oShort.close();
  await pShort;

  // P1 #8: Loopback origin with non-empty path uses unmasked loopback URL in Local diagnostics without pretending to be default Localhost.
  const mLoopPath = await loadMod({ exec: async () => ({ code: 7, stdout: "", stderr: "refused" }) });
  for (const loopUrl of ["http://127.0.0.1:3425/sub", "http://[::1]:4525/api"]) {
    const oLoop = mLoopPath.make({ configReady: true, baseUrl: loopUrl, explicitBaseUrl: true, masked: true, offline: "Connecting to Magpie…", failCount: 0 });
    await oLoop.retryGateway(mLoopPath.cx);
    assert.equal(oLoop.offline, `Magpie gateway unreachable (${loopUrl})`, `${loopUrl}: recognized as loopback origin`);
    assert.equal(oLoop.cliControlState().targetOk, false, `${loopUrl}: non-default path/port never unlocks Localhost CLI`);
    oLoop.close();
  }

  // P0 #5: discoverGateway switching ports keeps #gateway-menu-popover, #add-gateway-form, and typed inputs open.
  const mKeep = await loadMod({
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("gateway.json")) return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4525" }), stderr: "" };
      return { code: 0, stdout: "" };
    },
  });
  const oKeep = mKeep.make({ configReady: true, loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425" });
  oKeep.gatewayMenuOpen = true;
  oKeep.openAddGatewayForm(mKeep.cx);
  oKeep._gwHostInput.set_value("draft-box");
  oKeep._gwNameInput.set_value("Draft Label");
  const movedMenu = await oKeep.discoverGateway({ cx: mKeep.cx });
  assert.equal(movedMenu, true);
  assert.equal(oKeep.baseUrl, "http://127.0.0.1:4525");
  assert.equal(oKeep.gatewayMenuOpen, true, "discoverGateway preserves open gateway menu");
  assert.equal(oKeep.addGatewayOpen, true, "discoverGateway preserves open add form");
  assert.equal(oKeep._gwHostInput.value(), "draft-box", "discoverGateway preserves typed host draft");
  assert.equal(oKeep._gwNameInput.value(), "Draft Label", "discoverGateway preserves typed name draft");
  oKeep.close();

  // P0 #4 & P1 #9: Gateway switch discovers target BEFORE starting trace/quota loops (0 premature :3425 calls, 1 trace + 1 quota on discovered port)
  // AND retires paused poll() by draining _tracePauseWaiters.
  let hiddenBg = false;
  const callsByUrl = [];
  const waitResolvers = [];
  const swHome = tmpdir("gw-switch-clean");
  fs.mkdirSync(path.join(swHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(swHome, "mods/routing/config.json"), JSON.stringify({
    activeGateway: "local",
    gateways: [{ id: "remote-box", kind: "remote", remote: "box" }],
  }));
  const mSw = await loadMod({
    home: swHome,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: hiddenBg, content: { mod: "routing" } }] }),
    exec: async (cmd, args = [], opts = {}) => {
      const j = args.join(" ");
      if (opts?.on === "box" && j.includes("gateway.json")) {
        return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4525" }), stderr: "" };
      }
      if (cmd === "curl") {
        const url = args.at(-1) || "";
        if (!url.includes("github.com")) callsByUrl.push(url);
        if (url.includes("wait=1")) {
          return new Promise((r) => waitResolvers.push(() => r({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" })));
        }
        if (url.includes("/v1/magpie/quotas")) return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
        if (url.includes("/v1/magpie/trace")) return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  mSw.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oSw = mSw.make();
  await oSw.initTarget(mSw.cx);
  oSw._livePolling = true;
  oSw._quotaPolling = false;
  const pollTaskSw = oSw.poll(mSw.cx);
  await flushMicrotasks(6);
  const pollQuotaSw = oSw.pollQuota(mSw.cx);
  await flushMicrotasks(6);
  callsByUrl.length = 0;

  await oSw.selectGateway("remote-box", mSw.cx);
  await flushMicrotasks(10);
  const afterTrace4525 = callsByUrl.filter((u) => u === "http://127.0.0.1:4525/v1/magpie/trace?after=0");
  const afterQuota4525 = callsByUrl.filter((u) => u === "http://127.0.0.1:4525/v1/magpie/quotas");
  const any3425 = callsByUrl.filter((u) => u.includes("127.0.0.1:3425"));
  assert.equal(any3425.length, 0, "0 premature trace/quota requests sent to 127.0.0.1:3425 before remote discovery");
  assert.equal(afterTrace4525.length, 1, "exactly 1 initial trace fetch on discovered 4525");
  assert.equal(afterQuota4525.length, 1, "exactly 1 initial quota fetch on discovered 4525");

  // P1 #9: Switch while poll() is paused in _tracePauseWaiters drains _tracePauseWaiters and exits old loop immediately.
  hiddenBg = true;
  oSw.backgroundPolling = "off";
  const pausedPoll = oSw.poll(mSw.cx);
  await flushMicrotasks(4);
  assert.equal(oSw.pollPaused, true);
  assert.equal(oSw._tracePauseWaiters.size, 1);
  oSw.activateGatewayTarget(oSw.gateways[0], mSw.cx);
  assert.equal(oSw._tracePauseWaiters.size, 0, "activateGatewayTarget drains parked _tracePauseWaiters");
  await pausedPoll;
  oSw.close();
  while (waitResolvers.length) waitResolvers.shift()();
  await Promise.allSettled([pollTaskSw, pollQuotaSw]);

  // P1 #11: loadHcMachines single-flight deduplication + TTL cache + #open-add-gateway anchored above quick-add chips.
  let hcCalls = 0;
  const hcGate = deferred();
  const mHc = await loadMod({
    hc: async () => {
      hcCalls += 1;
      await hcGate.promise;
      return { code: 0, stdout: JSON.stringify({ machines: [{ name: "alpha" }, { name: "beta" }] }), stderr: "" };
    },
  });
  const oHc = mHc.make({ configReady: true });
  mHc.cx.spawns.length = 0;
  oHc.toggleGatewayMenu(mHc.cx);
  const pHc1 = mHc.cx.spawns.shift()(mHc.cx);
  oHc.toggleGatewayMenu(mHc.cx);
  oHc.toggleGatewayMenu(mHc.cx);
  const pHc2 = mHc.cx.spawns.shift()(mHc.cx);
  assert.equal(hcCalls, 1, "concurrent menu opens coalesce into 1 hc machine ls call");
  hcGate.resolve();
  await Promise.all([pHc1, pHc2]);
  oHc.toggleGatewayMenu(mHc.cx);
  oHc.toggleGatewayMenu(mHc.cx);
  await mHc.cx.spawns.shift()(mHc.cx);
  assert.equal(hcCalls, 1, "15s TTL cache reuses recent hc machines result");
  const hcPop = find(oHc.render(mHc.cx), "gateway-menu-popover");
  const idxOf = (targetId) => hcPop.__node.kids.findIndex((k) => Boolean(find(k, targetId)));
  assert.ok(idxOf("open-add-gateway") >= 0 && idxOf("quick-add-machine-alpha") > idxOf("open-add-gateway"),
    "quick-add chips render below + Add remote gateway to prevent layout shift");
  oHc.close();

  // P2 #15: Explicit save failures emit warning toast without touching non-destructive selectGateway.
  const warnHome = tmpdir("gw-save-warn");
  const warnCfg = path.join(warnHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(warnCfg), { recursive: true });
  fs.writeFileSync(warnCfg, JSON.stringify({ activeGateway: "local", gateways: [] }), "utf8");
  const mWarn = await loadMod({
    home: warnHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
    writeTextFile: async () => { throw new Error("EACCES"); },
  });
  const oWarn = mWarn.make();
  await oWarn.initTarget(mWarn.cx);
  await oWarn.quickAddMachine("warn-box", mWarn.cx);
  assert.equal(mWarn.notes.length, 1);
  assert.equal(mWarn.notes[0].level, "warning");
  assert.match(mWarn.notes[0].body, /config\.json/);
  await oWarn.deleteGateway("remote-warn-box", mWarn.cx);
  assert.equal(mWarn.notes.length, 2);
  assert.equal(mWarn.notes[1].level, "warning");
  oWarn.close();
});

test("Herdr Host optional port/endpoint supports multiple Magpie instances on the same host and validates cleanly", async () => {
  const multiHome = tmpdir("gw-remote-multi");
  const multiCfg = path.join(multiHome, "mods/routing/config.json");
  const m = await loadMod({
    home: multiHome,
    exec: async (cmd, args = []) => {
      if (cmd === "curl" && args.at(-1)?.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      if (cmd === "curl" && args.at(-1)?.includes("/v1/magpie/quotas")) {
        return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ configReady: true });
  try {
    o.gatewayMenuOpen = true;
    o.openAddGatewayForm(m.cx);
    assert.ok(o._gwRemotePortInput, "initializes _gwRemotePortInput when opening form");
    assert.ok(find(o.render(m.cx), "gw-remote-port-input-wrap"), "renders port input in Herdr Host mode");
    o.setAddGatewayMode("url", m.cx);
    assert.equal(find(o.render(m.cx), "gw-remote-port-input-wrap"), null, "hides remote port input in Direct URL mode");
    o.setAddGatewayMode("remote", m.cx);

    // Input change redraw suppression & cancel cleanup on _gwRemotePortInput
    o.addGatewayError = "";
    const redrawsBefore = m.cx.redraws;
    o._gwRemotePortInput.set_value("4525", m.cx);
    assert.equal(m.cx.redraws, redrawsBefore, "clean _gwRemotePortInput typing skips root redraw");
    o.addGatewayError = "prev err";
    o._gwRemotePortInput.set_value("4526", m.cx);
    assert.equal(o.addGatewayError, "");
    assert.equal(m.cx.redraws, redrawsBefore + 1);
    o.cancelAddGateway(m.cx);
    assert.equal(o._gwRemotePortInput.value(), "", "cancel clears _gwRemotePortInput");

    // 1. Auto-discovery entry on columbus (blank port)
    o.openAddGatewayForm(m.cx);
    o._gwHostInput.set_value("columbus");
    o._gwRemotePortInput.set_value("");
    assert.equal(await o.submitAddGateway(m.cx), true);
    assert.equal(o.activeGatewayId, "remote-columbus");
    assert.equal(o.explicitBaseUrl, false);

    // 2. Explicit port 4525 on same host columbus
    o.gatewayMenuOpen = true;
    o.openAddGatewayForm(m.cx);
    o._gwHostInput.set_value("columbus");
    o._gwRemotePortInput.set_value("4525");
    assert.equal(await o.submitAddGateway(m.cx), true);
    assert.equal(o._gwRemotePortInput.value(), "", "submit clears _gwRemotePortInput");
    assert.equal(o.activeGatewayId, "remote-columbus-4525");
    assert.equal(o.baseUrl, "http://127.0.0.1:4525");
    assert.equal(o.explicitBaseUrl, true);
    const tree4525 = o.render(m.cx);
    assert.equal(texts(find(tree4525, "gateway-toggle-label")).join(""), "columbus",
      "top bar shows plain hostname without explicit port suffix");
    assert.match(find(tree4525, "gateway-toggle").__node.args.tooltip, /127\.0\.0\.1:4525/,
      "gateway-toggle tooltip still exposes explicit loopback instance port");

    // 3. Colon-prefixed port :4526 + custom name on same host columbus
    o.gatewayMenuOpen = true;
    o.openAddGatewayForm(m.cx);
    o._gwHostInput.set_value("columbus");
    o._gwRemotePortInput.set_value(":4526");
    o._gwNameInput.set_value("Columbus Canary");
    assert.equal(await o.submitAddGateway(m.cx), true);
    assert.equal(o.activeGatewayId, "remote-columbus-4526");
    assert.equal(o.baseUrl, "http://127.0.0.1:4526");
    assert.equal(texts(find(o.render(m.cx), "gateway-toggle-label")).join(""), "Columbus Canary");

    // 4. Explicit non-loopback URL via Herdr Host port/URL field stays masked in label & tooltip
    o.gatewayMenuOpen = true;
    o.openAddGatewayForm(m.cx);
    o._gwHostInput.set_value("columbus");
    o._gwRemotePortInput.set_value("https://10.0.0.9:8443");
    o.masked = true;
    assert.equal(await o.submitAddGateway(m.cx), true);
    const privDump = [
      texts(find(o.render(m.cx), "gateway-toggle-label")).join(""),
      find(o.render(m.cx), "gateway-toggle").__node.args.tooltip,
    ].join(" | ");
    assert.equal(texts(find(o.render(m.cx), "gateway-toggle-label")).join(""), "columbus");
    assert.doesNotMatch(privDump, /10\.0\.0\.9|8443/, "masked non-loopback endpoint never leaks IP/port");

    // 5. localhost + custom port creates Direct URL gateway instead of collapsing to :3425
    o.gatewayMenuOpen = true;
    o.openAddGatewayForm(m.cx);
    o._gwHostInput.set_value("localhost");
    o._gwRemotePortInput.set_value("4777");
    assert.equal(await o.submitAddGateway(m.cx), true);
    assert.equal(o.activeGatewayId, "url-127.0.0.1-4777");
    assert.equal(o.remote, null);
    assert.equal(o.baseUrl, "http://127.0.0.1:4777");

    // 6. Invalid port/URL inputs rejected cleanly without adding gateways
    const countBeforeBad = o.gateways.length;
    for (const badEp of ["0", "70000", "http://user:pass@10.0.0.5:3425", "-bad"]) {
      o.gatewayMenuOpen = true;
      o.openAddGatewayForm(m.cx);
      o._gwHostInput.set_value("columbus");
      o._gwRemotePortInput.set_value(badEp);
      assert.equal(await o.submitAddGateway(m.cx), false, `rejects invalid remote endpoint: ${badEp}`);
      assert.ok(o.addGatewayError.length > 0);
      assert.equal(o.gateways.length, countBeforeBad);
    }

    // 7. All instances coexist in config.json and survive clean reload
    const diskCfg = JSON.parse(fs.readFileSync(multiCfg, "utf8"));
    assert.deepEqual(
      diskCfg.gateways.map((g) => g.id),
      ["local", "remote-columbus", "remote-columbus-4525", "remote-columbus-4526", "remote-columbus-8443", "url-127.0.0.1-4777"],
    );
    const mReload = await loadMod({
      home: multiHome,
      exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
    });
    const oReload = mReload.make();
    await oReload.initTarget(mReload.cx);
    assert.deepEqual(
      oReload.gateways.map((g) => g.id),
      ["local", "remote-columbus", "remote-columbus-4525", "remote-columbus-4526", "remote-columbus-8443", "url-127.0.0.1-4777"],
    );
    oReload.close();

    // 8. close() releases _gwRemotePortInput cleanly
    const portInputRef = o._gwRemotePortInput;
    o.close();
    assert.equal(o._gwRemotePortInput, null);
    assert.throws(() => portInputRef.value(), /after release/, "close() releases _gwRemotePortInput");
  } finally {
    if (!o._closed) o.close();
  }
});

test("v0.15.6 bugfixes: retryGateway config reload & poll restart, hung pollQuota epoch isolation, and short-viewport gateway menu scroll", async () => {
  // Bug 1a: retryGateway reloads repaired or deleted config.json when configError is set.
  for (const mode of ["repaired", "deleted"]) {
    const hRetry = tmpdir(`gw-retry-${mode}`);
    const pCfg = path.join(hRetry, "mods/routing/config.json");
    fs.mkdirSync(path.dirname(pCfg), { recursive: true });
    fs.writeFileSync(pCfg, "{ bad json", "utf8");
    const wantHost = mode === "repaired" ? "10.0.0.77:3425" : "127.0.0.1:3425";
    const mRetry = await loadMod({
      home: hRetry,
      exec: async (cmd, args = []) => {
        const u = args.at(-1) || "";
        if (cmd === "curl" && u.includes(`${wantHost}/v1/magpie/trace`)) {
          return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
        }
        if (cmd === "curl" && u.includes(`${wantHost}/v1/magpie/quotas`)) {
          return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const oRetry = mRetry.make();
    await oRetry.initTarget(mRetry.cx);
    assert.equal(oRetry.configError, true);
    assert.equal(oRetry.debugPerf, false, "corrupt config does not enable diagnostics");
    if (mode === "repaired") {
      fs.writeFileSync(pCfg, JSON.stringify({ debugPerf: true, activeGateway: "u-fixed", gateways: [{ id: "u-fixed", kind: "url", baseUrl: "http://10.0.0.77:3425" }] }), "utf8");
    } else {
      fs.unlinkSync(pCfg);
    }
    const ok = await oRetry.retryGateway(mRetry.cx);
    assert.equal(oRetry.debugPerf, mode === "repaired", `${mode}: retryGateway applies diagnostics opt-in from repaired config`);
    assert.equal(ok, true, `${mode}: retryGateway recovers`);
    assert.equal(oRetry.configError, false);
    assert.equal(oRetry._diskConfigCorrupt, false);
    assert.equal(oRetry.baseUrl, `http://${wantHost}`);
    oRetry.close();
  }

  // Bug 1b: retryGateway discovering a moved port retires a hung 35s poll() immediately and restarts poll() on the new port.
  let gwMoved = false;
  const hungOldPollEntered = deferred();
  const newPortLongPollEntered = deferred();
  const waitResolvers = [];
  const mMove = await loadMod({
    exec: async (cmd, args = []) => {
      const j = args.join(" ");
      const u = args.at(-1) || "";
      if (j.includes("gateway.json")) {
        return gwMoved
          ? { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4525" }), stderr: "" }
          : { code: 3, stdout: "", stderr: "" };
      }
      if (cmd === "curl" && u.includes("127.0.0.1:3425/v1/magpie/trace")) {
        if (u.includes("wait=1")) {
          hungOldPollEntered.resolve();
          return new Promise((r) => waitResolvers.push(() => r({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" })));
        }
        return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      if (cmd === "curl" && u.includes("127.0.0.1:4525/v1/magpie/trace")) {
        if (u.includes("wait=1")) {
          newPortLongPollEntered.resolve();
          return new Promise((r) => waitResolvers.push(() => r({ code: 0, stdout: '{"object":"trace","seq":2,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" })));
        }
        return { code: 0, stdout: '{"object":"trace","seq":2,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      if (cmd === "curl" && u.includes("/v1/magpie/quotas")) {
        return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  mMove.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oMove = mMove.make({ configReady: true });
  const movePollP = oMove.poll(mMove.cx);
  await hungOldPollEntered.promise;
  gwMoved = true;
  await oMove.retryGateway(mMove.cx);
  await newPortLongPollEntered.promise;
  assert.equal(oMove.baseUrl, "http://127.0.0.1:4525");
  oMove.close();
  while (waitResolvers.length) waitResolvers.shift()();
  await movePollP;

  // Bug 2: Switching gateways while pollQuota() is hung on Gateway A immediately retires old quotaPollEpoch and loads Gateway B quotas.
  const qHome = tmpdir("gw-quota-epoch");
  fs.mkdirSync(path.join(qHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(qHome, "mods/routing/config.json"), JSON.stringify({
    activeGateway: "local",
    gateways: [{ id: "url-b", kind: "url", baseUrl: "http://10.0.0.88:3425" }],
  }));
  const hungQuotaAEntered = deferred();
  const hungQuotaAGate = deferred();
  let hiddenQ = false;
  const mQ = await loadMod({
    home: qHome,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: hiddenQ, content: { mod: "routing" } }] }),
    exec: async (cmd, args = []) => {
      const u = args.at(-1) || "";
      if (cmd === "curl" && u.includes("127.0.0.1:3425/v1/magpie/quotas")) {
        hungQuotaAEntered.resolve();
        await hungQuotaAGate.promise;
        return {
          code: 0,
          stdout: `${JSON.stringify({ data: [{ provider: "openai", name: "OpenAI", alias: "stale-a", left: 5 }] })}\n__HM_HTTP_STATUS__:200`,
          stderr: "",
        };
      }
      if (cmd === "curl" && u.includes("10.0.0.88:3425/v1/magpie/quotas")) {
        return {
          code: 0,
          stdout: `${JSON.stringify({ data: [{ provider: "anthropic", name: "Anthropic", alias: "b-ok", left: 88 }] })}\n__HM_HTTP_STATUS__:200`,
          stderr: "",
        };
      }
      if (cmd === "curl" && u.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  mQ.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oQ = mQ.make();
  await oQ.initTarget(mQ.cx);
  const oldQuotaPollP = oQ.pollQuota(mQ.cx);
  await hungQuotaAEntered.promise;
  await oQ.selectGateway("url-b", mQ.cx);
  await flushMicrotasks(10);
  assert.equal(oQ.quotas.anthropic?.accounts?.[0]?.left, 88, "Gateway B quotas load immediately without waiting for hung Gateway A fetch");
  hungQuotaAGate.resolve();
  await oldQuotaPollP;
  assert.equal(oQ.quotas.openai, undefined, "retired quotaPollEpoch never pollutes Gateway B quotas");

  // Also drains _quotaPauseWaiters cleanly when switching while pollQuota is paused.
  hiddenQ = true;
  oQ.backgroundPolling = "off";
  oQ.quotaPollEpoch += 1;
  const pausedQuotaPollP = oQ.pollQuota(mQ.cx);
  await flushMicrotasks(4);
  assert.equal(oQ.quotaPaused, true);
  assert.equal(oQ._quotaPauseWaiters.size, 1);
  oQ.activateGatewayTarget(oQ.gateways[0], mQ.cx);
  assert.equal(oQ._quotaPauseWaiters.size, 0, "activateGatewayTarget drains _quotaPauseWaiters");
  await pausedQuotaPollP;
  oQ.close();

  // Bug 3: Short-viewport !addOpen menu delegates scroll to outer popover so warning/add/chips never clip and no nested scrollbars appear.
  const mUi = await loadMod({ exec: async () => ({ code: 0, stdout: "{}" }) });
  const oUi = mUi.make({
    configReady: true,
    configError: true,
    gatewayMenuOpen: true,
    addGatewayOpen: false,
    hcMachines: ["alpha", "beta", "gamma"],
    panelHeight: 180,
  });
  const shortPop = find(oUi.render(mUi.cx), "gateway-menu-popover");
  const shortList = find(shortPop, "gateway-menu-list");
  assert.ok(shortPop.__node.methods.has("overflow_y_scroll") && shortPop.__node.methods.has("overflow_x_hidden"), "short !addOpen scrolls outer popover");
  assert.equal(shortPop.__node.methods.has("overflow_hidden"), false);
  assert.ok(shortList && !shortList.__node.methods.has("overflow_y_scroll"), "no nested scroll container inside short !addOpen list");
  assert.ok(find(shortPop, "open-add-gateway") && find(shortPop, "quick-add-machine-alpha"));

  oUi.panelHeight = 500;
  const tallPop = find(oUi.render(mUi.cx), "gateway-menu-popover");
  const tallList = find(tallPop, "gateway-menu-list");
  assert.ok(tallPop.__node.methods.has("overflow_hidden") && !tallPop.__node.methods.has("overflow_y_scroll"), "tall !addOpen restores outer overflow_hidden");
  assert.ok(tallList.__node.methods.has("overflow_y_scroll"), "tall !addOpen keeps single inner scroll on list");
  oUi.close();
});

test("audit real-bugs regressions: disk gateway merge, configError->demo epoch bump, cancelAddGateway focus, utils bounds, and savePanel quota guard", async () => {
  // 1. persistGatewaysConfig merges externally added disk gateways while honoring deleted tombstones.
  const mergeHome = tmpdir("gw-disk-merge");
  const mergeCfg = path.join(mergeHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(mergeCfg), { recursive: true });
  fs.writeFileSync(mergeCfg, JSON.stringify({
    activeGateway: "local",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "r-old", kind: "remote", remote: "old-box" },
    ],
  }, null, 2));
  const mMerge = await loadMod({ home: mergeHome, exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }) });
  const oMerge = mMerge.make({ offline: "", pollPaused: true });
  await oMerge.initTarget(mMerge.cx);
  // External editor adds r-ext to config.json while panel is running; user adds r-new and deletes r-old.
  fs.writeFileSync(mergeCfg, JSON.stringify({
    activeGateway: "local",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "r-old", kind: "remote", remote: "old-box" },
      { id: "r-ext", kind: "url", name: "External", baseUrl: "http://10.0.0.42:3425" },
    ],
  }, null, 2));
  await oMerge.deleteGateway("r-old", mMerge.cx);
  await oMerge.quickAddMachine("new-box", mMerge.cx);
  const mergedDisk = JSON.parse(fs.readFileSync(mergeCfg, "utf8"));
  const mergedIds = mergedDisk.gateways.map((g) => g.id);
  assert.ok(mergedIds.includes("r-ext"), "externally added disk gateway is preserved on persist");
  assert.ok(mergedIds.includes("remote-new-box"), "newly added gateway is persisted");
  assert.equal(mergedIds.includes("r-old"), false, "deleted gateway tombstone is not resurrected from disk");

  // 2. retryGateway from configError into demo mode bumps pollEpoch & quotaPollEpoch and drains pause waiters.
  const demoHome = tmpdir("gw-retry-demo");
  const demoCfg = path.join(demoHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(demoCfg), { recursive: true });
  fs.writeFileSync(demoCfg, "{ invalid json");
  fs.copyFileSync(path.join(ROOT, "mods/routing/demo.json"), path.join(demoHome, "mods/routing/demo.json"));
  const mDemo = await loadMod({ home: demoHome, exec: async () => ({ code: 0, stdout: "" }) });
  const oDemo = mDemo.make({ offline: "" });
  await oDemo.initTarget(mDemo.cx);
  assert.equal(oDemo.configError, true);
  let traceWoken = false, quotaWoken = false;
  oDemo._tracePauseWaiters.add(() => { traceWoken = true; });
  oDemo._quotaPauseWaiters.add(() => { quotaWoken = true; });
  const prevPollEpoch = oDemo.pollEpoch;
  const prevQuotaEpoch = oDemo.quotaPollEpoch;
  fs.writeFileSync(demoCfg, JSON.stringify({ demo: true }));
  await oDemo.retryGateway(mDemo.cx);
  assert.equal(oDemo.demo, true);
  assert.equal(oDemo.configError, false);
  assert.ok(oDemo.pollEpoch > prevPollEpoch, "configError -> demo bumps pollEpoch");
  assert.ok(oDemo.quotaPollEpoch > prevQuotaEpoch, "configError -> demo bumps quotaPollEpoch");
  assert.equal(traceWoken, true, "configError -> demo drains _tracePauseWaiters");
  assert.equal(quotaWoken, true, "configError -> demo drains _quotaPauseWaiters");

  // 3. cancelAddGateway restores _menuFocus via timer.after(0) so Escape closes the menu after clicking Cancel.
  const mFocus = await loadMod({ exec: async () => ({ code: 0, stdout: "{}" }) });
  const oFocus = mFocus.make({ configReady: true, gatewayMenuOpen: true, addGatewayOpen: true });
  const focusHandle = mFocus.cx.focus_handle();
  oFocus._menuFocus = focusHandle;
  oFocus.cancelAddGateway(mFocus.cx);
  assert.equal(oFocus.addGatewayOpen, false);
  assert.equal(focusHandle.calls, 0, "focus restore is deferred to next tick");
  mFocus.cx.advance(0);
  assert.equal(focusHandle.calls, 1, "cancelAddGateway restores _menuFocus on next tick");

  // 4. fmtUntilText / toksPerSValue / cacheHitValue / redactDiagnosticText edge cases.
  assert.equal(oFocus.fmtUntil("not-a-date"), "", "fmtUntilText returns empty string on invalid ISO");
  assert.equal(oFocus.toksPerS({ out: 100, ms: -50 }), "—", "toksPerSValue rejects negative ms");
  assert.equal(oFocus.toksPerS({ out: Number.NaN, ms: 1000 }), "—", "toksPerSValue rejects NaN out");
  assert.equal(oFocus.toksPerS({ out: 100, ms: 1000, ttft: 5000 }), "100 tok/s", "toksPerSValue clamps ttft > ms");
  assert.equal(oFocus.cacheHit({ usage: [{ in: -10, cache_read: Number.NaN, cache_write: 0 }] }), null, "cacheHitValue ignores non-positive/NaN usage");
  assert.equal(oFocus.cacheHit({ usage: [{ in: 0, cache_read: 50, cache_write: 0 }] }), 100, "cacheHitValue clamps to 100");
  // Windows forward-slash user path redaction through poll diagnostics
  const mWinPath = await loadMod({
    exec: async () => ({ code: 7, stdout: "", stderr: "failed reading C:/Users/alice/secret.key and D:\\Users\\bob\\cfg" }),
  });
  mWinPath.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const oWinPath = mWinPath.make({ configReady: true, baseUrl: "http://10.0.0.9:3425", explicitBaseUrl: true, masked: true });
  const pWinPath = oWinPath.poll(mWinPath.cx);
  await flushMicrotasks(6);
  assert.ok(!oWinPath.offline.includes("alice") && !oWinPath.offline.includes("bob"), "Windows forward-slash and backslash user paths are redacted");
  assert.ok(oWinPath.offline.includes("C:/Users/[redacted]/secret.key") && oWinPath.offline.includes("D:\\Users\\[redacted]\\cfg"));
  oWinPath.close();
  await pWinPath;

  // 5. tabs-routing savePanel tolerates localStorage.setItem throwing QuotaExceededError.
  const throwingStore = {
    getItem: () => null,
    setItem: () => { throw new Error("QuotaExceededError"); },
  };
  const mTabs = await loadTabsMod({ store: throwingStore });
  const tabs = new mTabs.Tabs();
  assert.doesNotThrow(() => tabs.savePanel("s", true), "savePanel swallows localStorage.setItem errors");
});

test("auto-generated remote host · address labels normalize to empty name and render compact host label in top bar and menu", async () => {
  // 1. Legacy config migration: { remote: "hive", label: "hive · gateway.example.test:8443" }
  const legacyHome = tmpdir("gw-legacy-auto-lbl");
  const legacyCfg = path.join(legacyHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(legacyCfg), { recursive: true });
  fs.writeFileSync(legacyCfg, JSON.stringify({
    remote: "hive",
    label: "hive · gateway.example.test:8443",
  }, null, 2));
  const mLegacy = await loadMod({
    home: legacyHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
  });
  const oLegacy = mLegacy.make({ offline: "", pollPaused: true, size: { width: 340, height: 300 } });
  await oLegacy.initTarget(mLegacy.cx);
  const legacyRemote = oLegacy.gateways.find((g) => g.kind === "remote");
  assert.ok(legacyRemote, "migrated legacy remote gateway exists");
  assert.equal(legacyRemote.name, "", "legacy auto-generated host · address label is not treated as custom name");
  const legacyTree = oLegacy.render(mLegacy.cx);
  assert.deepEqual(texts(find(legacyTree, "gateway-toggle-label")), ["hive"]);
  oLegacy.gatewayMenuOpen = true;
  const legacyMenuItem = texts(find(oLegacy.render(mLegacy.cx), `pick-gateway-${legacyRemote.id}`));
  assert.deepEqual(legacyMenuItem.slice(0, 3), ["hive", "active", "hc · 127.0.0.1:3425"]);
  oLegacy.close();

  // 2. Persisted gateways array with legacy-migrated auto label + genuine custom name + masked display fallback
  const arrHome = tmpdir("gw-array-auto-lbl");
  const arrCfg = path.join(arrHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(arrCfg), { recursive: true });
  fs.writeFileSync(arrCfg, JSON.stringify({
    activeGateway: "remote-hive",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "remote-hive", kind: "remote", remote: "hive", name: "hive · gateway.example.test:8443", baseUrl: "http://127.0.0.1:3425" },
      { id: "remote-studio-canary", kind: "remote", remote: "studio", name: "Studio Canary", baseUrl: "http://127.0.0.1:4525", explicitBaseUrl: true },
    ],
  }, null, 2));
  const mArr = await loadMod({
    home: arrHome,
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
  });
  const oArr = mArr.make({ offline: "", pollPaused: true, size: { width: 340, height: 300 } });
  await oArr.initTarget(mArr.cx);
  assert.equal(oArr.gateways.find((g) => g.id === "remote-hive")?.name, "", "persisted auto host · address name is sanitized");
  assert.equal(oArr.gateways.find((g) => g.id === "remote-studio-canary")?.name, "Studio Canary", "genuine custom name is preserved");
  const arrTree = oArr.render(mArr.cx);
  assert.deepEqual(texts(find(arrTree, "gateway-toggle-label")), ["hive"]);
  assert.doesNotMatch(texts(find(arrTree, "gateway-toggle-label")).join(""), /gateway\.example\.test|8443/);

  oArr.gatewayMenuOpen = true;
  const arrPop = oArr.render(mArr.cx);
  assert.deepEqual(texts(find(arrPop, "pick-gateway-remote-hive")).slice(0, 3), ["hive", "active", "hc · 127.0.0.1:3425"]);
  assert.deepEqual(texts(find(arrPop, "pick-gateway-remote-studio-canary")).slice(0, 2), ["Studio Canary", "hc · studio · 127.0.0.1:4525"]);

  await oArr.selectGateway("remote-studio-canary", mArr.cx);
  assert.deepEqual(texts(find(oArr.render(mArr.cx), "gateway-toggle-label")), ["Studio Canary"]);

  // Auto-heal on persist: saving config strips polluted auto-label from remote-hive while preserving Studio Canary
  assert.equal(await oArr.persistGatewaysConfig(), true);
  const healedDisk = JSON.parse(fs.readFileSync(arrCfg, "utf8"));
  const healedHive = healedDisk.gateways.find((g) => g.id === "remote-hive");
  const healedCanary = healedDisk.gateways.find((g) => g.id === "remote-studio-canary");
  assert.equal("name" in healedHive, false, "persisted remote-hive drops polluted auto-label");
  assert.equal(healedCanary?.name, "Studio Canary");

  // Defense-in-depth: un-normalized in-memory entry with case-variant auto label stays compact & masked
  oArr.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-hive-mem", kind: "remote", remote: "hive", name: "HIVE · gateway.example.test:8443", baseUrl: "https://gateway.example.test:8443", explicitBaseUrl: true },
  ];
  oArr.activeGatewayId = "remote-hive-mem";
  oArr.remote = "hive";
  oArr.baseUrl = "https://gateway.example.test:8443";
  oArr.explicitBaseUrl = true;
  oArr.masked = true;
  oArr.gatewayMenuOpen = true;
  const memTree = oArr.render(mArr.cx);
  assert.deepEqual(texts(find(memTree, "gateway-toggle-label")), ["hive"]);
  assert.equal(find(memTree, "gateway-toggle").__node.args.tooltip, "hive · https://••• · Switch gateway");
  assert.deepEqual(texts(find(memTree, "pick-gateway-remote-hive-mem")).slice(0, 3), ["hive", "active", "hc · https://•••"]);
  oArr.close();
});

test("pack 3 audit regressions: boot switch race, poll self-healing, corrupt backup, auto-discovered CLI controls, and lifecycle hardening", async () => {
  // 1. poll() parks during targetDiscovering without curling DEFAULT_BASE_URL; boot coroutine switch skips duplicate _ensureLiveLoops;
  //    _restartLiveLoops drains all 4 waiter sets (including _quotaSleepWaiters) and restarts both poll() and pollQuota().
  const bootHome = tmpdir("pack3-boot-race");
  fs.mkdirSync(path.join(bootHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(bootHome, "mods/routing/config.json"), JSON.stringify({
    activeGateway: "local",
    gateways: [{ id: "remote-box", kind: "remote", remote: "box" }],
  }));
  const initCfgEntered = deferred(), initCfgGate = deferred();
  const boxDiscEntered = deferred(), boxDiscGate = deferred();
  const curlUrls = [];
  const longPoll4525 = deferred();
  const mRace = await loadMod({
    home: bootHome,
    exec: async (cmd, args = [], opts = {}) => {
      const j = args.join(" ");
      if (opts?.on === "box" && j.includes("gateway.json")) {
        boxDiscEntered.resolve();
        await boxDiscGate.promise;
        return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4525" }), stderr: "" };
      }
      if (j.includes("gateway.json")) return { code: 3, stdout: "", stderr: "" };
      if (cmd === "curl") {
        const u = args.at(-1) || "";
        if (!u.includes("github.com")) curlUrls.push(u);
        if (u.includes("4525/v1/magpie/trace") && u.includes("wait=1")) {
          longPoll4525.resolve();
          return new Promise(() => {});
        }
        if (u.includes("/v1/magpie/trace")) return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
        if (u.includes("/v1/magpie/quotas")) return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  mRace.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const origReadCfg = mRace.env.readTextFile;
  let readIdx = 0;
  mRace.env.readTextFile = async (p) => {
    if (p.endsWith("config.json") && ++readIdx === 1) {
      initCfgEntered.resolve();
      await initCfgGate.promise;
    }
    return origReadCfg(p);
  };
  const oRace = mRace.make();
  const bootSpawn = mRace.cx.spawns.shift()(mRace.cx);
  await initCfgEntered.promise;
  // User switches to remote-box during initial config read; discovery hangs on box.
  const selP = oRace.quickAddMachine("box", mRace.cx);
  await boxDiscEntered.promise;
  assert.equal(oRace.targetDiscovering, true);
  // Even if poll() is invoked while targetDiscovering=true, it parks in _backoffWaiters without hitting 3425.
  void oRace.poll(mRace.cx);
  await flushMicrotasks(4);
  assert.equal(oRace._backoffWaiters.size, 1, "poll() parks on _backoffWaiters while targetDiscovering=true");
  assert.equal(curlUrls.filter((u) => u.includes("3425")).length, 0, "no premature curl to 3425 during targetDiscovering");

  initCfgGate.resolve();
  await bootSpawn;
  assert.equal(oRace._quotaPolling, false, "boot completion does not call _ensureLiveLoops while gatewaySwitchSeq changed");

  boxDiscGate.resolve();
  await selP;
  await longPoll4525.promise;
  assert.equal(oRace._backoffWaiters.size, 0);
  assert.equal(oRace._quotaPolling, true, "_restartLiveLoops starts pollQuota on discovered 4525");
  assert.equal(curlUrls.filter((u) => u.includes("3425")).length, 0, "zero curls ever sent to default 3425");

  // Also check _restartLiveLoops drains _quotaSleepWaiters and _runPostSwitchRefresh restarts dead pollQuota when _bootPollingRequested=true.
  oRace._quotaPolling = false;
  oRace._bootPollingRequested = true;
  let staleSleepDrained = false;
  oRace._quotaSleepWaiters.add(() => { staleSleepDrained = true; });
  await oRace.selectGateway("local", mRace.cx);
  await flushMicrotasks(6);
  assert.equal(staleSleepDrained, true, "_restartLiveLoops drains _quotaSleepWaiters");
  assert.equal(oRace._quotaPolling, true, "_runPostSwitchRefresh restarts dead pollQuota when _bootPollingRequested=true");
  oRace.close();

  // 2. sleepWithWaiters swallows cx.sleep rejection and poll() finally resets _livePolling=false on unexpected exit.
  let throwInWants = false;
  const mHeal = await loadMod({
    exec: async () => ({ code: 7, stdout: "", stderr: "refused" }),
  });
  let sleepCalls = 0;
  mHeal.cx.sleep = () => {
    sleepCalls += 1;
    if (sleepCalls === 1) return Promise.reject(new Error("sleep failed"));
    return new Promise(() => {});
  };
  const oHeal = mHeal.make({ configReady: true });
  const origWants = oHeal.wantsTracePolling.bind(oHeal);
  oHeal.wantsTracePolling = (...args) => {
    if (throwInWants) throw new Error("wants boom");
    return origWants(...args);
  };
  const pHeal = oHeal.poll(mHeal.cx);
  await flushMicrotasks(12);
  assert.equal(sleepCalls, 2, "sleepWithWaiters swallows first rejection so poll() retries");
  assert.equal(oHeal._livePolling, true);
  throwInWants = true;
  oHeal.wakeBackoff();
  await flushMicrotasks(12);
  // The outer poll guard logs and backs off on a loop-body throw instead of
  // exiting: the loop stays live so the watchdog can recover a real hang.
  assert.equal(oHeal._livePolling, true, "a throw in the loop body no longer kills poll()");
  oHeal.close();
  assert.equal(oHeal._livePolling, false, "close() stops the guarded loop");

  // 3. Missing config.json + corrupt localStorage backup never locks configError.
  const badBakHome = tmpdir("pack3-bad-bak");
  const mBak = await loadMod({
    home: badBakHome,
    storage: { "routing.gateways": JSON.stringify({ activeGateway: "x", remote: "-bad-flag" }) },
    exec: async () => ({ code: 3, stdout: "", stderr: "" }),
  });
  const oBak = mBak.make();
  await oBak.initTarget(mBak.cx);
  assert.equal(oBak.configError, false, "corrupt localStorage backup never locks configError when config.json is missing");
  assert.equal(oBak._diskConfigCorrupt, false);
  assert.equal(oBak.activeGatewayId, "local");
  assert.equal(oBak.baseUrl, "http://127.0.0.1:3425");
  oBak.close();

  // 4. Auto-discovered non-default port enables setAgentModel; switchTarget clears agentWrites; stale finally skips agentMenu/notify.
  const cliEntered = deferred(), cliGate = deferred();
  const mCli = await loadMod({
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("'claude' 'claude/sonnet'")) { cliEntered.resolve(); return cliGate.promise; }
      return { code: 0, stdout: "" };
    },
  });
  const oCli = mCli.make({
    configReady: true,
    loaded: true,
    offline: "",
    baseUrl: "http://127.0.0.1:4425",
    discoveredBaseUrl: "http://127.0.0.1:4425",
    explicitBaseUrl: false,
  });
  assert.equal(oCli.cliControlState().writable, true);
  oCli.agentMenu = { agent: "claude", cliAgent: "claude", busy: "", error: "" };
  const setP = oCli.setAgentModel("claude", "claude/sonnet", mCli.cx);
  await cliEntered.promise;
  assert.equal(oCli.agentWrites.size, 1);
  const redrawsBeforeSwitch = mCli.cx.redraws;
  oCli.switchTarget("http://127.0.0.1:4525", mCli.cx);
  assert.equal(oCli.agentWrites.size, 0, "switchTarget clears agentWrites");
  const redrawsAfterSwitch = mCli.cx.redraws;
  oCli.agentMenu = { agent: "claude", cliAgent: "claude", busy: "keep-new", error: "" };
  cliGate.resolve({ code: 0, stdout: "" });
  await setP;
  assert.ok(redrawsAfterSwitch > redrawsBeforeSwitch);
  assert.equal(oCli.agentMenu.busy, "keep-new", "stale setAgentModel finally never overwrites new target agentMenu");
  assert.equal(mCli.cx.redraws, redrawsAfterSwitch, "stale setAgentModel finally skips notify after targetEpoch moves");
  oCli.close();

  // 5. retryGateway demo reset, startMagpie post-discovery restart/providers, checkLatestResult close guard,
  //    loadHcMachines 10s timeout, persistGatewaysConfig demo strip, quickAddMachine !explicitBaseUrl, and tabs-routing close().
  const demoHome = tmpdir("pack3-retry-demo");
  const demoCfgPath = path.join(demoHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(demoCfgPath), { recursive: true });
  fs.writeFileSync(demoCfgPath, "{bad", "utf8");
  fs.writeFileSync(path.join(demoHome, "mods/routing/demo.json"), JSON.stringify({ agents: [], accounts: [], routes: [] }));
  const mRetryDemo = await loadMod({ home: demoHome });
  const oRetryDemo = mRetryDemo.make({ configError: true, _livePolling: true, _bootPollingRequested: true, _quotaPolling: true });
  fs.writeFileSync(demoCfgPath, JSON.stringify({ demo: true }));
  await oRetryDemo.retryGateway(mRetryDemo.cx);
  assert.equal(oRetryDemo.demo, true);
  assert.equal(oRetryDemo._livePolling, false);
  assert.equal(oRetryDemo._bootPollingRequested, false);
  assert.equal(oRetryDemo._quotaPolling, false);
  oRetryDemo.close();

  // startMagpie discovery restarts live loops on 4425 and loads providers.json
  let started4425 = false;
  const poll4425Started = deferred();
  const mStart = await loadMod({
    exec: async (cmd, args = []) => {
      const j = args.join(" ");
      const u = args.at(-1) || "";
      if (j.includes("'daemon' 'start'")) { started4425 = true; return { code: 0, stdout: "" }; }
      if (j.includes("gateway.json")) return started4425 ? { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4425" }) } : { code: 3, stdout: "" };
      if (j.includes("providers.json")) return { code: 0, stdout: JSON.stringify({ providers: [{ id: "custom-p", icon: "openai" }] }) };
      if (cmd === "curl" && u.includes("4425/v1/magpie/trace") && u.includes("wait=1")) {
        poll4425Started.resolve();
        return new Promise(() => {});
      }
      if (cmd === "curl" && u.includes("4425/v1/magpie/trace")) return { code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' };
      if (cmd === "curl" && u.includes("4425/v1/magpie/quotas")) return { code: 0, stdout: '{"data":[]}\n__HM_HTTP_STATUS__:200' };
      return { code: 0, stdout: "" };
    },
  });
  const oStart = mStart.make({ configReady: true, offline: "Local trace error: refused", failCount: 3, _bootPollingRequested: true });
  assert.equal(await oStart.startMagpie(mStart.cx), true);
  await poll4425Started.promise;
  assert.equal(oStart.providerIcons.get("custom-p"), "openai");
  oStart.close();

  // checkLatestResult after close() never increments upd.fails or writes dirty localStorage
  const updEntered = deferred(), updGate = deferred();
  const mUpd = await loadMod({
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("github.com")) { updEntered.resolve(); return updGate.promise; }
      return { code: 0, stdout: "" };
    },
  });
  const oUpd = mUpd.make();
  const chkP = oUpd.checkLatestResult();
  await updEntered.promise;
  oUpd.close();
  updGate.reject(new Error("aborted on close"));
  await chkP;
  assert.equal(oUpd.upd.fails, 0, "close() during checkLatestResult does not increment upd.fails");
  assert.equal(mUpd.store.getItem("routing.update"), null, "close() prevents dirty localStorage write");

  // loadHcMachines times out after 10s and frees _hcMachinesInFlight; persistGatewaysConfig strips demo; quickAddMachine ignores explicitBaseUrl
  let hcAttempt = 0;
  const persistHome = tmpdir("pack3-persist");
  const persistCfg = path.join(persistHome, "mods/routing/config.json");
  fs.mkdirSync(path.dirname(persistCfg), { recursive: true });
  fs.writeFileSync(persistCfg, JSON.stringify({ demo: false, activeGateway: "local", gateways: [] }));
  const mMisc = await loadMod({
    home: persistHome,
    hc: async () => {
      hcAttempt += 1;
      if (hcAttempt === 1) return new Promise(() => {});
      return { code: 0, stdout: JSON.stringify({ machines: [{ name: "delta" }] }), stderr: "" };
    },
    exec: async () => ({ code: 0, stdout: '{"object":"trace","seq":1,"routes":[]}\n__HM_HTTP_STATUS__:200' }),
  });
  const oMisc = mMisc.make({ configReady: true });
  oMisc.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: false },
    { id: "remote-columbus-4525", kind: "remote", name: "", remote: "columbus", baseUrl: "http://127.0.0.1:4525", explicitBaseUrl: true },
  ];
  await oMisc.quickAddMachine("columbus", mMisc.cx);
  assert.equal(oMisc.activeGatewayId, "remote-columbus", "quickAddMachine creates auto-discover entry instead of reusing explicitBaseUrl entry");
  const savedCfg = JSON.parse(fs.readFileSync(persistCfg, "utf8"));
  assert.equal("demo" in savedCfg, false, "persistGatewaysConfig strips demo key");

  const hc1 = oMisc.loadHcMachines(mMisc.cx);
  mMisc.cx.advance(10000);
  await hc1;
  assert.equal(oMisc._hcMachinesInFlight, null, "loadHcMachines releases _hcMachinesInFlight after 10s timeout");
  await oMisc.loadHcMachines(mMisc.cx, { force: true });
  assert.deepEqual(oMisc.hcMachines, ["delta"]);
  oMisc.close();

  // loadHcMachines guards synchronous timer.after throw: no unhandledRejection, falls back to setTimeout, cleans up handle, and frees _hcMachinesInFlight
  let fallbackTimerCb = null;
  let fallbackTimerMs = null;
  let clearedFallbackHandle = null;
  const fakeFallbackHandle = { unrefCalled: false, unref() { this.unrefCalled = true; } };
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const unhandledRejections = [];
  const onUnhandled = (err) => unhandledRejections.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    let throwStage = 0;
    const mTimerErr = await loadMod({
      hc: async () => {
        throwStage += 1;
        if (throwStage === 1) return new Promise(() => {});
        return { code: 0, stdout: JSON.stringify({ machines: [{ name: "foxtrot" }] }), stderr: "" };
      },
    });
    const oTimerErr = mTimerErr.make({ configReady: true });
    mTimerErr.cx.timer.after = () => { throw new Error("timer.after sync boom"); };
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms === 10000) {
        fallbackTimerCb = fn;
        fallbackTimerMs = ms;
        return fakeFallbackHandle;
      }
      return origSetTimeout(fn, ms, ...args);
    };
    globalThis.clearTimeout = (handle) => {
      if (handle === fakeFallbackHandle) {
        clearedFallbackHandle = handle;
        return;
      }
      return origClearTimeout(handle);
    };

    const pHang = oTimerErr.loadHcMachines(mTimerErr.cx);
    assert.equal(fallbackTimerMs, 10000, "loadHcMachines falls back to 10000ms setTimeout when timer.after throws");
    assert.equal(fakeFallbackHandle.unrefCalled, true, "fallback setTimeout handle calls unref()");
    assert.equal(typeof fallbackTimerCb, "function");
    fallbackTimerCb();
    await pHang;
    await new Promise((r) => origSetTimeout(r, 0));
    assert.equal(unhandledRejections.length, 0, "no unhandledRejection when timer.after throws");
    assert.equal(clearedFallbackHandle, fakeFallbackHandle, "finally clears fallback timeoutHandle");
    assert.equal(oTimerErr._hcMachinesInFlight, null, "loadHcMachines releases _hcMachinesInFlight after fallback timeout");

    clearedFallbackHandle = null;
    fallbackTimerMs = null;
    await oTimerErr.loadHcMachines(mTimerErr.cx, { force: true });
    await new Promise((r) => origSetTimeout(r, 0));
    assert.equal(fallbackTimerMs, 10000);
    assert.equal(clearedFallbackHandle, fakeFallbackHandle, "finally clears fallback timeoutHandle on hc success");
    assert.equal(unhandledRejections.length, 0, "still no unhandledRejection when hc resolves");
    assert.deepEqual(oTimerErr.hcMachines, ["foxtrot"]);
    assert.equal(oTimerErr._hcMachinesInFlight, null);
    oTimerErr.close();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    process.off("unhandledRejection", onUnhandled);
  }

  // tabs-routing close() sets _closed, releases scroll handle, and guards timer.after callbacks
  const mTabs = await loadTabsMod({
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: false }, { id: "panel-body", active: "routing" }] }),
  });
  let released = false;
  const oTabs = new mTabs.Tabs();
  oTabs.init();
  oTabs.scroll.release = () => { released = true; };
  oTabs.showPanel("routing", mTabs.cx);
  oTabs.close();
  assert.equal(oTabs._closed, true);
  assert.equal(released, true);
  const redrawsAtClose = mTabs.cx.redraws;
  mTabs.cx.advance(1000);
  assert.equal(mTabs.cx.redraws, redrawsAtClose, "tabs-routing timer.after callback skips notify after close()");
});

test("pack 4 security regressions: extended redactDiagnosticText, remote scrubbing, isLoopbackOrigin query rejection, loadDemo redaction, and readMagpieConfigFile traversal guard", async () => {
  // 1. poll() catch redacts query params, extended URL schemes, lookup/connect hosts, spaced user paths, and this.remote
  const qKeys = ["API_KEY", "access_token", "X-Api-Key", "Secret", "Password"];
  const qVals = qKeys.map((_, i) => `val${i}_sec`);
  const diagCases = [
    {
      msg: `http://127.0.0.1:3425/v1?${qKeys.map((k, i) => `${k}=${qVals[i]}`).join("&")} socks5://u:p@px.internal:1080 socks5h://px2.internal:1080 wss://ws.internal/s ws://ws2.internal/s file:///Users/alice/k`,
      check: (off) => {
        for (const v of qVals) assert.equal(off.includes(v), false, `query value ${v} redacted`);
        assert.doesNotMatch(off, /px\.internal|px2\.internal|ws\.internal|ws2\.internal|alice/);
        assert.ok(off.includes(qKeys.map((k) => `${k}=[redacted]`).join("&")), off);
        assert.ok(off.includes("[redacted-url]"), off);
      },
    },
    {
      msg: "lookup db.internal.corp: no such host; connect to gw.internal.corp:8443 refused; lookup localhost: ok; connect to 127.0.0.1:3425 ok; connect to [::1]:3425 ok",
      check: (off) => {
        assert.doesNotMatch(off, /db\.internal\.corp|gw\.internal\.corp/);
        assert.ok(off.includes("lookup [redacted-host]: no such host"), off);
        assert.ok(off.includes("connect to [redacted-host]:8443 refused"), off);
        assert.ok(off.includes("lookup localhost: ok") && off.includes("connect to 127.0.0.1:3425 ok") && off.includes("connect to [::1]:3425 ok"), off);
      },
    },
    {
      msg: "open /Users/John Doe/.config and /home/Jane Roe/.ssh and C:\\Users\\John Doe\\AppData\\Local\\tmp; split /Users/alice and /home/bob/key; ssh prod-bastion failed",
      check: (off) => {
        assert.doesNotMatch(off, /John Doe|Jane Roe|alice|bob|prod-bastion/);
        assert.ok(off.includes("/Users/[redacted]/.config") && off.includes("/home/[redacted]/.ssh") && off.includes("C:\\Users\\[redacted]\\AppData\\Local\\tmp"), off);
        assert.ok(off.includes("split /Users/[redacted] and /home/[redacted]/key"), off);
        assert.ok(off.includes("ssh [redacted-host] failed"), off);
      },
    },
  ];
  for (const tc of diagCases) {
    const m = await loadMod({ exec: async () => ({ code: 7, stdout: "", stderr: tc.msg }) });
    m.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
    const o = m.make({
      configReady: true,
      remote: "prod-bastion",
      baseUrl: "http://127.0.0.1:3425",
      explicitBaseUrl: true,
      masked: true,
    });
    const pollP = o.poll(m.cx);
    await flushMicrotasks(6);
    tc.check(o.offline);
    o.close();
    await pollP;
  }

  // 2. isLoopbackOrigin rejects query/fragment suffixes so masked surfaces never leak ?token=
  const mLoopQ = await loadMod({ exec: async () => ({ code: 7, stdout: "", stderr: "refused" }) });
  for (const dirtyUrl of ["http://127.0.0.1:3425/v1?token=secret_tok", "http://localhost:3425/v1#frag"]) {
    const oQ = mLoopQ.make({ configReady: true, remote: "box", baseUrl: dirtyUrl, explicitBaseUrl: true, masked: true, offline: "Connecting to Magpie…", failCount: 0 });
    assert.equal(oQ.safeHeaderTargetLabel(), "box · http://•••", `${dirtyUrl} is masked in header label`);
    await oQ.retryGateway(mLoopQ.cx);
    assert.doesNotMatch(oQ.offline, /secret_tok|#frag|127\.0\.0\.1|localhost/, `${dirtyUrl} never leaks query/fragment in retryGateway`);
    oQ.close();
  }

  // 3. loadDemo() catch error redacts paths/credentials when masked=true
  const mDemoErr = await loadMod({ home: ROOT });
  mDemoErr.env.readTextFile = async () => {
    throw new Error("EACCES opening C:\\Users\\John Doe\\demo.json via https://u:p@proxy.corp:8080");
  };
  const oDemoErr = mDemoErr.make({ demo: true, masked: true });
  await oDemoErr.loadDemo(mDemoErr.cx);
  assert.match(oDemoErr.offline, /^demo\.json: /);
  assert.doesNotMatch(oDemoErr.offline, /John Doe|proxy\.corp|u:p/);
  assert.ok(oDemoErr.offline.includes("C:\\Users\\[redacted]\\demo.json") && oDemoErr.offline.includes("[redacted-url]"), oDemoErr.offline);
  oDemoErr.close();

  // 4. readMagpieConfigFile rejects '..' traversal segments without invoking exec
  let cfgExecCount = 0;
  const mCfg = await loadMod({
    exec: async () => { cfgExecCount += 1; return { code: 0, stdout: "" }; },
  });
  const oCfg = mCfg.make({ configReady: true });
  const badCfg = await oCfg.readMagpieConfigFile("foo..bar");
  assert.deepEqual(badCfg, { status: "error", content: "" });
  assert.equal(cfgExecCount, 0);
  oCfg.close();
});

test("pack 1 perf regressions: rgba quantization, stable recompute/geo/doneRowModel, unified flatCache, minimal idle loop, hidden polling, and tabs-routing cache", async () => {
  // 1. rgba() supports 8-digit hex, guards non-strings, and quantizes float alpha with 4096-slot FIFO Map cache
  const utilsSrc = fs.readFileSync(path.join(ROOT, "mods/routing/utils.js"), "utf8");
  const start = utilsSrc.indexOf("export const rgba = ");
  const end = utilsSrc.indexOf("};", start) + 2;
  const rgbaFn = new Function(`${utilsSrc.slice(start, end).replace(/^export /, "")}; return rgba;`)();
  assert.equal(rgbaFn("#d97757ff", 0.5), "#d9775780", "8-digit hex truncates to 6-digit RGB before applying quantized alpha");
  assert.equal(rgbaFn(null, 0.5), "#00000000", "non-string color returns transparent black safely");
  for (let i = 0; i < 1000; i++) rgbaFn("#d97757", i / 1000);
  assert.ok(rgbaFn.__memo.size <= 256, `single color space stays <= 256 entries (got ${rgbaFn.__memo.size})`);
  const colors12 = [
    "#d97757", "#bd8638", "#a59234", "#849e4a", "#5aa66c", "#25a98f",
    "#00a6b0", "#2e9fc9", "#5e95d7", "#858ad7", "#a47fca", "#bb77b1",
  ];
  for (let ci = 0; ci < colors12.length; ci++) {
    for (let a = 0; a <= 255; a++) rgbaFn(colors12[ci], a / 255);
  }
  assert.equal(rgbaFn.__memo.size, 3072, "rgba.__memo holds all 12 colors x 256 alphas without eviction");
  assert.equal(rgbaFn(colors12[11], 1), "#bb77b1ff");
  assert.equal(rgbaFn.__memo.get(`${colors12[11]}\u0000255`), "#bb77b1ff", "12th color new alpha is cached (no lockup)");
  assert.ok(rgbaFn.__memo.size <= 4096, `rgba.__memo stays <= 4096 entries (got ${rgbaFn.__memo.size})`);
  const eldestKey = rgbaFn.__memo.keys().next().value;
  for (let i = 0; i < 1200; i++) {
    rgbaFn(`#${(0x100000 + i).toString(16)}`, 0.5);
  }
  assert.equal(rgbaFn.__memo.size, 4096, "rgba.__memo caps cleanly at 4096 FIFO slots");
  assert.equal(rgbaFn.__memo.has(eldestKey), false, "exceeding 4096 entries evicts oldest key");
  assert.equal(rgbaFn.__memo.get(`#${(0x100000 + 1199).toString(16)}\u0000128`), `#${(0x100000 + 1199).toString(16)}80`, "new key beyond 4096 is cached");

  // 2. recompute() preserves array/object references, _geoCache, and doneRowModel WeakMap hits; acctRow compares consumed fields
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", size: { width: 360, height: 600 } });
  o.stageStyle = "stream";
  o.routes.set(1, {
    id: 1, agent: "codex", model: "gpt-5", served: "gpt-5", provider: "openai",
    time: new Date(0).toISOString(), done: true, status: 200, tokens: 100, in: 80, out: 20, ms: 400, ttft: 100,
    tries: [{ id: "openai", name: "OpenAI", provider: "openai", who: "u@ex.com", model: "gpt-5", status: 200, done: true }],
  });
  o.recompute();
  const agentsRef = o.agents;
  const acctsRef = o.accounts;
  const geoRef = o.geometry();
  const rowInnerW = Math.max(160, geoRef.W + 14 - 4);
  const doneRef = o.doneRowModel(o.routes.get(1), acctsRef[0], geoRef.W, rowInnerW, false);
  o.recompute();
  assert.equal(o.agents, agentsRef, "recompute preserves identical agents array reference");
  assert.equal(o.accounts, acctsRef, "recompute preserves identical accounts array reference");
  assert.equal(o.geometry(), geoRef, "unchanged recompute preserves _geoCache");
  assert.equal(o.doneRowModel(o.routes.get(1), { ...acctsRef[0], plan: "pro" }, geoRef.W, rowInnerW, false), doneRef,
    "doneRowModel hits WeakMap cache when acctRow is rebuilt with identical consumed fields");
  assert.notEqual(o.doneRowModel(o.routes.get(1), { ...acctsRef[0], name: "Other" }, geoRef.W, rowInnerW, false), doneRef,
    "doneRowModel invalidates when consumed acctRow field changes");

  // 2b. stable() explicit field comparison catches icon/plan/kind updates; _seatMemo caches per try without multi-try thrash; derivedViews compares flat reference snapshot
  let seatRawCalls = 0;
  const origSeatRaw = o.seatEntryRaw.bind(o);
  o.seatEntryRaw = (...args) => { seatRawCalls += 1; return origSeatRaw(...args); };
  const multiTryRoute = {
    id: 2, agent: "codex", model: "gpt-5", served: "gpt-5", provider: "openai",
    time: new Date(0).toISOString(), done: true, status: 200,
    session: "sess-long-identifier-0123456789abcdef0123456789abcdef",
    conv: "conv-long-identifier-0123456789abcdef0123456789abcdef",
    tries: [
      { id: "acct-a", name: "Acct A", provider: "openai", model: "gpt-5", status: 500, done: true },
      { id: "acct-b", name: "Acct B", provider: "openai", model: "gpt-5", status: 200, done: true },
    ],
  };
  o.routes.set(2, multiTryRoute);
  o.recompute();
  const callsAfterRecompute = seatRawCalls;
  // Alternating forward and reverse lookups on the same multi-try route must hit _seatMemo (0 extra seatEntryRaw calls).
  o.seatEntry(multiTryRoute, multiTryRoute.tries[0]);
  o.seatEntry(multiTryRoute, multiTryRoute.tries[1]);
  o.seatEntry(multiTryRoute, multiTryRoute.tries[0]);
  assert.equal(seatRawCalls, callsAfterRecompute, "_seatMemo keyed by try avoids thrashing between recompute and detail");
  // Same try object paired with a different route object invalidates via hit.r === r.
  o.seatEntry({ ...multiTryRoute, id: 99 }, multiTryRoute.tries[0]);
  assert.equal(seatRawCalls, callsAfterRecompute + 1, "_seatMemo checks hit.r === r");

  // Mutating an account field (e.g. try icon) causes stable() to rebuild accounts[] with the new field.
  const acctsBeforeIcon = o.accounts;
  multiTryRoute.tries[1] = { ...multiTryRoute.tries[1], icon: "codex-color" };
  o.recompute();
  assert.notEqual(o.accounts, acctsBeforeIcon, "stable() detects consumed account field changes without Object.keys");
  assert.equal(o.acctOf("acct-b").icon, "codex-color");

  // derivedViews() compares flat 6-slot snapshot and invalidates on in-place session/conv/status edits.
  const dv1 = o.derivedViews();
  assert.ok(Array.isArray(dv1.snap) && dv1.snap.length === o.routes.size * 6, "derivedViews stores 6-slot flat snapshot");
  assert.equal(o.derivedViews(), dv1, "unchanged routes reuse derivedViews cache");
  multiTryRoute.session = "sess-long-identifier-mutated-0123456789abcdef";
  const dv2 = o.derivedViews();
  assert.notEqual(dv2, dv1, "in-place r.session edit invalidates derivedViews");
  multiTryRoute.conv = "conv-long-identifier-mutated-0123456789abcdef";
  const dv3 = o.derivedViews();
  assert.notEqual(dv3, dv2, "in-place r.conv edit invalidates derivedViews");

  // 3. flatCached and getFlat share the same _flatCache key format without duplicate tessellations
  let flatCalls = 0;
  const origFlat = o.flat.bind(o);
  o.flat = (...args) => { flatCalls += 1; return origFlat(...args); };
  // A live wire on codex -> openai: only a moving wire flattens its polyline,
  // so finished history alone would leave _flatCache untouched and the reuse
  // below could never be observed.
  o.routes.set(3, { id: 3, agent: "codex", model: "gpt-5", done: false, tries: [{ id: "openai", name: "OpenAI", done: false }] });
  o.hoveredAgent = "codex";
  o.render(m.cx);
  const flatAfterRender = flatCalls;
  const cacheSizeAfterRender = o._flatCache.size;
  const c = o.curveBetween(o.agentIndex("codex"), o.acctIndex("openai"));
  o.flatCached([c.seg]);
  assert.equal(flatCalls, flatAfterRender, "flatCached reuses polyline cached by getFlat");
  assert.equal(o._flatCache.size, cacheSizeAfterRender, "no duplicate _flatCache entry created");
  o.close();

  // 4. flier() removed; minimal mode advances flights & secTick via 500ms idle heartbeat without 33ms idle spinning
  const realNow = Date.now;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  try {
    let panelVisible = true;
    let quotaSleeps = 0;
    const mMin = await loadMod({
      home: ROOT,
      layout: () => ({ id: "root", children: [{ id: "routing", hidden: !panelVisible, content: { mod: "routing" } }] }),
      exec: async (_cmd, args = []) => {
        if ((args || []).join(" ").includes("/v1/magpie/quotas")) {
          return { code: 0, stdout: JSON.stringify({ data: [{ provider: "codex", user: "a@x.test", windows: [{ name: "5 hours", remaining: 88 }] }] }) };
        }
        return { code: 0, stdout: "" };
      },
    });
    mMin.cx.sleep = (ms) => {
      if (ms > 0 && ms <= 800) quotaSleeps += 1;
      return Promise.resolve();
    };
    const oMin = mMin.make({ loaded: true, offline: "", configReady: true, stageStyle: "minimal", size: { width: 340, height: 600 } });
    assert.equal(oMin.flier, undefined, "dead flier() method is removed");
    const initFrame = mMin.cx.timers.find((t) => t.ms === 33);
    const idleTimer = mMin.cx.timers.find((t) => t.ms === 500);
    initFrame.fn(mMin.cx);
    assert.equal(oMin._frameTimerActive, false);

    // Live route in minimal mode advances wait -> fly -> held via 500ms idle heartbeat without 33ms timer
    oMin.applyTraceSnapshot({
      object: "trace",
      seq: 2,
      totals: { requests: 1, rerouted: 0, errors: 0 },
      routes: [{
        id: 10, agent: "codex", model: "gpt-5", done: false, time: new Date(now).toISOString(),
        tries: [{ id: "openai", name: "OpenAI", provider: "openai", done: false }],
      }],
    }, mMin.cx);
    assert.equal(oMin._frameTimerActive, false, "minimal applyTraceSnapshot does not start 33ms timer");
    assert.equal(oMin.flights.get(10)?.state, "wait");
    now += 500;
    idleTimer.fn(mMin.cx);
    assert.equal(oMin.flights.get(10)?.state, "fly", "500ms idle heartbeat advances wait -> fly");
    assert.equal(oMin._frameTimerActive, false, "minimal fly phase does not start 33ms timer");
    now += 5000;
    idleTimer.fn(mMin.cx);
    assert.equal(oMin.flights.get(10)?.state, "held", "500ms idle heartbeat advances fly -> held");

    // Error shake in minimal mode temporarily activates 33ms timer, then cancels after 450ms expiry
    oMin.shakes.set("openai", now);
    idleTimer.fn(mMin.cx);
    assert.equal(oMin._frameTimerActive, true, "shakes activate 33ms timer in minimal mode");
    const shakeTimer = mMin.cx.timers.filter((t) => t.ms === 33).at(-1);
    now += 500;
    shakeTimer.fn(mMin.cx);
    assert.equal(oMin.shakes.size, 0);
    assert.equal(oMin._frameTimerActive, false, "33ms timer stops once shake expires");

    // Hidden panel suppresses notifyAll and 800ms quota spinner sleep, setting _stageDirtyOnShow
    panelVisible = false;
    oMin._visCache.at = 0;
    const redrawsHidden = mMin.cx.redraws;
    oMin.applyTraceSnapshot({
      object: "trace",
      seq: 3,
      totals: { requests: 2, rerouted: 0, errors: 0 },
      routes: [{
        id: 11, agent: "codex", model: "gpt-5", done: true, status: 200, time: new Date(now).toISOString(),
        tries: [{ id: "openai", name: "OpenAI", provider: "openai", status: 200, done: true }],
      }],
    }, mMin.cx);
    assert.equal(mMin.cx.redraws, redrawsHidden, "hidden applyTraceSnapshot skips notifyAll");
    assert.equal(oMin._stageDirtyOnShow, true, "hidden applyTraceSnapshot marks _stageDirtyOnShow");

    oMin._stageDirtyOnShow = false;
    await oMin.fetchQuotas(mMin.cx);
    assert.equal(mMin.cx.redraws, redrawsHidden, "hidden fetchQuotas skips notifyAll");
    assert.equal(quotaSleeps, 0, "hidden fetchQuotas skips 800ms visual spinner sleep");
    assert.equal(oMin._stageDirtyOnShow, true, "hidden fetchQuotas marks _stageDirtyOnShow");

    panelVisible = true;
    oMin._visCache.at = 0;
    idleTimer.fn(mMin.cx);
    assert.equal(mMin.cx.redraws, redrawsHidden + 1, "returning visible flushes _stageDirtyOnShow once");
    assert.equal(oMin._stageDirtyOnShow, false);

    // VersionedIconMap skips LRU reorder when size <= max/2 and refreshes LRU when > max/2 (without bumping _hmVer)
    oMin.providerIcons.clear();
    oMin.providerIcons.set("core-local-prov", "claude-color");
    oMin.providerIcons.set("dyn-early", "openai");
    assert.equal(oMin.providerIcons.get("core-local-prov"), "claude-color");
    assert.deepEqual([...oMin.providerIcons.keys()], ["core-local-prov", "dyn-early"], "VersionedIconMap.get skips delete+set below half capacity");
    for (let i = 0; i < 300; i++) oMin.providerIcons.set(`dyn-prov-${i}`, "openai");
    const verBeforeGet = oMin.providerIcons._hmVer;
    assert.equal(oMin.providerIcons.get("core-local-prov"), "claude-color");
    assert.equal(oMin.providerIcons._hmVer, verBeforeGet, "VersionedIconMap.get refreshes LRU without bumping _hmVer");
    for (let i = 300; i < 600; i++) {
      if (i % 150 === 0) oMin.providerIcons.get("core-local-prov");
      oMin.providerIcons.set(`dyn-prov-${i}`, "openai");
    }
    assert.equal(oMin.providerIcons.size, 512, "providerIcons caps at 512 entries");
    assert.equal(oMin.providerIcons.get("core-local-prov"), "claude-color", "frequently read early core icon survives >512 insertions");
    oMin.close();
  } finally {
    Date.now = realNow;
  }

  // 5. tabs-routing keeps zero-getItem cached reads on repeated renders,
  //    merges fresh localStorage on savePanel across two Tabs instances without clobbering,
  //    and handles setItem/getItem errors, external clear, and malformed JSON safely
  let getCalls = 0;
  let setCalls = 0;
  let throwOnGet = false;
  let throwOnSet = false;
  const backing = new Map([["panels", JSON.stringify({ s1: "routing" })]]);
  const countingStore = {
    getItem: (k) => {
      if (k === "panels") getCalls += 1;
      if (throwOnGet) throw new Error("SecurityError");
      return backing.get(k) ?? null;
    },
    setItem: (k, v) => {
      if (throwOnSet) throw new Error("QuotaExceededError");
      if (k === "panels") setCalls += 1;
      backing.set(k, String(v));
    },
  };
  const mTabs = await loadTabsMod({
    store: countingStore,
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "tab", active: true }] }],
    layout: () => ({
      id: "root",
      children: [
        { id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] },
      ],
    }),
  });
  const tv = new mTabs.Tabs();
  tv.init({}, mTabs.cx);
  const tv2 = new mTabs.Tabs();
  tv2.init({}, mTabs.cx);

  let parseCalls = 0;
  const origJsonParse = JSON.parse;
  JSON.parse = (...args) => { parseCalls += 1; return origJsonParse(...args); };
  try {
    const panelsRef1 = tv.getSavedPanels();
    tv.render(mTabs.cx);
    tv.render(mTabs.cx);
    tv.render(mTabs.cx);
    const panelsRef2 = tv.getSavedPanels();
    assert.equal(getCalls, 1, "tabs-routing reads localStorage('panels') at most once across 3 renders");
    assert.equal(parseCalls, 1, "tabs-routing parses JSON at most once when localStorage raw string is unchanged across renders");
    assert.equal(panelsRef2, panelsRef1, "getSavedPanels reuses exact cached object reference across renders");
    assert.equal(setCalls, 0, "tabs-routing writes localStorage('panels') zero times when unchanged");
  } finally {
    JSON.parse = origJsonParse;
  }

  // Two Tabs instances writing different spaces never overwrite each other
  tv.choosePanel({ id: "s1" }, "files", mTabs.cx);
  tv2.choosePanel({ id: "s2" }, "changes", mTabs.cx);
  assert.deepEqual(JSON.parse(backing.get("panels")), { s1: "files", s2: "changes" });
  tv.choosePanel({ id: "s1" }, "routing", mTabs.cx);
  assert.deepEqual(JSON.parse(backing.get("panels")), { s1: "routing", s2: "changes" }, "second write from first instance preserves other window's space");
  assert.equal(tv2.getSavedPanels().s1, "files", "cached read on second instance stays zero-getItem");
  assert.equal(tv2.getSavedPanels(true).s1, "routing", "fresh read on second instance observes updated localStorage string");

  // localStorage.setItem throwing leaves in-memory cache and raw string unpolluted
  throwOnSet = true;
  tv.choosePanel({ id: "s1" }, "files", mTabs.cx);
  throwOnSet = false;
  assert.equal(tv.getSavedPanels().s1, "routing", "setItem failure must not pollute _panelsCache");
  assert.deepEqual(JSON.parse(backing.get("panels")), { s1: "routing", s2: "changes" });

  // Boundary cases: getItem error fallback, external clear (null), and malformed JSON
  const tvErr = new mTabs.Tabs();
  tvErr.init({}, mTabs.cx);
  throwOnGet = true;
  assert.deepEqual(tvErr.getSavedPanels(), {}, "getItem failure falls back to {} when cache is empty");
  throwOnGet = false;
  tvErr.close();

  backing.delete("panels");
  assert.equal(tv.getSavedPanels().s1, "routing", "cached read keeps previous panels before explicit refresh");
  assert.deepEqual(tv.getSavedPanels(true), {}, "external clear returning null refreshes getSavedPanels(true) to {}");

  backing.set("panels", "{bad-json");
  assert.deepEqual(tv.getSavedPanels(true), {}, "invalid JSON in localStorage falls back to {}");

  tv.close();
  tv2.close();
});

test("pack 2 UX polish: agent ⋯ left-click opens menu, Add Gateway Tab/Shift+Tab cycling, two-step delete cancel, requests truncate(), and empty stage hint", async () => {
  const execCalls = [];
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      execCalls.push(args);
      if (args.join(" ").includes("'models'")) return { code: 0, stdout: "anthropic/claude-sonnet-4\tClaude Sonnet 4" };
      if (args.join(" ").includes("'claude'")) return { code: 0, stdout: "model: anthropic/claude-sonnet-4\neffort: high" };
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", remote: null, size: { width: 340, height: 600 } });

  // 1. Empty connected stage renders subtle waiting prompt and hides once an agent arrives
  const emptyTree = o.render(m.cx);
  assert.deepEqual(texts(find(emptyTree, "stage-empty")), ["Waiting for routed requests\u2026"]);

  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "k1", name: "Work", provider: "anthropic", model: "claude-sonnet-4" }];
  o.routes.set(1, {
    id: 1,
    agent: "claude",
    model: "claude-sonnet-4",
    time: new Date().toISOString(),
    done: true,
    status: 200,
    tokens: 1200,
    ms: 450,
    tries: [{ id: "k1", name: "Work", provider: "anthropic", done: true, status: 200 }],
  });
  assert.equal(find(o.render(m.cx), "stage-empty"), null, "stage-empty hides once agents/accounts exist");

  // 2. Requests done-row second-line stat uses .truncate()
  const doneRowNode = find(o.render(m.cx), "req-row-1").__node;
  const line2Stat = doneRowNode.kids[1].__node.kids[0].__node;
  assert.ok(line2Stat.methods.has("truncate"), "done-row second-line stat uses .truncate()");

  // 3. Hovered CLI agent pill ⋯ button opens agent menu on left-click without toggling selectedAgent
  o.hoveredAgent = "claude";
  const pillTree = o.render(m.cx);
  const menuBtn = find(pillTree, "agent-menu-btn-claude").__node;
  assert.equal(menuBtn.args.tooltip, "Quick switch model / effort");
  assert.ok(menuBtn.methods.has("cursor_pointer") && menuBtn.methods.has("hover"));
  let stoppedDown = 0;
  let stoppedClick = 0;
  menuBtn.args.on_mouse_down({}, { ...m.cx, stop_propagation: () => { stoppedDown += 1; } });
  const spawnsBefore = m.cx.spawns.length;
  menuBtn.args.on_click({}, { ...m.cx, stop_propagation: () => { stoppedClick += 1; } });
  assert.equal(stoppedDown, 1, "left mouse down on ⋯ stops propagation");
  assert.equal(stoppedClick, 1, "left click on ⋯ stops propagation");
  assert.equal(o.selectedAgent, null, "clicking ⋯ does not toggle pill filter");
  for (const fn of m.cx.spawns.splice(spawnsBefore)) await fn(m.cx);
  assert.equal(o.agentMenu?.agent, "claude", "left-clicking ⋯ opens agent menu");
  assert.ok(execCalls.some((a) => a.join(" ").includes("'models' 'claude'")));
  o.closeMenus(m.cx);

  // 4. Add Gateway form Tab / Shift+Tab focus cycling in remote and url modes
  o.toggleGatewayMenu(m.cx);
  o.openAddGatewayForm(m.cx);
  assert.equal(o._gwFocusedField, "host");
  assert.equal(o._gwHostInput.is_focused(), true);

  const sendKey = (wrapId, keyEvent) => {
    const w = find(o.render(m.cx), wrapId).__node;
    w.args.on_key_down(keyEvent, { ...m.cx, stop_propagation() {} });
  };
  sendKey("gw-host-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "remotePort");
  assert.equal(o._gwRemotePortInput.is_focused(), true);
  assert.equal(o._gwHostInput.is_focused(), false);

  sendKey("gw-remote-port-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "name");
  assert.equal(o._gwNameInput.is_focused(), true);

  sendKey("gw-name-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "host", "Tab wraps from name back to host");
  assert.equal(o._gwHostInput.is_focused(), true);

  sendKey("gw-host-input-wrap", { keystroke: "shift-tab" });
  assert.equal(o._gwFocusedField, "name", "Shift+Tab wraps from host back to name");
  assert.equal(o._gwNameInput.is_focused(), true);

  sendKey("gw-name-input-wrap", { key: "Tab", modifiers: { shift: true } });
  assert.equal(o._gwFocusedField, "remotePort", "modifiers.shift + Tab moves backwards");
  assert.equal(o._gwRemotePortInput.is_focused(), true);

  o.setAddGatewayMode("url", m.cx);
  assert.equal(o._gwFocusedField, "url");
  sendKey("gw-url-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "apiKey");
  assert.equal(o._gwApiKeyInput.is_focused(), true);
  sendKey("gw-apikey-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "name");
  sendKey("gw-name-input-wrap", { keystroke: "tab" });
  assert.equal(o._gwFocusedField, "url");
  sendKey("gw-url-input-wrap", { keystroke: "shift-tab" });
  assert.equal(o._gwFocusedField, "name");
  o.cancelAddGateway(m.cx);

  // 5. Two-step delete confirmation cancels cleanly on popover background click or menu close
  o.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-a", kind: "remote", name: "Box A", remote: "box-a", baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-b", kind: "remote", name: "Box B", remote: "box-b", baseUrl: "http://127.0.0.1:3425" },
  ];
  let pop = find(o.render(m.cx), "gateway-menu-popover");
  find(pop, "del-gateway-remote-a").__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(o._pendingDeleteGatewayId, "remote-a");
  assert.deepEqual(texts(find(o.render(m.cx), "del-gateway-remote-a")), ["Remove?"]);
  // Clicking another gateway's delete arms that gateway instead of deleting either
  find(o.render(m.cx), "del-gateway-remote-b").__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(o._pendingDeleteGatewayId, "remote-b");
  assert.equal(o.gateways.length, 3);
  // Clicking popover body cancels pending delete
  find(o.render(m.cx), "gateway-menu-popover").__node.args.on_mouse_down({ stop_propagation() {} }, m.cx);
  assert.equal(o._pendingDeleteGatewayId, null);
  assert.deepEqual(texts(find(o.render(m.cx), "del-gateway-remote-b")), ["×"]);
  // Closing menu also clears pending delete
  find(o.render(m.cx), "del-gateway-remote-a").__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(o._pendingDeleteGatewayId, "remote-a");
  o.closeMenus(m.cx);
  assert.equal(o._pendingDeleteGatewayId, null);
  o.close();
});

test("agent menu SWR cache, in-flight dedup, write sync, targetEpoch isolation, and 120ms hover prefetch", async () => {
  let now = 1_700_000_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    let statusCalls = 0;
    let modelsCalls = 0;
    let claudeCalls = 0;
    let claudeEmpty = true;
    let modelReply = "gpt-6.2-sol";
    let effortReply = "max";
    let failRefresh = false;
    let gate = null;
    let modelsGate = null;

    const m = await loadMod({
      home: ROOT,
      exec: async (_cmd, args = []) => {
        const raw = args.join(" ");
        if (raw.includes("'codex' 'effort'")) {
          effortReply = /'effort' '([^']+)'/.exec(raw)?.[1] || effortReply;
          return { code: 0, stdout: "" };
        }
        if (raw.includes("'codex' 'codex/")) {
          modelReply = /'codex' '(codex\/[^']+)'/.exec(raw)?.[1].replace(/^codex\//, "") || modelReply;
          return { code: 0, stdout: "" };
        }
        if (raw.includes("'models' 'codex'")) {
          modelsCalls += 1;
          if (gate) await gate.promise;
          if (modelsGate) await modelsGate.promise;
          if (failRefresh) throw new Error("transient refresh error");
          return {
            code: 0,
            stdout: "  Codex\n  codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high/max\n  codex/gpt-6-astra  GPT-6 Astra  low/medium/high\n",
          };
        }
        if (raw.includes("'codex'")) {
          statusCalls += 1;
          if (gate) await gate.promise;
          if (failRefresh) throw new Error("transient status error");
          return { code: 0, stdout: `  Codex  ${modelReply}  ·  effort ${effortReply}  ~/.codex/config.toml\n` };
        }
        if (raw.includes("'models' 'claude'")) {
          if (claudeEmpty) return { code: 0, stdout: "" };
          return { code: 0, stdout: "  Claude\n  claude/sonnet-4  Sonnet 4\n" };
        }
        if (raw.includes("'claude'")) {
          claudeCalls += 1;
          if (claudeEmpty) return { code: 0, stdout: "" };
          return { code: 0, stdout: "  Claude  sonnet-4\n" };
        }
        return { code: 0, stdout: "" };
      },
    });
    const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } });
    o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "claude", color: "#d97757" }];

    // 1. Hovering < 120ms or leaving before 120ms never spawns CLI processes
    const pill = find(o.render(m.cx), "agent-pill-codex").__node;
    pill.args.on_hover(true, m.cx);
    m.cx.advance(100);
    assert.equal(statusCalls, 0);
    assert.equal(modelsCalls, 0);
    pill.args.on_hover(false, m.cx);
    m.cx.advance(100);
    assert.equal(statusCalls, 0, "cancelled hover prefetch never triggers CLI");

    // 2. Staying hovered >= 120ms warms in-flight fetch; opening menu concurrently deduplicates CLI calls
    gate = deferred();
    pill.args.on_hover(true, m.cx);
    m.cx.advance(120);
    assert.equal(statusCalls, 1);
    assert.equal(modelsCalls, 1);
    const openWhilePrefetch = o.openAgentMenu("codex", 0, m.cx);
    const openDup = o.openAgentMenu("codex", 0, m.cx);
    assert.equal(statusCalls, 1, "in-flight deduplication reuses pending status CLI call");
    assert.equal(modelsCalls, 1, "in-flight deduplication reuses pending models CLI call");
    assert.equal(o.agentMenu.loading, true);
    gate.resolve();
    gate = null;
    await Promise.all([openWhilePrefetch, openDup]);
    assert.equal(o.agentMenu.loading, false);
    assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
    assert.equal(o.agentMenu.currentEffort, "max");
    assert.equal(o.agentMenu.models.length, 2);

    // 2b. Reopening within 15s fresh TTL opens 0ms from cache without spawning CLI
    o.closeMenus(m.cx);
    now += 5_000;
    modelReply = "gpt-6-astra";
    effortReply = "high";
    await o.openAgentMenu("codex", 0, m.cx);
    assert.equal(statusCalls, 1, "fresh cache within 15s skips status CLI");
    assert.equal(modelsCalls, 1, "fresh cache within 15s skips models CLI");
    assert.equal(o.agentMenu.loading, false);
    assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");

    // 3. Reopening after 15s hits SWR cache immediately with loading: false, then refreshes silently in background
    o.closeMenus(m.cx);
    now += 11_000;
    gate = deferred();
    const swrOpen = o.openAgentMenu("codex", 0, m.cx);
    assert.equal(o.agentMenu.loading, false, "SWR cache opens interactively at 0ms without loading placeholder");
    assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
    assert.equal(o.agentMenu.currentEffort, "max");
    assert.equal(o.agentMenu.models.length, 2);
    assert.notEqual(find(o.render(m.cx), "pick-model-codex/gpt-6.2-sol"), null);
    gate.resolve();
    gate = null;
    await swrOpen;
    assert.equal(o.agentMenu.currentModel, "gpt-6-astra", "background refresh updates model silently");
    assert.equal(o.agentMenu.currentEffort, "high");

    // 4. Background SWR failure does not clobber cached menu with an error
    o.closeMenus(m.cx);
    now += 16_000;
    failRefresh = true;
    await o.openAgentMenu("codex", 0, m.cx);
    assert.equal(o.agentMenu.loading, false);
    assert.equal(o.agentMenu.error, "", "SWR keeps cached menu usable when background refresh throws");
    assert.equal(o.agentMenu.currentModel, "gpt-6-astra");
    failRefresh = false;

    // 5. setAgentEffort / setAgentModel sync cached state immediately on next open
    await o.setAgentEffort("codex", "medium", m.cx);
    await o.setAgentModel("codex", "codex/gpt-6.2-sol", m.cx);
    o.closeMenus(m.cx);
    gate = deferred();
    const afterWriteOpen = o.openAgentMenu("codex", 0, m.cx);
    assert.equal(o.agentMenu.loading, false);
    assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
    assert.equal(o.agentMenu.currentEffort, "medium");
    gate.resolve();
    gate = null;
    await afterWriteOpen;

    // 6. switchTarget isolates cache by targetEpoch
    o.switchTarget("http://127.0.0.1:3425", m.cx);
    o.offline = "";
    o.loaded = true;
    assert.equal(o._agentMenuCache.size, 0, "switchTarget clears old target cache");
    gate = deferred();
    const postSwitchOpen = o.openAgentMenu("codex", 0, m.cx);
    assert.equal(o.agentMenu.loading, true, "new targetEpoch does not reuse previous target cache");
    gate.resolve();
    gate = null;
    await postSwitchOpen;

    // 7. Hover prefetch applies 30s negative cache on empty/failing CLI, while explicit openAgentMenu still retries
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    o.closeMenus(m.cx);
    o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "claude", color: "#d97757" }];
    const claudePill = find(o.render(m.cx), "agent-pill-claude").__node;
    claudePill.args.on_hover(true, m.cx);
    m.cx.advance(120);
    await flushMicrotasks();
    assert.equal(claudeCalls, 1, "first hover prefetch runs CLI for claude");
    assert.equal(o._agentMenuInflight.size, 0);
    assert.equal(o._agentMenuFailAt.has(`${o.targetEpoch}:claude`), true);
    claudePill.args.on_hover(false, m.cx);
    now += 10_000;
    claudePill.args.on_hover(true, m.cx);
    m.cx.advance(120);
    assert.equal(claudeCalls, 1, "empty CLI response triggers 30s hover negative cache");
    claudePill.args.on_hover(false, m.cx);
    claudeEmpty = false;
    await o.openAgentMenu("claude", 1, m.cx);
    assert.equal(claudeCalls, 2, "explicit openAgentMenu retries even within 30s fail window");
    assert.equal(o.agentMenu.currentModel, "sonnet-4");
    assert.equal(o._agentMenuFailAt.has(`${o.targetEpoch}:claude`), false, "successful retry clears negative cache");
    o.closeMenus(m.cx);

    o._agentMenuCache.clear();
    o._agentMenuFailAt.clear();
    const codexBeforeErr = statusCalls;
    failRefresh = true;
    const codexPill = find(o.render(m.cx), "agent-pill-codex").__node;
    codexPill.args.on_hover(true, m.cx);
    m.cx.advance(120);
    await flushMicrotasks();
    assert.equal(statusCalls, codexBeforeErr + 1);
    assert.equal(o._agentMenuInflight.size, 0);
    assert.equal(o._agentMenuFailAt.has(`${o.targetEpoch}:codex`), true);
    codexPill.args.on_hover(false, m.cx);
    now += 10_000;
    codexPill.args.on_hover(true, m.cx);
    m.cx.advance(120);
    assert.equal(statusCalls, codexBeforeErr + 1, "CLI rejection triggers 30s hover negative cache");
    codexPill.args.on_hover(false, m.cx);
    failRefresh = false;
    await o.openAgentMenu("codex", 0, m.cx);
    assert.equal(statusCalls, codexBeforeErr + 2, "explicit openAgentMenu retries after CLI rejection");

    // 8. Concurrent write while cache is empty skips writing stale pre-write fetch into _agentMenuCache
    o.closeMenus(m.cx);
    o._agentMenuCache.clear();
    modelsGate = deferred();
    const raceFetch = o.fetchAgentMenuData("codex");
    await o.setAgentModel("codex", "codex/gpt-6.2-sol", m.cx);
    modelsGate.resolve();
    modelsGate = null;
    await raceFetch;
    assert.equal(o._agentMenuCache.has(`${o.targetEpoch}:codex`), false, "stale pre-write fetch does not populate empty cache");

    o.close();
  } finally {
    Date.now = realNow;
  }
});

test("long agent pill name yields width to flow ⋯ button on hover without overlap while narrow Magpie stays untruncated", async () => {
  const m = await loadMod({
    home: ROOT,
    theme: { foreground: "#f4f4f5", muted: "#71717a", raised: "#27272a", hover: "#3f3f46", selected: "#1d4ed8", border: "#3f3f46", canvas: "#18181b", surface: "#18181b", background: "#09090b", accent: "#60a5fa" },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } });
  o.agents = [
    { id: "antigravity", color: "#5aa66c" },
    { id: "magpie", color: "#00a6b0" },
  ];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-6.2-sol" }];

  // Resting state: Antigravity fits cleanly and label container uses flex_1
  const restTree = o.render(m.cx);
  const restPillEl = find(restTree, "agent-pill-antigravity");
  const restPill = restPillEl.__node;
  const restLabelNode = restPill.kids[1].__node;
  assert.ok(restLabelNode.methods.has("flex_1"), "agent name container uses flex_1");
  assert.ok(restLabelNode.methods.has("min_w") && restLabelNode.methods.has("overflow_hidden") && restLabelNode.methods.has("whitespace_nowrap"));
  const restText = texts(restPillEl).find((s) => s.startsWith("Anti"));
  assert.equal(restText, "Antigravity");
  assert.equal(find(restTree, "agent-menu-btn-antigravity"), null);

  // Hovered CLI pill: flow ⋯ button appears without absolute/right and shortens name budget
  o.hoveredAgent = "antigravity";
  const hoverTree = o.render(m.cx);
  const hoverPill = find(hoverTree, "agent-pill-antigravity").__node;
  const btn = find(hoverTree, "agent-menu-btn-antigravity").__node;
  assert.equal(btn.methods.has("absolute"), false, "⋯ button is a flex child, not absolute");
  assert.equal(btn.methods.has("right"), false, "⋯ button does not use right() offset");
  assert.ok(btn.methods.has("flex_none"), "⋯ button uses flex_none");
  assert.equal(btn.args.text_color, "#f4f4f5", "⋯ button uses foreground text_color for contrast");
  const hoverText = texts(hoverPill.kids[1])[0];
  assert.ok(hoverText.endsWith("\u2026") && hoverText.length < restText.length, `expected truncated label < ${restText}, got ${hoverText}`);

  // Narrow W=251 resting Magpie stays untruncated, while hovered Antigravity elides with flow ⋯
  o.hoveredAgent = null;
  o.size = { width: 251, height: 600 };
  const narrowRestTree = o.render(m.cx);
  assert.ok(texts(find(narrowRestTree, "agent-pill-magpie")).includes("Magpie"), "Magpie remains untruncated at W=251");
  const narrowRestAnti = texts(find(narrowRestTree, "agent-pill-antigravity").__node.kids[1])[0];
  o.hoveredAgent = "antigravity";
  const narrowHoverTree = o.render(m.cx);
  const narrowBtn = find(narrowHoverTree, "agent-menu-btn-antigravity").__node;
  const narrowHoverAnti = texts(find(narrowHoverTree, "agent-pill-antigravity").__node.kids[1])[0];
  assert.equal(narrowBtn.methods.has("absolute"), false, "narrow ⋯ button uses flex layout, not absolute");
  assert.ok(narrowBtn.methods.has("flex_none"), "narrow ⋯ button uses flex_none");
  assert.ok(narrowHoverAnti.endsWith("\u2026") && narrowHoverAnti.length < narrowRestAnti.length, `expected narrow hovered Antigravity truncated < ${narrowRestAnti}, got ${narrowHoverAnti}`);

  // Short-name CLI agents (Claude / Codex) at W=336 keep full names on hover without collapsing to 1-2 chars
  o.hoveredAgent = null;
  o.size = { width: 336, height: 600 };
  o.agents = [
    { id: "claude", color: "#d97757" },
    { id: "codex", color: "#5e95d7" },
  ];
  o.offline = "Connecting to Magpie…";
  const roW = o.geometry().agentW;
  o.offline = "";
  const rwW = o.geometry().agentW;
  assert.ok(rwW > roW, `expected writable geoCache invalidation to widen agentW (${rwW} > ${roW})`);

  for (const [id, expectedLabel] of [["claude", "Claude"], ["codex", "Codex"]]) {
    o.hoveredAgent = id;
    const t = o.render(m.cx);
    const pill = find(t, `agent-pill-${id}`).__node;
    const menuBtn = find(t, `agent-menu-btn-${id}`).__node;
    assert.equal(texts(pill.kids[1])[0], expectedLabel, `${expectedLabel} stays untruncated on hover at W=336`);
    assert.equal(menuBtn.methods.has("absolute"), false);
    assert.ok(menuBtn.methods.has("flex_none"));
  }

  o.close();
});

test("StageView cross-view owner isolation routes spawnAction and timers to root Routing view", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const raw = args.join(" ");
      if (raw.includes("'models' 'codex'")) {
        return { code: 0, stdout: "  Codex\n  codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high\n" };
      }
      if (raw.includes("'codex'")) {
        return { code: 0, stdout: "  Codex  gpt-6.2-sol  ·  effort high\n" };
      }
      return { code: 0, stdout: "" };
    },
  });

  const stageEnts = [];
  const afterOwners = [];
  const spawnOwners = [];
  const rootSpawnCalls = [];
  let rootNotifies = 0;
  let stageEntityNotifies = 0;
  let stageOwnNotifies = 0;
  const rootCx = m.cx;
  const origAfter = rootCx.timer.after;
  rootCx.timer.after = (ms, fn, opts) => {
    afterOwners.push(opts?.owner);
    return origAfter(ms, fn, opts);
  };
  rootCx.spawn = (fn, opts) => {
    spawnOwners.push(opts?.owner);
    rootSpawnCalls.push(() => fn(rootCx));
  };
  rootCx.notify = (target) => {
    if (target && stageEnts.includes(target)) stageEntityNotifies += 1;
    else { rootNotifies += 1; rootCx.redraws += 1; }
  };
  let stageCx;
  rootCx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, stageCx);
    const ent = { view, set_props(p) { view.update?.(p); }, release: () => true };
    stageEnts.push(ent);
    return ent;
  };

  let o;
  stageCx = {
    spawns: [],
    stops: 0,
    stop_propagation() { this.stops += 1; },
    notify(target) {
      if (target && stageEnts.includes(target)) stageEntityNotifies += 1;
      else stageOwnNotifies += 1;
    },
    spawn(fn, opts) {
      const targetCx = opts?.owner === o ? rootCx : stageCx;
      stageCx.spawns.push(() => fn(targetCx));
    },
    timer: {
      every: rootCx.timer.every,
      after: (ms, fn, opts) => {
        afterOwners.push(opts?.owner);
        return origAfter(ms, () => fn(opts?.owner === o ? rootCx : stageCx), opts);
      },
    },
  };

  o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  rootSpawnCalls.length = 0;
  spawnOwners.length = 0;

  // Hover in StageView routes prefetch via o._asyncCx (rootCx) and binds { owner: o }
  o.hoveredAgent = "codex";
  let stageTree = o._stageEntity.view.render(stageCx);
  find(stageTree, "agent-pill-codex").__node.args.on_hover(true, stageCx);
  assert.equal(afterOwners.at(-1), o, "hover prefetch timer binds owner to root Routing view");
  o.cancelAgentMenuPrefetch();

  // Left-click ⋯ in StageView dispatches via o._asyncCx (rootCx) with { owner: o } so openAgentMenu immediately redraws Routing
  const btn = find(stageTree, "agent-menu-btn-codex").__node;
  const rBeforeClick = rootNotifies;
  const sBeforeClick = stageOwnNotifies;
  btn.args.on_click({}, stageCx);
  assert.equal(stageCx.spawns.length, 0, "StageView click dispatches via o._asyncCx instead of stageCx.spawn");
  assert.equal(rootSpawnCalls.length, 1, "StageView click dispatches through rootCx.spawn");
  assert.equal(spawnOwners.at(-1), o, "spawnAction binds owner to root Routing view");
  const clickTask = rootSpawnCalls.shift()();
  assert.ok(rootNotifies > rBeforeClick, "openAgentMenu notifies root Routing view at 0ms");
  assert.equal(stageOwnNotifies, sBeforeClick, "openAgentMenu does not notify only StageView");
  assert.equal(afterOwners.at(-1), o, "focus timer in openAgentMenu binds owner to root Routing view");
  assert.notEqual(find(o.render(rootCx), "agent-menu-popover"), null, "root Routing view draws #agent-menu-popover immediately");
  await clickTask;
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.equal(stageOwnNotifies, sBeforeClick, "post-load notify still targets root Routing view");

  // Right-click agent pill in StageView also dispatches via o._asyncCx (rootCx) and redraws Routing immediately
  o.closeMenus(rootCx);
  o._agentMenuCache.clear();
  o.hoveredAgent = "codex";
  stageTree = o._stageEntity.view.render(stageCx);
  const rBeforeRight = rootNotifies;
  const sBeforeRight = stageOwnNotifies;
  find(stageTree, "agent-pill-codex").__node.args.on_mouse_down({}, stageCx);
  assert.equal(stageCx.spawns.length, 0, "StageView right-click dispatches via o._asyncCx instead of stageCx.spawn");
  assert.equal(rootSpawnCalls.length, 1);
  assert.equal(spawnOwners.at(-1), o);
  const rightTask = rootSpawnCalls.shift()();
  assert.ok(rootNotifies > rBeforeRight, "right-click openAgentMenu notifies root Routing view at 0ms");
  assert.equal(stageOwnNotifies, sBeforeRight);
  assert.notEqual(find(o.render(rootCx), "agent-menu-popover"), null);
  await rightTask;
  o.close();
});

test("HTTP fast path unlocks cold agent menu before CLI settles, then CLI calibrates effort/visibility without clobbering writes", async () => {
  let cliGate = null;
  let fastGate = null;
  let cliStatusCalls = 0;
  let cliModelsCalls = 0;
  let fastAgentModelsCalls = 0;
  let fastModelsCalls = 0;
  let fastModel = "gpt-6-astra";
  const curlCalls = [];

  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const raw = args.join(" ");
      if (cmd === "curl") {
        curlCalls.push(args);
        const url = String(args.at(-1) || "");
        if (url.endsWith("/v1/magpie/agent-models")) {
          fastAgentModelsCalls += 1;
          if (fastGate) await fastGate.promise;
          return { code: 0, stdout: JSON.stringify({ agents: { codex: { model: fastModel } } }) };
        }
        if (url.endsWith("/v1/models")) {
          fastModelsCalls += 1;
          if (fastGate) await fastGate.promise;
          return {
            code: 0,
            stdout: JSON.stringify({
              data: [
                { id: "codex/gpt-6-astra", magpie_label: "GPT-6 Astra", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
                { id: "codex/hidden-model", display_name: "Hidden Model", reasoning_levels: ["medium"] },
              ],
            }),
          };
        }
      }
      if (raw.includes("'codex' 'codex/hidden-model'")) {
        fastModel = "hidden-model";
        return { code: 0, stdout: "  Codex  hidden-model  ·  effort medium\n" };
      }
      if (raw.includes("'models' 'codex'")) {
        cliModelsCalls += 1;
        if (cliGate) await cliGate.promise;
        return {
          code: 0,
          stdout: "  Codex\n  codex/gpt-6-astra  GPT-6 Astra  low/medium/high\n",
        };
      }
      if (raw.includes("'codex'")) {
        cliStatusCalls += 1;
        if (cliGate) await cliGate.promise;
        return { code: 0, stdout: "  Codex  gpt-6-astra  ·  effort high\n" };
      }
      return { code: 0, stdout: "" };
    },
  });

  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 368, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];

  // 1. Cold start: HTTP fast path resolves while CLI is still running
  cliGate = deferred();
  const openP = o.openAgentMenu("codex", 0, m.cx);
  assert.equal(o.agentMenu.loading, true);
  await flushMicrotasks();
  assert.equal(fastAgentModelsCalls, 1);
  assert.equal(fastModelsCalls, 1);
  assert.ok(curlCalls.every((a) => a.includes("--proto") && a.includes("=http,https") && a.includes("--proto-redir")));
  assert.equal(o.agentMenu.loading, false, "HTTP fast path clears loading placeholder before CLI resolves");
  assert.equal(o.agentMenu.currentModel, "gpt-6-astra");
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/hidden-model"]);
  assert.deepEqual(o.agentMenu.models.map((x) => x.efforts), [["low", "high"], ["medium"]]);
  assert.equal(texts(find(o.render(m.cx), "agent-menu-popover")).includes("Loading agent config…"), false);
  assert.notEqual(find(o.render(m.cx), "pick-model-codex/gpt-6-astra"), null);

  // Authoritative CLI settles: effort and per-agent visibility are calibrated silently
  cliGate.resolve();
  cliGate = null;
  await openP;
  assert.equal(cliStatusCalls, 1);
  assert.equal(cliModelsCalls, 1);
  assert.equal(o.agentMenu.currentEffort, "high", "CLI calibrates effort");
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra"], "CLI calibrates per-agent visible models");

  // 2. Concurrent write after fast path renders is preserved when CLI finishes
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  cliGate = deferred();
  const raceOpen = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  assert.equal(o.agentMenu.loading, false);
  await o.setAgentModel("codex", "codex/hidden-model", m.cx);
  assert.equal(o.agentMenu.currentModel, "hidden-model");
  cliGate.resolve();
  cliGate = null;
  await raceOpen;
  assert.equal(o.agentMenu.currentModel, "hidden-model", "CLI completion does not roll back write made during fast load");
  assert.equal(o.agentMenu.currentEffort, "medium");

  // 3. Slow fast-path resolving after CLI never overwrites authoritative CLI list
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  fastGate = deferred();
  await o.openAgentMenu("codex", 0, m.cx);
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra"]);
  fastGate.resolve();
  fastGate = null;
  await flushMicrotasks();
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra"], "late fast-path never clobbers CLI result");

  o.close();
});

test("setAgentModel skips redundant second CLI by preferring HTTP agent-models, write stdout, or normalized modelId", async () => {
  let httpAgentModel = { model: "gpt-6-astra", effort: "high" };
  let httpOk = true;
  let writeStdout = "";
  const magpieCalls = [];
  const curlUrls = [];

  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const raw = args.join(" ");
      if (cmd === "curl") {
        const url = String(args.at(-1) || "");
        curlUrls.push(url);
        if (url.endsWith("/v1/magpie/agent-models")) {
          if (!httpOk) return { code: 7, stdout: "", stderr: "refused" };
          return { code: 0, stdout: JSON.stringify({ agents: { codex: httpAgentModel } }) };
        }
        return { code: 0, stdout: "" };
      }
      if (raw.includes("magpie")) {
        magpieCalls.push(raw);
        if (raw.includes("'codex' 'codex/")) return { code: 0, stdout: writeStdout };
      }
      return { code: 0, stdout: "" };
    },
  });

  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 368, height: 600 } });
  o.agentMenu = { agent: "codex", cliAgent: "codex", gen: 1, loading: false, busy: "", error: "", currentModel: "gpt-6.2-sol", currentEffort: "low", models: [] };

  // 1. HTTP agent-models available -> prefers HTTP over write stdout, 1 CLI call + 1 fast curl, 0 status CLI
  writeStdout = "  Codex  stale-stdout  ·  effort low\n";
  await o.setAgentModel("codex", "codex/gpt-6-astra", m.cx);
  assert.equal(magpieCalls.length, 1, "only the write CLI command runs");
  assert.ok(curlUrls.some((u) => u.endsWith("/v1/magpie/agent-models")));
  assert.equal(o.agentMenu.currentModel, "gpt-6-astra");
  assert.equal(o.agentMenu.currentEffort, "high");

  // 2. HTTP unreachable + write stdout carries status -> falls back to write stdout, 1 CLI call, 0 status CLI
  magpieCalls.length = 0;
  curlUrls.length = 0;
  httpOk = false;
  writeStdout = "  Codex  gpt-6.2-sol  ·  effort max\n";
  await o.setAgentModel("codex", "codex/gpt-6.2-sol", m.cx);
  assert.equal(magpieCalls.length, 1);
  assert.equal(curlUrls.length, 1);
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.equal(o.agentMenu.currentEffort, "max");

  // 3. HTTP unreachable and write stdout empty -> 1 CLI call, normalized modelId fallback
  magpieCalls.length = 0;
  writeStdout = "";
  httpOk = false;
  await o.setAgentModel("codex", "codex/gpt-6-astra", m.cx);
  assert.equal(magpieCalls.length, 1, "unreachable HTTP never falls back to a second 108MB CLI");
  assert.equal(o.agentMenu.currentModel, "gpt-6-astra");

  o.close();
});

test("fetchAgentMenuFast normalizes efforts and preserves fast models with diagnostic error on CLI empty or masked failure", async () => {
  let cliGate = null;
  let cliMode = "empty";

  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const raw = args.join(" ");
      if (cmd === "curl") {
        const url = String(args.at(-1) || "");
        if (url.endsWith("/v1/magpie/agent-models")) {
          return { code: 0, stdout: JSON.stringify({ agents: { codex: { model: "gpt-6-astra" } } }) };
        }
        if (url.endsWith("/v1/models")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: [
                {
                  id: "codex/gpt-6-astra",
                  magpie_label: "GPT-6 Astra",
                  supported_reasoning_levels: [{ effort: "HIGH" }, { bad: 1 }, { effort: " low " }, { effort: "high" }, { effort: "" }],
                },
                {
                  id: "codex/gpt-6.2-sol",
                  magpie_label: "GPT-6.2 Sol",
                  supported_reasoning_levels: [],
                  reasoning_levels: ["medium", "max"],
                },
              ],
            }),
          };
        }
      }
      if (raw.includes("'models' 'codex'") || raw.includes("'codex'")) {
        if (cliGate) await cliGate.promise;
        if (cliMode === "throw") throw new Error("secret-host.internal CLI crash");
        return { code: 0, stdout: "" };
      }
      return { code: 0, stdout: "" };
    },
  });

  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false, size: { width: 368, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];

  // 1. efforts normalization + fastApplied with empty CLI keeps fast list and sets diagnostic error
  cliGate = deferred();
  const pEmpty = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  assert.equal(o.agentMenu.loading, false);
  assert.deepEqual(o.agentMenu.models[0].efforts, ["high", "low"]);
  assert.deepEqual(o.agentMenu.models[1].efforts, ["medium", "max"]);
  const redrawsBeforeSettle = m.cx.redraws;
  cliGate.resolve();
  cliGate = null;
  await pEmpty;
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"], "fast list stays clickable after empty CLI");
  assert.ok(o.agentMenu.error.length > 0, "empty CLI sets diagnostic error when fast path applied");
  assert.ok(m.cx.redraws > redrawsBeforeSettle, "cx.notify runs after empty CLI updates diagnostic error");
  assert.notEqual(find(o.render(m.cx), "pick-model-codex/gpt-6-astra"), null);

  // 2. fastApplied + CLI throw in unmasked and masked modes
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  cliMode = "throw";
  cliGate = deferred();
  const pUnmaskedErr = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  cliGate.resolve();
  cliGate = null;
  await pUnmaskedErr;
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"], "fast list stays clickable on unmasked CLI error");
  assert.match(o.agentMenu.error, /secret-host\.internal CLI crash/);

  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  o.masked = true;
  cliGate = deferred();
  const pMaskedErr = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  cliGate.resolve();
  cliGate = null;
  await pMaskedErr;
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"], "fast list stays clickable on masked CLI error");
  assert.equal(o.agentMenu.error, "Failed to sync CLI status");
  assert.equal(o.agentMenu.error.includes("secret-host.internal"), false);

  o.close();
});

test("spawnAction, scheduleAgentMenuPrefetch, and openAgentMenu fall back cleanly when host spawn/timer.after reject { owner }", async () => {
  let cliModelsCalls = 0;
  let cliGate = null;
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const raw = args.join(" ");
      if (raw.includes("'models' 'codex'")) {
        cliModelsCalls += 1;
        if (cliGate) await cliGate.promise;
        return { code: 0, stdout: "  Codex\n  codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high\n" };
      }
      if (raw.includes("'codex'")) {
        return { code: 0, stdout: "  Codex  gpt-6.2-sol  ·  effort high\n" };
      }
      return { code: 0, stdout: "" };
    },
  });

  const rootCx = m.cx;
  const origAfter = rootCx.timer.after;
  const strictSpawnCalls = [];
  const fallbackSpawnCalls = [];
  const strictAfterCalls = [];
  const fallbackAfterCalls = [];
  const spawnedCxNotifies = [];
  let stageCx;

  rootCx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, stageCx);
    return { view, set_props(p) { view.update?.(p); }, release: () => true };
  };

  const makeStrictTimerAfter = (delegate) => function after(ms, fn, opts) {
    if (arguments.length >= 3 && opts !== undefined) {
      strictAfterCalls.push({ ms, opts });
      throw new TypeError("timer.after() expected 2 arguments, got 3");
    }
    fallbackAfterCalls.push(ms);
    return delegate(ms, fn);
  };

  rootCx.timer.after = makeStrictTimerAfter(origAfter);

  const spawnedCx = {
    notify() { spawnedCxNotifies.push(true); },
    timer: {
      every: rootCx.timer.every,
      after: makeStrictTimerAfter(origAfter),
    },
  };

  rootCx.spawn = function spawn(fn, opts) {
    if (arguments.length >= 2 && opts !== undefined) {
      strictSpawnCalls.push(opts);
      throw new TypeError("spawn() expected 1 argument, got 2");
    }
    fallbackSpawnCalls.push(() => fn(spawnedCx));
  };

  stageCx = {
    stops: 0,
    stop_propagation() { this.stops += 1; },
    notify() {},
    spawn() { throw new Error("StageView spawn should not be used when _asyncCx exists"); },
    timer: { every: rootCx.timer.every, after: makeStrictTimerAfter(origAfter) },
  };

  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o._menuFocus = { calls: 0, focus() { this.calls += 1; } };
  fallbackSpawnCalls.length = 0;

  // 1. scheduleAgentMenuPrefetch falls back from 3-arg timer.after(..., { owner }) to 2-arg timer.after
  o.hoveredAgent = "codex";
  let stageTree = o._stageEntity.view.render(stageCx);
  find(stageTree, "agent-pill-codex").__node.args.on_hover(true, stageCx);
  assert.equal(strictAfterCalls.length, 1);
  assert.deepEqual(fallbackAfterCalls, [120], "prefetch timer falls back to 2-arg timer.after(120, cb)");
  rootCx.advance(120);
  await flushMicrotasks();
  assert.equal(cliModelsCalls, 1, "2-arg fallback prefetch timer runs fetchAgentMenuData");
  assert.ok(o._agentMenuCache.size > 0);

  // 2. Click ⋯: spawnAction falls back to 1-arg spawn, openAgentMenu focus timer falls back to 2-arg timer.after,
  //    and notifyMenu redraws root Routing via this._asyncCx.notify() at 0ms and after async load
  o._agentMenuCache.clear();
  cliGate = deferred();
  const redrawsBefore = rootCx.redraws;
  const btn = find(stageTree, "agent-menu-btn-codex").__node;
  btn.args.on_click({}, stageCx);
  assert.equal(strictSpawnCalls.length, 1);
  assert.equal(fallbackSpawnCalls.length, 1, "spawnAction falls back to 1-arg cx.spawn(run)");
  const openTask = fallbackSpawnCalls.shift()();
  assert.ok(rootCx.redraws > redrawsBefore, "openAgentMenu calls this._asyncCx.notify() immediately");
  assert.ok(spawnedCxNotifies.length >= 1, "openAgentMenu also notifies spawned cx");
  assert.equal(strictAfterCalls.length, 2);
  assert.deepEqual(fallbackAfterCalls, [120, 0], "openAgentMenu focus timer falls back to 2-arg timer.after(0, cb)");
  assert.notEqual(find(o.render(rootCx), "agent-menu-popover"), null, "#agent-menu-popover opens under fallback");

  rootCx.advance(0);
  assert.equal(o._menuFocus.calls, 1, "2-arg fallback focus timer focuses menu");

  const redrawsMid = rootCx.redraws;
  cliGate.resolve();
  cliGate = null;
  await openTask;
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.ok(rootCx.redraws > redrawsMid, "openAgentMenu notifies this._asyncCx after CLI settle");

  // 3. Direct run(cx) fallback when even 1-arg spawn throws
  o.closeMenus(rootCx);
  o._agentMenuCache.clear();
  rootCx.spawn = () => { throw new TypeError("spawn disabled"); };
  const redrawsDirectBefore = rootCx.redraws;
  stageTree = o._stageEntity.view.render(stageCx);
  find(stageTree, "agent-pill-codex").__node.args.on_mouse_down({}, stageCx);
  assert.ok(rootCx.redraws > redrawsDirectBefore, "direct run(cx) fallback opens popover and notifies root Routing");
  assert.notEqual(find(o.render(rootCx), "agent-menu-popover"), null);
  await flushMicrotasks();

  o.close();
});

test("StageView click ⋯ and right-click redraw root Routing via _rootCx at 0ms under real gpui-kit dynamic initCx semantics", async () => {
  let cliGate = null;
  const bootGate = deferred();
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const raw = args.join(" ");
      if (raw.includes("'models' 'codex'")) {
        if (cliGate) await cliGate.promise;
        return { code: 0, stdout: "  Codex\n  codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high\n" };
      }
      if (raw.includes("'codex'")) {
        if (cliGate) await cliGate.promise;
        return { code: 0, stdout: "  Codex  gpt-6.2-sol  ·  effort high\n" };
      }
      return { code: 0, stdout: "" };
    },
  });
  m.env.readTextFile = async () => {
    await bootGate.promise;
    throw new Error("ENOENT");
  };

  // Model gpui-kit.d.ts:401-407:
  // - initCx (_asyncCx) is unbound and resolves whichever view is currently running.
  // - A task cx created via cx.spawn(cb) inside Routing.init() is permanently owned by Routing.
  let runningView = "Routing";
  const runAs = (view, fn) => {
    const prev = runningView;
    runningView = view;
    try { return fn(); } finally { runningView = prev; }
  };

  let routingRedraws = 0;
  let rootTaskNotifies = 0;
  let stageRedraws = 0;
  let latestRoutingTree = null;
  let latestStageTree = null;
  const stageEnts = [];
  const rootTaskSpawns = [];
  const stageTaskSpawns = [];
  const initCx = m.cx;
  const origAfter = initCx.timer.after;
  let o = null;
  let stageDynamicCx = null;

  const makeBoundCx = (ownerView) => {
    const boundCx = {
      stops: 0,
      stop_propagation() { this.stops += 1; },
      sleep: async () => {},
      notify(target) {
        if (target && stageEnts.includes(target)) {
          stageRedraws += 1;
          if (target._mounted) {
            latestStageTree = runAs("StageView", () => target.view.render(stageDynamicCx));
          }
          return;
        }
        if (ownerView === "Routing") {
          rootTaskNotifies += 1;
          routingRedraws += 1;
          if (o && !o._closed) {
            latestRoutingTree = runAs("Routing", () => o.render(initCx));
          }
        } else {
          stageRedraws += 1;
          if (stageEnts[0]?._mounted) {
            latestStageTree = runAs("StageView", () => stageEnts[0].view.render(stageDynamicCx));
          }
        }
      },
      spawn(fn) {
        const childCx = makeBoundCx(ownerView);
        const queue = ownerView === "Routing" ? rootTaskSpawns : stageTaskSpawns;
        queue.push(() => runAs(ownerView, () => fn(childCx)));
      },
      timer: {
        every: initCx.timer.every,
        after(ms, cb) {
          return origAfter(ms, () => runAs(ownerView, () => cb(boundCx)));
        },
      },
    };
    return boundCx;
  };

  initCx.notify = (target) => {
    if (target && stageEnts.includes(target)) {
      stageRedraws += 1;
      if (target._mounted) {
        latestStageTree = runAs("StageView", () => target.view.render(stageDynamicCx));
      }
      return;
    }
    if (runningView === "Routing") {
      routingRedraws += 1;
      if (o && !o._closed) {
        latestRoutingTree = runAs("Routing", () => o.render(initCx));
      }
    } else {
      stageRedraws += 1;
    }
  };
  initCx.spawn = (fn) => {
    const ownerAtSpawn = runningView;
    const taskCx = makeBoundCx(ownerAtSpawn);
    const queue = ownerAtSpawn === "Routing" ? rootTaskSpawns : stageTaskSpawns;
    queue.push(() => runAs(ownerAtSpawn, () => fn(taskCx)));
  };
  initCx.timer.after = (ms, cb) => {
    const ownerAtSchedule = runningView;
    const taskCx = makeBoundCx(ownerAtSchedule);
    return origAfter(ms, () => runAs(ownerAtSchedule, () => cb(taskCx)));
  };

  stageDynamicCx = {
    stops: 0,
    stop_propagation() { this.stops += 1; },
    notify(target) {
      if (target && stageEnts.includes(target)) {
        stageRedraws += 1;
        if (target._mounted) {
          latestStageTree = runAs("StageView", () => target.view.render(stageDynamicCx));
        }
        return;
      }
      if (runningView === "Routing") {
        routingRedraws += 1;
        if (o && !o._closed) latestRoutingTree = runAs("Routing", () => o.render(initCx));
      } else {
        stageRedraws += 1;
      }
    },
    spawn(fn) {
      const ownerAtSpawn = runningView;
      const taskCx = makeBoundCx(ownerAtSpawn);
      const queue = ownerAtSpawn === "Routing" ? rootTaskSpawns : stageTaskSpawns;
      queue.push(() => runAs(ownerAtSpawn, () => fn(taskCx)));
    },
    timer: {
      every: initCx.timer.every,
      after(ms, cb) {
        const ownerAtSchedule = runningView;
        const taskCx = makeBoundCx(ownerAtSchedule);
        return origAfter(ms, () => runAs(ownerAtSchedule, () => cb(taskCx)));
      },
    },
  };

  initCx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    runAs("StageView", () => view.init?.(initProps, stageDynamicCx));
    const ent = {
      view,
      _mounted: false,
      set_props(p) { runAs("StageView", () => view.update?.(p)); },
      release: () => true,
    };
    stageEnts.push(ent);
    return ent;
  };

  o = runAs("Routing", () => m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } }));
  // Run Routing.init()'s spawned boot task synchronously up to its first await so _rootCx is captured.
  assert.ok(rootTaskSpawns.length >= 1, "Routing.init() spawns boot task");
  const bootTaskPromise = rootTaskSpawns.shift()();
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.offline = "";
  latestRoutingTree = runAs("Routing", () => o.render(initCx));
  o._stageEntity._mounted = true;
  latestStageTree = runAs("StageView", () => o._stageEntity.view.render(stageDynamicCx));

  // Hover pill inside StageView only (never move mouse over root Routing view).
  runAs("StageView", () => {
    find(latestStageTree, "agent-pill-codex").__node.args.on_hover(true, stageDynamicCx);
  });
  o.cancelAgentMenuPrefetch();
  latestStageTree = runAs("StageView", () => o._stageEntity.view.render(stageDynamicCx));

  // 1. Left-click ⋯ in StageView without any mouse movement / root hover.
  cliGate = deferred();
  const rBeforeClick = routingRedraws;
  const rtBeforeClick = rootTaskNotifies;
  runAs("StageView", () => {
    find(latestStageTree, "agent-menu-btn-codex").__node.args.on_click({}, stageDynamicCx);
  });
  const clickTasks = [...rootTaskSpawns.splice(0), ...stageTaskSpawns.splice(0)];
  assert.equal(clickTasks.length, 1);
  const clickDone = clickTasks[0]();
  assert.ok(routingRedraws > rBeforeClick, "clicking ⋯ in StageView triggers root Routing redraw at 0ms without mouse move");
  assert.ok(rootTaskNotifies > rtBeforeClick, "clicking ⋯ in StageView calls rootTaskCx.notify() at 0ms");
  assert.notEqual(find(latestRoutingTree, "agent-menu-popover"), null, "root Routing renders #agent-menu-popover at 0ms");

  const rAfterClick0ms = routingRedraws;
  const rtAfterClick0ms = rootTaskNotifies;
  cliGate.resolve();
  cliGate = null;
  await clickDone;
  assert.ok(routingRedraws > rAfterClick0ms, "CLI settle redraws root Routing view without mouse move");
  assert.ok(rootTaskNotifies > rtAfterClick0ms, "CLI settle calls rootTaskCx.notify()");
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");

  // 2. Right-click agent-pill in StageView without any mouse movement / root hover.
  runAs("Routing", () => o.closeMenus(initCx));
  o._agentMenuCache.clear();
  o.hoveredAgent = "codex";
  latestRoutingTree = runAs("Routing", () => o.render(initCx));
  latestStageTree = runAs("StageView", () => o._stageEntity.view.render(stageDynamicCx));

  cliGate = deferred();
  const rBeforeRight = routingRedraws;
  const rtBeforeRight = rootTaskNotifies;
  runAs("StageView", () => {
    find(latestStageTree, "agent-pill-codex").__node.args.on_mouse_down({}, stageDynamicCx);
  });
  const rightTasks = [...rootTaskSpawns.splice(0), ...stageTaskSpawns.splice(0)];
  assert.equal(rightTasks.length, 1);
  const rightDone = rightTasks[0]();
  assert.ok(routingRedraws > rBeforeRight, "right-clicking agent-pill in StageView triggers root Routing redraw at 0ms without mouse move");
  assert.ok(rootTaskNotifies > rtBeforeRight, "right-clicking agent-pill calls rootTaskCx.notify() at 0ms");
  assert.notEqual(find(latestRoutingTree, "agent-menu-popover"), null, "root Routing renders #agent-menu-popover on right-click at 0ms");

  const rAfterRight0ms = routingRedraws;
  const rtAfterRight0ms = rootTaskNotifies;
  cliGate.resolve();
  cliGate = null;
  await rightDone;
  assert.ok(routingRedraws > rAfterRight0ms, "CLI settle after right-click redraws root Routing view");
  assert.ok(rootTaskNotifies > rtAfterRight0ms, "CLI settle after right-click calls rootTaskCx.notify()");
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");

  o.close();
  bootGate.resolve();
  await bootTaskPromise.catch(() => {});
});

test("agent menu preserves post-write model/effort across inflight close+reopen, partial CLI failures, fast effort, and short model labels", async () => {
  let cliGate = null;
  let statusRes = { code: 0, stdout: "  Codex  gpt-6-astra  ·  effort low\n" };
  let modelsRes = { code: 0, stdout: "  Codex\n  codex/gpt-6-astra  GPT-6 Astra  low/high\n  codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high\n" };
  let fastModel = "gpt-6-astra";
  let fastEffort = "low";
  let includeLabels = false;
  let cliStatusCalls = 0;

  const m = await loadMod({
    home: ROOT,
    exec: async (cmd, args = []) => {
      const raw = args.join(" ");
      if (cmd === "curl") {
        const url = String(args.at(-1) || "");
        if (url.endsWith("/v1/magpie/agent-models")) {
          return { code: 0, stdout: JSON.stringify({ agents: { codex: { model: fastModel, effort: fastEffort } } }) };
        }
        if (url.endsWith("/v1/models")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: includeLabels
                ? [
                    { id: "codex/gpt-6-astra", magpie_label: "GPT-6 Astra", supported_reasoning_levels: ["low", "high"] },
                    { id: "codex/gpt-6.2-sol", magpie_label: "GPT-6.2 Sol", supported_reasoning_levels: ["medium", "high"] },
                  ]
                : [
                    { id: "codex/gpt-6-astra", supported_reasoning_levels: ["low", "high"] },
                    { id: "codex/gpt-6.2-sol", supported_reasoning_levels: ["medium", "high"] },
                  ],
            }),
          };
        }
      }
      if (raw.includes("'codex' 'codex/gpt-6.2-sol'")) {
        fastModel = "gpt-6.2-sol";
        fastEffort = "medium";
        return { code: 0, stdout: "  Codex  gpt-6.2-sol  ·  effort medium\n" };
      }
      if (raw.includes("'models' 'codex'")) {
        if (cliGate) await cliGate.promise;
        return modelsRes;
      }
      if (raw.includes("'codex'")) {
        cliStatusCalls += 1;
        if (cliGate) await cliGate.promise;
        return statusRes;
      }
      return { code: 0, stdout: "" };
    },
  });

  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false, size: { width: 368, height: 600 } });
  o.agents = [{ id: "codex", color: "#5e95d7" }];

  // 1. Fast path sets currentEffort from agent-models and strips provider/ via shortModelName fallback
  cliGate = deferred();
  const open1 = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  assert.equal(o.agentMenu.loading, false);
  assert.equal(o.agentMenu.currentModel, "gpt-6-astra");
  assert.equal(o.agentMenu.currentEffort, "low");
  assert.equal(o.agentMenu.models[0].label, "gpt-6-astra");
  assert.deepEqual(texts(find(o.render(m.cx), "pick-model-codex/gpt-6-astra")), ["gpt-6-astra", "codex/gpt-6-astra"]);

  // Write succeeds while CLI 1 is still in flight; close and reopen before CLI 1 settles
  await o.setAgentModel("codex", "codex/gpt-6.2-sol", m.cx);
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.equal(o.agentMenu.currentEffort, "medium");
  assert.equal(o._agentMenuInflight.has(`${o.targetEpoch}:codex`), false, "successful write invalidates stale inflight entry");

  // Reopen with stale CLI gate simulated on second load while first pre-write promise resolves
  const oldGate = cliGate;
  cliGate = deferred();
  o.closeMenus(m.cx);
  const open2 = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.equal(o.agentMenu.currentEffort, "medium");
  oldGate.resolve();
  await open1;
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol", "settling pre-write CLI never rolls back post-write menu");
  assert.equal(o.agentMenu.currentEffort, "medium");
  statusRes = { code: 0, stdout: "  Codex  gpt-6.2-sol  ·  effort medium\n" };
  cliGate.resolve();
  cliGate = null;
  await open2;
  assert.ok(cliStatusCalls >= 2);

  // 2. Partial CLI failure (status exit 0, models exit 1) preserves fast-loaded models & does not poison cache
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  o._agentMenuFailAt.clear();
  includeLabels = true;
  fastModel = "gpt-6-astra";
  fastEffort = "high";
  statusRes = { code: 0, stdout: "  Codex  gpt-6-astra  ·  effort high\n" };
  modelsRes = { code: 1, stdout: "", stderr: "models lookup failed" };
  await o.openAgentMenu("codex", 0, m.cx);
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"]);
  assert.equal(o.agentMenu.error, "CLI sync unavailable; showing gateway models.");
  assert.equal(o._agentMenuCache.has(`${o.targetEpoch}:codex`), false, "partial CLI failure does not poison cache with models: []");
  assert.equal(o._agentMenuFailAt.has(`${o.targetEpoch}:codex`), true);

  // 3. Both CLI commands exiting non-zero rejects cleanly and keeps fast models clickable with diagnostic error
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  o._agentMenuFailAt.clear();
  statusRes = { code: 1, stdout: "", stderr: "status crashed" };
  modelsRes = { code: 1, stdout: "", stderr: "models crashed" };
  await o.openAgentMenu("codex", 0, m.cx);
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"]);
  assert.equal(o.agentMenu.error, "status crashed");

  // 4. Cold fast-path + concurrent write + empty CLI (code 0, stdout "") preserves fast models
  o.closeMenus(m.cx);
  o._agentMenuCache.clear();
  o._agentMenuFailAt.clear();
  statusRes = { code: 0, stdout: "" };
  modelsRes = { code: 0, stdout: "" };
  cliGate = deferred();
  const raceEmptyP = o.openAgentMenu("codex", 0, m.cx);
  await flushMicrotasks();
  await o.setAgentModel("codex", "codex/gpt-6.2-sol", m.cx);
  cliGate.resolve();
  cliGate = null;
  await raceEmptyP;
  assert.equal(o.agentMenu.currentModel, "gpt-6.2-sol");
  assert.deepEqual(o.agentMenu.models.map((x) => x.id), ["codex/gpt-6-astra", "codex/gpt-6.2-sol"]);

  o.close();
});

test("StageView error boundary and stream frame timer bind to root Routing via _rootCx on 2-arg hosts", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ object: "trace", seq: 1, routes: [] }) }),
  });
  const initCx = m.cx;
  const origAfter = initCx.timer.after.bind(initCx.timer);
  const origEvery = initCx.timer.every.bind(initCx.timer);

  let runningView = "Routing";
  let routingRedraws = 0;
  let stageRedraws = 0;
  let o = null;
  let stageDynamicCx = null;
  const stageEnts = [];
  const rootTaskSpawns = [];
  const afterOwners = [];
  const everyOwners = [];

  const runAs = (viewName, fn) => {
    const prev = runningView;
    runningView = viewName;
    try { return fn(); } finally { runningView = prev; }
  };

  const makeBoundCx = (ownerView) => {
    const bound = {
      stops: 0,
      stop_propagation() { this.stops += 1; },
      notify(target) {
        if (target && stageEnts.includes(target)) {
          stageRedraws += 1;
          if (target._mounted) runAs("StageView", () => target.view.render(stageDynamicCx));
          return;
        }
        if (ownerView === "Routing") {
          routingRedraws += 1;
          if (o && !o._closed) runAs("Routing", () => o.render(initCx));
        } else {
          stageRedraws += 1;
        }
      },
      spawn(fn, opts) {
        if (arguments.length >= 2 && opts !== undefined) throw new TypeError("spawn() expected 1 arg");
        const child = makeBoundCx(ownerView);
        rootTaskSpawns.push(() => runAs(ownerView, () => fn(child)));
      },
      sleep: async () => {},
      timer: {
        every(ms, cb, opts) {
          if (arguments.length >= 3 && opts !== undefined) throw new TypeError("every() expected 2 args");
          everyOwners.push(ownerView);
          return origEvery(ms, (cxArg) => runAs(ownerView, () => cb(makeBoundCx(ownerView) || cxArg)));
        },
        after(ms, cb, opts) {
          if (arguments.length >= 3 && opts !== undefined) throw new TypeError("after() expected 2 args");
          afterOwners.push(ownerView);
          return origAfter(ms, () => runAs(ownerView, () => cb(makeBoundCx(ownerView))));
        },
      },
    };
    return bound;
  };

  initCx.notify = (target) => {
    if (target && stageEnts.includes(target)) {
      stageRedraws += 1;
      if (target._mounted) runAs("StageView", () => target.view.render(stageDynamicCx));
      return;
    }
    if (runningView === "Routing") {
      routingRedraws += 1;
      if (o && !o._closed) runAs("Routing", () => o.render(initCx));
    } else {
      stageRedraws += 1;
    }
  };
  initCx.spawn = function (fn, opts) {
    if (arguments.length >= 2 && opts !== undefined) throw new TypeError("spawn() expected 1 arg");
    const ownerAtSpawn = runningView;
    const taskCx = makeBoundCx(ownerAtSpawn);
    rootTaskSpawns.push(() => runAs(ownerAtSpawn, () => fn(taskCx)));
  };
  initCx.timer.every = function (ms, cb, opts) {
    if (arguments.length >= 3 && opts !== undefined) throw new TypeError("every() expected 2 args");
    const ownerAtSchedule = runningView;
    everyOwners.push(ownerAtSchedule);
    const taskCx = makeBoundCx(ownerAtSchedule);
    return origEvery(ms, () => runAs(ownerAtSchedule, () => cb(taskCx)));
  };
  initCx.timer.after = function (ms, cb, opts) {
    if (arguments.length >= 3 && opts !== undefined) throw new TypeError("after() expected 2 args");
    const ownerAtSchedule = runningView;
    afterOwners.push(ownerAtSchedule);
    const taskCx = makeBoundCx(ownerAtSchedule);
    return origAfter(ms, () => runAs(ownerAtSchedule, () => cb(taskCx)));
  };

  stageDynamicCx = {
    stops: 0,
    stop_propagation() { this.stops += 1; },
    notify: initCx.notify,
    spawn: initCx.spawn,
    timer: initCx.timer,
  };

  initCx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    runAs("StageView", () => view.init?.(initProps, stageDynamicCx));
    const ent = { view, _mounted: false, set_props(p) { runAs("StageView", () => view.update?.(p)); }, release: () => true };
    stageEnts.push(ent);
    return ent;
  };

  o = runAs("Routing", () => m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } }));
  assert.ok(rootTaskSpawns.length >= 1);
  const bootTask = rootTaskSpawns.shift()();
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.stageStyle = "stream";
  o.stopFrameTimer();
  everyOwners.length = 0;

  runAs("Routing", () => o.render(initCx));
  o._stageEntity._mounted = true;
  const stageTree = runAs("StageView", () => o._stageEntity.view.render(stageDynamicCx));

  // 1. Hovering agent pill in stream mode repaints once through the stage notify
  //    and never spins a frame loop; a real motion source (a flight starting)
  //    still binds the frame timer to root Routing, not StageView.
  runAs("StageView", () => {
    find(stageTree, "agent-pill-codex").__node.args.on_hover(true, stageDynamicCx);
  });
  assert.equal(o._frameTimerActive, false, "a hover alone does not restart the frame timer");
  o.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, tries: [{ id: "openai", name: "OpenAI", done: false }] });
  runAs("StageView", () => o.start(o.routes.get(1)));
  assert.equal(o._frameTimerActive, true);
  assert.deepEqual(everyOwners, ["Routing"], "ensureFrameTimer from the stage binds to root Routing view");

  // 2. StageView render throw schedules 2-arg retry timer via _rootCx and renders Routing error boundary
  afterOwners.length = 0;
  o.geometry = () => { throw new Error("boom in stage"); };
  const errStageTree = runAs("StageView", () => o._stageEntity.view.render(stageDynamicCx));
  assert.equal(errStageTree.__node.kids.length, 0);
  assert.deepEqual(afterOwners, ["Routing"], "StageView error retry timer binds to Routing instead of StageView");

  const redrawsBeforeRetry = routingRedraws;
  const stagesBeforeRetry = stageRedraws;
  initCx.advance(0);
  assert.ok(routingRedraws > redrawsBeforeRetry, "retryRender notifies root Routing");
  assert.equal(stageRedraws, stagesBeforeRetry, "retryRender does not spin StageView");
  const boundaryTree = runAs("Routing", () => o.render(initCx));
  assert.notEqual(find(boundaryTree, "routing-error-boundary"), null);

  o.close();
  await bootTask.catch(() => {});
});

test("rootCx() resolves host context in strict _rootCx > _pollCx > fallbackCx > _asyncCx priority", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "" });

  const root = { tag: "root" };
  const poll = { tag: "poll" };
  const fallback = { tag: "fallback" };
  const asyncCx = { tag: "async" };

  o._rootCx = null; o._pollCx = null; o._asyncCx = asyncCx;
  assert.equal(o.rootCx(fallback), fallback, "fallbackCx outranks _asyncCx");

  o._pollCx = poll;
  assert.equal(o.rootCx(fallback), poll, "_pollCx outranks fallbackCx");

  o._rootCx = root;
  assert.equal(o.rootCx(fallback), root, "_rootCx outranks everything");

  // Without a fallback the chain skips straight to _asyncCx.
  o._rootCx = null; o._pollCx = null;
  assert.equal(o.rootCx(), asyncCx, "no fallback means _asyncCx");

  o.close();
});

test("agent-menu-popover scrolls cleanly on short viewports and spawnAction/rgba handle edge cases", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 160 }, panelHeight: 160 });
  o.agents = [{ id: "codex", color: "#39f" }];
  o.routes.set(1, { id: 1, agent: "codex", done: false, status: 0, ms: 0, tokens: 0, tries: [] });

  // 1. rgba expands #rgb and #rgba shorthand hex instead of emitting invalid
  // 5-char hex. The pill now paints the theme-aware palette hue, so the
  // shorthand expansion is checked against the product's own rgba export.
  const { rgba } = m.exports;
  assert.match(rgba("#39f", 0.08), /^#3399ff[0-9a-f]{2}$/i, `short hex #39f expands to #rrggbbaa, got ${rgba("#39f", 0.08)}`);
  assert.match(rgba("#39fc", 0.85), /^#3399ff[0-9a-f]{2}$/i, `short hex #39fc expands to #rrggbbaa, got ${rgba("#39fc", 0.85)}`);
  assert.match(rgba("#39f   ", 0.08), /^#3399ff[0-9a-f]{2}$/i, `padded short hex #39f expands via fallback, got ${rgba("#39f   ", 0.08)}`);
  const pill = find(o.render(m.cx), "agent-pill-codex").__node;
  assert.match(pill.args.bg, /^#[0-9a-f]{8}$/i, `the pill paints a full 8-digit hex, got ${pill.args.bg}`);
  assert.match(pill.args.border_color, /^#[0-9a-f]{8}$/i);

  // 2. Short viewport with efforts + error + models switches #agent-menu-popover to outer scroll + flex_none list
  o.agentMenu = {
    agent: "codex", cliAgent: "codex", rowIndex: 0, gen: 1, loading: false, busy: "",
    error: "switch failed with long message",
    currentModel: "m0", currentEffort: "medium",
    models: Array.from({ length: 6 }, (_, i) => ({ id: `codex/m${i}`, efforts: ["low", "medium", "high", "xhigh", "max"] })),
  };
  const shortTree = o.render(m.cx);
  const shortPop = find(shortTree, "agent-menu-popover");
  const shortList = find(shortPop, "agent-models-list");
  assert.ok(shortPop.__node.methods.has("overflow_y_scroll"), "short viewport enables outer popover vertical scroll");
  assert.ok(shortList.__node.methods.has("flex_none"), "short viewport preserves clickable rows via flex_none");
  assert.equal(shortList.__node.args.flex_shrink, undefined);

  o.panelHeight = 360;
  o.size = { width: 336, height: 360 };
  const tallTree = o.render(m.cx);
  const tallPop = find(tallTree, "agent-menu-popover");
  const tallList = find(tallPop, "agent-models-list");
  assert.ok(tallPop.__node.methods.has("overflow_hidden"), "tall viewport keeps outer overflow_hidden");
  assert.equal(tallList.__node.args.flex_shrink, 1);

  // 3. spawnAction falls back to _rootCx.spawn and suppresses unhandled rejections on direct run fallback
  const unhandled = [];
  const onRej = (e) => unhandled.push(e);
  process.on("unhandledRejection", onRej);
  try {
    let rootSpawns = 0;
    o._rootCx = { spawn(fn) { rootSpawns += 1; Promise.resolve(fn(o._rootCx)).catch(() => {}); } };
    let ran = false;
    o.spawnAction({ spawn() { throw new Error("dead event cx"); } }, async () => { ran = true; });
    await flushMicrotasks();
    assert.equal(rootSpawns, 1);
    assert.equal(ran, true);

    // Both event cx and _rootCx lack working spawn: direct fallback catches async error cleanly
    o._rootCx = { spawn() { throw new Error("dead root cx"); } };
    o.spawnAction({ spawn() { throw new Error("dead event cx"); } }, async () => { throw new Error("async action failed"); });
    await flushMicrotasks();
    assert.equal(unhandled.length, 0, "direct run fallback must not produce unhandled rejections");
  } finally {
    process.off("unhandledRejection", onRej);
    o.close();
  }
});

test("DeepSeek Harness (dsh) and backfilled Magpie agent/provider icons resolve cleanly to bundled assets", async () => {
  const utilsSrc = fs.readFileSync(path.join(ROOT, "mods/routing/utils.js"), "utf8")
    .replace(/^import .*$/m, "const div=()=>{}, svg=()=>{}, image=()=>{};");
  const u = await import(`data:text/javascript;base64,${Buffer.from(utilsSrc).toString("base64")}`);
  const iconDir = path.join(ROOT, "mods/routing/icons");

  // 1. Every registered icon asset exists on disk
  for (const name of u.PNG_ICONS) {
    assert.ok(fs.existsSync(path.join(iconDir, `${name}.png`)), `missing PNG asset for PNG_ICONS entry: ${name}.png`);
  }
  for (const name of u.MONO_SVGS) {
    assert.ok(fs.existsSync(path.join(iconDir, `${name}.svg`)), `missing SVG asset for MONO_SVGS entry: ${name}.svg`);
  }

  // 1b. Reverse walk: every asset on disk is registered. A .png basename must be
  // in PNG_ICONS; a .svg basename must be in MONO_SVGS or be the colour source
  // draft of a same-named PNG (kept for iconNamed()), or be one of the panel's
  // UI glyphs (bell/eye/chevron/sync/refresh/magpie-l/the flier wingbeat frames),
  // which are chrome, not provider icons and are never in either registry.
  const UI_GLYPH_SVGS = new Set(["bell", "bell-off", "chevron-down", "eye", "eye-off", "magpie-l", "refresh", "server", "sync", "update"]);
  for (const side of ["r", "l"]) {
    for (let frame = 0; frame < 4; frame++) UI_GLYPH_SVGS.add(`flier-${side}-${frame}`);
  }
  for (const file of fs.readdirSync(iconDir)) {
    if (file.endsWith(".png")) {
      assert.ok(u.PNG_ICONS.has(file.slice(0, -4)), `unregistered PNG on disk: ${file}`);
    } else if (file.endsWith(".svg")) {
      const base = file.slice(0, -4);
      assert.ok(u.MONO_SVGS.has(base) || u.PNG_ICONS.has(base) || UI_GLYPH_SVGS.has(base),
        `unregistered SVG on disk: ${file}`);
    }
  }

  // 2. Every BUILTIN_ICONS & ICON_PATTERNS target is registered in PNG_ICONS or MONO_SVGS
  for (const [k, target] of Object.entries(u.BUILTIN_ICONS)) {
    assert.ok(u.PNG_ICONS.has(target) || u.MONO_SVGS.has(target), `BUILTIN_ICONS[${k}] -> ${target} not registered`);
  }
  for (const [re, target] of u.ICON_PATTERNS) {
    assert.ok(u.PNG_ICONS.has(target) || u.MONO_SVGS.has(target), `ICON_PATTERNS[${re}] -> ${target} not registered`);
  }

  // 2b. EXTRA_ICON_PATTERNS is private (split out of ICON_PATTERNS) but its display
  // rules must still resolve via the public resolveIconName() and land on a
  // registered icon. Prefix each client id so a broad ICON_PATTERNS rule (e.g.
  // /deepseek/ or /qwen/) cannot mask them; EXTRA_ICON_PATTERNS must win.
  // This keeps EXTRA_ICON_PATTERNS private and the ICON_PATTERNS baseline above
  // unchanged while restoring coverage of these display-rule targets.
  for (const [id, expected] of [
    ["my-deepseek-harness", "dsh-color"],
    ["my-qwenpaw", "qwenpaw"],
    ["my-cherrystudio", "cherrystudio-color"],
    ["my-cherryin", "cherryin-color"],
    ["my-302ai", "ai302-color"],
    ["my-modelscope", "modelscope-color"],
    ["my-lmstudio", "lmstudio"],
    ["my-llamacpp", "llamacpp"],
    ["my-nebius", "nebius"],
    ["my-huaweicloud", "huaweicloud-color"],
    ["my-baiducloud", "baiducloud-color"],
    ["my-voyage", "voyage-color"],
    ["my-vllm", "vllm-color"],
    ["my-xinference", "xinference-color"],
    ["my-upstage", "upstage-color"],
    ["my-venice", "venice-color"],
    ["my-gmicloud", "gmicloud"],
    ["my-gpustack", "gpustack"],
    ["my-mlx-serve", "mlx-serve"],
    ["my-omlx", "omlx"],
  ]) {
    const resolved = u.resolveIconName(id);
    assert.equal(resolved, expected, `resolveIconName(${id}) should hit EXTRA_ICON_PATTERNS target ${expected}`);
    assert.ok(u.PNG_ICONS.has(resolved) || u.MONO_SVGS.has(resolved),
      `EXTRA_ICON_PATTERNS target for ${id} (${resolved}) not registered`);
  }

  // 3. All CLI_AGENTS and CLI_AGENT_ALIASES except the 6 upstream-generic tools resolve to non-generic icons
  // (kirocrew joins the set: upstream Magpie maps it to `generic` explicitly)
  const upstreamGeneric = new Set(["ante", "kirocrew", "newmax", "openpencil", "paseo", "pencil"]);
  for (const id of [...u.CLI_AGENTS, ...Object.keys(u.CLI_AGENT_ALIASES)]) {
    if (upstreamGeneric.has(id)) continue;
    const resolved = u.resolveIconName(id);
    assert.notEqual(resolved, "generic", `CLI agent "${id}" should resolve to a bundled icon`);
  }
  assert.equal(u.resolveIconName("kirocrew"), "generic", "kirocrew follows upstream Magpie's generic mapping");
  assert.equal(u.resolveIconName("kiro-crew"), "generic", "kiro-crew follows kirocrew to generic");
  assert.equal(u.resolveIconName("kiro"), "kiro-color", "kiro keeps its own icon");
  assert.equal(u.resolveIconName("pi-desktop"), "pi-desktop", "pi-desktop is its own CLI with its own icon, not an alias of pi");
  assert.equal(u.resolveCliAgent("pi-desktop"), "pi-desktop");
  assert.equal(u.resolveCliAgent("pi"), "pi");
  assert.notEqual(u.AGENT_LABELS["pi-desktop"], u.AGENT_LABELS["pi"], "Pi Desktop and Pi are distinguishable labels");
  assert.equal(u.resolveIconName("dsh"), "dsh-color");
  assert.equal(u.resolveIconName("deepseek-harness"), "dsh-color");
  assert.equal(u.resolveIconName("my-deepseek-harness"), "dsh-color", "prefixed deepseek-harness is not stolen by /deepseek/");
  assert.equal(u.resolveIconName("ds-bot"), "deepseek-color");
  assert.equal(u.resolveIconName("cc"), "claudecode-color");
  assert.equal(u.resolveIconName("oc"), "opencode");
  assert.equal(u.resolveIconName("zed"), "zed");
  assert.equal(u.resolveIconName("qwenpaw"), "qwenpaw");
  assert.equal(u.resolveIconName("302ai"), "ai302-color");
  assert.equal(u.resolveIconName("lmstudio"), "lmstudio");
  assert.equal(u.resolveIconName("zai"), "zai");

  // 4. Stage left-column pill renders dsh-color.png and DSH label
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 320, height: 480 } });
  o.agents = [{ id: "dsh", color: "#00a6b0" }];
  o.accounts = [{ key: "kimi", name: "Kimi Code", model: "k3.1-pro" }];
  o.routes.set(1, { id: 1, agent: "dsh", model: "k3.1-pro", done: false, tries: [{ id: "kimi", name: "Kimi Code", done: false }] });
  const tree = o.render(m.cx);
  assert.deepEqual(texts(find(tree, "agent-icon-dsh")), ["mods/routing/icons/dsh-color.png"]);
  assert.ok(texts(find(tree, "agent-pill-dsh")).includes("DSH"));
  o.close();
});

test("poll watchdog restarts a hung or silently dead trace loop through onIdleHeartbeat", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  o._closed = false;
  o.demo = false;
  o._bootPollingRequested = true;
  o._pollCx = m.cx;
  o._rootCx = m.cx;
  const realNow = Date.now;
  try {
    // 1. A poll that exited (e.g. an unexpected throw) leaves no live loop:
    //    the heartbeat must restart it immediately.
    o._livePolling = false;
    const epochBefore = o.pollEpoch || 0;
    o._lastPollActivityAt = realNow();
    let started = 0;
    const origEnsure = o._ensureLiveLoops.bind(o);
    o._ensureLiveLoops = (...a) => { started += 1; return origEnsure(...a); };
    o.onIdleHeartbeat(m.cx);
    assert.equal(started, 1, "a dead poll loop is restarted by the heartbeat");
    assert.equal(o._livePolling, true, "the restarted poll is marked live");
    assert.ok(o.pollEpoch > epochBefore, "restarting allocates a fresh poll epoch");
    o.close();

    // 2. A false-alive poll (no progress in 60s) is retired and re-armed once,
    //    and the activity stamp is refreshed so the next heartbeat does not
    //    restart it again.
    const m2 = await loadMod({
      home: ROOT,
      layout: visibleLayout,
      window: () => ({ platform: "linux", visible: true }),
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    const o2 = m2.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
    o2._bootPollingRequested = true;
    o2._livePolling = true;
    o2._pollCx = m2.cx;
    o2._rootCx = m2.cx;
    o2._lastPollActivityAt = realNow() - 61000;
    const epoch2 = o2.pollEpoch || 0;
    let restarts = 0;
    const origRestart = o2._restartLiveLoops.bind(o2);
    o2._restartLiveLoops = (...a) => { restarts += 1; return origRestart(...a); };
    o2.onIdleHeartbeat(m2.cx);
    assert.equal(restarts, 1, "a 60s-silent live poll is retired once");
    assert.ok(o2.pollEpoch > epoch2, "the retired poll gets a fresh epoch");
    assert.ok(o2._lastPollActivityAt >= realNow() - 1000, "the activity stamp is refreshed on restart");
    const stampAfter = o2._lastPollActivityAt;
    o2.onIdleHeartbeat(m2.cx);
    assert.equal(restarts, 1, "the next heartbeat does not restart again");
    assert.equal(o2._lastPollActivityAt, stampAfter, "the refreshed stamp suppresses a second restart");
    o2.close();

    // 3. Wall-clock rollback cannot pin the watchdog in the future.
    const m3 = await loadMod({
      home: ROOT,
      layout: visibleLayout,
      window: () => ({ platform: "linux", visible: true }),
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    const o3 = m3.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
    o3._bootPollingRequested = true;
    o3._livePolling = true;
    o3._pollCx = m3.cx;
    o3._rootCx = m3.cx;
    o3._lastPollActivityAt = realNow() + 120000;
    o3.onIdleHeartbeat(m3.cx);
    assert.ok(o3._lastPollActivityAt <= realNow() + 1000,
      "a clock that jumped backwards resets the activity stamp instead of suppressing restarts");
    o3.close();
  } finally {
    Date.now = realNow;
  }
});

test("a hung exec times out at the JS layer and poll self-heals; RequestsView double failure falls back inline", async () => {
  // --- 1. exec never settles: raceWithTimeout's host timer must unblock poll,
  //         and the watchdog stamp must advance so the loop stays recoverable.
  const never = new Promise(() => {});
  const execAfter = [];
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("/v1/magpie/trace")) return never;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { execAfter.push({ ms, fn }); return origAfter(ms, fn); };
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  o._bootPollingRequested = true;
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    void o.poll(m.cx);
    await flushMicrotasks(8);
    const pollTimer = execAfter.find((t) => t.ms === 45000);
    assert.ok(pollTimer, "poll installs a 45s JS-side fallback timer for the curl exec");
    fakeNow += 46000;
    const stampBefore = o._lastPollActivityAt;
    pollTimer.fn(); // fire the timeout callback the way the host would
    await flushMicrotasks(12);
    assert.ok(o._lastPollActivityAt > stampBefore, "the timed-out fetch advances the poll activity stamp");
    assert.equal(o._livePolling, true, "poll keeps running after the JS timeout instead of hanging");
  } finally {
    Date.now = realNow;
    o.close();
  }

  // --- 2. RequestsView notify fails on both contexts: release once, drop the
  //         host registration, clear the render error, and wake the parent so
  //         renderBody() redraws the requests list inline.
  const m2 = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
  });
  let RequestsCls = null;
  m2.cx.new = (Cls, initProps) => {
    if (Cls.name === "RequestsView") RequestsCls = Cls;
    const view = new Cls(initProps);
    view.init?.(initProps, m2.cx);
    return {
      view,
      releases: 0,
      release() { this.releases += 1; return true; },
      set_props(nextProps) { view.update?.(nextProps); },
    };
  };
  const o2 = m2.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  const reqEnt = o2._requestsEntity;
  assert.ok(reqEnt && RequestsCls, "a retained RequestsView entity and host mapping exist");
  o2._requestsRenderError = new Error("stale requests render error");
  const rootDead = { notify(entity) { if (entity === reqEnt) throw new Error("dead requests"); } };
  const liveDead = { notify() {} };
  o2._rootCx = rootDead;
  assert.equal(o2.notifyRequests(rootDead), false, "both contexts fail to repaint the requests child");
  o2.releaseRequestsEntity();
  assert.equal(reqEnt.releases, 1, "the retained requests entity is released exactly once");
  assert.equal(o2._requestsEntity, null, "the entity reference is cleared");
  assert.equal(o2._requestsRenderError, null, "the stale requests render error is cleared");
  const probe = new RequestsCls({ hostId: o2._hostId, bare: false });
  probe.init?.({ hostId: o2._hostId, bare: false }, m2.cx);
  assert.equal(probe.render().__node.kids.length, 0,
    "the released host is unregistered so RequestsView renders an empty wrapper");
  // A full notifyAll on a fresh instance must take the same fallback path.
  const o3 = m2.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  const req3 = o3._requestsEntity;
  let releaseCount = 0;
  req3.release = () => { releaseCount += 1; return true; };
  const dead3 = { notify(entity) { if (entity === req3) throw new Error("dead"); } };
  o3._rootCx = dead3;
  o3.notifyAll(dead3);
  assert.equal(releaseCount, 1, "notifyAll releases the double-failed requests entity once");
  assert.equal(o3._requestsEntity, null, "notifyAll drops the entity so the parent renders inline");
  o3.close();
});

// ---- Final C-gate closure regressions (MARK-REVIEWER-STAGE-POLL-01) --------

test("hung exec increments failCount, backs off, and issues a real second exec", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const execAfter = [];
  let traceCalls = 0;
  const never = new Promise(() => {});
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("/v1/magpie/trace")) { traceCalls += 1; return never; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { execAfter.push({ ms, fn }); return origAfter(ms, fn); };
  // A host sleep that never settles: only the JS-side backoff fallback can
  // release the wait, exactly like a wedged bridge sleep.
  const origSleep = m.cx.sleep;
  m.cx.sleep = () => new Promise(() => {});
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  o._bootPollingRequested = true;
  o.explicitBaseUrl = true; // keep discoverGateway out of the failure path
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    void o.poll(m.cx);
    await flushMicrotasks(8);
    assert.equal(traceCalls, 1, "the first trace exec is issued");
    // The exec promise never settles; only the JS-side 45s fallback can
    // unblock the poll and drive it into the failure/backoff path.
    const pollTimer = execAfter.find((t) => t.ms === 45000);
    assert.ok(pollTimer, "poll installs a 45s JS-side fallback for the hung exec");
    fakeNow += 46000;
    pollTimer.fn();
    await flushMicrotasks(12);
    assert.equal(o.failCount, 1, "the timed-out exec increments failCount into the failure path");
    const backoff = execAfter.find((t) => t.ms === 6000); // sleepWithWaiters(4000) + 2000 wrapper
    assert.ok(backoff, "the failure path enters backoff via a sleepWithWaiters timeout wrapper");
    // The backoff is still pending: no second request may be issued yet.
    assert.equal(traceCalls, 1, "no second trace exec is issued while the backoff is still pending");
    // Only the fixture clock firing the real backoff handle releases the loop.
    m.cx.advance(6000);
    await flushMicrotasks(12);
    assert.equal(traceCalls, 2, "the backoff expiry issues exactly one second trace exec");
  } finally {
    Date.now = realNow;
    m.cx.sleep = origSleep;
    o.close();
  }
});

test("RequestsView double failure uses distinct storage/live cx: release first, one root wake, requests-list re-renders", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  let RequestsCls = null;
  m.cx.new = (Cls, initProps) => {
    if (Cls.name === "RequestsView") RequestsCls = Cls;
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return {
      view,
      releases: 0,
      release() { this.releases += 1; return true; },
      set_props(nextProps) { view.update?.(nextProps); },
    };
  };
  const o = m.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  o.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, time: Date.now(), tries: [{ id: "openai", name: "OpenAI", done: false }] });
  const reqEnt = o._requestsEntity;
  assert.ok(reqEnt && RequestsCls, "a retained RequestsView entity and host mapping exist");

  // The storage root cx (where the entity was created) rejects the requests
  // repaint; a distinct live cx arrives but also fails it. notifyRoot must
  // send exactly one no-arg wake to the root, after the entity is released.
  const order = [];
  const storageRoot = {
    notify(entity) {
      if (entity === reqEnt) { order.push("req-storage"); throw new Error("dead storage"); }
      if (entity == null) order.push("root-wake"); // the single valid root wake
    },
  };
  const liveDead = {
    notify(entity) { if (entity === reqEnt) { order.push("req-live"); throw new Error("dead live"); } },
  };
  // No retained stage in this minimal instance: isolate the requests fallback.
  o._stageEntity = null;
  o._rootCx = storageRoot;
  o._pollCx = null;
  o._asyncCx = storageRoot;
  let releaseCount = 0;
  reqEnt.release = () => { releaseCount += 1; order.push("released"); return true; };
  assert.equal(o.notifyAll(liveDead), true, "notifyAll reports the single root wake as delivery");
  assert.deepEqual(order.slice(0, 2), ["req-storage", "req-live"], "both requests repaint attempts run in order");
  assert.equal(o._requestsEntity, null, "the double-failed requests entity is dropped");
  assert.equal(releaseCount, 1, "the requests entity is released exactly once");
  assert.equal(order.filter((x) => x === "root-wake").length, 1, "the root is woken exactly once");
  assert.ok(order.indexOf("released") < order.indexOf("root-wake"),
    "the failed entity is released before the single root wake");

  // The next render falls back to inline requests: the requests-list element
  // is present again even though the retained child was dropped.
  const tree = o.render(m.cx);
  assert.notEqual(find(tree, "requests-list"), null, "the next render shows requests-list inline");
  o.close();
});

test("delayed config read across a heartbeat issues zero exec until configReady", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const cfg = deferred();
  let execCount = 0;
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async () => { execCount += 1; return { code: 0, stdout: "", stderr: "" }; },
  });
  // Park the real config.json read: the boot coroutine cannot finish until the
  // disk answers, which is the slow-start this test covers.
  const readText = m.env.readTextFile;
  m.env.readTextFile = async (p) => (String(p).includes("config.json") ? cfg.promise : readText(p));
  const o = m.make();
  const boot = m.cx.spawns[m.cx.spawns.length - 1](m.cx); // the actual init() boot coroutine
  await flushMicrotasks(8);
  assert.equal(o.configReady, false, "boot is still parked on the config read");
  assert.equal(o._livePolling, false, "boot has not started polling yet");
  // Several heartbeats while config is still loading must not kick off
  // trace/quota polling that would overwrite demo mode with real requests.
  o.onIdleHeartbeat(m.cx);
  o.onIdleHeartbeat(m.cx);
  o.onIdleHeartbeat(m.cx);
  assert.equal(o._livePolling, false, "heartbeats before configReady never start the polling loop");
  assert.equal(execCount, 0, "no exec is issued before config is ready");
  // Answering the read lets the same boot coroutine finish and start polling.
  cfg.resolve(JSON.stringify({ activeGateway: "local", gateways: [{ id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" }] }));
  await boot;
  assert.equal(o.configReady, true, "the boot coroutine completes once the config read answers");
  assert.equal(o._livePolling, true, "a config-ready boot starts the trace polling loop");
  await flushMicrotasks(8);
  assert.ok(execCount > 0, "real execs run only after config is ready");
  o.close();
});

test("renderBody stays pure and onIdleHeartbeat handles visibility-checked notifyAll on show", async () => {
  // A switchable layout: render() must never schedule host timers; instead
  // onIdleHeartbeat owns visibility checks and flushing _stageDirtyOnShow.
  let panelHidden = false;
  const layout = () => ({ id: "root", children: [{ id: "routing", hidden: panelHidden, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout,
    window: () => ({ platform: "linux", visible: true }),
  });
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return { view, releases: 0, release() { this.releases += 1; return true; }, set_props(p) { view.update?.(p); } };
  };
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  assert.ok(o._stageEntity || o._requestsEntity, "a retained child entity exists");
  o._lastPanelVisible = false;
  o._stageDirtyOnShow = true;
  o._visCache = { at: Date.now(), winVisible: true, panelVisible: false };
  let notified = 0;
  const origNotifyAll = o.notifyAll.bind(o);
  o.notifyAll = (cx) => { notified += 1; return origNotifyAll(cx); };
  const timersBeforeRender = m.cx.timers.length;
  const redrawsBefore = m.cx.redraws;
  // renderBody must not schedule any timer.after / timer.every during render().
  o.render(m.cx);
  assert.equal(m.cx.timers.length, timersBeforeRender, "render() schedules zero host timers");
  // Heartbeat while panel is hidden delivers nothing and preserves dirty flag.
  panelHidden = true;
  o._lastHiddenProbeAt = 0;
  o.onIdleHeartbeat(m.cx);
  assert.equal(notified, 0, "heartbeat while hidden notifies nothing");
  assert.equal(m.cx.redraws, redrawsBefore, "no redraw reaches the host while hidden");
  assert.equal(o._stageDirtyOnShow, true, "undelivered flush keeps the stage dirty");
  // Restoring visibility lets heartbeat deliver notifyAll once and clear dirty flag.
  panelHidden = false;
  o._lastHiddenProbeAt = 0;
  o.onIdleHeartbeat(m.cx);
  assert.equal(notified, 1, "heartbeat flush goes through notifyAll once");
  assert.equal(o._stageDirtyOnShow, false, "delivered flush clears the dirty flag");
  o.close();

  // Requests double failure on show: requests child throws on both contexts,
  // so notifyAll releases it before the single root wake, and renderBody
  // draws requests-list inline on the next render.
  const o3 = m.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  const req = o3._requestsEntity;
  assert.ok(req, "a retained requests entity exists");
  o3._stageEntity = null;
  const reqDead = { notify(entity) { if (entity === req) throw new Error("dead"); } };
  o3._rootCx = reqDead;
  o3._pollCx = null;
  o3._asyncCx = reqDead;
  // The live cx also fails the requests repaint, but its no-arg wake succeeds
  // only for a parent-level caller (notifyRoot is not fromStage here).
  const liveCx = { notify(entity) { if (entity === req) throw new Error("dead live"); } };
  assert.equal(o3.notifyAll(liveCx), true, "one root wake still lands after the requests child fails");
  assert.equal(o3._requestsEntity, null, "the failed requests child is released");
  assert.notEqual(find(o3.render(m.cx), "requests-list"), null, "requests-list re-renders inline");
  o3.close();
});

test("last shake expiry with all notifies failing keeps _stageDirtyOnShow for the next heartbeat", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  const o = m.make({ loaded: true, offline: "", stageStyle: "minimal" });
  o.stopFrameTimer();
  o._lastPanelVisible = true;
  o._stageDirtyOnShow = false;
  // A single shake that is already past its 450ms expiry: _stepFrame will
  // delete it (changed=true) and try to flush, but every parent fails.
  o.shakes.set("codex", Date.now() - 1000);
  const dead = { notify() { throw new Error("dead"); } };
  o._rootCx = dead;
  o._pollCx = null;
  o._asyncCx = dead;
  const delivered = o._stepFrame(dead);
  assert.equal(delivered, false, "no notify context accepts the last-shake flush");
  assert.equal(o.shakes.size, 0, "the expired shake is removed");
  assert.equal(o._stageDirtyOnShow, true, "a fully failing last-shake frame keeps the stage dirty");
  assert.equal(o._frameTimerActive, false, "the frame loop stops after the failed flush");
  // A healthy heartbeat on a live cx now repaints and clears the flag.
  o._rootCx = m.cx;
  o._asyncCx = m.cx;
  o.onIdleHeartbeat(m.cx);
  assert.equal(o._stageDirtyOnShow, false, "the next healthy heartbeat repaints and clears the flag");
  o.close();
});

test("notifyRoot(fromStage) falls back to healthy _asyncCx when _rootCx is dead", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  const o = m.make({ loaded: true, offline: "" });
  let wakes = 0;
  const deadRoot = { notify() { throw new Error("dead root"); } };
  const healthyAsync = { notify() { wakes += 1; } };
  const stageChildCx = { notify() { throw new Error("stage child must not count"); } };
  o._rootCx = deadRoot;
  o._pollCx = null;
  o._asyncCx = healthyAsync;
  assert.equal(o.notifyRoot(stageChildCx, true), true, "fromStage falls through the dead root to a healthy parent");
  assert.equal(wakes, 1, "exactly one healthy parent (_asyncCx) is woken");
  // A live cx passed from a StageView child must never itself count as a root.
  const liveOnly = { notify() { wakes += 10; } };
  o._rootCx = deadRoot;
  o._asyncCx = { notify() { throw new Error("dead async"); } };
  assert.equal(o.notifyRoot(liveOnly, true), false, "a child cx alone cannot wake the parent");
  assert.equal(wakes, 1, "the child cx is not treated as a root wake");
  o.close();
});

test("stage repaint plus requests fallback with dead parents keeps the stage dirty until a parent recovers", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return { view, releases: 0, release() { this.releases += 1; return true; }, set_props(p) { view.update?.(p); } };
  };
  const o = m.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
  const stageEnt = o._stageEntity;
  const reqEnt = o._requestsEntity;
  assert.ok(stageEnt && reqEnt, "both retained child entities exist");
  let reqReleases = 0;
  reqEnt.release = () => { reqReleases += 1; return true; };
  // The storage root repaints the stage but rejects the requests child and
  // every no-arg parent wake; the live cx behaves the same way.
  const deadParent = {
    notify(entity) {
      if (entity === reqEnt) throw new Error("dead requests");
      if (entity == null) throw new Error("dead root wake");
    },
  };
  const liveDead = {
    notify(entity) {
      if (entity === reqEnt) throw new Error("dead live requests");
      if (entity == null) throw new Error("dead live root wake");
    },
  };
  o._rootCx = deadParent;
  o._pollCx = null;
  o._asyncCx = deadParent;
  // A forced frame flush: the stage repaints, the requests child degrades
  // inline, and every parent wake fails, so the frame is NOT delivered and the
  // dirty flag survives for the next attempt.
  assert.equal(o._stepFrame(liveDead, { forceNotify: true }), false,
    "a stage repaint alone is not delivery while the requests fallback still needs the parent");
  assert.equal(o._requestsEntity, null, "the failed requests child is released inline");
  assert.equal(reqReleases, 1, "the requests child is released exactly once");
  assert.equal(o._stageEntity, stageEnt, "the stage child that repainted is retained");
  assert.equal(o._stageDirtyOnShow, true, "the undelivered flush keeps the stage dirty");
  assert.equal(o._frameTimerActive, false, "a frame that reached no context stops the loop");
  assert.equal(o._requestsInlinePending, true, "the released requests child leaves an inline fallback pending");
  // A second heartbeat while the parent is still dead must keep retrying: the
  // cross-call pending flag survives a caller that ignored the first false
  // return, so the stage stays dirty instead of silently dropping the flush.
  o._lastPanelVisible = true;
  o.onIdleHeartbeat(liveDead);
  assert.equal(o._stageDirtyOnShow, true, "a still-dead heartbeat keeps the stage dirty");
  assert.equal(o._requestsInlinePending, true, "and keeps the inline requests fallback pending");
  assert.equal(o._requestsEntity, null, "the failed requests child is never resurrected by the retry");
  // A recovered parent repaints on the next heartbeat, wakes exactly once and
  // clears both flags.
  let parentWakes = 0;
  const recovered = { notify(entity) { if (entity == null) parentWakes += 1; } };
  o._rootCx = recovered;
  o._asyncCx = recovered;
  o._lastPanelVisible = true;
  o.onIdleHeartbeat(m.cx);
  assert.equal(parentWakes, 1, "the recovered parent is woken exactly once");
  assert.equal(o._stageDirtyOnShow, false, "the recovered parent repaints and clears the dirty flag");
  assert.equal(o._requestsInlinePending, false, "and clears the pending inline requests fallback");
  assert.notEqual(find(o.render(m.cx), "requests-list"), null, "the inline requests list is back");
  o.close();
});

test("a late discovery from a retired poll epoch cannot overwrite the new address or clear routes", async () => {
  const gw = deferred();
  const entered = deferred();
  let traceCalls = 0;
  let gwReads = 0;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        gwReads += 1;
        entered.resolve();
        return gw.promise;
      }
      if (joined.includes("/v1/magpie/trace")) { traceCalls += 1; throw new Error("connection refused"); }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  assert.equal(o.explicitBaseUrl, false, "the auto-discovered default target keeps poll's own re-discovery enabled");
  const route = () => ({ id: 1, agent: "codex", model: "gpt-5", done: false, time: Date.now(), tries: [] });
  o.routes.set(1, route());
  // Three real trace failures drive poll() itself into discoverGateway(), which
  // parks on the gateway.json read: the epoch it was started with is the one
  // poll() owns, so the test proves poll() really passes its pollEpoch along.
  const pollP = o.poll(m.cx);
  const staleEpoch = o.pollEpoch;
  await entered.promise;
  assert.equal(traceCalls, 3, "the third consecutive trace failure enters poll's own discovery");
  assert.equal(o.failCount, 3, "that round is on its third failure");
  assert.equal(gwReads, 1, "poll's discovery really re-read gateway.json");
  // The 60s watchdog retires that round: the poll epoch advances and the new
  // round already points the panel at the live gateway with live routes. Only
  // the epoch and the address move, so nothing but the pollEpoch guard can
  // reject the late answer.
  o.pollEpoch = staleEpoch + 1;
  o.baseUrl = "http://127.0.0.1:4599";
  o.routes.set(1, route());
  // The stale read finally answers with a different (still valid) address.
  gw.resolve({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:5599" }) });
  await pollP;
  assert.equal(o.baseUrl, "http://127.0.0.1:4599", "the new epoch's address survives the late discovery");
  assert.equal(o.routes.size, 1, "the new epoch's routes are not cleared by the late discovery");
  assert.equal(o.discoveredBaseUrl, "", "the retired answer never records a discovered address");
  assert.equal(traceCalls, 3, "the retired round issues no further trace request");
  o.close();
});

test("a hung gateway.json read times out after 15s and releases targetDiscovering", async () => {
  const never = new Promise(() => {});
  let gwReads = 0;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("gateway.json")) { gwReads += 1; return never; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ offline: "" });
  const after = [];
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { after.push({ ms, fn }); return origAfter(ms, fn); };
  const initP = o.initTarget(m.cx);
  await flushMicrotasks();
  assert.equal(o.targetDiscovering, true, "discovery is marked while gateway.json is being read");
  assert.equal(gwReads, 1, "the hung read is issued exactly once");
  // The exec never settles; only the JS-side 15s fallback can release startup.
  const guard = after.find((t) => t.ms === 15000);
  assert.ok(guard, "readMagpieConfigFile installs a 15s JS-side fallback for the hung exec");
  guard.fn();
  await initP;
  assert.equal(o.targetDiscovering, false, "the timed-out read resets targetDiscovering instead of locking startup");
  assert.equal(o.configReady, true, "the panel still finishes initialising");
  assert.equal(o.baseUrl, "http://127.0.0.1:3425", "a failed discovery keeps the default local target");
  assert.equal(gwReads, 1, "the timeout does not re-issue the hung read");
  o.close();
});

test("a hung quota exec times out at the JS layer and resets quotaInFlight and quotaBusy", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  let quotaCalls = 0;
  const never = new Promise(() => {});
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("/v1/magpie/quotas")) { quotaCalls += 1; return never; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  const after = [];
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { after.push({ ms, fn }); return origAfter(ms, fn); };
  const p = o.fetchQuotas(m.cx);
  p.catch(() => {});
  await flushMicrotasks(8);
  assert.equal(quotaCalls, 1, "the quota fetch issues one exec");
  assert.equal(o.quotaBusy, true, "the in-flight quota fetch marks the panel busy");
  assert.ok(o.quotaInFlight, "the in-flight quota fetch is retained");
  // The exec never settles; only the JS-side 30s fallback can release it.
  const timeout = after.find((t) => t.ms === 30000);
  assert.ok(timeout, "the quota fetch installs a 30s JS-side fallback for the hung exec");
  timeout.fn();
  await p.catch(() => {});
  await flushMicrotasks(8);
  assert.equal(o.quotaInFlight, null, "the timed-out fetch clears quotaInFlight");
  assert.equal(o.quotaBusy, false, "the timed-out fetch clears quotaBusy");
  o.close();
});

test("a retained RequestsView row click never lets the child cx confirm a parent wake, so the inline list waits for a healthy parent", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  // Real retained child views: the row under test is the one RequestsView
  // itself builds, so its click handler is the product's own closure.
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return { view, releases: 0, release() { this.releases += 1; return true; }, set_props(p) { view.update?.(p); } };
  };
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  const reqEnt = o._requestsEntity;
  assert.ok(reqEnt && reqEnt.view, "init() mounts the retained RequestsView");
  // No retained stage in this minimal instance: isolate the requests fallback.
  o._stageEntity = null;
  const t0 = "2026-12-09T09:20:13.000Z";
  o.routes.set(11, {
    id: 11, agent: "codex", model: "gpt-5", served: "gpt-5", conv: "conv-a",
    done: true, status: 200, ms: 420, tokens: 120, time: t0,
    tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }],
  });
  o.routes.set(12, {
    id: 12, agent: "codex", model: "gpt-5", served: "gpt-5", conv: "conv-b",
    done: true, status: 200, ms: 900, tokens: 30, time: t0,
    tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }],
  });
  o.recompute();
  const childTree = reqEnt.view.render();
  const chip = find(childTree, "req-src-11");
  assert.ok(chip, "the retained child draws its own source chip");

  // Every known parent Routing cx is dead, the requests child fails its own
  // repaint, and the child's cx only accepts an entity-less notify(): the
  // shape that used to pass for a parent repaint.
  const deadParent = { notify(entity) { throw new Error(entity ? "dead entity" : "dead parent wake"); } };
  o._rootCx = deadParent;
  o._pollCx = null;
  o._asyncCx = deadParent;
  let childWakes = 0;
  const childCx = {
    stop_propagation() {},
    notify(entity) {
      if (entity == null) { childWakes += 1; return; }
      throw new Error("dead child entity");
    },
  };
  let reqReleases = 0;
  reqEnt.release = () => { reqReleases += 1; return true; };
  const calls = [];
  const origNotifyAll = o.notifyAll.bind(o);
  o.notifyAll = (cx, fromChild) => { const ok = origNotifyAll(cx, fromChild); calls.push({ fromChild, ok }); return ok; };

  chip.__node.args.on_click({ stop_propagation() {} }, childCx);
  assert.equal(calls.length, 1, "the row click goes through exactly one notifyAll");
  assert.equal(o._requestsEntity, null, "the double-failed requests child is released inline");
  assert.equal(reqReleases, 1, "it is released exactly once");
  assert.equal(o._requestsInlinePending, true, "the inline list stays pending until the parent repaints");
  assert.equal(o._stageDirtyOnShow, true, "and the panel stays dirty so the heartbeat retries");
  assert.equal(calls[0].ok, false, "notifyAll reports no delivery while the fallback waits");
  assert.equal(childWakes, 0, "the child's own no-arg notify never counts as a parent repaint");
  assert.equal(calls[0].fromChild, true, "the retained child marks its event as a child wake");

  // The recovered parent repaints on the next healthy visible heartbeat: one
  // wake, both flags cleared, and the inline list is what the panel draws.
  let parentWakes = 0;
  const recovered = { notify(entity) { if (entity == null) parentWakes += 1; } };
  o._rootCx = recovered;
  o._asyncCx = recovered;
  o._lastPanelVisible = true;
  o.stopFrameTimer();
  o.onIdleHeartbeat(m.cx);
  assert.equal(parentWakes, 1, "the health heartbeat wakes the recovered parent exactly once");
  assert.equal(o._stageDirtyOnShow, false, "the delivered flush clears the dirty flag");
  assert.equal(o._requestsInlinePending, false, "and clears the pending inline list");
  const inlineTree = o.render(m.cx);
  assert.notEqual(find(inlineTree, "requests-list"), null, "the parent draws the requests list inline");

  // The inline row (no retained RequestsView) keeps the real parent cx
  // fallback: a live parent cx still confirms the wake when every stored cx
  // is dead.
  const inlineChip = find(inlineTree, "req-src-11");
  assert.ok(inlineChip, "the inline row still draws its source chip");
  const deadParent2 = { notify() { throw new Error("dead parent"); } };
  o._rootCx = deadParent2;
  o._pollCx = null;
  o._asyncCx = deadParent2;
  let liveWakes = 0;
  const liveParent = { stop_propagation() {}, notify(entity) { if (entity == null) liveWakes += 1; } };
  calls.length = 0;
  inlineChip.__node.args.on_click({ stop_propagation() {} }, liveParent);
  assert.equal(calls.length, 1, "the inline row click goes through exactly one notifyAll");
  assert.equal(calls[0].fromChild, false, "an inline row click stays a parent-level event");
  assert.equal(liveWakes, 1, "the inline row still wakes the real parent cx");
  assert.equal(calls[0].ok, true, "and reports delivery through that parent cx");
  o.close();
});

test("a released stage child whose parent wake fails keeps the inline stage pending until a visible heartbeat repaints", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
  });
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return { view, releases: 0, release() { this.releases += 1; return true; }, set_props(p) { view.update?.(p); } };
  };
  const t0 = "2026-12-09T09:20:13.000Z";
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  const stageEnt = o._stageEntity;
  const reqEnt = o._requestsEntity;
  assert.ok(stageEnt && reqEnt && stageEnt.view, "both retained child entities exist");
  o.routes.set(21, {
    id: 21, agent: "codex", model: "gpt-5", served: "gpt-5", conv: "conv-a",
    done: true, status: 200, ms: 420, time: t0,
    tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }],
  });
  o.recompute();
  const stageTree = stageEnt.view.render();
  const pill = find(stageTree, "acct-pill-openai");
  assert.ok(pill, "the retained StageView draws its own account pill");

  // Real caller: the stage.js hover callback ignores the return value. The
  // stage child cannot repaint, RequestsView still can, and every parent
  // wake fails.
  let stageReleases = 0;
  stageEnt.release = () => { stageReleases += 1; return true; };
  const deadParent = {
    notify(entity) {
      if (entity === reqEnt) return; // RequestsView still repaints fine
      throw new Error(entity ? "dead stage entity" : "dead parent wake");
    },
  };
  o._rootCx = deadParent;
  o._pollCx = null;
  o._asyncCx = deadParent;
  let childWakes = 0;
  const childCx = {
    stop_propagation() {},
    notify(entity) {
      if (entity == null) { childWakes += 1; return; }
      throw new Error("dead child stage");
    },
  };
  const calls = [];
  const origRootAndStage = o.notifyRootAndStage.bind(o);
  o.notifyRootAndStage = (cx, fromStage) => {
    const ok = origRootAndStage(cx, fromStage);
    calls.push({ fromStage, ok });
    return ok;
  };
  pill.__node.args.on_hover(true, childCx);
  assert.equal(calls.length, 1, "the hover callback reaches notifyRootAndStage exactly once");
  assert.equal(o._stageEntity, null, "the stage child that could not repaint is released");
  assert.equal(stageReleases, 1, "and released exactly once");
  assert.equal(o._stageDirtyOnShow, true, "the failed parent wake keeps the panel dirty for the next heartbeat");
  assert.equal(o._stageInlinePending, true, "the released stage leaves an inline fallback pending");
  assert.equal(calls[0].ok, false, "the ignored return value reports no delivery");
  assert.equal(childWakes, 0, "a StageView child cx never counts as a parent wake");
  assert.equal(o._requestsEntity, reqEnt, "the healthy requests child is untouched");

  // A visible health heartbeat with a recovered parent repaints the stage
  // inline and clears both flags.
  let parentWakes = 0;
  const recovered = { notify(entity) { if (entity == null) parentWakes += 1; } };
  o._rootCx = recovered;
  o._asyncCx = recovered;
  o._lastPanelVisible = true;
  o.stopFrameTimer();
  o.onIdleHeartbeat(m.cx);
  assert.equal(parentWakes, 1, "the visible health heartbeat wakes the recovered parent exactly once");
  assert.equal(o._stageInlinePending, false, "the delivered repaint clears the pending inline stage");
  assert.equal(o._stageDirtyOnShow, false, "and the dirty flag");
  assert.ok(find(o.render(m.cx), "acct-pill-openai"), "the parent draws the stage inline again");

  // Same degradation through the other real entry: a visible trace snapshot
  // (gateway.js) whose notifyAll result the caller ignores.
  const o2 = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });
  const stageEnt2 = o2._stageEntity;
  const reqEnt2 = o2._requestsEntity;
  assert.ok(stageEnt2 && reqEnt2, "the second instance mounts both children");
  let stageReleases2 = 0;
  stageEnt2.release = () => { stageReleases2 += 1; return true; };
  const deadParent2 = {
    notify(entity) {
      if (entity === reqEnt2) return;
      throw new Error(entity ? "dead stage entity" : "dead parent wake");
    },
  };
  o2._rootCx = deadParent2;
  o2._pollCx = null;
  o2._asyncCx = deadParent2;
  // The live cx the snapshot brings cannot repaint the stage either.
  const deadCx = { notify(entity) { throw new Error(entity ? "dead stage on live cx" : "dead live wake"); } };
  const snapshotCalls = [];
  const origNotifyAll = o2.notifyAll.bind(o2);
  o2.notifyAll = (cx, fromStage) => { const ok = origNotifyAll(cx, fromStage); snapshotCalls.push(ok); return ok; };
  o2.applyTraceSnapshot({
    object: "trace",
    seq: 2,
    totals: { requests: 1, rerouted: 0, errors: 0 },
    routes: [{
      id: 31, agent: "codex", provider: "openai", model: "gpt-5", conv: "conv-a",
      done: true, status: 200, ms: 300, time: new Date().toISOString(),
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }],
    }],
  }, deadCx);
  assert.ok(snapshotCalls.length >= 1, "the visible snapshot goes through notifyAll");
  assert.equal(o2._stageEntity, null, "the failed stage child is released");
  assert.equal(stageReleases2, 1, "and released exactly once");
  assert.equal(o2._stageInlinePending, true, "the visible snapshot leaves the inline stage pending");
  assert.equal(o2._stageDirtyOnShow, true, "and keeps the panel dirty even though the caller ignored the result");
  assert.equal(snapshotCalls[snapshotCalls.length - 1], false, "notifyAll reports no delivery");
  let wakes2 = 0;
  const recovered2 = { notify(entity) { if (entity == null) wakes2 += 1; } };
  o2._rootCx = recovered2;
  o2._asyncCx = recovered2;
  o2._lastPanelVisible = true;
  o2.stopFrameTimer();
  o2.onIdleHeartbeat(m.cx);
  assert.equal(wakes2, 1, "the recovered parent is woken exactly once");
  assert.equal(o2._stageInlinePending, false, "the repaint clears the pending inline stage");
  assert.equal(o2._stageDirtyOnShow, false, "and the dirty flag");
  assert.ok(find(o2.render(m.cx), "acct-pill-openai"), "the stage renders inline again");
  o.close();
  o2.close();
});



// ---- R6 C-gate round: inline filter refresh, timer fallbacks, poll stamps, paired pending ----

test("account filter clicks retry a failed Routing wake with inline or retained requests", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    return { view, releases: 0, release() { this.releases += 1; return true; }, set_props(p) { view.update?.(p); } };
  };
  const makePanel = () => {
    const o = m.make({ loaded: true, offline: "", stageStyle: "minimal", size: { width: 336, height: 600 } });
    o.agents = [{ id: "codex", color: "#5e95d7" }];
    o.accounts = [{ key: "codex", name: "Codex", provider: "codex", model: "gpt-5" },
      { key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
    const time = new Date().toISOString();
    for (const [id, account] of [[1, "codex"], [2, "openai"]]) {
      o.routes.set(id, {
        id, agent: "codex", model: "gpt-5", served: "gpt-5", done: true, status: 200, ms: 300, time,
        tries: [{ id: account, done: true, status: 200 }],
      });
    }
    return o;
  };
  const setParent = (o, cx) => {
    o._rootCx = o._asyncCx = cx;
    o._pollCx = null;
  };
  let parentWakes = 0;
  const healthyParent = { notify(entity) { if (entity == null) parentWakes += 1; } };
  const recover = (o) => {
    setParent(o, healthyParent);
    o._lastPanelVisible = true;
    o.stopFrameTimer();
    const before = parentWakes;
    o.onIdleHeartbeat(m.cx);
    assert.equal(parentWakes, before + 1, "the healthy heartbeat woke the Routing parent exactly once");
    assert.equal(o._stageDirtyOnShow, false, "the delivered flush cleared the dirty flag");
  };
  const clickAccount = (o) => {
    const stage = o._stageEntity;
    const stageAnim = o._stageAnimEntity;
    const requests = o._requestsEntity;
    const notifies = [];
    setParent(o, {
      notify(entity) {
        notifies.push(entity);
        if (entity === stage || entity === stageAnim || (requests && entity === requests)) return;
        throw new Error("dead parent wake");
      },
    });
    const pill = find(stage.view.render(), "acct-pill-codex");
    assert.ok(pill, "the retained StageView draws its account pill");
    let childWakes = 0;
    const childCx = { stop_propagation() {}, notify() { childWakes += 1; } };
    const calls = [];
    const notifyAll = o.notifyAll;
    o.notifyAll = (cx, fromStage) => {
      const delivered = notifyAll.call(o, cx, fromStage);
      calls.push({ fromStage, delivered });
      return delivered;
    };
    try { pill.__node.args.on_click({ stop_propagation() {} }, childCx); }
    finally { o.notifyAll = notifyAll; }
    assert.equal(o.selectedAcct, "codex", "the real StageView click applied the account filter");
    const expected = [stage];
    if (stageAnim) expected.push(stageAnim);
    if (requests) expected.push(requests);
    expected.push(undefined);
    assert.deepEqual(notifies, expected,
      "the retained children (stage, its animation layer, requests) were notified before the failed parent wake");
    assert.equal(childWakes, 0, "the child's own cx never substitutes for the parent wake");
    return calls;
  };
  const inlineRowIds = (o) => {
    const list = find(o.render(m.cx), "requests-list");
    assert.ok(list, "the requests list is drawn inline by the parent");
    return list.__node.kids.map((row) => row.__node.id).sort();
  };

  // RequestsView fails and drops inline while the StageView stays mounted.
  const o = makePanel();
  const stageEnt = o._stageEntity;
  const reqEnt = o._requestsEntity;
  const splitParent = {
    notify(entity) {
      if (entity === stageEnt) return;
      throw new Error("dead requests / parent wake");
    },
  };
  setParent(o, splitParent);
  assert.equal(o.notifyAll(splitParent), false, "the inline list waits for a parent repaint");
  assert.equal(reqEnt.releases, 1, "the requests child was released exactly once");
  assert.equal(o._requestsEntity, null, "RequestsView is degraded to the inline list");
  assert.equal(o._requestsInlinePending, true, "the inline requests list stays pending");
  assert.equal(o._stageEntity, stageEnt, "the retained StageView survives the degradation");
  recover(o);
  assert.equal(o._requestsInlinePending, false, "the first recovery cleared inline pending");
  assert.deepEqual(inlineRowIds(o), ["req-row-1", "req-row-2"], "both accounts appear before the filter");

  assert.deepEqual(clickAccount(o), [{ fromStage: true, delivered: false }],
    "inline requests: the click's only notifyAll requires a parent wake");
  assert.equal(o._requestsEntity, null, "RequestsView stays inline after the click");
  assert.equal(o._stageDirtyOnShow, true, "the click left the panel dirty despite the stage child's success");
  recover(o);
  assert.equal(o._requestsInlinePending, false, "inline pending stays clear after the second recovery");
  assert.deepEqual(inlineRowIds(o), ["req-row-1"], "the inline list only shows the selected account's request");
  assert.equal(reqEnt.releases, 1, "the later click and recovery do not release RequestsView again");
  o.close();

  // Even with both children mounted, the parent owns the clear-filter chip.
  const retained = makePanel();
  assert.ok(retained._stageEntity && retained._requestsEntity, "both child views start retained");
  assert.equal(find(retained.render(m.cx), "clear-filter"), null, "no filter chip before the click");
  assert.deepEqual(clickAccount(retained), [{ fromStage: true, delivered: false }],
    "both children retained: the click's only notifyAll requires a parent wake");
  assert.equal(retained._stageDirtyOnShow, true, "the failed parent wake left the panel dirty with both children retained");
  recover(retained);
  assert.ok(find(retained.render(m.cx), "clear-filter"), "the recovered parent draws the filter chip");
  retained.close();
});

test("raceWithTimeout falls back to another known root timer when the first timer.after throws", async () => {
  const never = new Promise(() => {});
  let gwReads = 0;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      if (args.join(" ").includes("gateway.json")) { gwReads += 1; return never; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  // The boot spawn root cx carries a healthy timer; the async cx's throws.
  const healthyRoot = m.cx;
  const throwingAsync = { timer: { after() { throw new Error("dead async timer"); } } };
  const o = m.make({ offline: "" });
  o._asyncCx = throwingAsync;
  o._rootCx = healthyRoot;
  o._pollCx = healthyRoot;
  const after = [];
  const origAfter = healthyRoot.timer.after.bind(healthyRoot.timer);
  healthyRoot.timer.after = (ms, fn) => { after.push({ ms, fn }); return origAfter(ms, fn); };
  const initP = o.initTarget(healthyRoot);
  await flushMicrotasks();
  assert.equal(o.targetDiscovering, true, "discovery is marked while gateway.json is being read");
  assert.equal(gwReads, 1, "the hung read is issued exactly once");
  const guard = after.find((t) => t.ms === 15000);
  assert.ok(guard, "a healthy root timer registered the 15s fallback despite the throwing async timer");
  guard.fn();
  await initP;
  assert.equal(o.targetDiscovering, false, "the timed-out read releases targetDiscovering instead of locking startup");
  assert.equal(o.configReady, true, "the panel still finishes initialising");
  assert.equal(gwReads, 1, "the timeout does not re-issue the hung read");
  o.close();
});

test("poll stamps activity on a timeout failure and keeps its epoch through a 60s heartbeat in backoff", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  let traceCalls = 0;
  let gwReads = 0;
  const never = new Promise(() => {});
  const gw = deferred();
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("/v1/magpie/trace")) { traceCalls += 1; return never; }
      if (j.includes("gateway.json")) { gwReads += 1; return gw.promise; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const after = [];
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { after.push(ms); return origAfter(ms, fn); };
  m.cx.sleep = (ms) => new Promise((resolve) => { m.cx.timer.after(ms, resolve); });
  const baseUrl = "http://127.0.0.1:3425";
  const o = m.make({ loaded: true, offline: "", baseUrl, configReady: true, _bootPollingRequested: true });
  const realNow = Date.now;
  let now = realNow();
  const advance = (ms) => { now += ms; m.cx.advance(ms); return flushMicrotasks(20); };
  Date.now = () => now;
  try {
    void o.poll(m.cx);
    const epochBefore = o.pollEpoch;
    for (let round = 1; round <= 3; round++) {
      assert.equal(traceCalls, round, `round ${round}: issued one trace exec`);
      assert.equal(after.filter((ms) => ms === 45000).length, round, "each attempt registers a 45s guard");
      await advance(45000);
      assert.equal(o.failCount, round, "the timeout failure is counted");
      assert.equal(o._lastPollActivityAt, now, `round ${round}: the timeout-triggered catch stamps poll activity`);
      assert.equal(gwReads, round === 3 ? 1 : 0, "only the third failure reads gateway.json");
      if (round < 3) {
        assert.equal(after.filter((ms) => ms === 6000).length, round, "backoff registers its 6s wrapper");
        await advance(4000);
      }
    }

    // Same timeline relative to the third trace: timeout at 45s, discovery
    // response at 58s (before its own 15s guard), heartbeat at 60s.
    assert.equal(o._backoffWaiters.size, 0, "the third attempt is still in discovery, not backoff");
    await advance(13000);
    const discoveryAt = now;
    gw.resolve({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:3425" }) });
    await flushMicrotasks(20);
    assert.equal(o.discoveredBaseUrl, baseUrl, "real discovery accepted the unchanged address");
    assert.equal(o.baseUrl, baseUrl, "discovery did not switch targets");
    assert.equal(o._lastPollActivityAt, discoveryAt, "discovery's return stamps poll activity at 58s");
    assert.equal(o.pollEpoch, epochBefore, "discovery kept the poll epoch");
    assert.equal(o._backoffWaiters.size, 1, "the third attempt entered backoff after discovery");
    assert.equal(after.filter((ms) => ms === 6000).length, 3, "the third backoff also registers its wrapper");
    const [waiter] = o._backoffWaiters;

    await advance(2000);
    o.onIdleHeartbeat(m.cx);
    assert.deepEqual([...o._backoffWaiters], [waiter], "the heartbeat ran within the third backoff");
    assert.equal(o._lastPollActivityAt, discoveryAt, "the heartbeat kept the discovery stamp");
    assert.equal(o.pollEpoch, epochBefore, "the heartbeat did not retire the active poll epoch");
    assert.equal(traceCalls, 3, "the heartbeat did not start another trace exec");
  } finally {
    o.close();
    Date.now = realNow;
  }
});

test("a retired poll epoch waking from backoff does not refresh the new round's activity stamp", async () => {
  const gw = deferred();
  const never = new Promise(() => {});
  let traceCalls = 0;
  let gwReads = 0;
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("gateway.json")) { gwReads += 1; return gw.promise; }
      if (j.includes("/v1/magpie/trace")) {
        if (++traceCalls === 1) throw new Error("connection refused");
        return never;
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const sleeps = [];
  m.cx.sleep = (ms) => { sleeps.push(ms); return never; };
  const baseUrl = "http://127.0.0.1:3425";
  const realNow = Date.now;
  let now = realNow();
  const advance = (ms) => { now += ms; m.cx.advance(ms); };
  Date.now = () => now;
  try {
    for (const inner of [true, false]) {
      const branch = inner ? "inner catch" : "outer catch";
      const o = m.make({ loaded: true, offline: "", baseUrl, configReady: true, failCount: inner ? 2 : 0 });
      if (!inner) {
        // Throw once before trace exec so this iteration uses the outer catch.
        const wantsTracePolling = o.wantsTracePolling.bind(o);
        let first = true;
        o.wantsTracePolling = (vis) => {
          if (first) { first = false; throw new Error("fixture pre-exec failure"); }
          return wantsTracePolling(vis);
        };
      }
      const traceBefore = traceCalls;
      const sleepBefore = sleeps.length;
      const oldPoll = o.poll(m.cx);
      const oldEpoch = o.pollEpoch;
      await flushMicrotasks(20);
      assert.equal(traceCalls - traceBefore, inner ? 1 : 0, `${branch}: correct failure path before backoff`);
      assert.equal(o.failCount, inner ? 3 : 1, `${branch}: the failure is counted`);
      if (inner) {
        assert.equal(gwReads, 1, "the third trace failure started actual discovery");
        assert.equal(o._backoffWaiters.size, 0, "discovery is still awaiting its response");
        advance(1000);
        gw.resolve({ code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:3425" }) });
        await flushMicrotasks(20);
        assert.equal(o.discoveredBaseUrl, baseUrl, "discovery finished before retirement");
      }
      assert.deepEqual(sleeps.slice(sleepBefore), [4000], `${branch}: entered the 4s backoff`);
      assert.equal(o._backoffWaiters.size, 1, `${branch}: old epoch registered a real backoff waiter`);
      const [wakeOld] = o._backoffWaiters;

      advance(1000);
      // A new real poll advances the epoch and stamps its own start without
      // waking the old waiter. Its trace exec remains pending during the wake.
      const traceAtRestart = traceCalls;
      void o.poll(m.cx);
      assert.equal(o.pollEpoch, oldEpoch + 1, `${branch}: the new round retired the old epoch`);
      assert.equal(traceCalls, traceAtRestart + 1, `${branch}: the new round is awaiting a trace`);
      const newStamp = o._lastPollActivityAt;
      assert.equal(newStamp, now, `${branch}: the new round stamped its start`);
      advance(1000);
      wakeOld();
      await oldPoll;
      assert.equal(o._lastPollActivityAt, newStamp, `${branch}: the retired wake did not overwrite the new stamp`);
      assert.equal(o._backoffWaiters.size, 0, `${branch}: the old waiter settled`);
      o.close();
    }
  } finally {
    Date.now = realNow;
  }
});

test("_stepFrame clears paired inline pending only on a confirmed parent repaint", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const m = await loadMod({ home: ROOT, layout: visibleLayout, window: () => ({ platform: "linux", visible: true }) });
  const o = m.make({ loaded: true, offline: "" });
  o.stopFrameTimer();
  o.stageStyle = "stream";
  o.isWindowActive = () => true;
  o._lastAnimDrawAt = Date.now();
  o.lastSecTick = Date.now(); // suppress the once-per-second notifyAll branch
  o.shakes.set("shake-probe", Date.now());
  o._requestsInlinePending = true;

  // Child-only repaint: the retained StageView succeeds alone. The inline
  // requests fallback stays pending — the parent never redrew it.
  const stage = { releases: 0, release() { this.releases += 1; return true; } };
  o._stageEntity = stage;
  const stageOnly = { notify(entity) { if (entity !== stage) throw new Error("parent wake dead"); } };
  o._rootCx = stageOnly;
  o._pollCx = null;
  o._asyncCx = stageOnly;
  assert.equal(o._stepFrame(m.cx), true, "the animating frame delivers through the stage child");
  assert.equal(o._requestsInlinePending, true, "a child-only frame must not clear the inline requests pending flag");

  // Confirmed parent repaint: both inline pending flags clear as a pair.
  o.releaseStageEntity();
  assert.equal(o._stageInlinePending, true, "the released stage is pending before the parent wake");
  assert.equal(o._requestsInlinePending, true, "the inline requests are still pending before the parent wake");
  const parentRoot = { notify(entity) { if (entity) throw new Error("no entity expected"); } };
  o._rootCx = parentRoot;
  o._asyncCx = parentRoot;
  assert.equal(o._stepFrame(m.cx), true, "the animating frame delivers through the parent wake");
  assert.equal(o._stageInlinePending, false, "the confirmed parent repaint clears the stage pending flag");
  assert.equal(o._requestsInlinePending, false, "and the requests pending flag: cleared as a pair");
  o.close();
});

test("refreshAll races its hung exec at 25s and keeps a slow (<25s) response", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  const slow = deferred();
  let traceCalls = 0;
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: async (_cmd, args = []) => {
      const j = args.join(" ");
      if (j.includes("/v1/magpie/trace")) { traceCalls += 1; return slow.promise; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  const after = [];
  const origAfter = m.cx.timer.after.bind(m.cx.timer);
  m.cx.timer.after = (ms, fn) => { after.push({ ms, fn }); return origAfter(ms, fn); };
  const p = o.refreshAll(m.cx);
  p.catch(() => {});
  await flushMicrotasks(8);
  assert.equal(traceCalls, 1, "the refresh issues exactly one trace exec");
  const guard = after.find((t) => t.ms === 25000);
  assert.ok(guard, "refreshAll registers a 25s JS-side race (25s > execOpts 20s > curl 15s)");
  // Pass the old 15s deadline with the exec still pending before answering.
  const seqBefore = o.seq;
  m.cx.advance(16000);
  await flushMicrotasks(8);
  assert.equal(o.traceBusy, true, "the refresh is still in flight at 16s");
  assert.equal(o.seq, seqBefore, "no snapshot was applied while the exec was pending");
  const nextSeq = seqBefore + 1;
  slow.resolve({ code: 0, stdout: JSON.stringify({ ...TRACE, seq: nextSeq }) });
  await p;
  assert.equal(o.traceBusy, false, "the slow response completes the refresh instead of being discarded");
  assert.equal(o.seq, nextSeq, "the late trace snapshot advanced the sequence");
  // And the guard firing after the promise settled is a harmless no-op.
  guard.fn();
  await flushMicrotasks(8);
  o.close();
});

test("regression: seat identity never borrows a foreign quota, key kinds are API, masked hides API-key tells, and try rows keep their own plan snapshot", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 600 } });
  const { resolveEffectivePlan } = m.exports;

  // resolveEffectivePlan precision: kind "key" is API even with a user;
  // a provider WITH a user is never force-labeled API.
  assert.equal(resolveEffectivePlan("", "key", true), "API", 'kind "key" is API even with a user');
  assert.equal(resolveEffectivePlan("", "api", false), "API");
  assert.equal(resolveEffectivePlan("", "api_key", true), "API");
  assert.equal(resolveEffectivePlan("", "apikey", false), "API");
  assert.equal(resolveEffectivePlan("", "provider", false), "API", "a userless provider falls back to API");
  assert.equal(resolveEffectivePlan("", "provider", true), "", "a provider with a user is never force-labeled API");
  assert.equal(resolveEffectivePlan("", "oauth", false), "", "OAuth is not an API tier");
  assert.equal(resolveEffectivePlan("Pro", "key", false), "Pro", "an explicit plan always wins");

  // resolveSeatQuotaAcct: a known identity that matches no quota account
  // borrows nothing; only an identity-less seat may match a single-account group.
  o.quotas = {
    codex: { provider: "codex", name: "ChatGPT", accounts: [{ key: "u:x", user: "someone@example.invalid", plan: "pro" }] },
  };
  assert.equal(
    o.resolveSeatQuotaAcct({ key: "seat-1", provider: "codex", who: "other@example.invalid" }),
    null,
    "a foreign identity never borrows the group's only account");
  assert.equal(
    o.resolveSeatQuotaAcct({ key: "seat-2", provider: "codex" }),
    o.quotas.codex.accounts[0],
    "only an identity-less seat may match a single-account group");

  // An explicitly API-key seat never inherits the subscription plan of the
  // quota it matches: same provider, same user, kind "key" => API, not Pro.
  const keySeat = { key: "seat-key", provider: "codex", who: "someone@example.invalid", kind: "key", model: "gpt-6.2" };
  assert.equal(o.resolveSeatPlan(keySeat), "API", "a key seat stays API even when its matched quota says Pro");
  assert.equal(o.resolveSeatPlan({ ...keySeat, plan: "Pro" }), "Pro", "an explicit seat plan still wins over the kind");
  // The real hover card (seatHoverInfo path) agrees: the matched Pro quota
  // never upgrades the key seat's badge.
  o.accounts = [keySeat];
  o.masked = false;
  o.hoveredAcct = "seat-key";
  const keyPlan = find(o.render(m.cx), "acct-hover-plan");
  assert.ok(keyPlan, "the hover card renders a plan badge for the key seat");
  assert.deepEqual(texts(keyPlan), ["API"], "the badge shows API, not the matched Pro subscription");
  o.hoveredAcct = null;

  // Masked hover card never leaks the "API key" label; OAuth stays visible.
  o.accounts = [
    { key: "api-seat", provider: "codex", name: "Key Seat", who: "someone@example.invalid", kind: "api", model: "gpt-6.2" },
    { key: "oauth-seat", provider: "codex", name: "OAuth Seat", kind: "oauth", model: "gpt-6.2" },
  ];
  o.routes.set(1, {
    id: 1, agent: "codex", model: "gpt-6.2", done: false,
    tries: [{ id: "api-seat", name: "Key Seat", done: false }],
  });
  o.masked = true;
  o.hoveredAcct = "api-seat";
  const maskedCard = texts(find(o.render(m.cx), "acct-hover-card")).join(" ");
  assert.doesNotMatch(maskedCard, /API key/, "Masked hides the API-key tell");
  o.hoveredAcct = "oauth-seat";
  const oauthCard = texts(find(o.render(m.cx), "acct-hover-card")).join(" ");
  assert.match(oauthCard, /OAuth/, "non-API kinds stay visible while Masked");

  // Shown restores the API tell: a kind "api" seat now resolves its plan to
  // API before any quota, so the card shows the "API" plan badge and the
  // redundant "API key" kind label stays suppressed (no double API).
  o.hoveredAcct = "api-seat";
  o.masked = false;
  const shownCard = texts(find(o.render(m.cx), "acct-hover-card")).join(" ");
  assert.match(shownCard, /\bAPI\b/, "Shown restores the API tell via the plan badge");
  assert.doesNotMatch(shownCard, /API key/, "the kind label stays suppressed beside the API plan badge");
  o.hoveredAcct = null;

  // Try rows prefer their own plan snapshot over a newer seat plan.
  o.accounts = [{ key: "seat-a", provider: "codex", name: "Seat A", plan: "team", model: "gpt-6.2" }];
  o.routes.set(2, {
    id: 2, agent: "codex", account: "seat-a", time: Date.now(), done: true, status: 200,
    model: "gpt-6.2", totalMs: 10,
    tries: [{ id: "seat-a", name: "Seat A", done: true, status: 200, ms: 10, plan: "pro" }],
  });
  o.expandedRouteId = 2;
  const tryBadge = find(o.render(m.cx), "detail-try-plan-2-0");
  assert.ok(tryBadge, "the try row renders its plan badge");
  assert.deepEqual(texts(tryBadge), ["Pro"], "the historical try keeps its own plan snapshot");

  // Without a snapshot of its own, the try falls back to seat resolution.
  o.routes.get(2).tries = [{ id: "seat-a", name: "Seat A", done: true, status: 200, ms: 10 }];
  const fallbackBadge = find(o.render(m.cx), "detail-try-plan-2-0");
  assert.ok(fallbackBadge, "the try row still renders a badge without its own snapshot");
  assert.deepEqual(texts(fallbackBadge), ["Team"], "seat resolution fills in when no snapshot exists");
});

test("PR19-1: toggling back to Masked re-renders an already-shown trace fault in the same frame", async () => {
  // A Shown-state poll fault caches raw diagnostics; switching back to Masked
  // must re-mask the existing error text immediately, without waiting for the
  // next poll round.
  const m = await loadMod({ exec: async () => ({ code: 60, stdout: "", stderr: "Could not resolve: dns-a.corp.internal; connect to 2001:db8::dead:beef port 8443" }) });
  m.cx.sleep = (ms) => (ms >= 4000 ? new Promise(() => {}) : Promise.resolve());
  const o = m.make({ configReady: true, baseUrl: "https://edge-gw.corp.internal:8443", explicitBaseUrl: true, masked: false });
  const pollP = o.poll(m.cx);
  await flushMicrotasks(6);
  assert.match(o.offline, /corp\.internal/, "the Shown fault keeps the raw diagnostic until the mask changes");
  const redrawsBefore = m.cx.redraws;
  o.toggleMasked(m.cx);
  assert.equal(o.masked, true, "toggle flips the session mask");
  assert.ok(m.cx.redraws > redrawsBefore, "the toggle repaints in the same frame");
  assert.match(o.offline, /\[redacted-host\]/, "switching to Masked re-masks the cached fault immediately");
  assert.doesNotMatch(o.offline, /corp\.internal/, "no raw host leaks after toggling back to Masked");
  o.close();
  await pollP;
});

test("PR19-2: demo.json errors stay masked on the real demo entry even when Shown is remembered", async () => {
  // The remembered Shown preference must never unmask the real demo entry
  // (initTarget with demo:true): demo adoption brings its own safe defaults,
  // the demo stays preference-silent, and a normal reload still restores Shown.
  const demoHome = tmpdir("pr19-demo-shown");
  fs.mkdirSync(path.join(demoHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(demoHome, "mods/routing/config.json"), '{"demo":true}\n');
  fs.copyFileSync(path.join(ROOT, "mods/routing/demo.json"), path.join(demoHome, "mods/routing/demo.json"));
  const st = storage(new Map([["routing.masked", "false"]]));
  const m = await loadMod({ home: demoHome, store: st });
  const origRead = m.env.readTextFile;
  m.env.readTextFile = async (p) => {
    if (String(p).endsWith("demo.json")) throw new Error("EACCES opening C:\\Users\\John Doe\\demo.json");
    return origRead(p);
  };
  const o = m.make();
  await o.initTarget(m.cx);
  assert.equal(o.demo, true, "the real demo entry runs through initTarget");
  assert.equal(o.masked, true, "the demo entry adopts its own masked default instead of the remembered Shown");
  assert.equal(st.data.get("routing.masked"), "false", "entering demo never rewrites the stored preference");
  assert.match(o.offline, /^demo\.json: /);
  assert.doesNotMatch(o.offline, /John Doe/, "demo.json errors never leak raw paths under a remembered Shown");
  assert.ok(o.offline.includes("C:\\Users\\[redacted]\\demo.json"), o.offline);
  // The rendered UI shows the demo's own safe state from the first frame.
  const toggle = find(o.render(m.cx), "toggle-masked");
  assert.ok(texts(toggle).includes("Masked"), "the failed demo renders the Masked default");
  // Demo stays preference-silent: toggling writes zero storage.
  o.toggleMasked(m.cx);
  assert.equal(st.data.get("routing.masked"), "false", "demo toggle writes zero preferences");
  assert.ok(!o._maskSaveFailed, "demo save path stays quiet");
  // A legitimate fixture with masked:false still displays unmasked by design.
  const demoHome2 = tmpdir("pr19-demo-unmasked");
  fs.mkdirSync(path.join(demoHome2, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(demoHome2, "mods/routing/config.json"), '{"demo":true}\n');
  fs.writeFileSync(path.join(demoHome2, "mods/routing/demo.json"), '{"masked": false}');
  const m2 = await loadMod({ home: demoHome2, store: storage(new Map([["routing.masked", "false"]])) });
  const o2 = m2.make();
  await o2.initTarget(m2.cx);
  assert.equal(o2.loaded, true, "a valid demo fixture loads");
  assert.equal(o2.masked, false, "a legitimate fixture with masked:false displays by design");
  o2.close();
  // A normal (non-demo) reload restores the remembered Shown.
  const mNorm = await loadMod({ home: ROOT, store: st });
  assert.equal(mNorm.make().masked, false, "normal reload restores the remembered Shown");
  o.close();
});

test("PR19-3: masked preference save failures surface visibly without leaking, stale flush callbacks cannot overwrite", async () => {
  // Async persistence rejection (localStorage.flush) -> visible warning,
  // error content never shown.
  const st = storage(new Map([["routing.masked", "false"]]));
  const persist = deferred();
  st.flush = async () => { await persist.promise; throw new Error("synthetic-persist-error"); };
  const home = tmpdir("mask-warning");
  const m = await loadMod({ home, store: st });
  const o = m.make({ configReady: true, configError: true, offline: "Invalid gateway configuration" });
  const button = () => find(o.render(m.cx), "toggle-masked");
  assert.ok(texts(button()).includes("Shown"));
  button().__node.args.on_click({}, m.cx);
  assert.equal(st.data.get("routing.masked"), "true", "setItem updates the cache before the disk write settles");
  const redrawsBeforeFailure = m.cx.redraws;
  persist.resolve();
  await flushMicrotasks();
  const toggle = button(), label = texts(toggle).join(" "), tip = toggle.__node.args.tooltip;
  assert.match(label, /Masked.*not saved/i, "flush rejection is surfaced instead of staying silent");
  assert.match(tip, /not saved/i);
  assert.doesNotMatch(label + " " + tip, /synthetic-persist-error/);
  assert.ok(m.cx.redraws > redrawsBeforeFailure, "late failure wakes the root without another click");

  // Retry adopts a repaired demo config in the same panel. Demo has nothing to save.
  const dir = path.join(home, "mods/routing");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), '{"demo":true}');
  fs.writeFileSync(path.join(dir, "demo.json"), '{}');
  assert.equal(await o.retryGateway(m.cx), true);
  assert.equal(o.demo, true);
  const demoToggle = button();
  assert.doesNotMatch(texts(demoToggle).join(" ") + " " + demoToggle.__node.args.tooltip, /not saved/i,
    "demo must not inherit the live save warning");
  o.close();

  // Synchronous setItem throw -> immediate warning in the same frame.
  const st2 = storage();
  st2.setItem = () => { throw new Error("QuotaExceededError"); };
  const m2 = await loadMod({ home: ROOT, store: st2 });
  const o2 = m2.make({ loaded: true, offline: "" });
  o2.toggleMasked(m2.cx);
  assert.equal(o2._maskSaveFailed, true, "sync setItem failure is surfaced immediately");
  o2.close();

  // A successful save stays quiet, and a stale rejection from an older save
  // can never re-flag a newer successful save.
  const st3 = storage();
  let rejectFirst;
  const firstPromise = new Promise((_res, rej) => { rejectFirst = rej; });
  let flushCalls = 0;
  st3.flush = () => { flushCalls += 1; return flushCalls === 1 ? firstPromise : Promise.resolve(); };
  const m3 = await loadMod({ home: ROOT, store: st3 });
  const o3 = m3.make({ loaded: true, offline: "" });
  o3.toggleMasked(m3.cx);
  o3.toggleMasked(m3.cx);
  await flushMicrotasks();
  assert.equal(st3.data.get("routing.masked"), "true", "the latest state was saved");
  rejectFirst(new Error("stale write failed"));
  await flushMicrotasks();
  assert.doesNotMatch(texts(find(o3.render(m3.cx), "toggle-masked")).join(" "), /not saved/i);
  st3.flush = () => Promise.reject(new Error("late failure after close"));
  o3.toggleMasked(m3.cx);
  o3.close();
  const redrawsAtClose = m3.cx.redraws;
  await flushMicrotasks();
  assert.equal(m3.cx.redraws, redrawsAtClose, "late rejection must not repaint a closed panel");
});

test("PR19-4: active streaming meta fits the mono width it actually renders with", async () => {
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true }),
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
  });
  const o = m.make({ loaded: true, offline: "" });
  const now = Date.now();
  o.routes.set(3, {
    id: 3, agent: "codex", model: "codex/gpt-6.2-sol", served: "codex/gpt-6.2-sol",
    time: new Date(now - 31400).toISOString(), done: false,
    firstReasoning: 800, firstText: 3200, estTok: 4063, bytes: 557988,
    prompt: { tokens: 146304 }, tries: [{ id: "codex", name: "Codex", done: false }],
  });
  // Sum the actual row's children, gaps, and padding, including the flexible
  // spacer's minimum. Reusing the fitter's budget would hide an omitted child.
  o.size = { width: 200, height: 600 };
  const line = find(o.render(m.cx), "req-row-3").__node.kids[1].__node;
  const [group, spacer, stat] = line.kids;
  const [phase, meta] = texts(group);
  const rowInnerW = o.geometry().W + 10;
  const fixedW = line.args.pl + (line.kids.length - 1) * line.args.gap + spacer.__node.args.min_w
    + o.timeTextW(texts(stat)[0]) + o.estTextW(phase, group.__node.kids[0].__node.args.text_size, true)
    + (group.__node.kids.length - 1) * group.__node.args.gap;
  assert.equal(phase, "Streaming");
  assert.ok(meta?.endsWith("\u2026"), "meta truncates to the mono budget instead of overflowing");
  assert.ok(fixedW + o.timeTextW(meta) <= rowInnerW,
    `streaming meta uses ${o.timeTextW(meta)}px but the whole row leaves ${rowInnerW - fixedW}px`);
  // Wider rows keep the full text verbatim (existing behavior preserved).
  o.size = { width: 246, height: 600 };
  const wide = texts(find(o.render(m.cx), "req-row-3").__node.kids[1]);
  assert.ok(wide.includes("· 146k in · ~4.1k out"), "W=246 keeps the full meta verbatim");
});

test("PR19-5: retry unreachable cards and restored trace faults follow the current privacy mask", async () => {
  // A reachable non-loopback target whose Retry exhausts: the card must
  // re-render under the CURRENT mask, not the string frozen at fault time.
  const m = await loadMod({
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("/v1/magpie/trace")) return { code: 60, stdout: "", stderr: "connect refused" };
      return { code: 0, stdout: JSON.stringify({ data: [] }) };
    },
  });
  const o = m.make({ configReady: true, baseUrl: "https://edge-gw.corp.internal:8443", explicitBaseUrl: true, masked: false });
  await o.retryGateway(m.cx);
  assert.equal(o.offline, "Magpie gateway unreachable (https://edge-gw.corp.internal:8443)", "the Shown retry card shows the target");
  let shown = texts(o.render(m.cx)).join(" ");
  assert.ok(shown.includes("edge-gw.corp.internal"), "the unmasked card renders the target address");
  o.toggleMasked(m.cx);
  assert.equal(o.offline, "Magpie gateway unreachable", "switching to Masked re-renders the retry card without the address");
  shown = texts(o.render(m.cx)).join(" ");
  assert.ok(!shown.includes("corp.internal"), "no raw target leaks after toggling to Masked");
  o.close();

  // A restored trace fault re-renders under the mask CURRENT at restore time,
  // even when the user flipped the toggle while the Retry was in flight.
  const gate = deferred();
  const m2 = await loadMod({
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("/v1/magpie/trace")) return gate.promise;
      return { code: 0, stdout: JSON.stringify({ data: [] }) };
    },
  });
  const o2 = m2.make({
    configReady: true, baseUrl: "https://edge-gw.corp.internal:8443", explicitBaseUrl: true, masked: false,
    loaded: false, failCount: 3,
    offline: "Remote trace error: Could not resolve: dns-a.corp.internal; connect to 2001:db8::dead:beef",
    _offlineFault: {
      scope: "Remote", httpStatus: undefined,
      message: "Could not resolve: dns-a.corp.internal; connect to 2001:db8::dead:beef",
      extraHost: "edge-gw.corp.internal", remote: null,
    },
  });
  const p = o2.retryGateway(m2.cx);
  await flushMicrotasks(8);
  o2.toggleMasked(m2.cx); // flip to Masked while the retry's trace is parked
  gate.resolve({ code: 60, stdout: "", stderr: "connect refused" });
  await p;
  assert.match(o2.offline, /\[redacted-host\]/, "the restored fault re-renders redacted");
  assert.doesNotMatch(o2.offline, /corp\.internal|dead:beef/, "the mid-retry Masked flip hides the restored raw diagnostic");
  o2.close();
});

test("hardening: tabs-routing wheel follows the accumulated swipe direction and a stray mouse-up is not a tab click", async () => {
  const tabsMod = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "one", active: true }, { id: "t2", name: "two", active: false }] }],
  });
  const tv = new tabsMod.Tabs();
  tv.init({}, tabsMod.cx);
  // a throttled swipe released by an event whose own delta is 0: the gesture's sign decides
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    tabsMod.runs.length = 0;
    tv.wheel({ delta: { y: 25 } });
    assert.deepEqual(tabsMod.runs.at(-1), ["tab.prev", undefined], "a positive swipe goes to the previous tab");
    // A positive swipe still accumulating inside the 100ms throttle window,
    // then released by an event whose own delta is 0: the gesture's sign
    // decides, so this stays tab.prev (an e.delta.y > 0 reading would
    // misjudge the zero-delta release as tab.next).
    tabsMod.runs.length = 0;
    now += 10;
    tv.wheel({ delta: { y: 65 } });
    now += 120;
    tv.wheel({ delta: { y: 0 } });
    assert.deepEqual(tabsMod.runs.at(-1), ["tab.prev", undefined], "a zero-delta release of a throttled positive swipe stays tab.prev");
    now += 200;
    tabsMod.runs.length = 0;
    tv.wheel({ delta: { y: -25 } });
    assert.deepEqual(tabsMod.runs.at(-1), ["tab.next", undefined], "a negative swipe goes to the next tab");
  } finally {
    Date.now = realNow;
  }
  // a button released over a tab after a press that began elsewhere selects nothing
  const tree = tv.render(tabsMod.cx);
  const tab = find(tree, "tab-t2");
  assert.ok(tab, "tab-t2 renders");
  tabsMod.runs.length = 0;
  tv.pressed = null;
  tab.__node.args.on_mouse_up_left({}, tabsMod.cx);
  assert.equal(tabsMod.runs.some(([c]) => c === "tab.select"), false, "an unpressed release is not a click");
  tab.__node.args.on_mouse_down_left({ click_count: 1 }, tabsMod.cx);
  tab.__node.args.on_mouse_up_left({}, tabsMod.cx);
  assert.deepEqual(tabsMod.runs.filter(([c]) => c === "tab.select"), [["tab.select", { id: "t2" }]], "press and release on the same tab still selects it");
});

test("hardening: loadDemo retires the live target's in-flight work and clears its filters", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "" });
  o.selectedAgent = "codex";
  o.selectedAcct = "x";
  o.statusFilter = "error";
  o.shakes.set("k", 1);
  const epoch = o.targetEpoch || 0, gen = o.traceGen, quotaSeq = o.quotaFetchSeq || 0;
  o.agentWrites.set("codex", { pending: true });
  await o.loadDemo(m.cx);
  assert.ok(o.targetEpoch > epoch, "a late live reply for the old target is now stale");
  assert.ok(o.traceGen > gen);
  assert.ok((o.quotaFetchSeq || 0) > quotaSeq);
  assert.equal(o.agentWrites.size, 0);
  assert.equal(o.shakes.size, 0);
  assert.equal(o.selectedAgent, null);
  assert.equal(o.selectedAcct, null);
  assert.equal(o.statusFilter, null);
  o.close();
});

test("hardening v0.16.15: null-proto KIND_LABELS, remote _geoCache key, loadDemo/_restartLiveLoops busy reset, zoomed stage resize, and NTP rollback", async () => {
  let zoom = 1;
  let hcCalls = 0;
  const m = await loadMod({
    home: ROOT,
    settings: () => ({ zoom }),
    hc: async () => { hcCalls++; return { code: 0, stdout: '[{"name":"box1"}]' }; },
  });
  const o = m.make({ loaded: true, configReady: true, offline: "", masked: true });
  o.agents = [{ id: "codex" }];
  o.accounts = [{ key: "s1", name: "OpenAI", provider: "OpenAI", model: "mybox.local" }];
  for (const kind of ["constructor", "__proto__", "toString"]) {
    assert.doesNotThrow(() => o.seatHoverInfo({ ...o.accounts[0], kind }), `kind=${kind} never throws`);
  }

  o.accounts = [{ key: "s1", name: "OpenAI", provider: "OpenAI", model: "mybox" }];
  const g1 = o.geometry();
  assert.equal(g1.acctLayout.rows[0].model, "mybox");
  o.remote = "mybox";
  const g2 = o.geometry();
  assert.equal(g2.acctLayout.rows[0].model, "[redacted-host]", "changing remote invalidates _geoCache");

  o.traceInFlight = Promise.resolve(); o.traceBusy = true;
  o.quotaInFlight = Promise.resolve(); o.quotaBusy = true;
  o._restartLiveLoops(m.cx);
  assert.deepEqual([o.traceInFlight, o.traceBusy, o.quotaInFlight, o.quotaBusy], [null, false, null, false]);

  o.traceInFlight = Promise.resolve(); o.traceBusy = true;
  o.quotaInFlight = Promise.resolve(); o.quotaBusy = true;
  await o.loadDemo(m.cx);
  assert.deepEqual([o.traceInFlight, o.traceBusy, o.quotaInFlight, o.quotaBusy], [null, false, null, false]);

  o.demo = false; o.offline = "";
  const stageEl = find(o.render(m.cx), "stage");
  stageEl.__node.args.on_size_change({ width: 400, height: 120 }, m.cx);
  zoom = 1.25; // logical stageWidth() is now 320 while size.width is still 400
  let notified = 0;
  const origNotifyAll = o.notifyAll.bind(o);
  o.notifyAll = (cx2) => { notified++; return origNotifyAll(cx2); };
  stageEl.__node.args.on_size_change({ width: 500, height: 120 }, m.cx); // logical w = 400 != prevW 320
  assert.equal(notified, 1, "zoom-then-drag resize triggers notifyAll against stageWidth()");

  o.routes.set(77, { id: 77, agent: "codex", done: true, status: 200, tries: [{ id: "s1", done: true, status: 200 }] });
  const fFly = { id: 77, agent: "codex", seat: "s1", state: "fly", phase: "out", tryIndex: 0, t0: 50_000, ms: 1000, segs: [] };
  o.advance(fFly, 10_000);
  assert.equal(fFly.t0, 10_000, "clock step-back clamps fly t0");
  const fAway = { id: 77, agent: "codex", seat: "s1", state: "away", awayT0: 50_000 };
  o.advance(fAway, 10_000);
  assert.equal(fAway.state, "gone", "clock step-back retires away flight");

  o._hcMachinesAt = Date.now() + 60_000;
  await o.loadHcMachines(m.cx);
  assert.equal(hcCalls, 1, "future _hcMachinesAt refreshes on clock step-back");
  o.close();

  const tabsMod = await loadTabsMod({
    spaces: () => [{ id: "s1", active: true, tabs: [{ id: "t1", name: "one", active: true }, { id: "t2", name: "two", active: false }] }],
  });
  const tv = new tabsMod.Tabs();
  tv.init({}, tabsMod.cx);
  const realNow = Date.now;
  let now = 500_000;
  Date.now = () => now;
  try {
    tv.wheel({ delta: { y: 25 } });
    tabsMod.runs.length = 0;
    now = 400_000; // NTP stepped back 100s
    tv.wheel({ delta: { y: -25 } });
    assert.deepEqual(tabsMod.runs.at(-1), ["tab.next", undefined], "wheel works immediately after NTP step-back");
  } finally {
    Date.now = realNow;
  }
});

test("stability & CPU fixes: default backgroundPolling=off, stale route frame cap, hidden heartbeat backoff, pure stage render, idle route-events cursor, and concurrency error cooldown", async () => {
  let layoutCalls = 0;
  let panelHidden = true;
  let winActive = true;
  const execCalls = [];
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true, active: winActive }),
    layout: () => {
      layoutCalls += 1;
      return { id: "root", children: [{ id: "panel", hidden: panelHidden, children: [{ id: "routing", content: { mod: "routing" } }] }] };
    },
    exec: async (_cmd, args = []) => {
      execCalls.push(args.join(" "));
      return { code: 0, stdout: "internal error\n__HM_HTTP_STATUS__:500", stderr: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, stageStyle: "stream", size: { width: 380, height: 600 } });

  // 1. Default backgroundPolling is "off": hidden panel does not poll trace even with alertsEnabled=true.
  assert.equal(o.backgroundPolling, "off");
  assert.equal(o.wantsTracePolling({ winVisible: true, panelVisible: false }), false);
  assert.equal(o.wantsTracePolling({ winVisible: true, panelVisible: true }), true);

  // 2. Hidden heartbeat backs off layout() FFI probes for IDLE_VIS_HIDDEN_MS (2500ms).
  const realNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    layoutCalls = 0;
    o._lastPanelVisible = null;
    o._lastHiddenProbeAt = 0;
    o.onIdleHeartbeat(m.cx);
    assert.equal(layoutCalls, 1, "first hidden heartbeat probes layout()");
    now += 500;
    o.onIdleHeartbeat(m.cx);
    now += 500;
    o.onIdleHeartbeat(m.cx);
    assert.equal(layoutCalls, 1, "hidden heartbeats within 2500ms skip layout() FFI");
    now += 2000;
    o.onIdleHeartbeat(m.cx);
    assert.equal(layoutCalls, 2, "hidden heartbeat re-probes after IDLE_VIS_HIDDEN_MS elapses");

    // 3. Stale unfinished routes (both numeric t0 and ISO time) past FRAME_LOOP_MAX_MS no longer pin 30 FPS.
    panelHidden = false;
    o._visCache.at = 0;
    o.routes.set(99, { id: 99, agent: "claude", done: false, t0: now - 130_000, tries: [] });
    o.routes.set(98, { id: 98, agent: "claude", done: false, time: new Date(now - 130_000).toISOString(), tries: [] });
    assert.equal(o.needsFrameLoop(), false, "stale unfinished routes (t0 and ISO time) past 120s stop earning frames");
    o.routes.set(100, { id: 100, agent: "claude", done: false, time: new Date(now - 5_000).toISOString(), tries: [] });
    assert.equal(o.needsFrameLoop(), true, "fresh unfinished ISO-time route earns frames while active");
    winActive = false;
    assert.equal(o.needsFrameLoop(), false, "unfocused window earns zero frames");
    winActive = true;

    // 3b. When renderBody() observes panelVisible=true, onIdleHeartbeat bypasses hidden 2.5s backoff on next tick.
    o._lastPanelVisible = false;
    o._lastHiddenProbeAt = now - 500;
    o._visCache = { at: now, winVisible: true, panelVisible: true };
    const callsBeforeReveal = layoutCalls;
    o.onIdleHeartbeat(m.cx);
    assert.equal(layoutCalls, callsBeforeReveal + 1, "heartbeat probes immediately when renderBody observed panelVisible=true");

    // 4. renderStageChildren never calls ensureFrameTimer during render().
    let ensureCalled = 0;
    o.ensureFrameTimer = () => { ensureCalled += 1; };
    o._stageDim.at = now;
    o.render(m.cx);
    assert.equal(ensureCalled, 0, "renderStageChildren does not schedule host timers inside render()");

    // 5. applyRouteEventsSnapshot with unchanged routes and bumped cursor does not trigger full notifyAll.
    o.routes.clear();
    o.traceRestricted = true;
    o.loaded = true;
    o._routeEventsCursor = "10";
    let notifyCount = 0;
    o.notifyAll = () => { notifyCount += 1; return true; };
    o.applyRouteEventsSnapshot({ cursor: "11", routes: [] }, m.cx, { sentGen: o.traceGen, fromPoll: true });
    assert.equal(notifyCount, 0, "idle cursor bump with no route deltas skips notifyAll");

    // 6. fetchConcurrency error stamps _concurrencyAt so subsequent calls obey 10s cooldown.
    o._concurrencyAt = 0;
    execCalls.length = 0;
    await o.fetchConcurrency(m.cx);
    assert.equal(execCalls.length, 1, "first concurrency probe runs");
    assert.equal(o._concurrencyAt, now, "error branch stamps _concurrencyAt for cooldown");
    now += 2000;
    await o.fetchConcurrency(m.cx);
    assert.equal(execCalls.length, 1, "second concurrency probe within 10s after 500 error is throttled");
  } finally {
    Date.now = realNow;
    o.close();
  }
});

// A retained-child host: mounts StageView/StageAnimView/RequestsView through
// cx.new and counts which child each notify actually repainted, so a test can
// tell the animation layer apart from the static one.
function childEntityHost(m) {
  const ents = [];
  const counts = { stage: 0, anim: 0, requests: 0, root: 0 };
  m.cx.new = (Cls, initProps) => {
    const view = new Cls(initProps);
    view.init?.(initProps, m.cx);
    const ent = { view, name: Cls.name, set_props(p) { view.update?.(p); }, release() { return true; } };
    ents.push(ent);
    return ent;
  };
  m.cx.notify = (target) => {
    if (!target || !ents.includes(target)) { counts.root += 1; return; }
    if (target.name === "StageView") counts.stage += 1;
    else if (target.name === "StageAnimView") counts.anim += 1;
    else counts.requests += 1;
  };
  return { ents, counts };
}

// Every fill path a rendered frame painted, in paint order.
function fillPathsOf(tree) {
  const out = [];
  const seen = new Set();
  const walk = (v) => {
    if (v == null || typeof v === "string" || typeof v === "number") return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node;
    if (!n || seen.has(n)) return;
    seen.add(n);
    if (n.paintPath?.__path?.fill) out.push(n.paintPath.__path);
    n.kids.forEach(walk);
  };
  walk(tree);
  return out;
}

test("a steady 30 FPS stream frame repaints only the animation layer", async () => {
  const m = await loadMod({ home: ROOT });
  const host = childEntityHost(m);
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 200 }, stageStyle: "stream" });
  assert.ok(o._stageEntity && o._stageAnimEntity, "both stage layers are retained children");
  assert.equal(host.counts.stage + host.counts.anim, 0, "init() itself repaints nothing");
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  o.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, bytes: 64, estTok: 4, tries: [{ id: "openai", name: "OpenAI", done: false, status: 200 }] });
  o.recompute();
  o._rootCx = { notify: (entity) => m.cx.notify(entity) };
  o.isWindowActive = () => true;

  // 1. Steady state: a live route, no shake offset, no pill dim transition and
  //    no route change — the 33ms frame repaints the animation layer alone.
  o.lastSecTick = Date.now();
  const before = { ...host.counts };
  o._stepFrame(m.cx);
  assert.equal(host.counts.anim, before.anim + 1, "the animation layer repaints the frame");
  assert.equal(host.counts.stage, before.stage, "the static layer (pills, icons, port dots) is not rebuilt");

  // 2. A shake moves a pill, so the static layer must repaint too.
  o.shakes.set("openai", Date.now());
  o.lastSecTick = Date.now();
  const beforeShake = { ...host.counts };
  o._stepFrame(m.cx);
  assert.equal(host.counts.stage, beforeShake.stage + 1, "a shake repaints the static layer");
  assert.equal(host.counts.anim, beforeShake.anim + 1, "and the animation layer with it");
  o.shakes.clear();

  // 3. A pill idlePillOpacity transition lives in the static layer.
  Object.assign(o._stageDim, { from: 1, to: 0.48, at: Date.now() });
  o.lastSecTick = Date.now();
  const beforeDim = { ...host.counts };
  o._stepFrame(m.cx);
  assert.equal(host.counts.stage, beforeDim.stage + 1, "a pill dim transition repaints the static layer");
  Object.assign(o._stageDim, { from: 0.48, to: 0.48, at: 0 });

  // 4. Hover and route changes are topology/focus notifications: both layers
  //    move together so no stale filament is left over the new pills.
  o.hoveredAgent = "codex";
  const beforeHover = { ...host.counts };
  o.notifyAll(m.cx);
  assert.equal(host.counts.stage, beforeHover.stage + 1, "a hover repaints the static layer");
  assert.equal(host.counts.anim, beforeHover.anim + 1, "and keeps the animation layer in lockstep");
  o.hoveredAgent = null;
  o.routes.set(2, { id: 2, agent: "codex", model: "gpt-5", done: true, status: 200, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] });
  o.recompute();
  const beforeRoute = { ...host.counts };
  o.notifyAll(m.cx);
  assert.equal(host.counts.stage, beforeRoute.stage + 1, "a route change repaints the static layer");
  assert.equal(host.counts.anim, beforeRoute.anim + 1, "and the animation layer");

  // 5. The two layers really split the drawing: filaments below, pills above.
  const animTree = o._stageAnimEntity.view.render(m.cx);
  const stageTree = o._stageEntity.view.render(m.cx);
  assert.notEqual(find(animTree, "wire-glow-codex-openai"), null, "the live wire's track is drawn by the animation layer");
  assert.equal(find(animTree, "agent-pill-codex"), null, "the animation layer draws no pills");
  assert.equal(find(animTree, "port-live-s:openai"), null, "nor any port dots");
  assert.notEqual(find(stageTree, "agent-pill-codex"), null, "the static layer draws the pills");
  assert.notEqual(find(stageTree, "port-live-s:openai"), null, "and the port dots");
  assert.equal(find(stageTree, "wire-glow-codex-openai"), null, "the moving wire is not drawn twice");
  o.close();
});

test("tapered filaments build one closed add_polygon fill and keep their guards", async () => {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 200 } });
  const poly = o.flat([[10, 20, 110, 20]]);
  assert.ok(poly && poly.L === 100, "a straight 100px polyline");

  // Guards: sub-2px ribbons and any non-finite input draw nothing.
  assert.equal(o.taperedRibbonPath(poly, 30, 31.9, 1.2, 1.8, 10), null, "a ribbon shorter than 2px is skipped");
  assert.equal(o.taperedRibbonPath(null, 0, 40, 1.2, 1.8, 10), null, "no polyline, no ribbon");
  assert.equal(o.taperedRibbonPath(poly, NaN, 40, 1.2, 1.8, 10), null, "a non-finite tail is rejected");
  assert.equal(o.taperedRibbonPath(poly, 0, Infinity, 1.2, 1.8, 10), null, "a non-finite head is rejected");
  assert.equal(o.taperedRibbonPath(poly, 0, 40, 0, 1.8, 10), null, "a zero half-width is rejected");
  assert.equal(o.taperedRibbonPath({ xs: [0, NaN], ys: [20, 20], len: [0, 100], L: 100 }, 0, 40, 1.2, 1.8, 10), null,
    "a polyline that answers non-finite points is rejected");

  const path = o.taperedRibbonPath(poly, 10, 50, 1.2, 1.8, 10);
  const rec = path.__path;
  assert.equal(rec.fill, true, "the filament is a fill, not a stroke");
  assert.equal(rec.ops.length, 1, "one add_polygon call replaces the whole move_to/line_to/close fan");
  const [op, closed, pts] = rec.ops[0];
  assert.equal(op, "add_polygon");
  assert.equal(closed, true, "the polygon is closed");
  assert.equal(pts.length, 23, "11 left samples + 2 nose points + 10 right samples = 23 vertices");
  assert.ok(pts.every((p) => Array.isArray(p) && p.length === 2
    && Number.isFinite(p[0]) && Number.isFinite(p[1])),
  "every vertex is a finite [x, y] tuple, matching the host add_polygon signature");
  assert.deepEqual(pts[0], [20, 20], "the tail tip starts at the requested distance with zero half-width");
  assert.notDeepEqual(pts[pts.length - 1], pts[0],
    "the last vertex never repeats the first: no zero-length closing edge");
  const halfW = Math.max(...pts.map((p) => Math.abs(p[1] - 20)));
  assert.ok(halfW > 1.1 && halfW <= 1.2 + 1e-9, `the head half-width stays within maxHalfW (${halfW})`);
  assert.ok(pts[11][0] > 60 && pts[12][0] > 60, "the rounded nose reaches past the head point");

  // A real stream frame paints every filament through the same path.
  const m2 = await loadMod({ home: ROOT });
  const o2 = m2.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 200 }, stageStyle: "stream" });
  o2.agents = [{ id: "codex", color: "#5e95d7" }];
  o2.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  o2.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, bytes: 64, estTok: 4, tries: [{ id: "openai", name: "OpenAI", done: false, status: 200 }] });
  o2.recompute();
  const fills = fillPathsOf(o2.render(m2.cx));
  assert.ok(fills.length >= 1, "a live stream wire paints at least one filament");
  for (const f of fills) {
    assert.equal(f.ops.length, 1, "each filament is a single path build");
    assert.equal(f.ops[0][0], "add_polygon", "the frame takes the add_polygon branch");
    assert.equal(f.ops[0][1], true, "closed");
  }
  o2.close();
});

test("StageAnimView degrades through its own error boundary and releases exactly once", async () => {
  const m = await loadMod({
    home: ROOT,
    layout: () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] }),
    window: () => ({ platform: "linux", visible: true }),
  });
  const host = childEntityHost(m);
  const afterOwners = [];
  const retryFns = [];
  const origAfter = m.cx.timer.after;
  m.cx.timer.after = (ms, fn, opts) => { retryFns.push(fn); afterOwners.push(opts?.owner); return origAfter(ms, fn, opts); };
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 200 }, stageStyle: "stream" });
  const anim = o._stageAnimEntity;
  let releases = 0;
  anim.release = () => { releases += 1; return true; };
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  o.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, bytes: 64, tries: [{ id: "openai", name: "OpenAI", done: false, status: 200 }] });
  o.recompute();

  // 1. A throwing animation layer draws nothing, records its own error, and
  //    arms one owner-bound retry instead of taking the stage down.
  const origAnim = o.renderStageAnimChildren.bind(o);
  o.renderStageAnimChildren = () => { throw new Error("anim boom"); };
  const errTree = anim.view.render(m.cx);
  assert.equal(errTree.__node.kids.length, 0, "a failed animation layer draws nothing");
  assert.ok(o._stageAnimRenderError, "the animation error is recorded");
  assert.equal(afterOwners.at(-1), o, "the retry timer is bound to root Routing");
  afterOwners.length = 0;
  assert.doesNotThrow(() => anim.view.render(m.cx));
  assert.deepEqual(afterOwners, [], "a repeated failure does not re-arm the retry");

  // The armed retry really repaints the animation layer: running the captured
  // retryRender wakes StageAnimView through notifyStageAnim — a root-only
  // notify would leave the failed child frozen forever.
  const animBeforeRetry = host.counts.anim;
  retryFns.at(-1)(m.cx);
  assert.equal(host.counts.anim, animBeforeRetry + 1, "the armed retry repaints the animation layer");
  assert.equal(releases, 0, "a repaintable layer is not released by its retry");

  o.renderStageAnimChildren = origAnim;
  assert.notEqual(find(anim.view.render(m.cx), "wire-glow-codex-openai"), null, "the recovered layer draws its wires again");
  assert.equal(o._stageAnimRenderError, null, "a healthy render clears the recorded error");

  // 2. Releasing the animation child leaves StageView painting both layers.
  o.releaseStageAnimEntity();
  assert.equal(o._stageAnimEntity, null, "the animation entity reference is cleared");
  assert.equal(o._stageAnimRenderError, null, "a stale animation error is cleared");
  assert.equal(releases, 1, "the animation entity is released exactly once");
  assert.equal(o._stageInlinePending, true, "the inline fallback waits for a repaint");
  const merged = o._stageEntity.view.render(m.cx);
  assert.notEqual(find(merged, "agent-pill-codex"), null, "StageView still draws the pills");
  assert.notEqual(find(merged, "wire-glow-codex-openai"), null, "and paints the animation layer itself");
  o.releaseStageAnimEntity();
  assert.equal(releases, 1, "a second release is a no-op");
  const probe = new anim.view.constructor({ hostId: o._hostId, bare: false });
  probe.init?.({ hostId: o._hostId, bare: false }, m.cx);
  assert.equal(probe.render(m.cx).__node.kids.length, 0, "the released host mapping is gone");

  // 2b. The same retry fired after the layer is gone takes the release
  // fallback: notifyStageAnim fails, so it wakes StageView instead of
  // spinning on a dead child.
  const stageBeforeFallback = host.counts.stage;
  retryFns.at(-1)(m.cx);
  assert.equal(host.counts.stage, stageBeforeFallback + 1, "the fallback wakes StageView when the layer cannot repaint");
  assert.equal(releases, 1, "the fallback never releases the dropped layer twice");

  // 3. close() releases what is left exactly once each.
  let stageReleases = 0;
  o._stageEntity.release = () => { stageReleases += 1; return true; };
  o.close();
  assert.equal(stageReleases, 1, "close() releases StageView");
  assert.equal(releases, 1, "close() never releases the dropped animation child twice");
});

test("the derived stage topology cache misses on every topology, focus, style and shake change", async () => {
  const themeObj = { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" };
  const m = await loadMod({ home: ROOT, theme: themeObj });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 336, height: 200 }, stageStyle: "stream" });
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "openai", name: "OpenAI", provider: "openai", model: "gpt-5" }];
  o.routes.set(1, { id: 1, agent: "codex", model: "gpt-5", done: false, bytes: 64, tries: [{ id: "openai", name: "OpenAI", done: false, status: 200 }] });
  o.recompute();

  // A steady frame reuses the very same derived object, wire list and live sets.
  let prev = o.stageDerived();
  assert.equal(o.stageDerived(), prev, "an unchanged stage hits the cache");
  assert.equal(o.stageRenderState().liveSeats, prev.liveSeats, "the pills read the cached live seats");
  assert.equal(o.stageRenderState().liveAgents, prev.liveAgents, "and the cached live agents");
  assert.equal(o.stageDerived().wires, prev.wires, "the ordered wire list is reused, not rescanned");
  const now = Date.now();
  const frame = o.stageWiresForRender(now, "", "");
  assert.equal(o.stageWiresForRender(now, "", "").moving, frame.moving, "one render pass shares one wire list");
  assert.equal(frame.moving.length, 1, "only the moving wire is animated");

  /** @param {string} label @param {() => void} mutate */
  const miss = (label, mutate) => {
    mutate();
    const next = o.stageDerived();
    assert.notEqual(next, prev, label);
    prev = next;
    return next;
  };
  let d = miss("hovering an agent invalidates the cache", () => { o.hoveredAgent = "codex"; });
  assert.equal(d.focusAgent, "codex");
  assert.equal(d.hovering, true);
  d = miss("clearing the hover invalidates the cache", () => { o.hoveredAgent = null; });
  assert.equal(d.hovering, false);
  d = miss("selecting an account invalidates the cache", () => { o.selectedAcct = "openai"; });
  assert.equal(d.focusAcct, "openai");
  // A focused history wire is cached for the static layer, never animated.
  o.routes.set(2, { id: 2, agent: "codex", model: "gpt-5", done: true, status: 200, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] });
  d = miss("a new route invalidates the cache", () => {});
  assert.ok(d.wires.length >= 1, "the focused history wire is on the stage");
  assert.equal(d.activeWires.length, 1, "only the live wire is animatable");
  d = miss("selecting an agent invalidates the cache", () => { o.selectedAcct = null; o.selectedAgent = "codex"; });
  assert.equal(d.focusAgent, "codex");
  d = miss("a style switch invalidates the cache", () => { o.selectedAgent = null; o.stageStyle = "magpie"; });
  assert.equal(d.hovering, false);
  d = miss("a shake invalidates the cache", () => { o.shakes.set("openai", Date.now()); });
  d = miss("an expiring shake invalidates the cache", () => { o.shakes.clear(); });
  d = miss("a recompute invalidates the cache", () => { o.recompute(); });
  d = miss("a theme flip invalidates the cache", () => {
    themeObj.surface = "#111827"; themeObj.canvas = "#1f2937"; themeObj.foreground = "#f9fafb";
  });
  assert.equal(d.isLight, false, "the derived cache follows the dark theme");
  // The dark hue is the theme-aware companion, not the light one.
  const lightHue = o.stageDerived(true).liveSeats.get("openai");
  assert.notEqual(d.liveSeats.get("openai"), lightHue, "the live seat hue is rebuilt for the new theme");
  o.close();
});

// ---------------------------------------------------------------------------
// Magpie flier regressions: the four wingbeat frames ride the 396ms flap
// clock and the 2400ms shuttle, the sky caps birds at MAGPIE_ALOFT_MAX (8,
// upstream hive's ALOFT), the whole animation pass is free of .opacity()
// layers (alpha rides in the rgba colours), a negative or rolled-back clock
// never feeds NaN into the flight math, and the per-wire geometry bundle
// serves hot frames from cache while resize/topology rebuild it exactly.
// ---------------------------------------------------------------------------

// The animation-layer ctx for a stage, exactly the shape StageAnimView.render()
// hands renderStageAnimChildren().
function magpieAnimCtx(o, animNow) {
  return {
    t: { foreground: "#e6e6e6" },
    pal: { err: "#e26a6a", light: false },
    g: o.geometry(),
    ...o.stageRenderState(),
    animNow,
    now: animNow,
  };
}

// One walk over every recorder node in a tree, each visited once.
function eachNode(tree, visit) {
  const seen = new Set();
  const walk = (v) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node;
    if (!n || seen.has(n)) return;
    seen.add(n);
    visit(v, n);
    n.kids.forEach(walk);
  };
  walk(tree);
}

// Every flier SVG the tree drew, as { node, path }.
function flierNodes(tree) {
  const out = [];
  eachNode(tree, (v, n) => {
    for (const k of n.kids) {
      if (typeof k === "string" && k.startsWith("mods/routing/icons/flier-")) out.push({ node: v, path: k });
    }
  });
  return out;
}

// How many .opacity() calls the tree made — the magpie animation pass must be
// zero: every alpha rides in a painted rgba colour instead.
function opacityCallCount(tree) {
  let count = 0;
  eachNode(tree, (_v, n) => { if (n.methods.has("opacity")) count++; });
  return count;
}

// The shuttle dots by their drawn size: the 7px halo and the 3.5px core.
function dotCounts(tree) {
  let halo = 0, core = 0;
  eachNode(tree, (_v, n) => {
    if (n.args?.size === 7 && n.args?.rounded === 3.5) halo++;
    if (n.args?.size === 3.5 && n.args?.rounded === 1.75) core++;
  });
  return { halo, core };
}

// The paint_path colour an id'd wire node painted.
function wirePaintColor(tree, id) {
  const el = find(tree, id);
  assert.notEqual(el, null, `${id} is drawn`);
  const paint = el.__node.kids.find((k) => k.__node?.paintColor);
  assert.notEqual(paint, undefined, `${id} paints a path`);
  return paint.__node.paintColor;
}

test("magpie mode flies the four flier frames on the 396ms wingbeat, turns at the 2400ms shuttle half, pins the beak to the dot, and stacks no .opacity() layer", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "magpie";
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "claude-sonnet-4" }];
  o.routes.set(1, {
    id: 1, agent: "claude", model: "m", done: false,
    tries: [{ id: "anthropic", name: "Anthropic", done: false }],
  });
  o.recompute();

  const frameAt = (animNow) => {
    const tree = o.renderStageAnimChildren(magpieAnimCtx(o, animNow));
    return { tree, fliers: flierNodes(tree) };
  };

  // Each wingbeat frame lasts exactly three 33ms timer ticks (99ms).
  for (let tick = 2; tick < 14; tick++) {
    assert.equal(frameAt(tick * 33).fliers[0]?.path,
      `mods/routing/icons/flier-r-${Math.floor(tick / 3) % 4}.svg`, `timer tick ${tick}`);
  }

  // The 2400ms shuttle turns left past its half: 1100ms still flies right
  // (frame 3, past the fade-out gate), the turn instant itself (1200ms,
  // p = easeIO(0) = 0) draws nothing rather than snapping a bird in, and
  // 1250/1300ms fly left on frames 0 and 1.
  assert.equal(frameAt(1100).fliers[0]?.path, "mods/routing/icons/flier-r-3.svg");
  assert.equal(frameAt(1200).fliers.length, 0, "the turn instant fades the bird in, never snaps");
  assert.equal(frameAt(1250).fliers[0]?.path, "mods/routing/icons/flier-l-0.svg");
  const left = frameAt(1300);
  assert.equal(left.fliers[0]?.path, "mods/routing/icons/flier-l-1.svg");

  // The beak tip pins to the request dot: the 36x32 viewBox drawn at 27 x 24
  // puts the right-facing anchor (34.9, 18.7) at (26.175, 14.025) and the
  // left-facing one (1.1, 18.7) at (0.825, 14.025) inside the box.
  const BEAK_X_R = 34.9 / 36 * 27, BEAK_X_L = 1.1 / 36 * 27, BEAK_Y = 18.7 / 32 * 24;
  const beakCheck = (animNow, beakX) => {
    const { tree, fliers } = frameAt(animNow);
    assert.equal(fliers.length, 1);
    const args = fliers[0].node.__node.args;
    assert.equal(args.w, 27, "the flier is drawn 27 wide");
    assert.equal(args.h, 24, "the flier is drawn 24 tall — the 36:32 ratio");
    const dots = [];
    eachNode(tree, (_v, n) => { if (n.args?.size === 7 && n.args?.rounded === 3.5) dots.push(n.args); });
    assert.equal(dots.length, 1, "the wire's halo dot is drawn");
    const bob = Math.sin(animNow / 115 + 0 * 2.1) * 1.1;
    assert.ok(Math.abs(args.left + beakX - (dots[0].left + 3.5)) < 1e-9,
      `animNow=${animNow}: the beak tip pins to the dot's centre x`);
    assert.ok(Math.abs(args.top + BEAK_Y - (dots[0].top + 3.5 + bob)) < 1e-9,
      `animNow=${animNow}: the beak tip pins to the dot's centre y plus the bob`);
  };
  beakCheck(300, BEAK_X_R);   // rightward, op = 1
  beakCheck(1300, BEAK_X_L);  // leftward

  // Zero .opacity() in the whole pass; every alpha rides in an rgba colour.
  const tree = frameAt(300).tree;
  assert.equal(opacityCallCount(tree), 0, "the magpie animation pass stacks no .opacity() layer");
  const glowColor = wirePaintColor(tree, "wire-glow-claude-anthropic");
  const coreColor = wirePaintColor(tree, "wire-core-claude-anthropic");
  assert.equal(parseInt(glowColor.slice(7, 9), 16), Math.round(0.14 * 255), "the glow bakes 0.14 into the painted colour");
  assert.equal(parseInt(coreColor.slice(7, 9), 16), Math.round(0.78 * 255), "the core bakes 0.78 into the painted colour");
  const flier = flierNodes(tree)[0];
  const haloBg = [], coreBg = [];
  eachNode(tree, (_v, n) => {
    if (n.args?.size === 7 && n.args?.rounded === 3.5) haloBg.push(n.args.bg);
    if (n.args?.size === 3.5 && n.args?.rounded === 1.75) coreBg.push(n.args.bg);
  });
  assert.equal(haloBg.length, 1);
  assert.equal(coreBg.length, 1);
  assert.equal(haloBg[0].slice(0, 7), glowColor.slice(0, 7), "the halo dot shares the wire hue");
  assert.equal(parseInt(haloBg[0].slice(7, 9), 16), Math.round(0.28 * 255), "the halo bakes 0.28 (op = 1)");
  assert.equal(parseInt(coreBg[0].slice(7, 9), 16), Math.round(0.95 * 255), "the core bakes 0.95 (op = 1)");
  const flierTint = flier.node.__node.args.text_color;
  assert.equal(typeof flierTint, "string");
  assert.equal(flierTint.length, 9, "the flier tints through an rgba text_color");
  assert.equal(parseInt(flierTint.slice(7, 9), 16), Math.round(0.92 * 255), "the flier bakes 0.92 (op = 1)");
});

test("magpie phases survive hover skips and predecessor retirement without visibility FFI", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "magpie", size: { width: 500, height: 600 } });
  for (const [id, agent, seat] of [[1, "claude", "anthropic"], [2, "codex", "openai"]]) {
    o.routes.set(id, { id, agent, done: false, tries: [{ id: seat, name: seat, done: false }] });
  }
  o.recompute();
  let visibilityCalls = 0;
  o.isPanelVisible = o.isWindowActive = () => { visibilityCalls++; return true; };
  const draw = () => o.renderStageAnimChildren(magpieAnimCtx(o, 600));
  const before = flierNodes(draw());
  assert.equal(before.length, 2, "both wires have visible birds before focusing");
  const target = before[1];
  o.hoveredAgent = "codex";
  const focused = flierNodes(draw());
  assert.equal(focused.length, 1, "hover skips the preceding non-matching wire");
  assert.deepEqual(focused[0].node.__node.args, target.node.__node.args, "hover cannot move or reverse the remaining bird");
  assert.equal(focused[0].path, target.path, "hover keeps its direction and flap frame");
  assert.equal(o._wirePhase.get("codex\u0000openai"), 1, "phase comes from the stable wire identity");
  o.hoveredAgent = null;
  const retired = o.routes.get(1);
  o.routes.set(1, { ...retired, done: true, tries: [{ ...retired.tries[0], done: true, status: 200 }] });
  o.recompute();
  const after = flierNodes(draw());
  assert.equal(after.length, 1, "only the remaining live wire flies");
  assert.deepEqual(after[0].node.__node.args, target.node.__node.args, "retirement keeps the bird in place");
  assert.equal(after[0].path, target.path, "retirement keeps its direction");
  o.renderStageStaticChildren({ ...magpieAnimCtx(o, 600), sf: {} });
  assert.equal(visibilityCalls, 0, "magpie tracks and ports never probe native-loop visibility");
  const light = { surface: "#ffffff", canvas: "#ffffff", foreground: "#111111" };
  o.stageRenderState(light);
  assert.equal(o._stageDerived.isLight, true, "stage state consumes the supplied theme");
  o.renderStageAnimChildren({ ...magpieAnimCtx(o, 600), t: light });
  assert.equal(o._stageDerived.isLight, true, "the wire pass reuses the supplied theme, not the host's dark default");
});

test("ten magpie wires fly ten dots but at most MAGPIE_ALOFT_MAX = 8 birds", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "magpie";
  const agents = ["claude", "codex", "pi", "pig"];
  const seats = ["anthropic", "openai", "anyrouter"];
  o.agents = agents.map((id) => ({ id, color: "#d97757" }));
  o.accounts = seats.map((key) => ({ key, name: key, model: "m" }));
  const pairs = [];
  for (const a of agents) for (const k of seats) if (pairs.length < 10) pairs.push([a, k]);
  assert.equal(pairs.length, 10);
  pairs.forEach(([a, k], i) => o.routes.set(i + 1, {
    id: i + 1, agent: a, model: "m", done: false,
    tries: [{ id: k, name: k, done: false }],
  }));
  o.recompute();
  assert.equal(o.agents.length, 4, "four agents on the stage");
  assert.equal(o.accounts.length, 3, "three seats on the stage");

  // animNow=600 puts every wire mid-travel (shuttle x in [0.35, 0.5], op = 1),
  // so all ten dots draw at full opacity and the cap is the only limiter.
  const tree = o.renderStageAnimChildren(magpieAnimCtx(o, 600));
  assert.equal(flierNodes(tree).length, 8, "the sky carries at most MAGPIE_ALOFT_MAX birds");
  const dots = dotCounts(tree);
  assert.equal(dots.halo, 10, "every active wire keeps its halo dot");
  assert.equal(dots.core, 10, "every active wire keeps its core dot");
  assert.equal(opacityCallCount(tree), 0, "the crowded sky still stacks no .opacity() layer");
});

test("a negative or rolled-back magpie clock renders finite flight geometry, never NaN", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "magpie";
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "m" }];
  o.routes.set(1, {
    id: 1, agent: "claude", model: "m", done: false,
    tries: [{ id: "anthropic", name: "Anthropic", done: false }],
  });
  o.recompute();

  const sweep = (tree, label) => {
    eachNode(tree, (_v, n) => {
      for (const [k, val] of Object.entries(n.args)) {
        if (typeof val === "number") assert.ok(Number.isFinite(val), `${label}: ${k} is finite (${val})`);
        if (typeof val === "string") assert.ok(!val.includes("NaN"), `${label}: ${k} carries no NaN`);
      }
    });
  };

  // A wall clock far behind zero: the non-negative modulo keeps both phases in
  // [0, 1) — u = 2200/2400 leftward on flap frame 1 — and the bird still flies.
  // A single-% implementation would land frame -4 or the wrong side here.
  const cold = o.renderStageAnimChildren(magpieAnimCtx(o, -5000));
  sweep(cold, "negative clock");
  assert.equal(flierNodes(cold)[0]?.path, "mods/routing/icons/flier-l-1.svg",
    "the negative clock flies the leftward frame the non-negative modulo picks");

  // A rollback mid-flight: the frame after the jump back is finite and draws
  // the frame a positive clock would (u = 500/2400 rightward, flap frame 1).
  o.renderStageAnimChildren(magpieAnimCtx(o, 10000));
  const back = o.renderStageAnimChildren(magpieAnimCtx(o, 500));
  sweep(back, "rolled-back clock");
  assert.equal(flierNodes(back)[0]?.path, "mods/routing/icons/flier-r-1.svg",
    "the rolled-back clock flies the same frame a forward clock would");
});

test("the magpie wire geometry bundle serves hot frames from cache and rebuilds on resize or topology change", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "magpie";
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "m" }];
  o.routes.set(1, {
    id: 1, agent: "claude", model: "m", done: false,
    tries: [{ id: "anthropic", name: "Anthropic", done: false }],
  });
  o.recompute();

  let curveCalls = 0;
  const origCurve = o.curveBetween.bind(o);
  o.curveBetween = (...a) => { curveCalls++; return origCurve(...a); };

  const cachedPathOf = (tree, id) => {
    const el = find(tree, id);
    assert.notEqual(el, null, `${id} is drawn`);
    const paint = el.__node.kids.find((k) => k.__node?.paintPath);
    assert.notEqual(paint, undefined, `${id} paints a path`);
    return paint.__node.paintPath;
  };

  // Cold frame: the one wire's curve is resolved once and bundled.
  const tree1 = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, 1, "the cold frame resolves the wire's curve once");
  assert.equal(o._wireGeoCache.rows.size, 1, "one bundled row per active wire");

  // Hot frame at the same geometry and membership: not one curve is rebuilt,
  // and the frame paints the very same cached path objects.
  const tree2 = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, 1, "the hot frame resolves zero curves: the bundle serves it");
  assert.equal(cachedPathOf(tree2, "wire-glow-claude-anthropic"), cachedPathOf(tree1, "wire-glow-claude-anthropic"),
    "the hot frame paints the cached glow path object");
  assert.equal(cachedPathOf(tree2, "wire-core-claude-anthropic"), cachedPathOf(tree1, "wire-core-claude-anthropic"),
    "the hot frame paints the cached core path object");

  const topoRev = o._topoRev;
  const bundle = o._wireGeoCache;
  o.routes.set(1, { ...o.routes.get(1), bytes: 1024 });
  o.recompute();
  assert.equal(o._topoRev, topoRev, "a streaming update without topology changes keeps the revision");
  assert.equal(o._stageDerived, null, "route-derived state is still invalidated");
  assert.equal(o._stageWires, null, "the wire list is still invalidated");
  const hot = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, 1, "recompute without topology changes builds zero curves");
  assert.equal(o._wireGeoCache, bundle, "the geometry bundle remains a cache hit");
  assert.equal(cachedPathOf(hot, "wire-core-claude-anthropic"), cachedPathOf(tree1, "wire-core-claude-anthropic"));

  // Resize: the geometry signature moves, the bundle rebuilds.
  o.size = { width: 640, height: 600 };
  o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, 2, "the resized frame rebuilds the wire's curve");
  assert.equal(o._wireGeoCache.rows.size, 1, "the resized bundle holds the same single wire");

  // Topology: a second live wire joins, membership changes, both rows rebuild.
  o.routes.set(2, {
    id: 2, agent: "codex", model: "m", done: false,
    tries: [{ id: "openai", name: "OpenAI", done: false }],
  });
  o.recompute();
  const tree4 = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, 4, "the topology change rebuilds every wire's curve");
  assert.equal(o._wireGeoCache.rows.size, 2, "the rebuilt bundle holds both wires");
  assert.notEqual(find(tree4, "wire-core-claude-anthropic"), null, "the original wire still draws");
  assert.notEqual(find(tree4, "wire-core-codex-openai"), null, "the new wire draws");

  // Static-row index drift: done-route rows sit ahead of the live wire's rows.
  // Dropping the static route and re-adding an equivalent done route under the
  // live agent keeps W/H/agentW/ax/sx and the moving wire set identical, yet
  // the live wire's agentIndex/acctIndex shift to row 0 — the bundle must be
  // rebuilt, never served from the stale rows.
  o.routes.clear();
  o.routes.set(1, { id: 1, agent: "g1", model: "m", done: true, tries: [{ id: "k0", name: "K0", done: true }] });
  o.routes.set(2, { id: 2, agent: "a2", model: "m", done: false, tries: [{ id: "k1", name: "K1", done: false }] });
  o.recompute();
  const driftBase = curveCalls;
  o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, driftBase + 1, "the cold drift frame resolves the wire's curve once");
  const bundleD1 = o._wireGeoCache;
  const rowD1 = bundleD1.rows.get("a2\u0000k1");
  assert.notEqual(rowD1, undefined, "the drift frame bundles the live wire");
  assert.equal(rowD1.c.y0, o.geometry().agent(1).cy, "before the drift the wire starts on agent row 1");
  assert.equal(rowD1.c.y3, o.geometry().acct(1).cy, "before the drift the wire ends on account row 1");

  o.routes.delete(1);
  o.routes.set(3, { id: 3, agent: "a2", model: "m", done: true, tries: [{ id: "k2", name: "K2", done: true }] });
  o.recompute();
  assert.equal(o.agentIndex("a2"), 0, "the removed static agent row shifts the live agent to row 0");
  assert.equal(o.acctIndex("k1"), 0, "the removed static seat row shifts the live seat to row 0");
  const treeD2 = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.notEqual(o._wireGeoCache, bundleD1, "the index drift rebuilds the geometry bundle");
  assert.equal(curveCalls, driftBase + 2, "the drifted frame re-resolves the wire's curve");
  const rowD2 = o._wireGeoCache.rows.get("a2\u0000k1");
  assert.notEqual(rowD2, undefined, "the rebuilt bundle holds the live wire");
  const gAfter = o.geometry();
  assert.equal(rowD2.c.y0, gAfter.agent(0).cy, "the rebuilt curve starts on the new agent row");
  assert.equal(rowD2.c.y3, gAfter.acct(0).cy, "the rebuilt curve ends on the new account row");
  assert.notEqual(rowD2.c.y0, rowD1.c.y0, "the wire's y0 moved to the new row");
  assert.notEqual(rowD2.c.y3, rowD1.c.y3, "the wire's y3 moved to the new row");
  assert.notEqual(find(treeD2, "wire-core-a2-k1"), null, "the drifted wire still draws");

  // coreW partial rebuild: hovering the live wire flips matched and widens the
  // core stroke. Only the core path is rebuilt — the glow path object is kept.
  const glowBefore = cachedPathOf(treeD2, "wire-glow-a2-k1");
  const coreBefore = cachedPathOf(treeD2, "wire-core-a2-k1");
  o.hoveredAgent = "a2";
  const treeH = o.renderStageAnimChildren(magpieAnimCtx(o, 5000));
  assert.equal(curveCalls, driftBase + 2, "the hover frame rebuilds no curve: the row survives");
  const rowH = o._wireGeoCache.rows.get("a2\u0000k1");
  assert.equal(rowH, rowD2, "the hover frame reuses the bundled row");
  assert.equal(rowH.coreW, 2, "the matched wire's core width widened to 2");
  assert.equal(cachedPathOf(treeH, "wire-glow-a2-k1"), glowBefore, "the hover frame paints the same glow path object");
  assert.notEqual(cachedPathOf(treeH, "wire-core-a2-k1"), coreBefore, "the hover frame paints a new core path object");
});

test("adaptive stage vertical spacing fills box height, centers shorter columns, and clears corner plan pips", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", masked: false, size: { width: 336, height: 600 } });

  const expectedGaps = [0, 12, 10, 8, 6, 6];
  const expectedH = [54, 86, 120, 150, 176, 208];
  for (let n = 1; n <= 6; n++) {
    o.agents = Array.from({ length: n }, (_, i) => ({ id: i === 0 ? "codex" : `agent-${i}`, color: "#5e95d7" }));
    o.accounts = Array.from({ length: n }, (_, i) => ({ key: `acct-${i}`, name: `Acct${i}`, provider: "openai", plan: "pro", model: "gpt-5" }));
    const g = o.geometry();
    assert.equal(g.rowGap, expectedGaps[n - 1], `n=${n} uses expected adaptive rowGap`);
    assert.equal(g.H, expectedH[n - 1], `n=${n} card height follows the STAGE_EDGE_TOP/BOTTOM formula`);
    if (n >= 2) {
      assert.equal(g.agent(0).cy - 13, 6, `n=${n} top pill starts at the 6px top edge pad`);
      assert.equal(g.agent(n - 1).cy + 13, g.H - 16, `n=${n} bottom pill ends at the 16px bottom edge pad`);
      // #stage-style-toggle (~16px tall at bottom(3) of the p(6) #stage-card) tops
      // out 19px above the card bottom: the bottom row must clear it by >= 3px.
      assert.ok(g.H - (g.acct(n - 1).cy + 13) + 6 >= 22, `n=${n} bottom acct pill clears #stage-style-toggle`);
    } else {
      assert.equal(g.agent(0).cy, 22, "single row centers in the usable band [6, H-16] of STAGE_MIN_H");
      assert.ok(g.H - (g.acct(0).cy + 13) + 6 >= 22, "n=1 bottom acct pill clears #stage-style-toggle");
    }
  }

  // n=6 is the tightest rowGap (6px): rendered pips keep the geometry's clearance.
  // Longer names keep pillW >= 84 so the corner pips actually render.
  o.accounts = Array.from({ length: 6 }, (_, i) => ({ key: `acct-${i}`, name: `Account-${i}`, provider: "openai", plan: "pro", model: "gpt-6.2-sol" }));
  const tightTree = o.render(m.cx);
  assert.ok(find(tightTree, "acct-plan-acct-0").__node.args.top >= 0, "n=6 top row plan pip stays inside the stage");
  for (let i = 1; i < 6; i++) {
    const prevPill = find(tightTree, `acct-pill-acct-${i - 1}`).__node.args;
    const pip = find(tightTree, `acct-plan-acct-${i}`).__node.args;
    assert.ok(pip.top > prevPill.top + prevPill.h, `n=6 row ${i} plan pip clears the pill above`);
  }

  // Asymmetric counts: 4 agents vs 2 accounts -> accounts column centers inside H with equal rowGap
  o.agents = [
    { id: "codex", color: "#5e95d7" },
    { id: "alma", color: "#849e4a" },
    { id: "magpie", color: "#00a6b0" },
    { id: "grok", color: "#bb77b1" },
  ];
  o.accounts = [
    { key: "chatgpt", name: "ChatGPT", provider: "openai", plan: "pro", model: "gpt-6.2-sol" },
    { key: "workbuddy", name: "WorkBuddy", provider: "workbuddy", plan: "free", model: "deepseek-v4.1-flash" },
  ];
  let g = o.geometry();
  assert.equal(g.H, 150);
  assert.equal(g.rowGap, 8);
  const bandCy = 6 + (g.H - 6 - 16) / 2; // center of the usable band [STAGE_EDGE_TOP, H - STAGE_EDGE_BOTTOM]
  assert.equal(g.acct(0).cy, g.agent(1).cy, "2-account top pill aligns with middle-upper agent row");
  assert.equal(g.acct(1).cy, g.agent(2).cy, "2-account bottom pill aligns with middle-lower agent row");
  assert.equal((g.acct(0).cy + g.acct(1).cy) / 2, bandCy, "shorter 2-account column is vertically centered in the usable band");

  // 4 agents vs 1 account -> single account sits at the usable band's center
  o.accounts = [{ key: "chatgpt", name: "ChatGPT", provider: "openai", plan: "pro", model: "gpt-6.2-sol" }];
  g = o.geometry();
  assert.equal(g.acct(0).cy, 6 + (g.H - 6 - 16) / 2, "single account centers vertically beside 4 agents");

  // Corner plan pip on lower row keeps >= 2px clearance below previous account pill
  o.accounts = [
    { key: "chatgpt", name: "ChatGPT", provider: "openai", plan: "pro", model: "gpt-6.2-sol" },
    { key: "workbuddy", name: "WorkBuddy", provider: "workbuddy", plan: "free", model: "deepseek-v4.1-flash" },
  ];
  const tree = o.render(m.cx);
  const pill0Top = find(tree, "acct-pill-chatgpt").__node.args.top;
  const pill0Bottom = pill0Top + find(tree, "acct-pill-chatgpt").__node.args.h;
  const pip1Top = find(tree, "acct-plan-workbuddy").__node.args.top;
  assert.ok(pip1Top > pill0Bottom + 2, `corner pip (${pip1Top}) clears pill above (${pill0Bottom}) by > 2px`);
  o.close();
});

test("request rows use balanced vertical spacing and explicit 1.3 line height", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", masked: false, size: { width: 336, height: 800 } });
  const now = Date.now();
  o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "magpie", color: "#00a6b0" }];
  o.accounts = [{ key: "chatgpt", name: "ChatGPT", provider: "openai", model: "gpt-6.2-sol" }];
  o.routes.set(901, {
    id: 901,
    agent: "magpie",
    model: "gpt-6.2-sol",
    time: new Date(now - 2000).toISOString(),
    done: false,
    tries: [{ id: "chatgpt", name: "ChatGPT", provider: "openai", done: false }],
  });
  o.routes.set(902, {
    id: 902,
    agent: "codex",
    model: "gpt-6.2-sol",
    kind: "guardian",
    time: new Date(now - 10_000).toISOString(),
    done: true,
    status: 200,
    ms: 2000,
    tokens: 80000,
    tries: [{ id: "chatgpt", name: "ChatGPT", provider: "openai", done: true, status: 200 }],
  });

  const tree = o.render(m.cx);
  for (const rid of [901, 902]) {
    const row = find(tree, `req-row-${rid}`);
    assert.ok(row, `req-row-${rid} exists`);
    const node = row.__node;
    assert.equal(node.args.pt, 6, `req-row-${rid} uses top padding 6`);
    assert.equal(node.args.pb, 5, `req-row-${rid} uses bottom padding 5`);
    assert.equal(node.args.gap, 3, `req-row-${rid} uses 3px line gap`);
    assert.equal(node.kids.length, 2, `req-row-${rid} keeps 2 direct child lines when collapsed`);
    assert.equal(node.kids[0].__node.args.line_height, 1.3, `req-row-${rid} line 1 uses explicit 1.3 line height`);
    assert.equal(node.kids[1].__node.args.line_height, 1.3, `req-row-${rid} line 2 uses explicit 1.3 line height`);
    assert.equal(find(row, `req-time-${rid}`).__node.args.line_height, 1.3, `req-time-${rid} uses explicit 1.3 line height`);
    assert.equal(find(row, `req-stat-${rid}`).__node.args.line_height, 1.3, `req-stat-${rid} uses explicit 1.3 line height`);
  }
  const kind902 = find(tree, "req-kind-902");
  assert.deepEqual(texts(kind902), ["guard"], "guardian collapsed chip renders short guard label");
  assert.equal(kind902.__node.args.text_size, 8, "narrow kind chip uses 8px font size");
  assert.equal(kind902.__node.args.rounded, 3, "narrow kind chip uses 3px border radius");
  assert.equal(kind902.__node.args.line_height, 1.3, "req-kind chip uses explicit 1.3 line height");
  o.close();
});

test("agent-menu-popover follows stage agent geometry and survives edge rowIndex and empty agents", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, configReady: true, offline: "", masked: false, size: { width: 336, height: 600 } });
  // Asymmetric columns: 2 agents vs 6 accounts -> the agent column centers inside
  // the usable band and the popover must track g.agent(rowIndex).cy.
  o.agents = [
    { id: "codex", color: "#5e95d7" },
    { id: "magpie", color: "#00a6b0" },
  ];
  o.accounts = Array.from({ length: 6 }, (_, i) => ({ key: `acct-${i}`, name: `Acct${i}`, provider: "openai", model: "m" }));
  Object.assign(o, { panelHeight: 0 });
  const g = o.geometry();
  const menu = (rowIndex) => ({ agent: "codex", cliAgent: "codex", rowIndex, gen: 1, loading: false, busy: "", error: "", currentModel: "m0", models: [{ id: "m0" }] });
  const popTop = (rowIndex) => {
    o.agentMenu = menu(rowIndex);
    return find(o.render(m.cx), "agent-menu-popover").__node.args.top;
  };
  assert.equal(popTop(1), Math.min(240, Math.round(42 + g.agent(1).cy + 15)), "popover top follows g.agent(rowIndex).cy in the asymmetric layout");
  assert.equal(popTop(0), Math.min(240, Math.round(42 + g.agent(0).cy + 15)), "popover top follows row 0");

  // rowIndex out of range clamps to the last agent row instead of crashing
  assert.equal(popTop(99), Math.min(240, Math.round(42 + g.agent(1).cy + 15)), "out-of-range rowIndex clamps to the last agent row");

  // Empty agents must not crash the popover path
  o.agents = [];
  o.agentMenu = menu(0);
  assert.doesNotThrow(() => o.render(m.cx), "empty agents renders without crashing");
  assert.notEqual(find(o.render(m.cx), "agent-menu-popover"), null, "agent-menu-popover renders with zero agents");
  o.agentMenu = null;
  o.close();
});

test("PR1 unfocused heartbeat, stale >120s route cap, profile seq race, Herdr Host apiKey preservation, and tabs-routing bounds", async () => {
  // 1) Unfocused visible window does NOT 1Hz ping-pong notifyAll() across heartbeats
  let winActive = false;
  let notifyAllCalls = 0;
  const m = await loadMod({
    window: () => ({ platform: "macos", visible: true, active: winActive }),
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: false, content: { mod: "routing" } }] }),
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, stageStyle: "stream" });
  const origNotifyAll = o.notifyAll.bind(o);
  o.notifyAll = (cx2) => { notifyAllCalls++; return origNotifyAll(cx2); };
  o.routes.set(1, { id: 1, agent: "codex", done: false, updatedAt: Date.now(), tries: [{ id: "openai", done: false }] });
  o._lastPanelVisible = true;
  o.lastSecTick = Date.now();
  o.stopFrameTimer();
  o.onIdleHeartbeat(m.cx);
  const afterBeat1 = notifyAllCalls;
  assert.equal(o._stageDirtyOnFocus, true, "unfocused animating beat sets _stageDirtyOnFocus");
  assert.equal(o._stageDirtyOnShow, false, "unfocused animating beat must not set _stageDirtyOnShow");
  o.onIdleHeartbeat(m.cx);
  o.onIdleHeartbeat(m.cx);
  assert.equal(notifyAllCalls, afterBeat1, "consecutive unfocused heartbeats do not ping-pong notifyAll()");
  winActive = true;
  o.onIdleHeartbeat(m.cx);
  assert.equal(notifyAllCalls, afterBeat1 + 1, "regaining focus flushes _stageDirtyOnFocus once");
  assert.equal(o._stageDirtyOnFocus, false);

  // 2) >120s unfinished route stops driving StageAnimView flow redraws
  let animNotifies = 0;
  o.notifyStageAnim = () => { animNotifies++; return true; };
  o._stageEntity = { __ent: true };
  o._stageAnimEntity = { __ent: true };
  o.routes.set(1, { id: 1, agent: "codex", done: false, updatedAt: Date.now() - 180_000, tries: [{ id: "openai", done: false }] });
  o.lastSecTick = Date.now();
  o._stepFrame(m.cx);
  assert.equal(animNotifies, 0, "stale >120s unfinished route does not trigger animation frame");

  // 3) fetchProfiles overlapping sequence guard prevents stale overwrite or early loading clear
  const pfResolvers = [];
  o.runMagpieCli = () => new Promise((res) => pfResolvers.push(res));
  const pf1 = o.fetchProfiles(m.cx);
  const pf2 = o.fetchProfiles(m.cx);
  pfResolvers[0]({ code: 0, stdout: "* old\n" });
  await pf1;
  assert.equal(o.profileMenuLoading, true, "stale fetchProfiles completion keeps loading true");
  pfResolvers[1]({ code: 0, stdout: "* fresh\n" });
  await pf2;
  assert.equal(o.profileMenuLoading, false);
  assert.deepEqual(o.profiles.map((p) => p.name), ["fresh"]);

  // 4) submitAddGateway in Herdr Host mode preserves existing local custom-port url gateway apiKey
  o.gateways = [
    { id: "local", kind: "local", name: "", remote: null, baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: false },
    { id: "url-4525", kind: "url", name: "Custom", remote: null, baseUrl: "http://127.0.0.1:4525", explicitBaseUrl: true, apiKey: "keep-me" },
  ];
  o.addGatewayMode = "remote";
  o._gwHostInput = { value: () => "localhost" };
  o._gwRemotePortInput = { value: () => "4525" };
  o._gwNameInput = { value: () => "Updated" };
  o.saveGatewaysConfig = async () => true;
  await o.submitAddGateway(m.cx);
  assert.equal(o.gateways[1].apiKey, "keep-me", "Herdr Host tab submit never wipes existing url gateway apiKey");
  o.close();

  // 5) tabs-routing skips null writes for default-closed spaces, prunes closed spaces, and cancels timers on close()
  const tabStore = storage();
  tabStore.setItem("panels", JSON.stringify({ closedSpace: "files", s1: "routing" }));
  let tabSpaces = [
    { id: "s1", active: true, tabs: [{ id: "t1", name: "1", active: true }] },
    { id: "s2", active: false, tabs: [{ id: "t2", name: "2", active: true }] },
  ];
  const tm = await loadTabsMod({
    spaces: () => tabSpaces,
    store: tabStore,
  });
  const tv = new tm.Tabs();
  tv.init({}, tm.cx);
  tv.savePanel("s2", null, ["s1", "s2"]);
  assert.equal(JSON.parse(tabStore.getItem("panels")).s2, undefined, "default-closed space never persists null");
  tv.savePanel("s1", "changes", ["s1", "s2"]);
  assert.deepEqual(JSON.parse(tabStore.getItem("panels")), { s1: "changes" }, "closed spaces pruned on save");
  tv.showPanel("routing", tm.cx);
  assert.notEqual(tv._pendingPanelTimer, null);
  tv.close();
  assert.equal(tv._pendingPanelTimer, null, "close() cancels pending panel timer");
});

test("magpie mode drives the frame timer at MAGPIE_FRAME (16ms), stream keeps FRAME (33ms), and switching styles restarts the timer", async () => {
  const m = await loadMod();
  const { FRAME, MAGPIE_FRAME } = m.exports;
  assert.equal(FRAME, 33);
  assert.equal(MAGPIE_FRAME, 16);
  const o = m.make({ loaded: true, offline: "", configReady: true, stageStyle: "stream" });
  o.isPanelVisible = () => true;
  o.agents = [{ id: "claude", color: "#d97757" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", provider: "anthropic" }];
  o.routes.set(1, { id: 1, agent: "claude", done: false, t0: Date.now(), tries: [{ id: "anthropic", name: "Anthropic", done: false }] });
  o.recompute();

  o.ensureFrameTimer(m.cx);
  const streamTimer = m.cx.timers.filter((t) => t.ms === 33).at(-1);
  assert.equal(streamTimer.ms, 33, "stream mode arms the 33ms timer");
  assert.equal(o._frameTimerMs, 33);
  assert.equal(o.frameInterval(), 33);

  // Calling ensureFrameTimer again in the same style reuses the live timer.
  const countBefore = m.cx.timers.length;
  o.ensureFrameTimer(m.cx);
  assert.equal(m.cx.timers.length, countBefore, "same interval reuses the active timer");

  // Switching to magpie cancels the 33ms timer and immediately arms a 16ms one.
  o.stageStyle = "magpie";
  o.ensureFrameTimer(m.cx);
  assert.equal(streamTimer.canceled, true, "switching to magpie cancels the 33ms timer");
  const magpieTimer = m.cx.timers.at(-1);
  assert.equal(magpieTimer.ms, 16, "magpie mode arms the 16ms (~60fps) timer");
  assert.equal(o._frameTimerMs, 16);
  assert.equal(o.frameInterval(), 16);

  // Calling cycleStageStyle back through minimal -> stream restores 33ms.
  o.cycleStageStyle(m.cx); // magpie -> minimal
  assert.equal(o.stageStyle, "minimal");
  o.cycleStageStyle(m.cx); // minimal -> stream
  assert.equal(o.stageStyle, "stream");
  assert.equal(magpieTimer.canceled, true, "switching back to stream cancels the 16ms timer");
  const restored = m.cx.timers.at(-1);
  assert.equal(restored.ms, 33, "stream mode restores the 33ms timer");
  assert.equal(o._frameTimerMs, 33);
  o.close();
  assert.equal(o._frameTimerMs, 0, "close() resets _frameTimerMs");
});

test("magpie hot frames reuse pre-computed derived state, skip unchanged setSig sorts, and prune stale _wirePhase entries", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", stageStyle: "magpie", size: { width: 500, height: 600 } });
  o.agents = [{ id: "claude", color: "#d97757" }, { id: "codex", color: "#5e95d7" }];
  o.accounts = [{ key: "anthropic", name: "Anthropic", model: "m" }, { key: "openai", name: "OpenAI", model: "m" }];
  o.routes.set(1, { id: 1, agent: "claude", done: false, t0: 1000, tries: [{ id: "anthropic", name: "Anthropic", done: false }] });
  o.routes.set(2, { id: 2, agent: "codex", done: false, t0: 1000, tries: [{ id: "openai", name: "OpenAI", done: false }] });
  o.recompute();

  let derivedCalls = 0;
  const origDerived = o.stageDerived.bind(o);
  o.stageDerived = (...a) => { derivedCalls++; return origDerived(...a); };

  const t = { foreground: "#e6e6e6", surface: "#1e1e1e", canvas: "#111111", dim: "#888888" };
  const derived = o.stageDerived(t);
  const state = o.stageRenderState(t, derived);
  assert.equal(derivedCalls, 1, "stageRenderState reuses supplied derived state");

  const pal = { err: "#e26a6a", light: false };
  const g = o.geometry();
  o.renderStageAnimChildren({ t, pal, g, ...state, derived, animNow: 1000, now: 1000 });
  assert.equal(derivedCalls, 1, "renderStageAnimChildren reuses supplied derived state");
  assert.equal(o._wirePhase.size, 2);
  const rowsRef = o._wireGeoCache.rows;
  assert.equal(o._wireGeoCache.derivedRef, derived);

  // Hot frame with same derived object keeps the exact rows Map instance and
  // skips recomputing setSig entirely (a recompute would overwrite the sentinel).
  o._wireGeoCache.setSig = "sentinel";
  o.renderStageAnimChildren({ t, pal, g, ...state, derived, animNow: 1016, now: 1016 });
  assert.equal(o._wireGeoCache.rows, rowsRef, "hot magpie frame keeps cached wire rows");
  assert.equal(o._wireGeoCache.setSig, "sentinel", "hot magpie frame skips setSig recomputation");

  // Replacing route 2 with a new live wire of the same length triggers _wirePhase sync + prune.
  o.routes.set(2, { id: 2, agent: "codex", done: true, t0: 1000, tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] });
  o.routes.set(3, { id: 3, agent: "codex", done: false, t0: 1032, tries: [{ id: "anthropic", name: "Anthropic", done: false }] });
  o.recompute();
  const nextDerived = o.stageDerived(t);
  const nextState = o.stageRenderState(t, nextDerived);
  o.renderStageAnimChildren({ t, pal, g, ...nextState, derived: nextDerived, animNow: 1032, now: 1032 });
  assert.equal(o._wirePhase.size, 2, "stale wire phase is pruned even when wire count stays equal");
  assert.equal(o._wirePhase.has("codex\u0000openai"), false);
  assert.equal(o._wirePhase.has("codex\u0000anthropic"), true);
  assert.equal(o._wirePhase.get("claude\u0000anthropic"), 0, "surviving wire keeps its original phase");
});

test("persisted stage style selects the initial frame interval and same-interval ensureFrameTimer reuses the timer", async () => {
  for (const [style, interval] of [["magpie", 16], ["stream", 33]]) {
    const store = storage(new Map([["routing.stageStyle", style]]));
    const m = await loadMod({ home: ROOT, store });
    const o = m.make({ loaded: true, offline: "", configReady: true });
    assert.equal(o.stageStyle, style, `persisted ${style} preference is restored before timers arm`);
    assert.equal(o.frameInterval(), interval);
    assert.equal(o._frameTimerMs, interval, `_frameTimerMs records the ${style} interval`);
    const frameTimers = m.cx.timers.filter((t) => t.ms === interval);
    assert.equal(frameTimers.length, 1, `constructor arms one ${interval}ms frame timer for ${style}`);
    const timerHandle = o._frameTimer;
    const timerCount = m.cx.timers.length;
    o.ensureFrameTimer(m.cx);
    assert.equal(o._frameTimer, timerHandle, `same-interval ensureFrameTimer keeps the ${style} timer handle`);
    assert.equal(m.cx.timers.length, timerCount, `same-interval ensureFrameTimer does not rebuild the ${style} timer`);
    assert.equal(frameTimers[0].canceled, false, `same-interval ensureFrameTimer leaves the ${style} timer live`);
    o.close();
  }
});

test("HERDR-01 regression: hung curl execs are bounded under repeated 60s watchdog restarts and raceWithTimeout fires cancel/abort", async () => {
  const visibleLayout = () => ({ id: "root", children: [{ id: "routing", hidden: false, content: { mod: "routing" } }] });
  let inflightExecs = 0;
  let maxInflightExecs = 0;
  const seenCurlArgs = [];
  const resolvers = [];
  const m = await loadMod({
    home: ROOT,
    layout: visibleLayout,
    window: () => ({ platform: "linux", visible: true }),
    exec: (cmd, args = []) => {
      if (cmd === "curl") {
        seenCurlArgs.push([...args]);
        inflightExecs += 1;
        if (inflightExecs > maxInflightExecs) maxInflightExecs = inflightExecs;
        return new Promise((resolve) => { resolvers.push(() => { inflightExecs -= 1; resolve({ code: 0, stdout: '{"object":"trace","events":[],"seq":0}\n__HERDR_STATUS__:200', stderr: "" }); }); });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  o._bootPollingRequested = true;
  o._livePolling = true;
  o._quotaPolling = true;
  o._pollCx = m.cx;
  o._rootCx = m.cx;
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    o._lastPollActivityAt = fakeNow;
    void o.poll(m.cx);
    void o.pollQuota(m.cx);
    await flushMicrotasks(8);
    assert.ok(inflightExecs >= 1, "initial poll launches hung curl exec");

    // Probe: advance >60s repeatedly and invoke onIdleHeartbeat 6 times while curl never settles.
    for (let i = 0; i < 6; i++) {
      fakeNow += 61000;
      o.onIdleHeartbeat(m.cx);
      await flushMicrotasks(8);
    }
    assert.ok(
      maxInflightExecs <= 4,
      `hung curl execs must be capped instead of piling up linearly (got maxInflightExecs=${maxInflightExecs})`,
    );
    assert.ok(seenCurlArgs.length > 0, "captured curl invocations");
    for (const args of seenCurlArgs) {
      assert.ok(args.includes("--connect-timeout"), `curl args missing --connect-timeout: ${args.join(" ")}`);
      assert.ok(args.includes("--max-time"), `curl args missing --max-time: ${args.join(" ")}`);
    }

    // Verify raceWithTimeout invokes cancel callback and AbortController on timeout.
    let cancelCalls = 0;
    let aborted = false;
    const ctrl = typeof AbortController === "function" ? new AbortController() : { abort() { aborted = true; } };
    if (ctrl.signal) ctrl.signal.addEventListener("abort", () => { aborted = true; });
    const never = new Promise(() => {});
    const raceP = o.raceWithTimeout(m.cx, never, 50, "probe cancel", {
      abortController: ctrl,
      onTimeout: () => { cancelCalls += 1; },
    });
    m.cx.advance(60);
    await assert.rejects(raceP, /timed out/);
    assert.equal(cancelCalls, 1, "raceWithTimeout invokes onTimeout cancel callback");
    assert.equal(aborted, true, "raceWithTimeout aborts AbortController on timeout");

    // Once hung execs finally settle, slots are released and polling can resume.
    const beforeResumeCalls = seenCurlArgs.length;
    while (resolvers.length) resolvers.shift()();
    await flushMicrotasks(12);
    assert.ok(seenCurlArgs.length > beforeResumeCalls, "polling resumes once hung execs settle and free slots");
    o.close();
    while (resolvers.length) resolvers.shift()();
    await flushMicrotasks(12);
    assert.equal(o._pendingExecCount || 0, 0, "settled execs release pending count back to zero");
    assert.equal(o._pendingTraceExecs || 0, 0, "settled trace execs release trace count back to zero");
    assert.equal(o._pendingQuotaExecs || 0, 0, "settled quota execs release quota count back to zero");
  } finally {
    while (resolvers.length) resolvers.shift()();
    Date.now = realNow;
    o.close();
  }
});

test("HERDR-01 R2 regression: hung exec circuit recovers after cooldown, isolates _curlJson, and resets on switchTarget", async () => {
  let curlCalls = 0;
  let settleNext = false;
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true }),
    exec: (cmd, args = []) => {
      if (cmd === "curl") {
        curlCalls += 1;
        if (settleNext) {
          return Promise.resolve({ code: 0, stdout: '{"object":"trace","events":[],"seq":0}\n__HERDR_STATUS__:200', stderr: "" });
        }
        return new Promise(() => {}); // truly never settles
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    // 1. Hang 3 guarded execs and fire their raceWithTimeout deadlines -> circuit opens.
    const hung = [
      o._runGuardedExec(m.cx, "curl", ["--max-time", "5"], {}, 50, "h1", "other"),
      o._runGuardedExec(m.cx, "curl", ["--max-time", "5"], {}, 50, "h2", "other"),
      o._runGuardedExec(m.cx, "curl", ["--max-time", "5"], {}, 50, "h3", "other"),
    ];
    m.cx.advance(60);
    for (const p of hung) await assert.rejects(p, /timed out/);
    assert.equal(o._isExecCircuitOpen("other"), true, "circuit opens after 3 hung timeouts");
    await assert.rejects(
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "blocked", "other"),
      (e) => Boolean(e?.execCircuitOpen),
      "calls are blocked while cooldown is active",
    );

    // 2. After cooldown expires, one half-open probe is allowed; settling it recovers the panel permanently.
    fakeNow += 31000;
    assert.equal(o._isExecCircuitOpen("other"), false, "cooldown allows a half-open probe");
    settleNext = true;
    const probeRes = await o._runGuardedExec(m.cx, "curl", [], {}, 50, "probe", "other");
    assert.equal(probeRes.code, 0, "half-open probe completes cleanly");
    assert.equal(o._isExecCircuitOpen("other"), false, "successful probe closes the circuit and restores normal execution");
    assert.equal(o._isExecCircuitOpen("trace"), false, "trace bucket is open again after recovery");
    assert.equal(o._isExecCircuitOpen("quota"), false, "quota bucket is open again after recovery");

    // 3. Un-raced _curlJson calls do NOT starve trace/quota global guarded pool.
    settleNext = false;
    const unraced = [
      o._curlJson("http://127.0.0.1:3425/v1/models", 4, 5000),
      o._curlJson("http://127.0.0.1:3425/v1/models", 4, 5000),
      o._curlJson("http://127.0.0.1:3425/v1/models", 4, 5000),
      o._curlJson("http://127.0.0.1:3425/v1/models", 4, 5000),
    ];
    await flushMicrotasks(8);
    assert.equal(o._isExecCircuitOpen("trace"), false, "hung _curlJson calls must not starve trace polling");
    assert.equal(o._isExecCircuitOpen("quota"), false, "hung _curlJson calls must not starve quota polling");
    void unraced;

    // 4. Open circuit again via 3 timeouts, then switchTarget() resets circuit immediately.
    const hung2 = [
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "s1", "trace"),
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "s2", "trace"),
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "s3", "trace"),
    ];
    m.cx.advance(60);
    for (const p of hung2) await assert.rejects(p, /timed out/);
    assert.equal(o._isExecCircuitOpen("trace"), true, "circuit is open before switchTarget");
    o.switchTarget("http://127.0.0.1:3426", m.cx);
    assert.equal(o._isExecCircuitOpen("trace"), false, "switchTarget resets hung exec circuit immediately");
    assert.equal(o._pendingExecCount || 0, 0, "switchTarget resets pending exec count");
    assert.ok(curlCalls >= 7, "observed multiple real guarded exec dispatches");
  } finally {
    Date.now = realNow;
    o.close();
  }
});

test("HERDR-01 R3 regression: active cooldown gates all buckets, non-zero/reject half-open extends backoff, and unraced half-open does not self-deadlock", async () => {
  let mode = "hang";
  let unracedCalls = 0;
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true }),
    exec: (cmd) => {
      if (cmd === "curl") {
        if (mode === "unraced-hang") {
          unracedCalls += 1;
          return new Promise(() => {});
        }
        if (mode === "exit7") {
          return Promise.resolve({ code: 7, stdout: "", stderr: "curl: (7) Failed to connect" });
        }
        if (mode === "reject") {
          return Promise.reject(new Error("exec bridge failed"));
        }
        if (mode === "ok") {
          return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
        }
        return new Promise(() => {});
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const o = m.make({ loaded: true, offline: "", baseUrl: "http://127.0.0.1:3425", configReady: true });
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    // 1. Cooldown mandatory gate (reviewer #1): after a half-open timeout, even if hung/pending counts
    //    drop below threshold, active cooldown still blocks "trace" and "all" buckets.
    const h = [
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "c1", "other"),
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "c2", "other"),
      o._runGuardedExec(m.cx, "curl", [], {}, 50, "c3", "other"),
    ];
    m.cx.advance(60);
    for (const p of h) await assert.rejects(p, /timed out/);
    assert.equal(o._isExecCircuitOpen("other"), true);

    fakeNow += 31000;
    assert.equal(o._isExecCircuitOpen("other"), false, "first cooldown allows half-open probe");
    const hpTimeout = o._runGuardedExec(m.cx, "curl", [], {}, 50, "hp-timeout", "other");
    m.cx.advance(60);
    await assert.rejects(hpTimeout, /timed out/);
    assert.equal(o._circuitBackoffLevel, 1, "half-open timeout increments backoff level");
    assert.ok(o._circuitCooldownUntil > fakeNow, "cooldown is active after half-open timeout");

    // Simulate one old entry retiring so counts fall below MAX_HUNG_EXECS / MAX_PENDING_GUARDED_EXECS.
    const oneEntry = o._guardedExecs.values().next().value;
    o._guardedExecs.delete(oneEntry);
    o._syncExecCircuitCounters();
    assert.ok(o._hungExecCount < 3, "hung count is below threshold");
    assert.equal(o._isExecCircuitOpen("trace"), true, "active cooldown must keep trace bucket closed");
    assert.equal(o._isExecCircuitOpen("all"), true, "active cooldown must keep all bucket closed");
    // Restore entry count back to 3 timed-out entries for next sub-checks.
    o._guardedExecs.add(oneEntry);
    o._syncExecCircuitCounters();

    // 2. Half-open probe returning { code: 7 } must NOT reset backoff/hung entries (oracle S-2).
    fakeNow = o._circuitCooldownUntil + 1;
    assert.equal(o._isExecCircuitOpen("other"), false, "cooldown expired for exit7 probe");
    mode = "exit7";
    const r7 = await o._runGuardedExec(m.cx, "curl", [], {}, 50, "hp-exit7", "other");
    assert.equal(r7.code, 7);
    assert.equal(o._circuitBackoffLevel, 2, "exit 7 half-open must increment backoff level instead of resetting");
    assert.equal(o._hungExecCount, 3, "exit 7 half-open must not clear historical hung entries");
    assert.ok(o._circuitCooldownUntil > fakeNow, "exit 7 half-open must extend cooldown");
    assert.equal(o._isExecCircuitOpen("trace"), true, "circuit remains open after exit 7 half-open");

    // 3. Half-open probe rejecting must NOT reset backoff/hung entries (oracle S-2).
    fakeNow = o._circuitCooldownUntil + 1;
    assert.equal(o._isExecCircuitOpen("other"), false, "cooldown expired for reject probe");
    mode = "reject";
    await assert.rejects(o._runGuardedExec(m.cx, "curl", [], {}, 50, "hp-reject", "other"), /exec bridge failed/);
    assert.equal(o._circuitBackoffLevel, 3, "rejected half-open must increment backoff level instead of resetting");
    assert.equal(o._hungExecCount, 3, "rejected half-open must not clear historical hung entries");
    assert.ok(o._circuitCooldownUntil > fakeNow, "rejected half-open must extend cooldown");
    assert.equal(o._isExecCircuitOpen("other"), true, "circuit remains open after rejected half-open");

    // 4. Unraced (_curlJson) half-open self-deadlock protection (oracle supplement).
    o._resetExecCircuit();
    mode = "unraced-hang";
    unracedCalls = 0;
    const u4 = [
      o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u1", "other", { useRace: false }),
      o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u2", "other", { useRace: false }),
      o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u3", "other", { useRace: false }),
      o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u4", "other", { useRace: false }),
    ];
    void u4;
    await flushMicrotasks(4);
    assert.equal(unracedCalls, 4, "4 unraced calls dispatched");
    assert.equal(o._isExecCircuitOpen("unraced"), true, "5th unraced call blocked before stale cooldown");

    // After 10m stale cooldown, 5th half-open call dispatches and also hangs forever.
    fakeNow += 10 * 60 * 1000 + 1000;
    assert.equal(o._isExecCircuitOpen("unraced"), false, "10m allows 5th unraced half-open");
    const u5 = o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u5", "other", { useRace: false });
    void u5;
    await flushMicrotasks(4);
    assert.equal(unracedCalls, 5, "5th unraced half-open dispatched");
    assert.equal(o._isExecCircuitOpen("unraced"), true, "6th blocked while 5th probe is still within window");

    // Advance past 30s probe window + 60s exponential backoff -> 6th half-open must be allowed (no permanent self-deadlock).
    fakeNow += 30000 + 60000 + 1000;
    assert.equal(o._isExecCircuitOpen("unraced"), false, "unraced half-open must recover after timeout+backoff cooldown");
    mode = "ok";
    const u6 = await o._runGuardedExec(m.cx, "curl", [], {}, 5000, "u6", "other", { useRace: false });
    assert.equal(u6.code, 0, "6th unraced half-open succeeds");
    assert.equal(o._isExecCircuitOpen("unraced"), false, "unraced pool healthy after successful half-open");
  } finally {
    Date.now = realNow;
    o.close();
  }
});
