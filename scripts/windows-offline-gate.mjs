// Windows-only runtime gate: no Internet, no real Herdr home, no skipped checks.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadMod, fakeRelease, offline, sha256, tmpdir, treeFiles, treeVersion, ROOT } from "../tests/harness.mjs";

assert.equal(process.platform, "win32", "run this gate on windows-latest");
const home = tmpdir("Windows Herdr home with spaces");
const scratch = tmpdir("Windows offline gate");
const extraDirs = [];
// Windows PowerShell 5.1 must build its own default module path: a PSModulePath
// inherited from the pwsh 7 runner hides built-in modules (Get-FileHash and
// friends stop resolving). Drop the key in every casing before spawning.
const env = Object.fromEntries(Object.entries({ ...process.env, HERDR_APP_HOME: home, HERDR_MAGPIE_NO_SWITCH: "1" })
  .filter(([key]) => key.toLowerCase() !== "psmodulepath"));
const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
function runPowershell(command, extraEnv = {}) {
  const merged = Object.fromEntries(Object.entries({ ...env, ...extraEnv })
    .filter(([key, val]) => key.toLowerCase() !== "psmodulepath" && val !== undefined));
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    { env: merged, encoding: "utf8", timeout: 120000, maxBuffer: 8 << 20 });
  assert.ifError(r.error);
  return r;
}
function powershell(command, extraEnv = {}) {
  const r = runPowershell(command, extraEnv);
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  assert.equal(r.status, 0, "PowerShell command succeeds");
}
function powershellFail(command, pattern, extraEnv = {}) {
  const r = runPowershell(
    `try { $global:LASTEXITCODE = 0; ${command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`,
    extraEnv,
  );
  assert.notEqual(r.status, 0, `expected PowerShell command to fail, got 0 (stdout: ${r.stdout})`);
  const flat = `${r.stdout || ""} ${r.stderr || ""}`.replace(/\s+/g, " ");
  if (pattern) assert.match(flat, pattern);
  return flat;
}
function parse(file) {
  powershell("$ErrorActionPreference = 'Stop'; $tokens = $null; $errors = $null; " +
    "[void][System.Management.Automation.Language.Parser]::ParseFile(" + quote(file) +
    ", [ref]$tokens, [ref]$errors); if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }");
}
function buildUstarTgz(entries) {
  const blocks = [];
  for (const { name, type = "0", mode = type === "5" ? 0o755 : 0o644, body = "", linkname = "" } of entries) {
    const data = Buffer.from(body, "utf8");
    const hdr = Buffer.alloc(512);
    hdr.write(name, 0, 100, "utf8");
    hdr.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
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
  return zlib.gzipSync(Buffer.concat(blocks));
}
function stageReleaseBase(ver, tgzBuf) {
  const baseDir = tmpdir("win-rel-base");
  extraDirs.push(baseDir);
  const dlDir = path.join(baseDir, "download", `v${ver}`);
  const name = `herdr-magpie-${ver}.tar.gz`;
  fs.mkdirSync(dlDir, { recursive: true });
  const tgzPath = path.join(dlDir, name);
  fs.writeFileSync(tgzPath, tgzBuf);
  const digest = crypto.createHash("sha256").update(tgzBuf).digest("hex");
  fs.writeFileSync(`${tgzPath}.sha256`, `${digest}  ${name}\n`);
  return { baseDir, dlDir, baseUrl: pathToFileURL(baseDir).href.replace(/\/+$/, "") };
}

const installedFiles = treeFiles().filter((f) => /^(layouts\/|mods\/(routing|tabs-routing)\/)/.test(f) && f !== "mods/routing/config.json");
assert.ok(installedFiles.includes("mods/routing/main.js") && installedFiles.includes("mods/tabs-routing/main.js"));
const installer = path.join(ROOT, "install.ps1");
parse(installer);
powershell("$ErrorActionPreference = 'Stop'; & " + quote(installer) + " --no-switch; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }");
for (const file of installedFiles) {
  const target = path.join(home, file);
  assert.ok(fs.existsSync(target), file + " installed");
  assert.equal(sha256(target), sha256(path.join(ROOT, file)), file + " installed byte-for-byte");
}
assert.equal(fs.readFileSync(path.join(home, "mods/routing/VERSION"), "utf8").trim(), treeVersion());
console.log("PASS: install.ps1 installs the complete local source into a spaced HERDR_APP_HOME");

// Seed personal files, obsolete modules and visibly old entry points before update.
const config = '{"mine":true,"remote":"synthetic-box"}';
fs.writeFileSync(path.join(home, "mods/routing/config.json"), config);
fs.writeFileSync(path.join(home, "mods/routing/notes.local"), "personal");
for (const mod of ["routing", "tabs-routing"]) {
  fs.writeFileSync(path.join(home, "mods", mod, "main.js"), "// old entry point\n");
  fs.writeFileSync(path.join(home, "mods", mod, "obsolete.js"), "// obsolete\n");
}
const version = "99.0.1";
const files = Object.fromEntries(installedFiles.map((f) => [f, fs.readFileSync(path.join(ROOT, f))]));
files["mods/routing/main.js"] = "// offline updated routing\n" + files["mods/routing/main.js"];
files["mods/tabs-routing/main.js"] = "// offline updated tabs\n" + files["mods/tabs-routing/main.js"];
files["mods/routing/VERSION"] = version + "\n";
files["mods/routing/config.json"] = '{"rogue":true}';
const release = fakeRelease(version, files);
const m = await loadMod({ home });
let mGuard = null;
try {
  // Only replace the release transport, exactly as the existing Unix harness
  // does. Checksums, unpacking, config exclusion and atomic replacements run
  // from the product's generated Windows updater, not a hand-written copy.
  const rawScript = m.make().updateScriptWindows(version);
  assert.ok(rawScript.includes("--proto =https"), "the pre-offline updater pins https transport");
  const script = offline(rawScript, release);
  assert.ok(script.includes("--proto =file") && !/https?:\/\//i.test(script), "the offline updater names no http(s) host at all");
  const updater = path.join(scratch, "generated updater.ps1");
  fs.writeFileSync(updater, script);
  parse(updater);
  powershell("$ErrorActionPreference = 'Stop'; & " + quote(updater) + "; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }");
  for (const file of installedFiles) {
    // updateScriptWindows merges Magpie.json as JSON and writes it back via PowerShell ConvertTo-Json (4-space indent), so bytes differ from the repo's 2-space file; compare semantically.
    if (file === "layouts/Magpie.json") {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, file), "utf8")), JSON.parse(Buffer.from(files[file]).toString("utf8")), file + " updated with semantically identical JSON");
    } else {
      assert.deepEqual(fs.readFileSync(path.join(home, file)), Buffer.from(files[file]), file + " updated byte-for-byte");
    }
  }
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/VERSION"), "utf8").trim(), version);
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/config.json"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(home, "mods/routing/notes.local"), "utf8"), "personal");
  for (const mod of ["routing", "tabs-routing"]) {
    assert.ok(!fs.existsSync(path.join(home, "mods", mod, "obsolete.js")), "obsolete module pruned");
    assert.ok(!fs.existsSync(path.join(home, "mods", mod, ".main.js.new")), "no staged entry left");
  }
  assert.ok(!fs.existsSync(path.join(home, "mods/routing/.VERSION.new")));
  console.log("PASS: generated Windows updater installs a local checksummed release, replaces both entries and VERSION, preserves personal files and cleans staging");

  // An older updater nested the whole icons tree under itself
  // (mods\routing\icons\icons) and blew past MAX_PATH; grow that nested tree
  // past the 260-character limit (via the \\?\ extended-path prefix, which is
  // the only way to create it on PS 5.1) so the self-heal really has to dig
  // a >260-char subtree out, then let the generated updater run again.
  let deepIcons = path.join(home, "mods", "routing", "icons", "icons");
  while (("\\\\?\\" + deepIcons).length <= 270) deepIcons = path.join(deepIcons, "icons");
  fs.mkdirSync("\\\\?\\" + deepIcons, { recursive: true });
  fs.writeFileSync("\\\\?\\" + path.join(deepIcons, "stale.svg"), "<svg/>");
  assert.ok(("\\\\?\\" + deepIcons).length > 270, "the nested tree really is past MAX_PATH");
  powershell("$ErrorActionPreference = 'Stop'; & " + quote(updater) + "; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }");
  assert.ok(!fs.existsSync(path.join(home, "mods/routing/icons/icons")), "the historical nested icons directory self-heals on the second update");
  assert.ok(fs.existsSync(path.join(home, "mods/routing/icons/flier-r-0.svg")), "the icons are laid down flat and intact");
  console.log("PASS: a second updateScriptWindows run self-heals the nested icons directory and re-lays the icons flat");

  // 1. Local clone dev-artifact filtering and missing-entry pre-check before touching $HerdrHome.
  const localClone = path.join(scratch, "local clone");
  fs.mkdirSync(localClone, { recursive: true });
  fs.copyFileSync(installer, path.join(localClone, "install.ps1"));
  for (const file of installedFiles) {
    const dst = path.join(localClone, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), dst);
  }
  const devArtifacts = [
    "layouts/.state/cache.json",
    "layouts/.DS_Store",
    "layouts/Magpie.json.bak",
    "mods/routing/gpui-kit.d.ts",
    "mods/routing/foo.bak",
    "mods/routing/crash.error",
    "mods/tabs-routing/herdr.d.ts",
    "mods/tabs-routing/bar.old-1",
    "mods/tabs-routing/baz.reset-1",
  ];
  for (const rel of devArtifacts) {
    const p = path.join(localClone, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "dev-artifact\n");
  }
  const cleanHome = tmpdir("Windows dev filter home");
  extraDirs.push(cleanHome);
  const cloneInstaller = path.join(localClone, "install.ps1");
  powershell("$ErrorActionPreference = 'Stop'; & " + quote(cloneInstaller) + " --no-switch; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    { HERDR_APP_HOME: cleanHome });
  assert.ok(fs.existsSync(path.join(cleanHome, "mods/routing/types.d.ts")), "tracked types.d.ts is installed");
  for (const rel of ["layouts/.state", "layouts/.DS_Store", "layouts/Magpie.json.bak",
    "mods/routing/gpui-kit.d.ts", "mods/routing/foo.bak", "mods/routing/crash.error",
    "mods/tabs-routing/herdr.d.ts", "mods/tabs-routing/bar.old-1", "mods/tabs-routing/baz.reset-1"]) {
    assert.ok(!fs.existsSync(path.join(cleanHome, rel)), rel + " excluded from install");
  }
  fs.writeFileSync(path.join(cleanHome, "mods/routing/main.js"), "// keep existing main\n");
  fs.writeFileSync(path.join(cleanHome, "mods/routing/config.json"), config);
  fs.rmSync(path.join(localClone, "mods/tabs-routing/main.js"));
  powershellFail("& " + quote(cloneInstaller) + " --no-switch", /missing from the files to install/, { HERDR_APP_HOME: cleanHome });
  assert.equal(fs.readFileSync(path.join(cleanHome, "mods/routing/main.js"), "utf8"), "// keep existing main\n");
  assert.equal(fs.readFileSync(path.join(cleanHome, "mods/routing/config.json"), "utf8"), config);
  console.log("PASS: install.ps1 filters dev artifacts across layouts/ and mods/ and aborts before touching HERDR_APP_HOME when an entry point is missing");

  // 2. install.ps1 remote bootstrap branch offline via HERDR_MAGPIE_RELEASE_BASE=file:///... and HERDR_MAGPIE_VERSION=99.0.1.
  const standaloneInstaller = path.join(scratch, "standalone install.ps1");
  fs.copyFileSync(installer, standaloneInstaller);
  const validTgz = fs.readFileSync(path.join(release, `herdr-magpie-${version}.tar.gz`));
  const remoteRelease = stageReleaseBase(version, validTgz);
  const remoteHome = tmpdir("Windows remote bootstrap home");
  extraDirs.push(remoteHome);
  powershell("$ErrorActionPreference = 'Stop'; & " + quote(standaloneInstaller) + " --no-switch; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", {
    HERDR_APP_HOME: remoteHome,
    HERDR_MAGPIE_RELEASE_BASE: remoteRelease.baseUrl,
    HERDR_MAGPIE_VERSION: version,
  });
  for (const file of installedFiles) {
    assert.deepEqual(fs.readFileSync(path.join(remoteHome, file)), Buffer.from(files[file]), file + " bootstrapped byte-for-byte");
  }
  assert.equal(fs.readFileSync(path.join(remoteHome, "mods/routing/VERSION"), "utf8").trim(), version);
  assert.ok(!fs.existsSync(path.join(remoteHome, "mods/routing/config.json")), "rogue config.json in archive never laid down by remote install.ps1");
  console.log("PASS: install.ps1 remote bootstrap downloads, checksums, pre-checks, unpacks and installs offline via file:// release base");

  // 3. Synthetic unsafe archives (path traversal and symlink) are rejected up front by both install.ps1 and updateScriptWindows.
  const guardHome = tmpdir("Windows guard home");
  extraDirs.push(guardHome);
  fs.mkdirSync(path.join(guardHome, "mods/routing"), { recursive: true });
  fs.writeFileSync(path.join(guardHome, "mods/routing/main.js"), "// untouched\n");
  fs.writeFileSync(path.join(guardHome, "mods/routing/VERSION"), "0.0.1\n");
  fs.writeFileSync(path.join(guardHome, "mods/routing/config.json"), config);
  mGuard = await loadMod({ home: guardHome });

  const badVer = "99.0.2";
  const baseEntries = [
    { name: `herdr-magpie-${badVer}/`, type: "5" },
    { name: `herdr-magpie-${badVer}/mods/`, type: "5" },
    { name: `herdr-magpie-${badVer}/mods/routing/`, type: "5" },
    { name: `herdr-magpie-${badVer}/mods/routing/main.js`, type: "0", body: "// bad\n" },
    { name: `herdr-magpie-${badVer}/mods/tabs-routing/`, type: "5" },
    { name: `herdr-magpie-${badVer}/mods/tabs-routing/main.js`, type: "0", body: "// bad\n" },
    { name: `herdr-magpie-${badVer}/layouts/`, type: "5" },
    { name: `herdr-magpie-${badVer}/layouts/Magpie.json`, type: "0", body: "{}\n" },
  ];
  const badArchives = [
    {
      label: "traversal",
      updaterMatch: /unsafe entry/,
      tgz: buildUstarTgz([...baseEntries, { name: `herdr-magpie-${badVer}/../escaped.js`, type: "0", body: "// traversal\n" }]),
    },
    {
      label: "symlink",
      updaterMatch: /link entry/,
      tgz: buildUstarTgz([...baseEntries, { name: `herdr-magpie-${badVer}/evil-link`, type: "2", linkname: "C:/Windows/win.ini" }]),
    },
  ];
  for (const { label, updaterMatch, tgz } of badArchives) {
    const staged = stageReleaseBase(badVer, tgz);
    powershellFail("& " + quote(standaloneInstaller) + " --no-switch", /unsafe entry/, {
      HERDR_APP_HOME: guardHome,
      HERDR_MAGPIE_RELEASE_BASE: staged.baseUrl,
      HERDR_MAGPIE_VERSION: badVer,
    });
    const badUpdaterPath = path.join(scratch, `bad-updater-${label}.ps1`);
    fs.writeFileSync(badUpdaterPath, offline(mGuard.make().updateScriptWindows(badVer), staged.dlDir));
    parse(badUpdaterPath);
    powershellFail("& " + quote(badUpdaterPath), updaterMatch, { HERDR_APP_HOME: guardHome });
    assert.equal(fs.readFileSync(path.join(guardHome, "mods/routing/main.js"), "utf8"), "// untouched\n");
    assert.equal(fs.readFileSync(path.join(guardHome, "mods/routing/VERSION"), "utf8").trim(), "0.0.1");
    assert.equal(fs.readFileSync(path.join(guardHome, "mods/routing/config.json"), "utf8"), config);
    assert.ok(!fs.existsSync(path.join(guardHome, "mods/tabs-routing")), `nothing unpacked into HERDR_APP_HOME for ${label}`);
  }
  console.log("PASS: install.ps1 and updateScriptWindows reject traversal and symlink archives before touching HERDR_APP_HOME");

  // 4. install.ps1 & updateScriptWindows upgrade merge preserves Loupe injections, null option values, and single-element link_handlers.
  const mergeHome = tmpdir("Windows merge home");
  extraDirs.push(mergeHome);
  fs.mkdirSync(path.join(mergeHome, "layouts"), { recursive: true });
  const releaseLayout = JSON.parse(fs.readFileSync(path.join(ROOT, "layouts/Magpie.json"), "utf8"));
  const injectedLayout = JSON.parse(JSON.stringify(releaseLayout));
  injectedLayout.link_handlers = ["loupe"];
  injectedLayout.options = { ...(injectedLayout.options || {}), custom_null: null };
  const findById = (v, id) => {
    if (Array.isArray(v)) { for (const x of v) { const h = findById(x, id); if (h) return h; } return null; }
    if (!v || typeof v !== "object") return null;
    if (v.id === id) return v;
    for (const val of Object.values(v)) { const h = findById(val, id); if (h) return h; }
    return null;
  };
  const sheet = findById(injectedLayout, "sheet");
  sheet.children.push({ id: "loupe", type: "pane", size: { px: 340 }, content: { mod: "loupe", props: { bare: true } } });
  fs.writeFileSync(path.join(mergeHome, "layouts/Magpie.json"), JSON.stringify(injectedLayout, null, 2) + "\n");

  powershell("$ErrorActionPreference = 'Stop'; & " + quote(standaloneInstaller) + " --no-switch; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", {
    HERDR_APP_HOME: mergeHome,
    HERDR_MAGPIE_RELEASE_BASE: remoteRelease.baseUrl,
    HERDR_MAGPIE_VERSION: version,
  });
  const afterInstMerge = JSON.parse(fs.readFileSync(path.join(mergeHome, "layouts/Magpie.json"), "utf8"));
  assert.deepEqual(afterInstMerge.link_handlers, ["loupe"], "install.ps1 preserves single-element link_handlers array");
  assert.equal(afterInstMerge.options.custom_null, null, "install.ps1 preserves null custom option");
  assert.ok(findById(afterInstMerge, "loupe"), "install.ps1 preserves injected loupe block");

  fs.writeFileSync(path.join(mergeHome, "layouts/Magpie.json"), JSON.stringify(injectedLayout, null, 2) + "\n");
  powershell("$ErrorActionPreference = 'Stop'; & " + quote(updater) + "; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", {
    HERDR_APP_HOME: mergeHome,
  });
  const afterUpdMerge = JSON.parse(fs.readFileSync(path.join(mergeHome, "layouts/Magpie.json"), "utf8"));
  assert.deepEqual(afterUpdMerge.link_handlers, ["loupe"], "updateScriptWindows preserves single-element link_handlers array");
  assert.equal(afterUpdMerge.options.custom_null, null, "updateScriptWindows preserves null custom option");
  assert.ok(findById(afterUpdMerge, "loupe"), "updateScriptWindows preserves injected loupe block");
  console.log("PASS: install.ps1 and updateScriptWindows merge Magpie.json with null options and single-element arrays");
} finally {
  if (mGuard) mGuard.dispose();
  m.dispose();
  // All fixture directories also have the harness's process-exit cleanup.
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
  for (const d of extraDirs) fs.rmSync(d, { recursive: true, force: true });
}
