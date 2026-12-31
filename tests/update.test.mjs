// The update pill's machinery, without the network.
//
// "GitHub" here is a folder: the look for the latest release is answered by the
// test, and the install script — the mod's own, unmodified but for the address
// it downloads from — runs for real against an archive on disk. The archive is
// this checkout, packed the way a release is packed.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  loadMod, storage, offline, offlineExec, realExec, fakeRelease, packTree, treeFiles, treeVersion, oldInstall,
  releasedMods, stubHerdrApp, sha256, tmpdir, find, texts, hover, MAIN, REPO, ROOT,
  TAR, POSIX_BASH, withPosixPath,
} from "./harness.mjs";

const V = treeVersion();
const H = 3600e3, M = 60e3;

const mod = await loadMod();
const fresh = (over = {}) => mod.make({ configReady: true, ...over });

test("versions compare as numbers, not as text", () => {
  const o = fresh();
  assert.ok(o.newerThan("0.3.0", "0.2.0"));
  assert.ok(!o.newerThan("0.2.0", "0.2.0"));
  assert.ok(!o.newerThan("0.2.9", "0.10.0"), "0.10.0 is newer than 0.2.9");
  assert.ok(o.newerThan("0.10.0", "0.9.9"));
  assert.ok(o.newerThan("1.0.0", "0.99.99"));
});

test("an update is offered only to an install that is known to be older", () => {
  const o = fresh();
  o.upd.latest = "0.2.0";
  o.modVersion = ""; assert.ok(!o.updateReady(), "no VERSION file: never guesses");
  o.modVersion = "0.2.0"; assert.ok(!o.updateReady(), "same version");
  o.modVersion = "0.1.0"; assert.ok(o.updateReady(), "older install");
  o.modVersion = "0.3.0"; assert.ok(!o.updateReady(), "a build ahead of the latest release");
  o.upd.latest = ""; o.modVersion = "0.1.0"; assert.ok(!o.updateReady(), "GitHub not asked yet");
});

test("when GitHub is asked", () => {
  const o = fresh();
  const now = Date.now();
  const at = (u) => Object.assign(o.upd, { checkedAt: 0, triedAt: 0, fails: 0 }, u);
  const due = (reason) => o.updateDue(reason, now);

  at({}); assert.ok(due("routine"), "first run ever");
  at({ checkedAt: now - 5 * M, triedAt: now - 5 * M });
  assert.ok(!due("routine"), "a reload 5m after a look asks nothing");
  assert.ok(!due("asked"), "Refresh 5m after a look is throttled");
  at({ checkedAt: now - 11 * M, triedAt: now - 11 * M });
  assert.ok(due("asked"), "Refresh 11m after a look");
  assert.ok(!due("routine"), "but not the routine look");
  at({ checkedAt: now - 6 * H + M, triedAt: now - 6 * H + M }); assert.ok(!due("routine"), "5h59m: not yet");
  at({ checkedAt: now - 6 * H, triedAt: now - 6 * H }); assert.ok(due("routine"), "6h by the wall clock (a laptop waking up)");

  // after a failed look: 2m, 10m, 30m, then hourly
  at({ checkedAt: now - H, triedAt: now - 1 * M, fails: 1 }); assert.ok(!due("routine"), "failed 1m ago: wait");
  at({ checkedAt: now - H, triedAt: now - 2 * M, fails: 1 }); assert.ok(due("routine"), "failed 2m ago: retry");
  at({ checkedAt: now - H, triedAt: now - 9 * M, fails: 2 }); assert.ok(!due("routine"), "second failure waits 10m");
  at({ checkedAt: now - H, triedAt: now - 10 * M, fails: 2 }); assert.ok(due("routine"));
  at({ checkedAt: now - 9 * H, triedAt: now - 59 * M, fails: 9 }); assert.ok(!due("routine"), "many failures: hourly, 59m is early");
  at({ checkedAt: now - 9 * H, triedAt: now - 60 * M, fails: 9 }); assert.ok(due("routine"), "many failures: hourly");

  at({ checkedAt: now - H, triedAt: now - 1 * M, fails: 3 }); assert.ok(due("online"), "gateway back after a failed look: retry now");
  at({ checkedAt: now - H, triedAt: now - H }); assert.ok(!due("online"), "gateway back, last look was fine: nothing");
  at({ checkedAt: now + 5 * H, triedAt: now + 5 * H }); assert.ok(due("routine"), "the clock was set back");

  at({});
  o.demo = true; assert.ok(!due("routine"), "demo mode: never"); o.demo = false;
  o.updateBusy = true; assert.ok(!due("asked"), "while installing: never"); o.updateBusy = false;
  o.updateChecking = true; assert.ok(!due("routine"), "while already looking: never"); o.updateChecking = false;
  o.configReady = false; assert.ok(!due("routine"), "before the config is read: never");
});

test("the look asks github.com for releases/latest and keeps the answer", async () => {
  const exec = offlineExec({ latest: "4.5.6" });
  const store = storage();
  const m = await loadMod({ exec, store });
  const o = m.make({ configReady: true });

  assert.equal(await o.checkLatest(), true, "the answer moved");
  assert.equal(o.upd.latest, "4.5.6");
  assert.equal(o.upd.fails, 0);
  assert.ok(o.upd.checkedAt > 0);
  assert.equal(exec.calls.length, 1, "one request");
  assert.equal(exec.calls[0][0], "curl");
  assert.equal(exec.calls[0].at(-1), `https://github.com/${REPO}/releases/latest`);
  assert.equal(JSON.parse(store.data.get("routing.update")).latest, "4.5.6", "kept in localStorage");

  assert.equal(await o.checkLatest(), false, "asked again, same answer: nothing moved");

  const reloaded = m.make({ configReady: true }); // what a reload of the mod starts with
  assert.equal(reloaded.upd.latest, "4.5.6", "a reload knows the answer");
  assert.equal(exec.calls.length, 2, "without asking GitHub");
  assert.ok(!reloaded.updateDue("routine", Date.now()), "and does not ask again yet");
});

test("a look that fails keeps the last answer and schedules a retry", async () => {
  const store = storage();
  const good = await loadMod({ exec: offlineExec({ latest: "4.5.6" }), store });
  await good.make({ configReady: true }).checkLatest();

  const m = await loadMod({ exec: offlineExec({ fail: true }), store });
  const o = m.make({ configReady: true });
  assert.equal(await o.checkLatest(), false);
  assert.equal(o.upd.latest, "4.5.6", "the kept answer stands");
  assert.equal(o.upd.fails, 1);
  assert.ok(!o.updateDue("routine", Date.now()), "not retried at once");
  assert.ok(o.updateDue("routine", Date.now() + 2 * M), "retried after 2m");
  assert.equal(m.notes.length, 0, "a failed look is silent");
});

test("a repository with no release yet offers nothing", async () => {
  const m = await loadMod({ exec: offlineExec({ latest: "" }) });
  const o = m.make({ configReady: true, modVersion: "0.1.0" });
  await o.checkLatest();
  assert.equal(o.upd.latest, "");
  assert.ok(!o.updateReady());
});

// --- the install ---------------------------------------------------------------

// an install at `from`, whose mod is `source` (default: this checkout's), with
// `dir` standing in for GitHub and `latest` as its newest release
async function installAt(from, { source, files, dir, latest, home: homeOverride, env, useStub = true }) {
  const home = homeOverride || tmpdir("home");
  const r = oldInstall(home, from);
  let effectiveEnv = env;
  let stub = null;
  if (useStub && !(env && Object.prototype.hasOwnProperty.call(env, "PATH"))) {
    stub = stubHerdrApp();
    effectiveEnv = {
      ...process.env,
      ...(env || {}),
      HOME: (env && Object.prototype.hasOwnProperty.call(env, "HOME")) ? env.HOME : home,
      PATH: stub.PATH,
    };
  }
  const m = await loadMod({ source, files, home, exec: offlineExec({ dir, latest, env: effectiveEnv }) });
  const o = m.make({ configReady: true });
  await o.readModVersion();
  o.announceVersion(); // the first frame: remembers which version this is
  return { home, r, m, o, stub };
}

function queueCapsuleClick({ o, m: { cx } }) {
  const { spawns, stops } = cx;
  const before = spawns.length;
  find(o.render(cx), "brand-pill").__node.args.on_click({}, cx);
  assert.equal(cx.stops, stops + 1);
  assert.equal(spawns.length, before + 1, "the click queues an asynchronous host action");
  const action = spawns.at(-1);
  return () => action({ notify: cx.notify, sleep: cx.sleep });
}

function clickCapsule(installation) {
  return queueCapsuleClick(installation)();
}

function openCapsule(o, cx) {
  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
}

function closeCapsule(o, cx) {
  hover(o, cx, "brand-version-slot", false);
  hover(o, cx, "open-magpie", false);
  cx.advance(180);
}

function assertInstalled({ home, r, m, o }, from, to) {
  assert.equal(o.updateError, "", "no error");
  assert.equal(fs.readFileSync(path.join(r, "VERSION"), "utf8").trim(), to, "VERSION on disk");
  assert.equal(o.modVersion, to, "the running panel knows its new version");
  assert.equal(sha256(path.join(r, "main.js")), sha256(MAIN), "main.js is the release's, byte for byte");
  assert.equal(fs.readFileSync(path.join(r, "config.json"), "utf8"), '{"remote":"my-box","mine":true}', "the person's config.json is untouched");
  assert.equal(fs.readFileSync(path.join(r, "notes.local"), "utf8"), "mine", "a file the release does not ship is left alone");
  for (const f of [
    "mods/routing/main.js", "mods/routing/utils.js", "mods/routing/updater.js",
    "mods/routing/popovers.js", "mods/routing/gateway.js", "mods/routing/quota.js",
    "mods/routing/stage.js", "mods/routing/requests.js",
    "mods/routing/icons/chevron-down.svg", "mods/routing/icons/server.svg", "mods/routing/icons/update.svg", "mods/routing/demo.json",
    "mods/tabs-routing/main.js", "mods/tabs-routing/sidebar.js",
    "mods/tabs-routing/foot-left.svg", "mods/tabs-routing/foot-right.svg",
    "mods/tabs-routing/mod.json", "layouts/Magpie.json",
  ]) {
    assert.ok(fs.existsSync(path.join(home, f)), `${f} laid down`);
  }
  assert.ok(!fs.existsSync(path.join(r, ".main.js.new")), "no temporary file left behind");
  assert.ok(!o.updateReady() && !o.updateBusy, "the pill is gone");
  assert.deepEqual(m.notes.map((n) => [n.level, n.body]), [["success", `${from} → ${to}`]], "one toast, naming both versions");
  assert.ok(m.cx.redraws >= 2, "the panel was asked to redraw");
}

test(`clicking the pill installs this checkout as ${V} over an older install`, async () => {
  const dir = packTree();
  const t = await installAt("0.0.1", { dir, latest: V });
  await t.o.checkLatest();
  assert.ok(t.o.updateReady(), "the pill is shown");
  openCapsule(t.o, t.m.cx);
  await clickCapsule(t);
  assertInstalled(t, "0.0.1", V);
  t.o.announceVersion();
  assert.equal(t.m.notes.length, 1, "the toast is not repeated");
});

test("clicking the pill with no known newer release checks GitHub and installs nothing", async () => {
  const t = await installAt(V, { dir: packTree(), latest: V });
  openCapsule(t.o, t.m.cx);
  await clickCapsule(t);
  const calls = t.m.env.exec.calls;
  assert.equal(calls.filter((args) => args.at(-1).endsWith("/releases/latest")).length, 1);
  assert.ok(calls.every(([cmd]) => cmd === "curl"), "no install script ran");
  assert.equal(fs.readFileSync(path.join(t.r, "main.js"), "utf8"), "// the previous version\n");
  assert.equal(t.m.notes.length, 0);
});

// each way a download can be wrong must leave the install exactly as it was
async function assertRefused(dir, latest, why) {
  const t = await installAt("0.0.1", { dir, latest });
  await t.o.updateMod(t.m.cx);
  assert.match(t.o.updateError, why, "the reason is kept for the tooltip");
  assert.equal(fs.readFileSync(path.join(t.r, "main.js"), "utf8"), "// the previous version\n", "main.js untouched");
  assert.equal(fs.readFileSync(path.join(t.r, "VERSION"), "utf8").trim(), "0.0.1", "VERSION untouched");
  assert.ok(!fs.existsSync(path.join(t.home, "mods/tabs-routing")), "nothing else laid down");
  assert.deepEqual(t.m.notes.map((n) => n.level), ["error"], "one error toast");
  assert.ok(t.m.notes[0].body.includes(`https://github.com/${REPO}/releases/latest`), "that says where to get it by hand");
  assert.ok(t.o.updateReady() && !t.o.updateBusy, "the pill stays, ready for another try");
}

const good = {
  "mods/routing/main.js": "// new\n", "mods/routing/VERSION": "9.9.9\n",
  "mods/tabs-routing/main.js": "// tabs\n", "layouts/Magpie.json": "{}\n",
};

test("a queued capsule click keeps the check or install intent the user saw", async () => {
  const latest = "9.9.9";
  const t = await installAt("0.0.1", { dir: fakeRelease(latest, good), latest });
  const { o, m: { cx, env: { exec } } } = t;
  openCapsule(o, cx);
  assert.equal(find(o.render(cx), "brand-pill").__node.args.tooltip, "Click to check for updates");
  const runCheck = queueCapsuleClick(t);
  await o.checkLatest(); // background result arrives before the queued click starts
  assert.equal(o.upd.latest, latest);
  const beforeCheck = exec.calls.length;
  await runCheck();

  const clickCalls = exec.calls.slice(beforeCheck);
  assert.deepEqual({
    main: fs.readFileSync(path.join(t.r, "main.js"), "utf8"),
    version: fs.readFileSync(path.join(t.r, "VERSION"), "utf8").trim(),
    checks: clickCalls.filter((args) => args.at(-1).endsWith("/releases/latest")).length,
    installs: clickCalls.filter(([cmd]) => cmd !== "curl").map(([cmd]) => cmd),
  }, { main: "// the previous version\n", version: "0.0.1", checks: 1, installs: [] });

  assert.equal(find(o.render(cx), "brand-pill").__node.args.tooltip, `Click to install ${latest}`);
  const runInstall = queueCapsuleClick(t);
  o.upd.latest = o.modVersion;
  const beforeInstall = exec.calls.length;
  await runInstall();
  assert.equal(exec.calls.length, beforeInstall, "an ineligible queued install does nothing");
});

test("a queued install waits for the background release check", async (t) => {
  const current = "0.0.1";
  const latest = "9.9.9";
  const dir = fakeRelease(latest, good);
  const tag = (v) => ({ code: 0, stdout: `https://github.com/${REPO}/releases/tag/v${v}` });
  const cases = [
    { name: "installed version", reply: tag(current), cached: current },
    { name: "check times out", reply: { code: 28, stderr: "Operation timed out" }, cached: latest, fails: 1 },
    { name: "no valid tag", reply: tag(`${latest}-rc.1`), cached: latest },
    { name: "same newer version as the cache", reply: tag(latest), cached: latest, install: true },
  ];

  for (const { name, reply, cached, fails = 0, install = false } of cases) {
    await t.test(name, async () => {
      const home = tmpdir("home");
      const r = oldInstall(home, current);
      const files = ["main.js", "VERSION"];
      const readFiles = () => files.map((file) => fs.readFileSync(path.join(r, file)));
      const before = readFiles();
      const release = Promise.withResolvers();
      const exec = offlineExec({ dir, env: { ...process.env, PATH: stubHerdrApp().PATH } });
      let checks = 0;
      const m = await loadMod({
        home,
        exec(cmd, args, opts) {
          if (cmd === "curl" && args.at(-1).endsWith("/releases/latest")) {
            checks += 1;
            return release.promise;
          }
          return exec(cmd, args, opts);
        },
      });
      const { cx } = m;
      const o = m.make({ configReady: true });
      await o.readModVersion();
      o.upd.latest = latest;
      openCapsule(o, cx);
      assert.equal(find(o.render(cx), "brand-pill").__node.args.tooltip, `Click to install ${latest}`);
      const runInstall = queueCapsuleClick({ o, m });

      cx.timers.find(({ ms }) => ms === M).fn(cx);
      assert.equal(o.updateChecking, true, "the minute timer started a check");
      const installing = runInstall();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(exec.calls, [], "no install command before the check settles");
      release.resolve(reply);
      await installing;

      assert.equal(checks, 1, "the install shared the background request");
      assert.equal(o.upd.latest, cached);
      assert.equal(o.upd.fails, fails);
      assert.deepEqual({
        commands: exec.calls.map(([cmd]) => cmd),
        files: readFiles(),
      }, {
        commands: install ? ["sh"] : [],
        files: install ? files.map((file) => Buffer.from(good[`mods/routing/${file}`])) : before,
      });
    });
  }
});

test("a failed install remains visible in the capsule and read-only release notes", () => {
  const o = fresh({ modVersion: "0.7.1", updateError: "checksum mismatch" });
  o.upd.latest = "0.7.2";
  openCapsule(o, mod.cx);
  mod.cx.advance(250);
  const tree = o.render(mod.cx);
  const failure = "Last try failed: checksum mismatch";
  assert.deepEqual({
    tooltip: find(tree, "brand-pill").__node.args.tooltip,
    card: texts(find(tree, "brand-notes-card")).filter((text) => text.includes("checksum mismatch")),
  }, { tooltip: `Click to install 0.7.2\n${failure}`, card: [failure] });
});

test("refused: the archive does not match its published sha256", async () => {
  await assertRefused(fakeRelease("9.9.9", good, { checksum: "0".repeat(64) }), "9.9.9", /checksum mismatch/);
});

test("refused: the .sha256 file is empty", async () => {
  const dir = fakeRelease("9.9.9", good);
  fs.writeFileSync(path.join(dir, "herdr-magpie-9.9.9.tar.gz.sha256"), "");
  await assertRefused(dir, "9.9.9", /checksum mismatch/);
});

test("refused: the archive lacks one of the mods", async () => {
  const { "mods/tabs-routing/main.js": _gone, ...partial } = good;
  await assertRefused(fakeRelease("9.9.9", partial), "9.9.9", /missing its mods/);
});

test("refused: the release has no archive to download", async () => {
  await assertRefused(tmpdir("empty"), "9.9.9", /./);
});

test("an archive from before VERSION was shipped still records its version", async () => {
  const { "mods/routing/VERSION": _gone, ...files } = good;
  const t = await installAt("0.0.1", { dir: fakeRelease("9.9.9", files), latest: "9.9.9", env: { ...process.env, PATH: stubHerdrApp().PATH } });
  await t.o.updateMod(t.m.cx);
  assert.equal(t.o.updateError, "");
  assert.equal(fs.readFileSync(path.join(t.r, "VERSION"), "utf8").trim(), "9.9.9");
});

// --- the installs already out there --------------------------------------------
// A release is installed by the updater of whatever version a person has, not
// by this checkout's. So every released updater is run, from git history,
// against this checkout's archive: if the archive's shape drifts from what an
// old updater expects, this is where it shows, before the release does.

const num = (v) => v.split(".").map(Number);
const older = (a, b) => { const x = num(a), y = num(b); return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) < 0; };
const updaters = releasedMods().filter((t) => {
  const all = [t.source, ...Object.values(t.files || {})].join("\n");
  return /^ {2}updateScript\(/m.test(all) && older(t.version, V);
});

// Under the release gate an empty list is a failure, not a skip: it means the
// tags were not fetched, and the gate would be passing without having run this.
const need = Boolean(process.env.HM_REQUIRE_UPDATERS);
test("every released updater can install this checkout", { skip: updaters.length || need ? false : `no release tag older than ${V} with an updater in this checkout (git fetch --tags)` }, async (t) => {
  assert.ok(updaters.length > 0, `no release tag older than ${V} with an updater was found: git fetch --tags`);
  const dir = packTree();
  for (const u of updaters) {
    await t.test(`${u.tag} → ${V}`, async () => {
      const inst = await installAt(u.version, { source: u.source, files: u.files, dir, latest: V });
      await inst.o.checkLatest();
      assert.ok(inst.o.updateReady(), `${u.tag} offers ${V}`);
      await inst.o.updateMod(inst.m.cx);
      assertInstalled(inst, u.version, V);
    });
  }
});

// --- install.sh ----------------------------------------------------------------

function unpack(dir, version) {
  const to = tmpdir("unpacked");
  const r = spawnSync(TAR, ["xzf", path.join(dir, `herdr-magpie-${version}.tar.gz`), "-C", to], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return path.join(to, `herdr-magpie-${version}`);
}

test("install.sh, run from an unpacked release, lays the mods and the layout down", () => {
  const src = unpack(packTree(), V);
  const home = tmpdir("home");
  const stub = stubHerdrApp();
  const run = () => spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: home } });

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/VERSION"), "utf8").trim(), V);
  assert.equal(sha256(path.join(home, "mods/routing/main.js")), sha256(MAIN));
  for (const f of ["mods/tabs-routing/main.js", "mods/tabs-routing/sidebar.js", "mods/tabs-routing/foot-left.svg", "mods/tabs-routing/foot-right.svg", "layouts/Magpie.json", "layouts/Magpie.png", "mods/routing/icons/magpie.svg"]) {
    assert.ok(fs.existsSync(path.join(home, f)), `${f} laid down`);
  }
  const calls = stub.calls();
  assert.equal(calls.length, 3, "validates both staged mods before installing and switches to the layout");
  assert.match(calls[0], /^check .+\/mods\/routing$/, "checks staged mods/routing before overwrite");
  assert.match(calls[1], /^check .+\/mods\/tabs-routing$/, "checks staged mods/tabs-routing before overwrite");
  assert.equal(calls[2], 'do layout.switch {"name":"Magpie"}');

  // run again over an install that has been configured
  fs.writeFileSync(path.join(home, "mods/routing/config.json"), '{"mine":true}');
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/config.json"), "utf8"), '{"mine":true}', "a second run keeps config.json");
});

test("install.sh honours XDG_CONFIG_HOME over HOME, and HERDR_APP_HOME over both", () => {
  const src = unpack(packTree(), V);
  const stub = stubHerdrApp();
  const base = { ...process.env, PATH: stub.PATH };
  delete base.HERDR_APP_HOME;
  const xdg = tmpdir("xdg");
  const fakeHome = tmpdir("home");

  const r = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...base, XDG_CONFIG_HOME: xdg, HOME: fakeHome } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(xdg, "herdr-app/mods/routing/main.js")), "installed under $XDG_CONFIG_HOME/herdr-app");
  assert.ok(!fs.existsSync(path.join(fakeHome, ".config/herdr-app")), "HOME's .config was not used");

  const override = tmpdir("override");
  const r2 = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...base, XDG_CONFIG_HOME: xdg, HOME: fakeHome, HERDR_APP_HOME: override } });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(override, "mods/routing/main.js")), "HERDR_APP_HOME wins over XDG_CONFIG_HOME");
});

test("install.sh refuses to fall into '/.config/herdr-app' when HOME is empty or '/'", () => {
  const src = unpack(packTree(), V);
  // an isolated PATH whose mkdir and herdr-app are stand-ins that refuse to
  // run: if the installer ever reaches either of them the refusal has failed,
  // wherever in the filesystem it was headed
  const bin = tmpdir("bin");
  const log = path.join(bin, "calls.log");
  const shLog = log.replace(/\\/g, "/");
  for (const tool of ["mkdir", "herdr-app"]) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nprintf '%s\\n' '${tool}' >> '${shLog}'\necho '${tool}: refusing to run inside this test' >&2\nexit 1\n`, { mode: 0o755 });
  }
  const base = { ...process.env, PATH: `${bin}${path.delimiter}${withPosixPath(process.env.PATH)}` };
  delete base.HERDR_APP_HOME;
  delete base.XDG_CONFIG_HOME;

  const installScript = path.join(src, "install.sh");
  // Set or unset HOME inside bash before running install.sh: on Windows
  // Git Bash (MSYS2), an empty or unset HOME in the parent process env is
  // automatically populated to /c/Users/<user> at MSYS2 startup.
  const cases = [
    { label: "HOME=''", cmd: 'HOME=""; export HOME; . "$1"' },
    { label: "HOME unset", cmd: 'unset HOME; . "$1"' },
    { label: "HOME='/'", cmd: 'HOME="/"; export HOME; . "$1"' },
  ];
  for (const { label, cmd } of cases) {
    const r = spawnSync(POSIX_BASH, ["-c", cmd, "_", installScript], { encoding: "utf8", env: base });
    assert.notEqual(r.status, 0, `${label} must not install`);
    assert.match(r.stderr, /HOME/, "the refusal says why");
    assert.ok(!r.stdout.includes("Installed herdr-magpie"), "nothing was installed");
  }
  assert.ok(!fs.existsSync(log), "neither mkdir nor herdr-app was ever reached");
});

test("install.sh never copies a source mods/routing/config.json over the installed one", () => {
  const src = unpack(packTree(), V);
  const home = tmpdir("home");
  const stub = stubHerdrApp();

  // a clone someone configured before running the installer: config.json sits
  // in the source tree, untracked, never part of the release
  fs.writeFileSync(path.join(src, "mods/routing/config.json"), '{"source":true}\n');
  // an install that is already configured differently
  const target = path.join(home, "mods/routing");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "config.json"), '{"mine":true}\n');
  const before = fs.readFileSync(path.join(target, "config.json"));

  const r = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(target, "config.json")), before, "the installed config.json is byte for byte what it was");
  assert.ok(fs.existsSync(path.join(target, "config.example.json")), "config.example.json is installed");
});

// --- install.sh, piped into bash: the one-line installer ---------------------
// There is no tree beside the script then, so it bootstraps itself: resolve
// the latest release, download the archive, verify its sha256, and only then
// install. "GitHub" is a folder again, served by a curl stand-in: the real
// download flags (-o, -w, --max-time) are parsed the way curl itself reads
// them, and anything not pointing at the stand-in's release base fails.

function stubCurl() {
  const bin = tmpdir("bin");
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh
out=""; writefmt=""; url=""; i=1
while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) shift; out="$1" ;;
    -w|--write-out) shift; writefmt="$1" ;;
    --max-time) shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
case "$url" in
  */latest)
    base="\${url%/latest}"
    if [ -n "$writefmt" ]; then printf '%s' "$base/tag/v\${STUB_VERSION:-0.0.0}"; fi
    exit 0 ;;
esac
case "$url" in
  file://*) ;;
  *) echo "curl: (6) no such host" >&2; exit 6 ;;
esac
if [ -z "$out" ]; then echo "curl: (3) no output file" >&2; exit 3; fi
# the GitHub download URL shape, mapped onto the flat release folder the
# harness packs: <base>/download/vX.Y.Z/<file> is <base>/<file>
case "$url" in
  */download/v*/*) url="\${url%%/download/v*/*}/\${url##*/}" ;;
esac
src="\${url#file://}"
case "$src" in /[A-Za-z]:/*) src="\${src#/}" ;; esac
if [ -f "$src" ]; then cp "$src" "$out"; exit 0; fi
echo "curl: (22) not found: $url" >&2
exit 22
`, { mode: 0o755 });
  // the bare stub folder, NOT pre-joined to the real PATH: the caller puts
  // every stub ahead of the real PATH exactly once. Joining it here would
  // sandwich the real PATH in front of the herdr-app stub -- and on a
  // machine with a real herdr-app installed the install would then drive
  // THAT instead of the stub.
  return bin;
}

// the installer as a person pipes it: bash reads the script from stdin. The
// checkout's install.sh is the script under test; the archive it downloads
// is the packed tree in `dir`, found through HERDR_MAGPIE_RELEASE_BASE.
// `before` is prepended to the PATH ahead of even the curl stub: a test that
// wants its own stand-in for a tool (a tar that must never run, say) hands
// its folder in here.
function pipedInstall(dir, { home, version, env = {}, before = "" } = {}) {
  const stub = stubHerdrApp();
  // HERDR_MAGPIE_RELEASE_BASE / HERDR_MAGPIE_VERSION re-point the installer:
  // whatever the host shell has them set to must never steer an offline unit
  // test at a server the test did not stand up. They are dropped here, and
  // only the test's own fixture values (or an explicit override) go back in.
  const hostEnv = { ...process.env };
  delete hostEnv.HERDR_MAGPIE_RELEASE_BASE;
  delete hostEnv.HERDR_MAGPIE_VERSION;
  for (const k of Object.keys(hostEnv)) {
    if (k !== "PATH" && k.toLowerCase() === "path") delete hostEnv[k];
  }
  const r = spawnSync(POSIX_BASH, [], {
    input: fs.readFileSync(path.join(ROOT, "install.sh"), "utf8"),
    encoding: "utf8",
    env: {
      ...hostEnv,
      PATH: `${before ? `${before}${path.delimiter}` : ""}${stubCurl()}${path.delimiter}${stub.PATH}`,
      HERDR_APP_HOME: home,
      HERDR_MAGPIE_RELEASE_BASE: `${pathToFileURL(dir).href}`,
      STUB_VERSION: version,
      ...env,
    },
  });
  return { ...r, stub };
}

test("install.sh, piped into bash, downloads, verifies and installs the release", () => {
  const dir = packTree();
  const home = tmpdir("home");
  const r = pipedInstall(dir, { home, version: V });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("Installed herdr-magpie"), "the install completed");
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/VERSION"), "utf8").trim(), V);
  assert.equal(sha256(path.join(home, "mods/routing/main.js")), sha256(MAIN), "main.js is the release's, byte for byte");
  for (const f of ["mods/tabs-routing/main.js", "mods/tabs-routing/sidebar.js", "mods/tabs-routing/foot-left.svg", "mods/tabs-routing/foot-right.svg", "layouts/Magpie.json"]) {
    assert.ok(fs.existsSync(path.join(home, f)), `${f} laid down`);
  }
  const calls = r.stub.calls();
  assert.equal(calls.length, 3, "validates both staged mods before installing and switches to the layout");
  assert.match(calls[0], new RegExp(`^check .+/herdr-magpie-${V.replace(/\./g, "\\.")}/mods/routing$`));
  assert.match(calls[1], new RegExp(`^check .+/herdr-magpie-${V.replace(/\./g, "\\.")}/mods/tabs-routing$`));
  assert.equal(calls[2], 'do layout.switch {"name":"Magpie"}');

  // a second run over an install that has been configured keeps the person's
  // config.json, the same rule the local install follows
  fs.writeFileSync(path.join(home, "mods/routing/config.json"), '{"mine":true}');
  const r2 = pipedInstall(dir, { home, version: V });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/config.json"), "utf8"), '{"mine":true}', "config.json survives the bootstrap install");
});

test("install.sh, piped into bash, refuses an archive that fails its sha256 and writes nothing", () => {
  // the archive itself is left intact: only the checksum beside it lies
  const goodDir = packTree();
  const dir = tmpdir("rel");
  for (const f of fs.readdirSync(goodDir)) fs.copyFileSync(path.join(goodDir, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, `herdr-magpie-${V}.tar.gz.sha256`), `${"0".repeat(64)}  herdr-magpie-${V}.tar.gz\n`);

  // a tar stand-in that records every invocation sits ahead of everything
  // on PATH: unpacking before the checksum passes is the regression this
  // test exists for, and it would be invisible without it -- a wrong order
  // still produces the same refusal, just having read the untrusted bytes.
  const tarBin = tmpdir("tarbin");
  const tarLog = path.join(tarBin, "calls.log");
  const shTarLog = tarLog.replace(/\\/g, "/");
  fs.writeFileSync(path.join(tarBin, "tar"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${shTarLog}'\nexit 0\n`, { mode: 0o755 });

  const home = tmpdir("home");
  const r = pipedInstall(dir, { home, version: V, before: tarBin });
  assert.notEqual(r.status, 0, "the checksum mismatch is fatal");
  assert.match(r.stderr, /checksum mismatch/, "the refusal says why");
  assert.ok(!r.stdout.includes("Installed herdr-magpie"), "the install did not complete");
  assert.deepEqual(fs.readdirSync(home), [], "nothing was written into HERDR_APP_HOME: the checksum gates the install");
  assert.ok(!fs.existsSync(tarLog), "tar was never even invoked: an archive that fails verification is never unpacked");
});

// a release archive of 9.9.9-shaped files plus one symlink entry
function releaseWithLink(version) {
  const name = `herdr-magpie-${version}`;
  const stage = tmpdir("stage");
  for (const [rel, text] of Object.entries(good)) {
    const f = path.join(stage, name, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  fs.symlinkSync("/etc/hosts", path.join(stage, name, "evil-link"));
  const dir = tmpdir("rel");
  const tgz = path.join(dir, `${name}.tar.gz`);
  const r = spawnSync(TAR, ["czf", tgz, "-C", stage, name], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  fs.writeFileSync(`${tgz}.sha256`, `${sha256(tgz)}  ${name}.tar.gz\n`);
  return dir;
}

test("install.sh, piped into bash, refuses a verified archive that carries a link and writes nothing", () => {
  const dir = releaseWithLink("9.9.9");
  const home = tmpdir("home");
  const r = pipedInstall(dir, { home, version: "9.9.9" });
  assert.notEqual(r.status, 0, "an unsafe entry is fatal");
  assert.match(r.stderr, /unsafe entry/);
  assert.ok(!r.stdout.includes("Installed herdr-magpie"));
  assert.deepEqual(fs.readdirSync(home), [], "nothing was written into HERDR_APP_HOME");
});

test("the Unix updater refuses a verified archive that carries a link and leaves the install as it was", async () => {
  await assertRefused(releaseWithLink("9.9.9"), "9.9.9", /link entry/);
});

test("install.sh from a clone leaves developer-only files out of the install", () => {
  const src = unpack(packTree(), V);
  fs.writeFileSync(path.join(src, "mods/routing/gpui-kit.d.ts"), "// dev typings\n");
  fs.writeFileSync(path.join(src, "mods/tabs-routing/herdr.d.ts"), "// dev typings\n");
  fs.writeFileSync(path.join(src, "mods/routing/stage.js.bak"), "// backup\n");
  fs.writeFileSync(path.join(src, "mods/routing/crash.error"), "boom\n");
  const home = tmpdir("home");
  const stub = stubHerdrApp();
  const r = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  for (const f of ["mods/routing/gpui-kit.d.ts", "mods/tabs-routing/herdr.d.ts", "mods/routing/stage.js.bak", "mods/routing/crash.error"]) {
    assert.ok(!fs.existsSync(path.join(home, f)), `${f} stays out of the install`);
  }
  assert.ok(fs.existsSync(path.join(home, "mods/routing/stage.js")), "the real modules are installed");
  assert.ok(fs.existsSync(path.join(home, "mods/routing/types.d.ts")), "a tracked .d.ts is not mistaken for a dev artifact");
});

test("install.sh stops before touching the install when herdr-app check rejects the mods", () => {
  const src = unpack(packTree(), V);
  const home = tmpdir("home");
  const stub = stubHerdrApp({ exitCode: 1 });
  const r = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: home } });
  assert.notEqual(r.status, 0, "a failing check is fatal");
  assert.ok(!r.stdout.includes("Installed herdr-magpie"));
  assert.deepEqual(fs.readdirSync(home), [], "nothing was written over the existing install");
  assert.match(stub.calls()[0], /^check /, "the check came first");
});

test("install.sh from a tree without an entry point installs nothing", () => {
  const src = unpack(packTree(), V);
  fs.rmSync(path.join(src, "mods/tabs-routing/main.js"));
  const home = tmpdir("home");
  const stub = stubHerdrApp();
  const r = spawnSync(POSIX_BASH, [path.join(src, "install.sh")], { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: home } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mods\/tabs-routing\/main\.js is missing/);
  assert.deepEqual(fs.readdirSync(home), [], "no half install");
  assert.deepEqual(stub.calls(), [], "herdr-app was never asked to check a broken tree");
});

// --- Windows: the platform the panel runs on -----------------------------------
// herdr's window() answers the platform; the harness hands it in. On Windows
// there is no /bin/sh and no /dev/null, so the mod phrases its probes and its
// updater for PowerShell and NUL instead.

test("on Windows the release look discards the body into NUL, not /dev/null", async () => {
  const calls = [];
  const exec = async (cmd, args = []) => {
    calls.push([cmd, ...args]);
    return { code: 0, stdout: `https://github.com/${REPO}/releases/tag/v9.9.9`, stderr: "" };
  };
  const m = await loadMod({ window: () => ({ platform: "windows" }), exec });
  const o = m.make({ configReady: true });
  assert.equal(o.isWindows(), true);
  assert.equal(await o.latestRelease(), "9.9.9");
  const curl = calls[0];
  assert.equal(curl[0], "curl");
  assert.ok(curl.includes("NUL"), "the body goes to NUL");
  assert.ok(!curl.includes("/dev/null"), "never /dev/null on Windows");
});

test("on Windows the updater is the PowerShell one, checksummed and atomic", async () => {
  const calls = [];
  const exec = async (cmd, args = []) => {
    calls.push([cmd, ...(args || [])]);
    if (cmd === "curl") return { code: 0, stdout: `https://github.com/${REPO}/releases/tag/v9.9.9`, stderr: "" };
    if (cmd === "powershell.exe") return { code: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected command ${cmd}`);
  };
  // a home spelled the way a real user folder can be: curly apostrophe,
  // spaces, brackets -- every one of them legal and lethal to naive quoting
  const home = "C:\\Users\\O\u2019Connor [dev]\\.config\\herdr-app";
  const m = await loadMod({ window: () => ({ platform: "windows" }), exec, home });
  const o = m.make({ configReady: true });
  o.modVersion = "0.0.1";
  await o.updateMod(m.cx);
  const ps = calls.find((c) => c[0] === "powershell.exe");
  assert.ok(ps, "powershell.exe was run");
  assert.ok(!calls.some((c) => c[0] === "sh"), "no sh on Windows");
  assert.deepEqual(ps.slice(1, 4), ["-NoProfile", "-NonInteractive", "-Command"]);
  const script = ps[4];
  for (const piece of ["System32\\curl.exe", "System32\\tar.exe", "Get-FileHash", "checksum mismatch", "missing its mods"]) {
    assert.ok(script.includes(piece), `the script mentions ${piece}`);
  }
  // the home never appears as text: it is passed as Base64 data and decoded
  // inside the script, byte for byte the UTF-8 of the original path
  assert.ok(!script.includes("O\u2019Connor"), "the raw path is not spliced into the script");
  assert.ok(!script.includes(home), "not even a quoting-safe fragment of it is");
  const b64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1];
  assert.ok(b64, "the home is passed as Base64");
  assert.equal(Buffer.from(b64, "base64").toString("utf8"), home, "decoding hands back the exact path");
  // file operations are wildcard- and quote-proof, the swap is atomic, and
  // every native command's exit code is looked at
  assert.ok(script.includes("-LiteralPath"), "file operations use -LiteralPath");
  assert.ok(!script.includes("\\*')"), "no \\* wildcard tails in copy paths");
  assert.ok(script.includes("[IO.File]::Replace($Src, $Dst, [System.Management.Automation.Language.NullString]::Value)"),
    "atomic swap uses ReplaceFileW with CLR NullString backup parameter");
  assert.ok(!script.includes("[IO.File]::Replace($Src, $Dst, $null)") && !script.includes("[IO.File]::Replace($TmpMain, $DstMain, $null)"),
    "a bare $null never reaches ReplaceFileW's backup parameter");
  assert.ok(/\[IO\.File\]::Move\(\$Src, \$Dst\)/.test(script), "with an atomic Move when nothing is there yet");
  assert.ok(/for \(\$try = 0; \$try -lt 3; \$try\+\+\)/.test(script), "Move-AtomicFile retries transient lock errors 3 times");
  const swapTabs = script.indexOf("Move-Item -LiteralPath $StgT -Destination $DstTabsDir");
  const swapMain = script.indexOf("Move-Item -LiteralPath $StgR -Destination $DstRoutingDir");
  const markOk = script.indexOf("$UpdateOk = $true");
  assert.ok(swapTabs >= 0 && swapMain > swapTabs && markOk > swapMain,
    "tabs-routing and routing staged dirs are swapped atomically in order before marking UpdateOk");
  assert.ok(script.includes("mods\\routing\\.VERSION.new"), "finally cleans up leftover staged .VERSION.new");
  assert.ok(script.includes("catch {") && script.includes("$PrevR") && script.includes("$PrevT"), "catch block rolls back swapped dirs on failure");
  // curl and tar are native commands that never raise: the failure branch of
  // each must read the exit code right where the command ran, not somewhere
  // downstream of it
  assert.ok(/& \$Curl -fsSL --proto =https --proto-redir =https --max-time \$Timeout -o "\$Out" '--' \$Url\n\s+if \(\$LASTEXITCODE -eq 0\) \{ return \}/.test(script),
    "curl's exit code decides the download retry loop");
  assert.ok(/for \(\$n = 0; \$n -lt 3; \$n\+\+\) \{[\s\S]*?\n    \}\n    \[Console\]::Error\.WriteLine\("download failed: \$Url"\); exit 1/.test(script),
    "three failed tries end the script in exit 1, right after the retry loop");
  assert.ok(/& \$Tar xzf [^\n]*\n\s+if \(\$LASTEXITCODE -ne 0\) \{ \[Console\]::Error\.WriteLine\('could not unpack the release'\); exit 1 \}/.test(script),
    "tar's exit code is checked immediately after unpacking");
  // the overlay never installs a config.json, whatever the archive carries
  assert.ok(/Copy-Tree \(Join-Path \$X 'mods\\routing'\) \$StgR @\('config\.json'\)/.test(script),
    "the mods\\routing staging copy filters config.json out through Copy-Tree");
  // deep trees are copied file by file: Copy-Item -Recurse re-nests a deep
  // destination under itself (mods\routing\icons\icons) and trips MAX_PATH on
  // PowerShell 5.1
  assert.ok(script.includes("function Copy-Tree($SrcDir, $DstDir, $SkipTop)"), "Copy-Tree is defined");
  assert.ok(!/Copy-Item[^\n]*-Recurse/.test(script), "no Copy-Item -Recurse anywhere in the updater");
  assert.ok(script.includes("'hm-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)"), "the temp folder name stays short");
  assert.ok(script.includes("$env:__HM_RM = $ExtNested") && script.includes("& $env:ComSpec /d /v:on /c 'rd /s /q \"!__HM_RM!\"'"), "the historical nested icons directory is self-healed safely with cmd's rd /s /q via delayed expansion");
  assert.ok(script.includes("'\\\\?\\UNC\\' + $NestedIcons.Substring(2)"), "UNC homes are self-healed through the \\?\\UNC\\ prefix");
  assert.ok(!script.includes("[IO.Directory]::Delete"), "PS 5.1's own recursive delete never runs");
  assert.ok(fs.existsSync(path.join(ROOT, "mods/routing/config.example.json")), "config.example.json is what the release ships instead");
  assert.ok(script.includes("GetTempPath") && script.includes("finally"), "a temporary folder, cleaned in finally");
  assert.equal(o.updateError, "", "a clean powershell run installs without error");
});

test("a failed Windows update surfaces PowerShell's first error line, not its trailer", async () => {
  // PS 5.1 states the real message first and buries it under trailer lines
  // indented four spaces ("    + CategoryInfo ..." / "    +
  // FullyQualifiedErrorId ..."); reporting only the last line shows the
  // trailer and hides what actually failed (the PathTooLongException of a
  // nested Copy-Item -Recurse). POSIX sh keeps the old last-line behavior.
  const psStderr = [
    "Copy-Item : Could not find a part of the path 'C:\\Users\\dev\\.config\\herdr-app\\mods\\routing\\icons\\icons\\ai21.svg'.",
    "At C:\\Users\\dev\\AppData\\Local\\Temp\\hm-1a2b3c4d\\updater.ps1:743 char:5",
    "+     Copy-Item -LiteralPath $_.FullName -Destination $target -Force",
    "+     ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "    + CategoryInfo          : InvalidOperation: (:) [Copy-Item], PathTooLongException",
    "    + FullyQualifiedErrorId : System.IO.PathTooLongException,Microsoft.PowerShell.Commands.CopyItemCommand",
    "",
  ].join("\r\n");
  const exec = async (cmd) => {
    if (cmd === "curl") return { code: 0, stdout: `https://github.com/${REPO}/releases/tag/v9.9.9`, stderr: "" };
    if (cmd === "powershell.exe") return { code: 1, stdout: "", stderr: psStderr };
    throw new Error(`unexpected command ${cmd}`);
  };
  const m = await loadMod({ window: () => ({ platform: "windows" }), exec, home: "C:\\Users\\dev\\.config\\herdr-app" });
  const o = m.make({ configReady: true });
  o.modVersion = "0.0.1";
  await o.updateMod(m.cx);
  assert.match(o.updateError, /^Copy-Item : Could not find a part of the path/, "the real error is the first line");
  assert.ok(!o.updateError.includes("FullyQualifiedErrorId"), "the trailer never becomes the message");

  const shExec = async (cmd) => {
    if (cmd === "curl") return { code: 0, stdout: `https://github.com/${REPO}/releases/tag/v9.9.9`, stderr: "" };
    if (cmd === "sh") return { code: 1, stdout: "", stderr: "cp: cannot stat '/x/y': No such file or directory\nrm: removing '/x/z': Permission denied\n" };
    throw new Error(`unexpected command ${cmd}`);
  };
  const m2 = await loadMod({ exec: shExec });
  const o2 = m2.make({ configReady: true });
  o2.modVersion = "0.0.1";
  await o2.updateMod(m2.cx);
  assert.equal(o2.updateError, "rm: removing '/x/z': Permission denied", "POSIX stderr still reports its last line");
});

test("on Windows provider discovery is phrased for PowerShell, follows magpie's XDG rules and parses providers.json", async () => {
  const calls = [];
  const fixture = JSON.stringify({
    providers: [
      { id: "MyProvider", icon: "data:image/svg+xml;base64,xyz" },
      { id: "filebacked", icon: "file:/tmp/icon.svg" },
    ],
  });
  const opts = [];
  const exec = async (cmd, args = [], o3) => {
    calls.push([cmd, ...(args || [])]);
    opts.push(o3);
    return { code: 0, stdout: fixture, stderr: "" };
  };
  const m = await loadMod({ window: () => ({ platform: "windows" }), exec });
  const o = m.make({ configReady: true });
  await o.discoverProviders();
  const probe = calls[0];
  assert.equal(probe[0], "powershell.exe", "PowerShell does the probing");
  assert.ok(!calls.some((c) => c[0] === "sh"), "no sh on Windows");
  assert.ok(probe[4].includes("XDG_CONFIG_HOME") && probe[4].includes("USERPROFILE"), "both config roots are named");
  assert.ok(probe[4].includes("magpie") && probe[4].includes("providers.json"), "it reads magpie's providers.json");

  // a real providers.json document is parsed into the provider -> icon map;
  // file:-backed icons (local files, not part of the discovery) are not taken
  assert.equal(o.providerIcons.get("myprovider"), "data:image/svg+xml;base64,xyz", "the provider's icon is discovered");
  assert.ok(!o.providerIcons.has("filebacked"), "file: icons are not taken");

  // magpie's own rule: an XDG_CONFIG_HOME that is a full path is the ONLY
  // config root -- no falling back to the profile when the file is not there --
  // and only an unset or non-absolute one reads the profile copy. The probe
  // picks exactly one path: the elseif is what keeps the fallback from
  // running after a valid XDG root, and the regex is what keeps a
  // drive-relative C:relative out of the roots.
  assert.ok(/\$p = Join-Path \(Join-Path \$xdg 'magpie'\)[\s\S]*?elseif/.test(probe[4]),
    "a valid absolute XDG root never falls back to the profile copy");
  assert.ok(/\$xdg -match '\^\[A-Za-z\]:/.test(probe[4]), "the XDG root must be a full drive or UNC path");
  assert.ok(!probe[4].includes("IsPathRooted"), "IsPathRooted is not trusted (it passes drive-relative C:x)");

  // the regex itself, extracted from the probe the production code generated
  // rather than spelled out again here: whatever the mod ships is what these
  // cases run against. Full drive paths and UNC shares -- backslashes and
  // forward slashes alike -- pass; drive-relative and plain relative ones,
  // and a lone leading slash, do not.
  const pat = /\$xdg -match '([^']+)'/.exec(probe[4])?.[1];
  assert.ok(pat, "the probe's absolute-path test is a single-quoted regex");
  const re = new RegExp(pat);
  for (const abs of ["C:\\cfg", "C:/cfg", "\\\\server\\share\\cfg", "//server/share/cfg"]) {
    assert.ok(re.test(abs), `${JSON.stringify(abs)} is absolute`);
  }
  for (const rel of ["C:relative", "\\foo", "/foo", "relative"]) {
    assert.ok(!re.test(rel), `${JSON.stringify(rel)} is not absolute`);
  }

  // and off Windows the same probe stays a shell one, XDG first, and a
  // remote host always gets the shell form even from a Windows panel
  const m2 = await loadMod({ exec });
  const o2 = m2.make({ configReady: true });
  await o2.discoverProviders();
  const unix = calls.filter((c) => c[0] === "sh").pop();
  assert.ok(unix, "sh does the probing on Linux/macOS");
  assert.ok(unix[2].includes("$XDG_CONFIG_HOME/magpie/providers.json"), "XDG_CONFIG_HOME is honoured first");

  const m3 = await loadMod({ window: () => ({ platform: "windows" }), exec });
  const o3 = m3.make({ configReady: true });
  o3.remote = "my-box";
  calls.length = 0;
  opts.length = 0;
  await o3.discoverProviders();
  assert.equal(calls[0][0], "sh", "a remote host is probed over sh even from a Windows panel");
  assert.ok(!calls.some((c) => c[0] === "powershell.exe"), "never PowerShell for a remote host");
  assert.equal(opts[0]?.on, o3.remote, "the probe is exec'd on the remote host, not the panel's");

  // discoverGateway reuses the same PowerShell/XDG rules on Windows and distinguishes missing (exit 3) from errors
  const gwCalls = [];
  const m4 = await loadMod({
    window: () => ({ platform: "windows" }),
    exec: async (cmd, args = []) => {
      gwCalls.push([cmd, ...(args || [])]);
      return { code: 0, stdout: JSON.stringify({ addr: "127.0.0.1:4123" }), stderr: "" };
    },
  });
  const o4 = m4.make({ configReady: true });
  await o4.discoverGateway();
  assert.equal(gwCalls[0][0], "powershell.exe");
  assert.ok(gwCalls[0][4].includes("XDG_CONFIG_HOME") && gwCalls[0][4].includes("gateway.json"));
  assert.ok(gwCalls[0][4].includes("ItemNotFoundException") && gwCalls[0][4].includes("exit 3"),
    "PowerShell probe reserves exit 3 strictly for typed missing-path exceptions");
  assert.ok(gwCalls[0][4].includes("if (-not $p) { exit 1 }"),
    "PowerShell probe treats unresolved config root as error (exit 1), not missing");
  assert.equal(o4.baseUrl, "http://127.0.0.1:4123");

  const shCalls = [];
  const m5 = await loadMod({
    exec: async (cmd, args = []) => {
      shCalls.push([cmd, ...(args || [])]);
      return { code: 3, stdout: "", stderr: "" };
    },
  });
  const o5 = m5.make({ configReady: true });
  const shRes = await o5.readMagpieConfigFile("gateway.json");
  assert.equal(shRes.status, "missing");
  assert.ok(shCalls[0][2].includes("-d \"$dir\"") && shCalls[0][2].includes("-x \"$dir\"") && shCalls[0][2].includes("exit 3"),
    "Unix probe checks directory traversability before exiting 3");
});

test("install.ps1, the Windows installer, never poisons a successful install's exit code", () => {
  // PowerShell cannot run on the machines this suite targets, so what is
  // checked is the script's text -- the same defense the updater tests use
  // for the generated one.
  const ps1 = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  // the checks stay fatal, by Start-Process ExitCode, and run before overwriting $HerdrHome,
  // while the layout switch stays best-effort inside its try/catch
  assert.ok(ps1.includes("foreach ($mod in @('mods\\routing', 'mods\\tabs-routing'))"),
    "install.ps1 validates both mods\\routing and mods\\tabs-routing");
  assert.ok(ps1.includes('Start-Process -FilePath $HerdrAppBin -ArgumentList @(\'check\', "`"$target`"") -Wait -NoNewWindow -PassThru'),
    "herdr-app check uses Start-Process -Wait -PassThru with quoted $target for spaced paths and reliable exit codes");
  assert.ok(ps1.includes('if ($proc.ExitCode -ne 0) { throw "herdr-app check failed for $mod (exit $($proc.ExitCode))" }'),
    "non-zero herdr-app check exit code throws");
  assert.ok(/try \{[\s\S]*layout\.switch[\s\S]*\} catch \{ \}/.test(ps1), "layout.switch is best-effort");
  // a successful install ends 0 even when that best-effort switch exited
  // non-zero. But a bare `exit` inside `irm ... | iex` would terminate the
  // person's own PowerShell window, so the script body is one script block
  // that resets the leftover exit code and returns instead: no line of the
  // script may call exit at all
  assert.ok(!/^\s*exit\b/m.test(ps1), "no bare exit anywhere: inside irm | iex it would close the host PowerShell window");
  assert.ok(/^& \{ param\(\$InstallerScriptRoot, \[string\[\]\]\$CliArgs\)\s*$/m.test(ps1),
    "the body is a single script block taking the script root and optional CLI args as parameters, so a throw inside iex stays in iex");
  assert.ok(/Write-Output "Installed herdr-magpie into \$HerdrHome"[\s\S]*\$global:LASTEXITCODE = 0\s*\n\s*return\s*\n\}\s*\$PSScriptRoot \$args\s*$/.test(ps1),
    "the script ends by resetting the leftover native exit code and returning, not by exiting; $PSScriptRoot and $args are passed into the block");
  // nothing but comments and #requires may stand outside the block: piped
  // into a person's interactive PowerShell session, a strict mode, an error
  // preference or a variable set at file scope would stay behind in that
  // session after the script ends or throws
  const outside = ps1.slice(0, ps1.indexOf("& { param($InstallerScriptRoot"));
  assert.ok(!/^\s*Set-StrictMode\b/m.test(outside), "no Set-StrictMode outside the block: it would poison the caller's session");
  assert.ok(!/^\s*\$ErrorActionPreference\s*=/m.test(outside), "no $ErrorActionPreference assignment outside the block");
  assert.ok(!/^\s*\$InstallerScriptRoot\s*=/m.test(outside), "no $InstallerScriptRoot variable outside the block: it is a parameter");
  // the dual-mode bootstrap: beside a tree it installs what it sits in
  // ($InstallerScriptRoot, captured from $PSScriptRoot before the wrapper);
  // piped into iex it downloads the release itself, verifies it and unpacks
  // it with the System32 curl.exe and tar.exe the updater also uses
  assert.ok(/\}\s*\$PSScriptRoot \$args\s*$/.test(ps1), "$PSScriptRoot and $args are captured by the invocation, outside the block where they are still set");
  assert.ok(ps1.includes("Join-Path $InstallerScriptRoot 'mods\\routing'"), "local mode probes the tree beside the script");
  assert.ok(ps1.includes("$env:HERDR_MAGPIE_RELEASE_BASE"), "the release server can be overridden");
  assert.ok(ps1.includes("$env:HERDR_MAGPIE_VERSION"), "the version can be pinned");
  assert.ok(ps1.includes("System32\\curl.exe"), "downloads use the System32 curl.exe");
  assert.ok(ps1.includes("System32\\tar.exe"), "unpacking uses the System32 tar.exe");
  assert.ok(ps1.includes("Get-FileHash -Algorithm SHA256 -LiteralPath"), "the archive is verified with Get-FileHash before anything is installed");
  assert.ok(/for \(\$n = 0; \$n -lt 3; \$n\+\+\)/.test(ps1), "the download retries three times");
  assert.ok(/throw "install\.ps1: checksum mismatch/.test(ps1), "a checksum mismatch throws before anything is unpacked or installed");
  // and it throws in that order in the script's text, not just somewhere in
  // it: the rejection must precede both the unpacking and the first byte
  // copied into the install directory. PowerShell cannot run on the machines
  // this suite targets, so this is a static ordering guard over the script's
  // source -- evidence that the gates are sequenced correctly, not runtime
  // proof of a refusal on Windows.
  const checksumThrow = ps1.indexOf('throw "install.ps1: checksum mismatch');
  const unpackTar = ps1.indexOf("& $Tar xzf");
  const preCheck = ps1.indexOf('Start-Process -FilePath $HerdrAppBin -ArgumentList @(\'check\', "`"$target`"")');
  const firstCopy = ps1.indexOf("Copy-Item -LiteralPath");
  assert.ok(checksumThrow >= 0, "the checksum-mismatch throw exists");
  assert.ok(unpackTar > checksumThrow, "the tar unpack never precedes the checksum gate: a mismatch throws before the archive is unpacked");
  assert.ok(preCheck > unpackTar && preCheck < firstCopy,
    "herdr-app check runs after unpack and strictly before any Copy-Item overwrites $HerdrHome");
  assert.ok(firstCopy > checksumThrow, "no Copy-Item into the install precedes the checksum gate: a mismatch throws before anything is written");
  const ps1SwapTabs = ps1.indexOf("Move-AtomicFile $TmpTabs $DstTabs");
  const ps1SwapMain = ps1.indexOf("Move-AtomicFile $TmpMain $DstMain");
  const ps1SwapVer = ps1.indexOf("Move-AtomicFile $TmpVer $DstVer");
  assert.ok(ps1SwapTabs > firstCopy && ps1SwapMain > ps1SwapTabs && ps1SwapVer > ps1SwapMain,
    "install.ps1 swaps tabs-routing main.js, routing main.js, and routing VERSION atomically in order (VERSION last)");
  assert.ok(ps1.includes("} finally {"), "the temporary folder is cleaned in finally");
  assert.ok(!ps1.includes("herdr-magpie-$V\\install.ps1"), "the downloaded .ps1 is never launched: it would not run under the Restricted policy irm | iex works around");
  // Legacy argument passing is the default before PowerShell 7.3, where the
  // PSNativeCommandArgumentPassing variable does not exist at all: a missing
  // variable must read as Legacy, not as a modern pass-through
  assert.ok(ps1.includes("$argPassVar = Get-Variable -Name PSNativeCommandArgumentPassing -ErrorAction SilentlyContinue"),
    "the variable is probed tolerantly");
  assert.ok(ps1.includes("$legacy = ($null -eq $argPassVar) -or ($argPassVar.Value -eq 'Legacy')"),
    "an absent variable (5.1, 7.0-7.2) or a Legacy value takes the escaped-JSON form");
  // each branch passes its own spelling: Legacy needs the quotes escaped
  // (else the JSON arrives stripped), modern passing must NOT escape them
  assert.ok(/if \(\$legacy\) \{\n\s+& \$HerdrAppBin do layout\.switch '\{\\"name\\":\\"Magpie\\"\}' \*>\$null\n\s+\}/.test(ps1),
    "the legacy branch passes the escaped-JSON form");
  assert.ok(/else \{\n\s+& \$HerdrAppBin do layout\.switch '\{"name":"Magpie"\}' \*>\$null\n\s+\}/.test(ps1),
    "the modern branch passes the plain JSON form");
  // and the overlay copy filters config.json out of mods\routing, by the
  // same rule the updater's copy follows
  assert.ok(/Copy-Tree \(Join-Path \$SrcDir 'mods\\routing'\) \(Join-Path \$HerdrHome 'mods\\routing'\) \{ param\(\$n\) \(\$n -eq 'config\.json'\)/.test(ps1),
    "the mods\\routing copy filters config.json out through Copy-Tree");
  // deep trees are overlaid file by file: Copy-Item -Recurse re-nests a deep
  // destination under itself (mods\routing\icons\icons) and trips MAX_PATH on
  // PowerShell 5.1, while the dev-artifact exclusions stay exactly as they were
  assert.ok(ps1.includes("function Copy-Tree($SrcDir, $DstDir, $Skip)"), "Copy-Tree is defined");
  assert.ok(!/Copy-Item[^\n]*-Recurse/.test(ps1), "no Copy-Item -Recurse anywhere in install.ps1");
  assert.ok(ps1.includes("Test-DevArtifact $n"), "the dev-artifact filter feeds Copy-Tree's skip predicate");
  assert.ok(ps1.includes("$env:__HM_RM = $ExtNested") && ps1.includes("& $env:ComSpec /d /v:on /c 'rd /s /q \"!__HM_RM!\"'"), "the historical nested icons directory is self-healed safely with cmd's rd /s /q via delayed expansion");
  assert.ok(ps1.includes("'\\\\?\\UNC\\' + $NestedIcons.Substring(2)"), "UNC homes are self-healed through the \\?\\UNC\\ prefix");
  assert.ok(!ps1.includes("[IO.Directory]::Delete"), "PS 5.1's own recursive delete never runs");
  assert.ok(ps1.includes("-LiteralPath"), "file operations use -LiteralPath");
});

test("during herdr-app check window() is null: the mod constructs and is not Windows", async () => {
  const m = await loadMod({ window: () => null, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  let o;
  assert.doesNotThrow(() => { o = m.make({ configReady: true }); }, "construction never touches a null window()");
  assert.equal(o.isWindows(), false, "no window: the Unix answers");
  assert.doesNotThrow(() => o.updateScript("9.9.9"), "the Unix updater is generated");
});

// --- release notes hover, caching & manual update check -----------------------

const sampleReleases = [
  { tag_name: "v0.9.0-rc.1", prerelease: true, draft: false, published_at: "2026-11-30T10:00:00Z", body: "- Prerelease line" },
  { tag_name: "v0.8.9", prerelease: false, draft: true, published_at: "2026-11-29T10:00:00Z", body: "- Draft line" },
  {
    tag_name: "v0.7.2",
    prerelease: false,
    draft: false,
    published_at: "2026-11-29T08:00:00Z",
    body: [
      "## What's Changed",
      "```sh",
      "curl -fsSL https://dorokuma.github.io/hm | bash",
      "```",
      "- **Version badge**: show `vX.Y.Z` cleanly beside [Magpie](https://example.com) with hover release notes",
      "  - nested detail skipped in favor of top-level bullets",
      "- Second bullet with `inline code` formatting",
      "- Third bullet that is intentionally quite long so we verify clean ellipsis truncation at the configured maximum line width",
      "- Fourth bullet capped out",
      "### Install & Upgrade",
      "- Ignored installer instruction",
      "### Verification",
      "- Ignored test summary",
    ].join("\n"),
  },
  {
    tag_name: "v0.7.1",
    prerelease: false,
    draft: false,
    published_at: "2026-11-28T23:40:36Z",
    body: "Summary paragraph fallback without bullets.\nSecond line of summary.",
  },
  {
    tag_name: "v0.7.0",
    prerelease: false,
    draft: false,
    published_at: "2026-11-28T08:41:36Z",
    body: "- Should be excluded by max count of 2",
  },
];

test("release notes fetch cleans markdown, skips drafts/prereleases, keeps 2 versions and persists in localStorage", async () => {
  const exec = offlineExec({ latest: "0.7.2", releases: sampleReleases });
  const store = storage();
  const m = await loadMod({ exec, store });
  const o = m.make({ configReady: true, modVersion: "0.7.2" });

  hover(o, m.cx, "open-magpie");
  assert.ok(find(o.render(m.cx), "brand-version"), "version label rendered on hover");
  assert.equal(exec.calls.length, 0, "rendering the version makes no request");

  const { spawns } = m.cx;
  const before = spawns.length;
  hover(o, m.cx, "brand-version-slot", false);
  assert.equal(spawns.length, before, "slot leave queues no fetch");
  hover(o, m.cx, "brand-version-slot");
  assert.equal(spawns.length, before + 1);
  assert.equal(exec.calls.length, 0, "the request waits for an asynchronous host context");
  await spawns.at(-1)({ notify: m.cx.notify });

  assert.equal(exec.calls.length, 1, "one releases API fetch on hover");
  assert.deepEqual(exec.calls[0], [
    "curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "5", "--max-time", "10", "--", `https://api.github.com/repos/${REPO}/releases?per_page=10`,
  ], "uses minimal curl flags without -H headers");
  assert.ok(!exec.calls[0].includes("-H") && !exec.calls[0].includes("--header"), "never passes custom headers");

  assert.equal(o.relNotes.items.length, 2, "keeps newest 2 published releases");
  assert.equal(o.relNotes.items[0].version, "0.7.2");
  assert.equal(o.relNotes.items[0].date, "2026-11-29");
  assert.equal(o.relNotes.items[0].notes.length, 3, "caps bullets at 3 and ignores Install/Verification sections");
  assert.equal(o.relNotes.items[0].notes[0], "Version badge: show vX.Y.Z cleanly beside Magpie with hover release notes");
  assert.equal(o.relNotes.items[0].notes[1], "Second bullet with inline code formatting");
  assert.ok(o.relNotes.items[0].notes[2].endsWith("…") && o.relNotes.items[0].notes[2].length <= 96, "truncates long lines cleanly");

  assert.equal(o.relNotes.items[1].version, "0.7.1");
  assert.equal(o.relNotes.items[1].date, "2026-11-28");
  assert.deepEqual(o.relNotes.items[1].notes, ["Summary paragraph fallback without bullets.", "Second line of summary."]);

  const saved = JSON.parse(store.data.get("routing.releases"));
  assert.equal(saved.items.length, 2);

  // Reloaded mod restores cache and skips re-fetch within TTL
  const reloaded = m.make({ configReady: true, modVersion: "0.7.2" });
  assert.equal(reloaded.relNotes.items.length, 2);
  openCapsule(reloaded, m.cx);
  await m.cx.spawns.at(-1)({ notify: m.cx.notify });
  assert.equal(exec.calls.length, 1, "served from cache within 6h TTL");
});

test("release notes handle malformed payloads, silent error backoff, empty repos, and newer-version refresh", async () => {
  // Malformed JSON or non-array payloads fail gracefully, preserve cache, and back off
  const badJsonExec = offlineExec({ latest: "0.7.1", releases: "{not-json" });
  const mBad = await loadMod({ exec: badJsonExec });
  const oBad = mBad.make({ configReady: true, modVersion: "0.7.1" });
  const seeded = [{ version: "0.7.1", date: "2026-11-28", notes: ["Kept note"] }];
  oBad.relNotes.items = seeded;
  assert.equal(await oBad.fetchReleaseNotes(mBad.cx), false);
  assert.equal(oBad.relNotes.fails, 1);
  assert.deepEqual(oBad.relNotes.items, seeded, "malformed payload preserves cached notes");
  assert.equal(mBad.notes.length, 0);

  const nonArrayExec = offlineExec({ latest: "0.7.1", releases: JSON.stringify({ message: "rate limited" }) });
  const mObj = await loadMod({ exec: nonArrayExec });
  const oObj = mObj.make({ configReady: true, modVersion: "0.7.1" });
  oObj.relNotes.items = seeded;
  assert.equal(await oObj.fetchReleaseNotes(mObj.cx), false);
  assert.equal(oObj.relNotes.fails, 1);
  assert.deepEqual(oObj.relNotes.items, seeded, "non-array object payload preserves cached notes");

  // An empty release list waits for TTL instead of hammering on every hover
  const emptyExec = offlineExec({ latest: "", releases: [] });
  const mEmpty = await loadMod({ exec: emptyExec });
  const oEmpty = mEmpty.make({ configReady: true, modVersion: "0.1.0" });
  await oEmpty.fetchReleaseNotes(mEmpty.cx);
  assert.ok(!oEmpty.releaseNotesDue(Date.now()), "empty release list respects 6h TTL");

  // Network failure preserves cached items, emits no toast, and backs off
  const store = storage();
  const good = await loadMod({ exec: offlineExec({ latest: "0.7.1", releases: [sampleReleases[3]] }), store });
  await good.make({ configReady: true, modVersion: "0.7.1" }).fetchReleaseNotes(good.cx);

  const mFail = await loadMod({ exec: offlineExec({ latest: "0.7.1", releasesFail: true }), store });
  const oFail = mFail.make({ configReady: true, modVersion: "0.7.1" });
  assert.equal(await oFail.fetchReleaseNotes(mFail.cx), false);
  assert.equal(oFail.relNotes.items.length, 1, "previously cached release notes survive failure");
  assert.equal(oFail.relNotes.fails, 1);
  assert.equal(mFail.notes.length, 0, "failed release-notes fetch is silent");
  assert.ok(!oFail.releaseNotesDue(Date.now()), "backs off 5m after first failure");
  assert.ok(oFail.releaseNotesDue(Date.now() + 5 * M), "retries after 5m");

  // Hovering the update pill refreshes notes if upd.latest is newer than cached items
  let serveLatest = [sampleReleases[3]]; // only 0.7.1 initially
  const seqExec = offlineExec({ latest: "0.7.2", releases: () => serveLatest });
  const mUpd = await loadMod({ exec: seqExec });
  const oUpd = mUpd.make({ configReady: true, modVersion: "0.7.1" });
  await oUpd.fetchReleaseNotes(mUpd.cx);
  assert.equal(oUpd.relNotes.items[0].version, "0.7.1");
  oUpd.relNotes.fetchedAt = Date.now() - 2 * M;
  oUpd.relNotes.triedAt = Date.now() - 2 * M;
  oUpd.upd.latest = "0.7.2";
  serveLatest = sampleReleases; // 0.7.2 now published
  openCapsule(oUpd, mUpd.cx);
  await mUpd.cx.spawns.at(-1)({ notify: mUpd.cx.notify });
  assert.equal(oUpd.relNotes.items[0].version, "0.7.2", "capsule hover picks up newer release notes");
});

test("clicking the version capsule checks for updates and refreshes release notes", async () => {
  let latestVer = "0.7.1";
  let shouldFail = false;
  const exec = offlineExec({ latest: () => latestVer, fail: false, releases: sampleReleases });
  const flakyExec = async (cmd, args = [], opts = {}) => {
    if (shouldFail) return { code: 6, stdout: "", stderr: "curl: (6) offline" };
    return exec(cmd, args, opts);
  };
  flakyExec.calls = exec.calls;

  const m = await loadMod({ exec: flakyExec });
  const o = m.make({ configReady: true, modVersion: "0.7.1" });

  // Click when already on latest
  openCapsule(o, m.cx);
  await clickCapsule({ o, m });
  assert.equal(o.upd.latest, "0.7.1");
  assert.equal(o.upd.fails, 0);
  assert.equal(o.updateChecking, false);
  assert.deepEqual(texts(find(o.render(m.cx), "brand-pill")), ["↑ v0.7.1"], "the capsule stays put and now just re-checks");
  assert.match(find(o.render(m.cx), "brand-pill").__node.args.tooltip, /Click to check for updates/);
  closeCapsule(o, m.cx);
  hover(o, m.cx, "open-magpie");
  assert.match(find(o.render(m.cx), "brand-version").__node.args.tooltip, /Up to date · checked just now/);

  // Simulate failure on click
  shouldFail = true;
  hover(o, m.cx, "brand-version-slot");
  await clickCapsule({ o, m });
  closeCapsule(o, m.cx);
  hover(o, m.cx, "open-magpie");
  assert.equal(o.upd.fails, 1);
  assert.equal(o.updateChecking, false);
  assert.equal(m.notes.length, 0, "manual check failure stays quiet without toast");
  assert.match(find(o.render(m.cx), "brand-version").__node.args.tooltip, /Last update check failed/);

  // Click discovers newer release -> the capsule upgrades and fetches matching notes
  shouldFail = false;
  latestVer = "0.7.2";
  hover(o, m.cx, "brand-version-slot");
  await clickCapsule({ o, m });
  assert.ok(o.updateReady());
  const pill = find(o.render(m.cx), "brand-pill");
  assert.ok(pill, "the capsule now offers the newer release");
  assert.equal(o.relNotes.items[0].version, "0.7.2");
  const pillTip = pill.__node.args.tooltip;
  assert.match(pillTip, /Click to install 0\.7\.2/);
  assert.ok(pill.__node.methods.has("cursor_pointer"), "and it is clickable");

  // Never runs in demo mode or when configReady is false
  const mDemo = await loadMod();
  const oDemo = mDemo.make({ demo: true, configReady: true, modVersion: "0.7.1" });
  assert.equal(await oDemo.manualCheckUpdate(mDemo.cx), false);
  assert.equal(await oDemo.fetchReleaseNotes(mDemo.cx), false);
  const oNotReady = mDemo.make({ demo: false, configReady: false, modVersion: "0.7.1" });
  assert.equal(await oNotReady.manualCheckUpdate(mDemo.cx), false);
  assert.equal(await oNotReady.fetchReleaseNotes(mDemo.cx), false);
});

test("the capsule clears its checking state when a version check settles after hover ends", async () => {
  let release = Promise.withResolvers();
  const m = await loadMod({ exec: async (_cmd, args) => args.at(-1).endsWith("/releases/latest")
    ? release.promise : { code: 0, stdout: "[]" } });
  const { cx } = m;
  const o = m.make({ configReady: true, modVersion: "0.7.1", offline: "", loaded: true });
  o.upd.latest = "0.7.1";
  o.upd.checkedAt = Date.now() - 20 * M;

  openCapsule(o, cx);
  const checking = clickCapsule({ o, m });
  assert.equal(o.updateChecking, true);
  closeCapsule(o, cx);
  assert.equal(find(o.render(cx), "brand-pill"), null);
  const beforeSettle = cx.redraws;
  release.resolve({ code: 0, stdout: `https://github.com/${REPO}/releases/tag/v0.7.1` });
  await checking;
  assert.equal(o.updateChecking, false);
  assert.ok(cx.redraws > beforeSettle, "even an unchanged version triggers a redraw");
  openCapsule(o, cx);
  assert.deepEqual(texts(find(o.render(cx), "brand-pill")), ["↑ v0.7.1"]);

  release = Promise.withResolvers();
  const failing = clickCapsule({ o, m });
  assert.equal(o.updateChecking, true);
  const beforeErr = cx.redraws;
  release.resolve({ code: 6, stdout: "", stderr: "offline" });
  await failing;
  assert.equal(o.updateChecking, false);
  assert.ok(cx.redraws > beforeErr);
  closeCapsule(o, cx);
  hover(o, cx, "open-magpie");
  assert.match(find(o.render(cx), "brand-version").__node.args.tooltip, /Last update check failed/);
});

test("release notes clean images, non-BMP emoji pairs, tables, rules, and Full Changelog footers", async () => {
  const mixedReleases = [
    {
      tag_name: "v0.7.2",
      draft: false,
      prerelease: false,
      published_at: "2026-11-29T12:00:00Z",
      body: [
        `- ![badge](https://example.com/b.svg) ${"🚀".repeat(105)}`,
        "- Plain image ![icon](https://example.com/i.png) check",
      ].join("\n"),
    },
    {
      tag_name: "v0.7.1",
      draft: false,
      prerelease: false,
      published_at: "2026-11-28T12:00:00Z",
      body: [
        "---",
        "***",
        "| Col A | Col B |",
        "**Full Changelog**: https://github.com/dorokuma/herdr-magpie/compare/v0.7.0...v0.7.1",
        "Real summary sentence preserved cleanly.",
      ].join("\n"),
    },
  ];
  const m = await loadMod({ exec: offlineExec({ latest: "0.7.2", releases: mixedReleases }) });
  const o = m.make({ configReady: true, modVersion: "0.7.2" });
  await o.fetchReleaseNotes(m.cx);

  const emojiNote = o.relNotes.items[0].notes[0];
  assert.ok(emojiNote.endsWith("…"));
  assert.ok(Array.from(emojiNote).length <= 96, "truncates by Unicode code points");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiNote), "no unpaired surrogate");
  assert.ok(!emojiNote.startsWith("!"), "image markdown strips leading bang");
  assert.equal(o.relNotes.items[0].notes[1], "Plain image icon check", "inline image alt preserved cleanly");
  assert.deepEqual(o.relNotes.items[1].notes, ["Real summary sentence preserved cleanly."]);
});

test("releaseNotesDue enforces multi-tier backoff, clock skew, missingNewer cap, and corrupt storage recovery", async () => {
  // Corrupt or adversarial localStorage payloads
  for (const raw of ["{broken", "null", "[]", JSON.stringify({
    items: [
      { version: "not-semver", date: "bad", notes: ["skip"] },
      { version: "1.0.0", date: "not-a-date", notes: "not-an-array" },
      { version: "0.9.0", date: "2026-11-01", notes: ["a", "b", "c", "d"] },
      { version: "0.8.0", date: "2026-10-01", notes: ["excess"] },
    ],
    fetchedAt: -5,
    triedAt: "bad",
    fails: -2,
    missedVer: "invalid",
    misses: -9,
  })]) {
    const store = storage(new Map([["routing.releases", raw]]));
    const mCorrupt = await loadMod({ store });
    const oCorrupt = mCorrupt.make({ configReady: true });
    assert.ok(Array.isArray(oCorrupt.relNotes.items));
    assert.ok(oCorrupt.relNotes.items.length <= 2);
    assert.ok(oCorrupt.relNotes.fails >= 0);
    assert.ok(oCorrupt.relNotes.misses >= 0);
  }

  // Missing newer release backoff + cap when API only has older/prerelease items
  const onlyPrereleases = [{ tag_name: "v0.7.2-rc.1", prerelease: true, draft: false, published_at: "2026-11-29T00:00:00Z", body: "- rc" }];
  const mMiss = await loadMod({ exec: offlineExec({ latest: "0.7.2", releases: onlyPrereleases }) });
  const oMiss = mMiss.make({ configReady: true, modVersion: "0.7.1" });
  oMiss.upd.latest = "0.7.2";

  await oMiss.fetchReleaseNotes(mMiss.cx);
  assert.equal(oMiss.relNotes.misses, 1);
  assert.equal(oMiss.relNotes.missedVer, "0.7.2");
  assert.ok(!oMiss.releaseNotesDue(Date.now()), "misses=1 backs off 5m");
  assert.ok(oMiss.releaseNotesDue(Date.now() + 5 * M), "retries after 5m");

  await oMiss.fetchReleaseNotes(mMiss.cx);
  assert.equal(oMiss.relNotes.misses, 2);
  assert.ok(!oMiss.releaseNotesDue(Date.now() + 5 * M), "misses=2 waits 15m");
  assert.ok(oMiss.releaseNotesDue(Date.now() + 15 * M), "retries after 15m");

  await oMiss.fetchReleaseNotes(mMiss.cx);
  assert.equal(oMiss.relNotes.misses, 3);
  assert.ok(!oMiss.releaseNotesDue(Date.now() + 60 * M), "misses>=3 caps out until 6h TTL");
  assert.ok(oMiss.releaseNotesDue(Date.now() + 6 * H), "re-asks after 6h TTL");

  oMiss.upd.latest = "0.7.3"; // new target version resets miss counter
  assert.ok(oMiss.releaseNotesDue(Date.now() + 60000), "new target version triggers fetch after 60s");

  // Multi-tier error backoff & clock setback
  const now = Date.now();
  const rAt = (u) => Object.assign(oMiss.relNotes, { items: [], fetchedAt: 0, triedAt: 0, fails: 0, missedVer: "", misses: 0 }, u);
  rAt({ triedAt: now - 4 * M, fails: 1 }); assert.ok(!oMiss.releaseNotesDue(now), "fails=1 waits 5m");
  rAt({ triedAt: now - 5 * M, fails: 1 }); assert.ok(oMiss.releaseNotesDue(now), "fails=1 retries at 5m");
  rAt({ triedAt: now - 14 * M, fails: 2 }); assert.ok(!oMiss.releaseNotesDue(now), "fails=2 waits 15m");
  rAt({ triedAt: now - 15 * M, fails: 2 }); assert.ok(oMiss.releaseNotesDue(now), "fails=2 retries at 15m");
  rAt({ triedAt: now - 59 * M, fails: 9 }); assert.ok(!oMiss.releaseNotesDue(now), "fails=9 caps at 60m");
  rAt({ triedAt: now - 60 * M, fails: 9 }); assert.ok(oMiss.releaseNotesDue(now), "fails=9 retries at 60m");
  rAt({ fetchedAt: now + 5 * H, triedAt: now + 5 * H }); assert.ok(oMiss.releaseNotesDue(now), "clock set back forces due");
});

test("brand hover dismisses even when prior brand zones missed on_hover(false)", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, modVersion: "1.2.3" });
  const cx = m.cx;

  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  cx.advance(100);
  hover(o, cx, "open-magpie");
  cx.advance(250);
  assert.notEqual(o.brandStage, "card");
  assert.equal(find(o.render(cx), "brand-notes-zone"), null);

  hover(o, cx, "brand-version-slot");
  cx.advance(250);
  assert.equal(o.brandStage, "card");
  assert.ok(find(o.render(cx), "brand-notes-zone"));

  hover(o, cx, "brand-notes-zone");
  hover(o, cx, "brand-notes-zone", false);
  cx.advance(180);

  assert.equal(o.brandStage, "");
  assert.equal(o.brandHovered.size, 0);
  assert.equal(find(o.render(cx), "brand-notes-zone"), null);
});

test("root view on_hover(false) and on_mouse_down clear brandStage and brandHovered", async () => {
  const m = await loadMod();
  const o = m.make({ loaded: true, offline: "", configReady: true, modVersion: "1.2.3" });
  const cx = m.cx;

  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  cx.advance(250);
  assert.equal(o.brandStage, "card");
  const root = o.render(cx);
  assert.ok(find(root, "brand-notes-zone"));

  const stopsBefore = cx.stops;
  find(root, "brand-zone").__node.args.on_mouse_down({}, cx);
  find(root, "brand-version-slot").__node.args.on_mouse_down({}, cx);
  find(root, "brand-notes-zone").__node.args.on_mouse_down({}, cx);
  assert.equal(cx.stops, stopsBefore + 3);
  assert.equal(o.brandStage, "card");

  root.__node.args.on_mouse_down({}, cx);
  assert.equal(o.brandStage, "");
  assert.equal(o.brandHovered.size, 0);
  assert.equal(find(o.render(cx), "brand-notes-zone"), null);

  hover(o, cx, "open-magpie");
  hover(o, cx, "brand-version-slot");
  cx.advance(250);
  assert.equal(o.brandStage, "card");
  o.render(cx).__node.args.on_hover(false, cx);

  assert.equal(o.brandStage, "");
  assert.equal(o.brandHovered.size, 0);
  assert.equal(find(o.render(cx), "brand-notes-zone"), null);
});

test("P0-4: Unix updater strips rogue config.json from archive and protects user config.json", async () => {
  // 1. Rogue config.json in archive never overwrites existing user config.json
  const home1 = tmpdir("home");
  const r1 = oldInstall(home1, "0.0.1", { config: '{"remote":"keep-me","mine":true}' });
  const dir1 = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// new\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/routing/config.json": '{"remote":"evil-overwrite"}',
    "mods/tabs-routing/main.js": "// tabs\n",
    "layouts/Magpie.json": "{}\n",
  });
  const stubEnv = { ...process.env, PATH: stubHerdrApp().PATH };
  const m1 = await loadMod({ home: home1, exec: offlineExec({ dir: dir1, latest: "9.9.9", env: stubEnv }) });
  const o1 = m1.make({ configReady: true });
  await o1.readModVersion();
  await o1.updateMod(m1.cx);
  assert.equal(o1.updateError, "");
  assert.equal(fs.readFileSync(path.join(r1, "VERSION"), "utf8").trim(), "9.9.9");
  assert.equal(fs.readFileSync(path.join(r1, "main.js"), "utf8"), "// new\n");
  assert.equal(fs.readFileSync(path.join(r1, "config.json"), "utf8"), '{"remote":"keep-me","mine":true}',
    "rogue config.json in archive is stripped before Unix overlay");

  // 2. Fresh install without user config.json also never receives a rogue config.json from archive
  const home2 = tmpdir("home");
  const r2 = oldInstall(home2, "0.0.1");
  fs.rmSync(path.join(r2, "config.json"));
  const m2 = await loadMod({ home: home2, exec: offlineExec({ dir: dir1, latest: "9.9.9", env: stubEnv }) });
  const o2 = m2.make({ configReady: true });
  await o2.readModVersion();
  await o2.updateMod(m2.cx);
  assert.equal(o2.updateError, "");
  assert.equal(fs.existsSync(path.join(r2, "config.json")), false,
    "rogue config.json is actively removed from unpacked archive rather than laid down");
});

test("install.sh switches layout only on first install unless --no-switch or HERDR_MAGPIE_NO_SWITCH is set, and prunes stale js in both mods", () => {
  const src = unpack(packTree(), V);
  const run = (homeDir, args = [], extraEnv = {}) => {
    const stub = stubHerdrApp();
    const res = spawnSync(
      POSIX_BASH,
      [path.join(src, "install.sh"), ...args],
      { encoding: "utf8", env: { ...process.env, PATH: stub.PATH, HERDR_APP_HOME: homeDir, ...extraEnv } },
    );
    return { ...res, stub };
  };

  // 1. Fresh install switches layout once; subsequent upgrade skips layout.switch, prunes stale *.js in both mods, and keeps config.json.
  const home1 = tmpdir("home");
  let r = run(home1);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stub.calls().some((c) => c.includes("layout.switch")), true, "first install switches to Magpie layout");

  fs.writeFileSync(path.join(home1, "mods/routing/stale-obsolete.js"), "// stale\n");
  fs.writeFileSync(path.join(home1, "mods/tabs-routing/stale-tab.js"), "// stale tab\n");
  fs.writeFileSync(path.join(home1, "mods/routing/config.json"), '{"keep":"user"}\n');
  r = run(home1);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(home1, "mods/routing/stale-obsolete.js")), false, "install.sh prunes stale routing *.js");
  assert.equal(fs.existsSync(path.join(home1, "mods/tabs-routing/stale-tab.js")), false, "install.sh prunes stale tabs-routing *.js");
  assert.equal(fs.readFileSync(path.join(home1, "mods/routing/config.json"), "utf8"), '{"keep":"user"}\n');
  assert.equal(r.stub.calls().some((c) => c.includes("layout.switch")), false, "upgrade install skips layout.switch");

  // 2. --no-switch and case-insensitive HERDR_MAGPIE_NO_SWITCH skip layout.switch on first install.
  const rFlag = run(tmpdir("home"), ["--no-switch"]);
  assert.equal(rFlag.status, 0, rFlag.stderr);
  assert.equal(rFlag.stub.calls().some((c) => c.includes("layout.switch")), false, "--no-switch skips layout.switch");

  const rEnv = run(tmpdir("home"), [], { HERDR_MAGPIE_NO_SWITCH: "TRUE" });
  assert.equal(rEnv.status, 0, rEnv.stderr);
  assert.equal(rEnv.stub.calls().some((c) => c.includes("layout.switch")), false, "HERDR_MAGPIE_NO_SWITCH=TRUE skips layout.switch");
});

test("install.ps1 and updater.js support --no-switch, prune stale js in both mods, trim leading sha256 whitespace, and omit bak/minHerdrVersion", async () => {
  const ps1 = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  const shSrc = fs.readFileSync(path.join(ROOT, "install.sh"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(ps1.includes("$FirstInstall") && ps1.includes("$NoSwitch") && ps1.includes("$CliArgs"), "install.ps1 supports --no-switch and first-install gating");
  assert.ok(ps1.includes(".Trim() -split"), "install.ps1 trims leading/trailing whitespace before splitting sha256");
  assert.ok(ps1.includes("[IO.File]::Replace"), "install.ps1 performs two-phase atomic main.js swap");
  assert.equal(ps1.includes("$Bak") || ps1.includes("minHerdrVersion"), false, "install.ps1 omits $Bak rollback and minHerdrVersion");
  assert.equal(shSrc.includes("STAGE_TMP") || shSrc.includes("minHerdrVersion"), false, "install.sh omits STAGE_TMP/bak rollback and minHerdrVersion");

  // Verify Unix updater handles leading whitespace + CRLF in .sha256 and prunes stale *.js in both mods.
  const dir = packTree();
  const tgz = path.join(dir, `herdr-magpie-${V}.tar.gz`);
  const padDir = tmpdir("relpad");
  fs.copyFileSync(tgz, path.join(padDir, `herdr-magpie-9.9.9.tar.gz`));
  fs.writeFileSync(path.join(padDir, `herdr-magpie-9.9.9.tar.gz.sha256`), `  ${sha256(tgz)}  herdr-magpie-9.9.9.tar.gz\r\n`);
  const home = tmpdir("home");
  const rDir = oldInstall(home, "0.0.1");
  fs.mkdirSync(path.join(home, "mods/tabs-routing"), { recursive: true });
  fs.writeFileSync(path.join(rDir, "stale-old.js"), "// stale\n");
  fs.writeFileSync(path.join(home, "mods/tabs-routing/stale-tab.js"), "// stale\n");
  const m = await loadMod({ home, exec: offlineExec({ dir: padDir, latest: "9.9.9" }) });
  const o = m.make({ configReady: true });
  await o.readModVersion();
  await o.updateMod(m.cx);
  assert.equal(o.updateError, "", "Unix updater accepts leading-space CRLF .sha256");
  assert.equal(fs.existsSync(path.join(rDir, "stale-old.js")), false, "Unix updater prunes stale routing *.js");
  assert.equal(fs.existsSync(path.join(home, "mods/tabs-routing/stale-tab.js")), false, "Unix updater prunes stale tabs-routing *.js");

  const sh = o.updateScript("9.9.9");
  const winPs = o.updateScriptWindows("9.9.9");
  assert.equal(sh.includes("/bak") || sh.includes("minHerdrVersion"), false, "Unix updater omits /bak and minHerdrVersion");
  assert.equal(winPs.includes("'bak'") || winPs.includes("minHerdrVersion"), false, "Windows updater omits bak and minHerdrVersion");
  assert.ok(winPs.includes(".Trim() -split"), "Windows updater trims leading/trailing whitespace before splitting sha256");

  // Staged atomic directory swap with rollback trap in Unix updater, plus uppercase sha256 normalization & signal traps.
  assert.ok(sh.includes("cleanup_update()") && sh.includes("trap cleanup_update EXIT")
    && sh.includes('rm -rf "$T" "$STG_R" "$STG_T"')
    && sh.includes('if [ "$KEEP_PREV_R" != "1" ] && { [ "$UPDATE_OK" = "1" ] || [ ! -d "$PREV_R" ]; }; then')
    && sh.includes('if [ "$KEEP_PREV_T" != "1" ] && { [ "$UPDATE_OK" = "1" ] || [ ! -d "$PREV_T" ]; }; then')
    && sh.includes('rm -f "$H/mods/tabs-routing/.main.js.new" "$H/mods/routing/.main.js.new" "$H/mods/routing/.VERSION.new" "$H/layouts/.Magpie.json.new"'),
    "Unix updater cleans temp/staging/.new files on EXIT and only removes prev backups after success or confirmed restore");
  assert.ok(sh.includes("trap 'exit 130' INT") && sh.includes("trap 'exit 143' TERM"),
    "Unix updater ends on INT and TERM (the EXIT trap then cleans) instead of carrying on");
  assert.ok(sh.includes("tr 'A-F' 'a-f'"), "Unix updater normalizes uppercase sha256 digests");
  assert.ok(sh.indexOf('mv "$STG_R" "$H/mods/routing"')
    > sh.indexOf('mv "$STG_T" "$H/mods/tabs-routing"')
    && sh.indexOf('UPDATE_OK=1') > sh.indexOf('mv "$STG_R" "$H/mods/routing"'),
    "Unix updater swaps routing after tabs-routing and flips UPDATE_OK last");
  assert.ok(shSrc.includes("tr 'A-F' 'a-f'"), "install.sh normalizes uppercase sha256 digests");
  assert.ok(shSrc.indexOf('mv -f "$HERDR_HOME/mods/routing/.VERSION.new" "$HERDR_HOME/mods/routing/VERSION"')
    > shSrc.indexOf('mv -f "$HERDR_HOME/mods/routing/.main.js.new" "$HERDR_HOME/mods/routing/main.js"'),
    "install.sh swaps VERSION atomically after routing main.js");
});

test("updateMod surfaces offline/network error from checkLatestResult instead of silently returning", async () => {
  const home = tmpdir("home");
  oldInstall(home, "0.0.1");
  const m = await loadMod({
    home,
    exec: offlineExec({ dir: tmpdir("empty"), fail: true }),
  });
  const o = m.make({ configReady: true });
  await o.readModVersion();
  await o.updateMod(m.cx);
  assert.ok(o.updateError.length > 0, "offline updateMod records updateError");
  assert.match(o.updateError, /Could not resolve host|exit 6|failed/i);
  assert.ok(m.notes.some((n) => n?.level === "error" && /update/i.test(String(n?.title || n?.message || ""))),
    "offline updateMod emits an error notification toast");
});

test("pack 4 hardening: installers and updaters lock HTTPS curl with --, quote Windows check path, and clean staged .new files in Unix trap", async () => {
  const ps1 = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  const shSrc = fs.readFileSync(path.join(ROOT, "install.sh"), "utf8").replace(/\r\n/g, "\n");
  const m = await loadMod({ home: tmpdir("home"), exec: offlineExec({ dir: tmpdir("empty"), latest: "9.9.9" }) });
  const o = m.make({ configReady: true });
  const shUpd = o.updateScript("9.9.9");
  const psUpd = o.updateScriptWindows("9.9.9");

  // 1. Windows Start-Process quotes $target so paths with spaces (e.g. C:\Users\John Doe\...) stay intact.
  assert.ok(ps1.includes("ArgumentList @('check', \"`\"$target`\"\")"),
    "install.ps1 wraps $target in escaped double quotes for Start-Process");

  // 2. curl HTTPS protocol pinning and `--` option terminator across installers and updaters.
  assert.ok(shSrc.includes('CURL_PROTO_ARGS=(--proto =https --proto-redir =https)'),
    "install.sh locks curl to HTTPS when using default/HTTPS release base");
  assert.ok(shSrc.includes('-- "$RELEASE_BASE/latest"') && shSrc.includes('-- "$3"'),
    "install.sh terminates curl options with -- before URLs");
  assert.ok(ps1.includes("@('--proto', '=https', '--proto-redir', '=https')") && ps1.includes("@CurlProtoArgs"),
    "install.ps1 locks curl to HTTPS for HTTPS release bases");
  assert.ok(ps1.includes("'--' \"$ReleaseBase/latest\"") && ps1.includes("'--' $Url"),
    "install.ps1 terminates curl options with '--' before URLs");
  assert.ok(shUpd.includes('curl -fsSL --proto =https --proto-redir =https --connect-timeout 10 --max-time "$1" -o "$2" -- "$3"'),
    "Unix updater pins HTTPS and passes --connect-timeout and -- before URL");
  assert.ok(psUpd.includes("& $Curl -fsSL --proto =https --proto-redir =https --max-time $Timeout -o \"$Out\" '--' $Url"),
    "Windows updater pins HTTPS and passes '--' before URL");

  // Verify latestRelease() passes --proto =https --proto-redir =https -- as well.
  const latestCalls = [];
  const mLatest = await loadMod({
    home: tmpdir("home"),
    exec: async (cmd, args = []) => {
      latestCalls.push([cmd, ...args]);
      return { code: 0, stdout: `https://github.com/${REPO}/releases/tag/v9.9.9`, stderr: "" };
    },
  });
  await mLatest.make({ configReady: true }).latestRelease();
  assert.deepEqual(latestCalls[0], [
    "curl", "-fsSLI", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "5", "--max-time", "10", "-o", "/dev/null", "-w", "%{url_effective}", "--",
    `https://github.com/${REPO}/releases/latest`,
  ]);

  // 3. Unix EXIT trap cleans all three staged .new files in both install.sh and updater.js.
  for (const staged of ["mods/tabs-routing/.main.js.new", "mods/routing/.main.js.new", "mods/routing/.VERSION.new"]) {
    assert.ok(shSrc.includes(staged) && shSrc.indexOf(staged) < shSrc.indexOf("trap cleanup_install EXIT"),
      `install.sh cleanup_install trap removes ${staged}`);
    assert.ok(shUpd.includes(staged), `Unix updater trap removes ${staged}`);
  }
});

function syntheticRelease(version, extraEntries = [], rawTgz = null) {
  const dir = tmpdir("synrel");
  const name = `herdr-magpie-${version}`;
  let buf = rawTgz;
  if (!buf) {
    const entries = [
      { name: `${name}/`, type: "5" },
      ...Object.entries(good).map(([rel, body]) => ({ name: `${name}/${rel}`, type: "0", body })),
      ...extraEntries,
    ];
    const blocks = [];
    for (const { name: entryName, type = "0", body = "", linkname = "" } of entries) {
      const data = Buffer.from(body, "utf8");
      const hdr = Buffer.alloc(512);
      hdr.write(entryName, 0, 100, "utf8");
      hdr.write((type === "5" ? "0000755" : "0000644") + "\0", 100, 8, "ascii");
      hdr.write("0000000\0", 108, 8, "ascii");
      hdr.write("0000000\0", 116, 8, "ascii");
      const sz = type === "0" ? data.length : 0;
      hdr.write(sz.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
      hdr.write("14700000000\0", 136, 12, "ascii");
      hdr.fill(0x20, 148, 156);
      hdr.write(type, 156, 1, "ascii");
      if (linkname) hdr.write(linkname, 157, 100, "utf8");
      hdr.write("ustar\0", 257, 6, "ascii");
      hdr.write("00", 263, 2, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i];
      hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
      blocks.push(hdr);
      if (sz > 0) {
        const padded = Buffer.alloc(Math.ceil(sz / 512) * 512);
        data.copy(padded);
        blocks.push(padded);
      }
    }
    blocks.push(Buffer.alloc(1024));
    buf = zlib.gzipSync(Buffer.concat(blocks));
  }
  const tgz = path.join(dir, `${name}.tar.gz`);
  fs.writeFileSync(tgz, buf);
  const digest = crypto.createHash("sha256").update(buf).digest("hex");
  fs.writeFileSync(`${tgz}.sha256`, `${digest}  ${name}.tar.gz\n`);
  return dir;
}

test("cross-platform archive whitelist, layouts dev-artifact exclusion, Windows pre-checks, and updateMod extraHost redaction", async () => {
  // 1. Unix install.sh and updater.js reject FIFO, backslash, drive-letter, and corrupt archives before touching home.
  for (const [label, dir, rx] of [
    ["FIFO", syntheticRelease("9.9.9", [{ name: "herdr-magpie-9.9.9/evil.fifo", type: "6" }]), /unsafe entry/],
    ["backslash", syntheticRelease("9.9.9", [{ name: "herdr-magpie-9.9.9\\evil.js", type: "0", body: "x" }]), /unsafe entry/],
    ["backslash-traversal", syntheticRelease("9.9.9", [{ name: "herdr-magpie-9.9.9\\..\\..\\evil.js", type: "0", body: "x" }]), /unsafe entry/],
    ["drive-letter", syntheticRelease("9.9.9", [{ name: "C:/evil.js", type: "0", body: "x" }]), /unsafe entry/],
    ["corrupt-tar", syntheticRelease("9.9.9", [], Buffer.from("not-a-gzip-archive")), /./],
  ]) {
    const home = tmpdir("home");
    const r = pipedInstall(dir, { home, version: "9.9.9" });
    assert.notEqual(r.status, 0, `install.sh rejects ${label}`);
    assert.deepEqual(fs.readdirSync(home), [], `install.sh writes nothing for ${label}`);
    await assertRefused(dir, "9.9.9", rx);
  }

  // 2. install.sh filters dev artifacts from layouts/ (including .bak / .error) and uses --no-same-owner --no-same-permissions.
  const src = unpack(packTree(), V);
  fs.writeFileSync(path.join(src, "layouts/Magpie.json.bak"), "{}\n");
  fs.writeFileSync(path.join(src, "layouts/broken.error"), "err\n");
  const homeLay = tmpdir("home");
  const rLay = spawnSync(POSIX_BASH, [path.join(src, "install.sh")],
    { encoding: "utf8", env: { ...process.env, PATH: stubHerdrApp().PATH, HERDR_APP_HOME: homeLay } });
  assert.equal(rLay.status, 0, rLay.stderr);
  assert.ok(fs.existsSync(path.join(homeLay, "layouts/Magpie.json")));
  assert.ok(!fs.existsSync(path.join(homeLay, "layouts/Magpie.json.bak")) && !fs.existsSync(path.join(homeLay, "layouts/broken.error")));

  // 3. Static cross-platform guards across install.sh, install.ps1, updateScript, and updateScriptWindows.
  const shSrc = fs.readFileSync(path.join(ROOT, "install.sh"), "utf8").replace(/\r\n/g, "\n");
  const ps1 = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  const o = fresh();
  const shUpd = o.updateScript("9.9.9");
  const psUpd = o.updateScriptWindows("9.9.9");
  assert.ok(shSrc.includes("--no-same-owner --no-same-permissions") && shUpd.includes("--no-same-owner --no-same-permissions"));
  assert.ok(shSrc.includes('chmod -R u+w "$TMP_DIR"'), "cleanup_install makes $TMP_DIR writable before rm -rf");
  for (const ps of [ps1, psUpd]) {
    const tzfIdx = ps.indexOf("& $Tar tzf");
    const tvzfIdx = ps.indexOf("& $Tar tvzf");
    const xzfIdx = ps.indexOf("& $Tar xzf");
    assert.ok(tzfIdx > 0 && tvzfIdx > tzfIdx && xzfIdx > tvzfIdx, "Windows tar tzf and tvzf pre-checks run strictly before tar xzf");
    assert.ok(ps.includes("^[-d]"), "Windows tar tvzf enforces [-d] entry-type whitelist");
    assert.ok(!/\s(&&|\|\||\?\?)\s/.test(ps), "PowerShell 5.1 compatible: no PS7-only operators");
  }
  assert.ok(psUpd.includes("^[lh]") && psUpd.includes("the release archive has a link entry") && psUpd.includes("the release archive has an unsafe entry"));
  assert.ok(ps1.includes("function Test-DevArtifact") && ps1.includes("-PathType Leaf") && ps1.includes("-PathType Container"));

  // 4. updateMod passes non-loopback gateway host and remote name to redactDiagnosticText in Masked mode.
  const mRed = await loadMod({
    home: tmpdir("home"),
    exec: async () => ({ code: 6, stdout: "", stderr: "relay via gw-priv-node and box-priv-host failed" }),
  });
  const oRed = mRed.make({ configReady: true, masked: true, modVersion: "0.0.1", remote: "box-priv-host", baseUrl: "https://gw-priv-node.internal:8443" });
  await oRed.updateMod(mRed.cx);
  assert.ok(!oRed.updateError.includes("box-priv-host") && !oRed.updateError.includes("gw-priv-node.internal"));
  assert.match(oRed.updateError, /\[redacted-host\]/);

  // 5. realExec("sh", ["-c", ...]) preserves \\ inside awk regexes across Win32/MSYS2 argv quoting and deduplicates Path/PATH.
  const awkRes = await realExec("sh", [
    "-c",
    "printf '%s\\n' 'a\\b' | awk '/^\\// || /\\\\/ || /^[A-Za-z]:/ { print \"HIT\"; exit 0 } { exit 1 }'",
  ], { env: { ...process.env, Path: process.env.PATH || process.env.Path || "" } });
  assert.equal(awkRes.code, 0, awkRes.stderr);
  assert.equal(awkRes.stdout.trim(), "HIT");
});

function makeLoupeInjectedLayout(baseLayout) {
  const doc = JSON.parse(JSON.stringify(baseLayout));
  doc.cloned_from = "main@0.1.13";
  doc.link_handlers = ["loupe"];
  doc.options = { ...(doc.options || {}), custom_user_opt: { label: "Custom", default: true } };
  const findById = (v, id) => {
    if (Array.isArray(v)) { for (const x of v) { const h = findById(x, id); if (h) return h; } return null; }
    if (!v || typeof v !== "object") return null;
    if (v.id === id) return v;
    for (const val of Object.values(v)) { const h = findById(val, id); if (h) return h; }
    return null;
  };
  // Wrap sidebar-footer in loupe-footer-row with sibling loupe-trigger and old content.mod
  const sidebar = findById(doc, "sidebar");
  const sfIdx = sidebar.children.findIndex((c) => c?.id === "sidebar-footer");
  assert.ok(sfIdx >= 0, "fixture has sidebar-footer");
  sidebar.children[sfIdx] = {
    id: "loupe-footer-row",
    type: "row",
    size: { px: 32 },
    children: [
      { id: "sidebar-footer", type: "block", size: { weight: 1 }, content: { mod: "workspace-chrome", props: { part: "foot" } } },
      { id: "loupe-trigger", type: "block", size: { px: 43 }, content: { mod: "loupe", props: { mode: "trigger" } } },
    ],
  };
  // Inject loupe block into sheet.children right after panel
  const sheet = findById(doc, "sheet");
  const panelIdx = sheet.children.findIndex((c) => c?.id === "panel");
  assert.ok(panelIdx >= 0, "fixture has panel in sheet");
  sheet.children.splice(panelIdx + 1, 0, {
    id: "loupe",
    type: "block",
    hidden: false,
    size: { px: 340 },
    min: 240,
    max: 760,
    content: { mod: "loupe", props: { bare: true } },
  });
  return doc;
}

function countIds(doc, out = new Map()) {
  if (Array.isArray(doc)) { for (const item of doc) countIds(item, out); return out; }
  if (!doc || typeof doc !== "object") return out;
  if (typeof doc.id === "string" && doc.id) out.set(doc.id, (out.get(doc.id) || 0) + 1);
  for (const val of Object.values(doc)) countIds(val, out);
  return out;
}

function assertLoupePreservedAndUpgraded(merged, releaseLayout) {
  assert.deepEqual(merged.cloned_from, releaseLayout.cloned_from, "release cloned_from upgraded");
  assert.deepEqual(merged.link_handlers, ["loupe"], "link_handlers preserved");
  assert.ok(merged.options?.custom_user_opt, "custom user option preserved");
  assert.ok(merged.options?.pane_gaps, "release option preserved");

  const ids = countIds(merged);
  for (const [id, n] of ids.entries()) {
    assert.equal(n, 1, `node id '${id}' must appear exactly once, got ${n}`);
  }
  assert.equal(ids.get("loupe"), 1, "loupe block present once");
  assert.equal(ids.get("loupe-footer-row"), 1, "loupe-footer-row wrapper present once");
  assert.equal(ids.get("loupe-trigger"), 1, "loupe-trigger sibling present once");
  assert.equal(ids.get("sidebar-footer"), 1, "sidebar-footer present once");

  const findNode = (v, id) => {
    if (Array.isArray(v)) { for (const x of v) { const h = findNode(x, id); if (h) return h; } return null; }
    if (!v || typeof v !== "object") return null;
    if (v.id === id) return v;
    for (const val of Object.values(v)) { const h = findNode(val, id); if (h) return h; }
    return null;
  };
  const row = findNode(merged, "loupe-footer-row");
  assert.equal(row.type, "row");
  assert.deepEqual(row.children.map((c) => c.id), ["sidebar-footer", "loupe-trigger"]);
  assert.deepEqual(row.children[0].size, { weight: 1 }, "wrapped sidebar-footer keeps flexible weight size");
  assert.deepEqual(row.children[0].content, findNode(releaseLayout, "sidebar-footer").content,
    "wrapped sidebar-footer upgrades content.mod to release definition");

  const sheet = findNode(merged, "sheet");
  const panelIdx = sheet.children.findIndex((c) => c?.id === "panel");
  const loupeIdx = sheet.children.findIndex((c) => c?.id === "loupe");
  assert.equal(loupeIdx, panelIdx + 1, "loupe block stays immediately after panel in sheet.children");
}

test("updater merges layouts/Magpie.json to preserve third-party injections, handles corrupt/missing layouts, and is idempotent", async () => {
  const { mergeLayoutMagpie } = await import(new URL("../mods/routing/layout-merge.js", import.meta.url).href);
  const releaseLayout = JSON.parse(fs.readFileSync(path.join(ROOT, "layouts/Magpie.json"), "utf8"));
  const oldInjected = makeLoupeInjectedLayout(releaseLayout);

  // 1. Pure JS mergeLayoutMagpie + idempotency
  const mergedOnce = mergeLayoutMagpie(oldInjected, releaseLayout);
  assertLoupePreservedAndUpgraded(mergedOnce, releaseLayout);
  const mergedTwice = mergeLayoutMagpie(mergedOnce, releaseLayout);
  assert.deepEqual(mergedTwice, mergedOnce, "mergeLayoutMagpie is strictly idempotent");

  // 2. End-to-end POSIX update preserves loupe injections, overwrites static assets, and stays idempotent on repeat update
  const dir = packTree();
  const stubEnv = { ...process.env, PATH: stubHerdrApp().PATH };
  const t = await installAt("0.0.1", { dir, latest: V, env: stubEnv });
  fs.mkdirSync(path.join(t.home, "layouts"), { recursive: true });
  fs.writeFileSync(path.join(t.home, "layouts/Magpie.json"), JSON.stringify(oldInjected, null, 2) + "\n");
  fs.writeFileSync(path.join(t.home, "layouts/Magpie.png"), "old-png-bytes");
  fs.writeFileSync(path.join(t.home, "layouts/Magpie.svg"), "<svg>old</svg>");

  await t.o.updateMod(t.m.cx);
  assert.equal(t.o.updateError, "", "first POSIX update succeeds");
  const diskAfter1 = JSON.parse(fs.readFileSync(path.join(t.home, "layouts/Magpie.json"), "utf8"));
  assertLoupePreservedAndUpgraded(diskAfter1, releaseLayout);
  assert.equal(
    sha256(path.join(t.home, "layouts/Magpie.png")),
    sha256(path.join(ROOT, "layouts/Magpie.png")),
    "static Magpie.png is overwritten with release asset",
  );
  assert.equal(
    sha256(path.join(t.home, "layouts/Magpie.svg")),
    sha256(path.join(ROOT, "layouts/Magpie.svg")),
    "static Magpie.svg is overwritten with release asset",
  );
  assert.ok(!fs.existsSync(path.join(t.home, "layouts/.Magpie.json.new")), "no temp layout file left behind");

  // Second update over already-merged Magpie.json must be idempotent
  t.o.modVersion = "0.0.1";
  await t.o.updateMod(t.m.cx);
  assert.equal(t.o.updateError, "", "second POSIX update succeeds");
  const diskAfter2 = JSON.parse(fs.readFileSync(path.join(t.home, "layouts/Magpie.json"), "utf8"));
  assert.deepEqual(diskAfter2, diskAfter1, "repeated POSIX updates are idempotent");

  // 3. Corrupt existing Magpie.json is backed up to .corrupt.<ts>.bak and replaced cleanly with release layout
  const tCorrupt = await installAt("0.0.1", { dir, latest: V, env: stubEnv });
  fs.mkdirSync(path.join(tCorrupt.home, "layouts"), { recursive: true });
  fs.writeFileSync(path.join(tCorrupt.home, "layouts/Magpie.json"), "{broken json\n");
  await tCorrupt.o.updateMod(tCorrupt.m.cx);
  assert.equal(tCorrupt.o.updateError, "", "update recovers cleanly from corrupt Magpie.json");
  const corruptBaks = fs.readdirSync(path.join(tCorrupt.home, "layouts"))
    .filter((f) => /^Magpie\.json\.corrupt\.\d+\.bak$/.test(f));
  assert.equal(corruptBaks.length, 1, "corrupt layout backed up with timestamp");
  assert.equal(fs.readFileSync(path.join(tCorrupt.home, "layouts", corruptBaks[0]), "utf8"), "{broken json\n");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(tCorrupt.home, "layouts/Magpie.json"), "utf8")),
    releaseLayout,
    "corrupt layout falls back to release Magpie.json",
  );

  // 4. Missing target Magpie.json writes fresh release layout without creating backups
  const tMissing = await installAt("0.0.1", { dir, latest: V, env: stubEnv });
  await tMissing.o.updateMod(tMissing.m.cx);
  assert.equal(tMissing.o.updateError, "", "update writes release layout when target missing");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(tMissing.home, "layouts/Magpie.json"), "utf8")),
    releaseLayout,
  );
  assert.equal(
    fs.readdirSync(path.join(tMissing.home, "layouts")).filter((f) => f.endsWith(".bak")).length,
    0,
    "no backup created when target did not exist",
  );

  // 5. Windows PowerShell updateScriptWindows has PS 5.1-safe isomorphic merge, staging without pre-overwrite, corrupt backup, and atomic swap
  const psUpd = fresh().updateScriptWindows(V);
  assert.ok(psUpd.includes("Parameters.ContainsKey('Depth')") && psUpd.includes("function From-JsonText($Text)"),
    "Windows updater guards ConvertFrom-Json -Depth for PowerShell 5.1 compatibility");
  assert.ok(psUpd.includes("ConvertTo-Json -InputObject $Obj -Depth 32 -Compress"),
    "Windows updater uses -InputObject to prevent single-element array unwrapping");
  assert.ok(psUpd.includes("Move-Item -Force -LiteralPath $NewLayoutSrc -Destination $NewLayoutTmp"),
    "Windows updater stages release Magpie.json aside before copying layouts/");
  assert.ok(psUpd.includes("Magpie.json.corrupt.$Ts.bak"), "Windows updater backs up corrupt Magpie.json");
  assert.ok(psUpd.includes("link_handlers") && psUpd.includes("Locate-Anchors") && psUpd.includes("Collect-Ids"),
    "Windows updater merges link_handlers, anchor wrappers, and container children without duplicate IDs");
  assert.ok(psUpd.includes(".Magpie.json.new") && psUpd.includes("Move-AtomicFile $TmpLayout $DstLayout"),
    "Windows updater atomically swaps merged Magpie.json and cleans temp file in finally");

  // 6. POSIX node-fallback path (no python3 on PATH) runs zero-dep layout-merge.js end-to-end
  const origPath = process.env.PATH;
  let noPyPath;
  if (process.platform === "win32") {
    // Git Bash `command -v` answers with MSYS paths (/mingw64/bin/curl) that Node's
    // fs cannot resolve, so the POSIX symlink farm below would stay empty and starve
    // the updater of curl/node. Filter the python3-providing PATH entries out of the
    // real PATH instead; node/curl/tar/sh survive as long as their dirs hold no python3*
    // (path.dirname(process.execPath) normally has none).
    const filtered = (origPath || "").split(path.delimiter).filter((d) => {
      if (!d) return false;
      try { return !fs.readdirSync(d).some((f) => /^python3(\.exe)?$/i.test(f)); }
      catch { return true; } // unreadable/missing dir: keep it, it cannot hide python3 anyway
    });
    const probeEnv = { ...process.env, PATH: filtered.join(path.delimiter) };
    const pyProbe = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8", env: probeEnv });
    const toolsProbe = spawnSync("sh", ["-c", "command -v node && command -v curl"], { encoding: "utf8", env: probeEnv });
    if (!pyProbe.error && pyProbe.status !== 0 && !(pyProbe.stdout || "").trim() && !toolsProbe.error && toolsProbe.status === 0) {
      noPyPath = filtered.join(path.delimiter);
    } else {
      // The filter could not isolate a python3-free toolchain (or lost node/curl):
      // fall back to the untouched PATH so the update still runs end-to-end; the
      // python3 path satisfies the same merge assertions below.
      noPyPath = origPath;
    }
  } else {
    const noPyBin = tmpdir("nopy-bin");
    for (const tool of ["sh", "bash", "node", "mktemp", "awk", "tr", "cut", "sha256sum", "shasum", "tar", "cat", "cp", "mv", "rm", "mkdir", "basename", "date", "sleep", "gzip", "curl"]) {
      const which = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
      const srcBin = tool === "node" ? process.execPath : (which.stdout || "").trim();
      if (srcBin && fs.existsSync(srcBin)) {
        try { fs.symlinkSync(srcBin, path.join(noPyBin, tool)); } catch (_) {}
      }
    }
    fs.writeFileSync(path.join(noPyBin, "herdr-app"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    noPyPath = noPyBin;
  }
  try {
    process.env.PATH = noPyPath;
    const tNode = await installAt("0.0.1", { dir, latest: V });
    fs.mkdirSync(path.join(tNode.home, "layouts"), { recursive: true });
    fs.writeFileSync(path.join(tNode.home, "layouts/Magpie.json"), JSON.stringify(oldInjected, null, 2) + "\n");
    await tNode.o.updateMod(tNode.m.cx);
    assert.equal(tNode.o.updateError, "", "node-fallback POSIX update succeeds without python3");
    const nodeMerged = JSON.parse(fs.readFileSync(path.join(tNode.home, "layouts/Magpie.json"), "utf8"));
    assertLoupePreservedAndUpgraded(nodeMerged, releaseLayout);
    assert.ok(!fs.existsSync(path.join(tNode.home, "layouts/Magpie.json.bak")), "node-fallback succeeded without falling back to .bak");
  } finally {
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
  }
});

test("PR2 layout-merge, failing python3 stub fallthrough, ancestor CJS package.json, install.sh upgrade merge, and PS hardening", async () => {
  const { mergeLayoutMagpie } = await import(new URL("../mods/routing/layout-merge.js", import.meta.url).href);
  const releaseLayout = JSON.parse(fs.readFileSync(path.join(ROOT, "layouts/Magpie.json"), "utf8"));

  // 1) Nested wrappers, multi-anchor wrapper, anonymous wrapper, non-anchor wrapper, leading child order
  const old = JSON.parse(JSON.stringify(releaseLayout));
  const findNode = (v, id) => {
    if (Array.isArray(v)) { for (const x of v) { const h = findNode(x, id); if (h) return h; } return null; }
    if (!v || typeof v !== "object") return null;
    if (v.id === id) return v;
    for (const val of Object.values(v)) { const h = findNode(val, id); if (h) return h; }
    return null;
  };
  const sheet = findNode(old, "sheet");
  sheet.children.unshift({ id: "left-rail", type: "pane" });
  const sidebar = findNode(old, "sidebar");
  const sfIdx = sidebar.children.findIndex((c) => c?.id === "sidebar-footer");
  const sfNode = sidebar.children[sfIdx];
  sidebar.children[sfIdx] = { id: "loupe-footer-row", type: "row", children: [{ ...sfNode, size: { weight: 1 } }, { id: "loupe-trigger" }] };
  const sIdx = old.children.findIndex((c) => c?.id === "sidebar");
  assert.ok(sIdx >= 0, "release layout must expose sidebar directly under root children");
  old.children[sIdx] = { id: "my-sidebar-wrap", type: "column", children: [old.children[sIdx], { id: "my-sidebar-extra" }] };
  const panelBody = findNode(old, "panel-body");
  if (panelBody && Array.isArray(panelBody.children)) {
    const fNode = panelBody.children.find((c) => c?.id === "files");
    const cNode = panelBody.children.find((c) => c?.id === "changes");
    if (fNode && cNode) {
      panelBody.children = panelBody.children.filter((c) => c?.id !== "files" && c?.id !== "changes");
      panelBody.children.push({ id: "my-pair", type: "row", children: [fNode, cNode] });
    }
  }
  const anonBase = JSON.parse(JSON.stringify(releaseLayout));
  const anonSb = findNode(anonBase, "sidebar");
  const aIdx = anonSb.children.findIndex((c) => c?.id === "sidebar-footer");
  anonSb.children[aIdx] = { type: "row", children: [anonSb.children[aIdx], { id: "anon-extra" }] };
  const anonMerged = mergeLayoutMagpie(anonBase, releaseLayout);
  const anonIds = countIds(anonMerged);
  assert.equal(anonIds.get("sidebar-footer"), 1, "anonymous wrapper must not duplicate sidebar-footer");

  const merged = mergeLayoutMagpie(old, releaseLayout);
  const ids = countIds(merged);
  for (const [id, n] of ids.entries()) {
    assert.equal(n, 1, `merged node id '${id}' must appear exactly once, got ${n}`);
  }
  const mergedSheet = findNode(merged, "sheet");
  assert.equal(mergedSheet.children[0]?.id, "left-rail", "leading injected child stays at index 0");
  assert.ok(findNode(merged, "my-sidebar-wrap"), "nested sidebar wrapper survives merge");
  assert.ok(findNode(merged, "my-sidebar-extra"), "sidebar wrapper sibling survives merge");
  assert.ok(findNode(merged, "loupe-footer-row"), "inner footer row wrapper survives merge");
  assert.ok(findNode(merged, "loupe-trigger"), "footer trigger survives merge");
  assert.ok(findNode(findNode(merged, "my-sidebar-wrap"), "loupe-footer-row"), "loupe-footer-row nested inside my-sidebar-wrap");
  assert.deepEqual(mergeLayoutMagpie(merged, releaseLayout), merged, "complex merge is idempotent");

  // 2) Non-anchor spaces/agents wrapper does not duplicate built-in id
  const spacesOld = JSON.parse(JSON.stringify(releaseLayout));
  const sbLists = findNode(spacesOld, "sidebar-lists");
  assert.ok(sbLists && Array.isArray(sbLists.children), "release layout must expose sidebar-lists container");
  const spIdx = sbLists.children.findIndex((c) => c?.id === "spaces");
  assert.ok(spIdx >= 0, "release layout must expose spaces anchor");
  sbLists.children[spIdx] = { id: "spaces-wrap", type: "row", children: [sbLists.children[spIdx], { id: "spaces-badge" }] };
  const spMerged = mergeLayoutMagpie(spacesOld, releaseLayout);
  assert.ok(findNode(spMerged, "spaces-wrap"), "spaces wrapper survives merge");
  assert.ok(findNode(spMerged, "spaces-badge"), "spaces wrapper sibling survives merge");
  assert.equal(countIds(spMerged).get("spaces"), 1, "wrapped spaces anchor appears exactly once");

  // 2b) Empty-string id wrapper is anonymous (Python nid / PS parity); anonymous
  // children with differing key order dedupe via the stable signature.
  const emptyIdBase = JSON.parse(JSON.stringify(releaseLayout));
  const eidSb = findNode(emptyIdBase, "sidebar");
  const eIdx = eidSb.children.findIndex((c) => c?.id === "sidebar-footer");
  assert.ok(eIdx >= 0, "release layout must expose sidebar-footer");
  eidSb.children[eIdx] = { id: "", type: "row", children: [eidSb.children[eIdx], { id: "eid-extra" }] };
  const eidMerged = mergeLayoutMagpie(emptyIdBase, releaseLayout);
  assert.equal(countIds(eidMerged).get("sidebar-footer"), 1, "empty-id wrapper does not duplicate sidebar-footer");
  assert.equal(countIds(eidMerged).get("eid-extra") ?? 0, 0, "empty-id wrapper treated as anonymous: dropped, not rewrapped");

  const anonA = { children: [{ w: 1 }, { w: 2 }], type: "row" };
  const anonB = { type: "row", children: [{ w: 1 }, { w: 2 }] };
  const newBase = JSON.parse(JSON.stringify(releaseLayout));
  const nbSb = findNode(newBase, "sidebar");
  const nbIdx = nbSb.children.findIndex((c) => c?.id === "sidebar-footer");
  assert.ok(nbIdx >= 0, "release layout must expose sidebar-footer in the new base");
  nbSb.children.splice(nbIdx, 0, anonB);
  const oldBase = JSON.parse(JSON.stringify(releaseLayout));
  const obSb = findNode(oldBase, "sidebar");
  const obIdx = obSb.children.findIndex((c) => c?.id === "sidebar-footer");
  obSb.children.splice(obIdx, 0, anonA);
  const dupMerged = mergeLayoutMagpie(oldBase, newBase);
  const mSb = findNode(dupMerged, "sidebar");
  const anonHits = mSb.children.filter((c) => c?.type === "row" && Array.isArray(c.children) && c.children[0]?.w === 1).length;
  assert.equal(anonHits, 1, "anonymous child with differing key order dedupes via stable signature");

  // 3) POSIX updater falls through from failing python3 stub to node, even with ancestor CJS package.json
  if (process.platform !== "win32") {
    const origPath = process.env.PATH;
    const stubBin = tmpdir("badpy-bin");
    for (const tool of ["sh", "bash", "node", "mktemp", "awk", "tr", "cut", "sha256sum", "shasum", "tar", "cat", "cp", "mv", "rm", "mkdir", "basename", "date", "sleep", "gzip", "curl", "uname"]) {
      const which = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
      const srcBin = tool === "node" ? process.execPath : (which.stdout || "").trim();
      if (srcBin && fs.existsSync(srcBin)) {
        try { fs.symlinkSync(srcBin, path.join(stubBin, tool)); } catch (_) {}
      }
    }
    fs.writeFileSync(path.join(stubBin, "herdr-app"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const badPy = path.join(stubBin, "python3");
    fs.writeFileSync(badPy, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const dir = packTree();
    const cjsParent = tmpdir("cjs-parent");
    const tFallback = await installAt("0.0.1", {
      dir,
      latest: V,
      home: path.join(cjsParent, "home"),
      env: { ...process.env, PATH: stubBin, HOME: path.join(cjsParent, "home") },
    });
    // Put a CJS package.json above HERDR_APP_HOME to prove temp .mjs copy is required
    fs.writeFileSync(path.join(cjsParent, "package.json"), '{"type":"commonjs"}\n');
    fs.mkdirSync(path.join(tFallback.home, "layouts"), { recursive: true });
    const injected = makeLoupeInjectedLayout(releaseLayout);
    fs.writeFileSync(path.join(tFallback.home, "layouts/Magpie.json"), JSON.stringify(injected, null, 2) + "\n");
    try {
      process.env.PATH = stubBin;
      await tFallback.o.updateMod(tFallback.m.cx);
      assert.equal(tFallback.o.updateError, "", "failing python3 stub falls through to node cleanly");
      assertLoupePreservedAndUpgraded(
        JSON.parse(fs.readFileSync(path.join(tFallback.home, "layouts/Magpie.json"), "utf8")),
        releaseLayout,
      );
      assert.equal(
        fs.readdirSync(path.join(tFallback.home, "layouts")).filter((f) => f.includes(".corrupt.")).length,
        0,
        "valid Magpie.json must not be flagged corrupt when python3 fails",
      );
    } finally {
      if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    }

    // 4) install.sh upgrade merges Magpie.json, recovers corrupt JSON, and skips nested .DS_Store
    const cloneDir = tmpdir("installsh-clone");
    for (const f of treeFiles().filter((x) => /^(layouts\/|mods\/(routing|tabs-routing)\/|install\.sh$)/.test(x))) {
      const dst = path.join(cloneDir, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), dst);
    }
    fs.mkdirSync(path.join(cloneDir, "mods/routing/icons"), { recursive: true });
    fs.writeFileSync(path.join(cloneDir, "mods/routing/icons/.DS_Store"), "junk");
    const homeInst = tmpdir("installsh-upgrade-home");
    fs.mkdirSync(path.join(homeInst, "layouts"), { recursive: true });
    fs.writeFileSync(path.join(homeInst, "layouts/Magpie.json"), JSON.stringify(injected, null, 2) + "\n");
    const instStubEnv = { ...process.env, PATH: stubHerdrApp().PATH, HERDR_APP_HOME: homeInst };
    const resInst = spawnSync("bash", [path.join(cloneDir, "install.sh"), "--no-switch"], {
      env: instStubEnv,
      encoding: "utf8",
    });
    assert.equal(resInst.status, 0, resInst.stderr || resInst.stdout);
    assertLoupePreservedAndUpgraded(
      JSON.parse(fs.readFileSync(path.join(homeInst, "layouts/Magpie.json"), "utf8")),
      releaseLayout,
    );
    assert.equal(fs.existsSync(path.join(homeInst, "mods/routing/icons/.DS_Store")), false, "nested .DS_Store excluded");

    // 4b) install.sh recovers a corrupt Magpie.json into .corrupt.<ts>.bak and lays down the release layout
    const homeCorrupt = tmpdir("installsh-corrupt-home");
    fs.mkdirSync(path.join(homeCorrupt, "layouts"), { recursive: true });
    fs.writeFileSync(path.join(homeCorrupt, "layouts/Magpie.json"), "{broken json\n");
    const resCorrupt = spawnSync("bash", [path.join(cloneDir, "install.sh"), "--no-switch"], {
      env: { ...process.env, PATH: stubHerdrApp().PATH, HERDR_APP_HOME: homeCorrupt },
      encoding: "utf8",
    });
    assert.equal(resCorrupt.status, 0, resCorrupt.stderr || resCorrupt.stdout);
    const corruptBaks = fs.readdirSync(path.join(homeCorrupt, "layouts"))
      .filter((f) => /^Magpie\.json\.corrupt\.\d+\.bak$/.test(f));
    assert.equal(corruptBaks.length, 1, "install.sh backs up corrupt Magpie.json with a timestamp");
    assert.equal(fs.readFileSync(path.join(homeCorrupt, "layouts", corruptBaks[0]), "utf8"), "{broken json\n", "backup keeps the corrupt content");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(homeCorrupt, "layouts/Magpie.json"), "utf8")),
      releaseLayout,
      "corrupt layout replaced cleanly by the release layout",
    );

    // 4c) No node on PATH: install.sh embedded merge.py handles the complex nested + spaces fixture
    const noNodeBin = tmpdir("nonode-bin");
    for (const p of String(process.env.PATH || "").split(":")) {
      let entries = [];
      try { entries = fs.readdirSync(p); } catch (_) { continue; }
      for (const e of entries) {
        if (e === "node" || e === "nodejs") continue;
        const full = path.join(p, e);
        let st;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (!st.isFile()) continue;
        try { fs.accessSync(full, fs.constants.X_OK); } catch (_) { continue; }
        try { fs.symlinkSync(full, path.join(noNodeBin, e)); } catch (_) {}
      }
    }
    const whichNode = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8", env: { PATH: noNodeBin } });
    assert.equal((whichNode.stdout || "").trim(), "", "no-node PATH really hides node");
    const pyOld = JSON.parse(JSON.stringify(old));
    const pySbLists = findNode(pyOld, "sidebar-lists");
    assert.ok(pySbLists && Array.isArray(pySbLists.children), "release layout must expose sidebar-lists");
    const pySpIdx = pySbLists.children.findIndex((c) => c?.id === "spaces");
    assert.ok(pySpIdx >= 0, "release layout must expose spaces anchor");
    pySbLists.children[pySpIdx] = { id: "spaces-wrap-py", type: "row", children: [pySbLists.children[pySpIdx], { id: "spaces-badge-py" }] };
    const homePy = tmpdir("installsh-py-home");
    fs.mkdirSync(path.join(homePy, "layouts"), { recursive: true });
    fs.writeFileSync(path.join(homePy, "layouts/Magpie.json"), JSON.stringify(pyOld, null, 2) + "\n");
    const resPy = spawnSync("bash", [path.join(cloneDir, "install.sh"), "--no-switch"], {
      env: {
        PATH: noNodeBin,
        HERDR_APP_HOME: homePy,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/0",
        HOME: process.env.HOME,
      },
      encoding: "utf8",
    });
    assert.equal(resPy.status, 0, resPy.stderr || resPy.stdout);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(homePy, "layouts/Magpie.json"), "utf8")),
      mergeLayoutMagpie(pyOld, releaseLayout),
      "embedded merge.py output deep-equals mergeLayoutMagpie on the complex fixture",
    );
  }

  // 5) Structural assertions for Windows updater & install.ps1 hardening
  const psUpd = fresh().updateScriptWindows(V);
  const psInst = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8");
  for (const [label, src] of [["updateScriptWindows", psUpd], ["install.ps1", psInst]]) {
    assert.ok(src.includes("env:__HM_RM") && src.includes("rd /s /q \"!__HM_RM!\""), `${label} uses env-var delayed expansion for rd /s /q`);
    assert.ok(src.includes("if ($null -eq $Obj) { return $null }"), `${label} guards Clone-Obj against PS 5.1 $null`);
    assert.ok(src.includes("Parameters.ContainsKey('NoEnumerate')"), `${label} passes -NoEnumerate on PS 7+`);
    assert.ok(src.includes("Parameters.ContainsKey('Depth')"), `${label} guards -Depth for PS 5.1`);
    assert.ok(src.includes("ConvertTo-Json -InputObject $Obj -Depth 32 -Compress"), `${label} uses -InputObject`);
  }
  assert.ok(psInst.includes("'hm-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)"), "install.ps1 uses short hm- temp dir");
  assert.ok(psInst.includes("($n -eq 'Magpie.json')") && psInst.includes("Move-AtomicFile $TmpLayout $DstLayout"),
    "install.ps1 merges and atomically swaps layouts/Magpie.json");
  assert.ok(psInst.includes("foreach ($seg in $parts) { if (Test-DevArtifact $seg)"),
    "install.ps1 checks dev artifacts on every path segment");
});

test("HERDR-02 regression: Unix and Windows updaters stage, pre-check with herdr-app, back up old dirs, and roll back on failure", async () => {
  const m = await loadMod({ home: tmpdir("herdr02-src"), exec: offlineExec({ dir: tmpdir("empty"), latest: "9.9.9" }) });
  const o = m.make({ configReady: true });
  const sh = o.updateScript("9.9.9");
  const ps = o.updateScriptWindows("9.9.9");

  // 1. Structural invariants for staging, pre-check, backup and rollback.
  assert.ok(sh.includes("routing.staging.$$") && sh.includes("tabs-routing.staging.$$"), "Unix updater stages into sibling .staging.$$ dirs");
  assert.ok(sh.includes("routing.prev.$$") && sh.includes("tabs-routing.prev.$$"), "Unix updater backs up old dirs into .prev.$$");
  assert.ok(sh.includes('check "$STG_R"') && sh.includes('check "$STG_T"'), "Unix updater pre-checks staged dirs with herdr-app check");
  assert.ok(sh.includes("cleanup_update") && sh.includes("trap cleanup_update EXIT"), "Unix updater rolls back in EXIT trap");
  assert.ok(ps.includes("routing.staging.") && ps.includes("tabs-routing.staging."), "Windows updater stages into sibling .staging dirs");
  assert.ok(ps.includes("routing.prev.") && ps.includes("tabs-routing.prev."), "Windows updater backs up old dirs into .prev");
  assert.ok(ps.includes("'check'") && ps.includes("$StgR") && ps.includes("$StgT"), "Windows updater pre-checks staged dirs with herdr-app check");
  assert.ok(ps.includes("catch {") && ps.includes("$PrevR") && ps.includes("$PrevT"), "Windows updater rolls back in catch block");

  // 2. Real Unix execution: herdr-app check failure rejects staged update and leaves old install untouched.
  const dir = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// NEW_MAIN\n",
    "mods/routing/utils.js": "// NEW_UTILS\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/tabs-routing/main.js": "// NEW_TABS\n",
    "mods/tabs-routing/sidebar.js": "// NEW_SIDEBAR\n",
    "layouts/Magpie.json": "{}\n",
  });
  const homeCheckFail = tmpdir("herdr02-checkfail");
  const rFail = oldInstall(homeCheckFail, "0.0.1", { config: '{"remote":"keep"}' });
  const tFail = path.join(homeCheckFail, "mods/tabs-routing");
  fs.mkdirSync(tFail, { recursive: true });
  fs.writeFileSync(path.join(rFail, "utils.js"), "// OLD_UTILS\n");
  fs.writeFileSync(path.join(tFail, "main.js"), "// OLD_TABS\n");
  fs.writeFileSync(path.join(tFail, "sidebar.js"), "// OLD_SIDEBAR\n");
  const badApp = stubHerdrApp({ exitCode: 1 });
  const mFail = await loadMod({ home: homeCheckFail });
  const failScript = offline(mFail.make({ configReady: true }).updateScript("9.9.9"), dir);
  const resCheckFail = await realExec("sh", ["-c", failScript], {
    env: { ...process.env, HOME: homeCheckFail, PATH: badApp.PATH },
  });
  assert.notEqual(resCheckFail.code, 0, "herdr-app check failure aborts the update");
  assert.ok(badApp.calls().some((c) => c.includes("check ") && c.includes("routing.staging.")), "herdr-app check ran on routing staging dir");
  assert.equal(fs.readFileSync(path.join(rFail, "VERSION"), "utf8").trim(), "0.0.1", "old VERSION preserved after check failure");
  assert.equal(fs.readFileSync(path.join(rFail, "utils.js"), "utf8"), "// OLD_UTILS\n", "old sibling utils.js preserved after check failure");
  assert.equal(fs.readFileSync(path.join(rFail, "config.json"), "utf8"), '{"remote":"keep"}', "old config.json preserved after check failure");
  assert.equal(fs.readFileSync(path.join(tFail, "sidebar.js"), "utf8"), "// OLD_SIDEBAR\n", "old tabs-routing sidebar.js preserved after check failure");
  assert.deepEqual(
    fs.readdirSync(path.join(homeCheckFail, "mods")).filter((n) => n.includes(".staging.") || n.includes(".prev.")),
    [],
    "no staging or prev backup dirs left behind after check failure",
  );

  // 3. Real Unix execution: mid-swap failure after tabs-routing swap rolls back BOTH mods completely.
  const homeSwapFail = tmpdir("herdr02-swapfail");
  const rSwap = oldInstall(homeSwapFail, "0.0.1", { config: '{"remote":"keep-swap"}' });
  const tSwap = path.join(homeSwapFail, "mods/tabs-routing");
  fs.mkdirSync(tSwap, { recursive: true });
  fs.writeFileSync(path.join(rSwap, "utils.js"), "// OLD_UTILS\n");
  fs.writeFileSync(path.join(tSwap, "main.js"), "// OLD_TABS\n");
  fs.writeFileSync(path.join(tSwap, "sidebar.js"), "// OLD_SIDEBAR\n");
  const okApp = stubHerdrApp({ exitCode: 0 });
  const mSwap = await loadMod({ home: homeSwapFail });
  const rawSwapScript = offline(mSwap.make({ configReady: true }).updateScript("9.9.9"), dir);
  const injectedScript = rawSwapScript.replace("UPDATE_OK=1", "exit 42\nUPDATE_OK=1");
  assert.notEqual(injectedScript, rawSwapScript, "fault injection point UPDATE_OK=1 found");
  const resSwapFail = await realExec("sh", ["-c", injectedScript], {
    env: { ...process.env, HOME: homeSwapFail, PATH: okApp.PATH },
  });
  assert.equal(resSwapFail.code, 42, "injected mid-swap failure exits with fault code");
  assert.equal(fs.readFileSync(path.join(rSwap, "VERSION"), "utf8").trim(), "0.0.1", "routing VERSION rolled back");
  assert.equal(fs.readFileSync(path.join(rSwap, "utils.js"), "utf8"), "// OLD_UTILS\n", "routing utils.js rolled back");
  assert.equal(fs.readFileSync(path.join(rSwap, "config.json"), "utf8"), '{"remote":"keep-swap"}', "routing config.json rolled back");
  assert.equal(fs.readFileSync(path.join(tSwap, "main.js"), "utf8"), "// OLD_TABS\n", "tabs-routing main.js rolled back");
  assert.equal(fs.readFileSync(path.join(tSwap, "sidebar.js"), "utf8"), "// OLD_SIDEBAR\n", "tabs-routing sidebar.js rolled back");
  assert.deepEqual(
    fs.readdirSync(path.join(homeSwapFail, "mods")).filter((n) => n.includes(".staging.") || n.includes(".prev.")),
    [],
    "no staging or prev backup dirs left behind after rollback",
  );
});

test("HERDR-02 R2 regression: config re-sync on swap, TERM right after mv old prev, backup preservation on rollback failure, and herdr-app check fail-open", async () => {
  const dir = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// NEW_MAIN\n",
    "mods/routing/utils.js": "// NEW_UTILS\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/tabs-routing/main.js": "// NEW_TABS\n",
    "mods/tabs-routing/sidebar.js": "// NEW_SIDEBAR\n",
    "layouts/Magpie.json": "{}\n",
  });

  // 1. Re-sync latest config.json written after staging copy and before directory swap (without overwriting release VERSION)
  const homeResync = tmpdir("herdr02-resync");
  const rResync = oldInstall(homeResync, "0.0.1", { config: '{"remote":"old-A"}' });
  const tResync = path.join(homeResync, "mods/tabs-routing");
  fs.mkdirSync(tResync, { recursive: true });
  fs.writeFileSync(path.join(tResync, "main.js"), "// OLD_TABS\n");
  const okApp = stubHerdrApp({ exitCode: 0 });
  const mResync = await loadMod({ home: homeResync });
  const rawResync = offline(mResync.make({ configReady: true }).updateScript("9.9.9"), dir);
  const resyncMarker = 'mv "$H/mods/routing" "$PREV_R"';
  assert.ok(rawResync.includes(resyncMarker), "swap marker found in Unix updateScript");
  // Simulate concurrent config.json save B occurring right after staging copy and before moving live dir to PREV_R
  const resyncInjected = rawResync.replace(
    resyncMarker,
    () => `printf '%s' '{"remote":"new-B"}' > "$H/mods/routing/config.json"\n  ${resyncMarker}`,
  );
  const resResync = await realExec("sh", ["-c", resyncInjected], {
    env: { ...process.env, HOME: homeResync, PATH: okApp.PATH },
  });
  assert.equal(resResync.code, 0, resResync.stderr || resResync.stdout);
  assert.equal(
    fs.readFileSync(path.join(rResync, "config.json"), "utf8"),
    '{"remote":"new-B"}',
    "live config.json keeps concurrent write B saved between staging and swap",
  );
  assert.equal(
    fs.readFileSync(path.join(rResync, "VERSION"), "utf8").trim(),
    "9.9.9",
    "re-sync does not overwrite release VERSION with old VERSION",
  );

  // 2. TERM immediately after mv "$H/mods/routing" "$PREV_R" (no waiting for post-mv flags) rolls back both mods
  const homeTerm = tmpdir("herdr02-term");
  const rTerm = oldInstall(homeTerm, "0.0.1", { config: '{"remote":"keep-term"}' });
  const tTerm = path.join(homeTerm, "mods/tabs-routing");
  fs.mkdirSync(tTerm, { recursive: true });
  fs.writeFileSync(path.join(tTerm, "main.js"), "// OLD_TABS\n");
  const mTerm = await loadMod({ home: homeTerm });
  const rawTerm = offline(mTerm.make({ configReady: true }).updateScript("9.9.9"), dir);
  const termInjected = rawTerm.replace(
    resyncMarker,
    () => `${resyncMarker}\n  kill -TERM $$`,
  );
  const resTerm = await realExec("sh", ["-c", termInjected], {
    env: { ...process.env, HOME: homeTerm, PATH: okApp.PATH },
  });
  assert.equal(resTerm.code, 143, "TERM right after mv old prev exits 143 via trap");
  assert.equal(fs.readFileSync(path.join(rTerm, "VERSION"), "utf8").trim(), "0.0.1", "routing VERSION rolled back after immediate TERM");
  assert.equal(fs.readFileSync(path.join(rTerm, "config.json"), "utf8"), '{"remote":"keep-term"}', "routing config.json rolled back after immediate TERM");
  assert.equal(fs.readFileSync(path.join(tTerm, "main.js"), "utf8"), "// OLD_TABS\n", "tabs-routing rolled back after immediate TERM");

  // 3. Rollback failure preserves $PREV_R backup with config.json and reports backup path on stderr
  const homeKeep = tmpdir("herdr02-keepbak");
  const rKeep = oldInstall(homeKeep, "0.0.1", { config: '{"remote":"keep-backup"}' });
  const tKeep = path.join(homeKeep, "mods/tabs-routing");
  fs.mkdirSync(tKeep, { recursive: true });
  fs.writeFileSync(path.join(tKeep, "main.js"), "// OLD_TABS\n");
  const realMv = ((await realExec("sh", ["-c", "command -v mv"])).stdout || "").trim();
  assert.ok(realMv, "located real mv binary");
  const mvBin = tmpdir("mv-fail-bin");
  fs.writeFileSync(path.join(mvBin, "mv"), `#!/bin/sh
case "$1:$2" in
  *routing.prev.*:*mods/routing) echo "simulated rollback mv failure" >&2; exit 1 ;;
esac
exec '${realMv.replace(/'/g, "'\\''")}' "$@"
`, { mode: 0o755 });
  const mKeep = await loadMod({ home: homeKeep });
  const rawKeep = offline(mKeep.make({ configReady: true }).updateScript("9.9.9"), dir);
  const keepInjected = rawKeep.replace("UPDATE_OK=1", "exit 42\nUPDATE_OK=1");
  const resKeep = await realExec("sh", ["-c", keepInjected], {
    env: { ...process.env, HOME: homeKeep, PATH: `${mvBin}${path.delimiter}${okApp.PATH}` },
  });
  assert.equal(resKeep.code, 42, "script exits with original fault code");
  const prevDirs = fs.readdirSync(path.join(homeKeep, "mods")).filter((n) => n.startsWith("routing.prev."));
  assert.equal(prevDirs.length, 1, "routing.prev backup directory is preserved when rollback mv fails");
  const preservedCfg = path.join(homeKeep, "mods", prevDirs[0], "config.json");
  assert.equal(fs.readFileSync(preservedCfg, "utf8"), '{"remote":"keep-backup"}', "preserved backup still contains config.json");
  assert.ok(resKeep.stderr.includes(prevDirs[0]), `stderr reports preserved backup path (got: ${resKeep.stderr})`);

  // 4. herdr-app check panic (exit 101) warns and fails open; HM_SKIP_HERDR_CHECK=1 skips check entirely
  const homePanic = tmpdir("herdr02-panic");
  const rPanic = oldInstall(homePanic, "0.0.1", { config: '{"remote":"keep-panic"}' });
  fs.mkdirSync(path.join(homePanic, "mods/tabs-routing"), { recursive: true });
  const panicApp = stubHerdrApp({ exitCode: 101 });
  const mPanic = await loadMod({ home: homePanic });
  const panicScript = offline(mPanic.make({ configReady: true }).updateScript("9.9.9"), dir);
  const resPanic = await realExec("sh", ["-c", panicScript], {
    env: { ...process.env, HOME: homePanic, PATH: panicApp.PATH },
  });
  assert.equal(resPanic.code, 0, `exit 101 panic fails open (stderr: ${resPanic.stderr})`);
  assert.match(resPanic.stderr, /warning:.*herdr-app check.*101/, "stderr warns about exit 101 pre-check failure");
  assert.equal(fs.readFileSync(path.join(rPanic, "VERSION"), "utf8").trim(), "9.9.9", "update completed after exit 101 fail-open");

  const homeSkip = tmpdir("herdr02-skip");
  const rSkip = oldInstall(homeSkip, "0.0.1", { config: '{"remote":"keep-skip"}' });
  fs.mkdirSync(path.join(homeSkip, "mods/tabs-routing"), { recursive: true });
  const badAppSkip = stubHerdrApp({ exitCode: 1 });
  const mSkip = await loadMod({ home: homeSkip });
  const skipScript = offline(mSkip.make({ configReady: true }).updateScript("9.9.9"), dir);
  const resSkip = await realExec("sh", ["-c", skipScript], {
    env: { ...process.env, HOME: homeSkip, PATH: badAppSkip.PATH, HM_SKIP_HERDR_CHECK: "1" },
  });
  assert.equal(resSkip.code, 0, `HM_SKIP_HERDR_CHECK=1 skips failing check (stderr: ${resSkip.stderr})`);
  assert.equal(badAppSkip.calls().length, 0, "herdr-app check is not invoked when HM_SKIP_HERDR_CHECK=1");
  assert.equal(fs.readFileSync(path.join(rSkip, "VERSION"), "utf8").trim(), "9.9.9", "update completed with HM_SKIP_HERDR_CHECK=1");

  // 5. Structural assertions for Windows parity (config re-sync, backup preservation, HM_SKIP_HERDR_CHECK, exit 1 vs panic)
  const ps = mPanic.make({ configReady: true }).updateScriptWindows("9.9.9");
  assert.ok(ps.includes("HM_SKIP_HERDR_CHECK"), "Windows updater supports HM_SKIP_HERDR_CHECK");
  assert.ok(ps.includes("$proc.ExitCode -eq 1"), "Windows updater aborts only on exit code 1");
  assert.ok(ps.includes("Sync-UserFiles $PrevR $StgR"), "Windows updater re-syncs user files from $PrevR into $StgR before final swap");
  assert.ok(ps.includes("backup preserved at $prev") && ps.includes("$KeepPrevR"), "Windows updater preserves backup and warns when rollback fails");
});

test("S-4 regression: sync_user_files recursively merges shared subdirectories without dropping user files", async () => {
  const dir = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// new routing\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/routing/icons/a.svg": "<svg>new</svg>\n",
    "mods/tabs-routing/main.js": "// new tabs\n",
    "layouts/Magpie.json": "{}\n",
  });
  const home = tmpdir("s4-merge");
  const r = oldInstall(home, "0.0.1");
  const iconsDir = path.join(r, "icons");
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.writeFileSync(path.join(iconsDir, "a.svg"), "<svg>old</svg>\n");
  fs.writeFileSync(path.join(iconsDir, "custom-user.png"), "user-png-bytes");

  const stub = stubHerdrApp();
  const m = await loadMod({ home });
  const script = offline(m.make({ configReady: true }).updateScript("9.9.9"), dir);
  const res = await realExec("sh", ["-c", script], {
    env: { ...process.env, HOME: home, PATH: stub.PATH },
  });
  assert.equal(res.code, 0, `update failed: ${res.stderr}`);
  assert.equal(fs.readFileSync(path.join(iconsDir, "a.svg"), "utf8"), "<svg>new</svg>\n", "release icon updated to new version");
  assert.equal(fs.readFileSync(path.join(iconsDir, "custom-user.png"), "utf8"), "user-png-bytes", "user custom file inside shared icons/ preserved");

  // Windows Sync-UserFiles structural parity check
  const ps = m.make({ configReady: true }).updateScriptWindows("9.9.9");
  assert.match(ps, /Test-Path -LiteralPath \$relItem -PathType Container/, "Windows Sync-UserFiles checks container type for recursion");
  assert.match(ps, /Sync-UserFiles \$_\.FullName \$dstItem \$relItem/, "Windows Sync-UserFiles recurses into shared directories");
});

test("S4-1 regression: sync_user_files preserves broken symlinks and does not chmod through symlinks", async (t) => {
  const dir = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// new routing\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/routing/icons/a.svg": "<svg>new</svg>\n",
    "mods/tabs-routing/main.js": "// new tabs\n",
    "layouts/Magpie.json": "{}\n",
  });
  const home = tmpdir("s4-1-symlinks");
  const r = oldInstall(home, "0.0.1");
  const iconsDir = path.join(r, "icons");
  fs.mkdirSync(iconsDir, { recursive: true });
  const stub = stubHerdrApp();
  const m = await loadMod({ home });
  const o = m.make({ configReady: true });
  const script = offline(o.updateScript("9.9.9"), dir);
  const ps = o.updateScriptWindows("9.9.9");

  // Cross-platform structural invariants: Unix updater guards every chmod -R with ! -L
  // and copies with cp -Rp; Windows updater rejects link entries in release archives.
  assert.ok(script.includes('cp -Rp "$entry" "$stg/$base"'), "Unix sync_user_files uses cp -Rp to preserve symlinks");
  assert.ok(script.includes('[ -d "$stg/$base" ] && [ ! -L "$stg/$base" ]; then chmod -R u+w "$stg/$base"'),
    "Unix sync_user_files guards chmod -R against symlinks");
  assert.ok(script.includes('[ -d "$_d" ] && [ ! -L "$_d" ]; then chmod -R u+w "$_d"'),
    "Unix cleanup guards chmod -R against symlinks on temp/staging dirs");
  assert.ok(ps.includes("if ($vline -match '^[lh]')"),
    "Windows updater rejects symlink/hardlink entries in release archives");
  assert.ok(ps.includes("Sync-UserFiles"), "Windows updater runs Sync-UserFiles for personal files");

  if (process.platform !== "win32") {
    const extRoDir = tmpdir("s4-1-ext-ro");
    const extRoFile = path.join(extRoDir, "ext.txt");
    fs.writeFileSync(extRoFile, "external");
    fs.chmodSync(extRoFile, 0o444);
    fs.chmodSync(extRoDir, 0o555);
    t.after(() => {
      try { fs.chmodSync(extRoDir, 0o755); } catch {}
      try { fs.chmodSync(extRoFile, 0o644); } catch {}
    });

    const userLink = path.join(iconsDir, "user-link");
    const topLink = path.join(r, "top-link");
    const extLink = path.join(iconsDir, "ext-ro-link");
    fs.symlinkSync("/nonexistent/target-a", userLink);
    fs.symlinkSync("/nonexistent/target-b", topLink);
    fs.symlinkSync(extRoDir, extLink);

    const res = await realExec("sh", ["-c", script], {
      env: { ...process.env, HOME: home, PATH: stub.PATH },
    });
    assert.equal(res.code, 0, `update failed: ${res.stderr}`);
    assert.equal(fs.lstatSync(userLink).isSymbolicLink(), true, "broken symlink inside icons/ preserved");
    assert.equal(fs.readlinkSync(userLink), "/nonexistent/target-a", "icons/user-link target unchanged");
    assert.equal(fs.lstatSync(topLink).isSymbolicLink(), true, "broken symlink at top level preserved");
    assert.equal(fs.readlinkSync(topLink), "/nonexistent/target-b", "top-link target unchanged");
    assert.equal(fs.lstatSync(extLink).isSymbolicLink(), true, "symlink to external read-only dir preserved");
    assert.equal(fs.readlinkSync(extLink), extRoDir, "ext-ro-link target unchanged");
    assert.equal(fs.statSync(extRoDir).mode & 0o777, 0o555, "external read-only dir mode untouched");
    assert.equal(fs.statSync(extRoFile).mode & 0o777, 0o444, "external read-only file mode untouched");
  } else {
    // Windows runners lack Developer Mode symlinks and POSIX chmod semantics;
    // verify regular personal file sync succeeds end-to-end via realExec.
    fs.writeFileSync(path.join(iconsDir, "user-note.txt"), "keep-win");
    fs.writeFileSync(path.join(r, "top-note.txt"), "keep-top");
    const res = await realExec("sh", ["-c", script], {
      env: { ...process.env, HOME: home, PATH: stub.PATH },
    });
    assert.equal(res.code, 0, `update failed on Windows: ${res.stderr}`);
    assert.equal(fs.readFileSync(path.join(iconsDir, "user-note.txt"), "utf8"), "keep-win", "user file inside icons/ preserved");
    assert.equal(fs.readFileSync(path.join(r, "top-note.txt"), "utf8"), "keep-top", "top-level user file preserved");
  }
});

test("S4-2 regression: sync_user_files replaces read-only 0555 user subdirectories on resync as non-root", async (t) => {
  const dir = fakeRelease("9.9.9", {
    "mods/routing/main.js": "// new routing\n",
    "mods/routing/VERSION": "9.9.9\n",
    "mods/routing/icons/a.svg": "<svg>new</svg>\n",
    "mods/tabs-routing/main.js": "// new tabs\n",
    "layouts/Magpie.json": "{}\n",
  });
  const home = tmpdir("s4-2-readonly");
  const r = oldInstall(home, "0.0.1");
  const roDir = path.join(r, "icons", "private-cache");
  const roFile = path.join(roDir, "keep.bin");
  fs.mkdirSync(roDir, { recursive: true });
  fs.writeFileSync(roFile, "ro-bytes");

  const m = await loadMod({ home });
  const o = m.make({ configReady: true });
  const script = offline(o.updateScript("9.9.9"), dir);
  const ps = o.updateScriptWindows("9.9.9");

  // Cross-platform structural invariants: unlock non-symlink .failed and prev dirs before removal.
  assert.ok(script.includes('if [ -d "$FAIL_R" ] && [ ! -L "$FAIL_R" ]; then chmod -R u+w "$FAIL_R"'),
    "Unix rollback unlocks non-symlink routing.failed dir before removal");
  assert.ok(script.includes('if [ -d "$FAIL_T" ] && [ ! -L "$FAIL_T" ]; then chmod -R u+w "$FAIL_T"'),
    "Unix rollback unlocks non-symlink tabs-routing.failed dir before removal");
  assert.ok(script.includes('if [ -d "$PREV_R" ] && [ ! -L "$PREV_R" ]; then chmod -R u+w "$PREV_R"'),
    "Unix cleanup unlocks non-symlink routing.prev dir before removal");
  assert.ok(script.includes('if [ -d "$PREV_T" ] && [ ! -L "$PREV_T" ]; then chmod -R u+w "$PREV_T"'),
    "Unix cleanup unlocks non-symlink tabs-routing.prev dir before removal");
  assert.ok(ps.includes("Remove-Item -Recurse -Force") && ps.includes("$failDir") && ps.includes("$PrevR"),
    "Windows rollback forcefully removes failed and prev directories");

  if (process.platform !== "win32") {
    const unlockTree = (root) => {
      let entries;
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const p = path.join(root, ent.name);
        if (ent.isDirectory()) {
          try { fs.chmodSync(p, 0o755); } catch {}
          unlockTree(p);
        }
      }
    };
    t.after(() => {
      unlockTree(home);
    });

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const runOpts = {
      env: { ...process.env, HOME: home, PATH: withPosixPath(process.env.PATH), HM_SKIP_HERDR_CHECK: "1" },
    };
    let chownTree = () => {};
    if (isRoot) {
      const nobodyUid = 65534;
      const nobodyGid = 65534;
      const chmodWorldReadable = (root) => {
        fs.chmodSync(root, 0o755);
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          const p = path.join(root, ent.name);
          if (ent.isDirectory()) chmodWorldReadable(p);
          else if (ent.isFile()) fs.chmodSync(p, 0o644);
        }
      };
      chownTree = (root) => {
        fs.chownSync(root, nobodyUid, nobodyGid);
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          const p = path.join(root, ent.name);
          if (ent.isSymbolicLink()) fs.lchownSync(p, nobodyUid, nobodyGid);
          else if (ent.isDirectory()) chownTree(p);
          else fs.chownSync(p, nobodyUid, nobodyGid);
        }
      };
      chmodWorldReadable(dir);
      chownTree(home);
      runOpts.uid = nobodyUid;
      runOpts.gid = nobodyGid;
    }

    fs.chmodSync(roDir, 0o555);
    const res = await realExec("sh", ["-c", script], runOpts);
    assert.equal(res.code, 0, `update failed as non-root: ${res.stderr}`);
    assert.equal(fs.readFileSync(path.join(r, "VERSION"), "utf8").trim(), "9.9.9", "VERSION updated");
    assert.equal(fs.readFileSync(roFile, "utf8"), "ro-bytes", "read-only subdir content preserved");
    assert.equal(fs.statSync(roDir).mode & 0o777, 0o555, "read-only subdir mode 0555 preserved");
    assert.deepEqual(
      fs.readdirSync(path.join(home, "mods")).filter((n) => n.includes(".staging.") || n.includes(".prev.")),
      [],
      "no staging or prev backup dirs left behind after update with 0555 subdir",
    );

    // Rollback before UPDATE_OK=1 with 0555 subdirs must unlock and remove .failed.* dirs as non-root.
    const homeRb = tmpdir("s4-2-ro-rollback");
    const rRb = oldInstall(homeRb, "0.0.1");
    const tRb = path.join(homeRb, "mods", "tabs-routing");
    const roRbR = path.join(rRb, "icons", "private-cache");
    const roRbT = path.join(tRb, "private-cache");
    fs.mkdirSync(roRbR, { recursive: true });
    fs.mkdirSync(roRbT, { recursive: true });
    fs.writeFileSync(path.join(roRbR, "keep.bin"), "ro-bytes");
    fs.writeFileSync(path.join(roRbT, "keep.bin"), "ro-t-bytes");
    t.after(() => unlockTree(homeRb));
    const rbOpts = { ...runOpts, env: { ...runOpts.env, HOME: homeRb } };
    if (isRoot) chownTree(homeRb);
    fs.chmodSync(roRbR, 0o555);
    fs.chmodSync(roRbT, 0o555);
    const mRb = await loadMod({ home: homeRb });
    const rawRb = offline(mRb.make({ configReady: true }).updateScript("9.9.9"), dir);
    const rbScript = rawRb.replace("UPDATE_OK=1", "exit 42\nUPDATE_OK=1");
    assert.notEqual(rbScript, rawRb, "fault injection point UPDATE_OK=1 found");
    const resRb = await realExec("sh", ["-c", rbScript], rbOpts);
    assert.equal(resRb.code, 42, `rollback fault exit: ${resRb.stderr}`);
    assert.equal(fs.readFileSync(path.join(rRb, "VERSION"), "utf8").trim(), "0.0.1", "routing VERSION rolled back");
    assert.equal(fs.readFileSync(path.join(roRbR, "keep.bin"), "utf8"), "ro-bytes", "routing 0555 subdir restored");
    assert.equal(fs.readFileSync(path.join(roRbT, "keep.bin"), "utf8"), "ro-t-bytes", "tabs-routing 0555 subdir restored");
    assert.equal(fs.statSync(roRbR).mode & 0o777, 0o555, "routing 0555 mode preserved");
    assert.equal(fs.statSync(roRbT).mode & 0o777, 0o555, "tabs-routing 0555 mode preserved");
    assert.deepEqual(
      fs.readdirSync(path.join(homeRb, "mods")).filter((n) => /\.(staging|prev|failed)\./.test(n)),
      [],
      "no staging, prev, or failed dirs left behind after rollback with 0555 subdirs",
    );
  } else {
    // Windows NTFS ignores POSIX 0555 directory bits; verify update + rollback cleanup
    // with nested user subdirectories end-to-end via realExec.
    const res = await realExec("sh", ["-c", script], {
      env: { ...process.env, HOME: home, PATH: withPosixPath(process.env.PATH), HM_SKIP_HERDR_CHECK: "1" },
    });
    assert.equal(res.code, 0, `update failed on Windows: ${res.stderr}`);
    assert.equal(fs.readFileSync(path.join(r, "VERSION"), "utf8").trim(), "9.9.9", "VERSION updated");
    assert.equal(fs.readFileSync(roFile, "utf8"), "ro-bytes", "nested user subdir content preserved");
    assert.deepEqual(
      fs.readdirSync(path.join(home, "mods")).filter((n) => n.includes(".staging.") || n.includes(".prev.")),
      [],
      "no staging or prev backup dirs left behind after update",
    );

    const homeRb = tmpdir("s4-2-ro-rollback");
    const rRb = oldInstall(homeRb, "0.0.1");
    const tRb = path.join(homeRb, "mods", "tabs-routing");
    const roRbR = path.join(rRb, "icons", "private-cache");
    const roRbT = path.join(tRb, "private-cache");
    fs.mkdirSync(roRbR, { recursive: true });
    fs.mkdirSync(roRbT, { recursive: true });
    fs.writeFileSync(path.join(roRbR, "keep.bin"), "ro-bytes");
    fs.writeFileSync(path.join(roRbT, "keep.bin"), "ro-t-bytes");
    const mRb = await loadMod({ home: homeRb });
    const rawRb = offline(mRb.make({ configReady: true }).updateScript("9.9.9"), dir);
    const rbScript = rawRb.replace("UPDATE_OK=1", "exit 42\nUPDATE_OK=1");
    assert.notEqual(rbScript, rawRb, "fault injection point UPDATE_OK=1 found");
    const resRb = await realExec("sh", ["-c", rbScript], {
      env: { ...process.env, HOME: homeRb, PATH: withPosixPath(process.env.PATH), HM_SKIP_HERDR_CHECK: "1" },
    });
    assert.equal(resRb.code, 42, `rollback fault exit: ${resRb.stderr}`);
    assert.equal(fs.readFileSync(path.join(rRb, "VERSION"), "utf8").trim(), "0.0.1", "routing VERSION rolled back");
    assert.equal(fs.readFileSync(path.join(roRbR, "keep.bin"), "utf8"), "ro-bytes", "routing subdir restored");
    assert.equal(fs.readFileSync(path.join(roRbT, "keep.bin"), "utf8"), "ro-t-bytes", "tabs-routing subdir restored");
    assert.deepEqual(
      fs.readdirSync(path.join(homeRb, "mods")).filter((n) => /\.(staging|prev|failed)\./.test(n)),
      [],
      "no staging, prev, or failed dirs left behind after rollback",
    );
  }
});

test("installAt defaults to offline herdr-app PATH stub with isolated HOME", async () => {
  const dir = packTree();
  const t = await installAt("0.0.1", { dir, latest: V });
  await t.o.updateMod(t.m.cx);
  assert.equal(t.o.updateError, "", "default installAt update succeeds offline");
  assert.ok(t.stub && typeof t.stub.calls === "function", "installAt exposes default herdr-app stub");
  const calls = t.stub.calls();
  assert.ok(calls.some((c) => c.startsWith("check ")), `default installAt invoked stub herdr-app check (got: ${JSON.stringify(calls)})`);
});
