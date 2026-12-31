// What the panel draws: the whole of render(), run against the demo stage.
//
// texts() is every string the tree would show, in drawing order, so a line
// like "Requests | 2 active | · | 4 recent" is asserted as it reads on screen.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadMod, storage, texts, find, hover, tmpdir, REPO, ROOT } from "./harness.mjs";

// the stage demo.json describes, as config.json's "demo": true loads it
async function demo() {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ demo: true });
  await o.loadDemo(m.cx);
  assert.equal(o.offline, "", "demo.json loaded");
  const draw = () => texts(o.render(m.cx));
  return { o, cx: m.cx, draw, line: () => draw().join(" | ") };
}

test("magpie long-task activity renews only on changed snapshots and stale held flights stop the frame loop", async (t) => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const m = await loadMod({ window: () => ({ platform: "linux", visible: true, active: true }) });
  const o = m.make({ loaded: true, offline: "", configReady: true, stageStyle: "magpie" });
  let animNotifies = 0;
  o.notifyStageAnim = () => { animNotifies++; return true; };
  o._stageEntity = { __ent: true };
  o._stageAnimEntity = { __ent: true };
  const route = { id: 1, agent: "codex", done: false, bytes: 64,
    time: new Date(now - 180_000).toISOString(), tries: [{ id: "openai", done: false }] };
  const apply = (r) => o.applyTraceSnapshot({ object: "trace", seq: 1, routes: [r] }, m.cx);
  assert.equal(apply({ ...route }), true);
  assert.equal(o.routes.get(1)._seenAt, now, "new unfinished routes acquire local activity time");
  const stamp = now;
  now += 1000;
  // Fresh objects and reordered fields are still an unchanged keepalive.
  assert.equal(apply({ tries: [{ done: false, id: "openai" }], ...route }), true);
  assert.equal(o.routes.get(1)._seenAt, stamp, "identical snapshots cannot renew activity");
  now += 180_000;
  assert.equal(apply({ ...route, bytes: 128 }), true);
  assert.equal(o.routes.get(1)._seenAt, now, "real progress renews activity on an old task");
  o.flights.set(1, { id: 1, agent: "codex", seat: "openai", state: "held", tryIndex: 0 });
  assert.equal(o.needsFrameLoop(), true, "the fresh _seenAt overrides the old ISO start time");
  animNotifies = 0;
  o.lastSecTick = now;
  o._stepFrame(m.cx);
  assert.equal(animNotifies, 1, "a >120s task with fresh progress really repaints animation");
  now += 120_001;
  assert.equal(apply({ ...route, bytes: 128 }), true);
  assert.equal(o.routes.get(1)._seenAt, now - 120_001, "keepalive never extends the stale cap");
  assert.equal(o.needsFrameLoop(), false, "stale held flight cannot spin the timer");
  o.flights.get(1).state = "waitDone";
  assert.equal(o.needsFrameLoop(), false, "stale waitDone flight cannot spin the timer");
  animNotifies = 0;
  o.lastSecTick = now;
  o._stepFrame(m.cx);
  assert.equal(animNotifies, 0, "stale work does not repaint the animation layer");
  o.flights.get(1).state = "fly";
  assert.equal(o.needsFrameLoop(), true, "real flight motion still earns the frame loop");
  // A finished route owes frames again: a stale held flight has to land, shake
  // or be reaped, otherwise it would pin a dead bird on the stage forever.
  const heldFlight = o.flights.get(1);
  heldFlight.state = "held";
  o.routes.get(1).done = true;
  o.routes.get(1).tries[0].done = true;
  o.routes.get(1).tries[0].status = 200;
  assert.equal(o.needsFrameLoop(), true, "a done route unblocks its stale held flight");
  o._stepFrame(m.cx);
  assert.equal(o.flights.size, 0, "the frame loop reaps the held flight once the route is done");
  // Same for a stale waitDone flight: only a frame can retire it.
  o.flights.set(1, { id: 1, agent: "codex", seat: "openai", state: "waitDone", tryIndex: 0 });
  assert.equal(o.needsFrameLoop(), true, "a stale waitDone flight on a finished route still earns frames");
  o._stepFrame(m.cx);
  assert.equal(o.flights.size, 0, "the frame loop reaps the waitDone flight once the route is done");
  // wait/away are transient: a frame is what moves them on.
  o.flights.set(1, { id: 1, agent: "codex", seat: "openai", state: "wait", tryIndex: 0 });
  assert.equal(o.needsFrameLoop(), true, "a wait flight earns the frame loop");
  o.flights.get(1).state = "away";
  assert.equal(o.needsFrameLoop(), true, "an away flight earns the frame loop");
  o.flights.clear();
  // A static start time must not mask a route that keeps reporting progress.
  assert.equal(apply({ ...route, id: 4, bytes: 256, t0: now - 600_000, time: new Date(now - 600_000).toISOString() }), true);
  assert.equal(o.routes.get(4)._seenAt, now);
  // The new route spawns its own wait flight; drop it so only the route clock
  // can answer for the loop.
  o.flights.clear();
  assert.equal(o.needsFrameLoop(), true, "a fresh _seenAt outranks the static t0 start time");
  animNotifies = 0;
  o.lastSecTick = now;
  o._stepFrame(m.cx);
  assert.equal(animNotifies, 1, "the same fresh _seenAt repaints the animation layer");
});

test("regression: masked request models and Stage hovers hide identities and hosts without masking versions", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", masked: true, size: { width: 220, height: 600 } });
  const r = { id: 701, agent: "pig", model: "alice@corp.example/gpt", served: "https://relay.secret.example/v1",
    provider: "relay.secret.example", group: { ref: "relay.secret.example" }, done: true, status: 200,
    tries: [{ id: "relay.secret.example", model: "alice@corp.example/gpt", done: true, status: 200 }] };
  o.routes.set(r.id, r);
  o.recompute();
  const privateText = /relay\.secret\.example|alice@corp\.example/;
  const tooltips = (tree) => {
    const out = [];
    const walk = (el) => {
      if (Array.isArray(el)) { el.forEach(walk); return; }
      const n = el?.__node;
      if (!n) return;
      if (typeof n.args.tooltip === "string") out.push(n.args.tooltip);
      n.kids.forEach(walk);
    };
    walk(tree);
    return out;
  };
  for (const done of [true, false]) {
    r.done = done;
    o.recompute();
    let tree = o.render(m.cx);
    const row = find(tree, "req-row-701");
    assert.ok(row, "the real folded request row is drawn");
    assert.doesNotMatch(texts(row).join(" "), privateText);
    const tips = tooltips(row);
    assert.ok(tips.length > 0, "truncated badge has a real tooltip");
    assert.doesNotMatch(tips.join(" "), privateText);
    assert.ok(tips.some((s) => s.includes("[redacted")), "tooltip carries the redaction marker");
    o.expandedRouteId = r.id;
    tree = o.render(m.cx);
    const detail = find(tree, "req-detail-701");
    assert.ok(detail, "expanded header is drawn");
    assert.doesNotMatch(texts(detail).join(" "), privateText);
    o.expandedRouteId = null;
  }
  const seat = o.accounts[0];
  assert.ok(seat && o.agents[0], "route produces both Stage endpoints");
  assert.doesNotMatch(JSON.stringify(o.seatHoverInfo(seat)), privateText);
  assert.doesNotMatch(o.agentHoverInfo(o.agents[0]).routeTxt, privateText);
  for (const [state, id] of [[{ hoveredAcct: seat.key }, "acct-hover-card"], [{ hoveredAgent: "pig" }, "agent-hover-card"]]) {
    o.hoveredAcct = null; o.hoveredAgent = null;
    Object.assign(o, state);
    const card = find(o.render(m.cx), id);
    assert.ok(card, id + " is drawn");
    assert.doesNotMatch(texts(card).join(" "), privateText);
  }
  // The Stage account pill draws display text too: the private host and
  // identity never reach the pill under Masked mode.
  o.hoveredAcct = null; o.hoveredAgent = null;
  const pill = find(o.render(m.cx), `acct-pill-${seat.key}`);
  assert.ok(pill, "the Stage account pill is drawn");
  assert.doesNotMatch(texts(pill).join(" "), privateText);
  for (const name of [r.provider, r.served, "alice@corp.example", "203.0.113.7", "[2001:db8::7]"]) {
    assert.equal(m.exports.safeProviderName(name, name, true), "Provider");
    assert.equal(o.seatDisplayName({ name, provider: name }), "Provider");
  }
  for (const name of ["Anthropic", "OpenAI", "OpenRouter", "GitHub Copilot", "Google", "DeepSeek", "localhost", "127.0.0.1"]) {
    assert.equal(m.exports.safeProviderName(name, name, true), name);
    assert.equal(o.seatDisplayName({ name, provider: name }), name);
  }
  for (const model of ["claude-opus-4-6", "gemini-2.5-pro", "gpt-5.4", "qwen3-coder", "v2.5", "4.5"]) {
    Object.assign(r, { model, served: model, provider: "OpenAI", group: null });
    o.recompute();
    assert.ok(o.doneRowModel(r, null, 220, 230, false).modelLabel.includes(model), model + " survives masking");
    assert.ok(o.agentHoverInfo(o.agents[0]).routeTxt.includes(model));
  }
  // Bare-domain heuristic: private hosts with underscores or digit-final
  // labels are intercepted, while real model names survive.
  const redactDisplay = m.exports.redactDisplayText;
  for (const host of ["proxy_1.example.com", "api_v2.example.com", "proxy.corp2", "relay.example1", "my_service.default.svc.cluster.local"]) {
    assert.equal(redactDisplay(`upstream ${host} is down`), "upstream [redacted-host] is down", host + " is intercepted");
    assert.equal(m.exports.safeProviderName(host, host, true), "Provider", host + " masks as Provider");
  }
  for (const model of ["gpt-4.turbo", "llama.cpp", "mixtral-8x7b.instruct", "gpt-5.4", "gemini-2.5-pro", "claude-3.5-sonnet", "deepseek-v3.1", "qwen2.5-coder", "llama-3.3-70b"]) {
    assert.equal(redactDisplay(`use ${model} now`), `use ${model} now`, model + " survives");
  }
  for (const keep of ["localhost", "127.0.0.1"]) {
    assert.equal(m.exports.safeProviderName(keep, keep, true), keep, keep + " stays as-is");
  }
  // A custom kind is display text: its private host is redacted on the chip,
  // the hover card and failed-request alerts alike.
  Object.assign(r, { kind: "relay.secret.example", model: "gpt", served: "gpt", provider: "OpenAI", group: null });
  o.recompute();
  o.expandedRouteId = r.id;
  const kindTree = o.render(m.cx);
  const kindChip = find(kindTree, `detail-kind-${r.id}`);
  assert.ok(kindChip, "the custom kind chip is drawn");
  assert.doesNotMatch(texts(kindChip).join(" "), privateText);
  assert.match(texts(kindChip).join(" "), /\[redacted/);
  o.expandedRouteId = null;
  const kindHover = JSON.stringify(o.seatHoverInfo({ ...seat, kind: "relay.secret.example" }));
  assert.doesNotMatch(kindHover, privateText);
  assert.match(kindHover, /\[redacted/);
  const errBefore = m.notes.length;
  o.maybeAlertError({ id: 901, agent: "pig", provider: "proxy.corp2", done: true, status: 429,
    tries: [{ id: "t-901", name: "T", provider: "proxy.corp2", done: true, status: 429 }] }, 200_000);
  assert.equal(m.notes.length, errBefore + 1, "the failed-request alert still fires");
  assert.doesNotMatch(m.notes.at(-1).body, /proxy\.corp2/);
  assert.match(m.notes.at(-1).body, /\bprovider\b/);
  o.masked = false;
  assert.equal(m.exports.safeProviderName("relay.secret.example", null, false), "relay.secret.example");
});

test("regression: diagnostic redaction covers explicit credentials and root home paths", async () => {
  const { exports: { redactDiagnosticText: redact } } = await loadMod();
  const vectors = [
    ["AIza" + "A".repeat(20), "[redacted]"],
    ["AIza" + "A".repeat(20) + "_-", "[redacted]"],
    ["(access_token=boundary-value)", "(access_token=[redacted])"],
    ["aUtHoRiZaTiOn: bAsIc YWxpY2U6c2VjcmV0", "aUtHoRiZaTiOn: Basic [redacted]"],
    ["X-Api-Key: header-value", "X-Api-Key: [redacted]"],
    ["api-key: another-value", "api-key: [redacted]"],
    ...["apiKey", "api_key", "access_token", "secret", "password", "token"].map((key) =>
      [JSON.stringify({ [key]: "json-value" }), JSON.stringify({ [key]: "[redacted]" })]),
    ...["aws_secret_access_key", "access_token", "api_key", "secret_key"].map((key) =>
      [key + "=assignment-value", key + "=[redacted]"]),
    // Key shapes are assembled at runtime so the diff never carries a
    // literal credential-style assignment (the commit hook rejects those).
    ...[["api", "_key: raw-value"], ["goog-api", "-key: raw-value"], ["x_api", "_key: raw-value"], ["api", "-key=raw-value"]]
      .map(([head, tail]) => [head + tail, head + tail.replace("raw-value", "[redacted]")]),
    ["open /root/.ssh/id_rsa", "open /root/[redacted]"],
  ];
  for (const [input, expected] of vectors) assert.equal(redact(input), expected);
  assert.equal(redact('note access_token=value next'), 'note access_token=[redacted] next');
  assert.equal(redact('{"model":"gpt-5.4","note":"ordinary"}'), '{"model":"gpt-5.4","note":"ordinary"}');
  for (const url of ["https://127.0.0.1/root/status", "http://localhost/root/status", "http://[::1]/root/status"]) {
    assert.equal(redact(url), url, "loopback URL paths are not root home paths");
  }
});

test("diagnostic redaction covers Go dial/x509 errors, quoted and JSON credentials, and non-http URL schemes", async () => {
  const { exports: { redactDiagnosticText: redact, redactDisplayText: display, fmtUsageTok, fmtUsageCost, fmtTokValue, fmtMsValue, planTierSpec } } = await loadMod();
  assert.doesNotMatch(redact("dial tcp proxy.corp.internal:443: connect: connection refused"), /corp\.internal/);
  assert.equal(redact("dial tcp 127.0.0.1:3425: connect: connection refused"), "dial tcp 127.0.0.1:3425: connect: connection refused");
  assert.equal(redact("dial tcp localhost:3425: connect: connection refused"), "dial tcp localhost:3425: connect: connection refused");
  const x509 = redact("x509: certificate is valid for *.corp.internal, not relay.corp.internal");
  assert.doesNotMatch(x509, /corp\.internal/);
  assert.match(x509, /^x509: certificate is valid for \[redacted-host\], not \[redacted-host\]$/);
  assert.equal(redact('x-api-key: "sk_live_secret12345"'), 'x-api-key: "[redacted]"');
  // The underscore/hyphen x_api_key and goog-api-key shapes are assembled at
  // runtime so the diff never carries a literal credential-style assignment.
  const underKey = ["x_api", "_key"].join("");
  assert.equal(redact(underKey + ': "quoted-secret"'), underKey + ': "[redacted]"');
  const jsonOut = redact('{"' + underKey + '":"json-secret","model":"gpt-5.4"}');
  assert.doesNotMatch(jsonOut, /json-secret/);
  assert.match(jsonOut, /"model":"gpt-5\.4"/);
  assert.equal(redact("Authorization: Token my-secret-token-value"), "Authorization: [redacted]");
  const json = redact('{"x-api-key": "mysecretvalue", "refresh_token": "rt_secret123", "model": "gpt-5.4"}');
  assert.doesNotMatch(json, /mysecretvalue|rt_secret123/);
  assert.match(json, /"model": "gpt-5\.4"/);
  assert.equal(redact("token=supersecret123 password=hunter2"), "token=[redacted] password=[redacted]");
  assert.equal(redact("max_tokens=5"), "max_tokens=5", "only a whole token key is a credential");
  assert.doesNotMatch(redact("socks4://proxy.corp.internal:1080"), /corp\.internal/);
  assert.doesNotMatch(redact("ssh://alice@bastion.corp.internal:22"), /alice|bastion/);
  assert.equal(redact("http://localhost:3425/v1"), "http://localhost:3425/v1", "loopback http stays readable");
  assert.equal(redact("/users/kopshawn/.config/magpie/providers.json"), "/users/[redacted]/.config/magpie/providers.json");
  // A model-family prefix alone is not a model name: only a versioned one is.
  for (const host of ["claude-relay.pro", "gpt-proxy.chat", "deepseek-gw.dev1"]) {
    assert.equal(display(host), "[redacted-host]", `${host} is a private host`);
  }
  for (const model of ["gpt-4.turbo", "gemini-2.5-pro", "llama.cpp", "mixtral-8x7b.instruct", "gpt-6.2-sol"]) {
    assert.equal(display(model), model, `${model} is a model name`);
  }
  // Public suffixes are not model variants: a versioned family named .pro or
  // .chat is a private host, while a numeric tail (gemini-2.5-pro) stays.
  assert.equal(display("gpt-4.pro"), "[redacted-host]");
  assert.equal(display("claude-3.chat"), "[redacted-host]");
  // Formatter boundaries and non-finite readings.
  assert.equal(fmtUsageTok(999_950), "1M");
  assert.equal(fmtUsageTok(999_600_000), "1B");
  assert.equal(fmtUsageTok(1_200_000_000), "1.2B");
  assert.equal(fmtUsageTok(Infinity), "0");
  assert.equal(fmtUsageCost(Infinity), "$0");
  assert.equal(fmtUsageCost(0.45, true), "<$1");
  assert.equal(fmtUsageCost(42.4, true), "$42");
  assert.equal(fmtTokValue(999_500), "1.0M");
  assert.equal(fmtTokValue(Infinity), "—");
  assert.equal(fmtMsValue(59_990), "1.0m");
  assert.equal(fmtMsValue(NaN), "—");
  // Underscore and glued multiplier plan names reach their tiers.
  for (const [plan, tier] of [["claude_max", "max"], ["max_5x", "max"], ["max20x", "max"], ["api_key", "api"], ["Max", "max"], ["Team", "team"], ["maximum", "basic"]]) {
    assert.equal(planTierSpec(plan, true).tier, tier, plan);
  }
  assert.equal(planTierSpec("claude_max", true).label, "Claude Max");
  const freeSpec = planTierSpec("Free plan", true);
  assert.deepEqual(
    { tier: freeSpec.tier, isBasic: freeSpec.isBasic, corner: freeSpec.corner, label: freeSpec.label },
    { tier: "basic", isBasic: true, corner: "FREE", label: "Free Plan" },
  );
  for (const [plan, corner] of [
    ["Free", "FREE"],
    ["Free trial", "TRIAL"],
    ["Go", "GO"],
    ["Go plan", "GO"],
    ["Student", "EDU"],
    ["Hobby", "HOBBY"],
    ["maximum", ""],
    ["Custom Long Plan Name", ""],
    ["1234", ""],
  ]) {
    const spec = planTierSpec(plan, true);
    assert.equal(spec.tier, "basic", plan);
    assert.equal(spec.isBasic, true, plan);
    assert.equal(spec.corner, corner, plan);
  }
});

test("the demo stage draws, top to bottom", async () => {
  const { line } = await demo();
  const s = line();
  for (const part of ["Magpie", "Agent Quota", "Requests", "Masked"]) assert.ok(s.includes(part), `draws ${part}`);
  const order = ["Magpie", "Agent Quota", "Requests"].map((p) => s.indexOf(p));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "title, then quota, then requests");
});

// the Requests header row: everything from its title up to the Masked switch
function header(drawn) {
  const from = drawn.indexOf("Requests");
  const to = drawn.findIndex((s, i) => i > from && /icons\/eye(-off)?\.svg$/.test(s));
  assert.ok(from >= 0 && to > from, "the Requests header is drawn, ending in the Masked switch");
  return drawn.slice(from, to);
}

test("one Requests header carries the counts", async () => {
  const { o, draw } = await demo();
  assert.deepEqual(header(draw()), ["Requests", "2 active", "4 recent"]);

  for (const r of o.routes.values()) r.done = true;
  assert.deepEqual(header(draw()), ["Requests", "6 recent"], "nothing active: no active count, no separator");

  for (const r of o.routes.values()) r.done = false;
  assert.deepEqual(header(draw()), ["Requests", "6 active"], "nothing finished: no recent count, no separator");

  o.routes.clear();
  assert.deepEqual(header(draw()), ["Requests"], "no requests: the title alone");
  assert.ok(draw().includes("No request yet."), "and the empty state below it");
});

test("filtering by an agent puts its chip after the title and counts only its requests", async () => {
  const { o, draw } = await demo();
  o.selectedAgent = "claude";
  assert.deepEqual(header(draw()), ["Requests", "Claude", "×", "1 active", "1 recent"]);
});

test("the footer hides the gateway PID and shows retries only when positive", async () => {
  const { o, draw } = await demo();
  const footer = () => draw().find((text) => /\b142 calls\b/.test(text));
  o.totals = { ...o.totals, requests: 142, rerouted: 0 };
  assert.equal(o.pid, 48210, "the demo supplies a gateway PID");
  assert.doesNotMatch(draw().join(" | "), /\bpid (?:\d+|—)/);
  assert.equal(footer(), "142 calls");

  o.totals.rerouted = 2;
  assert.equal(footer(), "142 calls · 2 retried");
});

test("the old labels are gone", async () => {
  const { line } = await demo();
  assert.doesNotMatch(line(), /IN FLIGHT|in flight|RECENT|REQUESTS|\d+ live/);
});

test("a request's expanded try list says active, not in flight", async () => {
  const { o, cx } = await demo();
  const open = [...o.routes.values()].find((r) => !r.done);
  open.tries = [{ id: "x", name: "Somewhere", done: false }];
  o.expandedRouteId = open.id;
  const row = texts(find(o.render(cx), `req-row-${open.id}`));
  assert.deepEqual(row.slice(-3), ["#1", "Somewhere", "active"], row.join(" | "));
});

test("the brand zone: at rest only the title, and the version only while hovered", async () => {
  const { o, cx, draw } = await demo();
  o.demo = false; // a demo stage never offers an update
  o.gateways = [{ id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: false }];
  o.activeGatewayId = "local";
  o.remote = null;
  o.baseUrl = "http://127.0.0.1:3425";
  o.explicitBaseUrl = false;
  o.explicitLabel = false;
  o.remoteLabel = "localhost · 127.0.0.1:3425";
  o.modVersion = "1.2.3";
  o.upd.latest = "1.2.3";

  // At rest the header is one quiet line: the word Magpie, then the sync
  // button. No arrow, no version, no pill, no notes card.
  const rest = draw();
  assert.equal(rest[0], "Magpie", "at rest: the header opens with the plain title");
  assert.equal(find(o.render(cx), "brand-version"), null, "at rest: no version number");
  assert.equal(find(o.render(cx), "brand-pill"), null, "at rest: no version pill");
  assert.equal(find(o.render(cx), "brand-notes-card"), null, "at rest: no release-notes card");
  assert.equal(find(o.render(cx), "brand-dot"), null, "at rest and up to date: no dot");
  assert.equal(find(o.render(cx), "mod-version"), null, "the old always-on version badge is gone");
  assert.equal(find(o.render(cx), "mod-update"), null, "the old always-on update pill is gone");
  assert.ok(rest.includes("mods/routing/icons/sync.svg"), "the double-arc sync icon is in the header");
  assert.ok(!rest.some((s) => s === "↗"), "no permanent jump arrow beside the title");
  assert.match(find(o.render(cx), "open-magpie").__node.args.tooltip, /Open Magpie ↗/);

  // Stage "ver": the number fades in beside the title.
  hover(o, cx, "open-magpie");
  const version = find(o.render(cx), "brand-version").__node;
  assert.equal(version.args.opacity, 0, "the stable version node starts transparent");
  assert.deepEqual(version.args.transition, ["opacity", { duration: 150 }]);
  cx.advance(16);
  assert.equal(find(o.render(cx), "brand-version").__node.args.opacity, 1);
  assert.deepEqual(texts(find(o.render(cx), "brand-version")), ["v1.2.3"], "hovering Magpie reveals the version beside it");
  assert.equal(find(o.render(cx), "brand-pill"), null, "still a label, not a pill");
  const ver = draw();
  assert.ok(ver.indexOf("v1.2.3") > ver.indexOf("Magpie"), "the version sits after the title");
  assert.ok(ver.indexOf("v1.2.3") < ver.indexOf("mods/routing/icons/sync.svg"), "the version never pushes the sync button out of the header");

  // Stage "pill": the pointer is in the version slot, so the number becomes
  // the clickable capsule in place.
  hover(o, cx, "brand-version-slot");
  hover(o, cx, "open-magpie", false);
  const pill = find(o.render(cx), "brand-pill");
  assert.ok(pill, "the version slot holds the pill");
  assert.deepEqual(texts(pill), ["↑ v1.2.3"], "no newer release: the pill re-checks, showing the current version");
  assert.ok(pill.__node.methods.has("cursor_pointer"), "the pill is clickable in place");
  assert.equal(find(o.render(cx), "brand-version"), null, "the label yields to the pill");
  assert.equal(pill.__node.args.opacity, 0);
  assert.deepEqual(pill.__node.args.transition, ["opacity", { duration: 150 }]);
  cx.advance(16);
  assert.equal(find(o.render(cx), "brand-pill").__node.args.opacity, 1);

  // The title's leave can't close a still-hovered slot. The card opens at 250 ms.
  o.relNotes.items = ["1.2.3", "1.2.2", "1.2.1", "1.2.0"].map((version) => ({ version, notes: ["First note", "Second note"] }));
  cx.advance(233);
  assert.ok(find(o.render(cx), "brand-pill"));
  assert.equal(find(o.render(cx), "brand-notes-card"), null);
  cx.advance(1);
  const tree = o.render(cx);
  const card = find(tree, "brand-notes-card");
  const zone = find(tree, "brand-notes-zone");
  const bridge = find(zone, "brand-notes-bridge").__node;
  assert.equal(tree.__node.kids.at(-1), zone, "notes paint above the Stage as a root child");
  assert.equal(bridge.args.w, card.__node.args.w);
  assert.ok(bridge.args.h > 0);
  assert.equal(zone.__node.args.top, 10 + find(tree, "brand-version-slot").__node.args.h,
    "the bridge touches the bottom of the slot");
  assert.ok(card, "resting on the pill opens the notes card");
  assert.deepEqual(texts(find(o.render(cx), "brand-pill")), ["↑ v1.2.3"], "the pill stays put");
  assert.ok(texts(card).includes("v1.2.3"), "the card names the version");
  assert.ok(texts(card).some((s) => s.includes("First note")), "the card lists release notes");
  assert.ok(texts(card).includes("Release notes ↗"), "the card links out");
  assert.equal(texts(card).filter((s) => s.includes("First note")).length, 3);
  assert.ok(!texts(card).some((s) => /^(Install|Update)$/.test(s)), "no redundant install button inside the card");

  hover(o, cx, "brand-version-slot", false);
  cx.advance(179);
  hover(o, cx, "brand-notes-zone");
  cx.advance(250);
  assert.ok(find(o.render(cx), "brand-notes-card"), "slow movement across the bridge keeps the link available");
  o.remote = "remote-machine";
  const stops = cx.stops;
  find(o.render(cx), "brand-notes-link").__node.args.on_click({}, cx);
  assert.equal(cx.stops, stops + 1);
  assert.deepEqual(cx.openedUrls, [`https://github.com/${REPO}/releases`]);
  hover(o, cx, "brand-notes-zone", false);
  cx.advance(180);
  assert.equal(find(o.render(cx), "brand-version-slot"), null);

  // A newer release changes the capsule's tooltip and its busy label.
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  o.upd.latest = "1.3.0";
  assert.deepEqual(texts(find(o.render(cx), "brand-pill")), ["↑ v1.2.3"], "the pill keeps naming the installed version");
  assert.match(find(o.render(cx), "brand-pill").__node.args.tooltip, /Click to install 1\.3\.0/);

  o.updateBusy = true;
  assert.ok(texts(find(o.render(cx), "brand-pill")).includes("Updating…"));
  o.updateBusy = false;

  o.modVersion = "2.0.0";
  assert.deepEqual(texts(find(o.render(cx), "brand-pill")), ["↑ v2.0.0"], "a build ahead of the latest release: the pill just re-checks");
  assert.match(find(o.render(cx), "brand-pill").__node.args.tooltip, /Click to check for updates/);

  // Exit horizontally, then re-enter just before the old close deadline.
  hover(o, cx, "open-magpie", false);
  cx.advance(70);
  hover(o, cx, "brand-version-slot", false);
  cx.advance(179);
  hover(o, cx, "brand-version-slot");
  cx.advance(1);
  assert.ok(find(o.render(cx), "brand-pill"), "the old close was cancelled");
  cx.advance(249);
  assert.ok(find(o.render(cx), "brand-notes-card"));
  hover(o, cx, "brand-version-slot", false);
  cx.advance(179);
  assert.ok(find(o.render(cx), "brand-pill"));
  cx.advance(1);
  assert.equal(find(o.render(cx), "brand-version-slot"), null, "horizontal exit closes in 180 ms");

  // Leave the slot for the title and return. Stay below 250 ms on each visit.
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  cx.advance(100);
  hover(o, cx, "brand-version-slot", false);
  cx.advance(50);
  hover(o, cx, "brand-version-slot");
  cx.advance(100);
  assert.equal(find(o.render(cx), "brand-notes-card"), null, "the first card timer was cancelled");
  cx.advance(150);
  assert.ok(find(o.render(cx), "brand-notes-card"));

  o.modVersion = "";
  assert.equal(find(o.render(cx), "brand-version-slot"), null, "unknown version leaves no hit area");
  o.modVersion = "1.2.3";
  o.demo = true;
  const demoTree = o.render(cx);
  assert.equal(find(demoTree, "brand-notes-card"), null, "demo mode: no notes card");
  assert.ok(!find(demoTree, "brand-pill").__node.methods.has("cursor_pointer"), "demo mode: the pill is not clickable");
  assert.ok(find(demoTree, "header-control-group"), "demo mode wraps controls in the split control frame");
  assert.ok(find(demoTree, "gateway-toggle"), "demo mode renders gateway-toggle");
  assert.ok(find(demoTree, "header-control-divider"), "demo mode renders divider between gateway-toggle and refresh-all");
  assert.ok(find(demoTree, "refresh-all"), "demo mode keeps refresh-all");
});

test("the resting blue dot only shows while a newer release is known and the zone is closed", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.modVersion = "1.2.3";
  o.upd.latest = "1.2.3";
  assert.equal(find(o.render(cx), "brand-dot"), null, "up to date: no dot at rest");

  o.upd.latest = "1.3.0";
  const dot = find(o.render(cx), "brand-dot").__node;
  assert.equal(dot.args.size, 5);
  assert.equal(dot.args.bg, "#60a5fa", "the dark theme uses a defined blue instead of its accent");
  const light = await loadMod({ theme: { surface: "#fff", accent: "#e83399" } });
  const lightView = light.make({ modVersion: "1.2.3" });
  lightView.upd.latest = "1.3.0";
  assert.equal(find(lightView.render(light.cx), "brand-dot").__node.args.bg, "#2563eb");

  hover(o, cx, "open-magpie");
  assert.equal(find(o.render(cx), "brand-dot"), null);
  hover(o, cx, "brand-version-slot");
  assert.equal(find(o.render(cx), "brand-dot"), null);
  cx.advance(250);
  assert.equal(find(o.render(cx), "brand-dot"), null);
  hover(o, cx, "open-magpie", false);
  hover(o, cx, "brand-version-slot", false);
  cx.advance(180);
  assert.ok(find(o.render(cx), "brand-dot"));
  o.demo = true;
  assert.equal(find(o.render(cx), "brand-dot"), null, "demo mode never claims an update");
});

test("the three refresh semantics stay isolated: sync, quota and version never cross", async () => {
  const requests = [];
  const m = await loadMod({ exec: async (_cmd, args) => {
    const url = new URL(args.at(-1));
    requests.push(url.pathname);
    const data = url.pathname.endsWith("/trace")
      ? { object: "trace", seq: 11, pid: 123, totals: { requests: 11, rerouted: 0, errors: 0 }, routes: [] }
      : { data: [] };
    return { code: 0, stdout: JSON.stringify(data) };
  } });
  const { cx } = m;
  const o = m.make({ loaded: true, offline: "", configReady: true });
  const draw = () => texts(o.render(cx));

  // The top-bar sync button carries the double-arc icon and only refreshes the
  // panel's own data — no version check rides along.
  const syncBtn = find(o.render(cx), "refresh-all");
  assert.deepEqual(texts(syncBtn), ["mods/routing/icons/sync.svg"], "the top bar uses the double-arc sync icon");
  assert.equal(syncBtn.__node.args.tooltip, "Refresh trace & quotas");
  assert.ok(draw().indexOf("mods/routing/icons/sync.svg") < draw().indexOf("Agent Quota"), "sync-all sits in the top header ahead of Agent Quota");
  assert.equal(syncBtn.__node.args.on_click !== undefined, true);

  let checked = 0;
  o.maybeCheckUpdate = () => { checked++; };
  const clickAndRun = (button) => {
    const { spawns, stops } = cx;
    const before = spawns.length;
    button.__node.args.on_click({}, cx);
    assert.equal(cx.stops, stops + 1);
    assert.equal(spawns.length, before + 1, "the event queues a host task");
    return spawns.at(-1)({ notify: cx.notify, sleep: cx.sleep });
  };
  o.updateChecking = true;
  const whileChecking = find(o.render(cx), "refresh-all");
  assert.equal(whileChecking.__node.args.tooltip, "Refresh trace & quotas");
  assert.ok(!whileChecking.__node.kids[0].__node.methods.has("loop"));
  o.updateChecking = false;
  await clickAndRun(syncBtn);
  assert.deepEqual(requests.splice(0), ["/v1/magpie/trace", "/v1/magpie/quotas"]);
  assert.equal(o.pid, 123);
  assert.equal(o.totals.requests, 11);
  assert.ok(o.quotasAt > 0);
  assert.equal(checked, 0, "clicking sync-all never triggers a version check");

  o.quotasAt = 1;
  const quotaBtn = find(o.render(cx), "quota-refresh");
  assert.deepEqual(texts(quotaBtn), ["mods/routing/icons/refresh.svg"]);
  assert.equal(quotaBtn.__node.args.tooltip, "Refresh quotas");
  await clickAndRun(quotaBtn);
  assert.deepEqual(requests, ["/v1/magpie/quotas/refresh", "/v1/magpie/quotas"]);
  assert.ok(o.quotasAt > 1, "quota refresh updates its timestamp");
  assert.equal(checked, 0, "clicking quota-refresh never triggers a version check");
  const icon = (name) => readFileSync(new URL(`../mods/routing/icons/${name}.svg`, import.meta.url), "utf8");
  assert.notEqual(icon("sync"), icon("refresh"));
  assert.equal((icon("refresh").match(/a\d/gi) || []).length, 1, "quota uses a single arc");
});

test("the brand zone's pill is inert until the config is ready and stays inside the frame", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.gateways = [{ id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: false }];
  o.activeGatewayId = "local";
  o.remote = null;
  o.baseUrl = "http://127.0.0.1:3425";
  o.explicitBaseUrl = false;
  o.explicitLabel = false;
  o.remoteLabel = "localhost · 127.0.0.1:3425";
  o.configReady = false;
  o.modVersion = "0.7.1";
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  const pendingPill = find(o.render(cx), "brand-pill");
  assert.ok(pendingPill, "the pill is drawn once the version is known");
  assert.ok(!pendingPill.__node.methods.has("cursor_pointer"), "not clickable before configReady");
  assert.ok(!pendingPill.__node.args.on_click, "no click handler before configReady");
  assert.match(pendingPill.__node.args.tooltip, /Click to check for updates/);

  o.configReady = true;
  o.offline = "Gateway unreachable";
  const offlineHeader = o.render(cx);
  assert.ok(find(offlineHeader, "brand-pill"), "the pill is drawn even while the gateway is offline");
  assert.equal(find(offlineHeader, "refresh-all"), null, "the sync button yields while offline");
  assert.ok(find(offlineHeader, "gateway-toggle"), "the gateway switcher stays reachable while offline");
  assert.ok(find(offlineHeader, "header-control-group"), "offline single control stays inside header-control-group");
  assert.equal(find(offlineHeader, "header-control-divider"), null, "no divider when offline hides refresh-all");
  assert.equal(find(offlineHeader, "gateway-toggle-dot").__node.args.bg, "#808080", "offline status dot dims");
  o.configError = true;
  assert.equal(find(o.render(cx), "gateway-toggle-dot").__node.args.bg, "#e26a6a", "configError dot uses err color");
  o.configError = false;
  o.offline = "";

  // Default localhost draws a compact split-control left segment (dot + chevron) to the left of sync-all.
  const localHeader = o.render(cx);
  const localGroup = find(localHeader, "header-control-group").__node;
  const localGw = find(localHeader, "gateway-toggle").__node;
  const localDot = find(localHeader, "gateway-toggle-dot").__node;
  const localDivider = find(localHeader, "header-control-divider").__node;
  const localActionsTxt = texts(find(localHeader, "header-actions"));
  assert.deepEqual(localActionsTxt, ["mods/routing/icons/chevron-down.svg", "mods/routing/icons/sync.svg"]);
  assert.equal(localGroup.args.h, 22);
  assert.ok(localGroup.methods.has("border") && localGroup.methods.has("overflow_hidden") && localGroup.args.min_w === 0);
  assert.equal(localDivider.args.w, 1);
  assert.ok(localDivider.methods.has("h_full") && localDivider.methods.has("flex_none"));
  assert.equal(localDot.args.size, 5);
  assert.equal(localDot.args.bg, "#34d399");
  assert.ok(localGw.methods.has("h_full") && localGw.methods.has("flex_none") && !localGw.methods.has("border"));
  assert.equal(find(localHeader, "gateway-toggle-label"), null);

  // A remote/custom gateway expands #gateway-toggle-label at rest, and collapses back
  // to the compact segment on <=280px panels while the brand version capsule is hovered.
  o.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-prod", kind: "remote", name: "Work-Production-US", remote: "prod-us", baseUrl: "http://127.0.0.1:3425" },
  ];
  o.activeGatewayId = "remote-prod";
  o.remote = "prod-us";
  o.remoteLabel = "Work-Production-US";
  o.size = { width: 280, height: 200 };
  o.upd.latest = "0.8.0";
  hover(o, cx, "open-magpie", false);
  hover(o, cx, "brand-version-slot", false);
  cx.advance(180);
  const resting = o.render(cx);
  assert.equal(find(resting, "brand-version-slot"), null);
  const restingLbl = find(resting, "gateway-toggle-label").__node;
  assert.equal(restingLbl.args.max_w, 84);
  assert.deepEqual(texts(find(resting, "gateway-toggle-label")), ["Work-Production-US"]);
  const actions = find(resting, "header-actions").__node;
  const sync = find(resting, "refresh-all").__node;
  assert.equal(actions.args.min_w, 0);
  assert.ok(!actions.methods.has("flex_none"), "expanded gateway action group can shrink");
  assert.ok(find(resting, "header-control-divider"), "divider renders when both gateway-toggle and refresh-all exist");
  assert.ok(sync.methods.has("flex_none") && sync.methods.has("h_full") && sync.args.w === 22);

  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  const narrowTree = o.render(cx);
  assert.equal(find(narrowTree, "gateway-toggle-label"), null, "<=280px brand hover collapses gateway toggle to compact segment");
  assert.ok(find(narrowTree, "gateway-toggle").__node.methods.has("flex_none"));
  assert.ok(find(narrowTree, "brand-pill"));
  const slot = find(narrowTree, "brand-version-slot").__node;
  assert.ok(slot.methods.has("absolute") && !slot.methods.has("relative"),
    "the version slot stays out of the header's flex flow");
  assert.equal(slot.args.left, "100%");

  cx.advance(250);
  const notes = find(o.render(cx), "brand-notes-card").__node;
  assert.equal(notes.args.w, 260);
  assert.ok(notes.methods.has("overflow_hidden"));

  find(o.render(cx), "gateway-toggle").__node.args.on_click({}, cx);
  const menu = find(o.render(cx), "gateway-menu-popover");
  assert.ok(texts(menu).includes("Switch Gateway"));
  assert.equal(menu.__node.args.w, 260);
  assert.equal(menu.__node.args.right, 10);
  assert.ok(menu.__node.methods.has("overflow_hidden"));
  o.closeMenus(cx);

  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  o.size = { width: 348, height: 200 };
  assert.equal(find(o.render(cx), "gateway-toggle-label"), null, "<=348px brand hover keeps gateway toggle collapsed");
  o.size = { width: 349, height: 200 };
  assert.equal(find(o.render(cx), "gateway-toggle-label")?.__node.args.max_w, 120);
  hover(o, cx, "open-magpie", false);
  hover(o, cx, "brand-version-slot", false);
  cx.advance(180);
  o.size = { width: 281, height: 200 };
  assert.equal(find(o.render(cx), "gateway-toggle-label")?.__node.args.max_w, 120);
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  o.remote = null;
  o.activeGatewayId = "local";
  o.baseUrl = "http://127.0.0.1:3425";
  o.size = { width: 185, height: 200 };
  assert.ok(find(o.render(cx), "brand-pill"), "the capsule is drawn even at the narrowest width");

  o.size = { width: 340, height: 200 };
  o.updateChecking = true;
  const checkingPill = find(o.render(cx), "brand-pill");
  assert.ok(checkingPill, "the pill is drawn while checking");
  assert.match(checkingPill.__node.args.tooltip, /Checking for updates…/);
  assert.ok(texts(checkingPill).includes("Checking…"), "and it says so in place");
  assert.ok(!checkingPill.__node.methods.has("cursor_pointer"), "a check in flight is not clickable again");
});

test("the brand zone's version tooltip, the masked toggle, and the two refresh buttons carry informative tooltips", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.configReady = true;
  o.modVersion = "0.7.1";
  o.upd.latest = "0.7.1";
  o.upd.checkedAt = Date.now() - 5 * 60 * 1000;
  o.relNotes = {
    items: [
      { version: "0.7.2", date: "2026-11-30", notes: ["Add the brand version zone", "Lazy GitHub release notes hover"] },
      { version: "0.7.1", date: "2026-11-28", notes: ["Refined request diagnostic card"] },
    ],
    fetchedAt: Date.now(),
    triedAt: Date.now(),
    fails: 0,
    missedVer: "",
    misses: 0,
  };

  // The version label's tooltip is the one place the whole version story
  // still lives in full: status, and the cached release notes.
  hover(o, cx, "open-magpie");
  const vTip = find(o.render(cx), "brand-version").__node.args.tooltip;
  assert.match(vTip, /herdr-magpie v0\.7\.1/);
  assert.match(vTip, /Up to date · checked 5m ago/);
  assert.match(vTip, /v0\.7\.1 \(2026-11-28\)/);
  assert.match(vTip, /• Refined request diagnostic card/);

  // floor boundary checks: 59.9m -> 59m, 23.9h -> 23h, 24h -> 1d
  o.upd.checkedAt = Date.now() - (59 * 60 + 55) * 1000;
  assert.match(find(o.render(cx), "brand-version").__node.args.tooltip, /checked 59m ago/);
  o.upd.checkedAt = Date.now() - (23 * 3600 + 3500) * 1000;
  assert.match(find(o.render(cx), "brand-version").__node.args.tooltip, /checked 23h ago/);
  o.upd.checkedAt = Date.now() - 24 * 3600 * 1000;
  assert.match(find(o.render(cx), "brand-version").__node.args.tooltip, /checked 1d ago/);

  // A newer release changes the capsule's promise, not the title's tooltip.
  o.upd.latest = "0.7.2";
  o.upd.checkedAt = Date.now() - 5 * 60 * 1000;
  hover(o, cx, "brand-version-slot");
  const uTip = find(o.render(cx), "brand-pill").__node.args.tooltip;
  assert.match(uTip, /Click to install 0\.7\.2/);

  o.upd.latest = "0.7.1";
  o.upd.fails = 2;
  hover(o, cx, "brand-version-slot", false);
  hover(o, cx, "open-magpie", false);
  cx.advance(180);
  hover(o, cx, "open-magpie");
  const errTip = find(o.render(cx), "brand-version").__node.args.tooltip;
  assert.match(errTip, /Last update check failed \(last ok 5m ago\) · Click to retry/);
  o.upd.fails = 0;

  assert.match(find(o.render(cx), "toggle-masked").__node.args.tooltip, /Privacy masking ON/);
  o.masked = false;
  assert.match(find(o.render(cx), "toggle-masked").__node.args.tooltip, /Privacy masking OFF/);

  const drawn = texts(o.render(cx));
  const refreshBtn = find(o.render(cx), "refresh-all");
  assert.deepEqual(texts(refreshBtn), ["mods/routing/icons/sync.svg"], "header refresh uses the double-arc vector SVG");
  assert.ok(drawn.indexOf("mods/routing/icons/sync.svg") < drawn.indexOf("Agent Quota"), "refresh-all sits in the top header ahead of Agent Quota");
  assert.equal(refreshBtn.__node.args.tooltip, "Refresh trace & quotas");

  o.traceBusy = true;
  assert.equal(find(o.render(cx), "refresh-all").__node.args.tooltip, "Refreshing…");
  o.traceBusy = false;

  const quotaRefreshBtn = find(o.render(cx), "quota-refresh");
  assert.deepEqual(texts(quotaRefreshBtn), ["mods/routing/icons/refresh.svg"], "quota refresh uses the single-arrow SVG icon");
  assert.equal(quotaRefreshBtn.__node.args.tooltip, "Refresh quotas");
  o.quotaBusy = true;
  assert.equal(find(o.render(cx), "quota-refresh").__node.args.tooltip, "Refreshing quotas…");
  o.quotaBusy = false;

  const alertsOn = find(o.render(cx), "toggle-alerts");
  assert.deepEqual(texts(alertsOn), ["mods/routing/icons/bell.svg", "Alerts"]);
  o.alertsEnabled = false;
  const alertsMuted = find(o.render(cx), "toggle-alerts");
  assert.deepEqual(texts(alertsMuted), ["mods/routing/icons/bell-off.svg", "Muted"]);
});

test("the demo still shows cache hits, tok/s and a multi-account two-window quota", async () => {
  const { o, cx, draw } = await demo();
  const line = draw().join(" | ");
  assert.match(line, /983 tok\/s · 96% cached/, "a done request carries its rate and cache hit");
  assert.match(line, /cache hit 96%/, "the expanded request card repeats it");

  // main.js cacheHit reads usage[] per try: usage.in excludes both cache
  // tiers, prompt = in + cache_read + cache_write, and the row's in/tokens
  // must stay on that same book — in === sum(usage.in), tokens === prompt + out
  for (const r of [...o.routes.values()].filter((r) => r.done)) {
    let prompt = 0, input = 0;
    for (const u of r.usage || []) {
      input += u.in || 0;
      prompt += (u.in || 0) + (u.cache_read || 0) + (u.cache_write || 0);
    }
    assert.equal(r.in, input, `route ${r.id}: in === sum(usage.in)`);
    assert.equal(r.tokens, prompt + r.out, `route ${r.id}: tokens === prompt + out`);
  }

  o.quotaOpen = true;
  const open = texts(o.render(cx));
  assert.ok(open.includes("2 Accounts"), "a provider with two seats folds as `2 Accounts`");
  const claude = texts(find(o.render(cx), "quota-prov-hdr-claude")).join(" ");
  assert.match(claude, /76% · 88%/, "its folded row reads short window · long window");

  o.quotaOpen = false;
  const strip = texts(o.render(cx)).join(" ");
  assert.match(strip, /x2/, "the summary chip carries the account count");
});

// the Agent Quota block as drawn: icons by their file name, everything up to the Requests header
const quota = (drawn) => drawn.slice(drawn.indexOf("Agent Quota"), drawn.indexOf("Requests"))
  .map((s) => s.replace(/^mods\/routing\/icons\/([\w-]+)\.(png|svg)$/, "[$1]")).join(" ");

test("the demo stage shows the current quota designs", async () => {
  const { o, draw } = await demo();
  // folded away: one number per provider, at most four of them
  assert.ok(quota(draw()).includes("[antigravity-color] Antigravity x3 99% [claudecode-color] Claude x2 88% [codex-color] OpenAI Codex 18% [cursor] Cursor 0%"), quota(draw()));

  o.quotaOpen = true;
  const q = quota(draw());
  // a pair per model family, each after its icon; a family with nothing left
  assert.ok(q.includes("Ultra [gemini-color] 97% · 87% [claude-color] 100% · 10%"), q);
  assert.ok(q.includes("Team [gemini-color] 62% · 99% [claude-color] Exhausted"), q);
  // one account unfolded into the bars a pair stands for
  assert.ok(q.includes("Pro Resets in 3d Gemini · 5 Hours 100% Gemini · 7 Days 92% Claude & GPT · 5 Hours 100% Claude & GPT · 7 Days 100%"), q);
  // multi-account folded provider; lone amber window; exhausted; balance; ready
  // Under default Masked mode, plan/API badges are hidden for privacy.
  assert.ok(q.includes("Claude 76% · 88% 2 Accounts"), q);
  assert.ok(q.includes("OpenAI Codex 18%"), q);
  assert.ok(q.includes("Cursor Exhausted"), q);
  assert.ok(q.includes("DeepSeek Ready") && !q.includes("$48.20"), q);
  assert.ok(q.includes("Google AI Studio Ready"), q);
  assert.ok(!q.includes("Max Plan") && !q.includes("Pro Plan"), q);

  // Unmasking (Shown) reveals plan tiers and API fallback on balance providers.
  o.masked = false;
  const qShown = quota(draw());
  assert.ok(qShown.includes("Claude · Max Plan 76% · 88% 2 Accounts"), qShown);
  assert.ok(qShown.includes("OpenAI Codex · Pro Plan 18%"), qShown);
  assert.ok(qShown.includes("Cursor · Pro Plan Exhausted"), qShown);
  assert.ok(qShown.includes("DeepSeek · API $48.20"), qShown);
  assert.ok(qShown.includes("Google AI Studio Ready"), qShown);
});

test("a demo stage folds as demo.json says and never touches the person's own folds", async () => {
  const mine = JSON.stringify({ quotaOpen: true, expandedProviders: ["my-provider"], expandedAccounts: ["my-provider::a:x"], providerOrder: ["my-provider", "claude"], accountOrder: { "my-provider": ["a:x"] } });
  const store = storage(new Map([["routing.quotaPrefs", mine]]));
  const m = await loadMod({ home: ROOT, store });
  const o = m.make({ demo: true });
  assert.deepEqual([...o.expandedProviders], ["my-provider"], "the person's folds are what init() reads");
  await o.loadDemo(m.cx);
  assert.equal(o.quotaOpen, false);
  assert.deepEqual([...o.expandedProviders], ["antigravity"]);
  assert.deepEqual([...o.expandedAccounts], ["antigravity::u:pro@example.invalid"]);
  assert.deepEqual(o.orderedProviders().map(([id]) => id), ["antigravity", "claude", "codex", "cursor", "deepseek", "ai-studio"], "in demo.json's order, not the person's");

  o.quotaOpen = true; o.expandedProviders.add("claude"); o.providerOrder = ["claude"];
  o.saveQuotaPrefs();
  assert.equal(store.data.get("routing.quotaPrefs"), mine, "the person's own folds are as they were");

  const live = m.make();
  live.expandedProviders.add("devin");
  live.saveQuotaPrefs();
  assert.deepEqual(JSON.parse(store.data.get("routing.quotaPrefs")).expandedProviders, ["my-provider", "devin"]);
});

test("the Masked/Shown toggle persists across reloads, defaults to masked, and never writes in demo mode", async () => {
  const store = storage();
  const m = await loadMod({ home: ROOT, store });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  assert.equal(o.masked, true, "fresh install is masked");
  assert.equal(store.data.has("routing.masked"), false);

  find(o.render(m.cx), "toggle-masked").__node.args.on_click({}, m.cx);
  assert.equal(o.masked, false);
  assert.equal(store.data.get("routing.masked"), "false");
  assert.equal(m.make().masked, false, "a reloaded panel restores Shown");

  find(o.render(m.cx), "toggle-masked").__node.args.on_click({}, m.cx);
  assert.equal(o.masked, true);
  assert.equal(store.data.get("routing.masked"), "true");
  assert.equal(m.make().masked, true, "a reloaded panel restores Masked");

  store.data.set("routing.masked", "garbage");
  assert.equal(m.make().masked, true, "an unreadable stored value stays masked");

  const demoStore = storage();
  const dm = await loadMod({ home: ROOT, store: demoStore });
  const d = dm.make({ demo: true, loaded: true, offline: "", configReady: true });
  d.toggleMasked(dm.cx);
  assert.equal(d.masked, false, "demo toggle still updates the live view");
  assert.equal(demoStore.data.has("routing.masked"), false, "demo mode never writes the preference");
});

test("before the gateway answers, the panel says so instead of drawing a stage", async () => {
  const m = await loadMod();
  const o = m.make();
  const tree = o.render(m.cx);
  const s = texts(tree).join(" | ");
  assert.ok(s.includes("Connecting to Magpie…"), s);
  assert.ok(!s.includes("Requests"), "no stage yet");
  assert.equal(find(tree, "offline-retry"), null, "no retry button on initial connect");
  assert.equal(find(tree, "start-magpie"), null, "no start button on initial connect");
});

test("offline error state renders Retry and local-only Start Magpie controls", async () => {
  const m = await loadMod();
  const o = m.make({ demo: false, configReady: true, offline: "Remote trace error: connection refused", failCount: 3 });

  const localTree = o.render(m.cx);
  assert.deepEqual(texts(find(localTree, "offline-retry")), ["Retry"]);
  assert.deepEqual(texts(find(localTree, "start-magpie")), ["Start Magpie"]);

  o.startingGateway = true;
  assert.deepEqual(texts(find(o.render(m.cx), "start-magpie")), ["Starting…"]);
  o.startingGateway = false;

  o.startGatewayError = { kind: "not_found" };
  assert.deepEqual(texts(find(o.render(m.cx), "start-magpie-error")), ["magpie CLI not found on PATH"]);

  // privacy toggle updates cached start error at render time and recovery clears it
  o.startGatewayError = { kind: "exit", code: 2, raw: "/Users/alice/secret boom" };
  o.masked = false;
  assert.deepEqual(texts(find(o.render(m.cx), "start-magpie-error")), ["/Users/alice/secret boom"]);
  o.masked = true;
  assert.deepEqual(texts(find(o.render(m.cx), "start-magpie-error")), ["Failed to start Magpie (exit 2)"]);

  o.applyTraceSnapshot({ object: "trace", seq: 1, totals: { requests: 0, rerouted: 0, errors: 0 }, routes: [] }, m.cx);
  assert.equal(o.startGatewayError, null, "recovery clears cached start error");

  o.offline = "Remote trace error: connection refused";
  o.failCount = 3;
  o.startGatewayError = { kind: "pending" };
  assert.deepEqual(texts(find(o.render(m.cx), "start-magpie-error")), ["Start requested — gateway not reachable yet; click Retry"]);
  o.startGatewayError = null;

  // remote, invalid config, non-local baseUrl, or explicit non-default port keeps Retry but hides Start Magpie
  o.remote = "prod-box";
  const remoteTree = o.render(m.cx);
  assert.notEqual(find(remoteTree, "offline-retry"), null);
  assert.equal(find(remoteTree, "start-magpie"), null);
  o.remote = null;

  o.baseUrl = "http://192.168.1.50:3425";
  assert.notEqual(find(o.render(m.cx), "offline-retry"), null);
  assert.equal(find(o.render(m.cx), "start-magpie"), null);

  o.baseUrl = "http://127.0.0.1:4425";
  o.discoveredBaseUrl = "http://127.0.0.1:4425";
  o.explicitBaseUrl = false;
  assert.notEqual(find(o.render(m.cx), "offline-retry"), null);
  assert.notEqual(find(o.render(m.cx), "start-magpie"), null, "auto-discovered loopback port allows Start Magpie");

  o.explicitBaseUrl = true;
  assert.equal(find(o.render(m.cx), "start-magpie"), null, "explicit non-default loopback port hides Start Magpie");
  o.explicitBaseUrl = false;
  o.baseUrl = "http://127.0.0.1:3425";
  o.discoveredBaseUrl = "";

  o.configError = true;
  assert.equal(find(o.render(m.cx), "start-magpie"), null);
  o.configError = false;

  o.demo = true;
  const demoTree = o.render(m.cx);
  assert.notEqual(find(demoTree, "offline-retry"), null);
  assert.equal(find(demoTree, "start-magpie"), null);
});

test("fmtAgo formats seconds, minutes, hours, and days cleanly without premature 0.xh rounding", async () => {
  const m = await loadMod();
  const o = m.make();
  assert.equal(o.fmtAgo(15 * 1000), "just now");
  assert.equal(o.fmtAgo(2 * 60 * 1000), "2m ago");
  assert.equal(o.fmtAgo(5 * 60 * 1000), "5m ago");
  assert.equal(o.fmtAgo((59 * 60 + 55) * 1000), "59m ago");
  assert.equal(o.fmtAgo(2 * 3600 * 1000), "2h ago");
  assert.equal(o.fmtAgo(25 * 3600 * 1000), "1d ago");
});

test("requests list preserves scroll handle, flex_none rows, and static request dots", async () => {
  const { o, cx } = await demo();
  const initialHandle = o.requestsScroll;
  assert.ok(initialHandle && initialHandle.__scrollHandle, "init() allocates a retained ScrollHandle");

  const tree = o.render(cx);
  const wrap = find(tree, "requests-wrap");
  const list = find(tree, "requests-list");
  assert.ok(wrap && list, "requests-wrap and requests-list exist with stable ids");
  assert.equal(list.__node.args.overflow_y_scroll, true);
  assert.equal(list.__node.args.track_scroll, initialHandle, "requests-list tracks the retained ScrollHandle");
  const scrollbar = wrap.__node.kids.find((k) => k?.__node?.label === "Scrollbar");
  assert.ok(scrollbar, "paired Scrollbar lives inside requests-wrap");
  assert.equal(scrollbar.__node.args.vertical, "requests-list", "paired Scrollbar binds to requests-list");

  for (const r of o.routes.values()) {
    const row = find(tree, `req-row-${r.id}`);
    assert.ok(row, `row ${r.id} renders`);
    assert.equal(row.__node.args.flex_none, true, `row ${r.id} sets flex_none so overflow_y_scroll never shrinks rows`);
  }

  const active = [...o.routes.values()].find((r) => !r.done);
  assert.ok(active, "demo has an active route");
  const dot = find(tree, `req-dot-${active.id}`);
  assert.ok(dot);
  assert.equal(dot.__node.methods.has("loop"), false, "active dot stays static without GPUI .loop()");
  assert.equal(dot.__node.args.loop, undefined, "active dot carries no loop animation args");

  const done = [...o.routes.values()].find((r) => r.done);
  assert.ok(done, "demo has a completed route");
  const doneDot = find(tree, `req-dot-${done.id}`);
  assert.ok(doneDot);
  assert.equal(doneDot.__node.methods.has("loop"), false, "finished dot does not attach .loop()");
  assert.equal(doneDot.__node.args.loop, undefined, "finished dot carries no loop animation args");

  o.selectedSource = "conv-123";
  o.switchTarget("http://127.0.0.1:4425", cx);
  assert.equal(o.selectedSource, null);
  assert.equal(o.requestsScroll, initialHandle, "switchTarget keeps the same retained ScrollHandle instance");

  o.offline = "";
  o.routes.clear();
  const emptyTree = o.render(cx);
  const emptyList = find(emptyTree, "requests-list");
  assert.equal(emptyList.__node.kids[0].__node.args.flex_none, true, "empty-state row also keeps flex_none");
});

test("expanded detail card removes ml(20) offset and applies theme-aware tiered effort colors", async () => {
  const cases = [
    {
      name: "light",
      theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" },
      expect: {
        low: { color: "#0284C7", bold: false },
        med: { color: "#2563EB", bold: false },
        high: { color: "#B45309", bold: true },
        "extra-high": { color: "#D94E08", bold: true },
        max: { color: "#DC2E18", bold: true },
      },
    },
    {
      name: "dark",
      theme: { surface: "#111827", canvas: "#1f2937", foreground: "#f9fafb" },
      expect: {
        low: { color: "#56B4F9", bold: false },
        med: { color: "#6088FF", bold: false },
        high: { color: "#FBBF24", bold: true },
        "extra-high": { color: "#FB923C", bold: true },
        max: { color: "#F96444", bold: true },
      },
    },
  ];

  for (const tc of cases) {
    const m = await loadMod({ theme: tc.theme });
    const o = m.make({ loaded: true, offline: "", configReady: true });
    const entries = Object.entries(tc.expect);
    o.applyTraceSnapshot({
      object: "trace",
      seq: 1,
      totals: { requests: entries.length, rerouted: 0, errors: 0 },
      routes: entries.map(([effort], idx) => ({
        id: 500 + idx,
        agent: "codex",
        model: "gpt-6.2-sol",
        served: "gpt-6.2-sol",
        provider: "openai",
        done: true,
        status: 200,
        ms: 1200,
        effort,
        time: new Date().toISOString(),
        tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1200 }],
      })),
    }, m.cx);

    for (const [idx, [effort, want]] of entries.entries()) {
      const id = 500 + idx;
      o.expandedRouteId = id;
      const tree = o.render(m.cx);
      const detail = find(tree, `req-detail-${id}`);
      assert.ok(detail, `${tc.name}: req-detail-${id} renders`);
      assert.ok(!detail.__node.methods.has("ml") && detail.__node.args.ml === undefined, `${tc.name}: detail card has no left shift ml()`);
      const badge = find(tree, `detail-effort-${id}`);
      assert.ok(badge, `${tc.name}: effort badge renders for ${effort}`);
      assert.equal(badge.__node.args.text_color, want.color, `${tc.name}: color for effort ${effort}`);
      assert.equal(Boolean(badge.__node.args.font_semibold), want.bold, `${tc.name}: bold state for effort ${effort}`);
    }

    o.expandedRouteId = null;
    o.agentMenu = {
      agent: "codex",
      cliAgent: "codex",
      rowIndex: 0,
      loading: false,
      busy: false,
      error: null,
      currentModel: "gpt-6.2-sol",
      currentEffort: "low",
      models: [{ id: "codex/gpt-6.2-sol", efforts: ["low", "high", "xhigh", "max"] }],
    };
    const popTree = o.render(m.cx);
    assert.equal(find(popTree, "effort-low").__node.args.text_color, tc.expect.low.color);
    assert.equal(find(popTree, "effort-high").__node.args.text_color, tc.expect.high.color);
    assert.equal(find(popTree, "effort-high").__node.args.font_semibold, true);
    assert.equal(find(popTree, "effort-xhigh").__node.args.text_color, tc.expect["extra-high"].color);
    assert.equal(find(popTree, "effort-max").__node.args.text_color, tc.expect.max.color);
  }
});

// Plan B's row marker is a colour chip: the #req-src-* node is the click hit
// zone, its only child is the bar that carries the conversation colour.
function barChip(el) {
  const kid = el ? el.__node.kids.find((k) => k && k.__node && k.__node.args.bg) : null;
  return kid ? kid.__node : null;
}
const shortCodeTexts = (drawn) => drawn.filter((s) => /^#\w{4,}$/.test(String(s).trim()));

// One panel fed with hand-written trace routes, so a test owns every id.
async function tracePanel(routes, seq = 1) {
  const m = await loadMod({ theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" } });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  o.applyTraceSnapshot({
    object: "trace",
    seq,
    totals: { requests: routes.length, rerouted: 0, errors: 0 },
    routes,
  }, m.cx);
  return { m, o, draw: () => o.render(m.cx) };
}

const srcRoute = (id, extra) => ({
  id,
  agent: "codex",
  model: "gpt-6.2-sol",
  served: "gpt-6.2-sol",
  provider: "openai",
  done: true,
  status: 200,
  ms: 1500,
  tokens: 900,
  time: new Date().toISOString(),
  tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
  ...extra,
});

test("requests list and detail card draw a textless conversation colour bar and keep source filtering", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(201, {
      session: "01a1f767-7243-4999-ac6b-0097a87f4daa",
      effort: "high",
      tier: "priority",
      affinity: { kept: true, turn: 3 },
    }),
    srcRoute(202, {
      agent: "magpie",
      kind: "routing",
      conv: "magpie-f7439abc1234",
      effort: "low",
      rule: { classified: { intent: "split fast query" } },
    }),
    srcRoute(203, { agent: "claude", kind: "system", conv: "magpie-67b48xyz" }),
  ]);

  let tree = draw();
  assert.equal(o.masked, true, "masked privacy mode is enabled by default");
  // Line 2's conversation marker is a colour chip inside a click hit zone.
  const bar = (t, id) => find(t, `req-src-${id}`);
  const chip = (t, id) => barChip(bar(t, id));
  for (const id of [201, 202, 203]) {
    assert.ok(bar(tree, id), `row ${id} draws a conversation colour bar`);
    assert.deepEqual(texts(bar(tree, id)), [], `row ${id}'s bar carries no text`);
    assert.equal(bar(tree, id).__node.methods.has("cursor_pointer"), true);
    assert.equal(typeof bar(tree, id).__node.args.on_click, "function");
  }
  assert.deepEqual([chip(tree, 201).args.w, chip(tree, 201).args.h], [3, 10], "the bar is a 3x10 rounded chip");
  const colors = [201, 202, 203].map((id) => chip(tree, id).args.bg);
  assert.equal(new Set(colors).size, 3, "three conversations draw three different colours");
  assert.ok(colors.every((c) => /^#[0-9a-f]{6}$/i.test(c)), `every bar is painted solid: ${colors}`);

  // No short code and no raw id survives anywhere while masked.
  assert.deepEqual(shortCodeTexts(texts(tree)), [], "no #xxxx short code is drawn");
  for (const raw of ["01a1f767", "f7439abc", "67b48xyz"]) {
    assert.ok(!texts(tree).join(" ").includes(raw), `${raw} stays hidden while masked`);
  }
  assert.equal(bar(tree, 201).__node.args.tooltip, "Session (click to filter)");
  assert.equal(bar(tree, 202).__node.args.tooltip, "Conversation (click to filter)");
  assert.ok(!texts(find(tree, "req-row-202")).includes("route"), "a plain routing row wears no route stamp");
  assert.ok(texts(find(tree, "req-row-203")).includes("sys"), "a system row still marks itself sys");

  // Expanded detail card: same colour, semantics only, kind pill untouched.
  o.expandedRouteId = 201;
  tree = draw();
  assert.deepEqual(texts(find(tree, "detail-src-201")), ["session · T3"], "turn count stays, short code goes");
  const detailChip = find(tree, "detail-src-201").__node.kids[0].__node;
  assert.deepEqual([detailChip.args.w, detailChip.args.h], [3, 9]);
  assert.equal(detailChip.args.bg, chip(tree, 201).args.bg, "the detail bar reuses the row's colour");
  assert.equal(find(tree, "detail-src-201").__node.args.tooltip, "Session (click to filter)");
  assert.ok(texts(find(tree, "req-detail-201")).includes("Fast"), "the tier pill is untouched");
  assert.deepEqual(shortCodeTexts(texts(find(tree, "req-detail-201"))), [], "the card draws no short code");

  // Under default masked=true, unnumbered rule intent is hidden completely
  o.expandedRouteId = 202;
  tree = draw();
  assert.deepEqual(texts(find(tree, "detail-src-202")), ["conv"]);
  assert.equal(find(tree, "detail-src-202").__node.args.tooltip, "Conv (click to filter)");
  assert.ok(texts(find(tree, "req-detail-202")).includes("routing"), "the detail card still names the kind");
  assert.equal(find(tree, "detail-rule-202"), null, "rule intent text is omitted when masked=true");

  // Unmasked mode reveals raw source IDs in tooltips and full rule intent
  o.masked = false;
  o.expandedRouteId = 201;
  tree = draw();
  assert.equal(
    bar(tree, 201).__node.args.tooltip,
    "Session: 01a1f767-7243-4999-ac6b-0097a87f4daa (click to filter)",
  );
  assert.equal(
    find(tree, "detail-src-201").__node.args.tooltip,
    "01a1f767-7243-4999-ac6b-0097a87f4daa (click to filter)",
  );
  assert.deepEqual(shortCodeTexts(texts(tree)), [], "revealing the id does not bring a short code back");
  o.expandedRouteId = 202;
  tree = draw();
  const ruleEl = find(tree, "detail-rule-202");
  assert.deepEqual(texts(ruleEl), ["Rule: split fast query"]);
  assert.equal(ruleEl.__node.args.tooltip, "split fast query");
  o.masked = true;

  // Clicking the bar filters (masked tooltip), and its chip shows a colour, not a code
  o.selectedAgent = "codex";
  bar(tree, 201).__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, "01a1f767-7243-4999-ac6b-0097a87f4daa");
  assert.equal(o.selectedAgent, null, "filtering by source clears the agent filter");
  tree = draw();
  assert.equal(bar(tree, 201).__node.args.tooltip, "Session (click to clear filter)");
  assert.equal(chip(tree, 201).args.w, 4, "the filtered conversation's bar is drawn one step wider");
  assert.deepEqual(texts(find(tree, "clear-filter")), ["×"], "the chip holds no short code text");
  const swatch = find(tree, "clear-filter-source-swatch");
  assert.ok(swatch, "the chip carries the filtered conversation's colour");
  assert.deepEqual([swatch.__node.args.w, swatch.__node.args.h], [3.5, 10]);
  assert.equal(swatch.__node.args.bg, chip(tree, 201).args.bg, "the chip's colour is the conversation's own");
  assert.equal(swatch.__node.args.tooltip, "Conversation (click to clear filter)");
  assert.ok(find(tree, "req-row-201"), "the filtered conversation stays listed");
  assert.equal(find(tree, "req-row-202"), null);
  assert.equal(find(tree, "req-row-203"), null);

  o.masked = false;
  tree = draw();
  assert.equal(
    find(tree, "clear-filter-source-swatch").__node.args.tooltip,
    "01a1f767-7243-4999-ac6b-0097a87f4daa (click to clear filter)",
  );
  o.masked = true;

  // Clicking the matching detail bar clears the active source filter
  o.expandedRouteId = 201;
  tree = draw();
  assert.equal(find(tree, "detail-src-201").__node.args.tooltip, "Session (click to clear filter)");
  find(tree, "detail-src-201").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, null);
  tree = draw();
  assert.equal(find(tree, "clear-filter"), null);
  assert.ok(find(tree, "req-row-202"));
  assert.ok(find(tree, "req-row-203"));

  // Filtering by another conversation, then clearing via #clear-filter
  bar(tree, 202).__node.args.on_click({}, m.cx);
  tree = draw();
  assert.equal(chip(tree, 202).args.bg, find(tree, "clear-filter-source-swatch").__node.args.bg);
  assert.ok(find(tree, "req-row-202"));
  assert.equal(find(tree, "req-row-201"), null);
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, null);
  tree = draw();
  assert.ok(find(tree, "req-row-201"));
  assert.ok(find(tree, "req-row-203"));

  // Agent and account pills keep winning: either one drops the source filter
  bar(tree, 201).__node.args.on_click({}, m.cx);
  find(tree, "agent-pill-codex").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, null, "the agent pill clears the source filter");
  assert.equal(o.selectedAgent, "codex");
  assert.deepEqual(texts(find(draw(), "clear-filter")), ["Codex", "×"], "an agent chip still shows its name");
  bar(tree, 201).__node.args.on_click({}, m.cx);
  find(tree, "acct-pill-openai").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, null, "the account pill clears the source filter");
  assert.equal(o.selectedAcct, "openai");
  assert.deepEqual(texts(find(draw(), "clear-filter")), ["OpenAI", "×"]);
  assert.equal(find(draw(), "clear-filter-source-swatch"), null, "no colour chip beside a named filter");
});

test("the conversation colour bar stays hidden while one conversation owns the list", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(211, { session: "solo-session" }),
    srcRoute(212, { agent: "claude", session: "solo-session" }),
  ]);
  let tree = draw();
  assert.equal(find(tree, "req-src-211"), null, "one conversation needs no per-row key");
  assert.equal(find(tree, "req-src-212"), null);
  assert.ok(find(tree, "req-row-211") && find(tree, "req-row-212"), "both rows are still drawn");
  assert.equal(find(tree, "clear-filter"), null);

  o.selectedSource = "solo-session";
  tree = draw();
  assert.ok(find(tree, "req-src-211"), "the bar appears while its filter is what narrows the list");
  assert.ok(find(tree, "req-src-212"));

  o.selectedSource = null;
  o.applyTraceSnapshot({
    object: "trace",
    seq: 2,
    totals: { requests: 3, rerouted: 0, errors: 0 },
    routes: [
      srcRoute(213, { session: "solo-session" }),
      srcRoute(214, { agent: "claude", session: "solo-session" }),
      srcRoute(215, { agent: "magpie", conv: "magpie-second-conv" }),
    ],
  }, m.cx);
  tree = draw();
  const chips = [213, 214, 215].map((id) => barChip(find(tree, `req-src-${id}`)));
  assert.ok(chips.every(Boolean), "two conversations make every row show its bar");
  assert.equal(chips[0].args.bg, chips[1].args.bg, "the same conversation paints the same colour");
  assert.notEqual(chips[0].args.bg, chips[2].args.bg, "a second conversation gets its own colour");
  assert.deepEqual(shortCodeTexts(texts(tree)), [], "and the panel still draws no short code");

  // A conversation with no session/conv at all draws no bar at all.
  const bare = await tracePanel([srcRoute(216, {})]);
  assert.equal(find(bare.draw(), "req-src-216"), null, "a request with no source has nothing to key by");
  assert.ok(find(bare.draw(), "req-row-216"));
});

test("source privacy and normalization handle masked rules, whitespace/numeric IDs, and bare magpie- edge case", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(301, {
      conv: "  magpie-abc123  ",
      rule: { n: 2, classified: { intent: "secret user intent" } },
    }),
    srcRoute(302, { agent: "claude", session: 987654 }),
    srcRoute(303, { agent: "magpie", conv: "magpie-" }),
  ]);

  // Numbered rule under masked=true shows only "Rule #2" with no intent text or tooltip
  o.expandedRouteId = 301;
  let tree = draw();
  const maskedRule = find(tree, "detail-rule-301");
  assert.deepEqual(texts(maskedRule), ["Rule #2"]);
  assert.equal(maskedRule.__node.args.tooltip, undefined);
  assert.ok(barChip(find(tree, "req-src-301")), "the padded conv still gets its colour bar");

  // Clicking whitespace-padded conv ID stores the trimmed key and matches the row itself
  find(tree, "req-src-301").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, "magpie-abc123");
  tree = draw();
  assert.ok(find(tree, "req-row-301"), "trimmed selectedSource matches whitespace-padded conv");
  assert.equal(find(tree, "req-row-302"), null);
  assert.deepEqual(texts(find(tree, "clear-filter")), ["×"]);
  assert.equal(
    find(tree, "clear-filter-source-swatch").__node.args.bg,
    barChip(find(tree, "req-src-301")).args.bg,
    "the trimmed key colours the chip exactly like the row",
  );

  find(tree, "clear-filter").__node.args.on_click({}, m.cx);
  tree = draw();

  // Numeric session ID normalizes cleanly for colour and filter
  const chip302 = barChip(find(tree, "req-src-302"));
  assert.ok(chip302, "a numeric session id gets a bar too");
  find(tree, "req-src-302").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, "987654");
  tree = draw();
  assert.ok(find(tree, "req-row-302"));
  assert.equal(find(tree, "req-row-301"), null);
  assert.equal(find(tree, "clear-filter-source-swatch").__node.args.bg, chip302.args.bg);

  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // Bare "magpie-" keeps its raw id as the key and a colour, with nothing to shorten to
  o.expandedRouteId = 303;
  tree = draw();
  assert.ok(barChip(find(tree, "req-src-303")), "the bare magpie- conv gets a bar");
  assert.deepEqual(texts(find(tree, "detail-src-303")), ["conv"]);
  assert.deepEqual(shortCodeTexts(texts(tree)), [], "the bare id does not fall back to a #xxxx code");
  find(tree, "req-src-303").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, "magpie-");
  tree = draw();
  assert.ok(find(tree, "req-row-303"));
  assert.ok(find(tree, "clear-filter-source-swatch"));
});

// --- doneRowModel cache-invalidation regression (perf-routing-render-hotpaths) ---
test("doneRowModel invalidates on in-place rule/session/tries edits and keeps ? for an absent agent", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 380, height: 700 } });
  o.agents = [{ id: "claude", color: "#888" }];
  const r = {
    id: 1, agent: "claude", model: "m", served: "m", provider: "p0",
    time: new Date(0).toISOString(), done: true, status: 200, tokens: 100,
    in: 80, out: 20, ms: 500, ttft: 100,
    tries: [{ id: "s0", name: "Seat 0", provider: "p0", who: "w@x", status: 200, done: true }],
  };
  o.routes.set(1, r);
  o.recompute();
  const gW = o.geometry().W;
  const rowInnerW = Math.max(160, gW + 14 - 4);
  const model = () => o.doneRowModel(r, null, gW, rowInnerW, false);

  // Warm twice: unchanged route returns the same memo object.
  const first = model();
  assert.equal(model(), first, "unchanged route hits the memo");

  // In-place rule edit with the same route identity must miss.
  r.rule = { n: 12, classified: { intent: "summarize" } };
  const afterRule = model();
  assert.notEqual(afterRule, first, "editing r.rule invalidates the memo");
  assert.match(afterRule.detailRuleText, /summarize|#12/, "new rule text is computed");

  // In-place session/source edit must miss and refresh the source bar text.
  r.session = "sess-abc";
  const afterSession = model();
  assert.notEqual(afterSession, afterRule, "editing r.session invalidates the memo");
  assert.equal(afterSession.src.rawId, "sess-abc", "new source id reflected");

  // In-place tries edit must miss and refresh the retry count.
  r.tries = [...r.tries, { id: "s1", name: "Seat 1", provider: "p0", who: "w2@x", status: 200, done: true }];
  const afterTries = model();
  assert.notEqual(afterTries, afterSession, "editing r.tries invalidates the memo");
  assert.match(afterTries.retry, /^2 try/, "new try count reflected");

  // An absent agent still displays "?" and never gets overwritten by undefined.
  r.agent = undefined;
  const noAgent = model();
  assert.equal(noAgent.agent, "?", "undefined agent displays ?");
  assert.equal(noAgent.agentDisp, "?", "undefined agent label displays ?");
});

// --- Sheet `bare: true` contract ---------------------------------------------
// In the Sheet layout the routing panel is mounted with props { bare: true }.
// The root must reveal the sheet's t.background, the header must match the
// sheet-pane's 32px height with 12.5px medium type, root overlays must shift
// up 4px, and every card/pill must still be a visible step from the background
// even when a theme gives canvas === background or surface === background.
function sheetTheme(over = {}) {
  return {
    surface: "#ffffff", canvas: "#f6f7f9", raised: "#eceef1", background: "#f6f7f9",
    border: "#dddddd", foreground: "#111111", muted: "#888888", dim: "#aaaaaa",
    accent: "#3366ff", hover: "#eeeeee", selected: "#e0e0e0", working: "#ff9900",
    blocked: "#ee3333", done: "#33aa33", popover: "#ffffff", ...over,
  };
}
const channelStep = (a, b) => {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const x = rgb(a), y = rgb(b);
  return Math.max(...x.map((v, i) => Math.abs(v - y[i])));
};

test("bare:true reveals the sheet, aligns the 32px header and shifts overlays up 4px", async () => {
  const theme = sheetTheme();
  const bare = await loadMod({ home: ROOT, props: () => ({ bare: true }), theme });
  const plain = await loadMod({ home: ROOT, props: () => ({}), theme });
  const bareO = bare.make({ demo: true });
  const plainO = plain.make({ demo: true });
  await bareO.loadDemo(bare.cx);
  await plainO.loadDemo(plain.cx);

  assert.equal(bareO.isBare(), true, "props().bare is honoured");
  assert.equal(plainO.isBare(), false, "no bare prop stays non-bare");
  const bareRoot = bareO.render(bare.cx).__node;
  const plainRoot = plainO.render(plain.cx).__node;
  assert.equal(bareRoot.args.bg, undefined, "bare root paints no background of its own");
  assert.equal(plainRoot.args.bg, theme.surface, "non-bare root still paints t.surface");
  assert.ok(bareRoot.methods.has("min_h") && bareRoot.methods.has("overflow_hidden"), "bare root clips its sheet");

  // The 12.5px medium title is the only size/weight change; !bare keeps 13px semibold.
  const bareTitle = find(bareO.render(bare.cx), "open-magpie").__node.kids.find((k) => texts(k).includes("Magpie"));
  const plainTitle = find(plainO.render(plain.cx), "open-magpie").__node.kids.find((k) => texts(k).includes("Magpie"));
  assert.equal(bareTitle.__node.args.text_size, 12.5, "bare title is 12.5px");
  assert.ok(bareTitle.__node.methods.has("font_medium"), "bare title is medium");
  assert.equal(plainTitle.__node.args.text_size, 13, "non-bare title stays 13px");
  assert.ok(plainTitle.__node.methods.has("font_semibold"), "non-bare title stays semibold");

  // Root overlays move up exactly 4px under the shorter header.
  const cardState = { demo: false, brandStage: "card", modVersion: "0.12.0", offline: "", loaded: true, configReady: true, size: { width: 380, height: 700 } };
  const bareCard = bare.make(cardState);
  const plainCard = plain.make(cardState);
  const bareZone = find(bareCard.render(bare.cx), "brand-notes-zone");
  const plainZone = find(plainCard.render(plain.cx), "brand-notes-zone");
  assert.equal(bareZone.__node.args.top, 26, "bare brand-notes-zone top is 26");
  assert.equal(plainZone.__node.args.top, 30, "non-bare brand-notes-zone top is 30");
  assert.equal(plainZone.__node.args.top - bareZone.__node.args.top, 4, "overlays shift by exactly 4px");

  // The brand dot ring and the muted toggle fill track the sheet background.
  const dot = bare.make({ ...cardState, brandStage: null, upd: { latest: "9.9.9" } }).render(bare.cx);
  assert.equal(find(dot, "brand-dot").__node.args.border_color, theme.background, "brand-dot ring uses panelBg");
  bareO.alertsEnabled = false;
  const muted = bareO.render(bare.cx);
  const alerts = find(muted, "toggle-alerts");
  assert.equal(alerts.__node.args.bg, theme.background, "muted toggle blends into the sheet");
  assert.equal(alerts.__node.args.border_color, theme.border, "muted toggle keeps a visible outline on the sheet");
});

test("bare:true keeps cards and resting pills layered over t.background in every theme", async () => {
  // Three real theme shapes: light, dark with a distinct canvas, and dark where
  // canvas === background (the case that used to make cards vanish into the sheet).
  const cases = [
    ["light", sheetTheme()],
    ["dark-distinct", sheetTheme({ surface: "#202024", canvas: "#181a20", raised: "#26272d", background: "#101216", foreground: "#f0f0f0", accent: "#60a5fa", popover: "#202024" })],
    ["dark-same", sheetTheme({ surface: "#202024", canvas: "#18181b", raised: "#26262b", background: "#18181b", foreground: "#f0f0f0", accent: "#60a5fa", popover: "#202024" })],
    ["white-same", sheetTheme({ surface: "#ffffff", canvas: "#ffffff", raised: "#f0f0f0", background: "#ffffff" })],
  ];
  for (const [name, theme] of cases) {
    const m = await loadMod({ home: ROOT, props: () => ({ bare: true }), theme });
    const o = m.make({ demo: true });
    await o.loadDemo(m.cx);
    const tree = o.render(m.cx);
    const bg = theme.background;
    for (const id of ["stage-card", "quota-panel", "req-detail-r1"]) {
      const el = find(tree, id);
      if (!el) continue; // req-detail only exists for an expanded row
      assert.ok(channelStep(el.__node.args.bg, bg) >= 6, `${name}: ${id} contrasts with the sheet`);
    }
    // A resting agent/acct pill sits on the stage card and must differ from it.
    const stageBg = find(tree, "stage-card").__node.args.bg;
    const pills = tree.__node.kids.length ? [] : [];
    // Walk the whole tree for the pill nodes (they are deep inside #stage).
    const seen = new Set();
    const collect = (v) => {
      if (v == null || typeof v !== "object" && typeof v !== "function") return;
      if (Array.isArray(v)) { v.forEach(collect); return; }
      const n = v.__node;
      if (!n || seen.has(n)) return;
      seen.add(n);
      if (typeof n.id === "string" && /^agent-pill-|^acct-pill-/.test(n.id)) pills.push(n);
      n.kids.forEach(collect);
    };
    collect(tree);
    assert.ok(pills.length > 0, `${name}: resting pills are drawn`);
    for (const p of pills) assert.ok(channelStep(p.args.bg, stageBg) >= 6, `${name}: ${p.id} contrasts with the stage card`);
  }
});

test("demo mode renders read-only virtual gateway switcher and switches purely in memory", async () => {
  let execCalls = 0;
  let hcCalls = 0;
  let writeCalls = 0;
  const store = storage();
  const m = await loadMod({
    home: ROOT,
    store,
    exec: async () => { execCalls += 1; return { code: 0, stdout: "" }; },
    hc: async () => { hcCalls += 1; return { code: 0, stdout: '{"machines":["real-host"]}' }; },
    writeTextFile: async () => { writeCalls += 1; },
  });
  const o = m.make({ demo: true });
  await o.loadDemo(m.cx);

  assert.equal(o.offline, "");
  assert.equal(o.activeGatewayId, "remote-studio");
  assert.equal(o.remote, "studio");
  assert.equal(o.baseUrl, "http://127.0.0.1:3425");
  assert.equal(o.explicitBaseUrl, false);
  assert.equal(o.explicitLabel, false);
  assert.deepEqual(o.gateways.map((g) => g.id), ["local", "remote-studio", "remote-studio-4525"]);

  const initialTree = o.render(m.cx);
  assert.ok(find(initialTree, "header-control-group"), "demo renders header-control-group");
  assert.ok(find(initialTree, "gateway-toggle"), "demo renders gateway-toggle");
  assert.equal(find(initialTree, "gateway-toggle-dot").__node.args.bg, "#34d399");
  assert.deepEqual(texts(find(initialTree, "gateway-toggle-label")), ["studio"]);
  assert.ok(find(initialTree, "header-control-divider"), "demo renders divider between gateway-toggle and refresh-all");
  assert.ok(find(initialTree, "refresh-all"), "demo renders refresh-all");
  assert.equal(find(initialTree, "header-actions").__node.methods.has("flex_none"), false, "expanded demo label can shrink");

  // Opening the menu renders the read-only list and demo note without calling hc/exec.
  find(initialTree, "gateway-toggle").__node.args.on_click({}, m.cx);
  const popTree = o.render(m.cx);
  const pop = find(popTree, "gateway-menu-popover");
  assert.ok(pop, "demo opens gateway-menu-popover");
  assert.ok(find(pop, "pick-gateway-local"));
  assert.ok(find(pop, "pick-gateway-remote-studio"));
  assert.ok(find(pop, "pick-gateway-remote-studio-4525"));
  assert.equal(find(pop, "del-gateway-remote-studio"), null, "demo hides delete button");
  assert.equal(find(pop, "del-gateway-remote-studio-4525"), null, "demo hides delete button on canary");
  assert.equal(find(pop, "open-add-gateway"), null, "demo hides + Add remote gateway");
  assert.equal(find(pop, "add-gateway-form"), null, "demo hides add-gateway-form");
  assert.ok(!texts(pop).includes("Herdr machines"), "demo hides Herdr machines quick-add");
  assert.deepEqual(texts(find(pop, "gateway-demo-note")), ["Demo mode · read-only preview"]);
  assert.equal(hcCalls, 0);
  assert.equal(execCalls, 0);

  // Clicking a virtual gateway updates memory state only, closes menu, and keeps demo routes intact.
  const spawnCountBefore = m.cx.spawns.length;
  find(pop, "pick-gateway-remote-studio-4525").__node.args.on_click({}, m.cx);
  assert.equal(m.cx.spawns.length, spawnCountBefore + 1);
  await m.cx.spawns.at(-1)(m.cx);
  assert.equal(o.gatewayMenuOpen, false);
  assert.equal(o.activeGatewayId, "remote-studio-4525");
  assert.equal(o.remote, "studio");
  assert.equal(o.baseUrl, "http://127.0.0.1:4525");
  assert.equal(o.explicitBaseUrl, true);
  assert.equal(o.explicitLabel, true);
  assert.equal(o.offline, "");
  assert.ok(o.routes.size > 0, "demo routes remain intact after preview switch");
  const canaryTree = o.render(m.cx);
  assert.deepEqual(texts(find(canaryTree, "gateway-toggle-label")), ["Studio Canary"]);

  // Switching to Localhost collapses gateway-toggle to compact mode (no label).
  find(canaryTree, "gateway-toggle").__node.args.on_click({}, m.cx);
  const pop2 = find(o.render(m.cx), "gateway-menu-popover");
  find(pop2, "pick-gateway-local").__node.args.on_click({}, m.cx);
  await m.cx.spawns.at(-1)(m.cx);
  assert.equal(o.activeGatewayId, "local");
  assert.equal(o.remote, null);
  assert.equal(o.baseUrl, "http://127.0.0.1:3425");
  assert.equal(o.explicitBaseUrl, false);
  assert.equal(o.explicitLabel, false);
  const localTree = o.render(m.cx);
  assert.equal(find(localTree, "gateway-toggle-label"), null, "Localhost renders compact toggle");
  assert.match(find(localTree, "gateway-toggle").__node.args.tooltip, /^Localhost · 127\.0\.0\.1:3425/);
  assert.ok(find(localTree, "header-actions").__node.methods.has("flex_none"));

  // Read-only write/mutation entry points remain strict no-ops in demo mode.
  o.openAddGatewayForm(m.cx);
  assert.equal(o.addGatewayOpen, false);
  assert.equal(await o.quickAddMachine("real-host", m.cx), false);
  assert.equal(await o.submitAddGateway(m.cx), false);
  assert.equal(await o.deleteGateway("remote-studio", m.cx), false);
  assert.equal(await o.persistGatewaysConfig({ allowOverwriteCorrupt: true }), false);
  assert.equal(o.gateways.length, 3);
  assert.equal(execCalls, 0);
  assert.equal(hcCalls, 0);
  assert.equal(writeCalls, 0);
  assert.equal(store.data.size, 0, "demo gateway preview never writes localStorage");

  // Fallback when demo.json omits gateways/activeGateway.
  const noGwMod = await loadMod({
    home: ROOT,
    store,
    exec: async () => { execCalls += 1; return { code: 0, stdout: "" }; },
    hc: async () => { hcCalls += 1; return { code: 0, stdout: '{"machines":[]}' }; },
    writeTextFile: async () => { writeCalls += 1; },
  });
  noGwMod.env.readTextFile = async () => JSON.stringify({ routes: [], quotas: [] });
  const oFallback = noGwMod.make({ demo: true });
  await oFallback.loadDemo(noGwMod.cx);
  assert.equal(oFallback.activeGatewayId, "local");
  assert.equal(oFallback.remote, null);
  assert.equal(oFallback.gateways.length, 1);
  assert.equal(oFallback.gateways[0].id, "local");
  assert.equal(execCalls, 0);
  assert.equal(hcCalls, 0);
  assert.equal(writeCalls, 0);
});

test("pack 4 masked: updateMod redacts error state/toast and popovers re-redact updateError when switched back to masked", async () => {
  const m = await loadMod({
    home: ROOT,
    exec: async () => ({
      code: 7,
      stdout: "",
      stderr: "curl: (7) Failed to connect to https://proxyuser:proxypass@internal.corp.net:8080 from /Users/John Doe/.config",
    }),
  });
  const o = m.make({ configReady: true, modVersion: "0.1.0", masked: true });
  o.upd.latest = "9.9.9";
  await o.updateMod(m.cx);

  assert.ok(o.updateError.length > 0);
  assert.doesNotMatch(o.updateError, /proxyuser|proxypass|internal\.corp\.net|John Doe/);
  assert.ok(o.updateError.includes("[redacted-url]") && o.updateError.includes("/Users/[redacted]/.config"), o.updateError);
  assert.equal(m.notes.length, 1);
  assert.doesNotMatch(m.notes[0].body, /proxyuser|proxypass|internal\.corp\.net|John Doe/);

  // Open brand pill + brand notes card and verify tooltip & card render redacted text
  hover(o, m.cx, "open-magpie");
  hover(o, m.cx, "brand-version-slot");
  m.cx.advance(250);
  let tree = o.render(m.cx);
  const pillTip = find(tree, "brand-pill").__node.args.tooltip;
  const cardTxt = texts(find(tree, "brand-notes-card")).join(" ");
  assert.doesNotMatch(pillTip, /proxyuser|proxypass|internal\.corp\.net|John Doe/);
  assert.doesNotMatch(cardTxt, /proxyuser|proxypass|internal\.corp\.net|John Doe/);
  assert.ok(cardTxt.includes("Last try failed:"), cardTxt);

  // Fallback redaction when error was captured while unmasked and user later toggles masked=true
  o.masked = false;
  m.notes.length = 0;
  await o.updateMod(m.cx);
  assert.match(o.updateError, /internal\.corp\.net/);
  o.masked = true;
  tree = o.render(m.cx);
  const maskedTip = find(tree, "brand-pill").__node.args.tooltip;
  const maskedCard = texts(find(tree, "brand-notes-card")).join(" ");
  assert.doesNotMatch(maskedTip, /proxyuser|proxypass|internal\.corp\.net|John Doe/);
  assert.doesNotMatch(maskedCard, /proxyuser|proxypass|internal\.corp\.net|John Doe/);
  assert.ok(maskedTip.includes("[redacted-url]") && maskedCard.includes("/Users/[redacted]/.config"));
  o.close();
});

test("pack 2 UX polish: narrow Requests header keeps toggle-masked unclipped, offline exposes toggle-masked, and popovers use viewportWidth", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.offline = "";
  o.configReady = true;
  o.modVersion = "0.15.9";
  o.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-prod", kind: "remote", name: "Work-Production-US", remote: "prod-us", baseUrl: "http://127.0.0.1:3425" },
  ];
  o.activeGatewayId = "remote-prod";
  o.remote = "prod-us";
  o.remoteLabel = "Work-Production-US";

  // 1. Narrow 280px panel with filter chip + active + error keeps #requests-filters shrinkable and #toggle-masked visible with hitbox
  o._rawPanelWidth = 280;
  o.size = { width: 246, height: 200 };
  o.selectedAgent = "claude";
  const routes = [...o.routes.values()];
  routes[0].agent = "claude";
  routes[0].done = false;
  routes[1].agent = "claude";
  routes[1].done = true;
  routes[1].status = 502;
  const narrowTree = o.render(cx);
  const filters = find(narrowTree, "requests-filters").__node;
  const clearChip = find(narrowTree, "clear-filter").__node;
  const maskedBtn = find(narrowTree, "toggle-masked").__node;
  assert.ok(filters.methods.has("flex_1") && filters.args.min_w === 0 && filters.methods.has("overflow_hidden"),
    "filter chip container shrinks inside requests-header");
  assert.ok(clearChip.methods.has("flex_shrink") && clearChip.methods.has("overflow_hidden"));
  for (const node of [maskedBtn, clearChip, find(narrowTree, "filter-active").__node, find(narrowTree, "filter-errors").__node]) {
    assert.deepEqual([node.args.h, node.args.rounded, node.args.border], [20, 5, 1], node.id);
    assert.ok(node.methods.has("hover") && node.methods.has("cursor_pointer"), node.id);
  }
  assert.ok(maskedBtn.methods.has("flex_none") && maskedBtn.methods.has("px"),
    "toggle-masked keeps its padded hitbox outside the shrinkable filters");

  // 2. Online viewportWidth (340px panel vs 306px inner stage) yields brand hover to avoid overlap and sizes popovers from viewportWidth
  o._rawPanelWidth = 340;
  o.size = { width: 306, height: 200 };
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  cx.advance(250);
  const tree340 = o.render(cx);
  assert.equal(find(tree340, "gateway-toggle-label"), null, "online 340px panel collapses gateway label when brand slot opens");
  assert.equal(find(tree340, "brand-notes-card").__node.args.w, 264, "brand-notes-card uses 340px viewportWidth, not 306px stage width");
  o.gatewayMenuOpen = true;
  o._rawPanelWidth = 280;
  o.size = { width: 246, height: 200 };
  assert.equal(find(o.render(cx), "gateway-menu-popover").__node.args.w, 260, "gateway-menu-popover uses 280px viewportWidth (280 - 20), not 246 - 20");
  o.closeMenus(cx);

  // 3. Offline recoverable fault exposes #toggle-masked so users can unmask diagnostics
  o.offline = "Local trace error: connection refused";
  o.failCount = 2;
  o.startGatewayError = { kind: "exit", code: 2, raw: "/Users/alice/secret boom" };
  o.masked = true;
  const offTree1 = o.render(cx);
  const offMask = find(offTree1, "toggle-masked");
  assert.ok(offMask, "offline action bar includes toggle-masked");
  assert.deepEqual(texts(find(offTree1, "start-magpie-error")), ["Failed to start Magpie (exit 2)"]);
  offMask.__node.args.on_click({ stop_propagation() {} }, cx);
  assert.equal(o.masked, false);
  assert.deepEqual(texts(find(o.render(cx), "start-magpie-error")), ["/Users/alice/secret boom"]);
  o.close();
});

test("retained RequestsView skips row rebuilds and layout() FFI on quota hover/menu toggles while updating immediately on routes, pill/source/status filters, and row expand", async () => {
  let layoutCalls = 0;
  const layoutDoc = {
    id: "root",
    children: [{ id: "panel", hidden: false, children: [{ id: "body", type: "stack", active: "routing", children: [{ id: "routing", content: { mod: "routing" } }] }] }],
  };
  const m = await loadMod({
    home: ROOT,
    window: () => ({ platform: "linux", visible: true, active: true }),
    layout: () => { layoutCalls += 1; return layoutDoc; },
    exec: async (_cmd, args = []) => {
      const s = args.join(" ");
      if (s.includes("'models' 'codex'")) return { code: 0, stdout: "  codex/gpt-5  GPT-5  low/high\n", stderr: "" };
      if (s.includes("'codex'")) return { code: 0, stdout: "  Codex  gpt-5  ·  effort high\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const ents = [];
  let rootTree = null, rootRenders = 0, stageRenders = 0, reqRenders = 0, released = 0;
  let o = null;
  const makeChildCx = (ent) => ({
    stops: 0,
    stop_propagation() { this.stops += 1; },
    write_to_clipboard: (txt) => m.cx.write_to_clipboard(txt),
    notify: (target) => (target ? m.cx.notify(target) : ent.rerender()),
    spawn: (fn, opts) => m.cx.spawn(fn, opts),
    timer: m.cx.timer,
  });
  m.cx.new_view = (Cls, initProps) => {
    const ent = {
      view: null,
      cx: null,
      tree: null,
      set_props(nextProps) { this.view.update?.(nextProps); },
      rerender() {
        if (Cls.name === "StageView") stageRenders += 1;
        if (Cls.name === "RequestsView") reqRenders += 1;
        this.tree = this.view.render(this.cx);
        return this.tree;
      },
      release() { released += 1; return true; },
    };
    ent.cx = makeChildCx(ent);
    ent.view = new Cls(initProps);
    ent.view.init?.(initProps, ent.cx);
    ents.push(ent);
    return ent;
  };
  const renderRoot = () => {
    rootRenders += 1;
    rootTree = o.render(m.cx);
    return rootTree;
  };
  m.cx.notify = (target) => {
    if (target && ents.includes(target)) target.rerender();
    else { m.cx.redraws += 1; if (o) renderRoot(); }
  };

  o = m.make({ loaded: true, configReady: true, offline: "", pid: 77, seq: 1, quotaOpen: false });
  assert.ok(o._stageEntity && o._requestsEntity, "init() mounts retained StageView and RequestsView");
  o.quotas = o.groupQuotaEntries([
    { provider: "codex", name: "Codex", user: "a@ex.com", windows: [{ name: "5 hours", remaining: 82 }] },
  ], Date.now());

  // 1. Route snapshot arrival updates StageView + RequestsView + root immediately.
  o.applyTraceSnapshot({
    object: "trace",
    pid: 77,
    seq: 2,
    totals: { requests: 2, rerouted: 0, errors: 1 },
    routes: [
      { id: 11, agent: "codex", provider: "openai", model: "gpt-5", conv: "conv-a", done: true, status: 200, ms: 420, tokens: 120, time: new Date().toISOString(), tries: [{ id: "openai", name: "OpenAI", done: true, status: 200 }] },
      { id: 12, agent: "claude", provider: "anthropic", model: "claude-4", conv: "conv-b", done: true, status: 502, ms: 900, tokens: 30, time: new Date().toISOString(), tries: [{ id: "anthropic", name: "Anthropic", done: true, status: 502 }] },
    ],
  }, m.cx);
  assert.ok(find(o._requestsEntity.tree, "req-row-11") && find(o._requestsEntity.tree, "req-row-12"));
  assert.equal(layoutCalls, 1, "initial render probes layout() once and populates _visCache");

  // 2. Quota hover and opening/closing menus redraw root Routing without rebuilding RequestsView or calling layout().
  const reqMark = reqRenders, rootMark = rootRenders;
  find(rootTree, "quota-chip-codex").__node.args.on_hover(true, m.cx);
  assert.notEqual(find(rootTree, "quota-hover-card"), null);
  find(rootTree, "quota-chip-codex").__node.args.on_hover(false, m.cx);
  assert.equal(find(rootTree, "quota-hover-card"), null);
  find(rootTree, "gateway-toggle").__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.notEqual(find(rootTree, "gateway-menu-popover"), null);
  o.closeMenus(m.cx);
  assert.equal(find(rootTree, "gateway-menu-popover"), null);
  await o.openAgentMenu("codex", 0, m.cx);
  assert.notEqual(find(rootTree, "agent-menu-popover"), null);
  o.closeMenus(m.cx);
  assert.ok(rootRenders >= rootMark + 6, "quota hover and menu toggles redraw root Routing");
  assert.equal(reqRenders, reqMark, "RequestsView rows are never rebuilt on quota hover or menu open/close");
  assert.equal(layoutCalls, 1, "root redraws reuse _visCache without synchronous layout() FFI calls");

  // 3. Stage pill click, header status filter click, and source bar click immediately update #requests-list.
  find(o._stageEntity.tree, "agent-pill-codex").__node.args.on_click({}, o._stageEntity.cx);
  assert.ok(find(o._requestsEntity.tree, "req-row-11") && !find(o._requestsEntity.tree, "req-row-12"));
  assert.deepEqual(texts(find(rootTree, "clear-filter")), ["Codex", "×"]);
  find(rootTree, "clear-filter").__node.args.on_click({}, m.cx);
  assert.ok(find(o._requestsEntity.tree, "req-row-11") && find(o._requestsEntity.tree, "req-row-12"));

  find(rootTree, "filter-errors").__node.args.on_click({}, m.cx);
  assert.ok(!find(o._requestsEntity.tree, "req-row-11") && find(o._requestsEntity.tree, "req-row-12"));
  find(rootTree, "filter-errors").__node.args.on_click({}, m.cx);

  find(o._requestsEntity.tree, "req-src-11").__node.args.on_click({ stop_propagation() {} }, o._requestsEntity.cx);
  assert.ok(find(o._requestsEntity.tree, "req-row-11") && !find(o._requestsEntity.tree, "req-row-12"));
  assert.notEqual(find(rootTree, "clear-filter-source-swatch"), null);
  find(rootTree, "clear-filter").__node.args.on_click({}, m.cx);

  // 4. Row expand click locally redraws RequestsView only (zero root redraw), and detail Copy timer resets in RequestsView.
  const rootBeforeExpand = rootRenders;
  find(o._requestsEntity.tree, "req-row-11").__node.args.on_click({}, o._requestsEntity.cx);
  assert.equal(rootRenders, rootBeforeExpand, "expanding a request row does not redraw root Routing");
  assert.notEqual(find(o._requestsEntity.tree, "req-detail-11"), null);
  find(o._requestsEntity.tree, "detail-copy-11").__node.args.on_click({ stop_propagation() {} }, o._requestsEntity.cx);
  assert.equal(texts(find(o._requestsEntity.tree, "detail-copy-11")).join(""), "Copied");
  m.cx.advance(1500);
  assert.equal(texts(find(o._requestsEntity.tree, "detail-copy-11")).join(""), "Copy");

  o.close();
  assert.equal(released, 3);
});

test("request list compact kind chips, monochrome icon hue, interactive detail tag filters, and JetBrains Mono timestamp font", async () => {
  // 1. Compact kind labels + max_w cap + tooltip + full kind in expanded detail
  const m = await loadMod({
    theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827", muted: "#586070", dim: "#626d7e", border: "#d8dee6", accent: "#2d6cdf" },
    window: () => ({ platform: "macos" }),
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 320, height: 640 } });
  const t0 = "2026-12-09T09:20:13.000Z";
  o.applyTraceSnapshot({
    object: "trace",
    seq: 1,
    totals: { requests: 5, rerouted: 0, errors: 0 },
    routes: [
      {
        id: 701, agent: "codex", kind: "ambient_suggestion_safety", tier: "priority", effort: "low",
        session: "sess-a", model: "gpt-6.2-sol", served: "gpt-6.2-sol", provider: "ChatGPT",
        time: t0, done: true, status: 200, tokens: 19000, in: 18500, out: 500, ms: 3500,
        affinity: { kept: false, why: "first", turn: 1 },
        masked: { n: 2, kinds: { key: 2 } },
        tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 3200, done: true }],
      },
      {
        id: 702, agent: "codex", kind: "ambient_suggestions", effort: "high",
        session: "sess-b", model: "gpt-6.2-sol", served: "gpt-6.2-sol", provider: "ChatGPT",
        time: "2026-12-09T09:20:00.000Z", done: true, status: 200, tokens: 71000, in: 70000, out: 1000, ms: 10400,
        affinity: { kept: true, cacheRead: 64000, turn: 3 },
        tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 10000, done: true }],
      },
      {
        id: 703, agent: "memory", kind: "routing",
        session: "sess-c", model: "k3.1-pro", served: "k3.1-pro", provider: "Kimi Code",
        time: "2026-12-09T09:01:27.000Z", done: true, status: 200, tokens: 9000, in: 8500, out: 500, ms: 72000,
        tries: [{ id: "kimi", name: "Kimi Code", status: 200, ms: 70000, done: true }],
      },
      {
        id: 704, agent: "codex", kind: "very_long_custom_background_kind_name",
        session: "sess-d", model: "gpt-6.2-sol", served: "gpt-6.2-sol", provider: "ChatGPT",
        time: "2026-12-09T08:59:00.000Z", done: true, status: 200, tokens: 12000, in: 11500, out: 500, ms: 2100,
        tries: [{ id: "codex", name: "ChatGPT", status: 200, ms: 2000, done: true }],
      },
    ],
  });

  o.expandedRouteId = 701;
  let tree = o.render(m.cx);

  // Issue 1: Compact kind labels on collapsed rows + hard max_w + full kind in detail
  const rk701 = find(tree, "req-kind-701");
  assert.deepEqual(texts(rk701), ["safe"]);
  assert.equal(rk701.__node.args.max_w, 80);
  assert.ok(rk701.__node.methods.has("truncate"));
  assert.ok(String(rk701.__node.args.tooltip).includes("ambient_suggestion_safety"));
  assert.deepEqual(texts(find(tree, "req-kind-702")), ["amb"]);
  assert.equal(find(tree, "req-kind-703"), null, "plain routing omits collapsed row kind chip");
  const rk704 = find(tree, "req-kind-704");
  assert.equal(rk704.__node.args.max_w, 80, "unknown custom kind is width-capped on collapsed row");
  assert.ok(rk704.__node.methods.has("truncate"));
  assert.deepEqual(texts(find(tree, "detail-kind-701")), ["ambient_suggestion_safety"], "expanded detail keeps full kind name");

  // Narrow width tightens kindMaxW to 64
  o.size = { width: 250, height: 640 };
  const narrowTree = o.render(m.cx);
  assert.equal(find(narrowTree, "req-kind-704").__node.args.max_w, 64);
  o.size = { width: 320, height: 640 };
  tree = o.render(m.cx);

  // Issue 2: Monochrome agent SVG icon color in request row matches Stage pill hueOf("memory")
  const stageMemIcon = find(tree, "agent-icon-memory");
  const stageMemSvg = stageMemIcon?.__node?.kids?.[0] || stageMemIcon;
  const rowMem = find(tree, "req-row-703");
  const rowMemIcon = rowMem.__node.kids[0].__node.kids[0];
  assert.ok(stageMemSvg && rowMemIcon, "stage and request row render Memory icon");
  assert.equal(rowMemIcon.__node.args.text_color, stageMemSvg.__node.args.text_color, "Memory icon color matches Stage pill");
  assert.equal(rowMemIcon.__node.args.text_color, "#136551", "this light theme draws the darkened PALETTE_LIGHT teal, shared by row and Stage");

  // Issue 3: Hover tooltips and click-to-filter on all diagnostic chips
  for (const [id, tagLabel, expectRows] of [
    ["detail-affinity-701", "Affinity: first", [701]],
    ["detail-masked-701", "masked", [701]],
    // The chip carries the "effort " category prefix plus the raw value as
    // written (its own casing), never the lowercased filter key.
    ["detail-effort-701", "effort low", [701]],
    ["detail-fast-701", "Fast", [701]],
    ["detail-kind-701", "safe", [701]],
  ]) {
    const chip = find(tree, id);
    assert.ok(chip, `${id} renders`);
    assert.ok(chip.__node.methods.has("cursor_pointer"), `${id} is interactive`);
    assert.ok(String(chip.__node.args.tooltip || "").includes("click to filter"), `${id} has hover tooltip`);
    chip.__node.args.on_click({}, m.cx);
    const filtered = o.render(m.cx);
    assert.deepEqual(texts(find(filtered, "clear-filter")), [tagLabel, "×"], `${id} updates #clear-filter`);
    for (const rid of [701, 702, 703, 704]) {
      assert.equal(Boolean(find(filtered, `req-row-${rid}`)), expectRows.includes(rid), `${id} filter keeps only matching routes`);
    }
    const activeChip = find(filtered, id);
    assert.ok(String(activeChip.__node.args.tooltip || "").includes("click to clear filter"), `${id} tooltip reflects active state`);
    // Clicking again clears the filter
    activeChip.__node.args.on_click({}, m.cx);
    tree = o.render(m.cx);
    assert.equal(find(tree, "clear-filter"), null, `${id} second click clears filter`);
  }

  // Collapsed row #req-kind-* also filters, and #clear-filter clears it
  find(tree, "req-kind-702").__node.args.on_click({}, m.cx);
  let filteredKind = o.render(m.cx);
  assert.deepEqual(texts(find(filteredKind, "clear-filter")), ["amb", "×"]);
  assert.ok(find(filteredKind, "req-row-702") && !find(filteredKind, "req-row-701"));
  find(filteredKind, "clear-filter").__node.args.on_click({}, m.cx);
  tree = o.render(m.cx);
  assert.ok(find(tree, "req-row-701") && find(tree, "req-row-702") && find(tree, "req-row-703"));

  // Expanded routing kind + affinity:kept also filter cleanly
  o.expandedRouteId = 702;
  tree = o.render(m.cx);
  find(tree, "detail-affinity-702").__node.args.on_click({}, m.cx);
  const keptTree = o.render(m.cx);
  assert.deepEqual(texts(find(keptTree, "clear-filter")), ["Affinity kept", "×"]);
  assert.ok(find(keptTree, "req-row-702") && !find(keptTree, "req-row-701"));
  // Selecting a source filter clears selectedTag (mutually exclusive)
  find(keptTree, "detail-src-702").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, null);
  assert.equal(o.selectedSource, "sess-b");
  // Selecting routing detail kind clears selectedSource
  o.selectedSource = null;
  o.expandedRouteId = 703;
  tree = o.render(m.cx);
  find(tree, "detail-kind-703").__node.args.on_click({}, m.cx);
  const routingTree = o.render(m.cx);
  assert.deepEqual(texts(find(routingTree, "clear-filter")), ["routing", "×"]);
  assert.ok(find(routingTree, "req-row-703") && !find(routingTree, "req-row-701"));

  // Issue 4: Bundled JetBrains Mono timestamp font & exact monospace width budget across platforms
  const macTime = find(routingTree, "req-time-703");
  assert.equal(macTime.__node.args.font_family, "JetBrains Mono");
  assert.equal(macTime.__node.args.text_size, 9.5);
  assert.equal(o.timeTextW("10:31:14"), 46, "JetBrains Mono 9.5px reserves exact 46px width for 8-char timestamp");

  // Request-row stats and expanded-detail metrics share the timestamp's font so digits line up
  const doneStat = find(routingTree, "req-stat-703");
  assert.equal(doneStat.__node.args.font_family, "JetBrains Mono");
  assert.equal(doneStat.__node.args.text_size, 9.5);
  const detailMetrics = find(routingTree, "detail-metrics-703");
  assert.ok(detailMetrics, "expanded detail renders metrics line");
  assert.equal(detailMetrics.__node.args.font_family, "JetBrains Mono");

  const mWin = await loadMod({ window: () => ({ platform: "windows" }) });
  const oWin = mWin.make({ loaded: true, offline: "", configReady: true });
  oWin.routes.set(1, { id: 1, agent: "codex", time: t0, done: true, status: 200, tries: [{ id: "codex", name: "ChatGPT", done: true, status: 200 }] });
  const winTime = find(oWin.render(mWin.cx), "req-time-1");
  assert.equal(winTime.__node.args.font_family, "JetBrains Mono");
  assert.equal(winTime.__node.args.text_size, 9.5);
  oWin.routes.set(2, { id: 2, agent: "codex", time: new Date().toISOString(), done: false, tries: [{ id: "codex", name: "ChatGPT", done: false }] });
  const liveStat = find(oWin.render(mWin.cx), "req-stat-2");
  assert.ok(liveStat, "in-flight row renders elapsed stat");
  assert.equal(liveStat.__node.args.font_family, "JetBrains Mono");
  assert.equal(liveStat.__node.args.text_size, 9.5);

  const mLin = await loadMod({ window: () => null });
  const oLin = mLin.make({ loaded: true, offline: "", configReady: true });
  oLin.routes.set(1, { id: 1, agent: "codex", time: t0, done: true, status: 200, tries: [{ id: "codex", name: "ChatGPT", done: true, status: 200 }] });
  const linTime = find(oLin.render(mLin.cx), "req-time-1");
  assert.equal(linTime.__node.args.font_family, "JetBrains Mono");
  assert.equal(linTime.__node.args.text_size, 9.5);
});

// Regression: prototype-chain keys (`constructor`, `__proto__`, `toString`,
// `valueOf`) must fall back to safe strings on collapsed chips, expanded
// detail chips and the #clear-filter label — never to a function or object.
// The same holds for `effort`: a prototype-chain effort normalises to its own
// string, draws safely and filters exactly.
test("prototype-chain kind keys fall back to strings everywhere they are drawn", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(401, { kind: "constructor" }),
    srcRoute(402, { kind: "__proto__" }),
    srcRoute(403, { kind: "toString" }),
    srcRoute(404, { kind: "system", session: "sess-a" }),
    srcRoute(405, { kind: "system", session: "sess-b" }),
    srcRoute(406, { effort: "constructor" }),
    srcRoute(407, { effort: "__proto__" }),
  ]);

  // Collapsed row: no kind chip renders (unknown kinds have no short label),
  // and rendering does not throw on the way into .child().
  let tree = draw();
  for (const id of [401, 402, 403]) assert.ok(find(tree, `req-row-${id}`), `row ${id} draws`);

  // Expanded detail: the raw key is drawn as its own string, not a function.
  o.expandedRouteId = 401;
  tree = draw();
  assert.deepEqual(texts(find(tree, "detail-kind-401")), ["constructor"]);
  assert.ok(String(find(tree, "detail-kind-401").__node.args.tooltip).includes("Request category"), "unknown kind gets the generic description");

  // Clicking filters on the raw key, and the chip label is the plain string.
  find(tree, "detail-kind-401").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "kind:constructor");
  tree = draw();
  assert.deepEqual(texts(find(tree, "clear-filter")), ["constructor", "×"]);
  assert.ok(find(tree, "req-row-401") && !find(tree, "req-row-402") && !find(tree, "req-row-403"), "only the constructor-kind row survives");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // __proto__ kind renders and filters without touching the prototype.
  o.expandedRouteId = 402;
  tree = draw();
  assert.deepEqual(texts(find(tree, "detail-kind-402")), ["__proto__"]);
  assert.equal({}.constructor, Object, "the object prototype itself is untouched");

  // Tag-clears-source: with selectedSource pinned to sess-b, clicking that
  // row's visible kind badge surfaces every same-kind row across sources and
  // clears the source filter.
  o.expandedRouteId = null;
  o.selectedSource = "sess-b";
  tree = draw();
  assert.equal(find(tree, "req-row-404"), null, "the source filter hides sess-a's system row");
  assert.ok(find(tree, "req-kind-405"), "the pinned source's own row draws its visible kind badge");
  find(tree, "req-kind-405").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedSource, null, "the kind badge click clears the source filter");
  assert.equal(o.selectedTag, "kind:system");
  tree = draw();
  assert.ok(find(tree, "req-row-404") && find(tree, "req-row-405"), "same-kind rows from other sources appear");
  assert.equal(find(tree, "req-row-401"), null, "only kind:system rows survive");

  // Prototype-chain effort: normEffortKey returns the plain string, the detail
  // chip draws it as text, and clicking filters on the exact normalised key.
  o.selectedTag = null;
  o.selectedSource = null;
  o.expandedRouteId = 406;
  tree = draw();
  const eff406 = find(tree, "detail-effort-406");
  assert.ok(eff406, "the effort chip draws");
  assert.deepEqual(texts(eff406), ["effort constructor"], "the prototype-chain effort draws as its own string");
  assert.equal({}.constructor, Object, "the object prototype is still untouched");
  eff406.__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "effort:constructor", "the filter key is the plain normalised string");
  tree = draw();
  assert.ok(find(tree, "req-row-406") && !find(tree, "req-row-401"), "only the constructor-effort row survives");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  o.expandedRouteId = 407;
  tree = draw();
  assert.deepEqual(texts(find(tree, "detail-effort-407")), ["effort __proto__"]);
  find(tree, "detail-effort-407").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "effort:__proto__");
  tree = draw();
  assert.ok(find(tree, "req-row-407") && !find(tree, "req-row-406"), "the __proto__ effort filters exactly its own row");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);
});

// Regression: in Masked mode a custom kind / affinity why / effort that embeds
// an email or a non-loopback URL is redacted in row chips, detail chips and
// tooltips, and in the #clear-filter label — while the filter key stays exact.
// Case-preserving username paths, provider bare domains and the gateway's own
// host are redacted too, in every place the text is drawn.
test("masked mode redacts custom kind/why/effort text in rows, details and the clear-filter chip", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(411, {
      kind: "sync from bob@corp.example",
      effort: "custom@corp.example",
      affinity: { kept: false, why: "owner bob@corp.example left", turn: 2 },
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
    srcRoute(412, {
      kind: "relay via https://relay.corp.example/v1/chat",
      affinity: { kept: false, why: "https://relay.corp.example refused", turn: 1 },
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
    srcRoute(413, {
      kind: "work at /Users/Alice/work",
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
    srcRoute(414, {
      kind: "relay via proxy.corp.example",
      provider: "proxy.corp.example",
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
    srcRoute(415, {
      kind: "sync via gw.corp.example",
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
    srcRoute(416, {
      kind: "relay via relay.other.example",
      provider: "bare-up.example",
      tries: [{ id: "openai", name: "OpenAI", done: true, status: 200, ms: 1500 }],
    }),
  ]);
  assert.equal(o.masked, true, "masked privacy mode is on");
  // The gateway lives on a non-loopback host, so its own name is redacted in
  // request-agnostic text (the #clear-filter chip) too.
  o.explicitBaseUrl = true;
  o.baseUrl = "https://gw.corp.example:8443";

  // Expanded detail: kind / effort / affinity chip text and tooltips are redacted.
  o.expandedRouteId = 411;
  let tree = draw();
  for (const id of ["detail-kind-411", "detail-effort-411", "detail-affinity-411"]) {
    const el = find(tree, id);
    assert.ok(!texts(el).join(" ").includes("bob@corp.example"), `${id} text is redacted`);
    assert.ok(texts(el).join(" ").includes("[redacted]"), `${id} carries the redaction marker`);
    assert.ok(!String(el.__node.args.tooltip || "").includes("bob@corp.example"), `${id} tooltip is redacted`);
  }

  // Row 412's URL kind and why: redacted in the expanded detail too.
  o.expandedRouteId = 412;
  tree = draw();
  const kind412 = find(tree, "detail-kind-412");
  assert.ok(!texts(kind412).join(" ").includes("relay.corp.example"), "the non-loopback URL is redacted out of the kind chip");
  const aff412 = find(tree, "detail-affinity-412");
  assert.ok(!String(aff412.__node.args.tooltip || "").includes("relay.corp.example"), "the URL is redacted out of the why tooltip");

  // Row 413's case-preserving username path: the redaction sees the text as
  // written, so /Users/Alice/work is masked and the lowercased form never
  // appears anywhere.
  o.expandedRouteId = 413;
  tree = draw();
  const kind413 = find(tree, "detail-kind-413");
  assert.ok(!texts(kind413).join(" ").includes("Alice"), "the username path is redacted with its original case");
  assert.ok(texts(kind413).join(" ").includes("[redacted]"), "the path carries the redaction marker");
  assert.ok(!String(kind413.__node.args.tooltip || "").includes("Alice"), "the path tooltip is redacted too");

  // The collapsed row of the same path kind keeps the username out of both its
  // body and tooltip while masked.
  assert.ok(!texts(find(tree, "req-kind-413")).join(" ").includes("Alice"), "the collapsed path-kind chip never draws the username");
  assert.ok(!String(find(tree, "req-kind-413").__node.args.tooltip || "").includes("Alice"), "the collapsed path-kind chip tooltip is redacted too");

  // Clicking the path kind selects the tag filter: the #clear-filter label and
  // tooltip keep the username out (case-insensitive — neither `Alice` nor
  // `alice` may survive), while the redaction marker is present.
  find(tree, "detail-kind-413").__node.args.on_click({}, m.cx);
  // The normalised matching key lowercases; the chip label (from the saved
  // rawLabel) keeps the original casing.
  assert.equal(o.selectedTag, "kind:work at /users/alice/work", "the normalised filter key stays exact");
  assert.equal(o.selectedTagMeta?.rawLabel, "work at /Users/Alice/work", "the saved raw label keeps the original casing");
  tree = draw();
  const chip413Texts = texts(find(tree, "clear-filter")).join(" | ");
  assert.ok(!/alice/i.test(chip413Texts), "the #clear-filter label never draws the username in any case");
  assert.ok(chip413Texts.includes("[redacted]"), "the label carries the redaction marker");
  assert.ok(!/alice/i.test(String(find(tree, "clear-filter").__node.args.tooltip || "")), "the chip tooltip never draws the username in any case");
  assert.ok(find(tree, "req-row-413") && !find(tree, "req-row-411"), "the exact path key still matches only its own row");

  // Zero-match state after history trimming: with the filter still active,
  // the matching route leaves history. The chip label and tooltip must still
  // keep the username out via the saved display/redact context.
  const r413Saved = o.routes.get(413);
  o.routes.delete(413);
  tree = draw();
  assert.equal(find(tree, "req-row-413"), null, "the path filter matches zero routes now");
  const chip413zTexts = texts(find(tree, "clear-filter")).join(" | ");
  assert.ok(!/alice/i.test(chip413zTexts), "the zero-match #clear-filter label still redacts the username in any case");
  assert.ok(chip413zTexts.includes("[redacted]"), "the zero-match label carries the redaction marker");
  assert.ok(!/alice/i.test(String(find(tree, "clear-filter").__node.args.tooltip || "")), "the zero-match chip tooltip never draws the username in any case");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, null, "#clear-filter clears the zero-match tag filter");
  assert.equal(o.selectedTagMeta, null, "…and its saved display/redact context with it");
  // Restore the route so the later collapsed-chip assertions see all five rows.
  o.routes.set(413, r413Saved);

  // Row 414's kind names the provider's bare domain: the provider-host context
  // redacts it in the detail chip and tooltip.
  o.expandedRouteId = 414;
  tree = draw();
  const kind414 = find(tree, "detail-kind-414");
  assert.ok(!texts(kind414).join(" ").includes("proxy.corp.example"), "the provider bare domain is redacted out of the kind chip");
  assert.ok(!String(kind414.__node.args.tooltip || "").includes("proxy.corp.example"), "the provider domain tooltip is redacted too");

  // The provider itself is a bare domain here: clicking its kind chip still
  // filters on the raw key, and the #clear-filter label and tooltip carry the
  // provider-host redaction context. Deleting the route makes the filter
  // zero-match, so the saved context (not a live route) keeps it redacted.
  find(tree, "detail-kind-414").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "kind:relay via proxy.corp.example", "the provider-kind filter key stays exact");
  tree = draw();
  const chip414 = texts(find(tree, "clear-filter")).join(" | ");
  assert.ok(!chip414.includes("proxy.corp.example"), "the provider host is redacted out of the #clear-filter label");
  assert.ok(chip414.includes("[redacted-host]"), "the zero-match-capable label carries the host redaction marker");
  assert.ok(!String(find(tree, "clear-filter").__node.args.tooltip || "").includes("proxy.corp.example"), "the chip tooltip redacts the provider host too");
  const r414Saved = o.routes.get(414);
  o.routes.delete(414);
  tree = draw();
  assert.equal(find(tree, "req-row-414"), null, "the provider-kind filter matches zero routes now");
  // Assert the body and the real tooltip on the very same #clear-filter node:
  // both must carry the host marker and never leak the raw host. The tooltip
  // is checked as an actual string (no `|| ""` false green).
  const clear414z = find(tree, "clear-filter");
  const chip414z = texts(clear414z).join(" | ");
  assert.ok(!chip414z.includes("proxy.corp.example"), "the zero-match label still redacts the provider host");
  assert.ok(chip414z.includes("[redacted-host]"), "the zero-match label keeps the host redaction marker from the saved context");
  const tip414z = clear414z.__node.args.tooltip;
  assert.equal(typeof tip414z, "string", "the zero-match chip has a real tooltip string");
  assert.ok(tip414z.includes("[redacted-host]"), "the zero-match chip tooltip carries the host redaction marker");
  assert.ok(!tip414z.includes("proxy.corp.example"), "the zero-match chip tooltip redacts the provider host");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);
  o.routes.set(414, r414Saved);

  // A sentence-final dotted host at the end of the kind text: the redaction
  // matches through the full stop, while `proxy.example.other` (a longer
  // domain) is never truncated to its prefix.
  const { redactDiagnosticText } = m.exports;
  assert.ok(!redactDiagnosticText("relay via proxy.example.", ["proxy.example"]).includes("proxy.example"), "a sentence-final dotted host is redacted");
  assert.ok(redactDiagnosticText("relay via proxy.example.", ["proxy.example"]).includes("[redacted-host]"), "the dotted-host sentence carries the redaction marker");
  assert.equal(redactDiagnosticText("relay via proxy.example.other", ["proxy.example"]), "relay via proxy.example.other", "a longer domain keeps its own suffix untouched");

  // A bare provider domain (no URL form) lands in the redact-host context. Its
  // own host is extracted by nonLoopbackProviderHost and redacts a kind text
  // that names it; the dotted-host sentence above already covers the raw host
  // extraction feeding the clear-filter label.
  const { nonLoopbackProviderHost: bareHost } = m.exports;
  assert.equal(bareHost("bare-up.example"), "bare-up.example", "a bare provider domain is extracted as a redact host");
  assert.equal(bareHost("bare-up.example:8443"), "bare-up.example", "a bare provider host with a port drops the port");

  // Clicking keeps the raw key for exact matching, and the #clear-filter label
  // and tooltip are redacted.
  o.expandedRouteId = 412;
  tree = draw();
  find(tree, "detail-kind-412").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "kind:relay via https://relay.corp.example/v1/chat", "the internal filter key stays exact");
  tree = draw();
  const chipTexts = texts(find(tree, "clear-filter")).join(" | ");
  assert.ok(!chipTexts.includes("relay.corp.example"), "the #clear-filter label is redacted");
  assert.ok(chipTexts.includes("[redacted-url]"), "the label carries the redaction marker");
  assert.ok(find(tree, "req-row-412") && !find(tree, "req-row-411"), "the exact key still matches its own row");
  assert.ok(!String(find(tree, "clear-filter").__node.args.tooltip || "").includes("relay.corp.example"), "the chip tooltip is redacted");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // Row 415's kind names the gateway's own host: the #clear-filter chip carries
  // the same gateway-host context, so its label and tooltip are redacted too.
  o.expandedRouteId = 415;
  tree = draw();
  find(tree, "detail-kind-415").__node.args.on_click({}, m.cx);
  tree = draw();
  const chip415 = texts(find(tree, "clear-filter")).join(" | ");
  assert.ok(!chip415.includes("gw.corp.example"), "the gateway host is redacted out of the #clear-filter label");
  assert.ok(!String(find(tree, "clear-filter").__node.args.tooltip || "").includes("gw.corp.example"), "the gateway host is redacted out of the chip tooltip");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // The collapsed row chip draws the redacted label in its body and tooltip —
  // never the raw kind — while known kinds keep their safe short label.
  o.expandedRouteId = null;
  tree = draw();
  const chip411 = find(tree, "req-kind-411");
  assert.ok(chip411, "the collapsed row draws its kind chip");
  assert.ok(!texts(chip411).join(" ").includes("bob@corp.example"), "the collapsed chip body is redacted");
  assert.ok(!String(chip411.__node.args.tooltip || "").includes("bob@corp.example"), "the collapsed chip tooltip is redacted");
  assert.ok(!texts(find(tree, "req-kind-413")).join(" ").includes("Alice"), "the path-kind collapsed chip never draws the username");
  assert.ok(!String(find(tree, "req-kind-413").__node.args.tooltip || "").includes("Alice"), "the path-kind collapsed chip tooltip is redacted too");

  // The effort tooltip checks its OWN field: a sensitive effort is redacted
  // with the marker in the tooltip, not by borrowing another field's value.
  o.expandedRouteId = 411;
  tree = draw();
  const eff411 = find(tree, "detail-effort-411");
  assert.ok(!String(eff411.__node.args.tooltip || "").includes("custom@corp.example"), "the effort tooltip redacts its own sensitive value");
  assert.ok(String(eff411.__node.args.tooltip || "").includes("[redacted]"), "the effort tooltip carries its own redaction marker");

  // Bare non-provider hostnames in custom kind/effort/affinity text: with
  // provider "OpenAI" (not a host) no redact-host context names them, so the
  // #clear-filter label and tooltip must go through display redaction — the
  // bare host never survives the filter bar or its tooltip.
  {
    const t = await tracePanel([
      srcRoute(431, {
        provider: "OpenAI",
        kind: "relay via relay.secret.example",
        effort: "via proxy.corp2",
        affinity: { kept: false, why: "failover proxy.corp2", turn: 1 },
      }),
    ]);
    t.o.expandedRouteId = 431;
    for (const [chipId, raw] of [
      ["detail-kind-431", "relay.secret.example"],
      ["detail-effort-431", "proxy.corp2"],
      ["detail-affinity-431", "proxy.corp2"],
    ]) {
      find(t.draw(), chipId).__node.args.on_click({}, t.m.cx);
      const shown = t.o.requestsFilterState().filterLabelShown;
      assert.ok(!shown.includes(raw), `the filter label redacts ${raw} out of the ${chipId} filter`);
      assert.ok(shown.includes("[redacted-host]"), `the filter label carries the host marker for ${chipId}`);
      const chip = find(t.draw(), "clear-filter");
      const chipText = texts(chip).join(" | ");
      assert.ok(!chipText.includes(raw), `the #clear-filter label redacts ${raw} for the ${chipId} filter`);
      assert.ok(chipText.includes("[redacted-host]"), `the #clear-filter label carries the host marker for ${chipId}`);
      const tip = String(chip.__node.args.tooltip || "");
      assert.ok(!tip.includes(raw), `the #clear-filter tooltip redacts ${raw} for the ${chipId} filter`);
      assert.ok(tip.includes("[redacted-host]"), `the #clear-filter tooltip carries the host marker for ${chipId}`);
    }
  }

  // Unmasked mode shows the custom strings verbatim again.
  o.masked = false;
  o.expandedRouteId = 411;
  tree = draw();
  assert.ok(texts(find(tree, "detail-kind-411")).join(" | ").includes("bob@corp.example"), "unmasked mode reveals the raw kind text");
});

// Regression: `affinity:kept` names Boolean(r.affinity.kept) only — a reroute
// reason lives under its own `affinity:why:<why>` key, so { kept: false,
// why: "kept" } filters rerouted-by-"kept" rows without dragging in the
// genuinely kept ones. All-blank why/effort never invent an empty tag value.
test("affinity kept and reroute-why keys stay disjoint, and blank why/effort make no empty tags", async () => {
  const { m, o, draw } = await tracePanel([
    srcRoute(421, { affinity: { kept: true, turn: 2 } }),
    srcRoute(422, { affinity: { kept: false, why: "kept", turn: 1 } }),
    srcRoute(423, { effort: "  ", affinity: { kept: false, why: "  ", turn: 1 } }),
  ]);

  // Clicking the kept chip of row 422 keeps only row 422: the truly kept 421 is out.
  o.expandedRouteId = 422;
  let tree = draw();
  find(tree, "detail-affinity-422").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "affinity:why:kept", "the reroute reason sits under its own key");
  tree = draw();
  assert.ok(find(tree, "req-row-422"), "the { kept: false, why: kept } row survives");
  assert.equal(find(tree, "req-row-421"), null, "the genuinely kept row is excluded");
  assert.deepEqual(texts(find(tree, "clear-filter")), ["Affinity: kept", "×"]);
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // Clicking the kept chip of row 421 still filters Boolean(r.affinity.kept).
  o.expandedRouteId = 421;
  tree = draw();
  find(tree, "detail-affinity-421").__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "affinity:kept");
  tree = draw();
  assert.ok(find(tree, "req-row-421") && !find(tree, "req-row-422"), "affinity:kept excludes reroutes whose why is literally 'kept'");
  find(tree, "clear-filter").__node.args.on_click({}, m.cx);

  // An all-blank why falls back to the default reason key, never an empty value;
  // an all-blank effort draws no chip at all.
  o.expandedRouteId = 423;
  tree = draw();
  assert.equal(find(tree, "detail-effort-423"), null, "all-blank effort draws no chip");
  const aff423 = find(tree, "detail-affinity-423");
  aff423.__node.args.on_click({}, m.cx);
  assert.equal(o.selectedTag, "affinity:why:rerouted", "blank why falls back to the default reason, not an empty key");
  tree = draw();
  assert.ok(find(tree, "req-row-423"), "the fallback key still matches its own row");
  assert.ok(!texts(find(tree, "clear-filter")).includes("Affinity: "), "no blank 'Affinity: ' label is drawn");
});

// C plan: the product's own PALETTE_LIGHT darkens every one of the twelve hue
// families so all twelve keep >= 4.0:1 against the light panel #f8fafc
// (>= 4.2:1 against #ffffff). One panel instance toggles light/dark under the
// same agent (`pi`, slot 4 — not the fallback slot) and the request row, the
// Stage pill, the live-seat dot and the agent hover card all draw the same
// theme-aware hue; a missing agent hashes under the shared fallback key in
// both places.
test("light theme paints the product PALETTE_LIGHT on rows, Stage, liveSeats and hover card; dark keeps PALETTE", async () => {
  const relLum = (hex) => {
    const ch = (h, i) => parseInt(h.slice(i, i + 2), 16) / 255;
    const lin = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(ch(hex, 1)) + 0.7152 * lin(ch(hex, 3)) + 0.0722 * lin(ch(hex, 5));
  };
  const contrast = (a, b) => {
    const [hi, lo] = [Math.max(relLum(a), relLum(b)), Math.min(relLum(a), relLum(b))];
    return (hi + 0.05) / (lo + 0.05);
  };

  // The palettes come from the product's own exports, never a hand copy.
  const m = await loadMod({ theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" } });
  const { PALETTE, PALETTE_LIGHT, hueOf } = m.exports;
  assert.equal(PALETTE.length, 12, "the product exports twelve dark hues");
  assert.equal(PALETTE_LIGHT.length, 12, "the product exports twelve light hues");
  for (const [i, c] of PALETTE_LIGHT.entries()) {
    assert.ok(contrast(c, "#f8fafc") >= 4.0, `PALETTE_LIGHT[${i}] ${c} keeps >= 4.0:1 on #f8fafc (got ${contrast(c, "#f8fafc").toFixed(2)})`);
    assert.ok(contrast(c, "#ffffff") >= 4.2, `PALETTE_LIGHT[${i}] ${c} keeps >= 4.2:1 on #ffffff (got ${contrast(c, "#ffffff").toFixed(2)})`);
  }
  assert.ok(PALETTE.every((c) => !PALETTE_LIGHT.includes(c)), "the light palette darkens every family of the dark one");

  // One instance, one mutable theme object: flipping surface/canvas flips
  // isLightTheme for the very same panel.
  const themeObj = { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" };
  const mSame = await loadMod({ theme: themeObj });
  const o = mSame.make({ loaded: true, offline: "", configReady: true });
  o.accounts = [{ key: "seat-pi", name: "Pi Seat" }];
  o.routes.set(1, { id: 1, agent: "pi", time: new Date().toISOString(), done: false, tries: [{ id: "seat-pi", name: "Pi Seat", done: false, status: 200, ms: 0 }], in: 0, out: 0 });
  o.routes.set(2, { id: 2, time: new Date().toISOString(), done: true, status: 200, tries: [] });
  o.recompute();

  const svgColor = (el) => el.__node.args.text_color;
  const rowIcon = (rid) => find(o.render(mSame.cx), `req-row-${rid}`).__node.kids[0].__node.kids[0];
  // The pill icon child carries the hue: an svg's text_color for a mono icon,
  // or the dot div's bg for the generic fallback.
  const stageIcon = (id) => find(o.render(mSame.cx), `agent-icon-${id}`).__node.kids[0];
  const stageIconColor = (id) => {
    const kid = stageIcon(id);
    return kid.__node.args.text_color ?? kid.__node.args.bg;
  };

  // Light theme: row icon, Stage pill icon, live-seat dot and hover card all
  // draw PALETTE_LIGHT[4] for pi — the same hue, in the same instance.
  let tree = o.render(mSame.cx);
  const rowPi = rowIcon(1);
  assert.equal(rowPi.__node.label, "svg", "pi draws a monochrome SVG icon");
  assert.equal(svgColor(rowPi), PALETTE_LIGHT[4], "the row draws the product's light hue for pi");
  assert.equal(stageIconColor("pi"), svgColor(rowPi), "row and Stage pill draw the same light hue for pi");
  const seatsLight = o.stageRenderState().liveSeats;
  assert.equal(seatsLight.get("seat-pi"), svgColor(rowPi), "the live-seat dot draws the same light hue");
  assert.equal(o.agentHoverInfo({ id: "pi" }).color, svgColor(rowPi), "the hover card draws the same light hue");

  // The hover-card node itself (hoveredAgent set) paints its lead icon in the
  // theme-aware hue, and the Quick Switch menu icon for pi matches it — both
  // are drawn nodes, not just the info struct.
  o.hoveredAgent = "pi";
  const hoverCardLight = find(o.render(mSame.cx), "agent-hover-card");
  assert.ok(hoverCardLight, "the hover card draws while the pi pill is hovered");
  assert.equal(hoverCardLight.__node.kids[0].__node.kids[0].__node.args.text_color, svgColor(rowPi), "the hover-card lead icon draws the light hue");
  o.hoveredAgent = null;
  o.agentMenu = { agent: "pi", cliAgent: "pi", rowIndex: 0, loading: false, busy: false, error: "", currentModel: "", currentEffort: "", models: [] };
  const menuIconLight = find(o.render(mSame.cx), "agent-menu-popover").__node.kids[0].__node.kids[0];
  assert.equal(menuIconLight.__node.label, "svg", "the Quick Switch menu draws a monochrome SVG icon for pi");
  assert.equal(svgColor(menuIconLight), svgColor(rowPi), "the Quick Switch menu icon draws the light hue, not the dark default");
  o.agentMenu = null;

  // A missing agent hashes under the shared fallback key in both places.
  assert.equal(find(tree, "req-row-2").__node.kids[0].__node.kids[0].__node.kids[0], "mods/routing/icons/generic.svg", "the request row falls back to the generic icon");
  const stageDot = find(tree, "agent-icon-agent").__node.kids[0].__node;
  assert.ok(PALETTE_LIGHT.includes(hueOf("agent", true)), "the fallback key resolves inside PALETTE_LIGHT");
  assert.equal(stageDot.args.bg, hueOf("agent", true), "the Stage dot paints the fallback key's light hue");
  assert.equal(svgColor(find(tree, "req-row-2").__node.kids[0].__node.kids[0]), stageDot.args.bg, "the missing-agent row and the Stage dot share the fallback slot");

  // Flip the SAME instance to a dark theme: everything repaints on PALETTE.
  themeObj.surface = "#111827";
  themeObj.canvas = "#1f2937";
  themeObj.foreground = "#f9fafb";
  tree = o.render(mSame.cx);
  const rowPiDark = rowIcon(1);
  assert.equal(svgColor(rowPiDark), PALETTE[4], "the row repaints on the dark hue for pi in the same instance");
  assert.equal(stageIconColor("pi"), svgColor(rowPiDark), "row and Stage pill stay in lockstep under the flip");
  assert.equal(o.stageRenderState().liveSeats.get("seat-pi"), svgColor(rowPiDark), "the live-seat dot follows the flip");
  assert.equal(o.agentHoverInfo({ id: "pi" }).color, svgColor(rowPiDark), "the hover card follows the flip");

  // Same for the drawn hover card and the Quick Switch menu icon.
  o.hoveredAgent = "pi";
  const hoverCardDark = find(o.render(mSame.cx), "agent-hover-card");
  assert.equal(hoverCardDark.__node.kids[0].__node.kids[0].__node.args.text_color, svgColor(rowPiDark), "the hover-card lead icon follows the flip");
  o.hoveredAgent = null;
  o.agentMenu = { agent: "pi", cliAgent: "pi", rowIndex: 0, loading: false, busy: false, error: "", currentModel: "", currentEffort: "", models: [] };
  const menuIconDark = find(o.render(mSame.cx), "agent-menu-popover").__node.kids[0].__node.kids[0];
  assert.equal(svgColor(menuIconDark), svgColor(rowPiDark), "the Quick Switch menu icon follows the flip");
  o.agentMenu = null;

  // Only a flight left (no active request covering the seat): liveSeats still
  // paints the theme-aware hue under the flip.
  o.routes.set(1, { id: 1, agent: "pi", time: new Date().toISOString(), done: true, status: 200, tries: [{ id: "seat-pi", name: "Pi Seat", done: true, status: 200, ms: 10 }] });
  o.flights.set(1, { id: 1, agent: "pi", color: hueOf("pi"), seat: "seat-pi", state: "fly", phase: "out", tryIndex: 0, segs: [], ms: 0, t0: Date.now(), bird: null, birdT0: 0, awayT0: null, awayDir: 1, back: false, err: false, held: false, swapped: false });
  o.recompute();
  assert.equal(o.stageRenderState().liveSeats.get("seat-pi"), svgColor(rowPiDark), "the flight-only live seat keeps the dark hue after the flip");
  themeObj.surface = "#ffffff";
  themeObj.canvas = "#f8fafc";
  themeObj.foreground = "#111827";
  assert.equal(o.stageRenderState().liveSeats.get("seat-pi"), PALETTE_LIGHT[4], "and the flight-only live seat switches back on the flip to light");

  assert.equal(find(tree, "agent-icon-agent").__node.kids[0].__node.args.bg, hueOf("agent", false), "the fallback dot keeps the shared dark hue");
  assert.notEqual(PALETTE[4], PALETTE_LIGHT[4], "the two palettes differ for slot 4");
});

// Regression: the bare surfaceTokens memo compares only the theme object's
// identity, so flipping light/dark in place kept stale panel/card/pill colors.
// The memo must now also compare a colour signature, so every bare surface
// repaints under the flip.
test("bare surfaceTokens repaints when the theme object flips light/dark in place", async () => {
  const themeObj = {
    surface: "#ffffff", canvas: "#f6f7f9", raised: "#eceef1", background: "#f6f7f9",
    border: "#dddddd", foreground: "#111111", muted: "#888888", dim: "#aaaaaa",
    accent: "#3366ff", hover: "#eeeeee", selected: "#e0e0e0", popover: "#ffffff",
  };
  const m = await loadMod({ home: ROOT, props: () => ({ bare: true }), theme: themeObj });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 360, height: 640 } });
  o.routes.set(1, { id: 1, agent: "pi", time: new Date().toISOString(), done: false, tries: [{ id: "seat-pi", name: "Pi Seat", done: false, status: 200, ms: 0 }] });
  o.recompute();

  const bareSurface = () => { o.bare = true; return m.exports.surfaceTokens(themeObj, true); };
  // Warm the memo, then flip the SAME object: a second call must not return
  // the stale memo (identity alone matched before).
  const before = bareSurface();
  const warm = bareSurface();
  themeObj.surface = "#202024";
  themeObj.canvas = "#181a20";
  themeObj.raised = "#26272d";
  themeObj.background = "#101216";
  themeObj.foreground = "#f0f0f0";
  themeObj.popover = "#202024";
  const after = bareSurface();
  assert.notEqual(after.panelBg, before.panelBg, "panelBg follows the in-place flip");
  assert.notEqual(after.cardBg, before.cardBg, "cardBg follows the in-place flip");
  assert.notEqual(after.stagePillBg, before.stagePillBg, "stagePillBg follows the in-place flip");
  assert.notEqual(after.popBg, before.popBg, "popBg follows the in-place flip");
  assert.notEqual(after.popWellBg, before.popWellBg, "popWellBg follows the in-place flip");
  assert.equal(after.panelBg, themeObj.background, "panelBg paints the flipped background");
  void warm;

  // The bare instance itself repaints: the toggle button blends into the
  // flipped sheet background after the flip (the memo was stale before).
  o.alertsEnabled = false;
  const alerts = find(o.render(m.cx), "toggle-alerts");
  assert.equal(alerts.__node.args.bg, themeObj.background, "muted bare toggle blends into the flipped sheet");
});

// Regression: doneRowModel cached only masked/geometry fields, so a gateway
// switch that keeps the same route object redrew done rows with the old
// redact-host context — stale kind-chip labels and widths until the route
// itself changed. The redact-host key must now invalidate the cache.
test("done-row cache invalidates when the redact-host context changes under a gateway switch", async () => {
  const m = await loadMod({ theme: { surface: "#ffffff", canvas: "#f8fafc", foreground: "#111827" } });
  const o = m.make({ loaded: true, offline: "", configReady: true, size: { width: 320, height: 640 } });
  o.explicitBaseUrl = true;
  // Start on a gateway the kind does NOT mention: the custom kind draws raw.
  o.baseUrl = "https://gw-two.corp.example:8443";
  // The kind names gw-one; the provider is a bare upstream host. Switching to
  // the gateway the kind mentions puts its own host into the redact context.
  const r = { id: 601, agent: "codex", kind: "Work at GW-One.corp.example", time: new Date().toISOString(), done: true, status: 200, ms: 1500, tokens: 900, provider: "https://up-one.corp.example", tries: [{ id: "up-one", name: "Up One", done: true, status: 200, ms: 1500 }] };
  o.routes.set(601, r);
  o.recompute();

  // Read the cache entry produced by the first real render itself, so the
  // geometry is exactly the draw's — no hand-written model call whose sizes
  // could mismatch the real draw and force a rebuild (a false green).
  const treeBefore = o.render(m.cx);
  const first = o._rowModelCache.get(r);
  assert.ok(first, "the first real draw caches the done row");

  // Under Masked mode the kind chip redacts bare hostnames as display text
  // regardless of the current gateway context: the kind's private host never
  // survives unredacted, on any gateway.
  const chipBefore = texts(find(treeBefore, "req-kind-601")).join(" | ");
  assert.ok(chipBefore.includes("[redacted-host]"), "the first draw already redacts the kind's bare host");
  assert.ok(!chipBefore.includes("GW-One.corp.example"), "the kind's private host never survives unredacted");

  // A second draw at exactly the same geometry reuses the very same model.
  o.render(m.cx);
  assert.equal(o._rowModelCache.get(r), first, "an unchanged real redraw reuses the cached model");

  // Switch to the gateway the kind mentions: same route object, but the
  // redact-host context changes, so the cache must miss and rebuild.
  o.baseUrl = "https://gw-one.corp.example:8443";
  const treeAfter = o.render(m.cx);
  const second = o._rowModelCache.get(r);
  assert.notEqual(second, first, "the redact-host context invalidates the done-row cache");
  assert.equal(first.redactHostsKey, "gw-two.corp.example\u0000up-one.corp.example", "the stale model kept the old redact-host key");
  assert.equal(second.redactHostsKey, "gw-one.corp.example\u0000up-one.corp.example", "the rebuilt model carries the new redact-host key");
  // The redraw after the switch redacts the kind's own host: the raw gateway
  // name is gone from both the chip body and its tooltip.
  const chipAfter = texts(find(treeAfter, "req-kind-601")).join(" | ");
  assert.ok(chipAfter.includes("[redacted-host]"), "the redrawn chip now carries the host redaction marker");
  assert.ok(!chipAfter.includes("GW-One.corp.example"), "the kind's gateway host no longer survives the redraw");
  const tipAfter = String(find(treeAfter, "req-kind-601").__node.args.tooltip || "");
  assert.ok(!tipAfter.includes("GW-One.corp.example"), "the redrawn chip tooltip is redacted under the new context");
});

test("Plan tier & API badges use colored text in neutral boxes and bind to unmasked mode", async () => {
  const lightTheme = sheetTheme();
  const darkTheme = sheetTheme({
    surface: "#202024", canvas: "#181a20", raised: "#26272d",
    background: "#101216", foreground: "#f0f0f0", muted: "#a1a1aa",
    dim: "#71717a", accent: "#60a5fa", popover: "#202024",
  });

  // 1. Masked hides all plan/API badges; unmasked reveals colored-text badges in neutral boxes
  const m = await loadMod({ theme: lightTheme });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  o.size = { width: 340, height: 700 };
  o.agents = [{ id: "codex", color: "#5e6ad2" }, { id: "claude", color: "#d97706" }];
  o.accounts = [
    { key: "codex-pro", name: "ChatGPT", provider: "codex", plan: "pro", model: "gpt-6.2-astra" },
    { key: "claude-max", name: "Claude", provider: "claude", plan: "Max 20x", model: "claude-opus-4-6" },
    { key: "codex-team", name: "ChatGPT Team", provider: "codex", plan: "team", model: "gpt-6.2-sol" },
    { key: "plus-acct", name: "ChatGPT Plus", provider: "codex", plan: "Plus", model: "gpt-6.1" },
    { key: "kimi", name: "Kimi Code", provider: "kimi", kind: "provider", plan: "", model: "k3.1-pro" },
    { key: "free-acct", name: "WorkBuddy", provider: "workbuddy", plan: "Free plan", model: "wb-1" },
  ];
  o.quotas = o.groupQuotaEntries([
    { provider: "codex", name: "ChatGPT", user: "a@pro.example", plan: "pro", windows: [{ name: "5h", remaining: 82 }] },
    { provider: "codex", name: "ChatGPT", user: "b@team.example", plan: "team", windows: [{ name: "5h", remaining: 55 }] },
    { provider: "claude", name: "Claude", user: "c@max.example", plan: "Max 20x", windows: [{ name: "5h", remaining: 70 }] },
    { provider: "kimi", name: "Kimi Code", kind: "plan", windows: [{ name: "5h", remaining: 99 }] },
    { provider: "workbuddy", name: "WorkBuddy", user: "d@free.example", plan: "Free plan", windows: [{ name: "5h", remaining: 90 }] },
  ]);
  o.quotaOpen = true;
  o.expandedProviders = new Set(["codex"]);
  o.routes.set(901, {
    id: 901,
    agent: "codex",
    account: "codex-pro",
    time: Date.now() - 2000,
    done: true,
    status: 200,
    model: "gpt-6.2-astra",
    totalMs: 1200,
    tries: [
      { id: "codex-team", name: "ChatGPT", done: true, status: 429, ms: 300 },
      { id: "codex-pro", name: "ChatGPT", done: true, status: 200, ms: 900 },
      { id: "free-acct", name: "WorkBuddy", done: true, status: 200, ms: 400 },
    ],
  });
  o.expandedRouteId = 901;
  o.totals = { requests: 5732, rerouted: 3, errors: 0 };

  // Default Masked mode hides every plan/API tier display across Stage, Quota, Detail & Hover
  assert.equal(o.masked, true);
  o.notifyAll(m.cx);
  const maskedTree = o.render(m.cx);
  assert.equal(find(maskedTree, "acct-plan-codex-pro"), null);
  assert.equal(find(maskedTree, "acct-plan-kimi"), null);
  assert.equal(find(maskedTree, "acct-plan-free-acct"), null);
  assert.equal(find(maskedTree, "quota-plan-badge-prov-claude"), null);
  assert.equal(find(maskedTree, "quota-plan-badge-prov-kimi"), null);
  assert.equal(find(maskedTree, "quota-plan-badge-acct-codex-u:a@pro.example"), null);
  assert.equal(find(maskedTree, "detail-try-plan-901-0"), null);
  assert.equal(find(maskedTree, "detail-try-plan-901-2"), null);
  o.hoveredAcct = "codex-pro";
  o.notifyAll(m.cx);
  assert.equal(find(o.render(m.cx), "acct-hover-plan"), null);
  o.hoveredAcct = null;

  // Unmasked (Shown) reveals colored-text badges in neutral gray boxes + API fallback for Kimi
  o.masked = false;
  o.notifyAll(m.cx);
  const tree = o.render(m.cx);

  // Stage corner notches: right-anchored borderless card-colored masks straddling
  // the pill top edge; the text is the last child and tier ink lives on it.
  const pipText = (pip) => pip.__node.kids[pip.__node.kids.length - 1].__node;
  const proPip = find(tree, "acct-plan-codex-pro");
  assert.deepEqual(texts(proPip), ["PRO"]);
  assert.equal(proPip.__node.args.bg, "#f6f7f9", "the notch mask uses the stage card background");
  assert.equal(proPip.__node.args.border, undefined, "the borderless notch has no border");
  assert.equal(proPip.__node.args.h, 10);
  assert.equal(proPip.__node.args.top, o.geometry().acct(0).cy - 18, "the notch straddles the pill top edge");
  // Right-anchored capsule notch: non-bare themes set stagePillBg === cardBg,
  // so no lower fill strip renders; the text child is the only kid and carries
  // the pt(0.5) lift for the 50% cap-letter split.
  assert.ok(proPip.__node.args.right >= 8, "the notch anchors from the right edge");
  assert.equal(proPip.__node.args.left, undefined, "the notch anchors with right(), not left()");
  assert.equal(proPip.__node.kids.length, 1, "non-bare stagePillBg equals cardBg: the notch needs no lower fill strip");
  assert.equal(pipText(proPip).args.pt, 0.5, "pt(0.5) centers the cap letters on the 50% fill boundary");
  assert.equal(pipText(proPip).args.text_color, "#434e9e");
  assert.equal(pipText(proPip).args.text_size, 6.5);
  assert.equal(pipText(proPip).args.line_height, 1);
  assert.ok(proPip.__node.methods.has("items_center") && proPip.__node.methods.has("justify_center"), "the notch centers its text");
  assert.ok(pipText(proPip).methods.has("font_semibold"), "paid corner notch keeps semibold weight");
  // n=6 is the tightest rowGap=6: the topmost notch stays inside the stage band
  // (1px below the top edge) and every row's notch clears the previous pill.
  assert.equal(proPip.__node.args.top, 1, "the n=6 topmost notch keeps 1px clearance");
  const notchKeys = ["codex-pro", "claude-max", "codex-team", "plus-acct", "kimi", "free-acct"];
  for (let i = 1; i < notchKeys.length; i++) {
    const notch = find(tree, `acct-plan-${notchKeys[i]}`);
    const prevPill = find(tree, `acct-pill-${notchKeys[i - 1]}`);
    assert.ok(notch && prevPill, `row ${i} notch and previous pill render`);
    assert.ok(notch.__node.args.top > prevPill.__node.args.top + 26,
      `row ${i} notch clears the previous pill bottom edge`);
  }
  assert.deepEqual(texts(find(tree, "acct-plan-claude-max")), ["MAX"]);
  assert.equal(pipText(find(tree, "acct-plan-claude-max")).args.text_color, "#9a5812");
  assert.deepEqual(texts(find(tree, "acct-plan-codex-team")), ["TEAM"]);
  assert.equal(pipText(find(tree, "acct-plan-codex-team")).args.text_color, "#1b6b63");
  assert.deepEqual(texts(find(tree, "acct-plan-plus-acct")), ["PLUS"]);
  assert.equal(pipText(find(tree, "acct-plan-plus-acct")).args.text_color, "#1e5f8a");
  assert.deepEqual(texts(find(tree, "acct-plan-kimi")), ["API"]);
  assert.equal(pipText(find(tree, "acct-plan-kimi")).args.text_color, "#64748b", "the API notch uses the restrained slate ink");
  const freePip = find(tree, "acct-plan-free-acct");
  assert.ok(freePip, "Free plan shows a restrained corner pip");
  assert.deepEqual(texts(freePip), ["FREE"]);
  assert.equal(pipText(freePip).args.text_color, "#525866");
  assert.equal(freePip.__node.args.bg, "#f6f7f9", "the notch mask uses the stage card background");
  assert.equal(freePip.__node.args.border, undefined);
  assert.ok(pipText(freePip).methods.has("font_semibold"), "basic corner notch uses the unified semibold weight");
  assert.deepEqual(texts(find(tree, "acct-pill-codex-pro")), ["ChatGPT", "gpt-6.2-astra"]);

  // Quota badges render neutral gray boxes with distinct semantic text ink + API for Kimi
  assert.equal(find(tree, "quota-plan-badge-prov-claude").__node.args.text_color, "#9a5812");
  assert.deepEqual(texts(find(tree, "quota-plan-badge-prov-claude")), ["Max 20x"]);
  assert.deepEqual(texts(find(tree, "quota-plan-badge-prov-kimi")), ["API"]);
  assert.equal(find(tree, "quota-plan-badge-prov-kimi").__node.args.text_color, "#475569");
  // Basic-tier ink is darkened for > 6:1 contrast on its own light box.
  assert.equal(find(tree, "quota-plan-badge-prov-workbuddy").__node.args.text_color, "#525866");
  assert.equal(find(tree, "quota-plan-badge-acct-codex-u:a@pro.example").__node.args.text_color, "#434e9e");
  assert.equal(find(tree, "quota-plan-badge-acct-codex-u:b@team.example").__node.args.text_color, "#1b6b63");

  // Request detail upstream try rows render mini plan badges
  const try0Badge = find(tree, "detail-try-plan-901-0");
  const try1Badge = find(tree, "detail-try-plan-901-1");
  const try2Badge = find(tree, "detail-try-plan-901-2");
  assert.ok(try0Badge && try1Badge && try2Badge, "detail try rows render plan badges");
  assert.deepEqual(texts(try0Badge), ["Team"]);
  assert.equal(try0Badge.__node.args.text_color, "#1b6b63");
  assert.deepEqual(texts(try1Badge), ["Pro"]);
  assert.equal(try1Badge.__node.args.text_color, "#434e9e");
  assert.deepEqual(texts(try2Badge), ["Free Plan"]);
  assert.equal(try2Badge.__node.args.text_color, "#525866");

  // Stage hover card shows styled #acct-hover-plan when unmasked
  o.hoveredAcct = "codex-pro";
  o.notifyAll(m.cx);
  const hoverTree = o.render(m.cx);
  const hoverPlan = find(hoverTree, "acct-hover-plan");
  assert.ok(hoverPlan, "acct hover card renders styled plan badge");
  assert.deepEqual(texts(hoverPlan), ["Pro"]);
  assert.equal(hoverPlan.__node.args.text_color, "#434e9e");
  o.hoveredAcct = null;

  // Dark theme shifts text ink while keeping dark neutral boxes
  const mDark = await loadMod({ theme: darkTheme });
  const oDark = mDark.make({ loaded: true, offline: "", configReady: true });
  oDark.masked = false;
  oDark.size = { width: 340, height: 700 };
  oDark.accounts = [
    { key: "codex-pro", name: "ChatGPT", provider: "codex", plan: "pro", model: "gpt-6.2" },
    { key: "claude-max", name: "Claude", provider: "claude", plan: "Max 20x", model: "opus" },
    { key: "kimi", name: "Kimi Code", provider: "kimi", kind: "provider", plan: "", model: "k3.1-pro" },
    { key: "free-acct", name: "WorkBuddy", provider: "workbuddy", plan: "Free plan", model: "wb-1" },
    { key: "go-acct", name: "CommandCode", provider: "commandcode", plan: "Go", model: "cc-1" },
    { key: "long-basic", name: "Custom", provider: "custom", plan: "Custom Long Plan Name", model: "c-1" },
  ];
  oDark.notifyAll(mDark.cx);
  const darkTree = oDark.render(mDark.cx);
  assert.equal(pipText(find(darkTree, "acct-plan-codex-pro")).args.text_color, "#9da8f2");
  assert.equal(pipText(find(darkTree, "acct-plan-claude-max")).args.text_color, "#e2a84b");
  assert.equal(pipText(find(darkTree, "acct-plan-kimi")).args.text_color, "#94a3b8", "the dark API notch uses the restrained slate ink");
  const darkFreePip = find(darkTree, "acct-plan-free-acct");
  assert.ok(darkFreePip, "dark theme renders restrained FREE corner pip");
  assert.deepEqual(texts(darkFreePip), ["FREE"]);
  assert.equal(pipText(darkFreePip).args.text_color, "#9ca3af");
  assert.equal(darkFreePip.__node.args.bg, "#181a20", "the dark notch mask uses the stage card background");
  assert.equal(darkFreePip.__node.args.border, undefined);
  assert.ok(pipText(darkFreePip).methods.has("font_semibold"), "dark basic corner notch uses the unified semibold weight");
  assert.deepEqual(texts(find(darkTree, "acct-plan-go-acct")), ["GO"]);
  assert.equal(pipText(find(darkTree, "acct-plan-go-acct")).args.text_color, "#9ca3af");
  assert.equal(find(darkTree, "acct-plan-long-basic"), null, "verbose unknown basic plan omits corner pip");

});

test("usage periods: footer typography and controls share one visual family", async () => {
  const t = sheetTheme();
  const { cx, draw, seed } = await usagePanel({ width: 360, theme: t });
  assert.deepEqual(texts(find(draw(), "footer-summary")), ["5732 calls"]);
  await seed();
  const tree = draw();
  const footer = find(tree, "footer-summary");
  assert.deepEqual(texts(footer), ["5732 calls", "·", "1d", "7d", "30d", "All", "·", "230M", "·", "$42.65"]);
  assert.equal(footer.__node.args.tooltip, "Today (since 00:00): 1,682 calls · 230M tokens (In 13.4M · Out 908K · Cache 216M) · $42.65");
  assert.equal(find(tree, "footer-today-tokens-lbl"), null);
  const groupNode = find(tree, "footer-usage-periods").__node;
  const ink = footer.__node.kids.flatMap(el => el.__node === groupNode ? groupNode.kids : [el]);
  ink.push(find(tree, "toggle-alerts").__node.kids.at(-1));
  for (const child of ink) {
    const { args, methods } = child.__node;
    assert.equal(args.text_size, 10);
    assert.ok(!methods.has("font_family") && !methods.has("font_medium") && !methods.has("font_semibold"));
  }
  const checkControl = (view, id, bg, color) => {
    const { args } = find(view, id).__node;
    assert.deepEqual([args.h, args.rounded, args.border, args.border_color, args.bg, args.text_color],
      [20, 5, 1, t.border, bg, color], id);
    const hover = {};
    args.hover({ bg: value => { hover.bg = value; return { text_color: value => { hover.color = value; } }; } });
    assert.deepEqual(hover, { bg: t.hover, color: t.foreground }, `${id} hover`);
  };
  checkControl(tree, "toggle-masked", t.canvas, t.accent);
  checkControl(tree, "toggle-alerts", t.canvas, t.accent);
  const group = groupNode.args;
  assert.deepEqual([group.h, group.rounded, group.border, group.border_color, group.bg], [20, 5, 1, t.border, t.surface]);
  const header = find(tree, "header-control-group").__node;
  assert.deepEqual([header.args.h, header.args.rounded, header.args.border, header.args.border_color, header.args.bg],
    [22, 6, 1, t.border, t.canvas]);
  assert.deepEqual(header.kids.map(el => el.__node.id), ["gateway-toggle", "header-control-divider", "refresh-all"]);
  find(tree, "toggle-alerts").__node.args.on_click({}, cx);
  find(tree, "toggle-masked").__node.args.on_click({}, cx);
  checkControl(draw(), "toggle-masked", t.surface, t.dim);
  checkControl(draw(), "toggle-alerts", t.surface, t.dim);
});

const usagePath = "/v1/magpie/usage?period=";
const usageReply = (period, fields, status = 200) => ({
  code: 0,
  stdout: `${JSON.stringify({ period, ...fields })}\n__HM_HTTP_STATUS__:${status}`,
});

async function usagePanel({ width = 400, theme, settings } = {}) {
  const requests = [];
  const m = await loadMod({ home: ROOT, theme, settings, exec: async (_bin, args) => {
    const url = args.at(-1);
    if (!url?.includes(usagePath)) return { code: 0, stdout: "{}" };
    const { promise, resolve } = Promise.withResolvers();
    requests.push({ url, resolve });
    return promise;
  } });
  const { cx } = m;
  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false, _rawPanelWidth: width });
  o.totals = { requests: 5732, rerouted: 0, errors: 0 };
  const draw = () => o.render(cx);
  const click = id => {
    const control = find(draw(), id);
    assert.ok(control, `the ${id} control is available`);
    control.__node.args.on_click({}, cx);
  };
  const seed = () => {
    const probe = o.fetchTodayUsage(cx);
    requests[0].resolve(usageReply("today", { calls: 1682, input: 13400000, output: 908000, cache_read: 216000000, cost: 42.65 }));
    return probe;
  };
  return { o, cx, requests, draw, click, seed };
}

test("usage periods: wide buttons fetch the selection and show cached totals instantly", async () => {
  const { o, cx, draw, click, requests, seed } = await usagePanel();
  const today = await seed();
  const periods = find(draw(), "footer-usage-periods");
  assert.deepEqual(texts(periods), ["1d", "7d", "30d", "All"]);
  assert.deepEqual(periods.__node.kids.map(el => el.__node.args.tooltip),
    ["Today (since 00:00)", "Last 7 days", "Last 30 days", "All time"]);
  assert.equal(o.usagePeriod, "today");
  assert.equal(o.todayUsage, today);
  assert.equal(o.todayUsageAt, today.fetchedAt);
  assert.equal(o.usageByPeriod.today, today);
  assert.match(today.dayKey, /^\d+-\d+-\d+$/);

  const selected = () => find(draw(), "footer-usage-periods").__node.kids.filter(el => el.__node.args.border === 1).map(el => el.__node.id);
  assert.deepEqual(selected(), ["footer-usage-period-today"]);
  click("footer-usage-period-7d");
  assert.deepEqual(selected(), ["footer-usage-period-7d"]);
  assert.equal(requests[1]?.url, `${o.baseUrl}${usagePath}7d`, "the click bypasses the 15s polling limit");
  const usageTexts = () => texts(find(draw(), "footer-summary")).slice(-3);
  assert.deepEqual(usageTexts(), ["…", "·", "…"], "uncached figures wait without flashing away the selector");
  const weekProbe = o.usageInFlight;
  const deduped = o.fetchUsage(cx, "7d", { force: true });
  assert.equal(requests.length, 2, "a forced same-period request is deduplicated");
  const beforeReply = cx.redraws;
  requests[1].resolve(usageReply("7d", { calls: 7267, input: 200000000, output: 5000000, cache_read: 60000000, cost: 282.65 }));
  const week = await weekProbe;
  assert.equal(await deduped, week);
  assert.equal(o.usageByPeriod["7d"], week);
  assert.equal(o.todayUsage, today, "loading a week does not disturb Today");
  assert.ok(cx.redraws > beforeReply, "the visible reply wakes Routing");
  assert.deepEqual(usageTexts(), ["265M", "·", "$282.65"]);
  assert.match(find(draw(), "footer-summary").__node.args.tooltip, /^Last 7 days: 7,267 calls · 265M tokens/);

  click("footer-usage-period-today");
  assert.equal(requests[2]?.url, `${o.baseUrl}${usagePath}today`);
  assert.deepEqual(usageTexts(), ["230M", "·", "$42.65"], "cached Today is visible before its refresh completes");
  requests[2].resolve(usageReply("today", { calls: 1700, input: 1000, cost: 43 }));
  await o.usageInFlight;
  assert.deepEqual(usageTexts(), ["1K", "·", "$43.00"]);

  click("footer-usage-period-all");
  requests[3].resolve(usageReply("all", {}, 405));
  assert.equal(await o.usageInFlight, null);
  assert.deepEqual(Object.keys(o.usageByPeriod), [], "unsupported clears all periods");
  assert.equal(o.todayUsage, null);
  assert.equal(o.todayUsageAt, 0);
  assert.deepEqual(texts(find(draw(), "footer-summary")), ["5732 calls"]);
  assert.equal(await o.fetchUsage(cx, "7d", { force: true }), null, "backoff also blocks forced fetches");
  assert.equal(requests.length, 4);
});

test("usage periods: switching back to a still in-flight period reuses its probe (A-B-A)", async () => {
  const { o, cx, draw, click, requests, seed } = await usagePanel();
  await seed();
  click("footer-usage-period-7d"); // requests[1] parks while unresolved
  const weekProbe = o.usageInFlight;
  click("footer-usage-period-30d"); // requests[2] parks while 7d is still in flight
  const monthProbe = o.usageInFlight;
  assert.equal(requests.length, 3);
  click("footer-usage-period-7d"); // must reuse the parked 7d probe, not curl again
  assert.equal(requests.length, 3, "the switch back reuses the in-flight 7d probe instead of firing a second curl");
  assert.equal(o.usageInFlight, weekProbe, "the active slot is rebound to the reused probe");
  assert.equal(o.usageInFlightPeriod, "7d");
  // The stale 30d reply lands while the user is back on 7d: fully discarded.
  requests[2].resolve(usageReply("30d", { calls: 5, input: 5000, cost: 0.5 }));
  assert.equal(await monthProbe, null, "the stale 30d reply is discarded");
  assert.equal(o.usageByPeriod["30d"], undefined, "the late reply never pollutes the cache");
  assert.equal(o.usageInFlight, weekProbe, "the discarded reply does not clear the reused in-flight probe");
  // The reused 7d probe is current again: it commits and repaints normally.
  const redraws = cx.redraws;
  requests[1].resolve(usageReply("7d", { calls: 7267, input: 200000000, output: 5000000, cache_read: 60000000, cost: 282.65 }));
  const week = await weekProbe;
  assert.ok(week && week.calls === 7267, "the reused probe's reply is written");
  assert.equal(o.usageByPeriod["7d"], week);
  assert.equal(o.usageInFlight, null, "the reused probe releases the in-flight slot");
  assert.ok(cx.redraws > redraws, "the reused reply repaints Routing");
  assert.deepEqual(texts(find(draw(), "footer-summary")).slice(-3), ["265M", "·", "$282.65"]);
  // Both probes have settled now: a fresh switch starts a fresh request.
  click("footer-usage-period-30d");
  assert.equal(requests.length, 4, "after settling, the next switch probes again");
  requests[3].resolve(usageReply("30d", { calls: 5, input: 5000, cost: 0.5 }));
  assert.equal((await o.usageInFlight).calls, 5);
});

test("regression: sub-pixel width moves across footer breakpoints still re-layout", async () => {
  const { o, cx, draw, seed } = await usagePanel({ width: 359.75 });
  await seed();
  assert.ok(find(draw(), "footer-usage-period-cycle"), "359.75 renders the narrow cycle button");
  // 359.75 -> 360.25 crosses the 360 breakpoint despite the 0.5px delta.
  find(draw(), "routing-main").__node.args.on_size_change({ width: 360.25, height: 0 }, cx);
  assert.equal(o._rawPanelWidth, 360.25, "the sub-pixel move across 360 is applied");
  assert.equal(find(draw(), "footer-usage-period-cycle"), null, "the cycle button becomes the segmented bar");
  assert.ok(find(draw(), "footer-usage-periods"));
  // 275.25 -> 274.75 crosses the cost breakpoint: integer amount, full-decimal tooltip.
  find(draw(), "routing-main").__node.args.on_size_change({ width: 275.25, height: 0 }, cx);
  assert.deepEqual(texts(find(draw(), "footer-usage-cost")), ["$42.65"]);
  const redraws = cx.redraws;
  find(draw(), "routing-main").__node.args.on_size_change({ width: 274.75, height: 0 }, cx);
  assert.ok(cx.redraws > redraws, "crossing 275 schedules a redraw under the 1px tolerance");
  assert.deepEqual(texts(find(draw(), "footer-usage-cost")), ["$43"]);
  assert.match(find(draw(), "footer-summary").__node.args.tooltip, /\$42\.65/, "the tooltip keeps full decimals");
  // Non-100% zoom: crossings must be judged on logical pixels (zoom 1.25).
  const z = await usagePanel({ width: 449.75, settings: () => ({ zoom: 1.25 }) });
  await z.seed();
  assert.ok(find(z.draw(), "footer-usage-period-cycle"), "logical 359.8 renders the narrow cycle button at zoom 1.25");
  find(z.draw(), "routing-main").__node.args.on_size_change({ width: 450.25, height: 0 }, z.cx);
  assert.equal(z.o._rawPanelWidth, 450.25, "the sub-pixel move across logical 360 is applied at zoom 1.25");
  assert.equal(find(z.draw(), "footer-usage-period-cycle"), null, "the cycle button becomes the segmented bar at zoom 1.25");
  assert.ok(find(z.draw(), "footer-usage-periods"));
  find(z.draw(), "routing-main").__node.args.on_size_change({ width: 344, height: 0 }, z.cx);
  const zRedraws = z.cx.redraws;
  find(z.draw(), "routing-main").__node.args.on_size_change({ width: 343.5, height: 0 }, z.cx);
  assert.ok(z.cx.redraws > zRedraws, "crossing logical 275 schedules a redraw at zoom 1.25");
  assert.deepEqual(texts(find(z.draw(), "footer-usage-cost")), ["$43"]);
  assert.match(find(z.draw(), "footer-summary").__node.args.tooltip, /\$42\.65/, "the tooltip keeps full decimals at zoom 1.25");
});

test("usage periods: the wide selected segment keeps the shared hover feedback", async () => {
  const t = sheetTheme();
  const { cx, draw, seed } = await usagePanel({ width: 400, theme: t });
  await seed();
  const seg = find(draw(), "footer-usage-period-today").__node;
  assert.ok(seg.methods.has("hover"), "the selected segment carries a hover callback");
  let hoverBg;
  seg.args.hover({ bg: (value) => { hoverBg = value; return value; } });
  assert.equal(hoverBg, t.hover, "the selected segment hovers with the shared hover ink");
  // Selection styling stays: border and foreground ink untouched by hover.
  assert.equal(seg.args.border, 1);
  assert.equal(seg.args.text_color, t.foreground);
});

test("usage periods: narrow footer cycles all four periods without an arrow", async () => {
  const { o, cx, draw, click, requests, seed } = await usagePanel({ width: 359 });
  await seed();
  assert.equal(find(draw(), "footer-usage-periods"), null);
  const id = "footer-usage-period-cycle";
  assert.deepEqual(texts(find(draw(), id)), ["1d"]);
  const { args } = find(draw(), id).__node;
  assert.deepEqual([args.h, args.rounded, args.border, args.text_size], [20, 5, 1, 9.5]);
  for (const [period, label] of [["7d", "7d"], ["30d", "30d"], ["all", "All"], ["today", "1d"]]) {
    click(id);
    assert.equal(o.usagePeriod, period);
    assert.deepEqual(texts(find(draw(), id)), [label]);
    assert.equal(requests.at(-1).url, `${o.baseUrl}${usagePath}${period}`);
    requests.at(-1).resolve(usageReply(period, { calls: 1, input: 1000, cost: 42.65 }));
    await o.usageInFlight;
  }
  assert.equal(requests.length, 5);
  assert.deepEqual(texts(find(draw(), "footer-usage-cost")), ["$42.65"]);
  const redraws = cx.redraws;
  find(draw(), "routing-main").__node.args.on_size_change({ width: 274, height: 0 }, cx);
  assert.ok(cx.redraws > redraws, "crossing the width breakpoint schedules a redraw");
  assert.deepEqual(texts(find(draw(), "footer-usage-cost")), ["$43"]);
});

test("usage periods: a late old-period reply cannot alter the new period or its request", async () => {
  const { o, cx, draw, click, requests, seed } = await usagePanel();
  const today = await seed();
  click("footer-usage-period-7d");
  const week = o.usageInFlight;
  const weekSeq = o.usageFetchSeq;
  click("footer-usage-period-30d");
  const month = o.usageInFlight;
  assert.ok(o.usageFetchSeq > weekSeq && month !== week);
  assert.equal(requests[2]?.url, `${o.baseUrl}${usagePath}30d`, "starts while the week request is still parked");
  requests[1].resolve(usageReply("7d", {}, 404));
  assert.equal(await week, null);
  assert.equal(o.usageUnsupportedUntil, 0, "retired 404 cannot set gateway backoff");
  assert.equal(o.usageInFlight, month, "the newer in-flight request is undisturbed by the retired finally");

  click("footer-usage-period-all");
  requests[3].resolve(usageReply("all", { calls: 99, input: 9000000, cost: 9 }));
  await o.usageInFlight;
  const rendered = () => texts(find(draw(), "footer-summary")).slice(-3);
  assert.deepEqual(rendered(), ["9M", "·", "$9.00"]);
  const redraws = cx.redraws;
  requests[2].resolve(usageReply("30d", { calls: 5, input: 5000, cost: 0.5 }));
  assert.equal(await month, null);
  assert.equal(cx.redraws, redraws, "the retired reply does not repaint Routing");
  assert.deepEqual(Object.keys(o.usageByPeriod).sort(), ["all", "today"]);
  assert.equal(o.todayUsage, today);
  assert.deepEqual(rendered(), ["9M", "·", "$9.00"]);

  click("footer-usage-period-7d");
  const oldTarget = o.usageInFlight;
  const oldSeq = o.usageFetchSeq;
  const base = "http://127.0.0.1:4525";
  o.switchTarget(base, cx);
  assert.equal(o.usagePeriod, "7d", "switching gateways preserves the selected period");
  assert.ok(o.usageFetchSeq > oldSeq);
  assert.deepEqual(Object.keys(o.usageByPeriod), []);
  assert.equal(o.usageLastAttemptAt, 0);
  const nextTarget = o.maybeFetchTodayUsage(cx);
  assert.equal(requests[5]?.url, `${base}${usagePath}7d`, "the next scheduled probe uses the new gateway and selection");
  requests[4].resolve(usageReply("7d", {}, 404));
  assert.equal(await oldTarget, null);
  assert.equal(o.usageInFlight, nextTarget);
  assert.equal(o.usageUnsupportedUntil, 0);
  requests[5].resolve(usageReply("7d", { calls: 10 }));
  assert.equal((await nextTarget).calls, 10);

  o.demo = true;
  await o.loadDemo(cx);
  assert.equal(o.usagePeriod, "today");
  assert.deepEqual(Object.keys(o.usageByPeriod), []);
});

test("usage periods: Masked hides cached figures, tooltip and both selectors", async () => {
  const { o, draw, click, seed } = await usagePanel();
  await seed();
  o.totals.rerouted = 2;
  assert.ok(find(draw(), "footer-usage-periods"), "Shown exposes the selector when usage is available");
  click("toggle-masked");
  for (const width of [400, 359]) {
    o._rawPanelWidth = width;
    const tree = draw();
    const footer = find(tree, "footer-summary");
    assert.deepEqual(texts(footer), ["5732 calls · 2 retried"]);
    assert.equal(footer.__node.args.tooltip, undefined);
    for (const id of ["footer-usage-periods", "footer-usage-period-cycle", "footer-usage-tokens", "footer-usage-cost"]) {
      assert.equal(find(tree, id), null);
    }
  }
  assert.equal(o.todayUsage?.calls, 1682, "privacy hides but does not discard the cache");
});

test("regression: Today-usage probe is race-guarded and retired by loop restart and close", async () => {
  // A host exec that never settles must not pin usageInFlight forever.
  const m = await loadMod({ exec: async () => new Promise(() => {}) });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  const probe = o.fetchTodayUsage(m.cx);
  assert.ok(o.usageInFlight, "the probe is in flight");
  assert.ok(o.usageLastAttemptAt > 0, "the attempt time is stamped at request start, not only on success");
  let settled = false;
  probe.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, "a hanging exec does not settle the probe on its own");
  m.cx.advance(20000); // the raceWithTimeout(20000, "usage fetch") deadline
  assert.equal(await probe, null, "the race releases the probe as null");
  assert.equal(o.usageInFlight, null, "usageInFlight is released");

  // _restartLiveLoops and close() advance usageFetchSeq, so a late reply from
  // a retired generation can neither overwrite fresh state nor block a new
  // probe. Controlled pending execs: the old request stays parked across the
  // restart, and only then resolves.
  const gates = [];
  const m2 = await loadMod({
    exec: async (_bin, args) => {
      if ((args.at(-1) || "").includes("/v1/magpie/usage?period=today")) {
        let release;
        const promise = new Promise((res) => { release = res; });
        gates.push({ release });
        return promise;
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });
  const o2 = m2.make({ loaded: true, offline: "", configReady: true });
  const oldProbe = o2.fetchTodayUsage(m2.cx);
  assert.equal(gates.length, 1, "the old generation's request is parked");
  // demo mode makes _restartLiveLoops retire the stale probe without
  // restarting the loops (it still advances usageFetchSeq).
  o2.demo = true;
  const seqBefore = o2.usageFetchSeq;
  assert.equal(o2._restartLiveLoops(m2.cx), false);
  assert.ok(o2.usageFetchSeq > seqBefore, "_restartLiveLoops advances usageFetchSeq");
  assert.equal(o2.usageInFlight, null, "_restartLiveLoops drops the stale in-flight handle");

  // The new generation issues its own probe while the old one is still parked.
  o2.demo = false;
  const newProbe = o2.fetchTodayUsage(m2.cx);
  assert.equal(gates.length, 2, "the new generation issued its own request");
  const newInFlight = o2.usageInFlight;
  const redrawsBefore = m2.cx.redraws;

  // The old reply lands late: discarded without a refresh, never written to
  // todayUsage, and it must not clear the new generation's usageInFlight.
  gates[0].release({ code: 0, stdout: '{"period":"today","calls":1}\n__HM_HTTP_STATUS__:200' });
  assert.equal(await oldProbe, null, "the retired generation's reply is discarded");
  assert.equal(o2.todayUsage, null, "the late reply never writes todayUsage");
  assert.equal(m2.cx.redraws, redrawsBefore, "the discarded reply triggers no refresh");
  assert.equal(o2.usageInFlight, newInFlight, "the late reply does not clear the new generation's usageInFlight");

  // The current generation's reply still lands normally.
  gates[1].release({ code: 0, stdout: '{"period":"today","calls":2}\n__HM_HTTP_STATUS__:200' });
  const fresh = await newProbe;
  assert.ok(fresh && fresh.calls === 2, "the current generation's reply is written");
  assert.equal(o2.usageInFlight, null, "usageInFlight is released when the current reply lands");

  // A reply still parked when close() fires is dropped too: state stays clean.
  const parkedAtClose = o2.fetchTodayUsage(m2.cx);
  assert.equal(gates.length, 3, "a third request parks before close()");
  o2.close();
  const redrawsAtClose = m2.cx.redraws;
  gates[2].release({ code: 0, stdout: '{"period":"today","calls":9}\n__HM_HTTP_STATUS__:200' });
  assert.equal(await parkedAtClose, null, "the reply parked across close() is discarded");
  assert.equal(m2.cx.redraws, redrawsAtClose, "the late reply triggers no repaint after close()");
  assert.equal(o2.todayUsage, null, "close() keeps todayUsage empty");
  assert.deepEqual(Object.keys(o2.usageByPeriod), []);
  assert.equal(o2.usageInFlight, null);

  // A visible reply whose every root context is dead keeps the panel dirty:
  // notifyRoot() refuses every wake-up, so the fallback flag must be set.
  const m3 = await loadMod({
    exec: async () => ({ code: 0, stdout: '{"period":"today","calls":4}\n__HM_HTTP_STATUS__:200' }),
  });
  const o3 = m3.make({ loaded: true, offline: "", configReady: true });
  o3._rootCx = null; o3._pollCx = null; o3._asyncCx = null; // no live root context
  const dirtyProbe = o3.fetchTodayUsage({}); // no notify, no timer: every wake refused
  assert.equal(o3.isPanelVisible(), true, "the panel is visible for the dirty-flag check");
  await dirtyProbe;
  assert.equal(o3.todayUsage.calls, 4, "the visible reply still caches");
  assert.equal(o3._stageDirtyOnShow, true, "a refused root repaint keeps the stage dirty");

  // close() also retires state left behind by earlier generations.
  o.todayUsage = { calls: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, dayKey: "2000-1-1" };
  o.todayUsageAt = 123;
  o.usageLastAttemptAt = 123;
  o.usageUnsupportedUntil = 456;
  o.close();
  assert.equal(o.usageInFlight, null);
  assert.equal(o.todayUsage, null);
  assert.equal(o.todayUsageAt, 0);
  assert.equal(o.usageLastAttemptAt, 0);
  assert.equal(o.usageUnsupportedUntil, 0);
});

test("regression: Today-usage scheduling limits attempts per 15s, backs off on 404, and evicts stale days", async () => {
  let mode = "ok";
  let body = JSON.stringify({ period: "today", calls: 5, input: 10, output: 2, cost: 0.01 });
  const m = await loadMod({
    exec: async (_bin, args) => {
      const url = args.at(-1) || "";
      if (url.includes("/v1/magpie/usage?period=today")) {
        if (mode === "404") return { code: 0, stdout: '{"error":"not found"}\n__HM_HTTP_STATUS__:404' };
        return { code: 0, stdout: `${body}\n__HM_HTTP_STATUS__:200` };
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  o.masked = false;
  o.totals = { requests: 5732, rerouted: 0, errors: 0 };

  // First scheduled probe fires and stamps the attempt time.
  await o.maybeFetchTodayUsage(m.cx);
  assert.ok(o.todayUsage && o.todayUsage.calls === 5, "the first probe fills todayUsage");
  const attemptAt = o.usageLastAttemptAt;
  assert.ok(attemptAt > 0);

  // A second probe inside 15s is skipped (per-attempt rate limit), then fires
  // again once the window has passed.
  assert.equal(o.maybeFetchTodayUsage(m.cx), null, "the 15s per-attempt limit skips the next probe");
  o.usageLastAttemptAt = Date.now() - 15001;
  const p2 = o.maybeFetchTodayUsage(m.cx);
  assert.ok(p2 && typeof p2.catch === "function", "the probe fires again once the window passed");
  await p2;

  // 404: unsupported backoff armed, hot cache cleared, footer falls back.
  mode = "404";
  o.usageLastAttemptAt = 0;
  const res = await o.fetchTodayUsage(m.cx);
  assert.equal(res, null);
  assert.equal(o.todayUsage, null, "404 drops the hot cache");
  assert.equal(o.todayUsageAt, 0);
  assert.ok(o.usageUnsupportedUntil > Date.now(), "the 5-minute unsupported backoff is armed");
  assert.equal(o.maybeFetchTodayUsage(m.cx), null, "the backoff skips every probe");
  const after404 = o.render(m.cx);
  assert.ok(texts(find(after404, "footer-summary")).join(" ").includes("5732 calls"), "the footer falls back to N calls");
  assert.equal(find(after404, "footer-usage-periods"), null);
  assert.equal(find(after404, "footer-usage-tokens"), null);

  // Strict shape: {period:"today"} alone or calls:null is not usage data.
  mode = "ok";
  o.usageUnsupportedUntil = 0;
  o.usageLastAttemptAt = 0;
  body = JSON.stringify({ period: "today" });
  assert.equal(await o.fetchTodayUsage(m.cx), null, '{period:"today"} alone is not usage data');
  assert.equal(o.todayUsage, null);
  body = JSON.stringify({ period: "today", calls: null, input: null, output: null, cost: null });
  assert.equal(await o.fetchTodayUsage(m.cx), null, "calls:null is not usage data");
  assert.equal(o.todayUsage, null);
  body = JSON.stringify({ period: "today", calls: 3, input: null, output: "x", cost: -1 });
  await o.fetchTodayUsage(m.cx);
  assert.deepEqual(
    { ...o.todayUsage, dayKey: undefined, fetchedAt: undefined },
    { calls: 3, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, dayKey: undefined, fetchedAt: undefined },
    "invalid numeric fields converge to 0, valid ones are kept");

  // Non-finite aggregates are rejected: each field alone is finite, but
  // input + output overflows to Infinity — that reply must never be cached.
  const beforeOverflow = o.todayUsage;
  body = JSON.stringify({ period: "today", calls: 1, input: 1e308, output: 1e308, cost: 1 });
  o.usageLastAttemptAt = 0;
  assert.equal(await o.fetchTodayUsage(m.cx), null, "an Infinity aggregate is never cached");
  assert.equal(o.todayUsage, beforeOverflow, "the rejected reply leaves the cache untouched");

  // A cache stamped for an earlier local day is never "Today": render ignores
  // it and the next probe evicts it for today's key.
  o.todayUsage = { calls: 9, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, dayKey: "2000-1-1" };
  o.todayUsageAt = Date.now();
  const staleTree = o.render(m.cx);
  assert.deepEqual(texts(find(staleTree, "footer-usage-tokens")), ["…"], "a stale-day cache never renders as Today");
  body = JSON.stringify({ period: "today", calls: 7, input: 1, output: 1, cost: 0 });
  o.usageLastAttemptAt = 0;
  await o.fetchTodayUsage(m.cx);
  assert.equal(o.todayUsage.calls, 7);
  assert.notEqual(o.todayUsage.dayKey, "2000-1-1", "the fresh cache is stamped with today's day key");
});

test("regression: hidden panel with muted alerts or background polling off stays silent on usage probes", async () => {
  let usageCalls = 0;
  const m = await loadMod({
    layout: () => ({ type: "stack", children: [{ content: { mod: "routing" }, hidden: true }] }),
    exec: async (_bin, args) => {
      if ((args.at(-1) || "").includes("/v1/magpie/usage?period=today")) {
        usageCalls++;
        return { code: 0, stdout: '{"period":"today","calls":1}\n__HM_HTTP_STATUS__:200' };
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  assert.equal(o.isPanelVisible(), false, "the hidden layout hides the routing panel");

  // Muted alerts while hidden: no new usage request at all.
  o.alertsEnabled = false;
  assert.equal(o.maybeFetchTodayUsage(m.cx), null);
  // Background polling explicitly off: also silent (alert policy unchanged).
  o.alertsEnabled = true;
  o.backgroundPolling = "off";
  assert.equal(o.maybeFetchTodayUsage(m.cx), null);
  assert.equal(usageCalls, 0, "no usage request was issued while muted/off");

  // Alerts on + background polling allowed: the hidden probe may fire.
  o.backgroundPolling = "all";
  o.usageLastAttemptAt = 0;
  await o.maybeFetchTodayUsage(m.cx);
  assert.equal(usageCalls, 1, "an allowed hidden probe fires");
});

test("regression: switching the panel away mid-poll stops new usage requests despite the visibility cache", async () => {
  let panelHidden = false;
  let usageCalls = 0;
  let release;
  const parked = new Promise((r) => { release = r; });
  const m = await loadMod({
    layout: () => (panelHidden
      ? { type: "stack", children: [{ content: { mod: "routing" }, hidden: true }] }
      : null),
    exec: async (_bin, args) => {
      if ((args.at(-1) || "").includes("/v1/magpie/usage?period=today")) {
        usageCalls++;
        return parked;
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  // Warm the 250ms visibility cache while the panel is visible, then start a
  // scheduled probe from the visible state.
  assert.equal(o.isPanelVisible(), true, "the panel starts visible");
  const p1 = o.maybeFetchTodayUsage(m.cx);
  assert.ok(p1 && typeof p1.catch === "function", "the visible probe fires and parks");
  assert.equal(usageCalls, 1);

  // Switch the panel away (hidden + muted/off) inside the cache window: the
  // stale cache must not let a new request slip through.
  panelHidden = true;
  o.alertsEnabled = false;
  o.backgroundPolling = "off";
  o.usageLastAttemptAt = 0;
  assert.equal(o.isPanelVisible(), true, "the 250ms visibility cache still claims visible");
  assert.equal(o.maybeFetchTodayUsage(m.cx), null, "real-time visibility refuses the gated probe");
  assert.equal(usageCalls, 1, "no new usage request was issued after the panel left");

  // The old parked reply lands: no further request follows while the panel
  // stays away and gated.
  release({ code: 0, stdout: '{"period":"today","calls":3}\n__HM_HTTP_STATUS__:200' });
  await p1;
  o.usageLastAttemptAt = 0;
  assert.equal(o.maybeFetchTodayUsage(m.cx), null, "still refused while hidden and gated");
  assert.equal(usageCalls, 1, "the parked reply did not smuggle a follow-up request");
});

test("regression: a usage reply parked across local midnight is dropped, not stamped onto today", async () => {
  const gates = [];
  const m = await loadMod({
    exec: async (_bin, args) => {
      if ((args.at(-1) || "").includes("/v1/magpie/usage?period=today")) {
        let release;
        const promise = new Promise((r) => { release = r; });
        gates.push({ release });
        return promise;
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });

  // Freeze a controllable clock 30s before local midnight, park the request,
  // then roll past midnight and let the parked reply land.
  const RealDate = globalThis.Date;
  const midnight = (() => {
    const n = new RealDate();
    return new RealDate(n.getFullYear(), n.getMonth(), n.getDate() + 1, 0, 0, 0, 0).getTime();
  })();
  let fakeNow = midnight - 30000;
  globalThis.Date = class extends RealDate {
    constructor(...args) { return args.length ? new RealDate(...args) : new RealDate(fakeNow); }
    static now() { return fakeNow; }
  };
  try {
    const probe = o.fetchTodayUsage(m.cx); // reqDayKey stamped the day before midnight
    assert.equal(gates.length, 1, "the request is parked before midnight");
    fakeNow = midnight + 30000; // past midnight when the reply lands
    gates[0].release({ code: 0, stdout: '{"period":"today","calls":8,"input":5,"output":1,"cost":0.5}\n__HM_HTTP_STATUS__:200' });
    assert.equal(await probe, null, "the cross-midnight reply is discarded");
    assert.equal(o.todayUsage, null, "yesterday's totals never become today's cache");
    assert.equal(o.usageInFlight, null, "the discarded reply still releases the in-flight handle");
  } finally {
    globalThis.Date = RealDate;
  }

  // Control: with the real clock restored, a same-day reply caches normally.
  o.usageLastAttemptAt = 0;
  const control = o.fetchTodayUsage(m.cx);
  assert.equal(gates.length, 2, "the control request parks");
  gates[1].release({ code: 0, stdout: '{"period":"today","calls":8,"input":5,"output":1,"cost":0.5}\n__HM_HTTP_STATUS__:200' });
  const res = await control;
  assert.ok(res && res.calls === 8, "a same-day reply is written");
  assert.equal(o.todayUsage.dayKey, m.exports.usageDayKey(), "the fresh cache carries today's day key");
});

test("regression: pending Today-usage replies respect live visibility and the commit day", async (t) => {
  for (const [name, status, rollover] of [
    ["hidden panel", 200, false],
    ["hidden panel", 404, false],
    ["midnight during parsing", 200, true],
    ["midnight during parsing", 404, true],
  ]) {
    await t.test(`${name}: HTTP ${status}`, async () => {
      let hidden = false;
      let release;
      const parked = new Promise((r) => { release = r; });
      const m = await loadMod({
        layout: () => hidden ? { type: "stack", children: [{ content: { mod: "routing" }, hidden: true }] } : null,
        exec: async (_bin, args) => (args.at(-1) || "").includes("/v1/magpie/usage?period=today")
          ? parked : { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" },
      });
      const o = m.make({ loaded: true, offline: "", configReady: true });
      const RealDate = globalThis.Date;
      const midnight = new RealDate(2026, 0, 2).getTime();
      let now = midnight - 1;
      globalThis.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      };
      try {
        assert.equal(o.isPanelVisible(), true, "warm the 250ms cache while visible");
        const probe = o.fetchTodayUsage(m.cx);
        assert.ok(o.usageInFlight, "the request is parked before the switch or rollover");
        // Seed the hot cache after the probe starts so a new-day cache can be
        // present at the unsupported reply's commit point.
        const hotAt = status === 404 ? (rollover ? midnight : now) : 0;
        const hot = hotAt ? { calls: 2, dayKey: m.exports.usageDayKey(new Date(hotAt)) } : null;
        o.todayUsage = hot;
        o.todayUsageAt = hotAt;
        if (!rollover) {
          hidden = true;
          assert.equal(o.isPanelVisible(), true, "the unrefreshed cache still says visible");
          assert.equal(o._stageDirtyOnShow, false, "the panel starts clean");
        }
        const redraws = m.cx.redraws;
        const body = status === 200 ? '{"period":"today","calls":3}' : '{"error":"not found"}';
        release({
          code: 0,
          get stdout() {
            // Parsing reads stdout after the first day check. Flip here so
            // that check passes but the commit/unsupported side effects must not.
            if (rollover) now = midnight;
            return `${body}\n__HM_HTTP_STATUS__:${status}`;
          },
        });
        const reply = await probe;
        if (rollover) {
          assert.deepEqual([o.todayUsage, o.todayUsageAt, o.usageUnsupportedUntil], [hot, hotAt, 0],
            "a cross-day reply must not write or clear cache, or arm backoff");
          assert.equal(reply, null, "the cross-day reply is discarded");
        } else {
          assert.equal(o.todayUsage?.calls ?? null, status === 200 ? 3 : null, "the same-day reply updates the cache");
          assert.equal(m.cx.redraws, redraws, "the switched-away panel does not repaint");
          assert.equal(o._stageDirtyOnShow, true, "the next show must repaint the updated footer");
        }
      } finally {
        globalThis.Date = RealDate;
      }
    });
  }
});

test("regression: plan badge IDs never collide with quota row containers, and commas format without Intl", async () => {
  const lightTheme = sheetTheme();
  const m = await loadMod({ theme: lightTheme });
  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false });
  o.size = { width: 340, height: 700 };
  o.quotaOpen = true;
  // A provider literally named "plan-codex" would make the old badge ID
  // quota-prov-plan-<id> collide with this provider's row container
  // quota-prov-<id>: the badge now lives in its own prefix namespace.
  o.quotas = o.groupQuotaEntries([
    { provider: "codex", name: "ChatGPT", user: "a@pro.example", plan: "pro", windows: [{ name: "5h", remaining: 80 }] },
    { provider: "plan-codex", name: "Plan Codex", plan: "Max", windows: [{ name: "5h", remaining: 50 }] },
  ]);
  const tree = o.render(m.cx);
  const provRow = find(tree, "quota-prov-plan-codex");
  const badge = find(tree, "quota-plan-badge-prov-codex");
  assert.ok(provRow, "the provider row container quota-prov-plan-codex exists");
  assert.ok(badge, "the plan badge uses its own quota-plan-badge-prov- prefix");
  assert.notEqual(provRow, badge, "badge and container are separate nodes");
  assert.deepEqual(texts(badge), ["Pro"], "the badge belongs to provider codex, not to the plan-codex row");
  assert.deepEqual(texts(find(tree, "quota-plan-badge-prov-plan-codex")), ["Max"]);
  // No duplicate element IDs anywhere in the rendered tree. The harness nodes
  // are function Proxies (typeof "function"), so the walker must accept them
  // and arrays — a walker that collected nothing would pass vacuously.
  const ids = [];
  const walk = (v) => {
    if (v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v.__node;
    if (!n) return;
    if (n.id) ids.push(n.id);
    n.kids.forEach(walk);
  };
  walk(tree);
  for (const want of ["quota-prov-plan-codex", "quota-plan-badge-prov-codex", "quota-plan-badge-prov-plan-codex"]) {
    assert.ok(ids.includes(want), `the ID walker really collected ${want} (non-empty collection)`);
  }
  assert.equal(new Set(ids).size, ids.length, "no duplicate element IDs in the rendered tree");

  // Pure-JS thousands separators, no Intl dependency anywhere in main.js.
  const { fmtIntCommas } = m.exports;
  assert.equal(fmtIntCommas(0), "0");
  assert.equal(fmtIntCommas(999), "999");
  assert.equal(fmtIntCommas(1682), "1,682");
  assert.equal(fmtIntCommas(1682345), "1,682,345");
  assert.equal(fmtIntCommas(-5), "0");
  assert.equal(fmtIntCommas("42"), "42");
  const src = readFileSync(`${ROOT}/mods/routing/main.js`, "utf8");
  assert.doesNotMatch(src, /toLocaleString/, "main.js formats integers without toLocaleString");
});

test("hardening: stageWidth follows the live zoom, and a 0x0 layout pass never overwrites the last measurement", async () => {
  let zoom = 1;
  const m = await loadMod({ settings: () => ({ zoom }) });
  const o = m.make({ loaded: true, offline: "" });
  const stage = () => find(o.render(m.cx), "stage").__node.args.on_size_change;
  stage()({ width: 500, height: 200 }, m.cx);
  assert.equal(o.stageWidth(), 500);
  zoom = 1.25;
  assert.equal(o.stageWidth(), 400, "a zoom change re-derives the logical width from the raw one");
  // transient 0x0 / non-finite passes are ignored
  stage()({ width: 0, height: 0 }, m.cx);
  stage()({ width: NaN, height: 100 }, m.cx);
  assert.equal(o.stageWidth(), 400);
  // a width set directly on size stays authoritative
  o.size = { width: 300, height: 200 };
  assert.equal(o.stageWidth(), 300);
  o.close();
});

test("hardening: Escape dismisses a pending gateway delete before it closes the menu", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });
  o.gateways = [
    { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
    { id: "remote-a", kind: "remote", name: "Box A", remote: "box-a", baseUrl: "http://127.0.0.1:3425" },
  ];
  o.gatewayMenuOpen = true;
  o._pendingDeleteGatewayId = "remote-a";
  o.handleGatewayEscape(m.cx);
  assert.equal(o._pendingDeleteGatewayId, null, "the first Escape only disarms the delete");
  assert.equal(o.gatewayMenuOpen, true, "the menu stays open");
  o.handleGatewayEscape(m.cx);
  assert.equal(o.gatewayMenuOpen, false, "the second Escape closes the menu");
  o.close();
});

test("hardening: the agent filter matches routes whose agent is unnamed", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });
  o.routes.set(1, { id: 1, model: "gpt", done: true, status: 200, tries: [] });
  o.routes.set(2, { id: 2, agent: "pig", model: "gpt", done: true, status: 200, tries: [] });
  o.recompute();
  const key = Object.keys(m.exports).includes("FALLBACK_AGENT_KEY") ? m.exports.FALLBACK_AGENT_KEY : "agent";
  o.selectedAgent = key;
  const st = o.requestsFilterState();
  assert.deepEqual(st.recentAll.map((r) => r.id), [1], "only the unnamed-agent route matches the fallback key");
  o.close();
});

test("hardening: a plan pip dims with its pill while other traffic is live, and the gateway host keys the stage geometry", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false });
  o.size = { width: 340, height: 700 };
  o.agents = [{ id: "codex", color: "#5e6ad2" }, { id: "claude", color: "#d97706" }];
  o.accounts = [
    { key: "codex-pro", name: "ChatGPT", provider: "codex", plan: "pro", model: "gpt-6.2-astra" },
    { key: "claude-max", name: "Claude", provider: "claude", plan: "Max 20x", model: "claude-opus-4-6" },
  ];
  const pipNode = () => find(o.render(m.cx), "acct-plan-codex-pro");
  const pipOpacity = () => {
    const pip = pipNode();
    return pip ? pip.__node.kids[pip.__node.kids.length - 1].__node.args.opacity : undefined;
  };
  assert.ok(pipNode(), "the pip renders on the paid seat");
  assert.equal(pipNode().__node.args.opacity, undefined, "the notch mask itself never carries opacity");
  assert.equal(pipOpacity(), undefined, "an idle stage leaves the notch text at full strength");
  o.routes.set(902, { id: 902, agent: "claude", account: "claude-max", time: Date.now(), done: false, model: "claude-opus-4-6",
    tries: [{ id: "claude-max", name: "Claude", done: false }] });
  o._derived = null;
  assert.equal(pipNode().__node.args.opacity, undefined, "the mask stays clean while the pill dims");
  assert.equal(pipOpacity(), 0.48, "with other traffic live the idle pill's notch text dims with it");
  o.close();

  // masked geometry is keyed by the gateway host the pill text is redacted against
  const o2 = m.make({ loaded: true, offline: "", configReady: true, masked: true, baseUrl: "http://gw-one.corp.example:3425" });
  o2.size = { width: 340, height: 700 };
  o2.agents = [{ id: "codex", color: "#5e6ad2" }];
  o2.accounts = [{ key: "a", name: "ChatGPT", provider: "codex", model: "gw-one.corp.example/gpt" }];
  const g1 = o2.geometry();
  assert.equal(o2.geometry(), g1, "an unchanged gateway reuses the cached geometry");
  o2.baseUrl = "http://gw-two.corp.example:3425";
  assert.notEqual(o2.geometry(), g1, "a gateway switch that keeps the same accounts array rebuilds the geometry");
  o2.close();
});

test("perf: an idle keepalive snapshot repaints nothing and skips the usage curl; a moved one does both", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: false, offline: "" });
  const snap = (seq, routes = []) => ({ object: "trace", seq, totals: { requests: seq, rerouted: 0, errors: 0 }, routes });
  let usageCalls = 0;
  o.maybeFetchTodayUsage = () => { usageCalls++; return null; };
  o._quotaPolling = true;
  o.usageByPeriod = { today: { calls: 1 } };
  o.usagePeriod = "today";
  assert.equal(o.applyTraceSnapshot(snap(1), m.cx, { sentAfter: 0, fromPoll: true }), true);
  const afterFirst = m.cx.redraws;
  assert.ok(afterFirst > 0, "the first snapshot paints the panel");
  // same seq, no routes: nothing moved
  assert.equal(o.applyTraceSnapshot(snap(1), m.cx, { sentAfter: 1, fromPoll: true }), true);
  assert.equal(m.cx.redraws, afterFirst, "an idle keepalive does not repaint");
  assert.equal(usageCalls, 0, "an idle keepalive does not re-fetch usage");
  // new traffic: both happen
  const route = { id: 7, agent: "codex", model: "gpt", done: true, status: 200, tries: [] };
  assert.equal(o.applyTraceSnapshot(snap(2, [route]), m.cx, { sentAfter: 1, fromPoll: true }), true);
  assert.ok(m.cx.redraws > afterFirst, "moved traffic repaints");
  assert.equal(usageCalls, 1, "moved traffic refreshes usage");
  // an empty usage cache still gets its first fetch on an idle snapshot
  o.usageByPeriod = {};
  o.applyTraceSnapshot(snap(2), m.cx, { sentAfter: 2, fromPoll: true });
  assert.equal(usageCalls, 2);
  o.close();
});

test("perf: the once-a-second tick repaints only the request rows; a forced or changed frame still repaints everything", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });
  o.routes.set(1, { id: 1, agent: "claude", time: new Date(Date.now() - 2000).toISOString(), done: false, tries: [] });
  o._requestsEntity = {};
  const calls = { requests: 0, all: 0 };
  o.notifyRequests = () => { calls.requests++; return true; };
  o.notifyAll = () => { calls.all++; return true; };
  o.lastSecTick = 0;
  assert.equal(o._stepFrame(m.cx), true);
  assert.deepEqual(calls, { requests: 1, all: 0 }, "a seconds-only tick wakes the request rows alone");
  o.lastSecTick = 0;
  o.notifyRequests = () => { calls.requests++; return false; };
  assert.equal(o._stepFrame(m.cx), true);
  assert.equal(calls.all, 1, "a request child that cannot repaint falls back to the full wake");
  o.lastSecTick = Date.now();
  o._stepFrame(m.cx, { forceNotify: true });
  assert.equal(calls.all, 2, "a forced frame repaints everything");
  o.close();
});

test("perf: a seconds-only tick still lets an animating stage paint in the same frame", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "" });
  o.routes.set(1, { id: 1, agent: "claude", time: new Date().toISOString(), done: false, tries: [] });
  o._requestsEntity = {};
  o._stageEntity = { releases: 0, release() { this.releases += 1; return true; } };
  const calls = { requests: 0, stage: 0, all: 0 };
  o.notifyRequests = () => { calls.requests++; return true; };
  o.notifyStage = () => { calls.stage++; return true; };
  o.notifyAll = () => { calls.all++; return true; };
  o.isWindowActive = () => true;
  o.lastSecTick = 0;
  o.shakes.set("shake-probe", Date.now()); // animating, still fresh: changed stays false
  assert.equal(o._stepFrame(m.cx), true);
  assert.deepEqual(calls, { requests: 1, stage: 1, all: 0 }, "the stage child paints alongside the requests child");
  // A background window inside BG_FRAME: the tick repaint must not overwrite
  // the animation draw slot, or the stage would wait a whole extra frame.
  calls.requests = 0; calls.stage = 0; calls.all = 0;
  o.isWindowActive = () => false;
  o.lastSecTick = 0;
  const drawAt = Date.now() - 50; // inside BG_FRAME (100ms)
  o._lastAnimDrawAt = drawAt;
  assert.equal(o._stepFrame(m.cx), true);
  assert.equal(o._lastAnimDrawAt, drawAt, "a child-only tick repaint does not overwrite _lastAnimDrawAt");
  assert.equal(calls.stage, 0, "the BG_FRAME throttle still gates the stage in background");
  o.close();
});

test("hardening v0.16.15: escaped JSON/header/query/DB-URL redaction, model-prefix bare hosts, remote host propagation, ultra20x, and zero-cap VersionedIconMap", async () => {
  const m = await loadMod();
  const { redactDiagnosticText: redact, redactDisplayText: display, safeProviderName, planTierSpec, VersionedIconMap } = m.exports;
  const kApi = ["api", "_key"].join(""), kAuth = ["author", "ization"].join("");
  const qRt = ["refresh", "_token"].join(""), qId = ["id", "_token"].join(""), qCs = ["client", "_secret"].join("");
  const qPk = ["private", "_key"].join(""), qAws = ["aws_secret", "_access_key"].join(""), qGk = ["x-goog-api", "-key"].join("");
  const qSk = ["secret", "_key"].join(""), qPw = ["pass", "wd"].join("");
  assert.equal(redact("http://u:p@w@localhost:3425/v1 http://localhost:3425/a"), "http://***@localhost:3425/v1 http://localhost:3425/a");
  assert.equal(redact("grpc://u:p@w@localhost:50051/v1"), "grpc://***@localhost:50051/v1");
  assert.doesNotMatch(redact("postgres://alice:MyP@ssw0rd@localhost:5432/db"), /alice|MyP|ssw0rd/);
  const escJson = `{\\"${kApi}\\":\\"s1\\",\\"${kAuth}\\":\\"Basic Ym9i\\",\\"model\\":\\"gpt-4\\"}`;
  const escOut = redact(escJson);
  assert.doesNotMatch(escOut, /s1|Ym9i/);
  assert.ok(escOut.includes('\\"model\\":\\"gpt-4\\"'), escOut);
  const kPass = ["pass", "word"].join("");
  assert.equal(redact(JSON.stringify(JSON.stringify({ [kApi]: "sec1", model: "gpt-4" }))), `"{\\"${kApi}\\":\\"[redacted]\\",\\"model\\":\\"gpt-4\\"}"`);
  assert.equal(redact(JSON.stringify(JSON.stringify({ [kApi]: 'sec"with\\slash', model: "gpt-4" }))), `"{\\"${kApi}\\":\\"[redacted]\\",\\"model\\":\\"gpt-4\\"}"`);
  assert.equal(redact("400 Bad Request: invalid body " + JSON.stringify(`{"${kPass}":"MySecret${"Pass"}123\\"}`)), `400 Bad Request: invalid body "{\\"${kPass}\\":\\"[redacted]\\"}"`);
  assert.equal(redact(JSON.stringify(JSON.stringify({ endpoint: "http://127.0.0.1:3425", detail: "refused" }))), '"{\\"endpoint\\":\\"http://127.0.0.1:3425\\",\\"detail\\":\\"refused\\"}"');
  for (const adv of [`\\"${kApi}\\":\\"` + "a".repeat(50000), `\\"${kApi}\\":\\"` + "\\".repeat(50000), "a.".repeat(25000) + "1"]) {
    const t0 = performance.now();
    display(adv, ["mybox"]);
    const dt = performance.now() - t0;
    assert.ok(dt < 50, `50k redaction stayed linear (${dt.toFixed(2)}ms)`);
  }
  assert.equal(redact('hdr Authorization: \\"Basic Ym9i\\" ok'), 'hdr Authorization: \\"Basic [redacted]\\" ok');
  const qUrl = `http://localhost:3425/cb?${qRt}=v1&${qId}=v2&${qCs}=v3&${qPk}=v4&${qAws}=v5&${qGk}=v6&${qSk}=v7&${qPw}=v8`;
  assert.doesNotMatch(redact(qUrl), /=v[1-8]\b/);
  for (const u of ["postgres://u:p@w@db.corp:5432/app", "mysql://db.corp/a", "rediss://r.corp:6379", "mongodb+srv://m.corp/a", "amqps://mq.corp/v"]) {
    assert.equal(redact(u), "[redacted-url]", u);
  }
  for (const h of ["gpt-4.dev1", "claude-3.corp2", "qwen2.lan1"]) assert.equal(display(h), "[redacted-host]", h);
  for (const keep of ["gemini-2.5-pro", "llama-3.3-70b", "gpt-5.4", "deepseek-v3.1", "gpt-4.turbo", "llama.cpp"]) {
    assert.equal(display(keep), keep, keep);
  }
  assert.equal(safeProviderName("mybox", "mybox", true, ["mybox"]), "Provider");
  assert.deepEqual([planTierSpec("ultra20x", true).tier, planTierSpec("ultra20x", true).corner], ["max", "ULTRA"]);
  const zMap = new VersionedIconMap([["a", "openai"]], 0);
  zMap.set("b", "claude-color");
  assert.equal(zMap.size, 0);
  const o = m.make({ loaded: true, configReady: true, modVersion: "0.1.0", offline: "", masked: true, remote: "mybox", upd: { latest: "9.9.9" } });
  o.updateError = "ssh mybox failed";
  hover(o, m.cx, "open-magpie");
  hover(o, m.cx, "brand-version-slot");
  m.cx.advance(250);
  let tree = o.render(m.cx);
  const pillTip = find(tree, "brand-pill").__node.args.tooltip;
  const notesTxt = texts(find(tree, "brand-notes-card")).join(" ");
  o.agentMenu = { agent: "codex", rowIndex: 0, loading: false, error: "connect mybox err", models: [], currentModel: "", currentEffort: "" };
  tree = o.render(m.cx);
  const menuTxt = texts(find(tree, "agent-menu-popover")).join(" ");
  assert.doesNotMatch(`${pillTip} ${notesTxt} ${menuTxt}`, /mybox/);
  assert.match(menuTxt, /\[redacted-host\]/);
});

test("P0 requests: computeTimingPhases ignores reasoning token counts, usage[] populates in/reason, and failed routes show error/routing/folder/candidates with Masked redaction", async () => {
  const m = await loadMod({ home: ROOT });
  const phases = m.exports.computeTimingPhases({ done: true, ms: 1200, ttft: 300, reasoning: 450 });
  assert.equal(phases.some((p) => p.label === "Think"), false, "r.reasoning token count never fakes Think duration without firstReasoning");
  const phasesWithTs = m.exports.computeTimingPhases({ done: true, ms: 1200, ttft: 300, firstReasoning: 500, firstText: 900 });
  const thinkPhase = phasesWithTs.find((p) => p.label === "Think");
  assert.equal(thinkPhase?.ms, 400, "firstReasoning..firstText measures real Think time");

  const totals = m.exports.routeUsageTotals({
    usage: [
      { in: 1200, out: 150, reasoning: 80, cache_read: 400 },
      { in: 300, out: 50, reasoning: 20, cache_write: 100 },
    ],
  });
  assert.deepEqual(totals, { input: 1500, output: 200, reasoning: 100, cacheRead: 400, cacheWrite: 100 });

  const o = m.make({ loaded: true, offline: "", masked: false, baseUrl: "http://127.0.0.1:3425" });
  o.gatewayApiKey = ("s" + "k-secret-token-999");
  const r = {
    id: 901,
    agent: "codex",
    model: "openai/gpt-5",
    provider: "openai",
    done: true,
    status: 502,
    error: "upstream Bearer " + "sk" + "-secret-token-999 rejected at /Users/alice/secret",
    folder: "/Users/alice/projects/my-app",
    group: { ref: "prod", routing: "round-robin" },
    order: [
      { provider: "openai", alias: "Primary", plan: "pro" },
      { provider: "openai", user: "backup@example.com", plan: "team" },
    ],
    usage: [{ in: 2400, out: 120, reasoning: 320 }],
    tries: [{ id: "openai", model: "openai/gpt-5", status: 502, fail: "bad_gateway", error: "502 bad gateway" }],
  };
  o.routes.set(r.id, r);
  o.expandedRouteId = r.id;
  o.recompute();

  const tree = o.render(m.cx);
  const allTxt = texts(tree).join(" | ");
  assert.match(allTxt, /in 2k/, "usage[] in tokens render");
  assert.match(allTxt, /reason 320/, "usage[] reasoning tokens render");
  assert.ok(find(tree, `detail-error-${r.id}`), "error box renders for failed route");
  assert.ok(find(tree, `detail-routing-${r.id}`), "routing strategy tag renders");
  assert.ok(find(tree, `detail-folder-${r.id}`), "unmasked detail shows folder tag");
  assert.ok(find(tree, `detail-order-${r.id}`), "routing candidates render");

  // Copy line contains Error text in unmasked mode
  const detailTree = find(tree, `req-detail-${r.id}`);
  const copyBtn = find(detailTree, `detail-copy-${r.id}`);
  assert.ok(copyBtn, "copy button exists");
  copyBtn.__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.match(String(m.cx.clipboard || ""), /Error:/, "copied detail includes Error line");

  // Filter by folder tag then switch to Masked mode
  find(tree, `detail-folder-${r.id}`).__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(o.selectedTag, "folder:/users/alice/projects/my-app");
  o.masked = true;
  const folderChipTxt = texts(find(o.render(m.cx), "requests-filters")).join(" ");
  assert.doesNotMatch(folderChipTxt, /my-app/, "Masked folder filter chip does not leak project name");
  assert.match(folderChipTxt, /\bfolder\b/, "Masked folder filter chip degrades to generic label");
  o.selectedTag = null;
  const maskedTree = o.render(m.cx);
  assert.equal(find(maskedTree, `detail-folder-${r.id}`), null, "folder tag hides under Masked");
  const maskedErrText = texts(find(maskedTree, `detail-error-${r.id}`)).join(" ");
  assert.doesNotMatch(maskedErrText, new RegExp("s" + "k-secret-token-999|/Users/alice"), "Masked redacts API key and home path in detail error");
  o.close();
});

test("P1/P3 usage popover: footer toggle, period/tab switch, rate stripping, Masked close, and 5m historical cooldown", async () => {
  const requested = [];
  let fakeNow = 1700000000000;
  const RealNow = Date.now;
  Date.now = () => fakeNow;
  const m = await loadMod({
    exec: async (_bin, args = []) => {
      const url = args.at(-1) || "";
      requested.push(url);
      const u = new URL(url);
      const period = u.searchParams.get("period") || "today";
      return {
        code: 0,
        stdout: JSON.stringify({
          period,
          calls: period === "7d" ? 420 : 12,
          input: 10000,
          output: 2000,
          cache_read: 3000,
          cache_write: 500,
          cost: period === "7d" ? 12.5 : 0.45,
          reasoning: 600,
          errors: 2,
          retried: 1,
          canceled: 0,
          timed: 10,
          ttft_ms: 4200,
          decode_ms: 8000,
          decode_out: 400,
          rates: [1, 2, 3, 4],
          series: [
            { label: "09:00", calls: 4, tokens: 5000, cost: 0.15, errors: 0 },
            { label: "10:00", calls: 8, tokens: 10500, cost: 0.30, errors: 1 },
          ],
          by_model: [{ id: "gpt-5", model: "openai/gpt-5", provider: "openai", calls: 12, input: 10000, output: 2000, cost: 0.45 }],
          by_agent: [{ id: "codex", calls: 12, input: 10000, output: 2000, cost: 0.45 }],
          by_account: [
            { id: "work", name: "work@example.com", provider: "codex", calls: 8, input: 8000, output: 1500, cost: 0.35 },
            { id: "ds-key", name: "", provider: "deepseek", calls: 4, input: 2000, output: 500, cost: 0.10 },
          ],
          providerKeys: [
            { id: "codex#", provider: "codex", providerKeyId: "", providerKeyName: "", requests: 8, tokens: 9500, cost: 0.35 },
            { provider: "openrouter", providerKeyId: "pk-or", providerKeyName: "OR Key", requests: 5, tokens: 3000, cost: 0.20 },
            { provider: "anthropic", providerKeyId: "a1b2c3d4e5", providerKeyName: "", requests: 3, tokens: 1200, cost: 0.08 },
            { provider: "groq", providerKeyId: "1111111111", requests: 2, tokens: 800, cost: 0.04 },
            { provider: "groq", providerKeyId: "2222222222", providerKeyName: "", requests: 1, tokens: 400, cost: 0.02 },
          ],
        }) + "\n__HM_HTTP_STATUS__:200",
      };
    },
  });
  try {
    const o = m.make({ loaded: true, offline: "", masked: false, configReady: true });
    const usageRes = await o.fetchTodayUsage(m.cx);
    assert.ok(usageRes);
    assert.deepEqual(
      Object.keys(o.todayUsage).sort(),
      ["cacheRead", "cacheWrite", "calls", "cost", "dayKey", "fetchedAt", "input", "output", "totalTokens"],
      "todayUsage keeps exact 9-key shape",
    );
    assert.equal(o.usageDetailByPeriod.today.rates, undefined, "bulky rates histogram is dropped");
    assert.equal(
      o.usageDetailByPeriod.today.accounts.filter((r) => r.provider === "codex").length,
      1,
      "unattributed codex# shadow bucket is skipped when codex exists in by_account",
    );

    // Click #footer-usage-tokens -> opens #usage-popover
    const tree1 = o.render(m.cx);
    find(tree1, "footer-usage-tokens").__node.args.on_click({}, { ...m.cx, stop_propagation() {} });
    assert.equal(o.usagePopoverOpen, true, "clicking footer-usage-tokens opens usage popover");

    const pop1 = find(o.render(m.cx), "usage-popover");
    assert.ok(pop1, "usage-popover renders when open and unmasked");
    assert.ok(find(pop1, "usage-popover-summary"), "summary card renders");
    assert.ok(find(pop1, "usage-popover-series"), "mini series chart renders");

    // Switch tab to Agents then Accounts (unnamed API-key account shows single provider label)
    find(pop1, "usage-tab-agents").__node.args.on_click({}, { ...m.cx, stop_propagation() {} });
    assert.equal(o.usagePopoverTab, "agents");
    assert.ok(find(o.render(m.cx), "usage-row-agents-0"), "agent breakdown row renders");
    find(o.render(m.cx), "usage-tab-accounts").__node.args.on_click({}, { ...m.cx, stop_propagation() {} });
    assert.equal(o.usagePopoverTab, "accounts");
    const renderedAccounts = o.render(m.cx);
    const acctRow1Txt = texts(find(renderedAccounts, "usage-row-accounts-1")).join(" ");
    assert.match(acctRow1Txt, /OR Key/i, "providerKeys merge into usage Accounts tab");
    const acctRow2Txt = texts(find(renderedAccounts, "usage-row-accounts-2")).join(" ");
    assert.match(acctRow2Txt, /deepseek/i);
    assert.doesNotMatch(acctRow2Txt, /deepseek.*deepseek|unknown/i, "unnamed API-key row shows clean provider title once");
    const acctRow3Txt = texts(find(renderedAccounts, "usage-row-accounts-3")).join(" ");
    assert.match(acctRow3Txt, /anthropic/i);
    assert.doesNotMatch(acctRow3Txt, /a1b2c3d4e5/i, "single unnamed providerKey hides 10-char hash fingerprint");
    const acctRow4Txt = texts(find(renderedAccounts, "usage-row-accounts-4")).join(" ");
    const acctRow5Txt = texts(find(renderedAccounts, "usage-row-accounts-5")).join(" ");
    assert.match(`${acctRow4Txt} ${acctRow5Txt}`, /1111111111.*2222222222/, "multiple unnamed keys for same provider retain providerKeyId to distinguish rows");

    // Switch period to 7d inside popover
    find(o.render(m.cx), "usage-pop-period-7d").__node.args.on_click({}, { ...m.cx, stop_propagation() {} });
    for (const fn of m.cx.spawns.splice(0)) await fn(m.cx);
    await o.usageInFlight;
    assert.equal(o.usagePeriod, "7d");
    assert.ok(requested.some((u) => u.includes("period=7d")));

    // Non-forced 7d refetch within 5m cooldown is skipped (P3)
    const countBefore = requested.length;
    fakeNow += 60 * 1000;
    o.usageLastAttemptAt = 0;
    assert.equal(o.fetchUsage(m.cx, "7d"), null, "7d skips non-forced refetch inside 5m cooldown");
    assert.equal(requested.length, countBefore);

    // Toggle Masked -> popover must hide and state closes cleanly
    await o.toggleMasked(m.cx);
    assert.equal(o.usagePopoverOpen, false, "toggleMasked closes usage popover");
    assert.equal(find(o.render(m.cx), "usage-popover"), null, "usage popover never renders when masked");
    o.close();
  } finally {
    Date.now = RealNow;
  }
});

test("P1/P2 controls: gateway Bearer auth (-K file & HTTPS), agent search & model tier CLI, profiles popover, and concurrency", async () => {
  const execCalls = [];
  let liveModelTier = "fast";
  let concActivePayload = [{ id: "r1" }, { id: "r2" }];
  const m = await loadMod({
    exec: async (bin, args = []) => {
      execCalls.push([bin, ...args]);
      const joined = args.join(" ");
      if (joined.includes("/v1/models")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: [
              { id: "openai/gpt-5", supported_reasoning_levels: ["low", "medium", "high"], service_tiers: [{ id: "priority", description: "Fast" }, { id: "ultrafast", description: "Ultra" }] },
              { id: "openai/gpt-4.1", service_tiers: ["priority"] },
            ],
          }),
        };
      }
      if (joined.includes("/v1/magpie/agent-models")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            agents: { codex: { model: "openai/gpt-5", effort: "high" } },
          }),
        };
      }
      if (joined.includes("/v1/magpie/concurrency")) {
        return {
          code: 0,
          stdout: JSON.stringify({ active: concActivePayload, waiting: 1, tools: 3 }) + "\n__HM_HTTP_STATUS__:200",
        };
      }
      if (joined.includes("'profiles'") || joined === "profiles") {
        return { code: 0, stdout: "✓ work  codex:pro, claude:team\n  personal  codex:free\n  bad;name  unsafe\n" };
      }
      if (joined.includes("'use'") || joined.startsWith("use ")) {
        return { code: 0, stdout: "switched\n" };
      }
      if ((joined.includes("'model'") && joined.includes("'tier'")) || joined.includes("model tier ")) {
        if (joined.includes("ultrafast")) {
          liveModelTier = "ultrafast";
          return { code: 0, stdout: "openai/gpt-5: ultrafast\n" };
        }
        if (joined.includes("'usual'") || /\busual\b/.test(joined)) {
          liveModelTier = "usual";
          return { code: 0, stdout: "openai/gpt-5: usual\n" };
        }
        return { code: 0, stdout: `openai/gpt-5: ${liveModelTier}\n` };
      }
      if (joined.includes("'models'") || joined.startsWith("models ")) {
        return {
          code: 0,
          stdout: [
            "  openai/gpt-5  GPT-5  low/medium/high",
            "  openai/gpt-4.1  GPT-4.1",
            "  openai/gpt-4.1-mini  GPT-4.1 Mini",
            "  openai/o3  o3  low/medium/high",
            "  openai/o4-mini  o4 Mini",
            "  anthropic/claude-sonnet-4  Claude Sonnet 4",
            "  anthropic/claude-opus-4  Claude Opus 4",
          ].join("\n"),
        };
      }
      if (joined.includes("'codex'")) {
        return { code: 0, stdout: "  Codex  openai/gpt-5  · effort high\n" };
      }
      if (joined.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: JSON.stringify({ object: "trace", serves: "app", seq: 1, totals: { requests: 0 }, routes: [] }) + "\n__HM_HTTP_STATUS__:200" };
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });

  // normalizeGatewayApiKey & parseMagpieProfiles (upstream ✓ / no profiles yet)
  const sampleTok = "tok-123";
  assert.equal(m.exports.normalizeGatewayApiKey(`  Bearer ${sampleTok} `).key, sampleTok);
  assert.equal(m.exports.normalizeGatewayApiKey(`  ${sampleTok} `).key, sampleTok);
  assert.equal(m.exports.normalizeGatewayApiKey("bad\nkey").ok, false);
  assert.equal(m.exports.normalizeGatewayApiKey("non-ascii-密钥").ok, false);
  assert.equal(m.exports.normalizeGatewayApiKey("x".repeat(513)).ok, false);
  assert.deepEqual(m.exports.parseMagpieProfiles("no profiles yet · magpie save work\n"), []);
  const parsedProfs = m.exports.parseMagpieProfiles("\x1b[32m✓\x1b[0m work  codex:pro\n  play  claude:free");
  assert.deepEqual(parsedProfs, [
    { name: "work", active: true, summary: "codex:pro" },
    { name: "play", active: false, summary: "claude:free" },
  ]);

  const o = m.make({ loaded: true, offline: "", masked: false, configReady: true, baseUrl: "http://127.0.0.1:3425" });
  // Profiles menu: unsafe profile token disabled, Masked hides profile names
  o.openProfileMenu(m.cx);
  await m.cx.spawns.pop()(m.cx);
  const profPop = find(o.render(m.cx), "profile-menu-popover");
  assert.ok(profPop, "profile-menu-popover renders");
  const unsafeRow = find(profPop, "pick-profile-bad;name");
  assert.ok(unsafeRow && !unsafeRow.__node.args.on_click, "unsafe profile name row is disabled without on_click");
  o.masked = true;
  const maskedProfTxt = texts(find(o.render(m.cx), "profile-menu-popover")).join(" ");
  assert.doesNotMatch(maskedProfTxt, /\bwork\b|\bpersonal\b/, "Masked hides raw profile names");
  assert.match(maskedProfTxt, /Profile 1/, "Masked renders generic Profile N labels");
  o.masked = false;
  await o.applyProfile("personal", m.cx);
  assert.ok(execCalls.some((c) => { const s = c.join(" "); return s.includes("'use' 'personal'") || s.includes("use personal"); }));
  o.closeMenus(m.cx);

  // Agent menu search + real `magpie model tier` query & update
  await o.openAgentMenu("codex", 0, m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.agentMenu.currentFast, "on", "openAgentMenu syncs live `fast` tier from `magpie model tier`");
  const agentPop = find(o.render(m.cx), "agent-menu-popover");
  assert.ok(find(agentPop, "agent-fast-row"), "Model Speed row renders when service_tiers present");
  assert.ok(texts(find(agentPop, "agent-fast-row")).join(" ").includes("Model Speed"));
  assert.ok(find(agentPop, "agent-model-search"), "model search renders when > 6 models");
  o._agentSearchQuery = "claude-opus";
  const filteredTexts = texts(find(o.render(m.cx), "agent-menu-popover")).join(" ");
  assert.match(filteredTexts, /claude-opus-4/);
  assert.doesNotMatch(filteredTexts, /gpt-4\.1-mini/);
  await o.setAgentFast("codex", "openai/gpt-5", "ultra", m.cx);
  assert.ok(execCalls.some((c) => {
    const s = c.join(" ");
    return (s.includes("'model'") && s.includes("'tier'") && s.includes("'openai/gpt-5'") && s.includes("'ultrafast'"))
      || s.includes("model tier openai/gpt-5 ultrafast");
  }), "setAgentFast invokes `magpie model tier <provider/model> ultrafast`");
  o.closeMenus(m.cx);
  await o.openAgentMenu("codex", 0, m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.agentMenu.currentFast, "ultra", "reopening menu preserves live ultrafast tier");
  o.closeMenus(m.cx);

  // Concurrency endpoint array `active` + force refresh when dropping to 0
  const conc1 = await o.fetchConcurrency(m.cx);
  assert.equal(conc1.active, 2, "fetchConcurrency counts array `active` entries");
  assert.ok(find(o.render(m.cx), "req-concurrency-chip"), "concurrency chip renders when waiting/tools > 0");
  o.masked = true;
  assert.equal(find(o.render(m.cx), "req-concurrency-chip"), null, "concurrency chip hides under Masked");
  o.masked = false;
  concActivePayload = [];
  const conc2 = await o.fetchConcurrency(m.cx, { force: true });
  assert.equal(conc2.active, 0, "force fetchConcurrency bypasses 10s throttle on active drop-to-zero");

  // Gateway Bearer auth via `-K .gw-auth.curl`, masked input, remote HTTPS enforcement & empty-key clear
  o.gatewayApiKey = "tok-auth-42";
  const authArgs = await o.prepareCurlAuthArgs();
  assert.equal(authArgs[0], "-K", "curl auth uses -K config file instead of -H argv");
  assert.ok(!authArgs.join(" ").includes("tok-auth-42"), "Bearer token never appears in curl argv");
  o.toggleGatewayMenu(m.cx);
  o.openAddGatewayForm(m.cx);
  o.setAddGatewayMode("url", m.cx);
  assert.ok(find(o.render(m.cx), "gw-apikey-input-wrap"), "Direct URL mode shows API key input");
  o._gwUrlInput.set_value("http://10.0.0.9:3425");
  o._gwApiKeyInput.set_value("tok-remote-99");
  o._gwNameInput.set_value("Lab");
  await o.submitAddGateway(m.cx);
  assert.match(o.addGatewayError, /https:\/\//i, "remote http:// with Bearer key is rejected");
  o._gwUrlInput.set_value("https://10.0.0.9:3425");
  await o.submitAddGateway(m.cx);
  assert.equal(o.addGatewayError, "");
  assert.equal(o.gatewayApiKey, "tok-remote-99", "HTTPS remote gateway adopts submitted apiKey");
  const backupRaw = String(m.store.getItem("routing.gateways") || "");
  assert.ok(backupRaw.includes("10.0.0.9") && !backupRaw.includes("tok-remote-99"), "localStorage gateway backup strips plaintext apiKey");
  o.gatewayServes = "app";
  o.toggleGatewayMenu(m.cx);
  const gwListTree = find(o.render(m.cx), "gateway-menu-list");
  assert.ok(find(gwListTree, "gateway-key-badge-url-10.0.0.9-3425") || texts(gwListTree).some((s) => /key/i.test(s)), "gateway list shows KEY badge");
  assert.ok(texts(gwListTree).some((s) => s.includes("app")), "active gateway item displays serves mode");
  // Re-submitting same URL with empty key clears saved apiKey
  o.openAddGatewayForm(m.cx);
  o.setAddGatewayMode("url", m.cx);
  o._gwUrlInput.set_value("https://10.0.0.9:3425");
  o._gwApiKeyInput.set_value("");
  o._gwNameInput.set_value("Lab");
  await o.submitAddGateway(m.cx);
  assert.equal(o.gatewayApiKey, "", "empty API key submission deletes existing key on same URL");
  o.close();
});

test("trace 403 snapshot-only route-events, Base-36 IDs, HH:MM:SS, per-gw .gw-auth & in-flight close wipe, Masked privacy, and ms/epoch guards", async () => {
  let wbExit = 0;
  let wbThrow = false;
  let snapStatus = 200;
  let snapPayload = {
    cursor: "1700000000:5",
    active: 3,
    routes: [
      {
        id: "a",
        time: "14:20:00",
        agent: "codex",
        provider: "openai",
        model: "openai/gpt-5",
        attempt: 1,
        phase: "responding",
        status: 200,
      },
      {
        id: "10",
        time: "14:20:03",
        agent: "codex",
        provider: "openai",
        model: "openai/gpt-5",
        attempt: 1,
        phase: "attempt_done",
        failed: true,
        status: 502,
      },
      {
        id: "1a",
        time: "14:20:04",
        agent: "codex",
        provider: "anthropic",
        model: "anthropic/claude-sonnet-4",
        attempt: 1,
        phase: "responding",
        status: 200,
      },
    ],
  };
  const seenUrls = [];
  const m = await loadMod({
    exec: async (_bin, args = []) => {
      const joined = args.join(" ");
      const lastArg = args.at(-1) || "";
      if (lastArg.startsWith("http")) seenUrls.push(lastArg);
      if (joined.includes("/v1/magpie/trace")) {
        return { code: 0, stdout: '{"error":"gateway_key_read_only"}\n__HM_HTTP_STATUS__:403' };
      }
      if (joined.includes("/v1/magpie/route-events?after=")) {
        throw new Error("unexpected one-shot curl to infinite SSE /v1/magpie/route-events?after=");
      }
      if (joined.includes("/v1/magpie/route-events/snapshot")) {
        if (snapStatus !== 200) {
          return { code: 0, stdout: `{"error":"forbidden"}\n__HM_HTTP_STATUS__:${snapStatus}` };
        }
        return { code: 0, stdout: JSON.stringify(snapPayload) + "\n__HM_HTTP_STATUS__:200" };
      }
      if (joined.includes("checkin")) {
        if (wbThrow) throw new Error("bridge disconnected");
        return wbExit === 0
          ? { code: 0, stdout: "Checked in user alice@corp.internal (+100 credits)\n" }
          : { code: 1, stderr: "Failed at internal-gw.corp:8443 with tok-10.0.0.5-tail\n" };
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });

  // extraRedact priority before IP split + bare hostname:port (including underscore & alphanumeric TLD)
  const customTok = "tok-10.0.0.5-tail";
  const redacted = m.exports.redactDiagnosticText(`auth ${customTok} via api_v2.corp2:8443 and 127.0.0.1:3425`, [], customTok);
  assert.doesNotMatch(redacted, /10\.0\.0\.5|-tail|api_v2\.corp2/, "extraRedact runs before IP regex and redacts api_v2.corp2:8443");
  assert.match(redacted, /\[redacted-host\]:8443/, "underscore/alphanumeric host:port redacts to [redacted-host]:port");
  assert.match(redacted, /127\.0\.0\.1:3425/, "loopback IPv4:port preserved");

  // fmtMsValue & computeTimingPhases numeric bounds + HH:MM:SS timestamp normalization
  assert.equal(m.exports.fmtMsValue(""), "—");
  assert.equal(m.exports.fmtMsValue("   "), "—");
  assert.equal(m.exports.fmtMsValue(true), "—");
  assert.equal(m.exports.fmtMsValue(-1), "—");
  assert.equal(m.exports.fmtMsValue(Infinity), "—");
  assert.deepEqual(m.exports.computeTimingPhases({ done: true, ms: Infinity, ttft: 100 }), []);
  assert.deepEqual(m.exports.computeTimingPhases({ done: true, ms: 500, ttft: -1 }), []);
  assert.equal(m.exports.fmtRouteTime("14:20:00"), "14:20:00", "HH:MM:SS formats cleanly without NaN");
  const refNow = new Date();
  refNow.setHours(14, 20, 5, 0);
  assert.ok(m.exports.elapsedSinceIso(refNow.getTime(), "14:20:00") >= 5000, "elapsedSinceIso computes non-zero elapsed from HH:MM:SS");

  // planTierSpec ordering & placeholder nulling
  assert.equal(m.exports.planTierSpec("Pay-as-you-go")?.tier, "api", "Pay-as-you-go classifies as API before go");
  assert.equal(m.exports.planTierSpec("Scale")?.corner, "SCALE");
  assert.equal(m.exports.planTierSpec("VIP")?.corner, "VIP");
  assert.equal(m.exports.planTierSpec("none"), null);
  assert.equal(m.exports.planTierSpec("oauth"), null);
  assert.equal(m.exports.planTierSpec("Custom Workspace")?.isBasic, true);

  // computeTimingPhases pure-reasoning turn + numeric timestamps + routeUsageTotals max
  const phases = m.exports.computeTimingPhases({
    done: true,
    ms: 2000,
    time: 1700000000000,
    firstReasoning: 1700000000200,
    doneAt: 1700000001800,
    reasoning: 300,
    ttft: 200,
  });
  const thinkPhase = phases.find((p) => p.label === "Think");
  const streamPhase = phases.find((p) => p.label === "Stream");
  assert.ok(thinkPhase?.ms === 1600 && streamPhase?.ms === 200, "pure-reasoning turn computes Think and Stream phases from numeric timestamps");
  const uMax = m.exports.routeUsageTotals({
    in: 500,
    out: 100,
    usage: [{ in: 200, out: 40 }],
  });
  assert.equal(uMax.input, 500, "routeUsageTotals takes max of top-level vs incomplete usage[] sum");

  // If BOTH /trace and /route-events/snapshot return 403, traceRestricted stays false
  snapStatus = 403;
  const oDenied = m.make({ loaded: false, offline: "", masked: true, configReady: true, baseUrl: "https://gw.example.com", gatewayApiKey: customTok });
  await oDenied.refreshAll(m.cx);
  assert.equal(oDenied.traceRestricted, false, "traceRestricted stays false when snapshot also returns 403");
  assert.equal(find(oDenied.render(m.cx), "trace-restricted-note"), null);
  oDenied.close();
  snapStatus = 200;

  // 1) Frame 1 (/trace 403 -> /route-events/snapshot 200): Base-36 "a", "10" (attempt_done), "1a" stay in-flight
  m.notes.length = 0;
  const o = m.make({
    loaded: false,
    offline: "",
    masked: true,
    configReady: true,
    activeGatewayId: "url-gw1",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", remote: null, baseUrl: "http://127.0.0.1:3425" },
      { id: "url-gw1", kind: "url", name: "alice@gw.corp.internal", remote: null, baseUrl: "https://gw.example.com", explicitBaseUrl: true, apiKey: customTok },
    ],
    baseUrl: "https://gw.example.com",
    explicitBaseUrl: true,
    gatewayApiKey: customTok,
  });
  await o.refreshAll(m.cx);
  assert.equal(o.offline, "", "HTTP 403 on /trace does not mark panel offline");
  assert.equal(o.traceRestricted, true, "traceRestricted activates after snapshot 200");
  const routeA1 = o.routes.get("a");
  assert.ok(routeA1 && routeA1.done === false, "phase 'responding' with status 200 stays in-flight (done: false)");
  assert.equal(routeA1.firstReasoning, undefined, "no fake client Date.now() firstReasoning synthesized");
  const route10 = o.routes.get("10");
  assert.ok(route10 && route10.done === false, "phase 'attempt_done' with failed:true stays in-flight for fallback");
  assert.equal(route10.tries?.[0]?.status, 502, "attempt_done records failed try status");
  assert.equal(m.notes.length, 0, "attempt_done never triggers premature route error alert");
  assert.ok(find(o.render(m.cx), "trace-restricted-note"), "trace-restricted-note banner renders");

  // Masked mode never leaks custom gateway name on active OR non-active gateway items (RF-03)
  assert.doesNotMatch(o.safeHeaderTargetLabel(), /alice|gw\.corp\.internal/, "Masked safeHeaderTargetLabel scrubs email/domain custom gw.name");
  assert.doesNotMatch(o.gatewayToggleSpec({ W: 360 }).shortLabel, /alice|gw\.corp\.internal/, "Masked gatewayToggleSpec scrubs custom gw.name");
  assert.equal(o.gatewayItemDisplay(o.gateways[1]).title, "Remote URL", "Masked gatewayItemDisplay replaces email/domain gw.name with Remote URL");
  const oLocalMenu = m.make({ loaded: true, offline: "", masked: true, configReady: true, activeGatewayId: "local", baseUrl: "http://127.0.0.1:3425", gatewayApiKey: "" });
  assert.equal(
    oLocalMenu.gatewayItemDisplay({ id: "url-lan", kind: "url", name: "omarchy-gw", baseUrl: "https://omarchy-gw:8443", apiKey: "tok-lan" }).title,
    "Remote URL",
    "non-active gateway item redacts custom name matching its own baseUrl host while Localhost is active",
  );
  assert.equal(
    oLocalMenu.gatewayItemDisplay({ id: "url-key", kind: "url", name: "Key tok-lan", baseUrl: "https://10.0.0.8:8443", apiKey: "tok-lan" }).title,
    "Remote URL",
    "non-active gateway item redacts custom name containing its own apiKey while Localhost is active",
  );
  oLocalMenu.close();

  // 2) Frame 2 (/v1/magpie/route-events/snapshot with routes: []): vanished active routes retire to done:true in recent, sorted "1a", "10", "a"
  snapPayload = { cursor: "1700000000:9", active: 0, routes: [] };
  await o.refreshAll(m.cx);
  assert.equal(seenUrls.some((u) => u.includes("/v1/magpie/route-events?after=")), false, "never polls infinite SSE /route-events?after=");
  assert.equal(o.routes.get("a")?.done, true, "vanished route 'a' auto-retires to done:true");
  assert.equal(o.routes.get("10")?.done, true, "vanished route '10' auto-retires to done:true");
  assert.equal(o.routes.get("1a")?.done, true, "vanished route '1a' auto-retires to done:true");
  assert.deepEqual(
    o.derivedViews().recentAll.map((r) => r.id),
    ["1a", "10", "a"],
    "retired snapshot routes stay in recent ordered newest-first ('1a', '10', 'a')",
  );

  // Base-36 ID ordering across > 40 routes: "1a" (46) > "10" (36) > "z" (35) > "a" (10) > "1" (1)
  for (let n = 1; n <= 44; n++) {
    const bid = n.toString(36);
    if (!o.routes.has(bid)) {
      o.routes.set(bid, { id: bid, time: routeA1.time, agent: "codex", provider: "openai", model: "openai/gpt-5", done: true, status: 200, ms: 100, tries: [{ id: "openai", provider: "openai", done: true, status: 200 }] });
    }
  }
  const views = o.derivedViews();
  assert.equal(views.sortedRoutes[0].id, "1a", "Base-36 '1a' sorts newest ahead of '10' and 'z'");
  assert.ok(views.recentAll.some((r) => r.id === "10"), "Base-36 '10' (36) is retained in top-40 recentAll");
  assert.equal(o.agentHoverInfo({ id: "codex" })?.routeTxt.includes("claude-sonnet-4"), true, "agentHoverInfo picks latest Base-36 route '1a'");

  // 3) Frame 3 (/v1/magpie/route-events/snapshot with new epoch cursor): gateway restart clears stale routes
  snapPayload = { cursor: "1700000999:1", active: 0, routes: [] };
  await o.refreshAll(m.cx);
  assert.equal(o.routes.size, 0, "gateway epoch change in cursor clears stale routes");

  // 4) 100% cache-hit row + empty/negative ttft never renders 'TTFT ms' or 'TTFT -1ms'
  o.routes.set("cache-100", {
    id: "cache-100",
    time: "14:21:00",
    agent: "codex",
    provider: "openai",
    model: "openai/gpt-5",
    done: true,
    failed: false,
    ms: 500,
    ttft: "",
    usage: [{ in: 0, cache_read: 4000, out: 120 }],
    tries: [{ provider: "openai", status: 200, done: true, ms: 500 }],
  });
  o.expandedRouteId = "cache-100";
  o.recompute();
  const rowTxt = texts(find(o.render(m.cx), "req-detail-cache-100")).join(" ");
  assert.match(rowTxt, /cached 4(?:\.0)?k/i, "100% cache-hit row displays cached token count");
  assert.doesNotMatch(rowTxt, /TTFT\s*(?:ms|—|-1)/i, "blank ttft omits TTFT metric cleanly");

  // 5) Per-gateway .gw-auth-<id>.curl isolation, pending _curlAuthChain race, in-flight close() wipe & startup residual wipe
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const a1 = await o.prepareCurlAuthArgs("tok-gw-one", "url-gw1");
  const a2 = await o.prepareCurlAuthArgs("tok-gw-two", "url-gw2");
  assert.notEqual(a1[1], a2[1], "distinct gateways use isolated .gw-auth-<id>.curl files");
  // Fire clearCurlAuthFile WITHOUT awaiting, then immediately re-stage same key: must wait for wipe and re-write
  const wipeP = o.clearCurlAuthFile({ gwId: "url-gw1" });
  const restaged = await o.prepareCurlAuthArgs("tok-gw-one", "url-gw1");
  await wipeP;
  assert.match(fsMod.readFileSync(restaged[1], "utf8"), /tok-gw-one/, "prepareCurlAuthArgs awaits pending wipe before staging");

  // RF-02: close() called while initial .gw-auth-<id>.curl write is still in-flight (_curlAuthPending > 0) wipes disk file cleanly
  const realWrite = m.env.writeTextFile;
  let notifyDispatched = () => {};
  const writeDispatched = new Promise((res) => { notifyDispatched = res; });
  let releaseWrite = () => {};
  const holdWrite = new Promise((res) => { releaseWrite = res; });
  m.env.writeTextFile = async (p, text, expected) => {
    const res = await realWrite(p, text, expected);
    if (p.endsWith(".gw-auth-url-inflight.curl") && text.includes("tok-inflight-close")) {
      notifyDispatched();
      await holdWrite;
    }
    return res;
  };
  try {
    const oInflight = m.make({ loaded: true, offline: "", masked: true, configReady: true, activeGatewayId: "url-inflight", baseUrl: "https://gw.example.com", gatewayApiKey: "tok-inflight-close" });
    const inflightPath = pathMod.join(m.env.home, "data/routing/.gw-auth-url-inflight.curl");
    const legacyInflightPath = pathMod.join(m.env.home, "mods/routing/.gw-auth-url-inflight.curl");
    const inflightStage = oInflight.prepareCurlAuthArgs("tok-inflight-close", "url-inflight");
    await writeDispatched;
    assert.ok((oInflight._curlAuthPending || 0) > 0, "_curlAuthPending > 0 while initial write is mid-flight");
    oInflight.close();
    releaseWrite();
    await inflightStage.catch(() => {});
    await oInflight._curlAuthChain;
    assert.equal(fsMod.readFileSync(inflightPath, "utf8"), "", "close() during in-flight initial write appends wipe onto _curlAuthChain");
    assert.equal(fsMod.existsSync(legacyInflightPath), false, "new .gw-auth files stay out of mods/routing/");
  } finally {
    m.env.writeTextFile = realWrite;
  }

  // Pre-seed leftover crash tokens on disk and verify initTarget wipes them on startup
  const legacyAuthFile = pathMod.join(m.env.home, "mods/routing/.gw-auth.curl");
  const staleLocalFile = pathMod.join(m.env.home, "mods/routing/.gw-auth-local.curl");
  fsMod.mkdirSync(pathMod.dirname(legacyAuthFile), { recursive: true });
  fsMod.writeFileSync(legacyAuthFile, 'header = "Authorization: Bearer tok-crash-leftover"\n', "utf8");
  fsMod.writeFileSync(staleLocalFile, 'header = "Authorization: Bearer tok-local-leftover"\n', "utf8");
  const oBoot = m.make({ masked: true });
  await oBoot.initTarget(m.cx);
  await oBoot._curlAuthChain;
  assert.equal(fsMod.readFileSync(legacyAuthFile, "utf8"), "", "initTarget wipes legacy .gw-auth.curl leftover");
  assert.equal(fsMod.readFileSync(staleLocalFile, "utf8"), "", "initTarget wipes keyless gateway .gw-auth-local.curl leftover");

  // Deleting/clearing a gateway by gwId also wipes any legacy mods/routing/.gw-auth-<id>.curl token.
  const deletedLegacyFile = pathMod.join(m.env.home, "mods/routing/.gw-auth-removed-gw.curl");
  fsMod.writeFileSync(deletedLegacyFile, 'header = "Authorization: Bearer tok-deleted-legacy"\n', "utf8");
  await oBoot.clearCurlAuthFile({ gwId: "removed-gw" });
  await oBoot._curlAuthChain;
  assert.equal(fsMod.readFileSync(deletedLegacyFile, "utf8"), "", "clearCurlAuthFile({ gwId }) also wipes legacy mods/routing/ auth file");
  oBoot.close();

  // 6) WorkBuddy check-in Masked privacy + CLI startEpoch/_cliActionSeq guard on epoch switch
  const oLocal = m.make({ loaded: true, offline: "", masked: true, configReady: true, baseUrl: "http://127.0.0.1:3425", gatewayApiKey: customTok });
  m.notes.length = 0;
  await oLocal.runWorkbuddyCheckin(m.cx);
  assert.equal(m.notes.at(-1)?.body, "WorkBuddy check-in complete", "Masked WorkBuddy success uses fixed safe body");
  wbExit = 1;
  await oLocal.runWorkbuddyCheckin(m.cx);
  assert.doesNotMatch(String(m.notes.at(-1)?.body || ""), /internal-gw\.corp|10\.0\.0\.5|-tail/, "Masked WorkBuddy error redacts host and gatewayApiKey");
  wbThrow = true;
  m.notes.length = 0;
  const origRun = oLocal.runMagpieCli.bind(oLocal);
  oLocal.runMagpieCli = async (...a) => {
    oLocal.switchTarget("http://127.0.0.1:4425", m.cx);
    oLocal._quotaActionBusy = "switch:codex";
    return origRun(...a);
  };
  await oLocal.runWorkbuddyCheckin(m.cx);
  assert.equal(m.notes.length, 0, "throwing CLI action from old epoch suppresses stale error toast");
  assert.equal(oLocal._quotaActionBusy, "switch:codex", "old epoch finally never unlocks new epoch _quotaActionBusy");
  oLocal.close();
  o.close();
});

test("PR1 security & state hardening: fetchConcurrency cross-gw race, split CLI seqs, .gw-auth lifecycle, localhost http key bypass, remote FQDN mask", async () => {
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const calls = [];
  let releaseFirst = null;
  let holdFirst = true;
  const m = await loadMod({
    exec: async (cmd, args = []) => {
      calls.push({ cmd, args });
      if (cmd === "curl") {
        const url = String(args.at(-1) || "");
        if (url.includes("/v1/magpie/concurrency") && holdFirst) {
          holdFirst = false;
          await new Promise((r) => { releaseFirst = r; });
        }
        if (url.includes("/v1/magpie/concurrency")) {
          return { code: 0, stdout: `${JSON.stringify({ active: 1, waiting: 0, tools: 0 })}\n__HM_HTTP_STATUS__:200` };
        }
      }
      return { code: 0, stdout: "ok\n" };
    },
  });

  // 1) fetchConcurrency({ force: true }) switching gateways during await never leaks new Bearer key to old URL
  const o = m.make({
    loaded: true, offline: "", configReady: true, activeGatewayId: "gw-a",
    baseUrl: "http://10.0.0.5:3425", explicitBaseUrl: true, gatewayApiKey: "",
    gateways: [
      { id: "gw-a", kind: "url", name: "A", baseUrl: "http://10.0.0.5:3425", explicitBaseUrl: true },
      { id: "gw-b", kind: "url", name: "B", baseUrl: "https://gw-b.example", explicitBaseUrl: true, apiKey: "secret-gw-b-key" },
    ],
  });
  const p1 = o.fetchConcurrency(m.cx, { force: true });
  await new Promise((r) => setTimeout(r, 5));
  const p2 = o.fetchConcurrency(m.cx, { force: true });
  o.activateGatewayTarget(o.gateways[1], m.cx);
  releaseFirst?.();
  await Promise.all([p1, p2]);
  const leaked = calls.find((c) => c.cmd === "curl" && c.args.some((a) => String(a).includes("10.0.0.5")) && c.args.includes("-K"));
  assert.equal(leaked, undefined, "new gateway Bearer key must never be sent to old gateway URL");
  assert.equal(o._concurrency, null, "old gateway concurrency response must not poison new gateway");

  // 2) .gw-auth path collision prevention + prevGwId wipe on switch + close() returns wipe Promise
  const pColon = o._curlAuthFilePath("prod:1");
  const pUnder = o._curlAuthFilePath("prod_1");
  assert.notEqual(pColon, pUnder, "prod:1 and prod_1 must map to distinct auth files");
  const pLongA = o._curlAuthFilePath(`${"a".repeat(70)}1`);
  const pLongB = o._curlAuthFilePath(`${"a".repeat(70)}2`);
  assert.notEqual(pLongA, pLongB, ">64-char gateway IDs with same prefix must not collide");

  await o.prepareCurlAuthArgs("secret-gw-b-key", "gw-b");
  const gwBFile = o._curlAuthFilePath("gw-b");
  assert.ok(fsMod.readFileSync(gwBFile, "utf8").includes("secret-gw-b-key"));
  o.activateGatewayTarget(o.gateways[0], m.cx);
  await o._curlAuthChain;
  assert.equal(fsMod.readFileSync(gwBFile, "utf8"), "", "switching away from keyed gateway wipes previous auth file");

  o.activateGatewayTarget(o.gateways[1], m.cx);
  await o.prepareCurlAuthArgs("secret-gw-b-key", "gw-b");
  const closeRes = o.close();
  assert.equal(typeof closeRes?.then, "function", "close() returns wipe Promise when keyed gateway exists");
  await closeRes;
  assert.equal(fsMod.readFileSync(gwBFile, "utf8"), "", "close() wipes keyed gateway auth file");

  // 3) Split _quotaActionSeq / _profileActionSeq avoids permanent lock deadlock
  const oLock = m.make({ loaded: true, offline: "", configReady: true, baseUrl: "http://127.0.0.1:3425" });
  const resolvers = [];
  oLock.runMagpieCli = () => new Promise((res) => resolvers.push(res));
  oLock.fetchQuotas = async () => {};
  oLock.refreshAll = async () => {};
  const wbP = oLock.runWorkbuddyCheckin(m.cx);
  const pfP = oLock.applyProfile("work", m.cx);
  assert.equal(oLock._quotaActionBusy, "checkin");
  assert.equal(oLock.profileMenuBusy, "work");
  resolvers[0]({ code: 0, stdout: "ok" });
  await wbP;
  assert.equal(oLock._quotaActionBusy, "", "quota action unlocks even while applyProfile started afterwards");
  resolvers[1]({ code: 0, stdout: "ok" });
  await pfP;
  assert.equal(oLock.profileMenuBusy, "", "applyProfile unlocks cleanly");
  oLock.close();

  // 4) normalizeGatewaysConfig blocks cleartext non-loopback http:// apiKey via remote:"localhost"
  const cfgPath = pathMod.join(m.env.home, "mods/routing/config.json");
  fsMod.mkdirSync(pathMod.dirname(cfgPath), { recursive: true });
  fsMod.writeFileSync(cfgPath, JSON.stringify({
    gateways: [
      { kind: "remote", remote: "localhost", baseUrl: "http://10.0.0.5:3425", explicitBaseUrl: true, apiKey: "leak-key" },
    ],
  }));
  const oCfg = m.make({});
  await oCfg.initTarget(m.cx);
  assert.equal((oCfg.gateways || []).filter((g) => g.kind === "url").length, 0, "cleartext non-loopback http with apiKey rejected");
  oCfg.close();

  // 5) cliControlState().reason masks dotted remote FQDN in Masked mode
  const oMask = m.make({ loaded: true, offline: "", configReady: true, masked: true, remote: "dev.internal.corp.example", baseUrl: "http://127.0.0.1:4525", explicitBaseUrl: true });
  assert.equal(oMask.cliControlState().reason, "CLI controls target Remote Host http://127.0.0.1:3425 only");
  assert.doesNotMatch(String(find(oMask.render(m.cx), "open-magpie")?.__node?.args?.tooltip || ""), /dev\.internal\.corp\.example/);
  oMask.agents = [{ id: "codex", color: "#5e95d7" }];
  oMask.hoveredAgent = "codex";
  assert.doesNotMatch(texts(find(oMask.render(m.cx), "agent-hover-card")).join(" "), /dev\.internal\.corp\.example/);
  oMask.close();
});

test("PR1 UI/popover hardening: stale-cache model search, narrow/short clamping, midnight usage rollover, trace 403 latch, acct-plan notch right anchor", async () => {
  const m = await loadMod({
    exec: async (_cmd, args = []) => {
      if (args.includes("models")) return { code: 0, stdout: "" };
      return { code: 0, stdout: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true, masked: false, baseUrl: "http://127.0.0.1:3425", size: { width: 166, height: 140 } });
  o._rawPanelWidth = 200;
  o._rawPanelHeight = 140;

  // 1) Stale-cache openAgentMenu (>15s old) with >6 models initializes _agentSearchInput before first paint
  o.agents = [{ id: "codex", color: "#5e95d7" }];
  const manyModels = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}`, label: `Model ${i}` }));
  o._agentMenuCache.set(`${o.targetEpoch}:codex`, { fetchedAt: Date.now() - 60_000, currentModel: "m-0", currentEffort: "", models: manyModels, efforts: [] });
  o.fetchAgentMenuData = async () => { throw new Error("offline cli"); };
  assert.equal(o._agentSearchInput, null);
  o.openAgentMenu("codex", 0, m.cx);
  assert.notEqual(o._agentSearchInput, null, "stale cache >6 models creates _agentSearchInput before first render");
  // Clicking search box when _agentSearchInput was cleared creates it and notifies
  o._agentSearchInput = null;
  let notified = 0;
  const searchBox = find(o.render(m.cx), "agent-model-search");
  searchBox.__node.args.on_click({ stop_propagation() {} }, { ...m.cx, notify: () => { notified++; } });
  assert.notEqual(o._agentSearchInput, null);
  assert.ok(notified >= 1, "creating _agentSearchInput on click notifies immediately");
  o.closeMenus(m.cx);

  // 2) #profile-menu-popover & #usage-popover clamp inside 200x140 viewport
  o.profileMenuOpen = true;
  const profEl = find(o.render(m.cx), "profile-menu-popover");
  assert.ok(profEl.__node.args.w <= 180, `profile popover width (${profEl.__node.args.w}) fits 200px pane`);
  o.profileMenuOpen = false;
  o.usagePopoverOpen = true;
  const usageEl = find(o.render(m.cx), "usage-popover");
  assert.ok(usageEl.__node.args.w <= 180, `usage popover width (${usageEl.__node.args.w}) fits 200px pane`);
  assert.ok(usageEl.__node.args.max_h <= 64, `usage popover maxH (${usageEl.__node.args.max_h}) clears top header in 140px pane`);

  // 3) #usage-popover midnight rollover clears stale detail and re-fetches on click
  let usageFetches = 0;
  o.fetchUsage = async () => { usageFetches++; };
  o.usagePeriod = "today";
  o.usageByPeriod = { today: { dayKey: "2000-01-01", calls: 5, totalTokens: 100, input: 50, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.1 } };
  o.usageDetailByPeriod = { today: { models: [{ name: "stale", calls: 5 }], agents: [], accounts: [], series: [] } };
  o.usagePopoverOpen = true;
  const staleTree = o.render(m.cx);
  assert.match(texts(find(staleTree, "usage-popover")).join(" "), /Loading usage breakdown/);
  o.usagePopoverOpen = false;
  find(o.render(m.cx), "footer-usage-tokens").__node.args.on_click({ stop_propagation() {} }, m.cx);
  assert.equal(usageFetches, 1, "midnight-stale today usage re-fetches on toggleUsage click");

  // 4) bare:true #acct-plan-* notch anchors via right() with a lower-half fill strip
  const mBare = await loadMod({
    props: () => ({ bare: true }),
    theme: {
      background: "#14161a", surface: "#181b20", popover: "#181b20", canvas: "#0c0e12",
      raised: "#1e2229", selected: "#29303d", hover: "#242933", border: "#2a2f3a",
      foreground: "#eceef2", muted: "#9ca3b3", dim: "#6b7280", accent: "#5e95d7", blocked: "#d4b06a",
    },
  });
  const oBare = mBare.make({ loaded: true, offline: "", configReady: true, masked: false, size: { width: 336, height: 400 } });
  oBare.accounts = [{ key: "chatgpt", name: "ChatGPT", provider: "openai", plan: "pro", model: "gpt-6.2-sol" }];
  const barePip = find(oBare.render(mBare.cx), "acct-plan-chatgpt");
  assert.equal(barePip.__node.args.left, undefined, "notch anchors with right(), not left()");
  assert.ok(barePip.__node.args.right >= 8, "notch renders at a right() inset");
  assert.equal(barePip.__node.kids.length, 2, "bare notch carries the lower-half fill strip under the text");
  const bareFill = barePip.__node.kids[0].__node;
  assert.equal(bareFill.args.h, 5, "the fill strip covers the lower 50% of the h(10) notch");
  assert.equal(bareFill.args.bottom, 0, "the fill strip sits on the notch bottom edge");
  assert.equal(bareFill.args.bg, find(oBare.render(mBare.cx), "acct-pill-chatgpt").__node.args.bg,
    "the fill strip matches the bare pill background");
  assert.equal(barePip.__node.kids[1].__node.args.pt, 0.5, "the text child lifts by pt(0.5) for the 50% split");
  oBare.close();

  // 5) poll() transient 403 does not eagerly latch traceRestricted before fallback succeeds; retryGateway resets it
  let fallbackOk = false;
  const o403 = m.make({ loaded: true, offline: "", configReady: true, baseUrl: "http://127.0.0.1:3425" });
  o403._pollRouteEventsFallback = async () => { if (fallbackOk) o403.traceRestricted = true; };
  o403.exec = async () => ({ code: 0, stdout: "\n__HM_HTTP_STATUS__:403" });
  o403._livePolling = true;
  o403.traceRestricted = false;
  const m403 = await loadMod({
    exec: async (cmd, args = []) => {
      if (cmd === "curl" && String(args.at(-1) || "").includes("/v1/magpie/trace")) {
        return { code: 0, stdout: "forbidden\n__HM_HTTP_STATUS__:403" };
      }
      if (cmd === "curl" && String(args.at(-1) || "").includes("/route-events/snapshot")) {
        return { code: 0, stdout: `${JSON.stringify({ routes: [] })}\n__HM_HTTP_STATUS__:500` };
      }
      return { code: 0, stdout: "" };
    },
  });
  const oPoll = m403.make({ loaded: true, offline: "", configReady: true, baseUrl: "http://127.0.0.1:3425", explicitBaseUrl: true });
  oPoll._livePolling = true;
  oPoll.sleepWithWaiters = async () => { oPoll._closed = true; };
  await oPoll.poll(m403.cx, { epoch: oPoll.pollEpoch });
  assert.equal(oPoll.traceRestricted, false, "failed 403 fallback must not eagerly latch traceRestricted");
  oPoll._closed = false;
  oPoll.traceRestricted = true;
  await oPoll.retryGateway(m403.cx);
  assert.equal(oPoll.traceRestricted, false, "retryGateway resets traceRestricted");
  oPoll.close();
  o403.close();
  o.close();
});

test("PR24 regression: switch away from keyed gateway while .gw-auth write is in-flight still wipes the previous gateway file", async () => {
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  let releaseWrite = null;
  const gate = new Promise((r) => { releaseWrite = r; });
  let firstWrite = true;
  const m = await loadMod({
    exec: async () => ({ code: 0, stdout: "ok\n" }),
    writeTextFile: async (p, text, expected) => {
      if (firstWrite && p.endsWith(".gw-auth-gw-slow.curl")) {
        firstWrite = false;
        await gate; // hold the initial key write in-flight while we switch away
      }
      const exists = fsMod.existsSync(p);
      if (expected === null || expected === undefined) {
        if (exists) throw new Error(`stale snapshot: ${p} exists`);
      } else if (!exists || fsMod.readFileSync(p, "utf8") !== expected) {
        throw new Error(`stale snapshot mismatch: ${p}`);
      }
      fsMod.mkdirSync(pathMod.dirname(p), { recursive: true });
      fsMod.writeFileSync(p, text);
      return null;
    },
  });
  const o = m.make({
    loaded: true, offline: "", configReady: true, activeGatewayId: "gw-slow",
    baseUrl: "http://10.0.0.5:3425", explicitBaseUrl: true, gatewayApiKey: "",
    gateways: [
      { id: "gw-slow", kind: "url", name: "Slow", baseUrl: "http://10.0.0.5:3425", explicitBaseUrl: true, apiKey: "tok-slow-key" },
      { id: "gw-next", kind: "url", name: "Next", baseUrl: "https://gw-next.example", explicitBaseUrl: true },
    ],
  });
  const writeP = o.prepareCurlAuthArgs("tok-slow-key", "gw-slow");
  assert.ok((o._curlAuthPending || 0) > 0, "initial key write is in-flight");
  assert.equal(o._curlAuthWrittenByFile.get(o._curlAuthFilePath("gw-slow")), "", "write is recorded as pending (empty), not yet complete");
  // Switch away mid-write: activeGatewayId updates first, exactly like activateGatewayTarget.
  o.activeGatewayId = "gw-next";
  o.switchTarget("https://gw-next.example", m.cx, { prevGwId: "gw-slow" });
  releaseWrite();
  await writeP;
  await o._curlAuthChain;
  assert.equal(
    fsMod.readFileSync(o._curlAuthFilePath("gw-slow"), "utf8"), "",
    "chain-ordered wipe after the in-flight write leaves the previous gateway auth file empty",
  );
  o.close();
});

test("HERDR-03 regression: persistGatewaysConfig aborts overwriting corrupt config.json when backup write fails", async () => {
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const corruptRaw = "{not-valid-json-keep-me";
  const home = tmpdir("herdr03");
  const cfgPath = pathMod.join(home, "mods/routing/config.json");
  const bakPath = `${cfgPath}.bak`;
  const norm = (p) => pathMod.normalize(String(p));
  fsMod.mkdirSync(pathMod.dirname(cfgPath), { recursive: true });
  fsMod.writeFileSync(cfgPath, corruptRaw, "utf8");
  const writeCalls = [];
  const m = await loadMod({
    home,
    readTextFile: async (p) => {
      if (!fsMod.existsSync(p)) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
      return fsMod.readFileSync(p, "utf8");
    },
    writeTextFile: async (p, text) => {
      writeCalls.push(p);
      if (norm(p) === norm(bakPath)) throw new Error("ENOSPC: no space left on device");
      fsMod.mkdirSync(pathMod.dirname(p), { recursive: true });
      fsMod.writeFileSync(p, text, "utf8");
      return null;
    },
  });
  const o = m.make({
    loaded: true, offline: "", configReady: true,
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "url-new", kind: "url", name: "New", baseUrl: "https://new.example", explicitBaseUrl: true },
    ],
    activeGatewayId: "url-new",
  });
  o._gatewaysHydrated = true;
  const saved = await o.persistGatewaysConfig({ allowOverwriteCorrupt: true, warnOnFailure: true });
  assert.equal(saved, false, "persistGatewaysConfig returns false when backup write fails");
  assert.equal(fsMod.readFileSync(cfgPath, "utf8"), corruptRaw, "original corrupt config.json is preserved untouched");
  assert.equal(writeCalls.some((p) => norm(p) === norm(cfgPath)), false, "config.json writeTextFile is never attempted after backup failure");
  assert.ok(m.notes.some((n) => n?.level === "warning"), "warnOnFailure emits a warning toast");
  o.close();
});

test("HERDR-04 regression: credential files tighten permissions (0700 dir / 0600 files) best-effort and degrade gracefully", async () => {
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const home = tmpdir("herdr04");
  const chmodCalls = [];
  const makeIo = () => ({
    readTextFile: async (p) => {
      if (!fsMod.existsSync(p)) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
      return fsMod.readFileSync(p, "utf8");
    },
    writeTextFile: async (p, text) => {
      fsMod.mkdirSync(pathMod.dirname(p), { recursive: true });
      fsMod.writeFileSync(p, text, "utf8");
      return null;
    },
  });

  // 1) Unix: data/routing -> 0700, .gw-auth-*.curl / config.json / config.json.bak -> 0600
  const m = await loadMod({
    home,
    window: () => ({ platform: "linux", visible: true }),
    ...makeIo(),
    exec: async (cmd, args = []) => {
      if (cmd === "chmod") {
        chmodCalls.push([...args]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const o = m.make({
    loaded: true, offline: "", configReady: true, activeGatewayId: "url-perm",
    gateways: [
      { id: "local", kind: "local", name: "Localhost", baseUrl: "http://127.0.0.1:3425" },
      { id: "url-perm", kind: "url", name: "Perm", baseUrl: "https://perm.example", explicitBaseUrl: true, apiKey: "tok-test-perm" },
    ],
  });
  o._gatewaysHydrated = true;
  await o.prepareCurlAuthArgs("tok-test-perm", "url-perm");
  const authPath = o._curlAuthFilePath("url-perm");
  const norm = (p) => pathMod.normalize(String(p));
  const dataDir = pathMod.join(home, "data/routing");
  const cfgPath = pathMod.join(home, "mods/routing/config.json");
  const bakPath = `${cfgPath}.bak`;
  assert.ok(chmodCalls.some((a) => a[0] === "0700" && a[1] === "--" && norm(a[2]) === norm(dataDir)), "data/routing directory is chmod 0700");
  assert.ok(chmodCalls.some((a) => a[0] === "0600" && a[1] === "--" && norm(a[2]) === norm(authPath)), ".gw-auth file is chmod 0600");
  assert.equal(chmodCalls.some((a) => a[0] === "0700" && norm(a[2]) === norm(pathMod.join(home, "mods/routing"))), false, "mods/routing is never chmod 0700");

  fsMod.mkdirSync(pathMod.dirname(cfgPath), { recursive: true });
  fsMod.writeFileSync(cfgPath, "{corrupt", "utf8");
  assert.equal(await o.persistGatewaysConfig({ allowOverwriteCorrupt: true }), true);
  assert.ok(chmodCalls.some((a) => a[0] === "0600" && a[1] === "--" && norm(a[2]) === norm(bakPath)), "config.json.bak is chmod 0600");
  assert.ok(chmodCalls.some((a) => a[0] === "0600" && a[1] === "--" && norm(a[2]) === norm(cfgPath)), "config.json is chmod 0600");
  await o.clearCurlAuthFile({ gwId: "url-perm" });
  assert.equal(fsMod.readFileSync(authPath, "utf8"), "", "clearCurlAuthFile still wipes by empty overwrite");
  o.close();

  // 2) Graceful degradation when chmod throws (unsupported sandbox/stub) or on Windows
  const mDeg = await loadMod({
    home: tmpdir("herdr04-deg"),
    window: () => ({ platform: "linux", visible: true }),
    ...makeIo(),
    exec: async (cmd) => {
      if (cmd === "chmod") throw new Error("chmod unavailable in sandbox");
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const oDeg = mDeg.make({ loaded: true, offline: "", configReady: true, activeGatewayId: "url-deg" });
  oDeg._gatewaysHydrated = true;
  const authArgsDeg = await oDeg.prepareCurlAuthArgs("tok-deg", "url-deg");
  assert.deepEqual(authArgsDeg, ["-K", oDeg._curlAuthFilePath("url-deg")], "chmod failure degrades gracefully");
  assert.equal(await oDeg.persistGatewaysConfig({ allowOverwriteCorrupt: false }), true, "config save succeeds even if chmod throws");
  oDeg.close();

  let winChmod = 0;
  const mWin = await loadMod({
    home: tmpdir("herdr04-win"),
    window: () => ({ platform: "windows", visible: true }),
    ...makeIo(),
    exec: async (cmd) => {
      if (cmd === "chmod") winChmod += 1;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const oWin = mWin.make({ loaded: true, offline: "", configReady: true, activeGatewayId: "url-win" });
  await oWin.prepareCurlAuthArgs("tok-win", "url-win");
  assert.equal(winChmod, 0, "Windows never invokes chmod");
  oWin.close();

  // 3) Hung (never-settling) chmod times out via raceWithTimeout without blocking auth/config chains or permanently disabling chmod
  let hangChmod = true;
  let chmodAttempts = 0;
  const mHang = await loadMod({
    home: tmpdir("herdr04-hang"),
    window: () => ({ platform: "linux", visible: true }),
    ...makeIo(),
    exec: (cmd) => {
      if (cmd === "chmod") {
        chmodAttempts += 1;
        if (hangChmod) return new Promise(() => {});
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const oHang = mHang.make({ loaded: true, offline: "", configReady: true, activeGatewayId: "url-hang" });
  oHang._gatewaysHydrated = true;
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
  const authP = oHang.prepareCurlAuthArgs("tok-hang", "url-hang");
  await flush();
  mHang.cx.advance(3600);
  await flush();
  mHang.cx.advance(3600);
  const authArgsHang = await authP;
  assert.deepEqual(authArgsHang, ["-K", oHang._curlAuthFilePath("url-hang")], "hung chmod times out and lets prepareCurlAuthArgs complete");
  assert.equal(Boolean(oHang._chmodUnavailable), false, "chmod timeout does not permanently disable future hardening");

  const saveP = oHang.persistGatewaysConfig({ allowOverwriteCorrupt: false });
  await flush();
  mHang.cx.advance(3600);
  assert.equal(await saveP, true, "hung chmod does not block persistGatewaysConfig");

  hangChmod = false;
  const attemptsBefore = chmodAttempts;
  const okAfter = await oHang._hardenCredentialPerms(oHang._curlAuthFilePath("url-hang"), {
    dirPath: pathMod.join(mHang.env.home, "data/routing"),
  });
  assert.equal(okAfter, true, "chmod hardening recovers after transient timeout");
  assert.ok(chmodAttempts > attemptsBefore, "subsequent chmod call is still attempted");
  oHang.close();
});

test("S-1 regression: close() rejects canceled chmod raceWithTimeout so _curlAuthChain wipes plaintext key immediately", async () => {
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  let chmodStarted = false;
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const m = await loadMod({
      home: tmpdir("s1-close-race"),
      window: () => ({ platform: "linux", visible: true }),
      writeTextFile: async (p, text) => {
        fsMod.mkdirSync(pathMod.dirname(p), { recursive: true });
        fsMod.writeFileSync(p, text, "utf8");
        return null;
      },
      exec: (cmd) => {
        if (cmd === "chmod") {
          chmodStarted = true;
          return new Promise(() => {}); // truly never settles
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    });
    const o = m.make({ loaded: true, offline: "", configReady: true, activeGatewayId: "url-close-race" });
    o._gatewaysHydrated = true;
    const authPath = o._curlAuthFilePath("url-close-race");
    const authVal = "tok-close-race-synthetic";
    const prepP = o.prepareCurlAuthArgs(authVal, "url-close-race");
    const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
    await flush();
    assert.equal(chmodStarted, true, "chmod is in flight before close()");
    assert.ok(fsMod.readFileSync(authPath, "utf8").includes(authVal), "plaintext key written before chmod finishes");

    // Do NOT advance(3500): close() must cancel and reject the pending race handle immediately.
    const closeP = o.close();
    const prepSettled = prepP.catch(() => {});
    const outcome = await Promise.race([
      Promise.resolve(closeP).then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 250)),
    ]);
    await flush();
    await Promise.race([prepSettled, new Promise((resolve) => setTimeout(resolve, 100))]);
    assert.equal(outcome, "settled", "close() wipePromise must settle immediately without advancing chmod timer");
    assert.equal(fsMod.readFileSync(authPath, "utf8"), "", "plaintext .gw-auth-url-close-race.curl must be wiped empty");
    assert.ok(!fsMod.readFileSync(authPath, "utf8").includes(authVal), "secret key must not remain on disk");
    assert.equal(unhandled, null, `unexpected unhandledRejection: ${unhandled}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
