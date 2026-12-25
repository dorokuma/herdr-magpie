#!/usr/bin/env bash
set -euo pipefail

# Where herdr-app looks for mods, in the order its own src/mods.rs resolves it:
#   1. a non-empty HERDR_APP_HOME
#   2. a non-empty XDG_CONFIG_HOME -> "$XDG_CONFIG_HOME/herdr-app"
#   3. "$HOME/.config/herdr-app"
if [ -n "${HERDR_APP_HOME:-}" ]; then
  HERDR_HOME="$HERDR_APP_HOME"
elif [ -n "${XDG_CONFIG_HOME:-}" ]; then
  HERDR_HOME="$XDG_CONFIG_HOME/herdr-app"
else
  if [ -z "${HOME:-}" ] || [ "${HOME:-}" = "/" ]; then
    echo "install.sh: HOME is unset or '/' and neither HERDR_APP_HOME nor XDG_CONFIG_HOME is set." >&2
    echo "Refusing to install into '/.config/herdr-app': set HOME or HERDR_APP_HOME and run again." >&2
    exit 1
  fi
  HERDR_HOME="$HOME/.config/herdr-app"
fi

TMP_DIR=""
MERGE_TMP=""
cleanup_install() {
  if [ -n "$MERGE_TMP" ]; then
    rm -rf "$MERGE_TMP" 2>/dev/null || true
  fi
  if [ -n "$TMP_DIR" ]; then
    chmod -R u+w "$TMP_DIR" 2>/dev/null || true
    rm -rf "$TMP_DIR" 2>/dev/null || true
  fi
  rm -f "$HERDR_HOME/mods/tabs-routing/.main.js.new" "$HERDR_HOME/mods/routing/.main.js.new" "$HERDR_HOME/mods/routing/.VERSION.new" "$HERDR_HOME/layouts/.Magpie.json.new"
}
# INT and TERM must end the script: a bare cleanup trap would delete the staged
# files and then let the install carry on from them. exit runs the EXIT trap.
trap cleanup_install EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

NO_SWITCH=false
case "${HERDR_MAGPIE_NO_SWITCH:-}" in
  1|[Tt][Rr][Uu][Ee]) NO_SWITCH=true ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --no-switch) NO_SWITCH=true ;;
  esac
  shift
done

# Where the files to install come from. Two modes:
#
#   local   run from a clone or an unpacked release archive: the script sits
#           next to layouts/, mods/routing/ and mods/tabs-routing/, and those
#           are what gets installed.
#   remote  piped into bash (curl -fsSL https://dorokuma.github.io/hm | bash):
#           there is no script file and no tree beside it, so the release
#           archive is downloaded, its SHA-256 verified against the .sha256
#           published next to it, and only then unpacked. Nothing is touched
#           before the checksum passes. HERDR_MAGPIE_RELEASE_BASE overrides
#           the release server (its layout is GitHub's), and
#           HERDR_MAGPIE_VERSION pins the version instead of resolving
#           releases/latest.
SRC_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -d "$SCRIPT_DIR/layouts" ] && [ -d "$SCRIPT_DIR/mods/routing" ] && [ -d "$SCRIPT_DIR/mods/tabs-routing" ]; then
    SRC_DIR="$SCRIPT_DIR"
  fi
fi

if [ -z "$SRC_DIR" ]; then
  RELEASE_BASE="${HERDR_MAGPIE_RELEASE_BASE:-https://github.com/dorokuma/herdr-magpie/releases}"
  CURL_PROTO_ARGS=()
  case "$RELEASE_BASE" in
    https://*) CURL_PROTO_ARGS=(--proto =https --proto-redir =https) ;;
  esac
  V="${HERDR_MAGPIE_VERSION:-}"
  if [ -z "$V" ]; then
    if ! command -v curl >/dev/null 2>&1; then
      echo "install.sh: curl is needed to download the release, and is not on PATH." >&2
      exit 1
    fi
    # three tries, like the downloads below: one dropped connection must not
    # turn into "could not resolve a valid release version"
    for _try in 1 2 3; do
      LATEST="$(curl -fsSLI ${CURL_PROTO_ARGS[@]+"${CURL_PROTO_ARGS[@]}"} -o /dev/null -w '%{url_effective}' --max-time 30 -- "$RELEASE_BASE/latest" 2>/dev/null || true)"
      case "$LATEST" in
        */tag/v*) V="${LATEST##*/tag/v}"; break ;;
      esac
      if [ "$_try" -lt 3 ]; then sleep 2; fi
    done
  fi
  if ! [[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "install.sh: could not resolve a valid release version (got '${V}')." >&2
    echo "Set HERDR_MAGPIE_VERSION=X.Y.Z and run again." >&2
    exit 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "install.sh: curl is needed to download the release, and is not on PATH." >&2
    exit 1
  fi

  # a connection to GitHub that drops mid-handshake is common on some
  # networks; three tries each
  get() {
    n=0
    until curl -fsSL ${CURL_PROTO_ARGS[@]+"${CURL_PROTO_ARGS[@]}"} --max-time "$1" -o "$2" -- "$3"; do
      n=$((n + 1))
      [ "$n" -lt 3 ] || return 1
      sleep 2
    done
  }

  TMP_DIR="$(mktemp -d)"

  TARBALL_URL="$RELEASE_BASE/download/v${V}/herdr-magpie-${V}.tar.gz"
  if ! get 120 "$TMP_DIR/pkg.tgz" "$TARBALL_URL" || ! get 30 "$TMP_DIR/pkg.sha256" "$TARBALL_URL.sha256"; then
    echo "install.sh: download failed: $TARBALL_URL (or its .sha256)" >&2
    exit 1
  fi

  WANT="$(awk '{print $1; exit}' "$TMP_DIR/pkg.sha256" | tr -d '[:space:]' | tr 'A-F' 'a-f')"
  if command -v sha256sum >/dev/null 2>&1; then
    GOT="$(sha256sum "$TMP_DIR/pkg.tgz" | cut -d' ' -f1 | tr 'A-F' 'a-f')"
  else
    GOT="$(shasum -a 256 "$TMP_DIR/pkg.tgz" | cut -d' ' -f1 | tr 'A-F' 'a-f')"
  fi
  # the checksum gates everything below: a mismatch stops the install before
  # the archive is unpacked and long before HERDR_HOME is touched
  if [ -z "$WANT" ] || [ "$WANT" != "$GOT" ]; then
    echo "install.sh: checksum mismatch for herdr-magpie-${V}.tar.gz" >&2
    echo "  published: ${WANT:-<empty>}" >&2
    echo "  actual:    $GOT" >&2
    echo "Nothing was installed; refusing to unpack an archive that fails verification." >&2
    exit 1
  fi

  # a verified archive is still only unpacked if every entry stays inside the
  # target folder and every entry is a plain file or folder
  tar tzf "$TMP_DIR/pkg.tgz" > "$TMP_DIR/entries"
  tar tvzf "$TMP_DIR/pkg.tgz" > "$TMP_DIR/ventries"
  BAD_ENTRY="$(awk '/^\// || /\\/ || /^[A-Za-z]:/ || /(^|\/)\.\.(\/|$)/ { print; exit }' "$TMP_DIR/entries")"
  BAD_TYPE="$(awk '!/^[-d]/ { print; exit }' "$TMP_DIR/ventries")"
  if [ -n "$BAD_ENTRY" ] || [ -n "$BAD_TYPE" ]; then
    echo "install.sh: the release archive has an unsafe entry (${BAD_ENTRY:-$BAD_TYPE}); nothing was installed." >&2
    exit 1
  fi

  mkdir -p "$TMP_DIR/x"
  tar xzf "$TMP_DIR/pkg.tgz" -C "$TMP_DIR/x" --no-same-owner --no-same-permissions
  SRC_DIR="$TMP_DIR/x/herdr-magpie-${V}"
  if [ ! -d "$SRC_DIR/mods/routing" ] || [ ! -d "$SRC_DIR/mods/tabs-routing" ]; then
    echo "install.sh: the release is missing its mods; nothing was installed." >&2
    exit 1
  fi
fi

# Both entry points and the layout must be there before anything is copied: a
# tree missing one would otherwise fail halfway through the copy below.
for need in mods/routing/main.js mods/tabs-routing/main.js; do
  if [ ! -f "$SRC_DIR/$need" ]; then
    echo "install.sh: $need is missing from the files to install; nothing was installed." >&2
    exit 1
  fi
done
if [ ! -d "$SRC_DIR/layouts" ]; then
  echo "install.sh: layouts/ is missing from the files to install; nothing was installed." >&2
  exit 1
fi

# Inside WSL this install only ever reaches the Linux filesystem. When Herdr
# runs on the Windows host, it reads %USERPROFILE%\.config\herdr-app there,
# which no amount of installing here can fill -- say so, but go on: a Linux
# Herdr inside WSL is a real target too.
if [ -z "${HERDR_APP_HOME:-}" ] && { [ -n "${WSL_DISTRO_NAME:-}" ] || grep -qi microsoft /proc/version 2>/dev/null; }; then
  echo "install.sh: this looks like WSL. If your Herdr runs on the Windows host," >&2
  echo "install there instead: run install.ps1 in Windows PowerShell." >&2
  echo "(Continuing: this install is what a Herdr running inside WSL reads.)" >&2
fi

# The herdr-app binary, by PATH first (so a stand-in or a fresh install is
# honoured), then the spots the installers for Linux and macOS put it.
HERDR_APP_BIN=""
if command -v herdr-app >/dev/null 2>&1; then
  HERDR_APP_BIN="herdr-app"
else
  for c in "${HOME:-}/.local/bin/herdr-app" "/opt/homebrew/bin/herdr-app" "/usr/local/bin/herdr-app"; do
    # with HOME unset this first probe is '/.local/bin/herdr-app': not a real
    # install spot, simply absent on the machines it matters on
    if [ -x "$c" ]; then HERDR_APP_BIN="$c"; break; fi
  done
fi

# Validate staged mods before touching HERDR_HOME so a broken release never
# overwrites a working install.
if [ -n "$HERDR_APP_BIN" ]; then
  "$HERDR_APP_BIN" check "$SRC_DIR/mods/routing"
  "$HERDR_APP_BIN" check "$SRC_DIR/mods/tabs-routing"
fi

# Switch to Magpie automatically only on first install; upgrades preserve active/custom layouts.
FIRST_INSTALL=true
if [ -f "$HERDR_HOME/layouts/Magpie.json" ] || [ -f "$HERDR_HOME/mods/routing/VERSION" ]; then
  FIRST_INSTALL=false
fi

mkdir -p "$HERDR_HOME/layouts" "$HERDR_HOME/mods/routing" "$HERDR_HOME/mods/tabs-routing"

# Copy non-entry siblings first, prune removed .js files, swap both main.js atomically,
# and flip VERSION last so a running Herdr instance never hot-reloads an incomplete set
# of modules, while keeping any user-configured mods/routing/config.json or other personal files intact.
# Files a developer's clone carries that a release never does (they are in
# .gitignore): editor typings, backups, error dumps. They stay out of the install.
dev_artifact() {
  case "$1" in
    gpui-kit.d.ts|herdr.d.ts|.DS_Store|.state|*.bak*|*.error|*.reset-*|*.old-*) return 0 ;;
  esac
  return 1
}
copy_tree_filtered() {
  local s="$1" d="$2" skip_top="${3:-}"
  mkdir -p "$d"
  local entry base
  for entry in "$s"/* "$s"/.*; do
    [ -e "$entry" ] || continue
    base="$(basename "$entry")"
    [ "$base" = "." ] || [ "$base" = ".." ] && continue
    dev_artifact "$base" && continue
    if [ -n "$skip_top" ]; then
      case " $skip_top " in *" $base "*) continue ;; esac
    fi
    if [ -d "$entry" ]; then
      copy_tree_filtered "$entry" "$d/$base" ""
    elif [ -f "$entry" ]; then
      cp "$entry" "$d/$base"
    fi
  done
}
copy_tree_filtered "$SRC_DIR/layouts" "$HERDR_HOME/layouts" "Magpie.json"
copy_tree_filtered "$SRC_DIR/mods/tabs-routing" "$HERDR_HOME/mods/tabs-routing" "main.js"
copy_tree_filtered "$SRC_DIR/mods/routing" "$HERDR_HOME/mods/routing" "config.json main.js VERSION"

if [ -f "$SRC_DIR/layouts/Magpie.json" ]; then
  if [ ! -f "$HERDR_HOME/layouts/Magpie.json" ]; then
    cp "$SRC_DIR/layouts/Magpie.json" "$HERDR_HOME/layouts/.Magpie.json.new"
    mv -f "$HERDR_HOME/layouts/.Magpie.json.new" "$HERDR_HOME/layouts/Magpie.json"
  else
    HAVE_PY3=0
    if command -v python3 >/dev/null 2>&1; then
      PY3_BIN="$(command -v python3)"
      if [ "$(uname -s 2>/dev/null || echo)" = "Darwin" ] && [ "$PY3_BIN" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then
        HAVE_PY3=0
      elif python3 -c "import json" >/dev/null 2>&1; then
        HAVE_PY3=1
      fi
    fi
    json_ok() {
      if [ "$HAVE_PY3" = "1" ]; then
        python3 -c "import json,sys; d=json.load(open(sys.argv[1], encoding='utf-8')); sys.exit(0 if isinstance(d, dict) else 1)" "$1" >/dev/null 2>&1
      elif command -v node >/dev/null 2>&1; then
        node --input-type=module -e "import fs from 'node:fs'; const d = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); process.exit(d && typeof d === 'object' && !Array.isArray(d) ? 0 : 1);" "$1" >/dev/null 2>&1
      elif command -v jq >/dev/null 2>&1; then
        jq -e 'type == "object"' "$1" >/dev/null 2>&1
      else
        return 0
      fi
    }
    if ! json_ok "$HERDR_HOME/layouts/Magpie.json"; then
      cp "$HERDR_HOME/layouts/Magpie.json" "$HERDR_HOME/layouts/Magpie.json.corrupt.$(date +%s).bak"
      cp "$SRC_DIR/layouts/Magpie.json" "$HERDR_HOME/layouts/.Magpie.json.new"
      mv -f "$HERDR_HOME/layouts/.Magpie.json.new" "$HERDR_HOME/layouts/Magpie.json"
    else
      MERGE_TMP="$(mktemp -d)"
      MERGED=""
      if [ -f "$SRC_DIR/mods/routing/layout-merge.js" ] && command -v node >/dev/null 2>&1; then
        cp "$SRC_DIR/mods/routing/layout-merge.js" "$MERGE_TMP/layout-merge.mjs"
        cat > "$MERGE_TMP/merge.mjs" <<'HM_JS'
import fs from "node:fs";
import url from "node:url";
const [oldPath, newPath, outPath, modPath] = process.argv.slice(2);
const load = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) { return null; } };
const old = load(oldPath), fresh = load(newPath);
if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) process.exit(2);
const mod = await import(url.pathToFileURL(modPath).href);
fs.writeFileSync(outPath, JSON.stringify(mod.mergeLayoutMagpie(old || {}, fresh), null, 2) + "\n");
HM_JS
        if node "$MERGE_TMP/merge.mjs" "$HERDR_HOME/layouts/Magpie.json" "$SRC_DIR/layouts/Magpie.json" "$MERGE_TMP/layout-merged.json" "$MERGE_TMP/layout-merge.mjs"; then
          MERGED="$MERGE_TMP/layout-merged.json"
        fi
      fi
      if [ -z "$MERGED" ] && [ "$HAVE_PY3" = "1" ]; then
        cat > "$MERGE_TMP/merge.py" <<'HM_PY'
import json, sys
ANCHORS = ["sidebar", "sidebar-top", "sidebar-lists", "sidebar-footer", "spaces", "agents", "work", "tabs", "work-body", "work-bottom", "sheet", "main", "panel", "panel-body", "files", "changes", "routing"]
CONTAINERS = ["sheet", "work-body", "panel-body", "sidebar", "sidebar-lists", "work", "work-bottom", "root"]
def load(p):
    try:
        with open(p, "r", encoding="utf-8") as fh: return json.load(fh)
    except Exception: return None
def is_obj(v): return isinstance(v, dict)
def nid(n): return n.get("id") if is_obj(n) and isinstance(n.get("id"), str) and n.get("id") else ""
def kids(c): return c["children"] if is_obj(c) and isinstance(c.get("children"), list) else (c if isinstance(c, list) else None)
def clone(v): return json.loads(json.dumps(v))
def find(d, w):
    if isinstance(d, list):
        for i in d:
            h = find(i, w)
            if h is not None: return h
        return None
    if not is_obj(d): return None
    if d.get("id") == w: return d
    for v in d.values():
        h = find(v, w)
        if h is not None: return h
    return None
def anchors(d):
    out = []
    def walk(v, o):
        if isinstance(v, list):
            for i, it in enumerate(v):
                if is_obj(it) and it.get("id") in ANCHORS: out.append((it, v, i, o))
                walk(it, o)
            return
        if not is_obj(v): return
        so = v if "id" in v else o
        for it in v.values(): walk(it, so)
    walk(d, None); return out
def cids(v, s=None):
    if s is None: s = set()
    if isinstance(v, list):
        for i in v: cids(i, s)
        return s
    if not is_obj(v): return s
    i = nid(v)
    if i: s.add(i)
    for x in v.values(): cids(x, s)
    return s
def merge(old, new):
    out = clone(new)
    for k, v in old.items():
        if k == "options":
            b = new.get("options")
            m = clone(b) if is_obj(b) else {}
            if is_obj(v):
                for ok, ov in v.items(): m.setdefault(ok, clone(ov))
            out["options"] = m
        elif k == "children": continue
        elif k not in out: out[k] = clone(v)
    oh, nh = old.get("link_handlers"), out.get("link_handlers")
    if isinstance(oh, list) or isinstance(nh, list):
        mh = []
        for h in (nh if isinstance(nh, list) else []) + (oh if isinstance(oh, list) else []):
            if h not in mh: mh.append(clone(h))
        out["link_handlers"] = mh
    wrapped = set()
    for node, _p, _pos, owner in anchors(old):
        nv = node.get("id")
        if nv in wrapped: continue
        tgt = next((e for e in anchors(out) if e[0].get("id") == nv), None)
        if tgt is None: continue
        oid = owner.get("id") if is_obj(owner) else None
        if not oid or oid in ANCHORS or oid in CONTAINERS: continue
        if find(out, oid) is not None: continue
        w = clone(owner); wk = kids(w)
        if not isinstance(wk, list): continue
        if any(nid(c) in ANCHORS and nid(c) != nv for c in wk): continue
        at = next((i for i, c in enumerate(wk) if nid(c) == nv), -1)
        if at < 0: continue
        tn, tp, tpos, _to = tgt
        nn = clone(tn)
        if "size" in node: nn["size"] = clone(node["size"])
        wk[at] = nn; w["children"] = wk; tp[tpos] = w; wrapped.add(nv)
    gids = cids(out)
    for cid in CONTAINERS:
        on, nn = find(old, cid), find(out, cid)
        ok, nk = kids(on), kids(nn)
        if not isinstance(ok, list) or not isinstance(nk, list): continue
        have = set(json.dumps(c, sort_keys=True) for c in nk)
        taken = set(); at = -1; lp = 0
        for cand in ok:
            idv = nid(cand)
            if idv:
                hit = next((i for i, c in enumerate(nk) if nid(c) == idv), -1)
                if hit >= 0: at = hit; continue
            if any(d in gids for d in cids(cand)): continue
            sig = json.dumps(cand, sort_keys=True)
            if sig in have or sig in taken: continue
            taken.add(sig); cp = clone(cand)
            if at >= 0: pos = at + 1; nk.insert(pos, cp); at = pos
            else: nk.insert(lp, cp); lp += 1
            have.add(sig); cids(cp, gids)
        if is_obj(nn): nn["children"] = nk
    return out
old, new = load(sys.argv[1]), load(sys.argv[2])
if not isinstance(new, dict): sys.exit(2)
with open(sys.argv[3], "w", encoding="utf-8") as fh:
    json.dump(merge(old if isinstance(old, dict) else {}, new), fh, indent=2, ensure_ascii=False); fh.write("\n")
HM_PY
        if python3 "$MERGE_TMP/merge.py" "$HERDR_HOME/layouts/Magpie.json" "$SRC_DIR/layouts/Magpie.json" "$MERGE_TMP/layout-merged.json"; then
          MERGED="$MERGE_TMP/layout-merged.json"
        fi
      fi
      if [ -n "$MERGED" ] && [ -s "$MERGED" ] && json_ok "$MERGED"; then
        cp "$MERGED" "$HERDR_HOME/layouts/.Magpie.json.new"
        mv -f "$HERDR_HOME/layouts/.Magpie.json.new" "$HERDR_HOME/layouts/Magpie.json"
      else
        echo "install.sh: warning: could not merge layouts/Magpie.json; kept existing layout unchanged" >&2
      fi
      rm -rf "$MERGE_TMP"
      MERGE_TMP=""
    fi
  fi
fi
for mod in routing tabs-routing; do
  for dst in "$HERDR_HOME/mods/$mod/"*.js; do
    [ -e "$dst" ] || continue
    base="$(basename "$dst")"
    [ "$base" = "main.js" ] && continue
    [ -e "$SRC_DIR/mods/$mod/$base" ] || rm -f "$dst"
  done
done
cp "$SRC_DIR/mods/tabs-routing/main.js" "$HERDR_HOME/mods/tabs-routing/.main.js.new"
mv -f "$HERDR_HOME/mods/tabs-routing/.main.js.new" "$HERDR_HOME/mods/tabs-routing/main.js"
cp "$SRC_DIR/mods/routing/main.js" "$HERDR_HOME/mods/routing/.main.js.new"
mv -f "$HERDR_HOME/mods/routing/.main.js.new" "$HERDR_HOME/mods/routing/main.js"
if [ -f "$SRC_DIR/mods/routing/VERSION" ]; then
  cp "$SRC_DIR/mods/routing/VERSION" "$HERDR_HOME/mods/routing/.VERSION.new"
  mv -f "$HERDR_HOME/mods/routing/.VERSION.new" "$HERDR_HOME/mods/routing/VERSION"
fi

if [ -n "$HERDR_APP_BIN" ] && [ "$FIRST_INSTALL" = true ] && [ "$NO_SWITCH" != true ]; then
  "$HERDR_APP_BIN" do layout.switch '{"name":"Magpie"}' >/dev/null 2>&1 || true
fi

echo "Installed herdr-magpie into $HERDR_HOME"
