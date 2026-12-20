// What the quota panel says an account has left.
//
// The numbers here were worked out by hand from the windows in each case, not
// read back from the code: a provider with a 5 hours at 71% inside a 7 days at
// 96% must read "71% · 96%", whatever the code does to get there.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadMod, texts, find, ROOT, storage } from "./harness.mjs";

const RED = "#e26a6a", GOLD = "#d4b06a", GREEN = "#34d399";
const mod = await loadMod();
const o = mod.make();

const W = (name, remaining, resetsAt, pool) => ({ name, remaining, used: 100 - remaining, resetsAt, pool });
// the folded reading of one account: its text and the colour of each number
function read(account, compact = false) {
  const q = o.normalizeQuotaItem({ provider: "x", ...account });
  const r = o.quotaRead(q.allow, compact);
  return {
    q,
    text: r ? r.segs.map((s) => s.text).join(" ") : null,
    colors: r ? r.segs.filter((s) => !s.sep).map((s) => s.color) : [],
  };
}
const stack = (h5, d7) => ({ windows: [W("5 hours", h5, "2030-01-19T15:00:00Z"), W("7 days", d7, "2030-01-24T13:00:00Z")] });

test("regression: quota remaining values clamp, and non-finite readings stay an unknown third state", () => {
  const pal = { ok: GREEN, warn: GOLD, err: RED, muted: "#8a8f98" };
  // Finite readings clamp into [0, 100].
  for (const [remaining, expected] of [[-20, 0], [250, 100], ["25", 25]]) {
    const r = read({ windows: [{ name: "5 hours", remaining }] });
    assert.equal(r.q.left, expected);
    assert.doesNotMatch(r.text, /NaN|-[0-9]|250%/);
    assert.deepEqual(r.colors, [expected === 0 ? RED : expected < 30 ? GOLD : GREEN]);
    const spec = mod.exports.quotaWindowBarSpec({ remaining }, pal);
    assert.equal(spec.left, expected);
    assert.ok(Number.isFinite(spec.frac) && spec.frac >= 0 && spec.frac <= 1);
    if (!expected) assert.equal(spec.color, RED, "exhaustion cannot light green");
  }
  // A non-finite reading is unknown, never zero: no Exhausted, no red 0%.
  for (const remaining of ["n/a", Infinity, NaN]) {
    assert.equal(mod.exports.winLeftValue({ remaining }), null);
    const r = read({ windows: [{ name: "5 hours", remaining }] });
    assert.equal(r.q.left, null);
    assert.equal(r.text, null, "an unknown window reads as nothing, not 0%");
    const spec = mod.exports.quotaWindowBarSpec({ remaining }, pal);
    assert.equal(spec.left, null);
    assert.equal(spec.valText, "\u2014");
    assert.equal(spec.exhausted, false);
    assert.notEqual(spec.color, GREEN, "unknown cannot light green");
    assert.equal(spec.color, pal.muted, "unknown bars take the muted ink");
  }
  // normalizeQuotaItem with a non-finite reported left renders nothing.
  const unknownItem = o.normalizeQuotaItem({ provider: "p", left: "n/a" });
  assert.equal(unknownItem.left, null);
  assert.equal(o.quotaRead(unknownItem.allow), null, "an unknown reading never reads Exhausted");
  // Reported {left} values: finite ones clamp, non-finite ones stay unknown.
  assert.equal(read({ left: -20 }).q.left, 0);
  assert.equal(read({ left: 250 }).q.left, 100);
  assert.equal(read({ left: "bad" }).q.left, null);
  assert.equal(read({ left: "bad" }).text, null);
  // used-only windows follow the same rules.
  for (const [used, expected] of [["bad", null], [-20, 100], [250, 0], ["25", 75]]) {
    assert.equal(o.winLeft({ used }), expected);
  }
  assert.equal(o.winLeft({}), 100, "absent usage keeps the established default");
  assert.equal(o.winLeft({ unlimited: true, remaining: "bad" }), 100);
  // maybeAlertQuota ignores unknown readings — no alert, no record, no
  // cooldown spent — so the next real reading still alerts Low Quota.
  const before = mod.notes.length;
  o.maybeAlertQuota("p", "Provider", null, 900_000);
  o.maybeAlertQuota("p", "Provider", NaN, 900_000);
  assert.equal(mod.notes.length, before, "unknown readings raise no alert");
  assert.equal(o.prevQuotaLeft.has("p"), false, "unknown readings are not recorded");
  assert.equal(o.prevQuotaTier.has("p"), false, "unknown readings burn no cooldown tier");
  // 5 minutes later a real 12% reading still alerts: had the unknown call
  // been recorded as 0%/exhausted with its cooldown stamp, this one would
  // be suppressed instead (and an Exhausted alert would already have fired).
  o.maybeAlertQuota("p", "Provider", 12, 1_200_000);
  assert.equal(mod.notes.length, before + 1, "the next real reading still alerts");
  assert.match(mod.notes.at(-1).title, /Low Quota: Provider/);
  o.prevQuotaLeft.delete("p");
  o.prevQuotaTier.delete("p");
  o.alertCooldowns.delete("q:p");
});

test("regression: an unknown long window guards its pool — a spent short window reads paused, never Exhausted", () => {
  // 5 hours at 0 beside a 7 days whose reading is "n/a": the unknown long
  // window may outlast every known one, so the spent short window pauses the
  // pool and the 0 never reaches maybeAlertQuota as an Exhausted reading.
  const q = o.normalizeQuotaItem({ provider: "mix-guard", windows: [W("5 hours", 0, "2030-01-19T15:00:00Z"), W("7 days", "n/a", "2030-01-24T13:00:00Z")] });
  assert.equal(q.allow.length, 1);
  assert.notEqual(q.allow[0].state, "spent", "an unknown longer window blocks the spent verdict");
  assert.equal(q.allow[0].state, "paused", "the spent short window pauses the pool");
  assert.equal(q.left, null, "no finite left ever reaches the alert math");
  const r = o.quotaRead(q.allow);
  assert.ok(r, "the pool still reads");
  assert.doesNotMatch(r.segs.map((s) => s.text).join(" "), /Exhausted/);
  // maybeAlertQuota sees left null: no alert, no record, no cooldown burned.
  const before = mod.notes.length;
  o.maybeAlertQuota("mix-guard", "Mix Guard", q.left, 900_000);
  assert.equal(mod.notes.length, before, "an unknown long window raises no Quota Exhausted alert");
  assert.equal(o.prevQuotaLeft.has("mix-guard"), false, "nothing is recorded");
  assert.equal(o.alertCooldowns.has("q:mix-guard"), false, "no cooldown is burned");
  // The contrast path is untouched: a known 7 days at 80 still reads
  // "0% · 80%" — the short window's 0 is a pace, not an exhaustion.
  const c = read(stack(0, 80));
  assert.equal(c.text, "0% · 80%");
  // The same null-left pool summed across two accounts of one vendor: the
  // group summary must not let account order decide which reading survives.
  const savedQuotas = o.quotas;
  try {
    const mixedAcct = o.normalizeQuotaItem({ provider: "mix-group", windows: [W("5 hours", 0, "2030-01-19T15:00:00Z"), W("7 days", "n/a", "2030-01-24T13:00:00Z")] });
    const knownAcct = o.normalizeQuotaItem({ provider: "mix-group", windows: stack(0, 80).windows });
    const spentAcct = o.normalizeQuotaItem({ provider: "mix-group", windows: [W("7 days", 0, "2030-01-24T13:00:00Z")] });
    const groupRead = (accounts) => {
      o.quotas = { "mix-group": { provider: "mix-group", name: "Mix Group", accounts } };
      const s = o.quotaPanelModel({}, 380, 0).provById.get("mix-group").summary;
      const r = o.quotaRead(s.allow);
      return r ? r.segs.map((g) => g.text).join(" ") : null;
    };
    assert.equal(groupRead([mixedAcct, knownAcct]), "0% · 80%", "the known 80% long window survives whichever account comes first");
    assert.equal(groupRead([knownAcct, mixedAcct]), "0% · 80%", "…and whichever account comes second");
    assert.equal(groupRead([spentAcct, mixedAcct]), "0%", "a spent 7 days never drags the paused pool to Exhausted");
    assert.equal(groupRead([mixedAcct, spentAcct]), "0%", "…in either account order");
  } finally {
    o.quotas = savedQuotas;
  }
});

test("a window's length is read off its name", () => {
  const spans = { "5 hours": 5, "5h": 5, "1 day": 24, "7 days": 168, "Gemini · 7 days": 168, weekly: 168, "30 min": 0.5, "1 month": 720 };
  for (const [name, hours] of Object.entries(spans)) assert.equal(o.winSpan(name), hours, name);
  for (const name of ["Credits", "gemini-4-carbon", "Grok Bot", "Total", ""]) assert.equal(o.winSpan(name), null, `${name} is not a span`);
});

test("5 hours inside 7 days: short window first, long window after, percentages only", () => {
  const r = read(stack(71, 96));
  assert.equal(r.text, "71% · 96%");
  assert.deepEqual(r.colors, [GREEN, GREEN]);
  assert.doesNotMatch(r.text, /5h|7d|hour|day/i, "no span labels");
  assert.equal(read(stack(71, 96), true).text, "96%", "the summary strip shows the long window");
});

test("each number has its own traffic light: red under 10, gold under 30", () => {
  assert.deepEqual(read(stack(8, 90)).colors, [RED, GREEN]);
  assert.deepEqual(read(stack(20, 25)).colors, [GOLD, GOLD]);
  assert.deepEqual(read(stack(29, 30)).colors, [GOLD, GREEN]);
  assert.deepEqual(read(stack(9, 10)).colors, [RED, GOLD]);
});

test("the long window empty is Exhausted, however full the short one reports", () => {
  const r = read(stack(100, 0));
  assert.equal(r.text, "Exhausted");
  assert.deepEqual(r.colors, [RED]);
  assert.equal(r.q.left, 0, "never the 50 an average would give");
  assert.equal(r.q.leftResetsAt, "2030-01-24T13:00:00Z", "back when the 7 days resets");
  assert.equal(read(stack(100, 0), true).text, "0%", "strip");
  assert.equal(read(stack(100, 0.4)).text, "Exhausted", "0.4% is drawn as 0%, so it counts as spent");
  assert.equal(read(stack(0, 0)).text, "Exhausted", "both empty");
  assert.equal(read({ windows: [W("1 day", 100, "a"), W("7 days", 0, "b")] }).text, "Exhausted", "1 day inside 7 days");
});

test("only the short window empty: 0% beside what the long one holds", () => {
  const r = read(stack(0, 80));
  assert.equal(r.text, "0% · 80%");
  assert.deepEqual(r.colors, [RED, GREEN]);
  assert.equal(r.q.left, 0, "nothing can be called right now");
  assert.equal(r.q.leftResetsAt, "2030-01-19T15:00:00Z", "back when the 5 hours resets");
  assert.equal(read(stack(0, 80), true).text, "0%", "strip: the short window is what blocks");
});

test("a lone window is one number", () => {
  assert.equal(read({ windows: [W("5 hours", 40, "a")] }).text, "40%");
  assert.equal(read({ windows: [W("Credits", 2, "a")] }).text, "2%");
});

test("several pools: each column shows its tightest pool, nothing is averaged", () => {
  const pools = { windows: [
    W("A · 7 days", 10, "a7", "A"), W("A · 5 hours", 100, "a5", "A"),
    W("B · 7 days", 75, "b7", "B"), W("B · 5 hours", 94, "b5", "B")] };
  const r = read(pools);
  assert.equal(r.text, "94% · 10%");
  assert.deepEqual(r.colors, [GREEN, GOLD]);
  assert.equal(read(pools, true).text, "10%");
  const two = (a, b) => ({ windows: [W("A · 7 days", a, "a", "A"), W("B · 7 days", b, "b", "B")] });
  assert.equal(read(two(0, 0)).text, "Exhausted", "every pool spent");
  assert.equal(read(two(0, 60)).text, "0%", "one pool spent, one not: 0%, not Exhausted and not 30%");
  assert.equal(read(two(100, 100)).text, "100%");
  assert.equal(read({ windows: [W("gemini-4-carbon", 0, "t"), W("gemini-4-argon", 100, "t")] }).text, "0%", "per-model meters: the empty one, not their mean");
});

test("a number the gateway reports, a credit breakdown, and no percentage at all", () => {
  assert.equal(read({ left: 42 }).text, "42%");
  assert.equal(read({ left: 0 }).text, "Exhausted");
  assert.equal(read({ balance: "$3" }).text, null, "a balance has no percentage");
  const credits = { provider: "workbuddy", windows: [
    { name: "Credits", used: 100 }, { name: "Extra credits", remaining: 8.6 }, { name: "Total credits", remaining: 7.16 }] };
  assert.equal(read(credits).text, "7%", "read off Total credits");
});

// --- an account that holds several model families ------------------------------

const G = "gemini-color", C = "claude-color";
const fams = (windows) => {
  const f = o.quotaFamilies(o.normalizeQuotaItem({ provider: "x", windows }).allow);
  return f && f.map((x) => [x.icon, o.quotaRead(x.allows).segs.map((g) => g.text).join(" ")]);
};
const pool = (name, h5, d7) => [W(`${name} · 7 days`, d7, "d", name), W(`${name} · 5 hours`, h5, "h", name)];

test("two model families read as one pair each, never as one pair for both", () => {
  // one pair would say "97% · 10%": a 5 hours from Gemini beside a 7 days from Claude
  assert.deepEqual(fams([...pool("Gemini", 97, 87), ...pool("Claude & GPT", 100, 10)]), [[G, "97% · 87%"], [C, "100% · 10%"]]);
  assert.deepEqual(fams([...pool("Claude & GPT", 100, 10), ...pool("Gemini", 97, 87)]).map((f) => f[0]), [G, C], "Gemini first, whatever order the gateway gives");
});

test("a family with nothing left says so beside the one that still has", () => {
  assert.deepEqual(fams([...pool("Gemini", 62, 99), ...pool("Claude & GPT", 100, 0)]), [[G, "62% · 99%"], [C, "Exhausted"]]);
  assert.deepEqual(fams([...pool("Gemini", 0, 99), ...pool("Claude & GPT", 100, 40)]), [[G, "0% · 99%"], [C, "100% · 40%"]]);
  assert.equal(fams([...pool("Gemini", 100, 0), ...pool("Claude & GPT", 100, 0)]), null, "nothing left anywhere is one Exhausted, not two");
});

test("pools that share an icon are one family, read by its tightest", () => {
  const w = [...pool("Gemini", 85, 65), ...pool("Claude & GPT", 100, 100), W("Gemini 4 Argon · 7 days", 24, "a", "Gemini 4 Argon")];
  assert.deepEqual(fams(w), [[G, "85% · 24%"], [C, "100% · 100%"]]);
});

test("nothing to tell apart: the plain reading stays", () => {
  assert.equal(fams(pool("Gemini", 97, 87)), null, "one family");
  assert.equal(fams([W("5 hours", 71, "a"), W("7 days", 96, "b")]), null, "no pools at all");
  assert.equal(fams([...pool("Gemini", 97, 87), W("Gemini 4 Argon · 7 days", 24, "a", "Gemini 4 Argon")]), null, "two pools, one icon");
  assert.equal(fams([...pool("A", 97, 87), ...pool("B", 100, 10)]), null, "pools with no icon of their own to go by");
  assert.equal(fams([...pool("Gemini", 97, 87), ...pool("Mystery", 100, 10)]), null, "one unknown pool: no icon is guessed for it");
  assert.equal(fams([W("gemini-4-carbon", 0, "t"), W("claude-opus", 100, "t")]), null, "per-model meters are not pools");
});

test("client display rules never split a model family into two pools", () => {
  // A DeepSeek-Harness client or a QwenPaw client beside its own vendor stays one
  // family: the display-only regexes are never consulted for pool aggregation.
  const ds = fams([...pool("DeepSeek", 97, 87), ...pool("DeepSeek-Harness", 90, 80)]);
  assert.equal(ds, null, "DeepSeek + DeepSeek-Harness stay one family, not two");
  const qw = fams([...pool("Qwen", 97, 87), ...pool("QwenPaw", 90, 80)]);
  assert.equal(qw, null, "Qwen + QwenPaw stay one family, not two");
  // A distinct family still reads as a pair beside one of these pools.
  assert.deepEqual(fams([...pool("DeepSeek", 97, 87), ...pool("DeepSeek-Harness", 90, 80), ...pool("Gemini", 60, 40)]),
    [[G, "60% · 40%"], ["deepseek-color", "90% · 80%"]],
    "Gemini first, DeepSeek family one entry read by its tightest pool");
});

// --- the gateway's reply, through the panel ------------------------------------

const reply = fs.readFileSync(path.join(ROOT, "tests/fixtures/quotas.json"), "utf8");

// a panel that asked its gateway for quotas and got the fixture back
async function panel(over = {}) {
  const calls = [];
  const m = await loadMod({ exec: async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: reply, stderr: "" }; } });
  const p = m.make({ loaded: true, offline: "", configReady: true, quotaOpen: true, ...over });
  await p.fetchQuotas(m.cx);
  return { p, calls, cx: m.cx, row: (id) => texts(find(p.render(m.cx), id)).join(" ") };
}

test("the panel asks the gateway it was pointed at", async () => {
  const { calls } = await panel({ baseUrl: "http://127.0.0.1:9999" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "curl");
  assert.equal(calls[0].at(-1), "http://127.0.0.1:9999/v1/magpie/quotas");
});

test("every account of a provider is kept", async () => {
  const { p } = await panel();
  const accounts = (id) => p.quotas[id].accounts.map((a) => a.alias || a.user);
  assert.deepEqual(accounts("agy-cli"), ["Ultra", "Pro"], "both agy-cli accounts");
  assert.deepEqual(accounts("workbuddy-ai"), ["Spare 1", "Spare 2", "Spare 3"]);
  assert.equal(p.quotas.stepfun.accounts.length, 1, "a plan and its balance are one account");
  assert.equal(p.quotas.stepfun.accounts[0].balance, "¥3.20");
  const keys = Object.values(p.quotas).flatMap((g) => g.accounts.map((a) => `${g.provider}::${a.key}`));
  assert.equal(new Set(keys).size, keys.length, "account keys are unique");
  assert.equal(Object.values(p.quotas).reduce((n, g) => n + g.accounts.length, 0), 14, "15 entries; StepFun's balance is merged into its plan");
});

test("folded provider rows read as designed", async () => {
  const { p, row } = await panel();
  // provider                 what its windows hold                         -> the row
  assert.match(row("quota-prov-hdr-gemini-web"), /71% · 96%/);          // 5h 71, 7d 96
  assert.match(row("quota-prov-hdr-devin"), /Exhausted/);                // 1d 100, 7d 0
  assert.doesNotMatch(row("quota-prov-hdr-devin"), /\d+%/, "no percentage beside Exhausted");
  assert.match(row("quota-prov-hdr-workbuddy"), /(^| )7%/);              // Total credits 7.2
  assert.match(row("quota-prov-hdr-cursor"), /48%/);                     // its Grok meter
  assert.match(row("quota-prov-hdr-stepfun"), /97%/);
  assert.match(row("quota-prov-hdr-arkapi"), /Ready/);                   // Masked hides dollar balance
  assert.doesNotMatch(row("quota-prov-hdr-arkapi"), /\$12\.50/);
  p.masked = false;
  assert.match(row("quota-prov-hdr-arkapi"), /\$12\.50/);                // Shown reveals balance
  assert.match(row("quota-prov-hdr-agentrouter-github"), /Error/);
});

const GEM = "mods/routing/icons/gemini-color.png", CLA = "mods/routing/icons/claude-color.png";

test("a folded provider with two model families shows a pair per family, each after its icon", async () => {
  const { row } = await panel();
  // agy-cli: per pool, the better-off of its two accounts.
  //   Gemini         Ultra 5h 94 / 7d 75   (Pro: 85 / 65)
  //   Gemini 4 Argon Pro only: 7d 24       -> same icon as Gemini, so the Gemini family
  //   Claude & GPT   Pro   5h 100 / 7d 100 (Ultra: 100 / 10)
  // Gemini family: short 94, long min(75, 24) = 24. Claude family: 100, 100.
  assert.ok(row("quota-prov-hdr-agy-cli").includes(`${GEM} 94% · 24% ${CLA} 100% · 100%`), row("quota-prov-hdr-agy-cli"));
  // a provider with one family is drawn as before: no family icon before its numbers
  assert.ok(!row("quota-prov-hdr-gemini-web").includes(`${GEM} 71%`), row("quota-prov-hdr-gemini-web"));
});

test("the note on how a provider is reached is not drawn; a region is", async () => {
  const { p, cx, row } = await panel();
  assert.equal(p.quotas["agy-cli"].name, "Antigravity (local agy CLI)", "what the gateway calls it");
  assert.ok(row("quota-prov-hdr-agy-cli").includes(" Antigravity mods/"), row("quota-prov-hdr-agy-cli")); // the name, then the first family icon
  assert.ok(row("quota-prov-hdr-stepfun").includes("StepFun (China)"), "a parenthesis that tells providers apart stays");
  assert.doesNotMatch(texts(p.render(cx)).join(" "), /local agy/i, "nowhere on the open panel");
  p.quotaOpen = false;
  p.quotas = { "agy-cli": p.quotas["agy-cli"] };
  const strip = texts(p.render(cx)).join(" ");
  assert.ok(strip.includes("Antigravity x2") && !/local agy/i.test(strip), strip);
});

test("an expanded provider lists each account with its own reading", async () => {
  const { p, row } = await panel();
  p.expandedProviders.add("agy-cli");
  const ultra = row("quota-acct-hdr-agy-cli-u:ada@example.com");
  const pro = row("quota-acct-hdr-agy-cli-u:grace@example.com");
  assert.match(ultra, /Ultra/);
  assert.ok(ultra.includes(`${GEM} 94% · 75% ${CLA} 100% · 10%`), ultra); // each family's own 5 hours and 7 days
  assert.match(pro, /Pro/);
  assert.ok(pro.includes(`${GEM} 85% · 24% ${CLA} 100% · 100%`), pro);    // Gemini: short 85, long min(65, Argon 24)
});

test("an unfolded account shows its bars instead of the folded reading", async () => {
  const { p, row } = await panel();
  p.expandedProviders.add("agy-cli");
  p.expandedAccounts.add("agy-cli::u:ada@example.com");
  assert.ok(!row("quota-acct-hdr-agy-cli-u:ada@example.com").includes(GEM), "no reading in the header of an open account");
  const body = row("quota-acct-agy-cli-u:ada@example.com");
  for (const bar of ["Gemini · 5 Hours", "Gemini · 7 Days", "Claude & GPT · 5 Hours", "Claude & GPT · 7 Days"]) assert.ok(body.includes(bar), bar);
});

test("a panel too narrow for two pairs gives each family its one number", async () => {
  const { p, row } = await panel();
  p.expandedProviders.add("agy-cli");
  p.size = { width: 280, height: 200 };
  const ultra = row("quota-acct-hdr-agy-cli-u:ada@example.com");
  assert.ok(ultra.includes(`${GEM} 75% ${CLA} 10%`), ultra); // the long window of each
});

test("masked hides account addresses; unmasking shows them", async () => {
  const { p, cx } = await panel();
  for (const id of Object.keys(p.quotas)) p.expandedProviders.add(id);
  assert.equal(p.masked, true, "masked is the default");
  assert.doesNotMatch(texts(p.render(cx)).join(" "), /@example\.com|555\*+0100/);
  p.masked = false;
  assert.match(texts(p.render(cx)).join(" "), /grace@example\.com/);
});

test("the summary strip gives one number per provider", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  const strip = () => texts(p.render(cx)).join(" ");
  assert.doesNotMatch(strip(), /\d+% · \d+%/, "no pairs in the strip");
  assert.doesNotMatch(strip(), /Exhausted/, "the strip says 0%");

  // a provider with two model families is one number there too, with no family
  // icons: the tightest long window among the pools it would read as a pair
  p.quotas = { "agy-cli": p.quotas["agy-cli"] };
  assert.ok(strip().includes("Antigravity x2 24%"), strip());
  assert.ok(!strip().includes(GEM) && !strip().includes(CLA), "no family icons in the strip");
});

test("quota-panel, quota-header, and quota-summary expose stable ids and reliable toggle clicks", async () => {
  const { p, calls, cx } = await panel({ quotaOpen: false });
  const treeClosed = p.render(cx);
  const panelEl = find(treeClosed, "quota-panel");
  const headerClosed = find(treeClosed, "quota-header");
  const summaryEl = find(treeClosed, "quota-summary");
  assert.ok(panelEl, "quota-panel has stable id");
  assert.ok(headerClosed, "quota-header has stable id");
  assert.ok(summaryEl, "quota-summary has stable id");
  assert.ok(panelEl.__node.methods.has("overflow_hidden"), "quota-panel clips children to rounded corners");
  assert.ok(headerClosed.__node.methods.has("hover"), "quota-header has hover feedback");
  assert.ok(headerClosed.__node.methods.has("rounded_t"), "quota-header has rounded top corners");
  assert.ok(summaryEl.__node.methods.has("hover"), "quota-summary has hover feedback");
  assert.ok(summaryEl.__node.methods.has("rounded_b"), "quota-summary has rounded bottom corners");

  // Click quota-summary to open
  summaryEl.__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, true, "clicking quota-summary opens quota panel");

  // Mouse down + click quota-refresh: stop_propagation() prevents bubbling & toggling quotaOpen
  let downStopped = false;
  const refreshDownCx = { ...cx, stop_propagation: () => { downStopped = true; } };
  const refreshEl = find(p.render(cx), "quota-refresh");
  assert.equal(typeof refreshEl.__node.args.on_mouse_down, "function", "quota-refresh handles on_mouse_down");
  assert.equal(refreshEl.__node.args.on_mouse_up, undefined, "quota-refresh does not intercept on_mouse_up");
  refreshEl.__node.args.on_mouse_down({}, refreshDownCx);
  assert.equal(downStopped, true, "quota-refresh on_mouse_down stops propagation");

  let stopped = false;
  const refreshCx = { ...cx, stop_propagation: () => { stopped = true; } };
  const callsBefore = calls.length;
  const spawnsBefore = cx.spawns.length;
  refreshEl.__node.args.on_click({}, refreshCx);
  assert.equal(stopped, true, "quota-refresh stops propagation");
  assert.equal(p.quotaOpen, true, "quota-refresh does not flip quotaOpen");
  assert.equal(cx.spawns.length, spawnsBefore + 1, "quota-refresh queues one fetch spawn");
  await cx.spawns.at(-1)(cx);
  assert.equal(calls.length, callsBefore + 1, "quota-refresh triggers exactly one fetch");

  // Click quota-header to close, then click again to open, then close
  find(p.render(cx), "quota-header").__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "clicking quota-header closes quota panel");
  find(p.render(cx), "quota-header").__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, true, "clicking quota-header opens quota panel");
  find(p.render(cx), "quota-header").__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "clicking quota-header closes quota panel again");
});

test("window mouse-up clears residual drag state without swallowing the next quota-header click", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  p.expandedProviders.add("agy-cli");
  const stopCx = { ...cx, stop_propagation: () => {} };

  // 1. Provider drag started, released outside quotaPanel via root on_window_mouse_up + cx.advance(0)
  const root1 = p.render(cx);
  assert.equal(typeof root1.__node.args.on_window_mouse_up, "function", "root has on_window_mouse_up");
  assert.equal(typeof root1.__node.args.on_mouse_up, "function", "root has bubbling on_mouse_up");
  find(root1, "quota-prov-hdr-agy-cli").__node.args.on_mouse_down({}, stopCx);
  assert.equal(p.dragProvider, "agy-cli");
  root1.__node.args.on_window_mouse_up({}, cx);
  cx.advance(0);
  assert.equal(p.dragProvider, null, "dragProvider cleared after window mouse up timer");
  assert.equal(p.overProvider, null, "overProvider cleared after window mouse up timer");
  assert.equal(p.lastDragEndAt || 0, 0, "non-reorder release must not arm lastDragEndAt");
  find(p.render(cx), "quota-header").__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "quota-header closes immediately after external release");

  // 2. Account drag started, released outside via on_window_mouse_up + cx.advance(0)
  p.quotaOpen = true;
  const root2 = p.render(cx);
  find(root2, "quota-acct-hdr-agy-cli-u:ada@example.com").__node.args.on_mouse_down({}, stopCx);
  assert.deepEqual(p.dragAcct, { prov: "agy-cli", key: "u:ada@example.com" });
  root2.__node.args.on_window_mouse_up({}, cx);
  cx.advance(0);
  assert.equal(p.dragAcct, null, "dragAcct cleared after window mouse up timer");
  assert.equal(p.overAcct, null, "overAcct cleared after window mouse up timer");
  find(p.render(cx), "quota-header").__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "quota-header closes immediately after account drag external release");

  // 3. Pressing down on first provider and releasing on quota-header (no cross-row reorder) must not swallow click
  p.quotaOpen = true;
  const provIds = p.orderedProviders().map(([id]) => id);
  const firstId = provIds[0];
  const secondId = provIds[1];
  find(p.render(cx), `quota-prov-hdr-${firstId}`).__node.args.on_mouse_down({}, stopCx);
  const hdr = find(p.render(cx), "quota-header");
  hdr.__node.args.on_mouse_up({}, stopCx);
  hdr.__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "same-row release on quota-header does not swallow toggle click");

  // 4. Real cross-row drag released on quota-header DOES reorder and suppresses the immediate click
  p.quotaOpen = true;
  find(p.render(cx), `quota-prov-hdr-${secondId}`).__node.args.on_mouse_down({}, stopCx);
  p.overProvider = firstId;
  const hdrAfterDrag = find(p.render(cx), "quota-header");
  let dragStopped = false;
  hdrAfterDrag.__node.args.on_mouse_up({}, { ...cx, stop_propagation: () => { dragStopped = true; } });
  assert.equal(dragStopped, true, "real reorder drag stops propagation on mouse up");
  assert.equal(p.providerOrder[0], secondId, "provider order updated");
  hdrAfterDrag.__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, true, "immediate click after real drag reorder is suppressed");
});

test("GPUI window mouse-up capture ordering preserves row fold, drag reorder, and clears external release", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  const stopCx = { ...cx, stop_propagation: () => {} };
  const provIds = p.orderedProviders().map(([id]) => id);
  const firstId = provIds[0];
  const secondId = provIds[1];

  // a) Single click on provider row: root.on_window_mouse_up fires BEFORE local quota-prov on_mouse_up
  const wasExpanded = p.expandedProviders.has(firstId);
  const t1 = p.render(cx);
  find(t1, `quota-prov-hdr-${firstId}`).__node.args.on_mouse_down({}, stopCx);
  t1.__node.args.on_window_mouse_up({}, cx);
  find(t1, `quota-prov-${firstId}`).__node.args.on_mouse_up({}, stopCx);
  cx.advance(0);
  assert.equal(p.expandedProviders.has(firstId), !wasExpanded, "provider fold toggles despite capture-phase window mouse up");
  assert.equal(p.lastDragEndAt || 0, 0, "provider fold click does not set lastDragEndAt");

  // b) Cross-row provider drag to quota-header: root.on_window_mouse_up -> quota-header.on_mouse_up -> cx.advance(0)
  const t2 = p.render(cx);
  find(t2, `quota-prov-hdr-${secondId}`).__node.args.on_mouse_down({}, stopCx);
  p.overProvider = firstId;
  t2.__node.args.on_window_mouse_up({}, cx);
  find(t2, "quota-header").__node.args.on_mouse_up({}, stopCx);
  cx.advance(0);
  assert.equal(p.providerOrder[0], secondId, "provider drag reorder to quota-header succeeds after window mouse up");
  assert.ok((p.lastDragEndAt || 0) > 0, "real drag reorder records lastDragEndAt");

  // Account drag reorder under GPUI ordering
  p.expandedProviders.add("agy-cli");
  p.lastDragEndAt = 0;
  const t3 = p.render(cx);
  find(t3, "quota-acct-hdr-agy-cli-u:ada@example.com").__node.args.on_mouse_down({}, stopCx);
  p.overAcct = "u:grace@example.com";
  t3.__node.args.on_window_mouse_up({}, cx);
  find(t3, "quota-acct-agy-cli-u:grace@example.com").__node.args.on_mouse_up({}, stopCx);
  cx.advance(0);
  assert.equal(p.accountOrder["agy-cli"][0], "u:grace@example.com", "account drag reorder succeeds after window mouse up");
  assert.equal(p.dragAcct, null, "account drag state cleared after reorder");

  // c) External release (local does not consume): cx.advance(0) clears drag without lastDragEndAt, then quota-header toggles
  p.lastDragEndAt = 0;
  p.quotaOpen = true;
  const t4 = p.render(cx);
  find(t4, `quota-prov-hdr-${firstId}`).__node.args.on_mouse_down({}, stopCx);
  t4.__node.args.on_window_mouse_up({}, cx);
  assert.equal(p.dragProvider, firstId, "drag state remains until synchronous MouseUp dispatch finishes");
  cx.advance(0);
  assert.equal(p.dragProvider, null, "cx.advance(0) clears unconsumed dragProvider");
  assert.equal(p.lastDragEndAt || 0, 0, "external release does not set lastDragEndAt");
  const hdr4 = find(p.render(cx), "quota-header");
  hdr4.__node.args.on_mouse_down({}, cx);
  hdr4.__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "quota-header toggles cleanly after external release");

  // Residual drag from lost window focus: quota-header on_mouse_down clears it without lastDragEndAt
  p.quotaOpen = true;
  p.dragProvider = firstId;
  p.overProvider = secondId;
  const hdr5 = find(p.render(cx), "quota-header");
  hdr5.__node.args.on_mouse_down({}, cx);
  assert.equal(p.dragProvider, null, "quota-header on_mouse_down clears stale dragProvider");
  assert.equal(p.lastDragEndAt || 0, 0, "stale drag clear on quota-header does not set lastDragEndAt");
  hdr5.__node.args.on_click({}, cx);
  assert.equal(p.quotaOpen, false, "quota-header click toggles after stale drag cleanup");
});

test("quota-hover-card is positioned below summaryRow without vertical overlap", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  p.hoveredQuotaProv = "agy-cli";
  const tree = p.render(cx);
  const stageH = find(tree, "stage").__node.args.h;
  const card = find(tree, "quota-hover-card");
  assert.ok(card, "quota-hover-card is rendered when hoveredQuotaProv is set");
  assert.ok(card.__node.args.top >= stageH + 114, `expected top >= ${stageH + 114}, got ${card.__node.args.top}`);
});

test("collapsed quota-header and quota-summary use symmetric pt/pb padding and quota-panel on_hover(false) clears hoveredQuotaProv", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  const tree = p.render(cx);
  const header = find(tree, "quota-header");
  const summary = find(tree, "quota-summary");
  const qPanel = find(tree, "quota-panel");
  assert.equal(header.__node.args.pt, 6, "quota-header pt is 6");
  assert.equal(header.__node.args.pb, 4, "quota-header pb is 4");
  assert.equal(summary.__node.args.pt, 4, "quota-summary pt is 4");
  assert.equal(summary.__node.args.pb, 6, "quota-summary pb is 6");

  p.hoveredQuotaProv = "agy-cli";
  assert.ok(find(p.render(cx), "quota-hover-card"), "quota-hover-card renders while hoveredQuotaProv is set");
  assert.equal(typeof qPanel.__node.args.on_hover, "function", "quota-panel has on_hover handler");
  qPanel.__node.args.on_hover(true, cx);
  assert.equal(p.hoveredQuotaProv, "agy-cli", "quota-panel on_hover(true) keeps hoveredQuotaProv");
  qPanel.__node.args.on_hover(false, cx);
  assert.equal(p.hoveredQuotaProv, null, "quota-panel on_hover(false) clears hoveredQuotaProv");
  assert.equal(find(p.render(cx), "quota-hover-card"), null, "quota-hover-card disappears after quota-panel hover leave");
});

// --- perf-cache-invalidation & quota-drag regressions (perf-routing-render-hotpaths) ---
// These guard the B-gate findings on the memoized quota/done-row models. Each
// assertion reads back the real rendered tree or the real model object so a
// stale memo that would draw old text fails.

test("provider drag indicator line follows drag direction on both single- and multi-account targets", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  const stopCx = { ...cx, stop_propagation: () => {} };
  const ids = p.orderedProviders().map(([id]) => id);
  const lineAt = (toId) => {
    const node = find(p.render(cx), `quota-prov-${toId}`).__node;
    return node.kids.map((k) => k && k.__node).find((n) => n && n.methods.has("absolute"));
  };

  // A single-account target (cursor) with a drag coming from a later provider
  // must draw the line on its TOP edge (from > to).
  find(p.render(cx), "quota-prov-hdr-agy-cli").__node.args.on_mouse_down({}, stopCx);
  p.overProvider = "cursor";
  let line = lineAt("cursor");
  assert.ok(line, "drop line drawn on a single-account provider target");
  assert.equal(line.args.top, 0, "from-prov after target puts the line on top");

  // A multi-account target (agy-cli) with a drag coming from an earlier
  // provider must draw on the BOTTOM edge (from < to), never on top.
  p.dragProvider = "cursor";
  p.overProvider = "agy-cli";
  line = lineAt("agy-cli");
  assert.ok(line, "drop line drawn on a multi-account provider target");
  assert.equal(line.args.top, undefined, "from-prov before target does not draw on top (bottom edge)");
  assert.equal(line.args.bottom, 0, "from-prov before target draws the line on the bottom edge");

  // The reverse on the same multi-account target draws on top.
  p.dragProvider = "ai-studio";
  p.overProvider = "agy-cli";
  line = lineAt("agy-cli");
  assert.equal(line.args.top, 0, "multi-account target with from-prov after draws on top");
});

test("ending a provider or account drag on quota-header/quota-panel reorders and notifies", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  const stopCx = { ...cx, stop_propagation: () => {} };
  const ids = p.orderedProviders().map(([id]) => id);
  const second = ids[1];

  // Provider drag ended on quota-header reorders and stops the toggle click.
  find(p.render(cx), `quota-prov-hdr-${second}`).__node.args.on_mouse_down({}, stopCx);
  p.overProvider = ids[0];
  const header = find(p.render(cx), "quota-header");
  let stopped = false;
  header.__node.args.on_mouse_up({}, { ...cx, stop_propagation: () => { stopped = true; } });
  assert.equal(stopped, true, "real provider reorder stops propagation on quota-header");
  assert.equal(p.providerOrder[0], second, "provider order updated after drop on quota-header");

  // Account drag ended on the folded quota-panel body reorders with the real
  // account keys, proving commitAnyDrag carried acctKeysByProv through.
  p.expandedProviders.add("agy-cli");
  const beforeKeys = [...p.accountOrder["agy-cli"] || p.quotas["agy-cli"].accounts.map((a) => a.key)];
  const tree = p.render(cx);
  find(tree, "quota-acct-hdr-agy-cli-u:ada@example.com").__node.args.on_mouse_down({}, stopCx);
  p.overAcct = "u:grace@example.com";
  const panelEl = find(p.render(cx), "quota-panel");
  panelEl.__node.args.on_mouse_up({}, stopCx);
  assert.equal(p.accountOrder["agy-cli"][0], "u:grace@example.com", "account reorder via quota-panel commit uses real account keys");
});

test("updating accountOrder in place invalidates quotaPanelModel and refreshes the drawn order", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  const chipIds = () => texts(find(p.render(cx), "quota-summary")).join(" ");
  // Warm the memo twice: a second identical call must return the same object.
  const t = {};
  const first = p.quotaPanelModel(t, 380, 0);
  const second = p.quotaPanelModel(t, 380, 0);
  assert.equal(first, second, "quotaPanelModel memo hits for an unchanged key");

  // Change only accountOrder for a provider whose accounts appear in a chip.
  const acctIds = Object.keys(p.quotas).filter((id) => (p.quotas[id].accounts || []).length > 1);
  const prov = acctIds[0];
  const beforeOrder = p.orderedAccounts(prov, p.quotas[prov].accounts).map((a) => a.key);
  const reversed = [...beforeOrder].reverse();
  p.accountOrder = { ...p.accountOrder, [prov]: reversed };
  const third = p.quotaPanelModel(t, 380, 0);
  assert.notEqual(third, first, "changing accountOrder invalidates the model memo");
  assert.deepEqual(third.provById.get(prov).acctKeys, reversed, "new model reflects the new account order");

  // A late gateway answer that mutates a window in place must also invalidate
  // the memo: winLeft() reads w.remaining before w.used, so the drawn
  // percentage has to follow the new remaining, not the stale used value.
  const model = p.quotaPanelModel(t, 380, 0);
  const pm = model.provById.get("cursor");
  const before = pm.bars[0].bars.find((b) => b.label === "Grok Bot");
  assert.equal(before.valText, "48%", "Grok Bot starts at its fixture remaining");
  const win = p.quotas.cursor.accounts[0].windows.find((w) => w.name === "Grok Bot");
  win.remaining = 12;
  const afterModel = p.quotaPanelModel(t, 380, 0);
  assert.notEqual(afterModel, model, "in-place w.remaining edit invalidates the model memo");
  const after = afterModel.provById.get("cursor").bars[0].bars.find((b) => b.label === "Grok Bot");
  assert.equal(after.valText, "12%", "drawn remaining percentage follows the mutated w.remaining");
});

test("Plenty Of Juice foot is not bold while Exhausted is bold", async () => {
  const m = await loadMod();
  const p = m.make({ loaded: true, offline: "", configReady: true, quotaOpen: true, size: { width: 380, height: 700 } });
  // An account with no windows/balance/error: positive left -> Plenty, zero
  // left -> Exhausted. Feed the real model, then read the foot flags it emits.
  p.quotas = {
    plenty: { provider: "plenty", name: "Plenty", accounts: [{ key: "p:a", alias: "A", left: 55, allow: [] }] },
    spent: { provider: "spent", name: "Spent", accounts: [{ key: "s:a", alias: "S", left: 0, allow: [] }] },
  };
  p.expandedProviders.add("plenty");
  p.expandedProviders.add("spent");
  const M = p.quotaPanelModel({}, 380, 0);
  const plentyFoot = M.provById.get("plenty").bars[0].foot;
  const spentFoot = M.provById.get("spent").bars[0].foot;
  assert.equal(plentyFoot.text, "Plenty Of Juice — Build On.");
  assert.ok(!plentyFoot.bold, "plenty foot is not bold");
  assert.equal(spentFoot.text, "Exhausted");
  assert.equal(spentFoot.bold, true, "exhausted foot is bold");

  // And the builder only calls font_semibold for the bold foot.
  const tree = p.quotaPanel({ surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666", foreground: "#fff", accent: "#39f", border: "#333", hover: "#222" });
  const walk = (v, out) => {
    if (v == null || (typeof v !== "object" && typeof v !== "function")) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, out)); return; }
    const n = v.__node;
    if (!n || out.seen.has(n)) return;
    out.seen.add(n);
    for (const label of ["Plenty Of Juice — Build On.", "Exhausted"]) {
      if (n.kids.includes(label)) out.get(label).push(n);
    }
    n.kids.forEach((k) => walk(k, out));
  };
  const got = { seen: new Set(), plenty: [], exhausted: [] };
  got.get = (label) => (label.startsWith("Plenty") ? got.plenty : got.exhausted);
  walk(tree, got);
  assert.ok(got.plenty.length > 0 && got.exhausted.length > 0, "both feet rendered");
  for (const n of got.plenty) assert.equal(n.methods.has("font_semibold"), false, "plenty text not semibold");
  for (const n of got.exhausted) assert.equal(n.methods.has("font_semibold"), true, "exhausted text semibold");
});

test("P1-5: quotaPanelModel memo survives advancing seconds, expires 60m burnRateOf sliding window, and invalidates on in-place allow.pace edits", async () => {
  const { p } = await panel({ quotaOpen: true });
  const t = { surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666" };
  const t0 = 1_700_000_000_000;
  const m0 = p.quotaPanelModel(t, 380, t0);
  const mLater = p.quotaPanelModel(t, 380, t0 + 125_000);
  assert.equal(mLater, m0, "advancing now across 125 seconds reuses cached quotaPanelModel without per-second invalidation");

  // Seed a 20m drop on agy-cli so burnRateOf is active at t0, still cached at +125s, and expires across 61m.
  p.quotaHistory.set("agy-cli", [
    { ts: t0 - 20 * 60_000, left: 80 },
    { ts: t0, left: 60 },
  ]);
  const mRate = p.quotaPanelModel(t, 380, t0);
  assert.equal(mRate.provById.get("agy-cli").rate?.pctPerHr, 60, "burnRateOf computes 60%/h drop inside 60m window");
  assert.equal(p.quotaPanelModel(t, 380, t0 + 125_000), mRate, "memo still hits across 125s before earliest sample expires");

  const mExpired = p.quotaPanelModel(t, 380, t0 + 61 * 60_000);
  assert.notEqual(mExpired, mRate, "crossing the 60m sliding window invalidates quotaPanelModel");
  assert.equal(mExpired.provById.get("agy-cli").rate, null, "burnRateOf resets to null once historical samples age past 60m");

  // In-place mutation of allow[0].pace.left invalidates hashQuotaInputs.
  p.quotas["agy-cli"].accounts[0].allow[0].pace.left = 3;
  const mPace = p.quotaPanelModel(t, 380, t0 + 61 * 60_000);
  assert.notEqual(mPace, mExpired, "in-place allow[0].pace.left mutation invalidates quotaPanelModel");
});

test("quotaPanelModel never mutates quotaHistory during render and renders +N overflow chip", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  const t = { surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666", border: "#333", hover: "#222", selected: "#444", accent: "#38bdf8", foreground: "#fff" };
  const t0 = 1_700_000_000_000;
  p.quotaHistory.set("agy-cli", [
    { ts: t0 - 70 * 60_000, left: 90 },
    { ts: t0 - 65 * 60_000, left: 80 },
  ]);
  const model = p.quotaPanelModel(t, 380, t0);
  assert.equal(model.provById.get("agy-cli").rate, null, "expired samples do not compute active rate");
  assert.equal(p.quotaHistory.get("agy-cli").length, 2, "quotaPanelModel never mutates quotaHistory during render");

  // Populate 8 providers and verify width-adaptive chip budgeting and unclipped +N badge placement.
  p.quotas = {};
  for (let i = 0; i < 8; i++) {
    p.quotas[`prov-${i}`] = { name: `Provider ${i}`, accounts: [{ key: `k-${i}`, allow: [{ label: "5h", left: 80 }] }] };
  }
  const mNarrow = p.quotaPanelModel(t, 200, t0);
  const mDefault = p.quotaPanelModel(t, 336, t0);
  const mWide = p.quotaPanelModel(t, 620, t0);
  assert.equal(mNarrow.chipIds.length + mNarrow.overflowCount, 8);
  assert.equal(mDefault.chipIds.length + mDefault.overflowCount, 8);
  assert.equal(mWide.chipIds.length + mWide.overflowCount, 8);
  assert.ok(mNarrow.chipIds.length < mDefault.chipIds.length, "narrow width budgets fewer chips than default width");
  assert.equal(mWide.overflowCount, 0, "wide panel fits all 8 provider chips without overflow");

  p.size = { width: 336, height: 600 };
  const tree = p.quotaPanel(t, { panelBg: "#111", chipBg: "#222", innerChipBg: "#222", pillBg: "#222", cardBg: "#111" }, cx);
  const summaryEl = find(tree, "quota-summary");
  const clipEl = find(tree, "quota-summary-clip");
  const moreChip = find(summaryEl, "quota-summary-more");
  assert.ok(moreChip, "summary strip renders quota-summary-more under quota-summary");
  assert.equal(find(clipEl, "quota-summary-more"), null, "quota-summary-more sits outside overflow_hidden clip container");
  assert.equal(texts(moreChip).join(""), `+${mDefault.overflowCount}`);
});

test("expanded quota-body scales max_h dynamically to preserve requests list on short viewports", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  const t = { surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666", border: "#333", hover: "#222", selected: "#444", accent: "#38bdf8", foreground: "#fff" };
  const sf = { panelBg: "#111", chipBg: "#222", innerChipBg: "#222", pillBg: "#222", cardBg: "#111" };

  p.size = { width: 336, height: 140 };
  p.panelHeight = 500;
  const shortBody = find(p.quotaPanel(t, sf, cx), "quota-body");
  assert.ok(shortBody.__node.args.max_h >= 110 && shortBody.__node.args.max_h < 200,
    `short panel caps quota-body max_h cleanly (got ${shortBody.__node.args.max_h})`);

  p.panelHeight = 1400;
  const tallBody = find(p.quotaPanel(t, sf, cx), "quota-body");
  assert.equal(tallBody.__node.args.max_h, 360, "tall panel keeps 360px cap");
});

test("fetchQuotas releases quotaInFlight right after HTTP finishes while keeping quotaBusy debounce isolated by seq", async () => {
  let reqCount = 0;
  let releaseDebounce;
  const debounceEntered = new Promise((res) => { releaseDebounce = res; });
  let finishDebounce;
  const debounceGate = new Promise((res) => { finishDebounce = res; });
  const m = await loadMod({
    exec: async () => {
      reqCount += 1;
      return { code: 0, stdout: JSON.stringify({ data: [{ provider: "codex", user: "a@x.test", windows: [{ name: "5 hours", remaining: 100 - reqCount }] }] }), stderr: "" };
    },
  });
  const o = m.make({ loaded: true, offline: "", configReady: true });
  const slowDebounceCx = {
    notify: () => m.cx.notify(),
    sleep: () => {
      releaseDebounce();
      return debounceGate;
    },
  };
  const p1 = o.fetchQuotas(slowDebounceCx);
  await debounceEntered;
  assert.equal(o.quotaInFlight, null, "quotaInFlight clears immediately after HTTP finishes");
  assert.equal(o.quotaBusy, true, "quotaBusy remains true during 800ms visual debounce");

  // Starting a second fetch while first's debounce is still sleeping issues a new HTTP request cleanly.
  const p2 = o.fetchQuotas(m.cx);
  await p2;
  assert.equal(reqCount, 2, "second fetchQuotas during visual debounce executes fresh request");
  assert.equal(o.quotaBusy, false);

  finishDebounce();
  await p1;
  assert.equal(o.quotaInFlight, null);
  assert.equal(o.quotaBusy, false);
  o.close();
});

test("pack 4 masked: email-shaped provider group names render as Provider in headers, summary chips, and hover card, and quotaPanel catch errors redact", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  p.quotas = {
    "email-single": {
      provider: "email-single",
      name: "alice@corp.com",
      accounts: [{ key: "k1", alias: "", user: "alice@corp.com", left: 72, allow: [{ label: "5h", left: 72 }] }],
    },
    "email-multi": {
      provider: "email-multi",
      name: "bob@corp.com (local)",
      accounts: [
        { key: "k2", alias: "Work", user: "bob@corp.com", left: 60, allow: [{ label: "5h", left: 60 }] },
        { key: "k3", alias: "Spare", user: "bob2@corp.com", left: 40, allow: [{ label: "5h", left: 40 }] },
      ],
    },
  };
  p.masked = true;
  p.size = { width: 380, height: 600 };

  // 1. Expanded panel single- & multi-account headers mask @-bearing provider names
  let tree = p.render(cx);
  const singleHdr = texts(find(tree, "quota-prov-hdr-email-single")).join(" ");
  const multiHdr = texts(find(tree, "quota-prov-hdr-email-multi")).join(" ");
  assert.ok(singleHdr.includes("Provider") && !singleHdr.includes("@"), `single-account header masked: ${singleHdr}`);
  assert.ok(multiHdr.includes("Provider") && !multiHdr.includes("@"), `multi-account header masked: ${multiHdr}`);

  // 2. Collapsed summary chips mask @-bearing provider names
  p.quotaOpen = false;
  tree = p.render(cx);
  const singleChip = texts(find(tree, "quota-chip-email-single")).join(" ");
  const multiChip = texts(find(tree, "quota-chip-email-multi")).join(" ");
  assert.ok(singleChip.includes("Provider") && !singleChip.includes("@"), `single chip masked: ${singleChip}`);
  assert.ok(multiChip.includes("Provider") && !multiChip.includes("@"), `multi chip masked: ${multiChip}`);

  // 3. Hover card title masks @-bearing provider name
  p.hoveredQuotaProv = "email-single";
  tree = p.render(cx);
  const hoverTxt = texts(find(tree, "quota-hover-card")).join(" ");
  assert.ok(hoverTxt.includes("Provider") && !hoverTxt.includes("alice@corp.com"), `hover card masked: ${hoverTxt}`);

  // Unmasking restores the original provider labels across all three surfaces
  p.masked = false;
  assert.ok(texts(find(p.render(cx), "quota-hover-card")).join(" ").includes("alice@corp.com"));
  p.hoveredQuotaProv = null;
  assert.ok(texts(find(p.render(cx), "quota-chip-email-single")).join(" ").includes("alice@corp.com"));
  assert.ok(texts(find(p.render(cx), "quota-chip-email-multi")).join(" ").includes("bob@corp.com"));
  p.quotaOpen = true;
  assert.ok(texts(find(p.render(cx), "quota-prov-hdr-email-single")).join(" ").includes("alice@corp.com"));
  assert.ok(texts(find(p.render(cx), "quota-prov-hdr-email-multi")).join(" ").includes("bob@corp.com"));

  // 4. quotaPanel catch block redacts paths/credentials/hosts when masked=true
  p.masked = true;
  p.remote = "prod-bastion";
  p.baseUrl = "https://gw.internal.corp:8443";
  p.explicitBaseUrl = true;
  p.quotas["email-single"].accounts[0].leftResetsAt = "2030-01-19T15:00:00Z";
  const origFmtUntil = p.fmtUntil;
  p.fmtUntil = () => {
    throw new Error("boom on prod-bastion reading /Users/John Doe/.config via https://u:p@proxy.corp:8080");
  };
  const errTree = p.quotaPanel({ surface: "#111", canvas: "#111", muted: "#888", dim: "#666", foreground: "#fff", border: "#333", blocked: "#f55" });
  p.fmtUntil = origFmtUntil;
  const errTxt = texts(errTree).join(" ");
  assert.match(errTxt, /^quotaPanel: /);
  assert.doesNotMatch(errTxt, /prod-bastion|John Doe|proxy\.corp|u:p/);
  assert.ok(errTxt.includes("[redacted-host]") && errTxt.includes("/Users/[redacted]/.config") && errTxt.includes("[redacted-url]"), errTxt);
});

test("pack 1 perf: quotaPanelModel ignores hover/busy/drag/quotasAt churn and invalidates via structural signature", async () => {
  const { p } = await panel({ quotaOpen: false });
  const t = { surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666" };
  const t0 = 1_700_000_000_000;
  const base = p.quotaPanelModel(t, 380, t0);

  // Flipping the 7 UI-only / transient fields must reuse the exact cached model.
  p.quotasAt = t0 + 5000;
  p.quotaOpen = true;
  p.hoveredQuotaProv = "agy-cli";
  p.quotaBusy = true;
  p.quotaInFlight = Promise.resolve();
  p.dragProvider = "agy-cli";
  p.dragAcct = { prov: "agy-cli", key: "u:ada@example.com" };
  assert.equal(p.quotaPanelModel(t, 380, t0 + 5000), base, "UI-only field churn keeps cached quotaPanelModel");

  // Drag reorder updates providerOrder and invalidates cached model.
  const provIds = base.provIds;
  p.dragProvider = provIds[1];
  p.overProvider = provIds[0];
  p.finishProviderDrag(null, provIds);
  const reordered = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(reordered, base, "finishProviderDrag updates providerOrder and rebuilds model");
  assert.equal(reordered.provIds[0], provIds[1]);

  // In-place providerOrder.push and accountOrder[prov].splice invalidate without replacing arrays.
  p.providerOrder = [provIds[0], provIds[1]];
  const orderedBase = p.quotaPanelModel(t, 380, t0 + 5000);
  p.providerOrder.push(provIds[2] || provIds[0]);
  p.providerOrder.splice(0, 1);
  const afterPush = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(afterPush, orderedBase, "in-place providerOrder.push/splice invalidates cached model");

  const multiProv = Object.keys(p.quotas).find((id) => (p.quotas[id].accounts || []).length > 1);
  if (multiProv) {
    const keys = p.orderedAccounts(multiProv, p.quotas[multiProv].accounts).map((a) => a.key);
    p.accountOrder = { ...p.accountOrder, [multiProv]: [...keys] };
    const beforeSplice = p.quotaPanelModel(t, 380, t0 + 5000);
    p.accountOrder[multiProv].splice(0, 1);
    p.accountOrder[multiProv].push(keys[0]);
    const afterSplice = p.quotaPanelModel(t, 380, t0 + 5000);
    assert.notEqual(afterSplice, beforeSplice, "in-place accountOrder[prov].splice invalidates cached model");
    assert.equal(afterSplice.provById.get(multiProv).acctKeys[0], keys[1]);
  }

  // Direct test reassignment of p.quotas followed by in-place w.used and a.balance mutations also invalidate.
  p.masked = false;
  p.quotas = {
    codex: {
      name: "Codex",
      accounts: [{
        key: "k1",
        balance: "$10.00",
        windows: [{ name: "5h", used: 20, resetsAt: "" }],
        allow: [{ label: "s:", left: 80, resetsAt: "", pace: { left: 80, text: "80%", status: "ok" } }],
      }],
    },
  };
  const replaced = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(replaced, afterPush, "direct p.quotas reassignment invalidates cached model");
  assert.deepEqual(replaced.provIds, ["codex"]);

  // UI-only churn after direct p.quotas assignment still hits cache.
  p.hoveredQuotaProv = "codex";
  p.dragProvider = "codex";
  p.quotaBusy = false;
  assert.equal(p.quotaPanelModel(t, 380, t0 + 5000), replaced, "hover/drag/busy churn after direct assignment hits cache");

  p.quotas.codex.accounts[0].windows[0].used = 55;
  const afterUsed = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(afterUsed, replaced, "in-place w.used mutation after direct p.quotas assignment invalidates model");
  assert.equal(afterUsed.provById.get("codex").bars[0].bars[0].valText, "45%");

  p.quotas.codex.accounts[0].balance = "$4.50";
  const afterBal = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(afterBal, afterUsed, "in-place a.balance mutation invalidates model");
  assert.equal(afterBal.provById.get("codex").bars[0].foot.text, "Balance: $4.50");

  // switchTarget resets quotas and invalidates cached model.
  p.switchTarget("http://127.0.0.1:4425");
  const switched = p.quotaPanelModel(t, 380, t0 + 5000);
  assert.notEqual(switched, afterBal, "switchTarget invalidates cached model");
  assert.deepEqual(switched.provIds, []);
  p.close();
});

test("pack 2 UX polish: short viewport shrinks quotaBodyMaxH below 110px to keep Requests visible, and empty collapsed strip distinguishes loading vs no data", async () => {
  const { p, cx } = await panel({ quotaOpen: true });
  const t = { surface: "#101010", canvas: "#101010", muted: "#888", dim: "#666", border: "#333", hover: "#222", selected: "#444", accent: "#38bdf8", foreground: "#fff" };
  const sf = { panelBg: "#111", chipBg: "#222", innerChipBg: "#222", pillBg: "#222", cardBg: "#111" };

  // Short 400px viewport with 2-row stage (H=92) shrinks quota-body max_h below 110px down to >= 56px
  p.agents = [{ id: "claude", color: "#d97757" }, { id: "codex", color: "#5e95d7" }];
  p.accounts = [{ key: "a1", name: "A1" }, { key: "a2", name: "A2" }];
  p.panelHeight = 400;
  const body400 = find(p.quotaPanel(t, sf, cx), "quota-body");
  assert.ok(body400.__node.args.max_h >= 56 && body400.__node.args.max_h < 110,
    `400px panel shrinks quota-body below 110px to preserve Requests list (got ${body400.__node.args.max_h})`);

  // Very short 340px viewport floors at 56px instead of squeezing Requests to 0px
  p.panelHeight = 340;
  const body340 = find(p.quotaPanel(t, sf, cx), "quota-body");
  assert.equal(body340.__node.args.max_h, 56, "very short viewport clamps quota-body at 56px floor");

  // Collapsed empty state: quotasAt === 0 -> Loading..., quotasAt > 0 -> No quota reported yet.
  p.quotaOpen = false;
  p.quotas = {};
  p.quotasAt = 0;
  const loadingTxt = texts(find(p.quotaPanel(t, sf, cx), "quota-summary-clip")).join("");
  assert.equal(loadingTxt, "Loading provider quotas\u2026");

  p.quotasAt = Date.now();
  const emptyTxt = texts(find(p.quotaPanel(t, sf, cx), "quota-summary-clip")).join("");
  assert.equal(emptyTxt, "No quota reported yet.");
  p.close();
});

test("multi-account xN badges on collapsed quota-chip and quota-hover-card use ASCII xN and centered badge styling", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  p.quotas = { "agy-cli": p.quotas["agy-cli"] };
  const findBadge = (root, text) => {
    if (!root || !root.__node) return null;
    if (root.__node.kids.includes(text)) return root;
    for (const k of root.__node.kids) {
      const hit = findBadge(k, text);
      if (hit) return hit;
    }
    return null;
  };
  const assertBadge = (badge, label, withBorder) => {
    assert.ok(badge, `${label} renders ASCII x2 badge`);
    for (const m of ["items_center", "justify_center", "flex_none", "bg", "whitespace_nowrap"]) {
      assert.ok(badge.__node.methods.has(m), `${label} badge calls ${m}()`);
    }
    if (withBorder) {
      assert.ok(badge.__node.methods.has("border"), `${label} badge calls border()`);
    } else {
      assert.ok(!badge.__node.methods.has("border"), `${label} badge omits border()`);
    }
  };

  const chipTree = p.render(cx);
  const chip = find(chipTree, "quota-chip-agy-cli");
  assert.ok(chip, "collapsed multi-account chip renders");
  assert.ok(!texts(chip).includes("\u00d72"), "collapsed chip drops Unicode multiplication sign");
  assertBadge(findBadge(chip, "x2"), "collapsed quota-chip", false);

  p.hoveredQuotaProv = "agy-cli";
  const hoverTree = p.render(cx);
  const hoverCard = find(hoverTree, "quota-hover-card");
  assert.ok(hoverCard, "quota-hover-card renders for multi-account provider");
  assert.ok(!texts(hoverCard).includes("\u00d72"), "hover card drops Unicode multiplication sign");
  assertBadge(findBadge(hoverCard, "x2"), "quota-hover-card", true);
  p.close();
});

test("GPUI scrollbar footgun guard rejects overflow_*_scrollbar() in harness and release-check", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  const rootEl = p.render(cx);
  for (const m of ["overflow_y_scrollbar", "overflow_x_scrollbar", "overflow_scrollbar"]) {
    assert.throws(() => rootEl[m](), /breaks max_h in GPUI/);
  }
  p.close();
  const rc = fs.readFileSync(path.join(ROOT, "scripts/release-check.sh"), "utf8");
  assert.match(rc, /overflow_\(\?:\[xy\]_\)\?scrollbar/);
});

test("hardening: unknown windows keep a real colour, empty readings are unknown, and bad resetsIn never throws", () => {
  // no muted/dim/text in the palette: the unknown bar still gets a colour
  const spec = mod.exports.quotaWindowBarSpec({ remaining: "n/a" }, { ok: GREEN, warn: GOLD, err: RED });
  assert.equal(typeof spec.color, "string");
  assert.equal(typeof spec.barColor, "string");
  assert.equal(spec.left, null);
  // "" and false are not zero
  for (const bad of ["", "  ", false]) {
    assert.equal(mod.exports.winLeftValue({ remaining: bad }), null, JSON.stringify(bad));
  }
  assert.equal(mod.exports.winLeftValue({ used: "" }), null);
  assert.equal(read({ left: "" }).q.left, null, "an empty reported left is unknown, not Exhausted");
  assert.equal(read({ left: "" }).text, null);
  // a bad resetsIn is skipped instead of throwing out of the whole refresh
  for (const resetsIn of ["bad", NaN, Infinity, 1e20, ""]) {
    const q = o.normalizeQuotaItem({ provider: "p", windows: [{ name: "5 hours", remaining: 50, resetsIn, resetsAt: "2030-01-01T00:00:00Z" }] }, 1_800_000_000_000);
    assert.equal(q.windows[0].resetsAt, "2030-01-01T00:00:00Z", );
  }
  const ok = o.normalizeQuotaItem({ provider: "p", windows: [{ name: "5 hours", remaining: 50, resetsIn: 60 }] }, 1_800_000_000_000);
  assert.equal(ok.windows[0].resetsAt, new Date(1_800_000_000_000 + 60_000).toISOString());
});

test("hardening: prototype-named providers, windows and stored orders cannot corrupt quota state", async () => {
  assert.equal(o.winSpan("constructor"), null);
  assert.equal(o.winSpan("Pool · __proto__"), null);
  assert.equal(o.winSpan("weekly"), 168);
  const grouped = o.groupQuotaEntries([
    { provider: "toString", windows: [{ name: "5 hours", remaining: 40 }] },
    { provider: "constructor", windows: [{ name: "5 hours", remaining: 60 }] },
    { provider: "__proto__", windows: [{ name: "5 hours", remaining: 80 }] },
  ]);
  assert.deepEqual(Object.keys(grouped).sort(), ["__proto__", "constructor", "toString"]);
  assert.equal(grouped.toString.accounts[0].left, 40);
  assert.equal(grouped.constructor.accounts[0].left, 60);
  // stored account order keeps only string arrays and no prototype key
  const stored = storage(new Map([["routing.quotaPrefs", '{"accountOrder":{"__proto__":["evil"],"good":["a",2],"bad":"x"}}']]));
  const loaded = (await loadMod({ home: ROOT, store: stored })).make();
  assert.deepEqual(Object.keys(loaded.accountOrder), ["good"]);
  assert.deepEqual(loaded.accountOrder.good, ["a", "2"]);
  assert.equal(Object.getPrototypeOf(loaded.accountOrder), null);
});

test("hardening: Total quotas keep their reset time, reset times sort by time, and one user's rows merge across alias", () => {
  const q = o.normalizeQuotaItem({ provider: "p", windows: [{ name: "Total", remaining: 40, resetsAt: "2030-02-01T00:00:00Z" }] });
  assert.equal(q.leftResetsAt, "2030-02-01T00:00:00Z");
  // 10:00+08:00 is 02:00Z: earlier than 05:00Z although it sorts later as a string
  const mixed = o.normalizeQuotaItem({ provider: "p", windows: [
    { name: "5 hours", remaining: 0, resetsAt: "2030-01-01T05:00:00Z", pool: "a" },
    { name: "7 days", remaining: 0, resetsAt: "2030-01-01T10:00:00+08:00", pool: "b" },
  ] });
  assert.equal(mixed.leftResetsAt, "2030-01-01T10:00:00+08:00");
  // a subscription and a balance row of the same user merge even if only one names an alias
  const g = o.groupQuotaEntries([
    { provider: "p", user: "Alice@x.com", alias: "Work", windows: [{ name: "5 hours", remaining: 70 }] },
    { provider: "p", user: "alice@x.com", balance: "$5.00", kind: "balance" },
  ]);
  assert.equal(g.p.accounts.length, 1);
  assert.equal(g.p.accounts[0].balance, "$5.00");
});

test("hardening: a shared alias never merges a balance into accounts of different users", () => {
  const g = o.groupQuotaEntries([
    { provider: "p", user: "a@x.com", alias: "Shared", windows: [{ name: "5 hours", remaining: 70 }] },
    { provider: "p", user: "b@x.com", alias: "Shared", windows: [{ name: "5 hours", remaining: 40 }] },
    { provider: "p", alias: "Shared", balance: "$5.00", kind: "balance" },
  ]);
  const users = g.p.accounts.filter((a) => a.user);
  assert.equal(users.length, 2, "both user accounts stay separate");
  assert.ok(users.every((a) => !a.balance && !a.balanceError), "alias alone never attaches a balance to a user account");
  assert.equal(g.p.accounts.filter((a) => a.balance === "$5.00").length, 1, "the userless balance row survives as its own entry");
});

test("hardening: masked mode hides URL- and host-shaped account aliases", () => {
  const m = mod.make();
  m.masked = true;
  assert.equal(m.safeAcctAlias({ alias: "Work" }), "Work");
  assert.equal(m.safeAcctAlias({ alias: "https://proxy.corp.internal" }), "");
  assert.equal(m.safeAcctAlias({ alias: "relay.corp.internal" }), "");
  assert.equal(m.safeAcctAlias({ alias: "a@b.co" }), "");
  m.masked = false;
  assert.equal(m.safeAcctAlias({ alias: "https://proxy.corp.internal" }), "https://proxy.corp.internal");
});

test("hardening: burn rate measures from the latest upward reset and ignores future samples", () => {
  const now = 10_000_000_000;
  const min = 60_000;
  // 90 -> 40 -> (reset) 100 -> 70 over the last 20 minutes: the burn is 30% in 20 min
  const afterReset = mod.exports.computeBurnRate([
    { ts: now - 50 * min, left: 90 }, { ts: now - 40 * min, left: 40 },
    { ts: now - 20 * min, left: 100 }, { ts: now, left: 70 },
  ], now);
  assert.equal(afterReset.pctPerHr, 90);
  // a sample stamped after now (clock stepped back) is not part of the window
  const future = mod.exports.computeBurnRate([
    { ts: now - 30 * min, left: 80 }, { ts: now, left: 50 }, { ts: now + 30 * min, left: 0 },
  ], now);
  assert.equal(future.pctPerHr, 60);
});

test("hardening: an unknown reading keeps the alert tier, and 0.4% is Exhausted like the panel draws it", () => {
  const m = mod.make();
  const before = mod.notes.length;
  m.quotas = { tierp: { name: "Tier P", accounts: [{ left: 0, windows: [] }] } };
  m.alertsEnabled = true;
  m.maybeAlertQuota("tierp", "Tier P", 0.4, 5_000_000);
  assert.equal(mod.notes.length, before + 1);
  assert.match(mod.notes.at(-1).title, /Quota Exhausted: Tier P/);
  assert.equal(m.prevQuotaTier.get("tierp"), "exhausted");
  // one transient unreadable poll must not forget the tier: the next 0% is no fresh escalation
  m.quotas = { tierp: { name: "Tier P", accounts: [{ left: null, windows: [] }] } };
  m.recordQuotaTelemetry(5_060_000);
  assert.equal(m.prevQuotaTier.get("tierp"), "exhausted", "an unknown reading keeps the tier");
  m.maybeAlertQuota("tierp", "Tier P", 0, 5_120_000);
  assert.equal(mod.notes.length, before + 1, "the 15 minute cooldown still holds");
});

test("hardening: a clock stepped back neither pins the usage backoff nor mutes alert cooldowns", () => {
  const m = mod.make();
  m.usageUnsupportedUntil = 9_000_000_000_000;
  assert.equal(m.usageBackoffActive(1_000), true);
  assert.ok(m.usageUnsupportedUntil < 9_000_000_000_000, "the backoff is clamped to its own maximum");
  m.usageUnsupportedUntil = 0;
  assert.equal(m.usageBackoffActive(1_000), false);
  // an alert stamped in the future (clock rolled back) does not hide the next alert
  const before = mod.notes.length;
  m.alertsEnabled = true;
  m.alertCooldowns.set("q:rollback", 9_000_000_000_000);
  m.maybeAlertQuota("rollback", "Rollback", 5, 1_000);
  assert.equal(mod.notes.length, before + 1);
});

test("hardening: dragging providers and accounts keeps the saved rank of ones this gateway does not list", () => {
  const m = mod.make();
  m.providerOrder = ["a", "b", "c", "offscreen"];
  m.dragProvider = "c";
  m.overProvider = "a";
  m.finishProviderDrag(null, ["a", "b", "c"]);
  assert.deepEqual(m.providerOrder, ["c", "a", "b", "offscreen"]);
  assert.equal(Object.getPrototypeOf(m.accountOrder), null, "a fresh accountOrder starts prototype-free");
  m.accountOrder = { p: ["k1", "k2", "k3", "unseen"] };
  m.dragAcct = { prov: "p", key: "k3" };
  m.overAcct = "k1";
  m.finishAcctDrag("p", null, ["k1", "k2", "k3"]);
  assert.deepEqual(m.accountOrder.p, ["k3", "k1", "k2", "unseen"]);
  assert.equal(Object.getPrototypeOf(m.accountOrder), null, "a reordered accountOrder keeps a null prototype");
});

test("hardening: the quota loop error log masks the gateway and remote hosts in Masked mode", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", baseUrl: "https://edge-gw.corp.internal:8443", masked: true });
  o.remote = "gwbox";
  o.wantsQuotaPolling = () => true;
  o.fetchQuotas = async () => {};
  o.maybeFetchTodayUsage = () => { throw new Error("upstream gwbox refused the refresh"); };
  o.sleepWithWaiters = async () => {};
  const logs = [];
  const origError = console.error;
  console.error = (...args) => { logs.push(args); o._closed = true; };
  try {
    await o.pollQuota(m.cx);
  } finally {
    console.error = origError;
  }
  assert.equal(logs.length, 1, "the loop error is logged exactly once");
  assert.equal(logs[0][0], "[routing] quota loop error");
  const logged = String(logs[0][1]);
  assert.doesNotMatch(logged, /gwbox|edge-gw\.corp\.internal/, "the remote and gateway hosts are masked");
  assert.match(logged, /\[redacted-host\]/);
  o.close();
});

test("hardening: the quota hover card scales its window rows to a narrow panel and lets the account header shrink", async () => {
  const rowWidths = async (width) => {
    const { p, cx } = await panel({ quotaOpen: false, size: { width, height: 600 } });
    p.hoveredQuotaProv = "agy-cli";
    const card = find(p.render(cx), "quota-hover-card");
    assert.ok(card);
    const found = [];
    const walk = (el) => {
      if (Array.isArray(el)) { el.forEach(walk); return; }
      const n = el?.__node;
      if (!n) return;
      if (n.args.text_size === 8.5 && typeof n.args.w === "number") found.push({ kind: "name", w: n.args.w });
      if (n.args.h === 4 && typeof n.args.w === "number") found.push({ kind: "bar", w: n.args.w });
      n.kids.forEach(walk);
    };
    walk(card);
    return found;
  };
  const names = (rows) => rows.filter((r) => r.kind === "name").map((r) => r.w);
  const bars = (rows) => rows.filter((r) => r.kind === "bar").map((r) => r.w);
  const wide = await rowWidths(420);
  const narrow = await rowWidths(200);
  assert.ok(names(wide).length > 0 && names(narrow).length > 0, "window name cells render");
  assert.ok(names(wide).every((w) => w === 68), "a wide panel keeps the 68px name column");
  assert.ok(names(narrow).every((w) => w < 68), "a narrow panel shrinks the name column");
  // A 200px panel (hoverInnerW = 150) keeps name + bar inside hoverInnerW - 104.
  const narrowBar = bars(narrow)[0];
  assert.ok(narrowBar > 0, "the window bar renders on a narrow panel");
  assert.ok(names(narrow)[0] + narrowBar <= 46, `a 200px panel row fits in 46px (got ${names(narrow)[0]} + ${narrowBar})`);
  assert.equal(bars(wide)[0], 64, "a wide panel keeps the 64px bar column");
});

test("hardening: right-clicking inside the agent and gateway menus does not fall through to the backdrop", async () => {
  const { p, cx } = await panel({ quotaOpen: false });
  p.gatewayMenuOpen = true;
  const gw = find(p.render(cx), "gateway-menu-popover");
  assert.equal(typeof gw.__node.args.on_mouse_down_right, "function");
  const stops = cx.stops;
  gw.__node.args.on_mouse_down_right({}, cx);
  assert.equal(cx.stops, stops + 1, "the gateway menu stops a right click");
  p.closeMenus(cx);
  await p.openAgentMenu("codex", 0, cx);
  const agent = find(p.render(cx), "agent-menu-popover");
  assert.ok(agent, "agent menu is open");
  assert.equal(typeof agent.__node.args.on_mouse_down_right, "function");
  const stops2 = cx.stops;
  agent.__node.args.on_mouse_down_right({}, cx);
  assert.equal(cx.stops, stops2 + 1, "the agent menu stops a right click");
});

test("hardening v0.16.15: malformed resetsAt filtering, multi-user anonymous balance isolation, bar thresholds, remote alias/provider masking, null-proto quotas, and clock rollback", async () => {
  const m = await loadMod({ home: ROOT });
  const p = m.make({ loaded: true, offline: "", masked: true, remote: "mybox", quotaOpen: true });
  assert.equal(Object.getPrototypeOf(p.quotas), null, "initial quotas map has null prototype");
  p.switchTarget("http://127.0.0.1:3425", m.cx);
  assert.equal(Object.getPrototypeOf(p.quotas), null, "switchTarget resets quotas to null prototype");
  p.offline = "";
  p.loaded = true;
  p.remote = "mybox";

  const normBad = p.normalizeQuotaItem({
    provider: "mybox", name: "mybox", alias: "mybox",
    windows: [
      { name: "Pool · 5 hours", remaining: 0, resetsAt: "2030-01-01T05:00:00Z", pool: "a" },
      { name: "Pool · 7 days", remaining: 0, resetsAt: "TBD", pool: "a" },
    ],
  });
  assert.equal(normBad.windows.find((w) => /7 days/.test(w.name)).resetsAt, "");
  assert.equal(normBad.leftResetsAt, "2030-01-01T05:00:00Z", "TBD never overwrites a valid reset timestamp");
  const tbdOnly = p.normalizeQuotaItem({ provider: "mybox", name: "mybox", alias: "mybox", windows: [{ name: "5 hours", remaining: 20, resetsAt: "not-a-timestamp" }] });
  for (const badIso of ["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "0", "error 429"]) {
    const qBad = p.normalizeQuotaItem({ provider: "p", windows: [{ name: "5 hours", remaining: 20, resetsAt: badIso }] });
    assert.equal(qBad.windows[0].resetsAt, "", `${badIso} rejected by validResetsAt`);
  }
  p.quotas = { mybox: { provider: "mybox", baseProvider: "mybox", name: "mybox", accounts: [tbdOnly] } };
  const hdrTxt = texts(find(p.render(m.cx), "quota-prov-hdr-mybox")).join(" ");
  assert.doesNotMatch(hdrTxt, /mybox|Resets\s*$/);
  assert.match(hdrTxt, /Provider/);
  p.quotaOpen = false;
  p.hoveredQuotaProv = "mybox";
  const hoverTxt = texts(find(p.render(m.cx), "quota-hover-card")).join(" ");
  assert.doesNotMatch(hoverTxt, /mybox/);
  assert.match(hoverTxt, /Provider/);

  for (const order of [
    [{ provider: "p", user: "a@x.com", windows: [W("5 hours", 70)] }, { provider: "p", user: "b@x.com", windows: [W("5 hours", 40)] }, { provider: "p", kind: "balance", balance: "$5.00" }],
    [{ provider: "p", kind: "balance", balance: "$5.00" }, { provider: "p", user: "a@x.com", windows: [W("5 hours", 70)] }, { provider: "p", user: "b@x.com", windows: [W("5 hours", 40)] }],
  ]) {
    const g = p.groupQuotaEntries(order);
    assert.equal(g.p.accounts.length, 3);
    assert.ok(g.p.accounts.filter((a) => a.user).every((a) => !a.balance), "anonymous balance never attaches to a named user");
  }

  const pal = { ok: GREEN, warn: GOLD, err: RED, okDot: GREEN };
  assert.equal(m.exports.quotaWindowBarSpec({ remaining: 0.4 }, pal).frac, 0);
  assert.equal(m.exports.quotaWindowBarSpec({ remaining: 9.6 }, pal).color, GOLD);
  assert.equal(m.exports.quotaWindowBarSpec({ remaining: 29.6 }, pal).color, GREEN);
  p.quotas = {
    edge: {
      provider: "edge", baseProvider: "edge", name: "Edge",
      accounts: [
        { key: "a1", user: "u1@x.com", alias: "A1", left: 9.6, windows: [] },
        { key: "a2", user: "u2@x.com", alias: "A2", left: 29.6, windows: [] },
      ],
    },
  };
  const edgeModel = p.quotaPanelModel(Date.now(), { muted: "#888", dim: "#666", light: false }, pal);
  assert.deepEqual(edgeModel.provById.get("edge").acctPlans.map((x) => x.dotColor), [GOLD, GREEN], "quotaPanel acctPlans dotColor uses rounded pct");
  p.accounts = [{ key: "s-edge", name: "Edge", provider: "edge", who: "u1@x.com", model: "m" }];
  assert.equal(p.seatHoverInfo(p.accounts[0], pal).quotaBadge.color, GOLD, "seatHoverInfo quotaBadge uses rounded pct");
  p.quotaOpen = false;
  p.hoveredQuotaProv = "edge";
  const hoverCard = find(p.render(m.cx), "quota-hover-card");
  const cardColors = [];
  const collectColors = (el) => {
    if (Array.isArray(el)) { el.forEach(collectColors); return; }
    const n = el?.__node;
    if (!n) return;
    if (n.args.size === 5 && n.args.bg) cardColors.push({ kind: "dot", c: n.args.bg });
    if (n.kids.includes("10% left") || n.kids.includes("30% left")) cardColors.push({ kind: "txt", c: n.args.text_color });
    n.kids.forEach(collectColors);
  };
  collectColors(hoverCard);
  assert.deepEqual(cardColors.filter((x) => x.kind === "dot").map((x) => x.c), [GOLD, GREEN], "quota-hover-card dots use rounded pct");
  assert.deepEqual(cardColors.filter((x) => x.kind === "txt").map((x) => x.c), [GOLD, GREEN], "quota-hover-card windowless labels use rounded pct");

  const t0 = 5_000_000;
  p.quotas = p.groupQuotaEntries([{ provider: "q", windows: [W("5 hours", 80)] }], t0);
  p.quotaHistory.set("q", [{ ts: t0 - 600_000, left: 90 }, { ts: t0 + 900_000, left: 10 }]);
  p.recordQuotaTelemetry(t0);
  assert.ok(p.quotaHistory.get("q").every((pt) => pt.ts <= t0), "future samples pruned on clock step-back");
  p.lastDragEndAt = Date.now() + 60_000;
  const openBefore = p.quotaOpen;
  find(p.render(m.cx), "quota-header").__node.args.on_click({}, m.cx);
  assert.equal(p.quotaOpen, !openBefore, "future lastDragEndAt after clock step-back does not block header click");
  p.close();
});

test("P0/P1 quota: aside window exclusion, POST /quotas/refresh {object:list}+?kept=1 & epoch guard, silent/refresh interlock, and RFC3339 history", async () => {
  const urls = [];
  let refreshStatus = 403;
  let refreshEmptyData = false;
  let triggerEpochSwitchOnRefresh = false;
  let targetPanel = null;
  let parkSilentGate = null;
  const nowMs = Date.now();
  const isoAt = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const m = await loadMod({
    exec: async (_bin, args = []) => {
      const url = args.at(-1) || "";
      urls.push(url);
      if (parkSilentGate && !args.includes("POST") && url.endsWith("/v1/magpie/quotas")) {
        const gate = parkSilentGate;
        parkSilentGate = null;
        await gate.promise;
      }
      if (url.includes("/v1/magpie/quotas/refresh")) {
        if (triggerEpochSwitchOnRefresh && targetPanel) {
          targetPanel.targetEpoch += 1;
          targetPanel.baseUrl = "https://other-gw.example.com";
        }
        if (refreshStatus !== 200) {
          return { code: 0, stdout: `{"error":"forbidden"}\n__HM_HTTP_STATUS__:${refreshStatus}` };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            object: "list",
            data: refreshEmptyData ? [] : [{
              provider: "copilot",
              user: "octo",
              plan: "pro",
              windows: [{ name: "Premium requests", used: 100, left: 0, resetsIn: 1800 }],
            }],
          }) + "\n__HM_HTTP_STATUS__:200",
        };
      }
      if (url.includes("/v1/magpie/quotas/history")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: [
              {
                provider: "copilot",
                user: "octo",
                lines: [{
                  name: "Premium requests",
                  points: [
                    { at: isoAt(-30 * 60_000), left: 0 },
                    { at: isoAt(-15 * 60_000), left: 0 },
                    { at: isoAt(-2 * 60_000), left: 0 },
                  ],
                }],
              },
              {
                provider: "copilot",
                user: "backup",
                lines: [{
                  name: "Premium requests",
                  points: [
                    { at: isoAt(-29 * 60_000), left: 80 },
                    { at: isoAt(-14 * 60_000), left: 70 },
                    { at: isoAt(-1 * 60_000), left: 60 },
                  ],
                }],
              },
              {
                provider: "copilot",
                user: "chat-only",
                lines: [{
                  name: "Chat requests",
                  aside: true,
                  points: [
                    { at: isoAt(-29 * 60_000), left: 100 },
                    { at: isoAt(-14 * 60_000), left: 100 },
                    { at: isoAt(-1 * 60_000), left: 100 },
                  ],
                }],
              },
              {
                provider: "remote-magpie/cursor",
                user: "rem",
                lines: [{
                  name: "Requests",
                  points: [
                    { at: isoAt(-25 * 60_000), left: 50 },
                    { at: isoAt(-5 * 60_000), left: 30 },
                  ],
                }],
              },
            ],
          }) + "\n__HM_HTTP_STATUS__:200",
        };
      }
      if (url.includes("/v1/magpie/quotas")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            object: "list",
            data: [
              {
                provider: "copilot",
                user: "octo",
                plan: "pro",
                resets: { count: 2, until: "2026-12-31T00:00:00Z" },
                until: "2027-01-15T00:00:00Z",
                renew: "auto",
                windows: [
                  { name: "Premium requests", used: 100, left: 0, resetsIn: 1800, display: "300 / 300 req", holds: { cost: 4.5, tokens: 12000, routed: { calls: 9 } } },
                  { name: "Chat requests", used: 0, left: 100, aside: true, display: "Unlimited" },
                ],
              },
              {
                provider: "deepseek",
                kind: "apikey",
                balance: "$17.00",
                windows: [],
              },
              {
                provider: "remote-magpie/cursor",
                user: "rem",
                kind: "subscription",
                windows: [{ name: "Requests", used: 70, left: 30 }],
              },
            ],
          }) + "\n__HM_HTTP_STATUS__:200",
        };
      }
      return { code: 0, stdout: "{}\n__HM_HTTP_STATUS__:200" };
    },
  });

  const o = m.make({ loaded: true, offline: "", masked: false, quotaOpen: true, configReady: true });
  targetPanel = o;
  // 1) 403 on POST /quotas/refresh (read-only Bearer key) falls back to GET /quotas
  await o.fetchQuotas(m.cx, { refresh: true });
  assert.ok(urls[0].includes("/v1/magpie/quotas/refresh"), "refresh tries POST /v1/magpie/quotas/refresh first");
  assert.ok(urls[1].includes("/v1/magpie/quotas"), "falls back to GET /v1/magpie/quotas on 403");
  assert.equal(o._quotaRefreshUnsupported, true, "remembers unsupported/403 refresh endpoint");

  // 2) 200 on POST /quotas/refresh ({object:"list", data:[...]}) and empty {object:"list", data:[]} both chain GET /quotas?kept=1
  urls.length = 0;
  o._quotaRefreshUnsupported = false;
  refreshStatus = 200;
  await o.fetchQuotas(m.cx, { refresh: true });
  assert.ok(urls[0].includes("/v1/magpie/quotas/refresh") && urls[1].includes("/v1/magpie/quotas?kept=1"), "200 POST {object:list} chains GET /quotas?kept=1");
  assert.ok(o.quotas.deepseek, "apikey account absent from SubscriptionQuota refresh is preserved via ?kept=1");
  urls.length = 0;
  refreshEmptyData = true;
  await o.fetchQuotas(m.cx, { refresh: true });
  assert.ok(urls[0].includes("/v1/magpie/quotas/refresh") && urls[1].includes("/v1/magpie/quotas?kept=1"), "API-key-only {object:list, data:[]} refresh still chains ?kept=1");
  refreshEmptyData = false;

  // 2b) Forced refresh waits behind in-flight silent poll, and concurrent silent poll inside 800ms hold never deadlocks quotaBusy
  urls.length = 0;
  const silentGate = Promise.withResolvers();
  parkSilentGate = silentGate;
  const silentP = o.fetchQuotas(m.cx, { silent: true });
  const forcedP = o.fetchQuotas(m.cx, { refresh: true });
  silentGate.resolve();
  await Promise.all([silentP, forcedP]);
  assert.ok(urls.some((u) => u.includes("/v1/magpie/quotas/refresh")), "refresh:true waits for silent poll and still runs POST /quotas/refresh");

  let releaseSleep = null;
  const origSleep = m.cx.sleep;
  m.cx.sleep = () => new Promise((res) => { releaseSleep = res; });
  const uiFetchP = o.fetchQuotas(m.cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(o.quotaBusy, true, "UI fetch holds quotaBusy during 800ms window");
  await o.fetchQuotas(m.cx, { silent: true });
  assert.ok(typeof releaseSleep === "function", "800ms spinner sleep armed");
  releaseSleep();
  await uiFetchP;
  m.cx.sleep = origSleep;
  assert.equal(o.quotaBusy, false, "concurrent silent poll never strands quotaBusy=true");

  // 3) Cross-gateway targetEpoch switch mid-POST never issues follow-up GET against new gateway
  urls.length = 0;
  refreshStatus = 403;
  triggerEpochSwitchOnRefresh = true;
  await o.fetchQuotas(m.cx, { refresh: true });
  assert.equal(urls.length, 1, "epoch change mid-refresh aborts stale fallback GET");
  assert.equal(o._quotaRefreshUnsupported, false, "stale refresh error does not mutate new epoch state");
  triggerEpochSwitchOnRefresh = false;
  o.baseUrl = "http://127.0.0.1:3425";

  // 4) Pure-aside exhausted account + windowless 401 sibling is NEVER dropped to green Ready
  const edgeGrouped = o.groupQuotaEntries([
    { provider: "edge", user: "a", windows: [{ name: "Chat", used: 100, remaining: 0, aside: true }] },
    { provider: "edge", user: "b", error: "401 Unauthorized", windows: [] },
  ]);
  assert.equal(o.tightestQuotaLeft(edgeGrouped.edge), 0, "pure-aside 0% + 401 error sibling stays 0% Exhausted");

  const acct = o.quotas.copilot.accounts[0];
  assert.equal(acct.left, 0, "aside Chat window at 100% never masks primary Premium exhaustion (0% left)");
  assert.ok(Date.parse(acct.windows[0].resetsAt) > nowMs, "resetsIn field converts cleanly into valid resetsAt ISO timestamp");

  o.expandedProviders.add("copilot");
  const tree = o.render(m.cx);
  assert.ok(find(tree, "quota-acct-meta-copilot-u:octo"), "account metadata line renders when unmasked");
  assert.ok(find(tree, "quota-resets-copilot-u:octo"), "resets micro-badge renders when unmasked");
  assert.match(texts(find(tree, "quota-prov-hdr-deepseek")).join(" "), /\$17\.00/, "Shown reveals apikey balance");

  o.quotaOpen = false;
  o.hoveredQuotaProv = "copilot";
  const hoverTxt = texts(find(o.render(m.cx), "quota-hover-card")).join(" ");
  assert.match(hoverTxt, /2 reset|Renews|routed/, "hover card shows resets/renew/holds metadata");

  o.masked = true;
  o.quotaOpen = true;
  const maskedTree = o.render(m.cx);
  assert.equal(find(maskedTree, "quota-resets-copilot-u:octo"), null, "resets badge hides in Masked mode");
  const maskedDsHdr = texts(find(maskedTree, "quota-prov-hdr-deepseek")).join(" ");
  assert.doesNotMatch(maskedDsHdr, /\$17\.00/, "Masked hides apikey dollar balance");
  assert.match(maskedDsHdr, /Ready/, "Masked windowless balance account shows Ready");

  await o.fetchQuotaHistory(m.cx);
  assert.equal(o.quotaTrendByProv, undefined, "dead quotaTrendByProv state removed");
  assert.ok(urls.some((u) => u.includes("/v1/magpie/quotas/history")), "fetchQuotaHistory queries /v1/magpie/quotas/history");
  const hist = o.quotaHistory.get("copilot") || [];
  assert.ok(hist.length >= 3, `expected >= 3 RFC3339 multi-account history buckets, got ${hist.length}`);
  assert.ok(hist.slice(0, 3).every((pt) => pt.left >= 60 && pt.left <= 80), "pure-aside 100% history sibling skipped when primary window exists");
  assert.ok((o.quotaHistory.get("remote-magpie/cursor") || []).length >= 2, "remote-magpie/* history key preserved verbatim");
  const burn = o.burnRateOf("copilot");
  assert.ok(burn && burn.pctPerHr > 0, "seeded RFC3339 history feeds burnRateOf directly");
  o.close();
});

test("PR1 rollback guard: fetchQuotas and pollQuota clamp negative elapsed wait on wall-clock step-back", async () => {
  const realNow = Date.now;
  let clock = 500_000;
  Date.now = () => clock;
  const sleeps = [];
  const m = await loadMod({
    exec: async () => {
      clock -= 400_000; // jump backwards 400s while fetch is in flight
      return { code: 0, stdout: `${JSON.stringify({ data: [] })}\n__HM_HTTP_STATUS__:200` };
    },
  });
  try {
    const oQ = m.make({ loaded: true, offline: "", configReady: true, baseUrl: "http://127.0.0.1:3425" });
    const origSleep = m.cx.sleep;
    m.cx.sleep = async (ms) => { sleeps.push(ms); clock += ms; };
    await oQ.fetchQuotas(m.cx, { refresh: true });
    assert.equal(sleeps.length, 0, "clock rollback skips 800 - held sleep instead of hanging quotaBusy");
    assert.equal(oQ.quotaBusy, false);

    // pollQuota resume clamp when clock jumps back during shortened sleep
    const waits = [];
    let rounds = 0;
    oQ._quotaPolling = true;
    oQ.wantsQuotaPolling = () => true;
    oQ.isPanelVisible = () => true;
    oQ.maybeFetchTodayUsage = () => null;
    oQ.fetchQuotas = async () => {
      rounds++;
      if (rounds >= 2) oQ._closed = true;
    };
    oQ.sleepWithWaiters = async (_cx, ms) => {
      waits.push(ms);
      if (waits.length === 1) {
        oQ._quotaSleepShortened = true;
        clock -= 300_000; // jump backwards 5 min while sleeping
      }
    };
    await oQ.pollQuota(m.cx, { epoch: oQ.quotaPollEpoch });
    assert.equal(rounds, 2, "clamped 0ms retry after clock rollback immediately runs next fetch");
    assert.equal(waits.length, 1, "does not re-sleep with extended wait after clock rollback");
    assert.ok(waits.every((w) => w <= 60_000), `pollQuota wait must stay <= 60000ms, got ${JSON.stringify(waits)}`);
    m.cx.sleep = origSleep;
    oQ.close();
  } finally {
    Date.now = realNow;
  }
});
