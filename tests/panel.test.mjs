// What the panel draws: the whole of render(), run against the demo stage.
//
// texts() is every string the tree would show, in drawing order, so a line
// like "Requests | 2 active | · | 4 recent" is asserted as it reads on screen.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadMod, storage, texts, find, ROOT } from "./harness.mjs";

// the stage demo.json describes, as config.json's "demo": true loads it
async function demo() {
  const m = await loadMod({ home: ROOT });
  const o = m.make({ demo: true });
  await o.loadDemo(m.cx);
  assert.equal(o.offline, "", "demo.json loaded");
  const draw = () => texts(o.render(m.cx));
  return { o, cx: m.cx, draw, line: () => draw().join(" | ") };
}

test("the demo stage draws, top to bottom", async () => {
  const { line } = await demo();
  const s = line();
  for (const part of ["Magpie", "Agent Quota", "Requests", "Masked", "pid 48210"]) assert.ok(s.includes(part), `draws ${part}`);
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

test("the update pill: only when a newer release exists, right after the title", async () => {
  const { o, cx, draw } = await demo();
  o.demo = false; // a demo stage never offers an update
  o.modVersion = "1.2.3";

  o.upd.latest = "1.2.3";
  assert.equal(find(o.render(cx), "mod-update"), null, "on the latest release: no pill");
  assert.deepEqual(texts(find(o.render(cx), "mod-version")), ["v1.2.3"], "subtle version badge sits next to the title");
  assert.deepEqual(texts(find(o.render(cx), "open-magpie")), ["Magpie", "↗"], "launch control sits directly on Magpie title with jump arrow");
  assert.match(find(o.render(cx), "open-magpie").__node.args.tooltip, /localhost · 127\.0\.0\.1:3425/);
  assert.deepEqual(draw().slice(0, 4), ["Magpie", "↗", "v1.2.3", "mods/routing/icons/refresh.svg"], "version badge and refresh icon follow Magpie ↗ directly with no inline host clutter");

  o.upd.latest = "1.3.0";
  assert.equal(find(o.render(cx), "mod-version"), null, "version badge yields to update pill");
  assert.deepEqual(draw().slice(0, 5), ["Magpie", "↗", "·", "mods/routing/icons/update.svg", "Update 1.3.0"]);

  o.updateBusy = true;
  assert.ok(texts(find(o.render(cx), "mod-update")).includes("Updating…"));
  o.updateBusy = false;

  o.modVersion = "";
  assert.equal(find(o.render(cx), "mod-update"), null, "version unknown: never guesses");
  assert.equal(find(o.render(cx), "mod-version"), null, "version unknown: no version badge");
  assert.deepEqual(draw().slice(0, 3), ["Magpie", "↗", "mods/routing/icons/refresh.svg"]);
  o.modVersion = "2.0.0";
  assert.equal(find(o.render(cx), "mod-update"), null, "a build ahead of the latest release: no pill");
  assert.deepEqual(texts(find(o.render(cx), "mod-version")), ["v2.0.0"]);

  o.modVersion = "1.2.3"; o.demo = true;
  assert.equal(find(o.render(cx), "mod-update"), null, "demo mode: no pill");
  const demoBadge = find(o.render(cx), "mod-version");
  assert.deepEqual(texts(demoBadge), ["v1.2.3"]);
  assert.match(demoBadge.__node.args.tooltip, /Demo mode/);
});

test("version badge visibility across offline, narrow-profile, non-ready, and checking states", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.configReady = false;
  o.modVersion = "0.7.1";
  const pendingBadge = find(o.render(cx), "mod-version");
  assert.deepEqual(texts(pendingBadge), ["v0.7.1"]);
  assert.ok(!pendingBadge.__node.methods.has("cursor_pointer"), "not clickable before configReady");
  assert.ok(!pendingBadge.__node.args.on_click, "no click handler before configReady");
  assert.ok(!pendingBadge.__node.args.on_hover, "no hover handler before configReady");
  assert.match(pendingBadge.__node.args.tooltip, /Loading configuration…/);
  assert.doesNotMatch(pendingBadge.__node.args.tooltip, /Click to check/);

  o.configReady = true;
  o.offline = "Gateway unreachable";
  assert.deepEqual(texts(find(o.render(cx), "mod-version")), ["v0.7.1"], "visible even while gateway is offline");
  o.offline = "";

  o.profiles = [{ name: "Default" }];
  o.remoteLabel = "localhost · 127.0.0.1:3425";
  o.size = { width: 185, height: 200 };
  assert.equal(find(o.render(cx), "mod-version"), null, "yields on ultra-narrow panels (< 190px) when profiles control is shown");

  o.size = { width: 246, height: 200 };
  const narrowProfTree = o.render(cx);
  assert.deepEqual(texts(find(narrowProfTree, "mod-version")), ["v0.7.1"], "stays visible at narrow sidebar width (246px) alongside profiles control");
  assert.deepEqual(texts(find(narrowProfTree, "open-magpie")), ["Magpie", "↗"], "title carries compact launch arrow while full address lives in hover tooltip");
  assert.match(find(narrowProfTree, "open-magpie").__node.args.tooltip, /localhost · 127\.0\.0\.1:3425/);
  assert.notEqual(find(narrowProfTree, "profile-toggle"), null);

  o.size = { width: 325, height: 200 };
  o.upd.latest = "0.7.1";
  const midTree = o.render(cx);
  assert.deepEqual(texts(find(midTree, "mod-version")), ["v0.7.1"], "visible at 310..339px");

  o.size = { width: 340, height: 200 };
  o.updateChecking = true;
  const checkingTree = o.render(cx);
  const checkingBadge = find(checkingTree, "mod-version");
  assert.deepEqual(texts(checkingBadge), ["v0.7.1…"]);
  assert.match(checkingBadge.__node.args.tooltip, /Checking for updates…/);
  assert.ok(!checkingBadge.__node.methods.has("cursor_pointer"));
});

test("version badge, update pill, masked toggle, and footer refresh carry informative tooltips", async () => {
  const { o, cx } = await demo();
  o.demo = false;
  o.configReady = true;
  o.modVersion = "0.7.1";
  o.upd.latest = "0.7.1";
  o.upd.checkedAt = Date.now() - 5 * 60 * 1000;
  o.relNotes = {
    items: [
      { version: "0.7.2", date: "2026-11-30", notes: ["Add header version badge", "Lazy GitHub release notes hover"] },
      { version: "0.7.1", date: "2026-11-28", notes: ["Refined request diagnostic card"] },
    ],
    fetchedAt: Date.now(),
    triedAt: Date.now(),
    fails: 0,
    missedVer: "",
    misses: 0,
  };

  const vTip = find(o.render(cx), "mod-version").__node.args.tooltip;
  assert.match(vTip, /herdr-magpie v0\.7\.1/);
  assert.match(vTip, /Up to date · checked 5m ago/);
  assert.match(vTip, /v0\.7\.1 \(2026-11-28\)/);
  assert.match(vTip, /• Refined request diagnostic card/);

  // floor boundary checks: 59.9m -> 59m, 23.9h -> 23h, 24h -> 1d
  o.upd.checkedAt = Date.now() - (59 * 60 + 55) * 1000;
  assert.match(find(o.render(cx), "mod-version").__node.args.tooltip, /checked 59m ago/);
  o.upd.checkedAt = Date.now() - (23 * 3600 + 3500) * 1000;
  assert.match(find(o.render(cx), "mod-version").__node.args.tooltip, /checked 23h ago/);
  o.upd.checkedAt = Date.now() - 24 * 3600 * 1000;
  assert.match(find(o.render(cx), "mod-version").__node.args.tooltip, /checked 1d ago/);

  o.upd.latest = "0.7.2";
  const uTip = find(o.render(cx), "mod-update").__node.args.tooltip;
  assert.match(uTip, /herdr-magpie 0\.7\.1 → 0\.7\.2/);
  assert.match(uTip, /v0\.7\.2 \(2026-11-30\)/);
  assert.match(uTip, /• Add header version badge/);

  o.upd.latest = "0.7.1";
  o.upd.checkedAt = Date.now() - 5 * 60 * 1000;
  o.upd.fails = 2;
  const errTip = find(o.render(cx), "mod-version").__node.args.tooltip;
  assert.match(errTip, /Last update check failed \(last ok 5m ago\) · Click to retry/);

  assert.match(find(o.render(cx), "toggle-masked").__node.args.tooltip, /Privacy masking ON/);
  o.masked = false;
  assert.match(find(o.render(cx), "toggle-masked").__node.args.tooltip, /Privacy masking OFF/);

  const drawn = texts(o.render(cx));
  const refreshBtn = find(o.render(cx), "refresh-all");
  assert.deepEqual(texts(refreshBtn), ["mods/routing/icons/refresh.svg"], "header refresh uses vector SVG instead of Unicode glyph");
  assert.ok(drawn.indexOf("mods/routing/icons/refresh.svg") < drawn.indexOf("Agent Quota"), "refresh-all sits in the top header ahead of Agent Quota");
  assert.equal(refreshBtn.__node.args.tooltip, "Refresh trace, quotas & check updates");

  o.traceBusy = true;
  assert.equal(find(o.render(cx), "refresh-all").__node.args.tooltip, "Refreshing…");
  o.traceBusy = false;

  const quotaRefreshBtn = find(o.render(cx), "quota-refresh");
  assert.deepEqual(texts(quotaRefreshBtn), ["mods/routing/icons/refresh.svg"], "quota refresh uses the same vector SVG icon");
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
  assert.match(strip, /×2/, "the summary chip carries the account count");
});

// the Agent Quota block as drawn: icons by their file name, everything up to the Requests header
const quota = (drawn) => drawn.slice(drawn.indexOf("Agent Quota"), drawn.indexOf("Requests"))
  .map((s) => s.replace(/^mods\/routing\/icons\/([\w-]+)\.(png|svg)$/, "[$1]")).join(" ");

test("the demo stage shows the current quota designs", async () => {
  const { o, draw } = await demo();
  // folded away: one number per provider, at most four of them
  assert.ok(quota(draw()).includes("[antigravity-color] Antigravity ×3 99% [claudecode-color] Claude ×2 88% [codex-color] OpenAI Codex 18% [cursor] Cursor 0%"), quota(draw()));

  o.quotaOpen = true;
  const q = quota(draw());
  // a pair per model family, each after its icon; a family with nothing left
  assert.ok(q.includes("Ultra [gemini-color] 97% · 87% [claude-color] 100% · 10%"), q);
  assert.ok(q.includes("Team [gemini-color] 62% · 99% [claude-color] Exhausted"), q);
  // one account unfolded into the bars a pair stands for
  assert.ok(q.includes("Pro Resets in 3d Gemini · 5 Hours 100% Gemini · 7 Days 92% Claude & GPT · 5 Hours 100% Claude & GPT · 7 Days 100%"), q);
  // multi-account folded provider; lone amber window; exhausted; balance; ready
  assert.ok(q.includes("Claude · Max Plan 76% · 88% 2 Accounts"), q);
  assert.ok(q.includes("OpenAI Codex · Pro Plan 18%"), q);
  assert.ok(q.includes("Cursor · Pro Plan Exhausted"), q);
  assert.ok(q.includes("DeepSeek $48.20"), q);
  assert.ok(q.includes("Google AI Studio Ready"), q);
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

  // remote, invalid config, non-local baseUrl, or discovered custom port keeps Retry but hides Start Magpie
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
  assert.notEqual(find(o.render(m.cx), "offline-retry"), null);
  assert.equal(find(o.render(m.cx), "start-magpie"), null);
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
