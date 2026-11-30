// Stage topology invariants: which agent / account pills belong on the stage,
// and why an unconnected pill must never sit orphaned or flicker as "hot".

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadMod, find, texts, storage, tmpdir, ROOT, MAIN } from "./harness.mjs";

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

test("stage pills right-anchor on wide panels, hard-truncate without ellipses, clip quota strip, and keep narrow request metrics", async () => {
  const m = await loadMod();
  const o = m.make({
    loaded: true,
    offline: "",
    quotaOpen: false,
    size: { width: 500, height: 600 },
  });

  // Hard truncation never appends ellipsis
  const cut = o.fitText("StepFun (China)", 11, 45, true);
  assert.ok(cut.length > 0 && cut.length < "StepFun (China)".length);
  assert.ok(!cut.includes("\u2026") && !cut.includes("..."));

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
  assert.ok(!activeTexts.some((s) => s.includes("\u2026") || s.includes("...")), "active row has no ellipses");

  const doneRow = find(tree, "req-row-2");
  const doneTexts = texts(doneRow);
  assert.ok(doneTexts.some((s) => s.includes("99% cached")), "narrow request row preserves cache-hit stat");
  assert.ok(!doneTexts.some((s) => s.includes("\u2026") || s.includes("...")), "narrow request row hard-truncates without ellipses");
});

test("stage card adapts height to active row count cleanly", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 336, height: 600 } });

  assert.equal(o.geometry().H, 64, "empty stage preserves 1-row minimum card height with toggle clearance");

  o.agents = [{ id: "codex", color: "#5e95d7" }, { id: "alma", color: "#849e4a" }, { id: "magpie", color: "#00a6b0" }];
  o.accounts = [{ key: "codex", name: "Codex", model: "gpt-5.4" }];
  assert.equal(o.geometry().H, 120, "3-row stage shrinks symmetrically instead of reserving 6 rows");

  o.accounts = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, name: `Acc${i}`, model: "m" }));
  assert.equal(o.geometry().H, 204, "6-row stage accommodates all MAX_ACCOUNTS rows");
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
  assert.match(agentCardTxt, /Right-click to switch model \/ effort/);
  assert.ok(agentCardTxt.includes("mods/routing/icons/codex-color.png"));

  // Hovering acct-pill-codex takes priority over agent-hover-card and shows masked account placeholder
  o.hoveredAcct = "codex";
  const hoverMaskedTree = o.render(m.cx);
  assert.equal(find(hoverMaskedTree, "agent-hover-card"), null);
  const cardMaskedTxt = texts(find(hoverMaskedTree, "acct-hover-card")).join(" ");
  assert.match(cardMaskedTxt, /ChatGPT/);
  assert.match(cardMaskedTxt, /codex/);
  assert.match(cardMaskedTxt, /Plus/);
  assert.match(cardMaskedTxt, /OAuth/);
  assert.match(cardMaskedTxt, /codex\/gpt-6\.1-sol/);
  assert.match(cardMaskedTxt, /Hidden \(Masked\)/);
  assert.match(cardMaskedTxt, /1 active/);
  assert.match(cardMaskedTxt, /82% left/);
  assert.ok(cardMaskedTxt.includes("mods/routing/icons/codex-color.png"));
  assert.equal(cardMaskedTxt.includes("@"), false, "masked hover card never exposes email addresses");
  o.hoveredAgent = null;

  // Unmasked reveals account identity (`who`) in #acct-hover-card
  o.masked = false;
  const hoverShownTree = o.render(m.cx);
  assert.equal(find(hoverShownTree, "acct-pill-codex").__node.args.tooltip, undefined);
  const cardShownTxt = texts(find(hoverShownTree, "acct-hover-card")).join(" ");
  assert.ok(cardShownTxt.includes("user@example.invalid"));
  assert.equal(cardShownTxt.includes("Hidden (Masked)"), false);

  // Higher-priority popovers hide #acct-hover-card cleanly
  o.hoveredQuotaProv = "codex";
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null);
  o.hoveredQuotaProv = null;
  o.profileMenuOpen = true;
  assert.equal(find(o.render(m.cx), "acct-hover-card"), null);
  o.profileMenuOpen = false;
  o.hoveredAcct = null;
  o.masked = true;

  // gpt-6.2-astra also fits 100% untruncated alongside ChatGPT at W=246
  o.accounts = [
    { key: "codex", provider: "codex", icon: "codex-color", name: "ChatGPT", who: "user@example.invalid", model: "codex/gpt-6.2-astra" },
  ];
  assert.deepEqual(texts(find(o.render(m.cx), "acct-pill-codex")), ["ChatGPT", "gpt-6.2-astra"]);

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

  // Custom long relay preserves full model and readable relay prefix without icon or dot
  o.accounts = [
    { key: "myrelay", name: "MyLongRelaySite", who: "", model: "gpt-6.1-sol" },
  ];
  const relayTree = o.render(m.cx);
  assert.equal(find(relayTree, "acct-icon-myrelay"), null);
  assert.equal(find(relayTree, "acct-dot-myrelay"), null);
  const relayTexts = texts(find(relayTree, "acct-pill-myrelay"));
  assert.equal(relayTexts.length, 2);
  assert.ok(relayTexts[0].startsWith("MyLon") && relayTexts[0].length < "MyLongRelaySite".length);
  assert.equal(relayTexts[1], "gpt-6.1-sol");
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
    assert.ok(narrowRow4[4].startsWith("agy · Orche") && "agy · Orchestrator (Neon)".startsWith(narrowRow4[4]),
      `expected meaningful prefix of badge at W=246, got ${narrowRow4[4]}`);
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
      assert.ok(!rt.some((s) => s.includes("\u2026") || s.includes("...")), `row ${id} has no ellipsis at W=246`);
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
      assert.ok(l1[4].length < s.model.length && s.model.startsWith(l1[4]));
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
  const src = fs.readFileSync(MAIN, "utf8");
  const start = src.indexOf("const rgba = ");
  const end = src.indexOf("};", start) + 2;
  assert.ok(start >= 0 && end > start, "main.js still defines rgba");
  const rgba = new Function(`${src.slice(start, end)}; return rgba;`)();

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

  // fitText: prefixes never exceed their budget, cache repeats are identical
  const budget = 45;
  const cut = o.fitText("StepFun (China)", 11, budget, true);
  assert.ok("StepFun (China)".startsWith(cut) && cut.length < "StepFun (China)".length);
  assert.ok(o.estTextW(cut, 11, true) <= budget, "truncated prefix fits inside the budget");
  assert.equal(o.fitText("StepFun (China)", 11, budget, true), cut, "cached truncation repeats identically");
  assert.equal(o.fitText("short", 11, 500), "short", "a fitting string passes through whole");
  assert.equal(o.fitText("anything", 11, 0), "", "zero budget truncates to empty");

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
    assert.ok(trimmed.length < s.length && s.startsWith(trimmed), `${order}: the truncation is a real prefix`);
    assert.ok(inst.estTextW(trimmed, 11, false) <= W - 0.2, `${order}: the truncated prefix fits inside its own fractional budget`);
  }
});

test("stream renders active wires through cached curves, tighter secondary pulses on crowded stages", async () => {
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
  pairs.forEach(([a, k], i) => o.routes.set(i + 1, {
    id: i + 1,
    agent: a,
    model: "m",
    done: false,
    tries: [{ id: k, name: k, done: false }],
  }));

  // These wires are long enough that the secondary half-phase pulse applies:
  // poly.L is 254px, far past the tightened 115px floor.
  for (const [a, k] of pairs) {
    const c = o.curveBetween(o.agentIndex(a), o.acctIndex(k));
    assert.ok(o.flat([c.seg]).L > 115, "fixture wires cross the tightened secondary-pulse floor");
  }

  const realNow = Date.now;
  // the cross-line wire's two static pieces: the glow at width 3.5 and the
  // core at width 1.25, both full curves from the agent port (x0, y0) to the
  // account dot (x3, y3) with y0 !== y3 — the cubic-bezier branch.
  const crossC = o.curveBetween(o.agentIndex("pig"), o.acctIndex("anthropic"));
  assert.notEqual(crossC, null, "the crossed pair has a curve");
  assert.notEqual(crossC.y0, crossC.y3, "the crossed pair's endpoints are on different rows");
  const staticWidths = [3.5, 1.25];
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
    assert.equal(coldStatics.filter((p) => p.width === 3.5).length, 1, "cold frame builds the crossed glow once");
    assert.equal(coldStatics.filter((p) => p.width === 1.25).length, 1, "cold frame builds the crossed core once");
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
    // and wire-core-pig-anthropic -- so the glow's 3.5 and the core's 1.25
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
      assert.equal(glow[0].width, 3.5, "the glow of the crossed wire is stroked 3.5 wide");
      const core = paintPathOf(tree, "wire-core-pig-anthropic");
      assert.equal(core.length, 1, "the core node carries exactly one paint_path");
      assert.equal(core[0].width, 1.25, "the core of the crossed wire is stroked 1.25 wide");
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

    // Secondary pulses are suppressed once four wires are active: counting
    // pointAt() samples (the per-frame tessellation cost) shows 4 active wires
    // cost strictly less per instant than 3, because the half-phase pulse
    // disappears for every wire instead of adding a fourth workload.
    let pointCalls = 0;
    const origPointAt = o.pointAt.bind(o);
    o.pointAt = (...a) => { pointCalls++; return origPointAt(...a); };
    const costOf = (wires, t) => {
      pairs.forEach(([,], i) => { o.routes.get(i + 1).done = i + 1 > wires; });
      pointCalls = 0;
      Date.now = () => t;
      o.render(m.cx);
      return pointCalls;
    };
    for (const t of [200, 400, 600, 900, 1200]) {
      const three = costOf(3, t);
      const four = costOf(4, t);
      assert.ok(four < three,
        `at t=${t} four active wires (${four} samples) cost less than three (${three}) ` +
        "because the secondary pulse is suppressed");
    }
    pairs.forEach(([,], i) => { o.routes.get(i + 1).done = false; });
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
    o.lastSecTick = now + 5000;

    // Minimal skips intermediate fly-frame notify() calls
    o.stageStyle = "minimal";
    const minBefore = m.cx.redraws;
    frameTimer.fn(m.cx);
    assert.equal(m.cx.redraws, minBefore, "minimal skips unnecessary fly redraws");

    // Stream animates at 33ms
    o.stageStyle = "stream";
    const streamBefore = m.cx.redraws;
    frameTimer.fn(m.cx);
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

test("magpie CLI quick-switch menus parse agent status, models, effort, and profiles and dispatch CLI commands", async () => {
  const calls = [];
  let mockModel = "codex/gpt-6.2-sol";
  let mockEffort = "max";
  const execMock = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const raw = args.join(" ");
    if (raw.includes("magpie 'profiles'") || raw === "profiles") {
      return {
        code: 0,
        stdout: "  Default  agy Orchestrator (Neon) · codex gpt-6.2-sol\n  Saver    codex gpt-6-astra\n",
      };
    }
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
    if (raw.includes("magpie 'use' 'Saver'") || raw === "use Saver") {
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

  await o.loadProfiles(m.cx);
  assert.equal(o.profiles.length, 2);
  // Active profile is not guessed from list[0] before explicit switch
  assert.equal(o.activeProfile, "");
  assert.notEqual(find(o.render(m.cx), "profile-toggle"), null);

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
  o.profileMenuOpen = true;
  assert.notEqual(find(o.render(m.cx), "profile-menu-popover"), null);
  await o.applyProfile("Saver", m.cx);
  assert.equal(o.activeProfile, "Saver");
  assert.equal(o.profileMenuOpen, false);

  // Offline hides profile-toggle cleanly
  o.offline = "offline";
  assert.equal(find(o.render(m.cx), "profile-toggle"), null);
});

test("modern magpie profiles checkmark output detects active profile and single/empty-summary profiles cleanly", async () => {
  let profileOutput = [
    "✓ Default  agy Orchestrator (Neon) · codex codex/gpt-6.2-sol",
    "  Saver    codex codex/gpt-6-astra",
  ].join("\n");
  const execMock = async (_cmd, args) => {
    const raw = args.join(" ");
    if (raw.includes("'profiles'") || raw === "profiles") {
      return { code: 0, stdout: profileOutput };
    }
    return { code: 0, stdout: "" };
  };
  const m = await loadMod({ home: ROOT, exec: execMock });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 320, height: 600 } });
  await o.loadProfiles(m.cx);

  assert.equal(o.profiles.length, 2);
  assert.equal(o.activeProfile, "Default");
  assert.deepEqual(texts(find(o.render(m.cx), "profile-toggle")), ["Default", "▾"]);

  o.profileMenuOpen = true;
  const menuTree = o.render(m.cx);
  assert.notEqual(find(menuTree, "pick-profile-Default"), null);
  assert.ok(texts(find(menuTree, "pick-profile-Default")).includes("active"));
  assert.notEqual(find(menuTree, "pick-profile-Saver"), null);

  // Single active profile with no trailing summary still renders cleanly
  o.profileMenuOpen = false;
  profileOutput = "✓ Solo\n";
  await o.loadProfiles(m.cx);
  assert.equal(o.profiles.length, 1);
  assert.equal(o.activeProfile, "Solo");
  o.profileMenuOpen = true;
  assert.deepEqual(texts(find(o.render(m.cx), "pick-profile-Solo")), ["Solo", "active"]);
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

  // 1. Gated before configReady, on remote gateway, or on non-default baseUrl
  o.configReady = false;
  await o.loadProfiles(m.cx);
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  o.configReady = true;
  o.remote = "prod-box";
  await o.loadProfiles(m.cx);
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  o.remote = null;
  o.baseUrl = "http://127.0.0.1:4444";
  await o.loadProfiles(m.cx);
  await o.openAgentMenu("codex", 0, m.cx);
  await o.openMagpiePanel(m.cx);
  assert.equal(cliCmds.length, 0);

  // Non-agent IDs never dispatch CLI even when loopback target is ready; loopback localhost alias is accepted
  o.baseUrl = "http://localhost:3425/";
  for (const bogus of ["magpie", "remote-magpie", "agent", "?", "pig"]) {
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

  // 4. Empty profile list sets profilesLoaded so subsequent applyTraceSnapshot polls do not spam `magpie profiles`
  let profileExecCount = 0;
  const mEmptyProf = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      if (args.join(" ").includes("'profiles'")) profileExecCount += 1;
      return { code: 0, stdout: "" };
    },
  });
  const oe = mEmptyProf.make({ loaded: true, offline: "", configReady: true });
  await oe.loadProfiles(mEmptyProf.cx);
  assert.equal(profileExecCount, 1);
  oe.applyTraceSnapshot({ object: "trace", seq: 1, routes: [], ids: [] }, mEmptyProf.cx);
  oe.applyTraceSnapshot({ object: "trace", seq: 2, routes: [], ids: [] }, mEmptyProf.cx);
  await Promise.resolve();
  assert.equal(profileExecCount, 1);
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
    const tabsSrc = fs.readFileSync(path.join(ROOT, "mods/tabs-routing/main.js"), "utf8");
    let sharedStatus = { active: 2, recentErr: true, lowQuota: true, offline: true };
    const mk = (lbl) => {
      const n = { tag: lbl, id: null, kids: [] };
      const p = new Proxy(() => p, {
        get(_t, k) {
          if (k === "__node") return n;
          if (k === "then") return undefined;
          if (k === Symbol.toPrimitive) return () => `[${lbl}]`;
          if (k === "id") return (v) => { n.id = String(v); return p; };
          if (k === "child") return (c) => { n.kids.push(c); return p; };
          if (k === "children") return (cs) => { for (const c of cs || []) n.kids.push(c); return p; };
          if (k === "when") return (c, f) => { if (c && typeof f === "function") f(p); return p; };
          if (k === "when_some") return (v, f) => { if (v != null && typeof f === "function") f(p, v); return p; };
          return () => p;
        },
        apply() { return mk(lbl); },
      });
      return p;
    };
    const fakeMods = {
      "gpui-kit": { View: class {}, div: () => mk("div"), svg: () => mk("svg"), image: () => mk("image") },
      "gpui-base": { h_flex: () => mk("h_flex") },
      herdr: {
        spaces: () => [{ id: "sp1", active: true, tabs: [{ id: "t1", name: "Tab 1", active: true }] }],
        panes: () => [],
        run: () => {},
        openOverlay: () => {},
        theme: () => ({}),
        window: () => ({ platform: "linux" }),
        shared: (k) => (k === "routing.status" ? sharedStatus : null),
        layout: () => ({
          id: "root",
          children: [
            { id: "panel", hidden: false, children: [] },
            { id: "panel-body", active: "files", children: [] },
          ],
        }),
        settings: () => ({ zoom: 1 }),
      },
    };
    globalThis.__tabsRoutingTestMods = fakeMods;
    globalThis.__tabsRoutingTestStore = storage();
    const rewritten = "const localStorage = globalThis.__tabsRoutingTestStore;\n"
      + tabsSrc.replace(/^import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["'];/gm,
        (_a, names, from) => `const {${names}} = globalThis.__tabsRoutingTestMods[${JSON.stringify(from)}];`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tabs-routing-test-"));
    const tmpFile = path.join(tmpDir, "main.mjs");
    fs.writeFileSync(tmpFile, rewritten);
    try {
      const TabsView = (await import(pathToFileURL(tmpFile).href)).default;
      const tv = new TabsView();
      tv.init({}, m.cx);
      assert.equal(find(tv.render(), "routing-tab-dot"), null);
      sharedStatus = { active: 1, recentErr: true, lowQuota: true };
      assert.equal(find(tv.render(), "routing-tab-dot"), null);
    } finally {
      delete globalThis.__tabsRoutingTestMods;
      delete globalThis.__tabsRoutingTestStore;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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
    assert.match(texts(hoverCard).join(" "), /62500 credits/);
    assert.match(texts(hoverCard).join(" "), /~36%\/h/);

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
  assert.ok(execLog.some((s) => s.includes("profiles")), "local magpie profiles are listed for a default-local install");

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
  assert.ok(!badLog.some((s) => s.includes("profiles")), "an invalid config never triggers local profile loading");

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
  assert.ok(!zeroLog.some((s) => s.includes("profiles")), "a zero-byte config never triggers local profile loading");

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
  assert.ok(!dirLog.some((s) => s.includes("profiles")), "an unreadable config never triggers local profile loading");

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
  assert.ok(!arrLog.some((s) => s.includes("profiles")), "a non-object config never triggers local profile loading");
});

test("applyProfile and per-agent writes reject each other while parallel writes of different agents still run", async () => {
  const cmds = [];
  const pending = { claude: [], opencode: [], profile: [] };
  const release = (k) => { const rs = pending[k].splice(0); rs.forEach((r) => r()); return rs.length; };
  const execMock = async (_cmd, args) => {
    const raw = args.join(" ");
    cmds.push(raw);
    if (raw.includes("'use' 'Saver'")) {
      await new Promise((res) => pending.profile.push(res));
      return { code: 0, stdout: "" };
    }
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

  // An agent write in flight blocks the whole-profile switch
  const writeP = o.setAgentModel("claude", "claude/sonnet", m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.agentWrites.size, 1);
  await o.applyProfile("Saver", m.cx);
  assert.ok(!cmds.some((s) => s.includes("'use' 'Saver'")), "profile switch is refused while an agent write is in flight");
  assert.equal(o.profileBusy, "", "no half-started profile switch remains");

  // Writes of OTHER agents still go through, exactly as before
  const ocWriteP = o.setAgentModel("oc", "opencode/fresh", m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(cmds.some((s) => s.includes("'opencode' 'opencode/fresh'")), "a different agent's write is never blocked");
  assert.equal(o.agentWrites.size, 2);
  release("opencode");
  await ocWriteP;
  release("claude");
  await writeP;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.agentWrites.size, 0);

  // A profile switch in flight blocks single-agent writes
  const profP = o.applyProfile("Saver", m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.profileBusy, "Saver");
  const useCount = cmds.filter((s) => s.includes("'use' 'Saver'")).length;
  assert.equal(useCount, 1, "the profile switch itself does run");
  await o.setAgentModel("claude", "claude/sonnet", m.cx);
  await o.setAgentEffort("claude", "low", m.cx);
  assert.ok(!cmds.some((s) => s.includes("'effort' 'low'")), "effort write refused during a profile switch");
  assert.equal(cmds.filter((s) => s.includes("'claude' 'claude/sonnet'")).length, 1,
    "model write refused during a profile switch");
  release("profile");
  await profP;
  assert.equal(o.profileBusy, "");

  // a redraw notification that throws once must never jam the locks: the
  // profile switch, the model write and the effort write each hand their
  // lock back in their finally, whatever the panel's notify did
  const mLock = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const ol = mLock.make({ loaded: true, offline: "", configReady: true });
  let armed = true;
  const origNotify = mLock.cx.notify;
  mLock.cx.notify = () => { if (armed) { armed = false; throw new Error("redraw exploded"); } origNotify(); };
  await ol.applyProfile("Saver", mLock.cx);
  assert.equal(ol.profileBusy, "", "a throwing notify never jams the profile lock");
  armed = true;
  await ol.setAgentModel("claude", "claude/sonnet", mLock.cx);
  assert.equal(ol.agentWrites.size, 0, "a throwing notify never jams the model-write lock");
  armed = true;
  await ol.setAgentEffort("claude", "low", mLock.cx);
  assert.equal(ol.agentWrites.size, 0, "a throwing notify never jams the effort-write lock");

  // a profile switch that lands while an agent menu is open closes that menu
  // for good: its rows describe the config from before the rewrite, so it is
  // invalidated rather than left to turn stale entries clickable again
  const mInv = await loadMod({ home: ROOT, exec: async () => ({ code: 0, stdout: "" }) });
  const oi = mInv.make({ loaded: true, offline: "", configReady: true });
  oi.agentMenu = { cliAgent: "claude", busy: "", error: "", gen: oi.agentMenuGen };
  const genBefore = oi.agentMenuGen;
  await oi.applyProfile("Saver", mInv.cx);
  assert.equal(oi.activeProfile, "Saver", "the profile switch itself succeeds");
  assert.equal(oi.agentMenu, null, "an open agent menu is closed by the profile rewrite");
  assert.ok(oi.agentMenuGen > genBefore, "the menu generation is invalidated with it");
});

test("masked applyProfile failures never leak stderr or exception text, only a classed summary", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async (_cmd, args) => {
      const raw = args.join(" ");
      if (raw.includes("'use'")) {
        return { code: 2, stderr: "magpie: profile broken: /home/secret-person/.config/magpie/x.json not found" };
      }
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  o.masked = true;
  await o.applyProfile("Saver", m.cx);
  assert.equal(m.notes.length, 1);
  assert.equal(m.notes[0].body.includes("secret-person"), false, "stderr paths never surface while masked");
  assert.equal(m.notes[0].body.includes("not found"), false, "stderr text never surfaces while masked");
  assert.match(m.notes[0].body, /^Failed to switch profile \(exit 2\)$/, "masked failure is a classed summary with the exit code");

  m.notes.length = 0;
  o.masked = false;
  await o.applyProfile("Saver", m.cx);
  assert.equal(m.notes.length, 1);
  assert.match(m.notes[1 - 1].body, /not found/, "unmasked still shows the CLI's own error text");

  // an exception path (exec itself throwing) is a classed summary too
  m.notes.length = 0;
  const mThrow = await loadMod({
    home: ROOT,
    exec: async () => { throw new Error("spawn /home/secret-person/bin/magpie ENOENT"); },
  });
  const ot = mThrow.make({ loaded: true, offline: "", configReady: true });
  ot.masked = true;
  await ot.applyProfile("Saver", mThrow.cx);
  assert.equal(mThrow.notes.length, 1);
  assert.equal(mThrow.notes[0].body.includes("secret-person"), false);
  assert.equal(mThrow.notes[0].body, "Failed to switch profile");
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

test("agent and profile menus render their write-in-flight disable states", async () => {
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
  o.profiles = [{ name: "Saver", summary: "codex gpt-6-astra" }];

  await o.openAgentMenu("claude", 0, m.cx);

  // idle: the menu rows are live controls
  let tree = o.render(m.cx);
  let row = find(tree, "pick-model-claude/sonnet");
  assert.ok(row.__node.methods.has("on_click"), "an idle model row is clickable");
  assert.ok(!row.__node.methods.has("opacity"), "an idle model row is undimmed");
  assert.equal(find(tree, "effort-medium").__node.methods.has("on_click"), true, "an idle effort row is clickable");

  // a profile switch in flight: the agent menu's rows grey out and go dead —
  // the switch rewrites this agent's config too, so a click now would race it
  o.profileBusy = "Saver";
  tree = o.render(m.cx);
  row = find(tree, "pick-model-claude/sonnet");
  assert.ok(!row.__node.methods.has("on_click"), "a profile switch in flight deadens the model rows");
  assert.equal(row.__node.args.opacity, 0.55, "a profile switch in flight dims the model rows");
  const effRow = find(tree, "effort-medium");
  assert.ok(!effRow.__node.methods.has("on_click"), "a profile switch in flight deadens the effort rows");
  assert.equal(effRow.__node.args.opacity, 0.55, "a profile switch in flight dims the effort rows");
  assert.ok(texts(find(tree, "agent-menu-popover")).includes("Applying…"), "the busy banner explains the dead rows");
  o.profileBusy = "";
  tree = o.render(m.cx);
  row = find(tree, "pick-model-claude/sonnet");
  assert.ok(row.__node.methods.has("on_click"), "the rows go live again once the profile switch is over");

  // a single-agent write in flight: the profile menu's options grey out and
  // go dead — the switch would rewrite the config the write is touching
  o.closeMenus(m.cx);
  o.profileMenuOpen = true;
  tree = o.render(m.cx);
  let profRow = find(tree, "pick-profile-Saver");
  assert.ok(profRow.__node.methods.has("on_click"), "an idle profile option is clickable");
  o.agentWrites.set("claude", { op: "claude/sonnet", seq: 1 });
  tree = o.render(m.cx);
  profRow = find(tree, "pick-profile-Saver");
  assert.ok(!profRow.__node.methods.has("on_click"), "an agent write in flight deadens the profile options");
  assert.equal(profRow.__node.args.opacity, 0.55, "an agent write in flight dims the profile options");
  o.agentWrites.clear();
  tree = o.render(m.cx);
  profRow = find(tree, "pick-profile-Saver");
  assert.ok(profRow.__node.methods.has("on_click"), "the profile options go live again once the write is over");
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
  assert.ok(texts(find(tree, "open-magpie")).includes("↗"), "clickable local gateway shows ↗ hint");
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
  o.remote = "http://remote:3425";
  const remoteTree = o.render(m.cx);
  assert.equal(texts(find(remoteTree, "agent-pill-claude")).includes("⋯"), false, "non-writable remote mode suppresses ⋯");
  assert.equal(texts(find(remoteTree, "open-magpie")).includes("↗"), false, "non-clickable remote gateway omits ↗");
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
  frameTimer.fn(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while window.visible === false");

  // Window visible, but panel hidden -> still skips
  winVisible = true;
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "routing", content: { mod: "routing" } }] }] };
  frameTimer.fn(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while panel is hidden");

  // Panel shown, but stack active is "files" -> skips
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "files", children: [{ id: "files", content: { mod: "files" } }, { id: "routing", content: { mod: "routing" } }] }] }] };
  frameTimer.fn(m.cx);
  assert.equal(m.cx.redraws, beforeDraw, "skips frame redraw while another tab in panel-body is active");

  // Layout has no routing entry (standalone/bridge/minimal layout) -> allowed
  layoutDoc = { id: "root", children: [] };
  frameTimer.fn(m.cx);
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

  // Toggling alerts on while window is visible wakes paused loops immediately (with 5m background quota interval)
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

  // Revealing panel in render() wakes both loops immediately (and uses normal 60s quota interval)
  winVisible = true;
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  const wakeTrace2 = deferred();
  const wakeQuota2 = deferred();
  onTraceWait = () => wakeTrace2.resolve();
  onQuotaSleep = () => wakeQuota2.resolve();
  o.render(m.cx);
  await Promise.all([wakeTrace2.promise, wakeQuota2.promise]);
  assert.equal(o.pollPaused, false, "render() wakes paused poll when panel becomes visible");
  assert.equal(quotaCount, 2, "render() wakes paused pollQuota too");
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
      if (joined.includes("'profiles'")) return { code: 0, stdout: "  Work  active\n" };
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ offline: "" });
  await o.initTarget(m.cx);
  assert.equal(o.baseUrl, "http://127.0.0.1:4425", "normalizes 0.0.0.0:4425 from gateway.json to 127.0.0.1:4425");
  assert.equal(o.remoteLabel, "localhost · 127.0.0.1:4425");
  // Option A1: discovered custom port stays read-only telemetry; CLI writes stay restricted to default 3425
  assert.equal(o.cliControlState().targetOk, false, "discovered custom port keeps CLI controls read-only");
  assert.equal(o.cliControlState().writable, false);
  assert.equal(o.profiles.length, 0, "does not query default local profiles while viewing custom port");

  // gateway.json pointing at default port 3425 (via 0.0.0.0:3425) keeps CLI controls enabled
  const mDef = await loadMod({
    home: tmpdir("gwdef"),
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("gateway.json")) {
        return { code: 0, stdout: JSON.stringify({ addr: "0.0.0.0:3425", pid: 992 }), stderr: "" };
      }
      if (joined.includes("providers.json")) return { code: 0, stdout: "{}" };
      if (joined.includes("'profiles'")) return { code: 0, stdout: "  Work  active\n" };
      return { code: 0, stdout: "" };
    },
  });
  const oDef = mDef.make({ offline: "" });
  await oDef.initTarget(mDef.cx);
  await oDef.profilesInFlight;
  assert.equal(oDef.baseUrl, "http://127.0.0.1:3425");
  assert.equal(oDef.cliControlState().targetOk, true);
  assert.equal(oDef.cliControlState().writable, true);
  assert.equal(oDef.profiles.length, 1);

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
    frameTimer.fn(m.cx);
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
  const callsBeforeOpen = preCalls.length;
  await oPre.openMagpiePanel(mPre.cx);
  assert.equal(preCalls.length, callsBeforeOpen, "openMagpiePanel refuses to execute while discovering");
  preDiscDef.resolve();
  await initP;
  assert.equal(oPre.targetDiscovering, false);
  assert.equal(oPre.baseUrl, "http://127.0.0.1:4425");
  assert.equal(oPre.cliControlState().targetOk, false, "resolved non-default port stays read-only");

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
    frameTimer.fn(m.cx);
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
    frameTimer.fn(m.cx);
  }
  assert.ok(o.routes.size <= 60, `routes capped <= 60 when hidden with alerts on (got ${o.routes.size})`);
  assert.equal(o.flights.size, 0, "completed flights do not accumulate while hidden");
  assert.equal(m.notes.length, 1, "error alerts still fire while routing panel is hidden");

  // #8: Steady-state hidden ticks evaluate layout once per visible-window frame (0 when minimized) and skip redundant flight scans
  let retireCalls = 0;
  const origRetire = o.retireHiddenFlights.bind(o);
  o.retireHiddenFlights = () => { retireCalls += 1; return origRetire(); };
  layoutCalls = 0;
  frameTimer.fn(m.cx);
  frameTimer.fn(m.cx);
  assert.equal(layoutCalls, 2, "layout evaluated once per frame when window visible");
  assert.equal(retireCalls, 0, "steady-state hidden frames do not rescan flights");

  winVisible = false;
  layoutCalls = 0;
  frameTimer.fn(m.cx);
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

  const o = m.make({ configReady: true, offline: "" });
  o.alertsEnabled = true;
  const frameTimer = m.cx.timers.find((t) => t.ms === 33);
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

  // Restore window while routing remains hidden on active:"files"; tick frame timer (no render())
  winVisible = true;
  const t2 = deferred(), q2 = deferred();
  onTraceWait = () => t2.resolve();
  onQuotaSleep = () => q2.resolve();
  const redrawsBefore = m.cx.redraws;
  frameTimer.fn(m.cx);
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
  assert.deepEqual(o.quotas, {}, "quotas cleared on target switch");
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
  const useEntered = deferred(), useRes = deferred();
  const modelEntered = deferred(), modelRes = deferred();
  const cliAfterSwitch = [];
  const mCli = await loadMod({
    home: ROOT,
    exec: async (_cmd, args = []) => {
      const joined = args.join(" ");
      if (joined.includes("'use'")) { useEntered.resolve(); return useRes.promise; }
      if (joined.includes("'claude' 'claude/sonnet'")) { modelEntered.resolve(); return modelRes.promise; }
      cliAfterSwitch.push(joined);
      return { code: 0, stdout: "" };
    },
  });
  const oc = mCli.make({ configReady: true, loaded: true, offline: "" });
  const pProf = oc.applyProfile("Saver", mCli.cx);
  await useEntered.promise;
  oc.switchTarget("http://127.0.0.1:4525", mCli.cx);
  useRes.resolve({ code: 0, stdout: "" });
  await pProf;
  assert.equal(oc.profileBusy, "", "profile write lock still releases cleanly");
  assert.equal(oc.activeProfile, "", "stale applyProfile never restores activeProfile after switch");
  assert.equal(mCli.notes.length, 0, "stale applyProfile fires zero toasts after switch");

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

  const o = m.make({ configReady: true, offline: "" });
  o.alertsEnabled = true;
  void o.pollQuota(m.cx);
  await qAEntered.promise;

  // Target switches while pollQuota is awaiting A's fetch (no sleep waiter registered yet!)
  o.switchTarget("http://127.0.0.1:4525", m.cx);
  qARes.resolve({ code: 0, stdout: JSON.stringify({ data: [] }) });
  await qBEntered.promise;
  assert.equal(sleeps.length, 0, "switch during fetchQuotas skips 300s/60s sleep and queries B immediately");

  // Wait for B's 300s background sleep while hidden, then reveal panel via render() -> shortens to 60s foreground sleep!
  await qASleepEntered.promise;
  assert.equal(sleeps.at(-1)?.ms, 300000);
  qASleepEntered = deferred();
  layoutDoc = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }] };
  o.render(m.cx);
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
  const o = m.make({ configReady: true, offline: "", alertsEnabled: true });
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

// What one wire drew. The glow and core nodes carry the wire's id, and a beam's
// slices are pushed into the stage's children right after them, so a wire's
// own drawing is everything painted from its glow node up to the next wire's
// glow node. A plain line paints exactly one core path and no slices at all.
function wireDrawing(paint, tree, agent, key) {
  const core = find(tree, `wire-core-${agent}-${key}`);
  const glow = find(tree, `wire-glow-${agent}-${key}`);
  if (!core) return { drawn: false, glow: false, slices: [], core: null, all: [] };
  const own = new Set([...paintOpsOf(glow), ...paintOpsOf(core)]);
  const start = paint.findIndex((p) => own.has(p.ops));
  const nextGlow = paint.findIndex((p, i) => i > start && p.width === 3.5);
  const scope = nextGlow < 0 ? paint.slice(start) : paint.slice(start, nextGlow);
  return {
    drawn: true,
    glow: glow !== null,
    slices: scope.filter((p) => p.width !== 3.5 && p.width !== 1.25),
    core: scope.find((p) => p.width === 1.25),
    all: scope,
  };
}

// The whole of what one wire painted, paths and dots together, in draw order —
// so a dot can be matched to the wire whose pulse painted it.
function wireFrame(tree, agent, key) {
  const items = frameItems(tree);
  const own = new Set(paintOpsOf(find(tree, `wire-glow-${agent}-${key}`)));
  const start = items.findIndex((p) => p.kind === "path" && own.has(p.ops));
  const nextGlow = items.findIndex((p, i) => i > start && p.kind === "path" && p.width === 3.5);
  return nextGlow < 0 ? items.slice(start) : items.slice(start, nextGlow);
}

// A dot's total alpha: its own colour channel times the opacity its ancestors
// left it. A rounded div under a dimmed parent is dimmer than its colour says.
const dotAlpha = (it) => paintAlpha(it.bg) * it.opacity;

// A wire's specular head: the 2.2px rounded div the frame paints at the pulse's
// position. It is identified by the shape and size the product draws — a rounded,
// absolutely-placed div of exactly that size — never by an id the test would have
// to add to the product. At the pinned instant one primary pulse is in flight, so
// a wire draws exactly one such dot.
const headDots = (items) => items.filter((it) => it.kind === "dot"
  && it.methods.includes("rounded")
  && it.methods.includes("absolute")
  && Number(it.node.args?.size) === 2.2);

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

test("stream draws every visible live wire as a beam, and a focus only dims the rest", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // Two distinct live wires, plus a third agent whose only route is finished:
  // that wire reaches the stage only while its own agent or seat is focused.
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, tries: [{ id: "anyrouter", name: "b", done: false }] });
  o.routes.set(3, { id: 3, agent: "codex", model: "m", done: true, status: 200, tries: [{ id: "openai", name: "c", done: true, status: 200 }] });

  // A beam's slice set depends on where along the wire its pulse sits, so the
  // clock is pinned to an instant mid-pulse: what is compared below is which
  // layers exist and how bright they are, not where the pulse happens to be.
  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 200;
  Date.now = () => FIXED;
  try {
    // No focus: both live wires are full-brightness beams, and the finished one
    // is not on the stage at all — a focus must never invent a visible wire.
    const noFocus = o.render(m.cx);
    const noFocusPaint = paintedWires(noFocus);
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const w = wireDrawing(noFocusPaint, noFocus, a, k);
      assert.ok(w.drawn, `${a} -> ${k} is drawn with no focus`);
      assert.ok(w.glow, `${a} -> ${k} has a glow node with no focus`);
      assert.ok(w.slices.length > 0, `${a} -> ${k} draws beam slices with no focus`);
    }
    // Not on the stage means no geometry of its own at all: not the id-carrying
    // core, not an id-less plain line, not a glow. An absent node id says
    // nothing about a path the frame could still have drawn.
    assertNoWirePainted(noFocusPaint, o, "codex", "openai",
      "unfocused history draws no path");

    // Focus claude: the matched wire keeps its brightness while the other live
    // wire is dimmed but still a beam — the defect that hid it entirely.
    o.hoveredAgent = "claude";
    const focused = o.render(m.cx);
    const focusedPaint = paintedWires(focused);
    const matched = wireDrawing(focusedPaint, focused, "claude", "anthropic");
    const other = wireDrawing(focusedPaint, focused, "pi", "anyrouter");
    assert.ok(matched.glow, "the focused wire keeps its glow node");
    assert.ok(matched.slices.length > 0, "the focused wire keeps its beam");
    assert.ok(other.glow, "the other live wire still has a glow node under stream");
    assert.ok(other.slices.length > 0, "the other live wire still draws a beam while another agent is focused");

    // dimFactor is a fixed colour factor: every layer of the unfocused beam is
    // dimmer than the focused one, its core line and specular head included.
    assert.ok(paintAlpha(other.core.color) < paintAlpha(matched.core.color),
      `unfocused core alpha ${paintAlpha(other.core.color)} is below focused ${paintAlpha(matched.core.color)}`);
    // The specular head is the 2.2px rounded div, not the 1.2-wide slice a
    // taper draws. A wire on a stage of three draws a primary pulse and its
    // half-phase second one, so the primary head is the first of them; both are
    // real heads, and the unfocused wire's is dimmer.
    const headA = headDots(wireFrame(focused, "claude", "anthropic"));
    const headB = headDots(wireFrame(focused, "pi", "anyrouter"));
    assert.ok(headA.length > 0, "the focused wire drew its specular head");
    assert.ok(headB.length > 0, "the unfocused wire drew its specular head");
    assert.equal(headA[0].node.args.size, 2.2, "the head is the frame's 2.2px rounded dot");
    assert.equal(headB[0].node.args.size, 2.2, "the head is the frame's 2.2px rounded dot");
    // The head sits on the wire's own curve: its centre lies on the line between
    // the agent's port and the account's dot, which is what ties it to this wire
    // rather than to the one drawn beside it.
    const centre = (it) => [it.node.args.left + it.node.args.size / 2, it.node.args.top + it.node.args.size / 2];
    const curve = wireCurve(o, "claude", "anthropic");
    const [hx, hy] = centre(headA[0]);
    assert.ok(hx >= curve.x0 && hx <= curve.x3 && Math.abs(hy - curve.y0) < 0.5,
      `the focused head sits on its own wire at (${hx.toFixed(1)}, ${hy.toFixed(1)})`);
    assert.ok(dotAlpha(headB[0]) < dotAlpha(headA[0]),
      `unfocused head alpha ${dotAlpha(headB[0]).toFixed(4)} is below focused ${dotAlpha(headA[0]).toFixed(4)}`);
    // The beam's tapered core is the layer a dimmed wire keeps most visible, so
    // it is the one that proves the dimming rides on every slice. The last
    // taper of the primary pulse is drawn for both wires at this instant.
    const coreA = matched.slices.find((p) => p.width === 1.8);
    const coreB = other.slices.find((p) => p.width === 1.8);
    assert.ok(coreA && coreB, "both wires drew a tapered beam core");
    assert.ok(paintAlpha(coreB.color) < paintAlpha(coreA.color),
      `unfocused beam core alpha ${paintAlpha(coreB.color)} is below focused ${paintAlpha(coreA.color)}`);

    // Move the focus off (select the third agent): the finished wire it lifts is
    // a beam of its own, distinguishable from the live ones by its emphasis.
    o.hoveredAgent = null;
    o.selectedAgent = "codex";
    const selected = o.render(m.cx);
    const selectedPaint = paintedWires(selected);
    const lifted = wireDrawing(selectedPaint, selected, "codex", "openai");
    assert.ok(lifted.glow, "the selected agent's finished wire is lifted onto the stage with a glow node");
    assert.ok(lifted.slices.length > 0, "the selected agent's finished wire is drawn as a beam, not a plain line");
    // Its emphasis is its own: the historical wire is matched by the selection,
    // so it is at full brightness, not the dimmed unfocused one.
    const dimmedLive = wireDrawing(selectedPaint, selected, "claude", "anthropic");
    assert.ok(paintAlpha(lifted.core.color) > paintAlpha(dimmedLive.core.color),
      "the selected historical wire outshines the live wire the selection did not match");

    // Ports keep their original predicate: a port breathes for a live wire that
    // reaches it, and a live wire the focus did not match stops breathing — the
    // same rule v0.8.0 applied, which the beam change must not touch.
    assert.notEqual(find(focused, "port-live-a:claude"), null, "the focused live wire's port still breathes");
    assert.equal(find(focused, "port-live-a:pi"), null,
      "the unfocused live wire's port does not start breathing just because stream dims a beam onto it");
  } finally {
    Date.now = realNow;
  }
});

test("stream's breathing glow is the frame's own loop bounds, and a landing ring is painted once and read at its own alpha", async () => {
  // The two layers this pins are drawn without an id and without a colour a test
  // could reuse: the glow breathes through a loop spec on its node, and the
  // arrival ring is a bordered div sized and centred on the wire's end. Both are
  // read back from the node the frame built, so what is asserted is what was
  // asked for rather than what a later change left behind.
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, tries: [{ id: "anyrouter", name: "b", done: false }] });

  const realNow = Date.now;
  // One instant inside a pulse's landing bloom, pinned so the pulse's position —
  // and so whether the arrival ring is in bloom at all — is not left to chance.
  // 600ms into the 1600ms period, with ±140 either side, lands three
  // samples inside the bloom's window rather than on its edges.
  const FIXED = 1_700_000_000_000 + 600;
  const STEP = 140;
  Date.now = () => FIXED;
  try {
    const tree = o.render(m.cx);

    // --- the glow's breathing bounds, read off the node that asked for them ---
    // stream dims the whole beam by one colour factor, so the bounds the frame
    // writes are the raw ones scaled by it. With no focus held the factor is 1
    // and the bounds are exactly the product's own.
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const glow = find(tree, `wire-glow-${a}-${k}`);
      assert.notEqual(glow, null, `${a} -> ${k} has a glow node`);
      const spec = glow.__node.args?.loop;
      assert.ok(spec && typeof spec === "object", `${a} -> ${k} asks the frame to breathe its opacity`);
      assert.ok(Number.isFinite(spec.from) && spec.from > 0,
        `${a} -> ${k}'s glow has a non-zero lower bound (${spec.from})`);
      assert.ok(Number.isFinite(spec.to) && spec.to > spec.from,
        `${a} -> ${k}'s glow rises above its lower bound (${spec.from} -> ${spec.to})`);
      assert.ok(Math.abs(spec.from - 0.04) < 1e-9 && Math.abs(spec.to - 0.10) < 1e-9,
        `${a} -> ${k}'s glow breathes 0.04 -> 0.10, the stream bounds (got ${spec.from} -> ${spec.to})`);
    }
    // The bounds are a breathing range, not a single value: a test that only saw
    // "the glow has a loop" could not tell a range from a constant.

    // --- the arrival ring, at the instant this wire's pulse is landing ---
    const rings = ringItems(tree);
    assert.ok(rings.length > 0, "a landing pulse paints an arrival ring");
    // Which wire it belongs to: the ring is centred on the wire's own end point,
    // so it is matched by position rather than by an id the product has no
    // reason to carry.
    const curve = wireCurve(o, "claude", "anthropic");
    const [cx3, cy3] = [curve.x3, curve.y3];
    const ring = rings.find((it) => {
      const [rx, ry] = ringCentre(it);
      return Math.abs(rx - cx3) < 0.75 && Math.abs(ry - cy3) < 0.75;
    });
    assert.ok(ring, `a ring is centred on claude -> anthropic's end point (${cx3.toFixed(1)}, ${cy3.toFixed(1)});`
      + ` got ${rings.map((it) => ringCentre(it).map((v) => v.toFixed(1)).join(",")).join(" | ")}`);
    // It is really drawn: a 1px border, the width the product asks for.
    assert.ok(ring.size > 0, `the ring is the bordered div the frame built (size ${ring.size.toFixed(2)})`);
    // Its alpha is not just "something": it is the border colour's channel
    // times the inherited opacity, and the border colour is the product's own
    // 0.55 base scaled by the bloom's fade. Recomputing that from the frame's
    // own numbers is what catches a double multiply or a dropped one — a range
    // check would pass both.
    const a = ringAlpha(ring);
    const BORDER_BASE = 0.55;
    // The ring's own size is how the frame reports the bloom it is drawing:
    // rSize = 5 + arrivalBloom * 7, so the bloom is read back off the geometry
    // rather than re-derived by the test from the clock.
    const bloom = (ring.size - 5) / 7;
    const expected = BORDER_BASE * (1 - bloom * 0.72);
    // The colour is written as a two-digit hex channel, so the comparison
    // allows that one quantum (1/255) plus the size's own rounding; a dropped
    // or doubled multiply is orders of magnitude outside it.
    assert.ok(Math.abs(a - expected) < 1.5 / 255,
      `the ring's alpha is 0.55 * (1 - 0.72*bloom) * dimFactor, the product's own fade`
      + ` (got ${a.toFixed(6)}, expected ${expected.toFixed(6)})`);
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
    const earlier = sizeAt(FIXED - STEP);
    const later = sizeAt(FIXED + STEP);
    assert.ok(earlier && later, "the ring exists across the bloom, not at one instant only");
    assert.ok(earlier.size < ring.size && ring.size < later.size,
      `the ring grows through the bloom (${earlier.size.toFixed(2)} < ${ring.size.toFixed(2)} < ${later.size.toFixed(2)})`);
    // The same bloom fades the ring out: alpha falls as the size grows, so the
    // two are the one animation rather than two independent ones.
    assert.ok(ringAlpha(earlier) > a && a > ringAlpha(later),
      `the ring fades as it grows (${ringAlpha(earlier).toFixed(4)} > ${a.toFixed(4)} > ${ringAlpha(later).toFixed(4)})`);

    // A focus dims the ring with the rest of the beam, by the same colour factor:
    // the ring's alpha is the unfocused one scaled down.
    o.hoveredAgent = "pi";
    const dimmedTree = o.render(m.cx);
    const dimmedRings = ringItems(dimmedTree);
    const dimmedRing = dimmedRings.find((it) => {
      const [rx, ry] = ringCentre(it);
      return Math.abs(rx - cx3) < 0.75 && Math.abs(ry - cy3) < 0.75;
    });
    assert.ok(dimmedRing, "the unfocused wire's ring is still drawn");
    assert.ok(Math.abs(dimmedRing.size - ring.size) < 1e-9,
      "dimming changes the ring's colour, never its geometry");
    // The dim is the same colour factor the rest of the beam uses — 0.16 for a
    // wire the focus did not match — so the ring's alpha is the unfocused one
    // times exactly that, not merely "smaller".
    assert.ok(Math.abs(ringAlpha(dimmedRing) - a * 0.16) < 1.5 / 255,
      `the unfocused ring is the focused one scaled by the beam's own dim factor`
      + ` (${ringAlpha(dimmedRing).toFixed(6)} vs ${(a * 0.16).toFixed(6)})`);

    // --- the same dim, read off the glow's own breathing bounds ---
    // The ring's alpha is one product of that factor, and it would still be
    // right if the glow's bounds were left undimmed, or dimmed twice. The
    // bounds of the wire the focus did not match — claude -> anthropic, while
    // pi is focused — are compared against the unfocused frame's own values,
    // so what is asserted is the ratio the product applies, and a glow left
    // bright while the rest of the beam dims fails here.
    const normalGlow = find(tree, "wire-glow-claude-anthropic").__node.args.loop;
    const quietGlow = find(dimmedTree, "wire-glow-claude-anthropic").__node.args.loop;
    assert.ok(normalGlow && typeof normalGlow === "object"
      && quietGlow && typeof quietGlow === "object",
      "claude -> anthropic asks the frame to breathe its opacity on both frames");
    const normalBounds = {}, quietBounds = {};
    for (const bound of ["from", "to"]) {
      normalBounds[bound] = normalGlow[bound];
      quietBounds[bound] = quietGlow[bound];
      assert.ok(Number.isFinite(normalBounds[bound]) && normalBounds[bound] > 0,
        `claude -> anthropic's unfocused ${bound} bound is a real one (${normalBounds[bound]})`);
      assert.ok(Number.isFinite(quietBounds[bound]) && quietBounds[bound] > 0,
        `claude -> anthropic's dimmed ${bound} bound is a real one (${quietBounds[bound]})`);
      assert.ok(Math.abs(quietBounds[bound] - normalBounds[bound] * 0.16) < 1e-9,
        `claude -> anthropic's dimmed ${bound} bound is the unfocused one times the beam's own`
        + ` dim factor (${quietBounds[bound]} vs ${normalBounds[bound]} * 0.16 = ${normalBounds[bound] * 0.16})`);
    }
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
    // would yield (the glow node paints the bare hex, so it is checked by hue).
    for (const p of w.all) {
      if (p.width === 3.5) continue; // the glow paints the hue itself
      assert.ok(/^#[0-9a-f]{8}$/i.test(String(p.color)),
        `layer width ${p.width} painted a full rgba colour, got ${p.color}`);
    }
    const hue = w.all[0].color;
    assert.ok(/^#[0-9a-f]{6}$/i.test(hue), `the wire's hue is a palette hex, got ${hue}`);
    assert.notEqual(hue, "#ffffee", "the hue is not the all-channel fallback");
    // The port dot for that wire is painted in the same colour.
    const port = find(tree, "port-live-a:constructor");
    assert.notEqual(port, null, "the special-named agent's port is painted");
    assert.equal(port.__node.args.bg, hue,
      "the port dot carries the wire's own palette colour");
  } finally {
    Date.now = realNow;
  }
});

test("stream lifts a focused historical wire into the beam and leaves the other history alone", async () => {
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
  assert.ok(matched.slices.length > 0, "the focused historical wire is drawn as a beam, not a plain line");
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
  assert.ok(acctMatched.slices.length > 0, "focusing the account seat lifts its historical wire into the beam");
  const byAcctPaint = paintedWires(byAcct);
  assertNoWirePainted(byAcctPaint, o, "claude", "anthropic",
    "the other agent's historical wire is not lifted by an account focus");
  assert.equal(find(byAcct, "wire-core-claude-anthropic"), null,
    "the other agent's historical wire has no id-carrying core either");
});

test("stream dims a returning wire's beam exactly once, and invents no history", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  // claude -> anthropic is a packet flying home: the route is finished, so the
  // wire reaches the stage as live:false — the only reason it is drawn at all
  // is that Stream draws every wire it can see.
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
    assert.ok(focused.slices.length > 0, "the returning wire is drawn as a beam, not a plain line");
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
    assert.ok(dimmed.slices.length > 0, "the returning wire keeps its beam while another agent is hovered");
    const dimmedPaint = paintedWires(dimmedTree);
    assertNoWirePainted(dimmedPaint, o, "pi", "anyrouter",
      "hovering another agent does not lift a wire that has no packet in the air");
    assert.equal(find(dimmedTree, "wire-core-pi-anyrouter"), null,
      "it has no id-carrying core either");

    // The dim factor rides on every final colour once, so each layer's alpha is
    // the focused one times that factor — not that factor twice.
    const STEP = 1 / 255; // rgba() quantises to one 8-bit channel
    const near = (a, b) => Math.abs(a - b) <= 1.5 * STEP;
    // The specular head is the one layer that is a dot rather than a path: its
    // alpha is its own colour channel times the opacity its ancestors left it,
    // so dotAlpha is the total the frame painted. The head is found by the shape
    // and size the product draws — the 2.2px rounded div — and [0] is the first
    // one along the wire, the primary pulse's. Both frames are the same wire at
    // the same instant, so the primary head sits at the same point in both: the
    // only thing that may differ is how bright it is.
    const focusedHeads = headDots(wireFrame(focusedTree, "claude", "anthropic"));
    const dimmedHeads = headDots(wireFrame(dimmedTree, "claude", "anthropic"));
    assert.ok(focusedHeads.length > 0, "the focused returning wire drew its specular head");
    assert.ok(dimmedHeads.length > 0, "the dimmed returning wire drew its specular head");
    assert.equal(focusedHeads[0].node.args.size, 2.2, "the head is the frame's 2.2px rounded dot");
    assert.equal(dimmedHeads[0].node.args.size, 2.2, "the head is the frame's 2.2px rounded dot");
    assert.equal(dimmedHeads[0].node.args.left, focusedHeads[0].node.args.left,
      "the same primary head sits at the same x in both frames");
    assert.equal(dimmedHeads[0].node.args.top, focusedHeads[0].node.args.top,
      "the same primary head sits at the same y in both frames");
    const normal = dotAlpha(focusedHeads[0]);
    const quiet = dotAlpha(dimmedHeads[0]);
    assert.ok(normal > 0.08,
      `the focused head is bright enough to tell one dim from two: ${normal.toFixed(4)}`);
    assert.ok(near(quiet, normal * 0.16),
      `the same primary head dims once including ancestor opacity: ${quiet.toFixed(4)} `
      + `is about ${(normal * 0.16).toFixed(4)}, not its square`);
    // A path's total alpha is its colour channel times the opacity its
    // ancestors left it — the same product the head's dotAlpha reads, never a
    // bare constant standing in for an opacity the frame did record.
    const effAlpha = (it) => paintAlpha(it.color) * it.opacity;
    const layers = (w) => w.all.filter((p) => p.width !== 3.5);
    const focusedLayers = layers(focused), dimmedLayers = layers(dimmed);
    assert.equal(dimmedLayers.length, focusedLayers.length, "the same layers are drawn, only dimmer");
    for (const [i, p] of focusedLayers.entries()) {
      const q = dimmedLayers[i];
      assert.equal(q.width, p.width, `layer ${i} keeps its stroke width`);
      assert.ok(near(effAlpha(q), effAlpha(p) * 0.16),
        `layer ${i} (width ${p.width}) is dimmed once: ${effAlpha(q).toFixed(4)} `
        + `is about ${(effAlpha(p) * 0.16).toFixed(4)}, not its square`);
    }
  } finally {
    Date.now = realNow;
  }
});

test("stream pulse phase is a stable per-wire identity, so a focus never re-phases a live beam", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", size: { width: 500, height: 600 } });
  o.stageStyle = "stream";
  const s = streamStage();
  o.agents = s.agents;
  o.accounts = s.accounts;
  o.routes.set(1, { id: 1, agent: "claude", model: "m", done: false, tries: [{ id: "anthropic", name: "a", done: false }] });
  o.routes.set(2, { id: 2, agent: "pi", model: "m", done: false, tries: [{ id: "anyrouter", name: "b", done: false }] });

  const realNow = Date.now;
  const FIXED = 1_700_000_000_000 + 200;
  Date.now = () => FIXED;
  try {
    const beforeTree = o.render(m.cx);
    const beforePaint = paintedWires(beforeTree);
    assert.ok(beforePaint.length > 0, "the stage drew a beam before the focus");
    // A focus on another agent lifts its historical wire to the front of
    // orderedWires, which is exactly the reorder that used to re-phase every
    // live pulse on the stage.
    o.routes.set(3, { id: 3, agent: "codex", model: "m", done: true, status: 200, tries: [{ id: "openai", name: "c", done: true, status: 200 }] });
    o.hoveredAgent = "codex";
    const afterTree = o.render(m.cx);
    const afterPaint = paintedWires(afterTree);
    assert.ok(find(afterTree, "wire-glow-codex-openai") !== null,
      "the focus lifted one more wire onto the stage");
    // A wire's main line is its glow, its core line, and the slices of the
    // pulse the frame drew before the next core line: everything from the wire's
    // own start to its next pulse's core. The comparison is on this wire's own
    // main line — never on a stage-level list — so an empty set on either side
    // is an error rather than a match. The secondary pulse is brightness-gated
    // (a dimmed wire can drop it under the opacity floor), so only the main line
    // is compared.
    const mainSlices = (w) => {
      const out = [];
      let cores = 0;
      for (const p of w.all) {
        out.push(p);
        if (p.width === 1.25 && ++cores === 2) break; // the next pulse's core line
      }
      return out;
    };
    const geometry = (p) => p.map((x) => [x.width, x.ops]);
    for (const [a, k] of [["claude", "anthropic"], ["pi", "anyrouter"]]) {
      const beforeW = wireDrawing(beforePaint, beforeTree, a, k);
      const afterW = wireDrawing(afterPaint, afterTree, a, k);
      // Both sides must be the same non-empty main line before anything is
      // compared: two empty arrays would agree for the wrong reason.
      const beforeMain = mainSlices(beforeW), afterMain = mainSlices(afterW);
      assert.ok(beforeMain.length > 0,
        `${a} -> ${k} drew its main pulse's slices before the focus`);
      assert.ok(afterMain.length > 0,
        `${a} -> ${k} still drew its main pulse's slices after the focus`);
      assert.equal(afterMain.length, beforeMain.length,
        `${a} -> ${k} drew the same number of main-pulse slices before and after`);
      // The 1.8-wide taper is where along the wire the pulse sits, so it must be
      // present on both sides: a re-phased pulse would draw it somewhere else.
      const taper = (list) => list.filter((p) => p.width === 1.8);
      assert.ok(taper(beforeMain).length > 0 && taper(afterMain).length > 0,
        `${a} -> ${k} drew its main pulse's 1.8 taper on both sides`);
      assert.deepEqual(geometry(afterMain), geometry(beforeMain),
        `${a} -> ${k} keeps its pulse phase across the focus that reordered the stage`);
      assert.ok(paintAlpha(afterW.core.color) < paintAlpha(beforeW.core.color),
        `${a} -> ${k} is dimmed while another agent is focused, as the beam rule says`);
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

  // Stream: focusing the seat that owns that history keeps frames coming,
  // because the wire it lifted is drawn as a beam. The frame runs for real
  // first — that is what publishes which wires Stream has on stage — and the
  // tick then reads that answer instead of rebuilding the wire list itself.
  o.stageStyle = "stream";
  o.hoveredAcct = "anthropic";
  o.render(m.cx);
  const streamBefore = m.cx.redraws;
  frameTimer.fn(m.cx);
  assert.equal(m.cx.redraws, streamBefore + 1, "stream repaints while a focused historical wire is drawn as a beam");

  // Focusing an agent with no route on stage at all: nothing to draw, so the
  // idle stage stays still instead of repainting an empty sky forever.
  o.hoveredAcct = null;
  o.hoveredAgent = "codex";
  o.render(m.cx);
  const idleBefore = m.cx.redraws;
  frameTimer.fn(m.cx);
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
  frameTimer.fn(m.cx);
  assert.equal(m.cx.redraws, offlineBefore,
    "stream does not repaint for a focus while the stage is unmounted");
  o.offline = "";

  // Minimal and Magpie never animate a focus: their pacing is in-flight only.
  for (const style of ["minimal", "magpie"]) {
    o.stageStyle = style;
    o.hoveredAgent = "claude";
    o.render(m.cx);
    const before = m.cx.redraws;
    frameTimer.fn(m.cx);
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
  o.lastSecTick = Date.now() + 5000;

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
  // decide something new.
  const realNow = Date.now;
  const FIXED = 1_700_000_000_000;
  Date.now = () => FIXED;
  try {
    // Online first: the frame is running and the live wire is on stage, which is
    // the state the outage is compared against.
    o.stageStyle = "stream";
    const onlineTree = o.render(m.cx);
    assert.notEqual(find(onlineTree, "stage-card"), null, "the online stage mounts the stage card");
    const onlineWire = wireDrawing(paintedWires(onlineTree), onlineTree, "claude", "anthropic");
    assert.ok(onlineWire.drawn, "the live unfinished route is drawn while the gateway answers");
    assert.ok(onlineWire.slices.length > 0, "and it is drawn as a beam, not a plain line");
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
    // for, because there is nothing on stage to animate.
    const redrawsBefore = m.cx.redraws;
    const timer = m.cx.timers.find((t) => t.ms === 33);
    assert.ok(timer, "registers the 33ms frame timer");
    const buildsOffline = wireBuilds;
    for (let i = 0; i < 3; i += 1) {
      Date.now = () => FIXED + i;
      o.render(m.cx);
      timer.fn(m.cx);
    }
    assert.equal(wireBuilds, buildsOffline,
      "three offline frames build no wire list for the wire that is not on stage");
    assert.equal(m.cx.redraws, redrawsBefore,
      "three offline frames ask for no repaint while the stage is unmounted");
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
    assert.ok(backWire.slices.length > 0, "and it is a beam again, not a plain line");
    const redrawsBack = m.cx.redraws;
    timer.fn(m.cx);
    assert.equal(m.cx.redraws, redrawsBack + 1,
      "the reconnected stage's frame timer still drives a repaint");
  } finally {
    Date.now = realNow;
  }
});
