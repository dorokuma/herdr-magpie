import { div, svg, image } from "gpui-kit";

// Default connection target; overridden dynamically by mods/routing/config.json
// or auto-detected from ~/.config/magpie/providers.json.
export const DEFAULT_BASE_URL = "http://127.0.0.1:3425";
// Updates: Herdr has no package manager for a third-party mod, so this one
// looks for its own releases. The look is one HEAD request that follows
// github.com's releases/latest redirect -- no API token, no REST rate limit.
export const UPDATE_REPO = "dorokuma/herdr-magpie";
export const UPDATE_EVERY = 6 * 60 * 60 * 1000;   // the routine look, by the wall clock
export const UPDATE_ASKED = 10 * 60 * 1000;       // the floor between looks a person causes
export const UPDATE_RETRY = [2, 10, 30, 60].map((m) => m * 60 * 1000); // after a failed look
export const RELEASE_NOTES_STORAGE = "routing.releases";
export const RELEASE_NOTES_TTL = 6 * 60 * 60 * 1000;
export const RELEASE_NOTES_RETRY = [5, 15, 60].map((m) => m * 60 * 1000);
export const RELEASE_NOTES_MAX = 2;
export const RELEASE_NOTES_BULLETS = 3;
export const HEADER_GUTTER = 12;
export const HEADER_TOP = 10;
export const BRAND_HEIGHT = 20;
export const RELEASE_NOTES_LINE_MAX = 96;
export const SEMVER = /^\d+\.\d+\.\d+$/;
export const FRAME = 33;          // ms between animation frames (~30 FPS) when focused & animating
export const BG_FRAME = 100;      // ms between animation frames (~10 FPS) when window is unfocused
export const VIS_POLL_MS = 250;   // min interval between fallback layout() visibility probes
export const IDLE_VIS_MS = 500;   // slow heartbeat interval to resume frame timer when idle/hidden
export const IDLE_VIS_HIDDEN_MS = 2500; // hidden panel: layout() FFI probes cost far more than they show
export const FRAME_LOOP_MAX_MS = 120000; // an unfinished route older than this no longer earns frames
export const QUOTA_POLL_MS = 60000;
export const QUOTA_POLL_BG_MS = 300000;
export const BACKGROUND_POLL_MODES = ["all", "quota", "off"];
export const MAX_AGENTS = 4;      // the stage's four, as in magpie
export const MAX_ACCOUNTS = 6;
export const STAGE_STYLES = ["minimal", "stream", "magpie"];
/** @type {Record<string, string>} */
export const STAGE_STYLE_LABELS = { minimal: "Minimal", stream: "Stream", magpie: "Magpie" };
export const CURL_STATUS_MARKER = "\n__HM_HTTP_STATUS__:";

export const PAD = 18;
export const ROW_H = 28;
export const ROW_GAP = 8;
export const STAGE_PILL_H = 26;
// Asymmetric edge pads: #stage-style-toggle (~16px tall at bottom(3) of the
// p(6) #stage-card) eats into the stage's bottom edge, so the bottom pad must
// clear it while the top stays a plain 6px inset.
export const STAGE_EDGE_TOP = 6;
export const STAGE_EDGE_BOTTOM = 16;
export const STAGE_MIN_H = 54;
export const STAGE_GAP_MIN = 6;
export const STAGE_GAP_MAX = 12;

/** @type {import("gpui-kit").Color[]} */
export const PALETTE = ["#d97757", "#bd8638", "#a59234", "#849e4a", "#5aa66c", "#25a98f",
  "#00a6b0", "#2e9fc9", "#5e95d7", "#858ad7", "#a47fca", "#bb77b1"];
/** @type {Record<string, number>} */
export const HUES = {
  claude: 0, codex: 9, gemini: 7, copilot: 10, cursor: 5, opencode: 2, crush: 11,
  goose: 3, pi: 4, omp: 11, omo: 10, dsh: 6, commandcode: 1, mimocode: 8, deveco: 7,
};

/** @type {Record<string, string>} */
export const BUILTIN_ICONS = {
  claude: "claudecode-color", "claude-desktop": "claude-color", "claude-science": "claude-color",
  anthropic: "claude-color", codex: "codex-color", openai: "openai",
  gemini: "geminicli-color", "gemini-web": "gemini-color",
  "ai-studio": "google-color", aistudio: "google-color", google: "google-color",
  "google-vertex": "vertexai-color", vertexai: "vertexai-color", googlecloud: "googlecloud-color",
  pi: "pi", "pi-desktop": "pi-desktop", pig: "pig", omp: "omp", omo: "omo",
  opencode: "opencode", "opencode-go": "opencode", "opencode-zen": "opencode",
  goose: "goose", cursor: "cursor", "cursor-local": "cursor", windsurf: "windsurf",
  trae: "trae", cline: "cline", "cline-pass": "cline", clinepass: "cline", roocode: "roocode",
  kiro: "kiro-color",
  githubcopilot: "githubcopilot", "copilot-jetbrains": "githubcopilot",
  copilot: "copilot-color", "copilot-app": "copilot-app", github: "github",
  kimi: "kimi", "kimi-code": "kimi", "kimi-code-cn": "kimi", "kimi-code-desktop": "kimi-code-desktop",
  moonshot: "moonshot", "moonshot-cn": "kimi",
  agy: "antigravity-color", antigravity: "antigravity-color",
  crush: "crush", alma: "alma-color", magpie: "magpie", "remote-magpie": "magpie",
  workbuddy: "workbuddy-color", "workbuddy-ai": "workbuddy-color", codebuddy: "codebuddy-color",
  devin: "devin", dsh: "dsh-color",
  "ds-bot": "deepseek-color", dsbot: "deepseek-color", deepseek: "deepseek-color",
  aionui: "aionui", air: "air", "air-ide": "air", amp: "amp-color", aside: "aside",
  astrbot: "astrbot", atomcode: "atomcode", avibe: "avibe", bob: "bob-color", bub: "bub",
  catpaw: "catpaw", "cc-haha": "cc-haha", cherrystudio: "cherrystudio-color",
  "cherry-studio": "cherrystudio-color", cindy: "cindy", commandcode: "commandcode",
  "command-code": "commandcode", "craft-agents": "craft-agents-color", curl: "curl",
  deveco: "deveco-color", dim: "dim-color", dimcode: "dim-color", droid: "factory",
  empryo: "empryo-color", feynman: "feynman", flowdown: "flowdown-color",
  fx: "fx", hanako: "hanako", openhanako: "hanako", hermes: "hermes", hindsight: "hindsight",
  infinitary: "infinitary-color", jcode: "jcode", kettu: "kettu-color", kigi: "kigi",
  kun: "kun", liveagent: "liveagent-color", lobehub: "lobehub-color", lody: "lody",
  mimocode: "mimocode", "minimax-code": "minimax-color", miniq: "miniq-color",
  morph: "mistermorph-color", mistermorph: "mistermorph-color", mothx: "mothx", mu: "mu",
  muse: "meta-color", "muse-code": "meta-color", nanobot: "nanobot-color",
  "nowledge-mem": "nowledge-mem", obsidian: "obsidian", oi: "oi",
  "open-code-review": "open-code-review", openbot: "openbot", openchamber: "openchamber",
  openclaw: "openclaw", openmausbot: "openmausbot-color", orca: "orca", paimon: "paimon",
  penguin: "penguin-color", popagent: "popagent", "prime-agent": "prime-agent",
  proval: "proval-color", qoder: "qoder", "qoder-cn": "qoder", qwenpaw: "qwenpaw",
  raycast: "raycast", reasonix: "reasonix-color", rtk: "rtk", shelley: "shelley-color",
  snow: "snow", stepcode: "stepfun-color", t3code: "t3code", tinycast: "tinycast",
  "tuanjie-cowork": "tuanjie-cowork-color", vibe: "mistral-color", "mistral-vibe": "mistral-color",
  vscode: "vscode", "vscode-insiders": "vscode", vscodium: "vscode", wox: "wox",
  zcode: "zcode", zed: "zed", "zoo-code": "zoo-code",
  stepfun: "stepfun-color", "stepfun-cn": "stepfun-color", arkapi: "arkapi",
  volcengine: "volcengine-color", "volcengine-decision": "volcengine-color", doubao: "doubao-color",
  qwen: "qwen-color", "qwen-cn": "qwen-color", "qwen-token-plan": "qwen-color",
  "qwen-decision": "qwen-color", qwencloud: "qwen-color", "qwencloud-token-plan": "qwen-color",
  alibaba: "alibaba-color", alibabacloud: "alibabacloud-color", bailian: "bailian-color",
  "alibaba-token-plan": "bailian-color", "bailian-token-plan": "bailian-color",
  "bailian-decision": "bailian-color", zhipu: "zhipu-color", chatglm: "chatglm-color",
  zai: "zai", "z.ai": "zai", minimax: "minimax-color", "minimax-cn": "minimax-color",
  mistral: "mistral-color", meta: "meta-color", metaai: "metaai-color",
  grok: "grok", "grok-app": "grok", "grok-build": "grok", xai: "xai", groq: "groq",
  ollama: "ollama", "ollama-cloud": "ollama", lmstudio: "lmstudio", omlx: "omlx",
  gpustack: "gpustack", "mlx-serve": "mlx-serve", llamacpp: "llamacpp", "llama.cpp": "llamacpp",
  openrouter: "openrouter", siliconcloud: "siliconcloud-color", siliconflow: "siliconcloud-color",
  cloudflare: "cloudflare-color", "cloudflare-jev": "cloudflare-color", workersai: "workersai-color",
  perplexity: "perplexity-color", together: "together-color", fireworks: "fireworks-color",
  "fireworks-nexus": "fireworks-color", deepinfra: "deepinfra-color",
  hyperbolic: "hyperbolic-color", happycoding: "hyperbolic-color",
  submodel: "submodel-color", "agentrouter-github": "submodel-color",
  "agentrouter-linuxdo": "submodel-color", newapi: "newapi-color", aihubmix: "aihubmix-color",
  ppio: "ppio-color", qiniu: "qiniu-color", baidu: "baidu-color",
  "baidu-qianfan": "baiducloud-color", baiducloud: "baiducloud-color",
  hunyuan: "hunyuan-color", tencent: "tencent-color", "tencent-cloud": "tencentcloud-color",
  tencentcloud: "tencentcloud-color", spark: "spark-color", sensenova: "sensenova-color",
  baichuan: "baichuan-color", yi: "yi", zeroone: "zeroone", cohere: "cohere-color",
  cerebras: "cerebras", sambanova: "sambanova-color", novita: "novita-color",
  chutes: "chutes", lambda: "lambda", baseten: "baseten", replicate: "replicate",
  huggingface: "huggingface-color", vercel: "vercel", "vercel-jev": "vercel",
  aws: "aws", bedrock: "bedrock-color", "bedrock-mantle": "bedrock-color",
  azure: "azure-color", azureai: "azureai-color", nvidia: "nvidia-color",
  poe: "poe", monica: "monica-color", coze: "coze",
  "302ai": "ai302-color", ai302: "ai302-color", ai21: "ai21", ai360: "ai360-color",
  aiand: "aiand", aigocode: "aigocode", anyscale: "anyscale-color", burncloud: "burncloud-color",
  bytedance: "bytedance-color", cherryin: "cherryin-color", cometapi: "cometapi-color",
  deepmind: "deepmind-color", featherless: "featherless-color", friendli: "friendli",
  gemma: "gemma-color", giteeai: "giteeai", glama: "glama", gmicloud: "gmicloud",
  huawei: "huawei-color", huaweicloud: "huaweicloud-color", iflytek: "iflytekcloud-color",
  iflytekcloud: "iflytekcloud-color", inference: "inference", infinigence: "infinigence-color",
  internlm: "internlm-color", jina: "jina", kilo: "kilo", kilocode: "kilocode",
  kling: "kling-color", lepton: "leptonai-color", leptonai: "leptonai-color", liquid: "liquid",
  llmapi: "llmapi", longcat: "longcat", memory: "memory", microsoft: "microsoft-color",
  modelscope: "modelscope-color", nebius: "nebius", nous: "nousresearch",
  nousresearch: "nousresearch", nova: "nova-color", openwebui: "openwebui", parasail: "parasail",
  phala: "phala-color", pipellm: "pipellm-color", reka: "reka", snowflake: "snowflake-color",
  sophnet: "sophnet-color", straico: "straico-color", synthetic: "synthetic",
  targon: "targon-color", teleai: "teleai-color", tiangong: "tiangong-color",
  typesafe: "typesafe", upstage: "upstage-color", venice: "venice-color", vllm: "vllm-color",
  voyage: "voyage-color", wenxin: "wenxin-color", xiaomi: "mimocode", xiaomimimo: "xiaomimimo",
  xinference: "xinference-color", yuanbao: "yuanbao-color", yylx: "yylx", zenmux: "zenmux",
  "~keys": "magpie",
};

// UTF-8 string -> Base64, in plain ECMAScript: this mod runs inside Herdr's
// QuickJS, where neither Buffer nor unescape/encodeURI tricks can be counted
// on. An unpaired surrogate encodes as the replacement character, the way
// TextEncoder does.
/** @param {string} str */
export function utf8ToBase64(str) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) { bytes.push(c); continue; }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00); i++; }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], d = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (d ?? 0);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63]
      + (b === undefined ? "=" : alphabet[(n >> 6) & 63])
      + (d === undefined ? "=" : alphabet[n & 63]);
  }
  return out;
}

/** @param {unknown} s */
export function cleanReleaseLine(s) {
  let line = String(s || "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "";
  const chars = Array.from(line);
  if (chars.length > RELEASE_NOTES_LINE_MAX) {
    let cut = chars.slice(0, RELEASE_NOTES_LINE_MAX - 1).join("");
    const sp = cut.lastIndexOf(" ");
    if (sp > cut.length * 0.6) cut = cut.slice(0, sp);
    line = `${cut.trimEnd()}…`;
  }
  return line;
}

/** @param {any} raw */
export function parseReleaseNotes(raw, maxCount = RELEASE_NOTES_MAX) {
  let list = raw;
  if (typeof raw === "string") {
    try { list = JSON.parse(raw); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || entry.draft || entry.prerelease) continue;
    const version = String(entry.tag_name || "").trim().replace(/^v/, "");
    if (!SEMVER.test(version)) continue;
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(String(entry.published_at || entry.created_at || ""))?.[1] || "";
    const lines = String(entry.body || "").replace(/\r\n?/g, "\n").split("\n");
    const notes = [];
    const fallbackNotes = [];
    let inFence = false;
    let skipSection = false;
    for (const rawLine of lines) {
      if (/^\s*```/.test(rawLine)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const hm = /^#{1,4}\s+(.+)$/.exec(rawLine);
      if (hm) {
        skipSection = /^(install|upgrade|verification|checksums?|assets?|downloads?|full changelog)\b/i.test(hm[1].trim());
        continue;
      }
      if (skipSection) continue;
      const bm = /^[-*]\s+(.+)$/.exec(rawLine);
      if (bm) {
        if (notes.length < RELEASE_NOTES_BULLETS) {
          const cleaned = cleanReleaseLine(bm[1]);
          if (cleaned) notes.push(cleaned);
        }
        continue;
      }
      if (
        fallbackNotes.length < 2
        && !/^\s*[-*#>|]/.test(rawLine)
        && !/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(rawLine)
      ) {
        const cleaned = cleanReleaseLine(rawLine);
        if (cleaned && !/^full changelog\s*:/i.test(cleaned)) fallbackNotes.push(cleaned);
      }
    }
    const finalNotes = notes.length > 0 ? notes : fallbackNotes.slice(0, RELEASE_NOTES_BULLETS);
    out.push({ version, date, notes: finalNotes });
    if (out.length >= maxCount) break;
  }
  return out;
}

/** @param {number} ms */
export function fmtCheckAgo(ms) {
  if (ms < 0) ms = 0;
  if (ms < 60000) return "just now";
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ago`;
  return `${Math.floor(ms / 86400000)}d ago`;
}

/** @param {string | null | undefined} iso */
export function fmtUntilText(iso) {
  if (!iso) return "";
  const ms = Date.parse(String(iso)) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "soon";
  const m = Math.round(ms / 60000);
  if (m < 60) return `in ${m}m`;
  const h = Math.round(ms / 3600000);
  if (h < 48) return `in ${h}h`;
  const d = Math.round(ms / 86400000);
  return `in ${d}d`;
}

/**
 * @param {any} root
 * @param {string} modName
 */
export function isModVisibleInLayout(root, modName) {
  if (!root || typeof root !== "object") return true;
  let foundAny = false;
  let foundVisible = false;
  /**
   * @param {any} node
   * @param {boolean} visible
   */
  const walk = (node, visible) => {
    if (!node || typeof node !== "object") return;
    const nodeVisible = visible && node.hidden !== true;
    if (node.content?.mod === modName) {
      foundAny = true;
      if (nodeVisible) foundVisible = true;
    }
    if (Array.isArray(node.children)) {
      const activeId = node.type === "stack" && typeof node.active === "string" ? node.active : "";
      for (const child of node.children) {
        walk(child, activeId ? (nodeVisible && child?.id === activeId) : nodeVisible);
      }
    }
  };
  walk(root, true);
  return foundAny ? foundVisible : true;
}

/** @param {any} raw */
export function parseGatewayInfo(raw) {
  let d = raw;
  if (typeof raw === "string") {
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (!trimmed) return null;
    try { d = JSON.parse(trimmed); } catch (_) { return null; }
  }
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const cand = (typeof d.url === "string" && d.url.trim())
    ? d.url.trim()
    : (typeof d.addr === "string" ? d.addr.trim() : "");
  if (!cand) return null;
  const m = /^(?:(https?):\/\/)?(\[[0-9a-fA-F:]+\]|[^/:?#]*):(\d+)\/?$/i.exec(cand);
  if (!m) return null;
  const scheme = (m[1] || "http").toLowerCase();
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let host = (m[2] || "").toLowerCase();
  if (host === "" || host === "0.0.0.0" || host === "[::]") host = "127.0.0.1";
  else if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return null;
  const hostPort = `${host}:${port}`;
  return {
    baseUrl: `${scheme}://${hostPort}`,
    hostPort,
    pid: Number.isFinite(d.pid) ? d.pid : null,
    serves: typeof d.serves === "string" ? d.serves : "",
    version: typeof d.version === "string" ? d.version : "",
  };
}

/** @param {string} url */
export function loopbackBaseAliases(url) {
  const out = new Set();
  const m = /^(https?:\/\/)(\[[0-9a-fA-F:]+\]|[^/:?#]+)(:\d+)\/?$/i.exec(String(url || "").trim());
  if (!m) return out;
  const prefix = m[1].toLowerCase();
  const suffix = m[3];
  for (const h of ["127.0.0.1", "localhost", "[::1]"]) out.add(`${prefix}${h}${suffix}`);
  return out;
}

const DEFAULT_LOOPBACK_SET = loopbackBaseAliases(DEFAULT_BASE_URL);

/** @param {unknown} url */
export function isDefaultLocalLoopback(url) {
  const norm = String(url ?? "").trim().replace(/\/+$/, "").toLowerCase();
  return Boolean(norm) && DEFAULT_LOOPBACK_SET.has(norm);
}

/** @param {unknown} url */
export function isLoopbackOrigin(url) {
  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(?:\/[^?#\s]*)?$/i.exec(String(url ?? "").trim());
  if (!m) return false;
  if (!m[3]) return true;
  const p = Number(m[3]);
  return Number.isInteger(p) && p >= 1 && p <= 65535;
}

/** @param {unknown} url */
export function urlSchemeOf(url) {
  const m = /^(https?):\/\//i.exec(String(url ?? "").trim());
  return m ? m[1].toLowerCase() : "http";
}

/** @param {string} s */
function isValidIpv4(s) {
  const parts = s.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return false;
  }
  return true;
}

/** @param {string} s */
function isValidIpv6(s) {
  if (!s || !/^[0-9a-fA-F:]+$/.test(s) || !s.includes(":") || s.includes(":::")) return false;
  const dbl = s.split("::");
  if (dbl.length > 2) return false;
  const checkGroups = (/** @type {string} */ seg) => {
    if (!seg) return 0;
    const gs = seg.split(":");
    for (const g of gs) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return -1;
    }
    return gs.length;
  };
  if (dbl.length === 1) return checkGroups(dbl[0]) === 8;
  const left = checkGroups(dbl[0]);
  const right = checkGroups(dbl[1]);
  return left >= 0 && right >= 0 && (left + right) < 8;
}

/** @param {string} s */
function isValidHostname(s) {
  if (!s || s.length > 253 || s.startsWith(".") || s.endsWith(".")) return false;
  if (/^\d+(?:\.\d+)*$/.test(s)) return false;
  const labels = s.split(".");
  for (const lbl of labels) {
    if (!lbl || lbl.length > 63 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(lbl)) return false;
  }
  return true;
}

/**
 * Validate a `herdr-core` machine name (plain ECMAScript, zero `URL`).
 * @param {unknown} raw
 * @returns {{ ok: boolean, host: string, error: string }}
 */
export function validateHerdrHost(raw) {
  const host = String(raw ?? "").trim();
  if (!host) return { ok: false, host: "", error: "Machine name is required." };
  if (host.startsWith("-")) return { ok: false, host: "", error: "Machine name cannot start with '-'." };
  if (host.length > 128 || /\.\./.test(host) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) {
    return { ok: false, host: "", error: "Invalid Herdr machine name." };
  }
  if (isValidIpv4(host)) {
    return { ok: false, host: "", error: "Use Direct URL or Localhost for IP addresses." };
  }
  return { ok: true, host, error: "" };
}

/**
 * Parse and validate a Direct Gateway URL in pure ECMAScript (QuickJS-safe, no `new URL()`).
 * Accepts `http(s)://host[:port][/path]` or bare `host:port[/path]` (defaults to `http://`).
 * @param {unknown} raw
 * @returns {{ ok: boolean, error: string, scheme: string, host: string, port: number | null, path: string, baseUrl: string, isDefaultLocal: boolean, isLoopback: boolean }}
 */
export function parseDirectGatewayUrl(raw) {
  const fail = (/** @type {string} */ error) => ({
    ok: false, error, scheme: "", host: "", port: /** @type {number | null} */ (null), path: "", baseUrl: "", isDefaultLocal: false, isLoopback: false,
  });
  const s = String(raw ?? "").trim();
  if (!s) return fail("Gateway URL is required.");
  if (s.startsWith("-")) return fail("Gateway URL cannot start with '-'.");
  if (/[\x00-\x20\x7f@?#\\{}"'<>`]/.test(s)) {
    return fail("Credentials, query strings, fragments, and unsafe characters are not allowed.");
  }
  let scheme = "http";
  let rest = s;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) {
    const sm = /^(https?):\/\/(.+)$/i.exec(s);
    if (!sm) return fail("Only http:// and https:// URLs are supported.");
    scheme = sm[1].toLowerCase();
    rest = sm[2];
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s) && !/^[^/:]+:\d+(?:\/.*)?$/.test(s)) {
    return fail("Only http:// and https:// URLs are supported.");
  } else if (!/^(?:\[[^\]]+\]|[^/:[\]]+):\d+(?:\/.*)?$/.test(s)) {
    return fail("Enter http(s)://host or host:port.");
  }
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const rawPath = slashIdx >= 0 ? rest.slice(slashIdx) : "";
  if (!authority || /[\[\]]/.test(rawPath) || /(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) {
    return fail("Invalid URL host or path.");
  }
  let host = "";
  let portStr = "";
  if (authority.startsWith("[")) {
    const m6 = /^(\[[^\]]+\])(?::(\d+))?$/.exec(authority);
    if (!m6 || !isValidIpv6(m6[1].slice(1, -1))) {
      return fail("Invalid IPv6 address.");
    }
    host = m6[1].toLowerCase();
    portStr = m6[2] || "";
  } else {
    if (/[\[\]]/.test(authority)) return fail("Invalid host brackets.");
    const mh = /^([^:]+)(?::(\d+))?$/.exec(authority);
    if (!mh) return fail("Invalid host or port.");
    host = mh[1].toLowerCase();
    portStr = mh[2] || "";
    if (!isValidIpv4(host) && !isValidHostname(host)) {
      return fail("Invalid hostname or IPv4 address.");
    }
  }
  /** @type {number | null} */
  let port = null;
  if (portStr !== "") {
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return fail("Port must be 1..65535.");
    port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return fail("Port must be 1..65535.");
    }
  }
  const cleanPath = rawPath.replace(/\/+$/, "");
  const baseUrl = `${scheme}://${host}${port != null ? `:${port}` : ""}${cleanPath}`;
  return {
    ok: true,
    error: "",
    scheme,
    host,
    port,
    path: cleanPath,
    baseUrl,
    isDefaultLocal: isDefaultLocalLoopback(baseUrl),
    isLoopback: isLoopbackOrigin(baseUrl),
  };
}

/**
 * Parse an optional remote Magpie endpoint for a Herdr Host gateway.
 * Blank => auto-discover via remote `gateway.json`.
 * Accepts a bare port (`4525` or `:4525` => `http://127.0.0.1:<port>`) or any valid Direct Gateway URL.
 * @param {unknown} raw
 * @returns {{ ok: boolean, explicit: boolean, baseUrl: string, port: number | null, error: string }}
 */
export function parseRemoteGatewayEndpoint(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: true, explicit: false, baseUrl: DEFAULT_BASE_URL, port: null, error: "" };
  const portMatch = /^:?(\d+)$/.exec(s);
  if (portMatch) {
    const p = Number(portMatch[1]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, explicit: true, baseUrl: "", port: null, error: "Port must be between 1 and 65535." };
    }
    return { ok: true, explicit: true, baseUrl: `http://127.0.0.1:${p}`, port: p, error: "" };
  }
  const uv = parseDirectGatewayUrl(s);
  if (!uv.ok) return { ok: false, explicit: true, baseUrl: "", port: null, error: uv.error };
  return { ok: true, explicit: true, baseUrl: uv.baseUrl, port: uv.port, error: "" };
}

export function createLocalGateway() {
  return { id: "local", kind: "local", name: "Localhost", remote: /** @type {string | null} */ (null), baseUrl: DEFAULT_BASE_URL, explicitBaseUrl: false };
}

/**
 * Validate and normalize an optional Gateway API key (Bearer token).
 * Empty/blank strings clear the key cleanly; strips an optional leading `Bearer `.
 * @param {unknown} raw
 * @returns {{ ok: boolean, key: string, error: string }}
 */
export function normalizeGatewayApiKey(raw) {
  if (raw === undefined || raw === null) return { ok: true, key: "", error: "" };
  if (typeof raw !== "string") return { ok: false, key: "", error: "Gateway key must be text." };
  let s = raw.trim();
  if (/^bearer\s+/i.test(s)) s = s.replace(/^bearer\s+/i, "").trim();
  if (!s) return { ok: true, key: "", error: "" };
  if (s.length > 512) return { ok: false, key: "", error: "Gateway key is too long." };
  if (/[^\x21-\x7e]/.test(s)) {
    return { ok: false, key: "", error: "Gateway key must contain printable ASCII characters without spaces." };
  }
  return { ok: true, key: s, error: "" };
}

/** @param {unknown} baseUrl */
export function nonLoopbackGatewayHost(baseUrl) {
  const p = parseDirectGatewayUrl(baseUrl);
  return (p.ok && !p.isLoopback) ? p.host : "";
}

/**
 * The non-loopback host of a request's provider, which is often not a gateway
 * URL at all: a bare upstream domain (`proxy.example`) or `proxy.example:8443`.
 * Tries `nonLoopbackGatewayHost` first, then accepts a bare host:port that is
 * a valid hostname (must contain a dot), never a loopback name or an IPv4
 * literal (which the generic IPv4 redaction rule already covers). No scheme is
 * added — Direct URL parsing and gateway connection validation stay untouched.
 * @param {unknown} raw
 * @returns {string}
 */
export function nonLoopbackProviderHost(raw) {
  const gw = nonLoopbackGatewayHost(raw);
  if (gw) return gw;
  const s = String(raw ?? "").trim();
  if (!s || /[\s/?#\\]/.test(s) || s.startsWith("[")) return "";
  const host = (/^([^:]+)(?::\d+)?$/.exec(s))?.[1] ?? "";
  if (!host || !host.includes(".") || /^(?:127\.0\.0\.1|localhost|::1)$/i.test(host)) return "";
  return isValidHostname(host) && !isValidIpv4(host) ? host.toLowerCase() : "";
}

/** @param {unknown} v */
export function isSafeGatewayId(v) {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(v);
}

/**
 * Return true when `label` matches `remote` or starts with `<remote> ·`
 * (allowing optional whitespace around `·`, case-insensitive on `remote`).
 * @param {unknown} label
 * @param {unknown} remote
 */
export function isAutoRemoteLabel(label, remote) {
  const lbl = typeof label === "string" ? label.trim() : "";
  const host = typeof remote === "string" ? remote.trim() : "";
  if (!lbl || !host) return false;
  const lblLc = lbl.toLowerCase();
  const hostLc = host.toLowerCase();
  if (lblLc === hostLc) return true;
  if (!lblLc.startsWith(hostLc)) return false;
  return /^\s*·/.test(lblLc.slice(hostLc.length));
}

/** @param {any} raw */
export function parseHcMachines(raw) {
  let d = raw;
  if (typeof raw === "string") {
    const s = raw.replace(/^\uFEFF/, "").trim();
    if (!s) return [];
    try { d = JSON.parse(s); } catch (_) { return []; }
  }
  const arr = Array.isArray(d) ? d : (Array.isArray(d?.machines) ? d.machines : []);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (item && typeof item === "object" && (item.local === true || item.self === true || item.is_local === true)) continue;
    const cand = typeof item === "string" ? item : String(item?.name ?? item?.machine ?? item?.id ?? "");
    const v = validateHerdrHost(cand);
    if (!v.ok) continue;
    const key = v.host.toLowerCase();
    if (key === "localhost" || seen.has(key)) continue;
    seen.add(key);
    out.push(v.host);
  }
  return out;
}

/**
 * @param {any} item
 * @param {Set<string>} seenIds
 * @param {(prefix: string, seed: string) => string} allocId
 */
function normalizeGatewayArrayEntry(item, seenIds, allocId) {
  if (!item || typeof item !== "object" || Array.isArray(item) || Object.prototype.toString.call(item) !== "[object Object]") {
    return { skip: true, invalid: true, gw: null };
  }
  if (item.kind !== undefined && item.kind !== "local" && item.kind !== "remote" && item.kind !== "url") {
    return { skip: true, invalid: true, gw: null };
  }
  if (item.remote !== undefined && item.remote !== null && typeof item.remote !== "string") {
    return { skip: true, invalid: true, gw: null };
  }
  if (item.baseUrl !== undefined && item.baseUrl !== null && typeof item.baseUrl !== "string") {
    return { skip: true, invalid: true, gw: null };
  }
  const trimmedRemote = typeof item.remote === "string" ? item.remote.trim() : "";
  const hasItemRemote = trimmedRemote !== "";
  if (item.id === "local" || item.kind === "local") {
    if (item.kind !== undefined && item.kind !== "local") return { skip: true, invalid: true, gw: null };
    if (hasItemRemote && trimmedRemote.toLowerCase() !== "localhost") {
      return { skip: true, invalid: true, gw: null };
    }
    if (item.baseUrl !== undefined && item.baseUrl !== null) {
      const uv = parseDirectGatewayUrl(item.baseUrl);
      if (!uv.ok || !uv.isDefaultLocal) return { skip: true, invalid: true, gw: null };
    } else if (item.explicitBaseUrl) {
      return { skip: true, invalid: true, gw: null };
    }
    return { skip: true, invalid: false, gw: null };
  }
  const kv = normalizeGatewayApiKey(item.apiKey);
  if (!kv.ok) return { skip: true, invalid: true, gw: null };
  const rawName = typeof item.name === "string" ? item.name.trim().slice(0, 64) : "";
  if (item.kind === "remote" || (!item.kind && hasItemRemote)) {
    const hv = validateHerdrHost(item.remote);
    if (!hv.ok) return { skip: true, invalid: true, gw: null };
    let baseUrl = DEFAULT_BASE_URL;
    let explicitBaseUrl = false;
    const hasItemBase = Boolean(item.explicitBaseUrl) || (item.baseUrl !== undefined && item.baseUrl !== null);
    if (hasItemBase) {
      const uv = parseDirectGatewayUrl(item.baseUrl);
      if (!uv.ok) return { skip: true, invalid: true, gw: null };
      baseUrl = uv.baseUrl;
      explicitBaseUrl = Boolean(item.explicitBaseUrl) || !uv.isDefaultLocal;
    }
    const customName = isAutoRemoteLabel(rawName, hv.host) ? "" : rawName;
    if (hv.host.toLowerCase() === "localhost") {
      if (explicitBaseUrl && !isDefaultLocalLoopback(baseUrl)) {
        const uv = parseDirectGatewayUrl(baseUrl);
        if (kv.key && !uv.isLoopback && uv.scheme !== "https") {
          return { skip: true, invalid: true, gw: null };
        }
        const id = isSafeGatewayId(item.id) && !seenIds.has(item.id) ? item.id : allocId("url", `${uv.host}-${uv.port || uv.scheme}`);
        seenIds.add(id);
        return { skip: false, invalid: false, gw: { id, kind: "url", name: customName, remote: null, baseUrl: uv.baseUrl, explicitBaseUrl: true, ...(kv.key ? { apiKey: kv.key } : {}) } };
      }
      return { skip: true, invalid: false, gw: null };
    }
    const id = isSafeGatewayId(item.id) && !seenIds.has(item.id) ? item.id : allocId("remote", hv.host);
    seenIds.add(id);
    return { skip: false, invalid: false, gw: { id, kind: "remote", name: customName, remote: hv.host, baseUrl, explicitBaseUrl, ...(kv.key ? { apiKey: kv.key } : {}) } };
  }
  if (item.kind === "url" || (!item.kind && item.baseUrl !== undefined && item.baseUrl !== null)) {
    if (hasItemRemote) return { skip: true, invalid: true, gw: null };
    const uv = parseDirectGatewayUrl(item.baseUrl);
    if (!uv.ok) return { skip: true, invalid: true, gw: null };
    if (kv.key && !uv.isLoopback && uv.scheme !== "https") {
      return { skip: true, invalid: true, gw: null };
    }
    if (uv.isDefaultLocal) return { skip: true, invalid: false, gw: null };
    const id = isSafeGatewayId(item.id) && !seenIds.has(item.id) ? item.id : allocId("url", `${uv.host}-${uv.port || uv.scheme}`);
    seenIds.add(id);
    return { skip: false, invalid: false, gw: { id, kind: "url", name: rawName, remote: null, baseUrl: uv.baseUrl, explicitBaseUrl: true, ...(kv.key ? { apiKey: kv.key } : {}) } };
  }
  return { skip: true, invalid: true, gw: null };
}

/**
 * Normalize parsed `config.json` (both modern `gateways` array and legacy single-target fields)
 * into `{ gateways, activeGatewayId, active, invalidTarget }`.
 * @param {any} cfg
 */
export function normalizeGatewaysConfig(cfg) {
  const localGw = createLocalGateway();
  /** @type {any[]} */
  const gateways = [localGw];
  const seenIds = new Set(["local"]);
  /**
   * @param {string} prefix
   * @param {string} seed
   */
  const allocId = (prefix, seed) => {
    const slug = String(seed || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "gw";
    let cand = `${prefix}-${slug}`;
    let n = 2;
    while (seenIds.has(cand)) cand = `${prefix}-${slug}-${n++}`;
    seenIds.add(cand);
    return cand;
  };
  /**
   * @param {{ remote?: string | null, baseUrl?: string, legacyLabel?: string }} [over]
   */
  const failClosed = (over = {}) => ({
    gateways,
    activeGatewayId: "",
    active: {
      id: "",
      kind: "invalid",
      name: "",
      remote: over.remote ?? null,
      baseUrl: over.baseUrl ?? "",
      explicitBaseUrl: true,
      ...(over.legacyLabel !== undefined ? { legacyLabel: over.legacyLabel } : {}),
    },
    invalidTarget: true,
  });
  if (cfg === null || cfg === undefined) {
    return { gateways, activeGatewayId: "local", active: localGw, invalidTarget: false };
  }
  if (typeof cfg !== "object" || Array.isArray(cfg) || Object.prototype.toString.call(cfg) !== "[object Object]") {
    return failClosed();
  }
  if (cfg.gateways !== undefined && !Array.isArray(cfg.gateways)) {
    return failClosed();
  }

  if (Array.isArray(cfg.gateways)) {
    let hasInvalidItem = false;
    for (const item of cfg.gateways) {
      const res = normalizeGatewayArrayEntry(item, seenIds, allocId);
      if (res.invalid) hasInvalidItem = true;
      if (!res.skip && res.gw) gateways.push(res.gw);
    }
    if (hasInvalidItem) return failClosed();
    if (cfg.activeGateway !== undefined && (typeof cfg.activeGateway !== "string" || cfg.activeGateway.trim() === "")) {
      return failClosed();
    }
    if (cfg.remote !== undefined && cfg.remote !== null && typeof cfg.remote !== "string") {
      return failClosed();
    }
    if (cfg.baseUrl !== undefined && cfg.baseUrl !== null && typeof cfg.baseUrl !== "string") {
      return failClosed();
    }
    const hasTopRemote = typeof cfg.remote === "string" && cfg.remote.trim() !== "";
    const hasTopBase = cfg.baseUrl !== undefined && cfg.baseUrl !== null;
    if (hasTopRemote && !validateHerdrHost(cfg.remote).ok) return failClosed();
    if (hasTopBase && !parseDirectGatewayUrl(cfg.baseUrl).ok) return failClosed();
    const wantId = typeof cfg.activeGateway === "string" ? cfg.activeGateway.trim() : "";
    if (wantId) {
      const hit = gateways.find((g) => g.id === wantId) || null;
      if (!hit) return failClosed();
      return { gateways, activeGatewayId: hit.id, active: hit, invalidTarget: false };
    }
    if (hasTopRemote) {
      const hv = validateHerdrHost(cfg.remote);
      if (hv.host.toLowerCase() !== "localhost") {
        const hit = gateways.find((g) => g.kind === "remote" && g.remote.toLowerCase() === hv.host.toLowerCase()) || null;
        if (!hit) return failClosed();
        return { gateways, activeGatewayId: hit.id, active: hit, invalidTarget: false };
      }
    }
    if (hasTopBase) {
      const uv = parseDirectGatewayUrl(cfg.baseUrl);
      if (uv.isDefaultLocal) return { gateways, activeGatewayId: "local", active: localGw, invalidTarget: false };
      const hit = gateways.find((g) => g.kind === "url" && g.baseUrl === uv.baseUrl) || null;
      if (!hit) return failClosed();
      return { gateways, activeGatewayId: hit.id, active: hit, invalidTarget: false };
    }
    return { gateways, activeGatewayId: "local", active: localGw, invalidTarget: false };
  }

  // Legacy single-target config migration: keep "local" at index 0 AND materialize valid remote/custom URL!
  if (cfg.activeGateway !== undefined) {
    if (typeof cfg.activeGateway !== "string" || cfg.activeGateway.trim() !== "local") {
      return failClosed();
    }
  }
  if (cfg.remote !== undefined && cfg.remote !== null && typeof cfg.remote !== "string") {
    return failClosed();
  }
  if (cfg.baseUrl !== undefined && cfg.baseUrl !== null && typeof cfg.baseUrl !== "string") {
    return failClosed();
  }
  const hasExplicitBase = cfg.baseUrl !== undefined && cfg.baseUrl !== null;
  const rawBase = hasExplicitBase ? cfg.baseUrl.trim().replace(/\/+$/, "") : "";
  const rawLabel = typeof cfg.label === "string" ? cfg.label.trim() : "";
  const hasRemote = typeof cfg.remote === "string" && cfg.remote.trim() !== "";
  const forceLocalActive = typeof cfg.activeGateway === "string" && cfg.activeGateway.trim() === "local";
  if (hasRemote) {
    const hv = validateHerdrHost(cfg.remote);
    if (!hv.ok) {
      return failClosed({ remote: null, baseUrl: rawBase });
    }
    if (hv.host.toLowerCase() !== "localhost") {
      let baseUrl = DEFAULT_BASE_URL;
      if (hasExplicitBase) {
        const uv = parseDirectGatewayUrl(rawBase);
        if (!uv.ok) {
          return failClosed({ remote: hv.host, baseUrl: rawBase, legacyLabel: rawLabel });
        }
        baseUrl = uv.baseUrl;
      }
      const customName = (rawLabel && !isAutoRemoteLabel(rawLabel, hv.host)) ? rawLabel : "";
      const id = allocId("remote", hv.host);
      const gw = { id, kind: "remote", name: customName, remote: hv.host, baseUrl, explicitBaseUrl: hasExplicitBase, legacyLabel: rawLabel };
      gateways.push(gw);
      if (forceLocalActive) return { gateways, activeGatewayId: "local", active: localGw, invalidTarget: false };
      return { gateways, activeGatewayId: id, active: gw, invalidTarget: false };
    }
  }
  if (hasExplicitBase) {
    const uv = parseDirectGatewayUrl(rawBase);
    if (!uv.ok) {
      return failClosed({ remote: null, baseUrl: rawBase, legacyLabel: rawLabel });
    }
    if (uv.isDefaultLocal) {
      return { gateways, activeGatewayId: "local", active: { ...localGw, baseUrl: uv.baseUrl, explicitBaseUrl: true, legacyLabel: rawLabel }, invalidTarget: false };
    }
    const stripped = uv.baseUrl.replace(/^https?:\/\//i, "");
    const customName = (rawLabel && rawLabel !== uv.baseUrl && rawLabel !== stripped) ? rawLabel : "";
    const id = allocId("url", `${uv.host}-${uv.port || uv.scheme}`);
    const gw = { id, kind: "url", name: customName, remote: /** @type {string | null} */ (null), baseUrl: uv.baseUrl, explicitBaseUrl: true, legacyLabel: rawLabel };
    gateways.push(gw);
    if (forceLocalActive) return { gateways, activeGatewayId: "local", active: localGw, invalidTarget: false };
    return { gateways, activeGatewayId: id, active: gw, invalidTarget: false };
  }
  return { gateways, activeGatewayId: "local", active: { ...localGw, legacyLabel: rawLabel }, invalidTarget: false };
}

/**
 * Validate curl subprocess output, extract trailing HTTP status code when
 * `-w "\n__HM_HTTP_STATUS__:%{http_code}"` is present, and parse JSON body.
 * @param {any} r
 */
export function parseCurlJsonResponse(r) {
  if (r?.code !== 0) {
    throw new Error((r?.stderr || "").trim() || `curl exited ${r?.code ?? "unknown"}`);
  }
  let body = String(r?.stdout ?? "");
  const markerIdx = body.lastIndexOf(CURL_STATUS_MARKER);
  if (markerIdx >= 0) {
    const codeStr = body.slice(markerIdx + CURL_STATUS_MARKER.length).trim();
    body = body.slice(0, markerIdx);
    const status = Number(codeStr);
    if (Number.isInteger(status) && (status < 200 || status >= 300)) {
      let jsonMsg = "";
      try {
        const parsed = JSON.parse(body);
        const cand = parsed?.error?.message
          || (typeof parsed?.error === "string" ? parsed.error : "")
          || parsed?.message;
        if (typeof cand === "string" && cand.trim()) {
          jsonMsg = cand.replace(/\s+/g, " ").trim().slice(0, 160);
        }
      } catch (_) { /* non-JSON error body */ }
      const hint = jsonMsg || body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      const err = /** @type {Error & { httpStatus?: number }} */ (new Error(hint ? `HTTP ${status}: ${hint}` : `HTTP ${status}`));
      err.httpStatus = status;
      throw err;
    }
  }
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error(`Invalid JSON: ${/** @type {any} */ (e)?.message || e}`);
  }
}

// One missing-agent key for Stage and Requests; legacy modules re-export it.
export const FALLBACK_AGENT_KEY = "agent";

const CERT_NAME_STOP_RE = /^(?:127\.0\.0\.1|localhost|\[?::1\]?|\[redacted|(?:matches|match|does|do|is|was|are|not|no|in|on|at|for|of|from|to|with|and|or|has|had|have|mismatch|verification|verify|check|checked|failed|error|missing|empty|invalid|unknown))$/i;

/** @type {Map<string, RegExp>} */
const HOST_REDACT_RE_CACHE = new Map();
/**
 * Compiled global host-redaction regex, memoised per pattern (bounded).
 * Global regexes keep lastIndex state, but String.prototype.replace resets it.
 * @param {string} pattern
 */
function hostRedactRe(pattern) {
  let re = HOST_REDACT_RE_CACHE.get(pattern);
  if (!re) {
    if (HOST_REDACT_RE_CACHE.size >= 128) HOST_REDACT_RE_CACHE.clear();
    re = new RegExp(pattern, "gi");
    HOST_REDACT_RE_CACHE.set(pattern, re);
  }
  return re;
}

const ESCAPED_JSON_KEY_RE = /\\"(?:apiKey|api_key|api-key|x-api-key|x_api_key|goog-api-key|goog_api_key|x-goog-api-key|x_goog_api_key|aws_secret_access_key|access_token|refresh_token|id_token|client_secret|private_key|secret_key|secret|password|passwd|token|authorization|cookie)\\"\s*:\s*\\"/gi;

/**
 * Redact escaped JSON string values (`\"secret\":\"...\"`) in strictly linear
 * O(N) time without regex backtracking across backslash runs, falling back to
 * a malformed trailing `\\\"` before the enclosing `"` when no `4k+1` closing
 * `\"` exists on the line.
 * @param {string} str
 */
function redactEscapedJsonValues(str) {
  if (!str.includes('\\"')) return str;
  ESCAPED_JSON_KEY_RE.lastIndex = 0;
  let res = "", cursor = 0, m;
  while ((m = ESCAPED_JSON_KEY_RE.exec(str)) !== null) {
    let leadBs = 0;
    for (let k = m.index - 1; k >= 0 && str[k] === "\\"; k--) leadBs++;
    if ((leadBs & 1) === 1) continue;
    const headEnd = m.index + m[0].length;
    res += str.slice(cursor, headEnd);
    let i = headEnd, bs = 0, closeQuote = -1, lastOddQuote = -1;
    for (; i < str.length; i++) {
      const ch = str[i];
      if (ch === "\r" || ch === "\n") break;
      if (ch === "\\") { bs++; continue; }
      if (ch === '"') {
        if ((bs & 1) === 0) break;
        if (bs % 4 === 1) { closeQuote = i; break; }
        lastOddQuote = i;
      }
      bs = 0;
    }
    const endQuote = closeQuote >= 0 ? closeQuote : lastOddQuote;
    if (endQuote >= 0) {
      res += '[redacted]\\"';
      cursor = endQuote + 1;
    } else {
      res += str.slice(headEnd, i);
      cursor = i;
    }
    ESCAPED_JSON_KEY_RE.lastIndex = cursor;
  }
  return cursor === 0 ? str : res + str.slice(cursor);
}

/**
 * @param {unknown} raw
 * @param {unknown} [extraHost]
 * @param {unknown} [extraRedact]
 */
export function redactDiagnosticText(raw, extraHost = "", extraRedact = null) {
  let out = String(raw ?? "");
  if (!out) return out;
  const extraList = Array.isArray(extraRedact) ? extraRedact : (extraRedact ? [extraRedact] : []);
  for (const item of extraList) {
    const tok = String(item ?? "").trim();
    if (tok.length < 4) continue;
    if (out.includes(tok)) out = out.split(tok).join("[redacted]");
  }
  if (out.includes("://")) {
    out = out.replace(/(:\/\/)[^/\s?#"'<>),;]+@/g, "$1***@");
  }
  if (out.includes("@")) {
    out = out.replace(/(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[redacted]");
  }
  if (out.includes(":")) {
    if (out.includes('"')) {
      out = redactEscapedJsonValues(
        out.replace(/((?<!\\)"(?:apiKey|api_key|api-key|x-api-key|x_api_key|goog-api-key|goog_api_key|x-goog-api-key|x_goog_api_key|aws_secret_access_key|access_token|refresh_token|id_token|client_secret|private_key|secret_key|secret|password|passwd|token|authorization|cookie)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"'),
      );
    }
    out = out
      .replace(/(\bAuthorization\s*:\s*\\")Basic\s+[^"'\\\r\n]*(\\")/gi, "$1Basic [redacted]$2")
      .replace(/(\bAuthorization\s*:\s*\\")(?:Token|Digest|Negotiate)\s+[^"'\\\r\n]*(\\")/gi, "$1[redacted]$2")
      .replace(/(\bAuthorization\s*:\s*)(["'])Basic\s+[^"'\r\n]*\2/gi, "$1$2Basic [redacted]$2")
      .replace(/(\bAuthorization\s*:\s*)(["'])(?:Token|Digest|Negotiate)\s+[^"'\r\n]*\2/gi, "$1$2[redacted]$2")
      .replace(/(\bAuthorization\s*:\s*)Basic\s+[^\s"'\\<>),;]+/gi, "$1Basic [redacted]")
      .replace(/(\bAuthorization\s*:\s*)(?:Token|Digest|Negotiate)\s+[^\s"'\\<>),;]+/gi, "$1[redacted]")
      .replace(/(^|[\s,;])((?:x[-_])?(?:goog[-_])?api[-_]?key\s*:\s*\\")[^"'\\\r\n]*(\\")/gi, "$1$2[redacted]$3")
      .replace(/(^|[\s,;])((?:x[-_])?(?:goog[-_])?api[-_]?key\s*:\s*)(["'])[^"'\r\n]*\3/gi, "$1$2$3[redacted]$3")
      .replace(/(^|[\s,;])((?:x[-_])?(?:goog[-_])?api[-_]?key\s*:\s*)[^\s"'\\<>),;]+/gi, "$1$2[redacted]");
  }
  if (out.includes("=")) {
    out = out.replace(/(^|[^A-Za-z0-9_?&])((?:aws_secret_access_key|access_token|refresh_token|id_token|client_secret|private_key|(?:x[-_])?(?:goog[-_])?api[-_]?key|secret_key|password|passwd|token|secret)=)[^\s"'\\<>),;&]+/gi, "$1$2[redacted]");
  }
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "[redacted]");
  if (/\s/.test(out)) {
    out = out.replace(/\bBearer\s+[^\s"'\\<>),;]+/gi, "Bearer [redacted]");
  }
  if (out.includes("=")) {
    out = out.replace(/([?&](?:key|token|auth|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|aws[_-]?secret[_-]?access[_-]?key|(?:x[-_])?goog[-_]?api[-_]?key|x[-_]?api[-_]?key|secret[_-]?key|secret|password|passwd)[A-Za-z0-9_-]*=)[^&\s"'\\<>)]+/gi, "$1[redacted]");
  }
  out = out.replace(/\b(?:s[k]-[A-Za-z0-9._-]{4,}|tok_[A-Za-z0-9._-]{4,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[baprs]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{8,}|ya29\.[A-Za-z0-9._-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,})\b/g, "[redacted]");
  if (out.includes("://") || out.includes("/root/")) {
    // Consume whole URL tokens so a loopback /root/ URL path stays intact.
    out = out.replace(/(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'\\<>)]+|(?<![A-Za-z0-9_/.:-])\/root\/[^\s"'\\<>);,]+/g,
      (token) => token.startsWith("/root/") ? "/root/[redacted]" : token);
  }
  if (out.includes("://")) {
    out = out.replace(/(?:https?|socks[45][ah]?|wss?|file|ssh|sftp|ftp|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps):\/\/[^\s"'\\<>)]+/gi, (url) => {
      const m = /^(?:https?|wss?):\/\/(?:\*\*\*@)?(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/[^\s"'\\<>)]*)?$/i.exec(url);
      return m ? url : "[redacted-url]";
    });
  }
  if (out.includes("[")) {
    out = out.replace(/\[(?!(?:::1|::)\])[0-9a-fA-F:]{2,}(?:%[A-Za-z0-9._-]+)?\]/g, "[redacted-host]");
  }
  const firstColon = out.indexOf(":");
  if (firstColon >= 0 && out.indexOf(":", firstColon + 1) >= 0) {
    out = out.replace(/(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?::(?:(?:ffff:)?(?:\d{1,3}\.){3}\d{1,3}|(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?))(?:%[A-Za-z0-9._-]+)?(?![A-Za-z0-9])/gi, (m) => {
      const addr = m.split("%")[0];
      if (/^::1?$/i.test(addr)) return m;
      if (addr.includes(".")) {
        const v4 = addr.slice(addr.lastIndexOf(":") + 1);
        return isValidIpv4(v4) ? "[redacted-host]" : m;
      }
      return isValidIpv6(addr) ? "[redacted-host]" : m;
    });
  }
  if (out.includes(".")) {
    out = out.replace(/\b(?!127\.0\.0\.1\b)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g, "[redacted-host]");
  }
  if (out.includes(".") && out.includes(":")) {
    out = out.replace(/(?<![A-Za-z0-9._-])(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?\.)+[A-Za-z0-9_][A-Za-z0-9_-]{1,23}:(\d{2,5})\b/g, (full, portStr) => {
      const p = Number(portStr);
      if (!(p >= 1 && p <= 65535)) return full;
      const hostPart = full.slice(0, full.lastIndexOf(":"));
      if (!/[A-Za-z]/.test(hostPart) || /^localhost$/i.test(hostPart)) return full;
      return `[redacted-host]:${portStr}`;
    });
  }
  if (/\s/.test(out)) {
    out = out
      .replace(/\b(Could not resolve(?:\s+(?:host|proxy))?:\s+)(['"]?)(?!127\.0\.0\.1\b|localhost\b|(?:\[::1\]|::1)(?![0-9a-fA-F:])|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9.*_-]+)\2/gi, "$1[redacted-host]")
      .replace(/\b(lookup\s+)(['"]?)(?!127\.0\.0\.1\b|localhost\b|(?:\[::1\]|::1)(?![0-9a-fA-F:])|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9._-]+)\2(:)/gi, "$1[redacted-host]$3")
      .replace(/\b((?:subject|common|target|peer|server|proxy)\s+name:?\s+)(['"]?)(\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9.*_-]+)\2/gi, (full, pfx, q, cand) => {
        if (!q && CERT_NAME_STOP_RE.test(cand)) return full;
        if (/^(?:127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(cand) || /^\[redacted/i.test(cand)) return full;
        return `${pfx}[redacted-host]`;
      })
      .replace(/\b(host(?:name|\s+name)?:?\s+)(['"]?)(?!127\.0\.0\.1\b|localhost\b|(?:\[::1\]|::1)(?![0-9a-fA-F:])|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9.*_-]+)\2/gi, "$1[redacted-host]")
      .replace(/\b(Immediate connect fail for\s+)(['"]?)(?!127\.0\.0\.1\b|localhost\b|(?:\[::1\]|::1)(?![0-9a-fA-F:])|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9._-]+)\2/gi, "$1[redacted-host]")
      .replace(/\b(connect to\s+)(?!127\.0\.0\.1\b|localhost\b|(?:\[::1\]|::1)(?=\s+port\b|:\d+\b)|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[0-9a-fA-F:]+(?:%[A-Za-z0-9._-]+)?|[A-Za-z0-9._-]+)(\s+port\b|:\d+\b)/gi, "$1[redacted-host]$2")
      .replace(/\b(dial\s+(?:tcp|udp)\d?\s+)(?!127\.0\.0\.1\b|localhost\b|\[::1\]|\[redacted)(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9._-]+)(?=:\d)/gi, "$1[redacted-host]")
      .replace(/\b(certificate is valid for\s+)((?:[A-Za-z0-9.*_-]+,\s*)*[A-Za-z0-9.*_-]+)(,?\s+not\s+)([A-Za-z0-9.*_-]+)/gi, (_full, pre, list, mid, bad) => {
        const keep = (/** @type {string} */ h) => /^(?:127\.0\.0\.1|localhost|\[redacted-host\])$/i.test(h);
        return `${pre}${list.split(/,\s*/).map((/** @type {string} */ h) => keep(h) ? h : "[redacted-host]").join(", ")}${mid}${keep(bad) ? bad : "[redacted-host]"}`;
      });
  }
  if (out.includes("/")) {
    out = out.replace(/(\/(?:Users|home)\/)(?:(?:[^\s/\\"'<>:;\r\n]+(?:[ \t]+(?!\/|[A-Za-z]:[\\/])[^\s/\\"'<>:;\r\n]+)*)(?=\/)|[^/\s"'<>)]+)/gi, "$1[redacted]");
  }
  if (out.includes(":")) {
    out = out.replace(/([A-Za-z]:[\\/]+Users[\\/]+)(?:(?:[^\s\\/"'<>:;\r\n]+(?:[ \t]+(?!\/|[A-Za-z]:[\\/])[^\s\\/"'<>:;\r\n]+)*)(?=[\\/])|[^\\/\s"'<>)]+)/gi, "$1[redacted]");
  }

  const extraHosts = Array.isArray(extraHost) ? extraHost : [extraHost];
  for (const h of extraHosts) {
    const rawExtra = String(h ?? "").trim();
    const bareExtra = rawExtra.replace(/^\[|\]$/g, "");
    if (bareExtra && !/^(?:127\.0\.0\.1|localhost|::1?)$/i.test(bareExtra)) {
      const tokens = rawExtra !== bareExtra ? [rawExtra, bareExtra] : [bareExtra];
      for (const tok of tokens) {
        const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // A host at the end of a sentence ("relay via proxy.example.") keeps
        // its own full stop: the tail allows exactly one dot that is not
        // followed by a domain character, so `proxy.example.other` (a longer
        // domain) is never truncated to its prefix. A token already ending in
        // "." or "]" needs no boundary at all.
        const hasBoundary = tok.endsWith("]") || tok.endsWith(".");
        const hostTail = "(?=$|[^A-Za-z0-9._-]|\\.(?![A-Za-z0-9_-]))";
        const pattern = tok.startsWith("[") && tok.endsWith("]")
          ? `\\[redacted(?:-host|-url)?\\]|(${esc})`
          : tok.includes(":")
            ? `\\[redacted(?:-host|-url)?\\]|(?<![A-Za-z0-9:])(${esc})${hasBoundary ? "" : "(?![A-Za-z0-9:])"}`
            : `\\[redacted(?:-host|-url)?\\]|(?<![A-Za-z0-9._-])(${esc})${hasBoundary ? "" : hostTail}`;
        out = out.replace(hostRedactRe(pattern), (full, hit) => (hit ? "[redacted-host]" : full));
      }
    }
  }
  return out;
}

// A hostname-shaped token: two or more dot-separated labels, each of letters,
// digits or underscores with internal hyphens, and a final label of 2+
// characters containing at least one letter — so a numeric version tail
// (gpt-5.4, v2.5) never matches while proxy.corp2 / relay.example1 do.
const BARE_HOST_TOKEN_RE = /(?<![A-Za-z0-9._-])(?:[A-Za-z0-9_][A-Za-z0-9_-]*\.){1,}(?=[A-Za-z0-9_-]{2,}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*[A-Za-z])(?:[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
const MODEL_HOST_FIRST_RE = /^(?:gpt-|claude-|gemini-|mixtral-|mistral-|llama-|qwen|deepseek|grok-)/i;
const MODEL_VARIANT_WORDS = new Set(["turbo", "instruct", "preview", "latest", "exp", "base", "vision", "mini", "flash", "lite", "fast", "thinking", "coder", "sonnet", "opus", "haiku", "nano"]);

/** Whether a bare hostname-shaped token is a private host rather than a model name. */
function bareHostIsPrivate(token) {
  if (token.toLowerCase() === "localhost") return false;
  if (/^llama\.cpp$/i.test(token)) return false;
  const segs = token.split(".");
  if (segs.length === 2 && MODEL_HOST_FIRST_RE.test(segs[0]) && /\d/.test(segs[0])) {
    const last = segs[1];
    const word = last.slice(last.lastIndexOf("-") + 1).toLowerCase();
    // A known model family with a variant word or a decimal version split
    // (gemini-2.5-pro, llama-3.3-70b) is a model name, not a host.
    if (MODEL_VARIANT_WORDS.has(word) || (/^\d/.test(last) && /\d$/.test(segs[0]))) return false;
  }
  return true;
}

/**
 * Mask display text as diagnostics plus bare domains, while keeping real
 * model names (gpt-4.turbo, llama.cpp, mixtral-8x7b.instruct, gemini-2.5-pro)
 * and numeric version tails intact. Diagnostic host-context matching stays
 * unchanged.
 * @param {unknown} raw
 * @param {unknown} [extraHost]
 * @param {unknown} [extraRedact]
 */
export function redactDisplayText(raw, extraHost = "", extraRedact = null) {
  const diag = redactDiagnosticText(raw, extraHost, extraRedact);
  return diag.includes(".")
    ? diag.replace(BARE_HOST_TOKEN_RE, (token) => bareHostIsPrivate(token) ? "[redacted-host]" : token)
    : diag;
}

/** @type {Array<[RegExp, string]>} */
export const ICON_PATTERNS = [
  [/workbuddy/, "workbuddy-color"], [/codebuddy/, "codebuddy-color"], [/cline/, "cline"],
  [/ai-?studio|google/, "google-color"], [/gemini/, "gemini-color"],
  [/alma/, "alma-color"], [/agy|antigravity/, "antigravity-color"], [/claude|anthropic/, "claude-color"],
  [/codex/, "codex-color"], [/openai|gpt/, "openai"], [/deepseek/, "deepseek-color"],
  [/qwen|bailian|alibaba/, "qwen-color"], [/glm|zhipu/, "zhipu-color"],
  [/minimax/, "minimax-color"], [/step/, "stepfun-color"], [/devin/, "devin"],
  [/cursor/, "cursor"], [/kimi|moonshot/, "kimi"], [/grok|xai/, "grok"],
  [/doubao/, "doubao-color"], [/volc|ark/, "volcengine-color"],
  [/silicon/, "siliconcloud-color"], [/openrouter/, "openrouter"],
  [/cloudflare|workers/, "cloudflare-color"], [/ollama/, "ollama"],
  [/copilot/, "copilot-color"], [/github/, "github"], [/mistral/, "mistral-color"],
  [/hunyuan|tencent/, "hunyuan-color"], [/hyperbolic|happycoding/, "hyperbolic-color"],
  [/agentrouter|submodel/, "submodel-color"], [/newapi|oneapi/, "newapi-color"],
];

// Client/relay display regexes that must win over the model-family baseline
// below: e.g. a prefixed/suffixed "deepseek-harness-*" or "qwenpaw-*" would
// otherwise be grabbed by ICON_PATTERNS' broad /deepseek/ or /qwen/. `quotaFamilies()`
// aggregates pools over ICON_PATTERNS alone, so these stay out of it (otherwise a
// "DeepSeek-Harness" pool would split from "DeepSeek"); resolveIconNameRaw()
// consults them first, before falling back to the baseline and then "generic".
/** @type {Array<[RegExp, string]>} */
const EXTRA_ICON_PATTERNS = [
  [/deepseek-harness/, "dsh-color"], [/qwenpaw/, "qwenpaw"],
  [/cherrystudio/, "cherrystudio-color"], [/cherryin/, "cherryin-color"],
  [/302ai|ai302/, "ai302-color"], [/modelscope/, "modelscope-color"],
  [/lmstudio/, "lmstudio"], [/llamacpp|llama\.cpp/, "llamacpp"],
  [/nebius/, "nebius"], [/huaweicloud|huawei/, "huaweicloud-color"],
  [/baiducloud|qianfan/, "baiducloud-color"], [/voyage/, "voyage-color"],
  [/vllm/, "vllm-color"], [/xinference/, "xinference-color"],
  [/upstage/, "upstage-color"], [/venice/, "venice-color"],
  [/gmicloud/, "gmicloud"], [/gpustack/, "gpustack"],
  [/mlx-serve/, "mlx-serve"], [/omlx/, "omlx"],
];

export const PNG_ICONS = new Set([
  "ai302-color", "ai360-color", "aigocode", "aihubmix-color", "alibaba-color",
  "alibabacloud-color", "alma-color", "amp-color", "antigravity-color", "anyscale-color",
  "arkapi", "astrbot", "atomcode", "avibe", "azure-color", "azureai-color",
  "baichuan-color", "baidu-color", "baiducloud-color", "bailian-color", "bedrock-color",
  "bob-color", "burncloud-color", "bytedance-color", "catpaw", "chatglm-color",
  "cherryin-color", "cherrystudio-color", "cindy", "claude-color", "claudecode-color",
  "cloudflare-color", "codebuddy-color", "codex-color", "cohere-color", "cometapi-color",
  "copilot-app", "copilot-color", "craft-agents-color", "crush", "deepinfra-color",
  "deepmind-color", "deepseek-color", "deveco-color", "dim-color", "doubao-color",
  "dsh-color", "empryo-color", "featherless-color", "fireworks-color", "flowdown-color",
  "gemini-color", "geminicli-color", "gemma-color", "google-color", "googlecloud-color",
  "gpustack", "hanako", "hindsight", "huawei-color", "huaweicloud-color",
  "huggingface-color", "hunyuan-color", "hyperbolic-color", "iflytekcloud-color",
  "infinigence-color", "infinitary-color", "internlm-color", "kettu-color",
  "kimi-code-desktop", "kiro-color", "kling-color", "kun", "leptonai-color",
  "liveagent-color", "lobehub-color", "lody", "meta-color", "metaai-color",
  "microsoft-color", "minimax-color", "miniq-color", "mistermorph-color",
  "mistral-color", "mlx-serve", "modelscope-color", "monica-color", "morph-color",
  "mothx", "nanobot-color", "newapi-color", "nova-color", "novita-color",
  "nowledge-mem", "nvidia-color", "open-code-review", "openbot", "openmausbot-color",
  "orca", "penguin-color", "perplexity-color", "phala-color", "pi-desktop", "pig",
  "pipellm-color", "popagent", "ppio-color", "proval-color", "qiniu-color",
  "qwen-color", "qwenpaw", "reasonix-color", "rtk", "sambanova-color",
  "sensenova-color", "shelley-color", "siliconcloud-color", "snow", "snowflake-color",
  "sophnet-color", "spark-color", "stepfun-color", "straico-color", "submodel-color",
  "targon-color", "teleai-color", "tencent-color", "tencentcloud-color", "tiangong-color",
  "together-color", "tuanjie-cowork-color", "typesafe", "upstage-color", "venice-color",
  "vertexai-color", "vllm-color", "volcengine-color", "voyage-color", "wenxin-color",
  "workbuddy-color", "workersai-color", "xinference-color", "yuanbao-color", "zcode",
  "zhipu-color", "zoo-code",
]);

export const MONO_SVGS = new Set([
  "ai21", "aiand", "aionui", "air", "anthropic", "aside", "aws", "baseten", "bub",
  "cc-haha", "cerebras", "chutes", "cline", "commandcode", "coze", "curl", "cursor",
  "devin", "factory", "feynman", "friendli", "fx", "generic", "giteeai", "github",
  "githubcopilot", "glama", "gmicloud", "goose", "grok", "groq", "hermes", "inference",
  "jcode", "jina", "kigi", "kilo", "kilocode", "kimi", "lambda", "liquid", "llamacpp",
  "llmapi", "lmstudio", "longcat", "magpie", "memory", "mimocode", "moonshot", "mu",
  "nebius", "nousresearch", "obsidian", "oi", "ollama", "omlx", "omo", "omp", "openai",
  "openchamber", "openclaw", "opencode", "openrouter", "openwebui", "paimon", "parasail",
  "pi", "poe", "prime-agent", "qoder", "raycast", "reka", "replicate", "roocode",
  "synthetic", "t3code", "tinycast", "trae", "vercel", "vscode", "windsurf", "wox",
  "xai", "xiaomimimo", "yi", "yylx", "zai", "zed", "zenmux", "zeroone",
]);

/**
 * Bounded Map with true LRU eviction (refreshes insertion order on read and overwrite).
 */
export class LruMap extends Map {
  constructor(max = 1024) {
    super();
    this.max = max;
  }

  /** @param {any} key */
  get(key) {
    if (!super.has(key)) return undefined;
    const val = super.get(key);
    super.delete(key);
    super.set(key, val);
    return val;
  }

  /**
   * @param {any} key
   * @param {any} val
   */
  set(key, val) {
    // A cache that may hold nothing stores nothing (it would otherwise grow without bound).
    if (!(this.max > 0)) return this;
    if (super.has(key)) {
      super.delete(key);
    } else if (this.size >= this.max) {
      const eldest = this.keys().next();
      if (!eldest.done) super.delete(eldest.value);
    }
    return super.set(key, val);
  }

  /**
   * @param {any} key
   * @param {any} val
   */
  put(key, val) {
    this.set(key, val);
    return val;
  }
}

// A Map that counts every write, so a memo keyed on the table itself can tell
// "same table" from "a row was added, replaced or dropped".
export class VersionedMap extends Map {
  constructor() {
    super();
    this.__v = 0;
  }

  get _ver() { return this.__v; }

  /**
   * @param {any} key
   * @param {any} val
   */
  set(key, val) {
    this.__v = (this.__v || 0) + 1;
    return super.set(key, val);
  }

  /** @param {any} key */
  delete(key) {
    const had = super.delete(key);
    if (had) this.__v = (this.__v || 0) + 1;
    return had;
  }

  clear() {
    this.__v = (this.__v || 0) + (this.size ? 1 : 0);
    return super.clear();
  }
}

export class VersionedIconMap extends Map {
  /**
   * @param {Iterable<readonly [any, any]> | null} [entries]
   * @param {number} [max]
   */
  constructor(entries, max = 512) {
    super();
    this.max = max;
    if (entries && this.max > 0) {
      for (const [k, v] of entries) {
        if (this.size >= this.max) break;
        super.set(k, v);
      }
    }
    this.__v = this.size ? 1 : 0;
    /** @type {LruMap | null} */
    this.__memo = null;
    this.__memoVer = 0;
  }

  get _hmVer() { return this.__v; }

  /** @param {any} key */
  get(key) {
    if (this.size <= (this.max >> 1)) return super.get(key);
    const val = super.get(key);
    if (val === undefined && !super.has(key)) return undefined;
    super.delete(key);
    super.set(key, val);
    return val;
  }

  /**
   * @param {any} key
   * @param {any} val
   */
  set(key, val) {
    if (!(this.max > 0)) return this;
    if (this.has(key) && super.get(key) === val) return this;
    if (this.has(key)) {
      super.delete(key);
    } else if (this.size >= this.max) {
      const eldest = this.keys().next();
      if (!eldest.done) super.delete(eldest.value);
    }
    this.__v = (this.__v || 0) + 1;
    return super.set(key, val);
  }

  /** @param {any} key */
  delete(key) {
    const had = super.delete(key);
    if (had) this.__v = (this.__v || 0) + 1;
    return had;
  }

  clear() {
    this.__v = (this.__v || 0) + (this.size ? 1 : 0);
    return super.clear();
  }
}

/** Zero-allocation dual-32bit FNV-1a hash accumulators for hot memoization keys. */
export function hashCreate() {
  return { h1: 0x811c9dc5 | 0, h2: 0x9e3779b1 | 0 };
}

/**
 * @param {{ h1: number, h2: number }} st
 * @param {any} n
 */
export function hashNum(st, n) {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    const tag = n === undefined ? 0x51a7c3 : n === null ? 0x3b9aca07 : Number.isNaN(n) ? 0x27d4eb2f : n > 0 ? 0x165667b1 : 0x4cf5ad43;
    st.h1 = Math.imul(st.h1 ^ tag, 0x01000193);
    st.h2 = Math.imul(st.h2 ^ (tag ^ 0xa5a55a5a), 0x85ebca6b);
    return;
  }
  const lo = n | 0;
  const hi = Math.floor(n / 4294967296) | 0;
  const frac = Math.round((n - Math.trunc(n)) * 1e6) | 0;
  st.h1 = Math.imul(st.h1 ^ lo, 0x01000193);
  st.h1 = Math.imul(st.h1 ^ hi, 0x01000193);
  st.h1 = Math.imul(st.h1 ^ frac, 0x01000193);
  st.h2 = Math.imul(st.h2 ^ (lo + 0x9e3779b9), 0x85ebca6b);
  st.h2 = Math.imul(st.h2 ^ (hi ^ frac), 0xc2b2ae35);
}

/**
 * @param {{ h1: number, h2: number }} st
 * @param {any} s
 */
export function hashStr(st, s) {
  if (s == null) {
    hashNum(st, null);
    return;
  }
  const str = typeof s === "string" ? s : String(s);
  hashNum(st, str.length);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    st.h1 = Math.imul(st.h1 ^ c, 0x01000193);
    st.h2 = Math.imul(st.h2 ^ (c + i), 0x85ebca6b);
  }
}

/**
 * @param {{ h1: number, h2: number }} st
 * @param {any} v
 */
export function hashVal(st, v) {
  if (v === undefined) { hashNum(st, 0x101); return; }
  if (v === null) { hashNum(st, 0x102); return; }
  const t = typeof v;
  if (t === "boolean") { hashNum(st, v ? 0x103 : 0x104); return; }
  if (t === "number") { hashNum(st, 0x105); hashNum(st, v); return; }
  hashNum(st, 0x106);
  hashStr(st, v);
}

const ICON_MEMO_MAX = 512;
/** @type {LruMap | null} */
let iconMemoPlain = null;

/**
 * @param {any} rawId
 * @param {any} [customMap]
 * @returns {string}
 */
export const resolveIconName = (rawId, customMap) => {
  if (customMap === undefined || customMap === null) {
    iconMemoPlain ??= new LruMap(ICON_MEMO_MAX);
    const hit = iconMemoPlain.get(rawId ?? "");
    if (hit !== undefined) return hit;
    return iconMemoPlain.put(rawId ?? "", resolveIconNameRaw(rawId, customMap));
  }
  const ver = customMap._hmVer;
  if (typeof ver !== "number") return resolveIconNameRaw(rawId, customMap);
  let memo = customMap.__memo;
  if (!memo || customMap.__memoVer !== ver) {
    memo = new LruMap(ICON_MEMO_MAX);
    customMap.__memo = memo;
    customMap.__memoVer = ver;
  }
  const mkey = `${String(rawId ?? "")}`;
  const hit = memo.get(mkey);
  if (hit !== undefined) return hit;
  return memo.put(mkey, resolveIconNameRaw(rawId, customMap));
};

/**
 * @param {any} rawId
 * @param {any} [customMap]
 * @returns {string}
 */
const resolveIconNameRaw = (rawId, customMap) => {
  const s = String(rawId || "").toLowerCase().replace(/^remote-magpie\//, "");
  const mapped = customMap?.get(s) || customMap?.get(rawId);
  if (mapped && (PNG_ICONS.has(mapped) || MONO_SVGS.has(mapped))) return mapped;
  if (Object.prototype.hasOwnProperty.call(BUILTIN_ICONS, s)) return BUILTIN_ICONS[s];
  const alias = Object.prototype.hasOwnProperty.call(CLI_AGENT_ALIASES, s) ? CLI_AGENT_ALIASES[s] : "";
  if (alias && Object.prototype.hasOwnProperty.call(BUILTIN_ICONS, alias)) return BUILTIN_ICONS[alias];
  for (const [re, ic] of EXTRA_ICON_PATTERNS) if (re.test(s)) return ic;
  for (const [re, ic] of ICON_PATTERNS) if (re.test(s)) return ic;
  return "generic";
};

/**
 * @param {string} n
 * @param {number} size
 * @param {any} color
 */
export const iconNamed = (n, size, color) => {
  if (PNG_ICONS.has(n)) return image(`mods/routing/icons/${n}.png`).size(size).flex_none();
  return svg(`mods/routing/icons/${n}.svg`).size(size).flex_none().text_color(color);
};
/**
 * @param {any} id
 * @param {number} size
 * @param {any} color
 * @param {any} [customMap]
 */
export const iconEl = (id, size, color, customMap) => iconNamed(resolveIconName(id, customMap), size, color);

/** @param {any} name */
export const provLabel = (name) => String(name ?? "").replace(/\s*\(local\b[^)]*\)\s*$/i, "") || String(name ?? "");

const PUBLIC_PROVIDER_LABELS = new Set([
  "google ai studio", "ai studio", "lm studio", "cherry studio",
  "openai", "openai codex", "anthropic", "claude", "google", "gemini", "gemini web",
  "vertex ai", "google cloud", "openrouter", "github copilot", "copilot",
  "deepseek", "qwen", "alibaba cloud", "bailian", "stepfun", "kimi", "kimi code",
  "moonshot", "minimax", "zhipu", "chatglm", "doubao", "volcengine", "arkapi",
  "siliconflow", "siliconcloud", "cloudflare", "workers ai", "ollama", "mistral",
  "xai", "grok", "groq", "perplexity", "together", "fireworks", "deepinfra",
  "cohere", "cerebras", "sambanova", "huggingface", "bedrock", "azure", "nvidia",
  "antigravity", "workbuddy", "workbuddy ai", "codebuddy", "cursor", "devin", "windsurf",
]);

/**
 * Return a safe provider display name, hiding identities, URLs and non-local hosts in Masked mode.
 * @param {any} id
 * @param {any} [name]
 * @param {boolean} [masked]
 * @param {unknown} [extraHost]
 */
export const safeProviderName = (id, name, masked = false, extraHost = "", extraRedact = null) => {
  const label = provLabel(name || id);
  if (!masked || PUBLIC_PROVIDER_LABELS.has(label.trim().toLowerCase())) return label;
  return (label.includes("@") || label.includes("://") || redactDisplayText(label, extraHost, extraRedact) !== label) ? "Provider" : label;
};

const TITLE_MEMO = new LruMap(512);
/** @param {any} s */
export const titleCase = (s) => {
  const raw = String(s || "");
  const hit = TITLE_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const out = raw.replace(/\b([a-z])([a-z]*)\b/g, (_, a, b) => a.toUpperCase() + b);
  TITLE_MEMO.put(raw, out);
  return out;
};

export const AGENT_LABELS = Object.assign(Object.create(null), {
  claude: "Claude", "claude-code": "Claude",
  codex: "Codex", alma: "Alma",
  magpie: "Magpie", "remote-magpie": "Magpie",
  gemini: "Gemini", "gemini-cli": "Gemini",
  cursor: "Cursor", "cursor-local": "Cursor", opencode: "OpenCode",
  workbuddy: "WorkBuddy", "workbuddy-ai": "WorkBuddy",
  codebuddy: "CodeBuddy", windsurf: "Windsurf",
  roocode: "RooCode", cline: "Cline",
  copilot: "Copilot", "copilot-app": "Copilot", "copilot-jetbrains": "Copilot", githubcopilot: "Copilot",
  kiro: "Kiro", kirocrew: "Kiro Crew", devin: "Devin", crush: "Crush",
  goose: "Goose", trae: "Trae",
  agy: "Agy", "agy-cli": "Agy", antigravity: "Antigravity",
  pi: "Pi", "pi-desktop": "Pi Desktop", pig: "Pig",
  omp: "OMP", omo: "OMO", dsh: "DSH", "deepseek-harness": "DSH", "ds-bot": "DS Bot",
  aionui: "AionUi", "air-ide": "Air", astrbot: "AstrBot", atomcode: "AtomCode",
  catpaw: "CatPaw", "cc-haha": "cc-haha", cherrystudio: "Cherry Studio",
  "cherry-studio": "Cherry Studio", commandcode: "Command Code",
  "craft-agents": "Craft Agents", deveco: "DevEco", dimcode: "DimCode", fx: "fx",
  "grok-app": "Grok", "grok-build": "Grok", hanako: "OpenHanako", jcode: "jcode",
  "kimi-code": "Kimi Code", "kimi-code-desktop": "Kimi Code",
  liveagent: "LiveAgent", lobehub: "LobeHub", mimocode: "MiMo Code",
  "minimax-code": "MiniMax Code", miniq: "miniQ", morph: "Mister Morph",
  mothx: "MothX", mu: "mu", muse: "Muse Code", nanobot: "nanobot",
  newmax: "NewMax", "nowledge-mem": "Nowledge Mem", oi: "oi",
  "open-code-review": "Open Code Review", openbot: "OpenBot",
  openchamber: "OpenChamber", openclaw: "OpenClaw", openmausbot: "OpenMausBot",
  openpencil: "OpenPencil", popagent: "PopAgent", "prime-agent": "Prime Agent",
  "qoder-cn": "Qoder CN", qwenpaw: "QwenPaw", stepcode: "StepCode",
  t3code: "T3 Code", "tuanjie-cowork": "Tuanjie Cowork",
  vscode: "VS Code", "vscode-insiders": "VS Code", vscodium: "VSCodium",
  zcode: "ZCode", "zoo-code": "Zoo Code",
});

/** @param {any} id */
export const agentLabel = (id) => {
  const raw = String(id || "");
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (Object.hasOwn(AGENT_LABELS, lower)) return AGENT_LABELS[lower];
  return raw.charAt(0).toUpperCase() + raw.slice(1);
};

export const CLI_AGENT_ALIASES = Object.assign(Object.create(null), {
  "claude-code": "claude", claudecode: "claude", cc: "claude",
  "gemini-cli": "gemini", "agy-cli": "agy",
  "deepseek-harness": "dsh",
  githubcopilot: "copilot", oc: "opencode", factory: "droid",
});

export const CLI_AGENTS = new Set([
  "agy", "aionui", "air", "air-ide", "alma", "ante", "antigravity", "aside",
  "astrbot", "atomcode", "avibe", "bub", "cc-haha", "cherrystudio", "cindy",
  "claude", "claude-desktop", "claude-science", "cline", "codebuddy", "codex",
  "commandcode", "copilot", "copilot-app", "copilot-jetbrains", "craft-agents",
  "crush", "cursor", "cursor-local", "deveco", "devin", "dim", "droid", "ds-bot",
  "dsh", "empryo", "feynman", "fx", "gemini", "goose", "grok", "grok-app",
  "grok-build", "hanako", "hermes", "jcode", "kigi", "kimi", "kimi-code",
  "kirocrew", "kun", "liveagent", "lody", "mimocode", "minimax-code", "miniq",
  "morph", "mothx", "mu", "muse", "nanobot", "newmax", "nowledge-mem",
  "obsidian", "oi", "omo", "omp", "open-code-review", "openbot", "openchamber",
  "openclaw", "opencode", "openmausbot", "openpencil", "orca", "paimon",
  "paseo", "pencil", "penguin", "pi", "pi-desktop", "pig", "popagent",
  "prime-agent", "qoder", "qoder-cn", "qwen", "qwenpaw", "raycast", "reasonix",
  "shelley", "snow", "stepcode", "t3code", "tinycast", "tuanjie-cowork", "vibe",
  "vscode", "vscode-insiders", "vscodium", "workbuddy", "workbuddy-ai", "wox",
  "zcode", "zed", "zoo-code",
]);

/** @param {any} id */
export const resolveCliAgent = (id) => {
  const raw = String(id || "").trim().toLowerCase();
  if (!raw) return "";
  const canonical = Object.hasOwn(CLI_AGENT_ALIASES, raw) ? CLI_AGENT_ALIASES[raw] : raw;
  return CLI_AGENTS.has(canonical) ? canonical : "";
};

/**
 * @param {any} err
 * @param {boolean} [masked]
 */
export const shortQuotaError = (err, masked) => {
  const raw = String(err || "").trim();
  if (!raw) return "";
  if (!masked) return raw;
  const code = /\b([45]\d{2})\b/.exec(raw)?.[1];
  return code ? `Error (${code})` : "Error (masked)";
};

/**
 * @param {any} model
 * @param {any} [provider]
 * @param {any} [acct]
 */
export const shortModelName = (model, provider, acct) => {
  const m = String(model || "").trim();
  if (!m) return "";
  const slash = m.indexOf("/");
  if (slash > 0) {
    const prefix = m.slice(0, slash).toLowerCase();
    const rest = m.slice(slash + 1);
    if (rest && (prefix === String(provider || "").toLowerCase() || prefix === String(acct || "").toLowerCase())) {
      return rest;
    }
  }
  return m;
};

export const HTTP_REASONS = Object.assign(Object.create(null), {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  408: "Timeout", 429: "Rate Limit", 500: "Server Error", 502: "Bad Gateway",
  503: "Unavailable", 504: "Gateway Timeout", 529: "Overloaded",
});

export const PROMPT_PART_COLORS = Object.assign(Object.create(null), {
  system: "#64748b", tools: "#8b5cf6", skills: "#06b6d4",
  memory: "#10b981", results: "#f59e0b", chat: "#3b82f6",
});

export const PROMPT_PART_NAMES = Object.assign(Object.create(null), {
  system: "sys", tools: "tools", skills: "skills",
  memory: "mem", results: "results", chat: "chat",
});

/** @param {any} s */
export const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
/** @param {any} s */
export const shellQuote = (s) => `'${String(s ?? "").replace(/'/g, "'\\''")}'`;

/** @param {any} stdout */
export const parseAgentStatus = (stdout) => {
  for (const raw of stripAnsi(stdout).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.startsWith("  ") || /^\s*(magpie:|20\d\d\/|!)/.test(line)) continue;
    const effortMatch = /·\s*effort\s+([a-z0-9_-]+)/i.exec(line);
    const cols = line.trim().split(/\s{2,}/);
    const modelRaw = cols[1] && cols[1] !== "—" && !cols[1].startsWith("http") ? cols[1].trim() : "";
    return {
      model: modelRaw.replace(/^magpie\//, ""),
      effort: effortMatch ? effortMatch[1].toLowerCase() : "",
    };
  }
  return { model: "", effort: "" };
};

const MODEL_EFFORTS_RE = /^(?:(?:off|none|min|minimal|low|med|medium|normal|default|high|xhigh|x-high|extra-high|extra_high|extrahigh|max|ultra)\/)+(?:off|none|min|minimal|low|med|medium|normal|default|high|xhigh|x-high|extra-high|extra_high|extrahigh|max|ultra)$/i;

/** @param {any} stdout */
export const parseAgentModels = (stdout) => {
  const models = [];
  const seen = new Set();
  for (const raw of stripAnsi(stdout).split(/\r?\n/)) {
    if (/^\s+\S+\s+is shown\b/i.test(raw) || /:\s+\d+\s+more models/i.test(raw)) break;
    if (!/^\s{2}\S/.test(raw)) continue;
    const cols = raw.trim().split(/\s{2,}/);
    if (cols.length < 2 || !/^[a-zA-Z0-9._:@-]+\/[a-zA-Z0-9._:@/-]+$/.test(cols[0])) continue;
    const id = cols[0];
    if (seen.has(id)) continue;
    seen.add(id);
    const lastCol = cols[cols.length - 1];
    if (MODEL_EFFORTS_RE.test(lastCol)) {
      const efforts = lastCol.toLowerCase().split("/");
      const mid = cols.slice(1, -1).join("  ").trim();
      models.push({
        id,
        label: mid || shortModelName(id, id.slice(0, id.indexOf("/"))),
        efforts,
      });
    } else {
      models.push({
        id,
        label: cols.slice(1).join("  ").trim(),
        efforts: [],
      });
    }
  }
  return models;
};

/**
 * Parse `magpie profiles` CLI output into `[{ name, active, summary }]`.
 * Matches upstream `"✓ <name>  <summary>"`, `"  <name>  <summary>"`, and `"* <name>  <summary>"`.
 * @param {any} stdout
 */
export const parseMagpieProfiles = (stdout) => {
  const out = [];
  const seen = new Set();
  for (const raw of stripAnsi(stdout).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line || /^\s*$/.test(line)) continue;
    const trimmed = line.trim();
    if (/^(?:magpie:|!|20\d\d\/|no\s+profiles\s+yet\b|no\s+profiles?\b|profiles?\s*:)/i.test(trimmed)) continue;
    let m = /^\s*(?:([✓✔*])\s+)?([^\s:]+)(?:\s{2,}(.+))?$/.exec(line);
    if (!m && !trimmed.includes("·")) {
      m = /^\s*(?:([✓✔*])\s+)?([^\s:]+):\s+(.+)$/.exec(line);
    }
    if (!m) continue;
    const name = m[2];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      active: Boolean(m[1]),
      summary: (m[3] || "").trim(),
    });
  }
  return out;
};

/**
 * Parse `magpie model tier <provider/model>` stdout (`openai/gpt-5: ultrafast`) into `"off"` | `"on"` | `"ultra"` | `""`.
 * @param {any} stdout
 * @returns {"off" | "on" | "ultra" | ""}
 */
export const parseModelTier = (stdout) => {
  for (const raw of stripAnsi(stdout).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /(?:^|:\s*)(usual|normal|off|fast|priority|on|ultrafast|ultra)\s*$/i.exec(line);
    if (!m) continue;
    const v = m[1].toLowerCase();
    if (v === "ultrafast" || v === "ultra") return "ultra";
    if (v === "fast" || v === "priority" || v === "on") return "on";
    return "off";
  }
  return "";
};

/**
 * @param {any} v
 * @returns {number | null}
 */
function parseTimingStampMs(v) {
  if (v == null) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    return (v >= 1e9 && v < 1e11) ? v * 1000 : v;
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return (n >= 1e9 && n < 1e11) ? n * 1000 : n;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * @param {any} r
 * @param {boolean} [isLight]
 */
export const computeTimingPhases = (r, isLight = false) => {
  if (!r?.done || typeof r.ms === "boolean") return [];
  const rawTotal = Number(r.ms);
  if (!Number.isFinite(rawTotal) || !(rawTotal > 0)) return [];
  const total = Math.round(rawTotal);
  if (!Number.isFinite(total) || total <= 0) return [];
  const tr = r.tries?.[r.tries.length - 1];
  const rawMask = Number(r.masking || 0);
  const mask = Number.isFinite(rawMask) ? Math.max(0, Math.round(rawMask)) : 0;
  const netObj = tr?.net;
  const tlsAndConn = netObj ? ((netObj.pool || ((netObj.dns || 0) + (netObj.connect || 0) + (netObj.tls || 0))) + (netObj.send || 0) + (netObj.wait || 0)) : 0;
  let net = Number.isFinite(tlsAndConn) ? Math.max(0, Math.round(tlsAndConn)) : 0;
  const frMs = parseTimingStampMs(r.firstReasoning);
  const ftMs = parseTimingStampMs(r.firstText);
  let think = 0;
  if (frMs != null && ftMs != null && ftMs > frMs) {
    think = Math.min(total, Math.round(ftMs - frMs));
  } else if (frMs != null && ftMs == null && Number(r.reasoning) > 0) {
    const startMs = parseTimingStampMs(r.time);
    const doneAtMs = parseTimingStampMs(r.doneAt)
      ?? (frMs >= 1e11 ? (startMs != null && startMs >= 1e11 ? startMs + total : null) : total);
    if (doneAtMs != null && Number.isFinite(doneAtMs) && doneAtMs > frMs) {
      think = Math.min(total, Math.max(0, Math.round(doneAtMs - frMs)));
    }
  }
  const rawFlow = Number(r.flow);
  let stream = (Number.isFinite(rawFlow) && rawFlow > 0) ? Math.round(rawFlow) : 0;
  const ttftRaw = (r.ttft != null && r.ttft !== "" && typeof r.ttft !== "boolean") ? Number(r.ttft) : NaN;
  const ttftNum = (Number.isFinite(ttftRaw) && ttftRaw >= 0) ? ttftRaw : null;
  if (!netObj && ttftNum != null) {
    net = Math.max(0, Math.round(ttftNum - mask));
  }
  if (!stream && ttftNum != null && total > ttftNum + think) {
    stream = Math.max(0, Math.round(total - ttftNum - think));
  }
  /** @type {Array<{ label: string, ms: number, color: import("gpui-kit").Color }>} */
  const raw = /** @type {any} */ ([
    Number.isFinite(mask) && mask >= 20 ? { label: "Mask", ms: mask, color: isLight ? "#94a3b8" : "#475569" } : null,
    Number.isFinite(net) && net >= 20 ? { label: "Net", ms: net, color: "#64748b" } : null,
    Number.isFinite(think) && think >= 20 ? { label: "Think", ms: think, color: "#60a5fa" } : null,
    Number.isFinite(stream) && stream >= 20 ? { label: "Stream", ms: stream, color: isLight ? "#2563eb" : "#3b82f6" } : null,
  ].filter(Boolean));
  if (!raw.length) return [];
  const sum = raw.reduce((s, p) => s + p.ms, 0);
  if (!Number.isFinite(sum) || sum <= 0) return [];
  return raw;
};

/**
 * Light-mode companion of PALETTE: the same twelve hue families, darkened so
 * every swatch keeps >= 4.0:1 contrast against the light panel #f8fafc
 * (>= 4.2:1 against #ffffff). Dark themes stay on PALETTE untouched.
 * @type {import("gpui-kit").Color[]}
 */
export const PALETTE_LIGHT = ["#a04424", "#7a5210", "#655413", "#496718", "#2c6e39", "#136551",
  "#00626b", "#136488", "#2f5c9c", "#4f4f9a", "#6e4390", "#853667"];

const HUE_MEMO = new LruMap(2048);
/**
 * @param {any} id
 * @param {boolean} [isLight] dark by default, keeping PALETTE 100% compatible
 * @returns {import("gpui-kit").Color}
 */
export const hueOf = (id, isLight = false) => {
  const s = String(id || "");
  const key = isLight ? `L\u0000${s}` : `D\u0000${s}`;
  const memo = HUE_MEMO.get(key);
  if (memo !== undefined) return memo;
  return HUE_MEMO.put(key, hueRaw(s, isLight));
};
/**
 * @param {string} s
 * @param {boolean} [isLight]
 * @returns {import("gpui-kit").Color}
 */
const hueRaw = (s, isLight = false) => {
  const palette = isLight ? PALETTE_LIGHT : PALETTE;
  if (Object.prototype.hasOwnProperty.call(HUES, s)) return palette[HUES[s]];
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
};
/** @param {number} k */
export const easeIO = (k) => (1 - Math.cos(Math.PI * k)) / 2;
/** @type {((hex: any, a: number) => import("gpui-kit").Color) & { __memo?: Map<string, import("gpui-kit").Color> }} */
export const rgba = (hex, a) => {
  if (typeof hex !== "string") return /** @type {import("gpui-kit").Color} */ ("#00000000");
  const len = hex.length;
  let isHex = (len === 7 || len === 9) && hex[0] === "#" && hex.charCodeAt(len - 1) > 32;
  let rgb6;
  if (isHex) {
    rgb6 = len === 7 ? hex : hex.slice(0, 7);
  } else {
    const trimmed = hex.trim();
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
    if (hexMatch) {
      isHex = true;
      const h = hexMatch[1];
      rgb6 = (h.length === 3 || h.length === 4)
        ? `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`
        : `#${h.slice(0, 6)}`;
    } else {
      rgb6 = `#${trimmed.slice(1)}`;
    }
  }
  const numA = Number(a);
  const alphaByte = Math.round(Math.max(0, Math.min(1, Number.isFinite(numA) ? numA : 0)) * 255);
  const memo = rgba.__memo ??= new Map();
  const key = `${rgb6}\u0000${alphaByte}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const out = /** @type {import("gpui-kit").Color} */ (`${rgb6}${alphaByte.toString(16).padStart(2, "0")}`);
  if (isHex) {
    if (memo.size >= 4096) {
      const eldest = memo.keys().next();
      if (!eldest.done) memo.delete(eldest.value);
    }
    memo.set(key, out);
  }
  return out;
};
/** @param {any} hex */
export const parseLightHex = (hex) => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
  if (h.length === 8) {
    const a = parseInt(h.slice(6, 8), 16) / 255;
    if (a < 0.5) return null;
  }
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
};
/** @param {any} t */
export const isLightTheme = (t, keys = ["surface", "canvas", "raised", "background"]) => {
  for (const k of keys) {
    const v = parseLightHex(t?.[k]);
    if (v !== null) return v;
  }
  return false;
};
/** @type {any} */
let paletteMemoT = null;
/** @type {{ ok: import("gpui-kit").Color, okDot: import("gpui-kit").Color, warn: import("gpui-kit").Color, pulse: import("gpui-kit").Color, err: import("gpui-kit").Color, light: boolean } | null} */
let paletteMemoVal = null;
/** @param {any} t */
export const statusPalette = (t) => {
  // The memo also re-checks the light flag: a theme object mutated in place
  // (same identity, flipped surface) must not keep a stale palette.
  if (t === paletteMemoT && paletteMemoVal !== null && paletteMemoVal.light === isLightTheme(t)) return paletteMemoVal;
  const out = statusPaletteRaw(t);
  paletteMemoT = t;
  paletteMemoVal = out;
  return out;
};
/**
 * @param {any} t
 * @returns {{ ok: import("gpui-kit").Color, okDot: import("gpui-kit").Color, warn: import("gpui-kit").Color, pulse: import("gpui-kit").Color, err: import("gpui-kit").Color, light: boolean }}
 */
const statusPaletteRaw = (t) => (isLightTheme(t)
  ? { ok: "#15803d", okDot: "#16a34a", warn: "#b45309", pulse: "#d97706", err: "#dc2626", light: true }
  : { ok: "#34d399", okDot: "#34d399", warn: "#d4b06a", pulse: "#facc15", err: "#e26a6a", light: false });

/** @param {any} hex */
export const hexRgb = (hex) => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
/**
 * @param {any} a
 * @param {any} b
 */
export const hexDist = (a, b) => {
  const x = hexRgb(a), y = hexRgb(b);
  if (!x || !y) return null;
  return Math.max(Math.abs(x[0] - y[0]), Math.abs(x[1] - y[1]), Math.abs(x[2] - y[2]));
};
const LAYER_STEP = 6;
/** @type {any} */
let surfaceTokensT = null;
/** @type {any} */
let surfaceTokensBare = null;
/** @type {Record<string, import("gpui-kit").Color> | null} */
let surfaceTokensVal = null;
// Colours the bare memo depends on: a theme object mutated in place (same
// identity, flipped surface/canvas) must not keep a stale panel/card/pill
// background, so the memo also compares a signature of these values.
const SURFACE_TOKEN_KEYS = ["surface", "canvas", "raised", "background", "popover"];
/** @param {any} t */
const surfaceTokenSig = (t) => SURFACE_TOKEN_KEYS.map((k) => String(t?.[k] ?? "")).join("\u0000");
let surfaceTokensSig = "";
/**
 * @param {any} t
 * @param {boolean} [bare]
 * @returns {Record<string, import("gpui-kit").Color>}
 */
export const surfaceTokens = (t, bare) => {
  if (!bare) return {
    panelBg: t.surface, cardBg: t.canvas, stagePillBg: t.canvas,
    chipBg: t.canvas, innerChipBg: t.surface, popBg: t.surface, popWellBg: t.canvas,
  };
  const sig = surfaceTokenSig(t);
  if (t === surfaceTokensT && bare === surfaceTokensBare && sig === surfaceTokensSig && surfaceTokensVal !== null) return surfaceTokensVal;
  const bg = t.background;
  /**
   * @param {any} wanted
   * @param {any[]} others
   */
  const pick = (wanted, others) => {
    const d = hexDist(wanted, bg);
    if (d !== null && d >= LAYER_STEP) return wanted;
    for (const c of others) if (hexDist(c, bg) !== null && /** @type {number} */ (hexDist(c, bg)) >= LAYER_STEP) return c;
    return wanted;
  };
  /**
   * @param {any} wanted
   * @param {any} against
   * @param {any[]} others
   */
  const pick2 = (wanted, against, others) => {
    const d = hexDist(wanted, against);
    if (d !== null && d >= LAYER_STEP) return wanted;
    for (const c of others) {
      const dc = hexDist(c, against);
      if (dc !== null && dc >= LAYER_STEP) return c;
    }
    return null;
  };
  const cardBg = pick(t.canvas, [t.surface, t.raised]);
  const stagePillBg = pick2(t.background, cardBg, [t.raised, t.surface]) ?? cardBg;
  const chipBg = cardBg;
  const innerChipBg = pick2(t.surface, cardBg, [t.background, t.raised]) ?? t.surface;
  const popBg = pick(t.popover ?? t.surface, [t.surface, cardBg]);
  const popWellBg = pick2(t.canvas, popBg, [t.background, t.surface]) ?? cardBg;
  const out = {
    panelBg: bg, cardBg, stagePillBg, chipBg, innerChipBg, popBg, popWellBg,
  };
  surfaceTokensT = t;
  surfaceTokensBare = bare;
  surfaceTokensSig = sig;
  surfaceTokensVal = out;
  return out;
};

// Null-prototype lookup tables: a key like "constructor" or "__proto__"
// coming off the wire must resolve to undefined, never to Object.prototype's
// functions, on the way into a GPUI .child() string.
/** @type {Record<string, string>} */
export const EFFORT_ALIASES = {
  none: "off",
  min: "minimal",
  med: "medium",
  normal: "medium",
  default: "medium",
  "x-high": "xhigh",
  "extra-high": "xhigh",
  extra_high: "xhigh",
  extrahigh: "xhigh",
};
for (const [k, v] of Object.entries(EFFORT_ALIASES)) Object.defineProperty(EFFORT_ALIASES, k, { value: v, enumerable: true, writable: true, configurable: true });
Object.setPrototypeOf(EFFORT_ALIASES, null);

/** @type {Record<string, { color: import("gpui-kit").Color, bold: boolean }>} */
export const EFFORT_STYLES_LIGHT = {
  off: { color: "#64748B", bold: false },
  minimal: { color: "#566B87", bold: false },
  low: { color: "#0284C7", bold: false },
  medium: { color: "#2563EB", bold: false },
  high: { color: "#B45309", bold: true },
  xhigh: { color: "#D94E08", bold: true },
  max: { color: "#DC2E18", bold: true },
  ultra: { color: "#B91C1C", bold: true },
};

/** @type {Record<string, { color: import("gpui-kit").Color, bold: boolean }>} */
export const EFFORT_STYLES_DARK = {
  off: { color: "#7C8496", bold: false },
  minimal: { color: "#93A8C4", bold: false },
  low: { color: "#56B4F9", bold: false },
  medium: { color: "#6088FF", bold: false },
  high: { color: "#FBBF24", bold: true },
  xhigh: { color: "#FB923C", bold: true },
  max: { color: "#F96444", bold: true },
  ultra: { color: "#F4434A", bold: true },
};

/** @param {any} effort */
export function normEffortKey(effort) {
  const raw = String(effort || "").trim().toLowerCase();
  if (!raw) return "";
  // Own-key lookup only: prototype names like "constructor" must never
  // resolve to a function or object on the way into a GPUI .child().
  return Object.prototype.hasOwnProperty.call(EFFORT_ALIASES, raw) ? EFFORT_ALIASES[raw] : raw;
}

/**
 * @param {any} effort
 * @param {boolean} [light]
 * @returns {{ color: import("gpui-kit").Color, bold: boolean }}
 */
export function effortTone(effort, light) {
  const norm = normEffortKey(effort);
  const table = light ? EFFORT_STYLES_LIGHT : EFFORT_STYLES_DARK;
  return (norm && Object.prototype.hasOwnProperty.call(table, norm) ? table[norm] : null)
    || { color: light ? "#64748B" : "#8B949E", bold: false };
}

/** @type {Record<string, string>} */
export const KIND_SHORT_LABELS = {
  guardian: "guard",
  system: "sys",
  ambient_suggestions: "amb",
  ambient_suggestion: "amb",
  ambient_suggestion_safety: "safe",
  title_generation: "title",
  compaction: "cmp",
  subagent: "sub",
};
for (const [k, v] of Object.entries(KIND_SHORT_LABELS)) Object.defineProperty(KIND_SHORT_LABELS, k, { value: v, enumerable: true, writable: true, configurable: true });
Object.setPrototypeOf(KIND_SHORT_LABELS, null);

/** @type {Record<string, string>} */
const KIND_DESCRIPTIONS = {
  routing: "Primary routed request",
  guardian: "Safety / policy guardian check",
  system: "Internal system helper request",
  ambient_suggestions: "Background ambient suggestion generation",
  ambient_suggestion: "Background ambient suggestion generation",
  ambient_suggestion_safety: "Safety check for ambient suggestions",
  title_generation: "Conversation title generation",
  compaction: "Context compaction / summarization",
  subagent: "Delegated subagent turn",
};
for (const [k, v] of Object.entries(KIND_DESCRIPTIONS)) Object.defineProperty(KIND_DESCRIPTIONS, k, { value: v, enumerable: true, writable: true, configurable: true });
Object.setPrototypeOf(KIND_DESCRIPTIONS, null);

/** @param {any} kind */
export function shortKindLabel(kind) {
  const k = String(kind || "").trim().toLowerCase();
  if (!k || k === "routing") return "";
  // Own-key lookup only: prototype names must never return a function.
  return Object.prototype.hasOwnProperty.call(KIND_SHORT_LABELS, k) ? KIND_SHORT_LABELS[k] : k;
}

/**
 * True when the kind has a known short label. Unknown custom kinds draw their
 * raw text, so Masked mode must redact them; known kinds draw the safe short
 * label regardless of masking.
 * @param {any} kind
 */
export function kindHasShortLabel(kind) {
  const k = String(kind || "").trim().toLowerCase();
  return Boolean(k) && k !== "routing" && Object.prototype.hasOwnProperty.call(KIND_SHORT_LABELS, k);
}

/** @param {any} kind */
export function describeRouteKind(kind) {
  const k = String(kind || "").trim().toLowerCase();
  if (!k) return "";
  return Object.prototype.hasOwnProperty.call(KIND_DESCRIPTIONS, k) ? KIND_DESCRIPTIONS[k] : "Request category";
}

/**
 * The kind a row's filter key carries: the raw string, trimmed only, with the
 * original casing preserved so a redaction rule that is case-sensitive (the
 * username-path rule) still sees the text as written.
 * @param {any} r
 * @returns {string}
 */
export function rawKindKey(r) {
  return String(r?.kind ?? "").trim();
}

/** @param {any} r */
export function normalizeSourceId(r) {
  const sess = String(r?.session ?? "").trim();
  if (sess) return sess;
  return String(r?.conv ?? "").trim();
}

/** @param {any} r */
export function routeSourceInfo(r) {
  const rawId = normalizeSourceId(r);
  const isSession = Boolean(String(r?.session ?? "").trim());
  const kind = String(r?.kind || "").trim().toLowerCase();
  const kindLabel = shortKindLabel(kind);
  const tierRaw = String(r?.tier || "").trim().toLowerCase();
  const isFast = tierRaw === "priority" || tierRaw === "fast";
  const turn = Number(r?.affinity?.turn || 0);
  return { rawId, isSession, color: "", kind, kindLabel, isFast, turn };
}

/**
 * Theme-aware colour of a row's source bar (or neutral grey when the row has
 * no source). The row cache keeps only raw fields, so the theme must be
 * applied at render time.
 * @param {ReturnType<typeof routeSourceInfo>} src
 * @param {boolean} [isLight]
 * @returns {import("gpui-kit").Color}
 */
export function routeSourceColor(src, isLight = false) {
  return src?.rawId ? hueOf(src.rawId, isLight) : "#64748B";
}

/**
 * @param {any} r
 * @param {string | null | undefined} tag
 */
export function matchesRouteTag(r, tag) {
  const raw = String(tag || "").trim();
  if (!raw) return true;
  const idx = raw.indexOf(":");
  if (idx <= 0) return true;
  const ns = raw.slice(0, idx);
  const val = raw.slice(idx + 1).trim().toLowerCase();
  if (!val) return true;
  if (ns === "kind") {
    const k = String(r?.kind || "").trim().toLowerCase();
    return Boolean(k) && k === val;
  }
  if (ns === "affinity") {
    if (!r?.affinity) return false;
    if (val === "kept") return Boolean(r.affinity.kept);
    if (val.startsWith("why:")) {
      if (r.affinity.kept) return false;
      const w = val.slice(4).trim();
      const why = String(r.affinity.why || "").trim().toLowerCase();
      return (why || "rerouted") === (w || "rerouted");
    }
    return false;
  }
  if (ns === "effort") {
    return Boolean(String(r?.effort || "").trim()) && normEffortKey(r.effort) === val;
  }
  if (ns === "tier") {
    const t = String(r?.tier || "").trim().toLowerCase();
    return val === "fast" ? routeSourceInfo(r).isFast : (Boolean(t) && t === val);
  }
  if (ns === "masked") {
    return Number(r?.masked?.n || 0) > 0;
  }
  if (ns === "folder") {
    const f = String(r?.folder || "").trim().toLowerCase();
    return Boolean(f) && f === val;
  }
  if (ns === "routing") {
    const rt = String(r?.group?.routing || "").trim().toLowerCase();
    return Boolean(rt) && rt === val;
  }
  return true;
}

/**
 * Compact workspace folder badge label (keeps at most the trailing 2 path segments).
 * @param {any} folder
 * @returns {string}
 */
export function routeFolderLabel(folder) {
  const norm = String(folder || "").trim().replace(/\\+/g, "/").replace(/\/+$/, "");
  if (!norm) return "";
  const segs = norm.split("/").filter(Boolean);
  if (!segs.length) return norm;
  return segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : segs[0];
}

/**
 * The `affinity:*` tag a row offers: `affinity:kept` only for a kept seat,
 * otherwise the reroute reason under its own `affinity:why:<why>` key. An
 * all-blank `why` falls back to the default reason without inventing an
 * empty tag value.
 * @param {any} r
 * @returns {string}
 */
export function routeAffinityTag(r) {
  if (!r?.affinity) return "";
  if (r.affinity.kept) return "affinity:kept";
  const why = String(r.affinity.why || "").trim().toLowerCase();
  return `affinity:why:${why || "rerouted"}`;
}

/** @param {string | null | undefined} tag */
export function formatRouteTagLabel(tag) {
  const raw = String(tag || "").trim();
  if (!raw) return "";
  const idx = raw.indexOf(":");
  if (idx <= 0) return "";
  const ns = raw.slice(0, idx);
  const val = raw.slice(idx + 1).trim().toLowerCase();
  if (!val) return "";
  if (ns === "kind") {
    return val === "routing" ? "routing"
      : (Object.prototype.hasOwnProperty.call(KIND_SHORT_LABELS, val) ? KIND_SHORT_LABELS[val] : val);
  }
  if (ns === "affinity") {
    // `affinity:kept` names Boolean(r.affinity.kept) only; a reroute reason
    // keeps its own `affinity:why:<why>` key so the two never collide.
    if (val === "kept") return "Affinity kept";
    if (val.startsWith("why:")) return `Affinity: ${val.slice(4).trim() || "rerouted"}`;
    return `Affinity: ${val}`;
  }
  if (ns === "effort") return `effort ${val}`;
  if (ns === "tier") return val === "fast" ? "Fast" : val;
  if (ns === "masked") return "masked";
  if (ns === "folder") return routeFolderLabel(raw.slice(idx + 1).trim()) || val;
  if (ns === "routing") return `route ${val}`;
  return "";
}

/** @param {any} n */
export function fmtTokValue(n) {
  if (!n) return "—";
  if (!Number.isFinite(Number(n))) return "—";
  if (n >= 999500) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

/** @param {any} ms */
export function fmtMsValue(ms) {
  if (ms == null || typeof ms === "boolean") return "—";
  if (typeof ms === "string" && !ms.trim()) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 59950) return `${(n / 60000).toFixed(1)}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
  return `${n}ms`;
}

/** @param {number} ms */
export function fmtElapsedValue(ms) {
  if (!Number.isFinite(ms)) return "—";
  if (ms < 1000) return "<1s";
  if (ms < 60000) return `${Math.floor(ms / 1000)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

/** @param {any} r */
export function toksPerSValue(r) {
  const out = Number(r?.out ?? 0), ms = Number(r?.ms ?? 0);
  if (!Number.isFinite(ms) || !Number.isFinite(out) || ms <= 0 || out <= 0) return "—";
  const rawTtft = Number(r?.ttft ?? 0);
  const ttft = Number.isFinite(rawTtft) ? Math.max(0, Math.min(ms, rawTtft)) : 0;
  const tail = ms - ttft;
  const gen = tail >= 500 && tail >= ms * 0.25 ? tail : ms;
  return `${Math.max(1, Math.round(out / (gen / 1000)))} tok/s`;
}

/** @param {any} r */
export function routeUsageTotals(r) {
  let sumIn = 0, sumOut = 0, sumReason = 0, cacheRead = 0, cacheWrite = 0;
  const usageList = Array.isArray(r?.usage) ? r.usage : (r?.usage && typeof r.usage === "object" ? [r.usage] : []);
  for (const u of usageList) {
    if (!u || typeof u !== "object") continue;
    if (Number.isFinite(u.in) && u.in > 0) sumIn += u.in;
    if (Number.isFinite(u.out) && u.out > 0) sumOut += u.out;
    if (Number.isFinite(u.reasoning) && u.reasoning > 0) sumReason += u.reasoning;
    if (Number.isFinite(u.cache_read) && u.cache_read > 0) cacheRead += u.cache_read;
    if (Number.isFinite(u.cache_write) && u.cache_write > 0) cacheWrite += u.cache_write;
  }
  const topIn = Number.isFinite(r?.in) && r.in > 0 ? r.in : 0;
  const topOut = Number.isFinite(r?.out) && r.out > 0 ? r.out : 0;
  const topReason = Number.isFinite(r?.reasoning) && r.reasoning > 0 ? r.reasoning : 0;
  const topCached = Number.isFinite(r?.cached) && r.cached > 0 ? r.cached : 0;
  return {
    input: Math.max(sumIn, topIn),
    output: Math.max(sumOut, topOut),
    reasoning: Math.max(sumReason, topReason),
    cacheRead: Math.max(cacheRead, topCached),
    cacheWrite,
  };
}

/** @param {any} r */
export function cacheHitValue(r) {
  let prompt = 0, read = 0;
  const usageList = Array.isArray(r?.usage) ? r.usage : (r?.usage && typeof r.usage === "object" ? [r.usage] : []);
  for (const u of usageList) {
    if (!u || u.cache_unknown) continue;
    const uIn = Number.isFinite(u.in) && u.in > 0 ? u.in : 0;
    const uRead = Number.isFinite(u.cache_read) && u.cache_read > 0 ? u.cache_read : 0;
    const uWrite = Number.isFinite(u.cache_write) && u.cache_write > 0 ? u.cache_write : 0;
    read += uRead;
    prompt += uIn + uRead + uWrite;
  }
  if (!Number.isFinite(prompt) || prompt <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((read / prompt) * 100)));
}

/**
 * Normalize a route timestamp (ISO string, epoch sec/ms, or local `"HH:MM:SS"`) into a valid ISO string.
 * When `"HH:MM:SS"` lands more than 60s ahead of `nowMs`, steps back one local calendar day.
 * @param {any} rawTime
 * @param {number} [nowMs]
 * @returns {string}
 */
export function normalizeRouteTimestamp(rawTime, nowMs = Date.now()) {
  if (rawTime == null || rawTime === "" || typeof rawTime === "boolean") return "";
  if (typeof rawTime === "number") {
    if (!Number.isFinite(rawTime)) return "";
    const d = new Date(rawTime >= 1e9 && rawTime < 1e11 ? rawTime * 1000 : rawTime);
    return Number.isFinite(d.getTime()) ? d.toISOString() : "";
  }
  const s = String(rawTime).trim();
  if (!s) return "";
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return "";
    const d = new Date(n >= 1e9 && n < 1e11 ? n * 1000 : n);
    return Number.isFinite(d.getTime()) ? d.toISOString() : "";
  }
  const hm = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(s);
  if (hm) {
    const hh = Number(hm[1]), mm = Number(hm[2]), ss = Number(hm[3]);
    const msPart = hm[4] ? Number(hm[4].padEnd(3, "0")) : 0;
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59) {
      const ref = Number.isFinite(nowMs) ? nowMs : Date.now();
      const d = new Date(ref);
      d.setHours(hh, mm, ss, msPart);
      if (d.getTime() > ref + 60_000) d.setDate(d.getDate() - 1);
      return Number.isFinite(d.getTime()) ? d.toISOString() : "";
    }
  }
  const ts = Date.parse(s);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : "";
}

/**
 * Monotonic numeric ordering key for route objects or route IDs (supports numeric IDs and Base-36 IDs like `"1"`, `"a"`, `"10"`, `"1a"`).
 * @param {any} r
 * @returns {number}
 */
export function routeOrderKey(r) {
  if (r && typeof r === "object") {
    if (typeof r._order === "number" && Number.isFinite(r._order)) return r._order;
    return routeOrderKey(r.id);
  }
  if (typeof r === "number" && Number.isFinite(r)) return r;
  const s = String(r ?? "").trim();
  if (!s) return 0;
  if (/^[0-9a-z]+$/i.test(s) && s.length <= 10) {
    const b36 = parseInt(s, 36);
    if (Number.isFinite(b36)) return b36;
  }
  const tail = /(\d+)$/.exec(s);
  if (tail) {
    const tn = Number(tail[1]);
    if (Number.isFinite(tn)) return tn;
  }
  return 0;
}

/**
 * Format an ISO or `"HH:MM:SS"` timestamp safely as HH:MM:SS, returning "" for invalid timestamps.
 * @param {any} iso
 * @returns {string}
 */
export function fmtRouteTime(iso) {
  if (!iso) return "";
  let d = new Date(iso);
  if (!Number.isFinite(d.getTime())) {
    const norm = normalizeRouteTimestamp(iso);
    if (!norm) return "";
    d = new Date(norm);
    if (!Number.isFinite(d.getTime())) return "";
  }
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

/**
 * Compute non-negative elapsed milliseconds from an ISO or `"HH:MM:SS"` timestamp safely.
 * @param {number} now
 * @param {any} iso
 * @returns {number}
 */
export function elapsedSinceIso(now, iso) {
  let ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts) && iso) {
    const norm = normalizeRouteTimestamp(iso, now);
    ts = norm ? Date.parse(norm) : NaN;
  }
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, now - ts);
}

/**
 * Validate CLI tokens passed to `magpie` so empty, control-char, whitespace, `-` flag, or shell/cmd metacharacter strings are rejected.
 * @param {unknown} v
 * @returns {v is string}
 */
export function isSafeCliToken(v) {
  return typeof v === "string" && /^(?:~[A-Za-z0-9._-]+\/)?[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/.test(v);
}

/**
 * Compute remaining percentage [0..100] for one quota window object. A value
 * that is not a finite number is unknown, so it yields `null` — never 0,
 * which would read as exhausted.
 * @param {any} w
 * @returns {number|null}
 */
export function winLeftValue(w) {
  if (w?.unlimited) return 100;
  if (w?.remaining == null && w?.used == null) return 100;
  // Number("") and Number(false) are 0, which would read as a false
  // Exhausted: only a real number or a non-empty numeric string counts.
  const num = (/** @type {any} */ v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) ? Number(v) : NaN;
  const left = w?.remaining != null ? num(w.remaining) : 100 - num(w.used);
  return Number.isFinite(left) ? Math.max(0, Math.min(100, left)) : null;
}

/**
 * Build unified progress-bar visuals for both the expanded quota panel and collapsed hover card.
 * @param {any} w
 * @param {{ ok: import("gpui-kit").Color, okDot?: import("gpui-kit").Color, warn: import("gpui-kit").Color, err: import("gpui-kit").Color }} pal
 */
export function quotaWindowBarSpec(w, pal) {
  const left = winLeftValue(w);
  if (left == null || !Number.isFinite(left)) {
    // Unknown usage: a muted "—" bar, never "Exhausted" and never green.
    const unknown = pal.muted || pal.dim || pal.text || (pal.light ? "#64748b" : "#94a3b8");
    return { left: null, frac: 0, exhausted: false, valText: "—", color: unknown, barColor: unknown };
  }
  const pct = Math.max(0, Math.round(left));
  const exhausted = !w?.unlimited && pct <= 0;
  const frac = w?.unlimited ? 1 : exhausted ? 0 : Math.max(0, Math.min(1, left / 100));
  const color = w?.unlimited ? pal.ok : pct < 10 ? pal.err : pct < 30 ? pal.warn : pal.ok;
  const okFill = pal.okDot || pal.ok;
  const barColor = w?.unlimited ? okFill : pct < 10 ? pal.err : pct < 30 ? pal.warn : okFill;
  const valText = w?.unlimited ? "Unlimited" : exhausted ? "Exhausted" : `${pct}%`;
  return { left, frac, exhausted, color, barColor, valText };
}

/**
 * Resolve effective plan tier label for an upstream seat or quota entry.
 * Uses explicit `rawPlan` when present; falls back to `"API"` for API-key
 * configured providers (`kind` is `key`/`api*`, or a userless
 * `plan`/`balance`/`provider`). A `provider` kind WITH a named user is
 * never force-labeled "API": a custom provider with a user must not be
 * mislabeled as an API key.
 * @param {any} rawPlan
 * @param {any} kind
 * @param {boolean} [hasUser]
 */
export function resolveEffectivePlan(rawPlan, kind, hasUser = false) {
  const direct = String(rawPlan || "").trim();
  if (direct) return direct;
  const k = String(kind || "").trim().toLowerCase();
  // The upstream Magpie real API key is `kind: "key"`: even a named key with
  // a user is an API seat, never a subscription tier.
  if (k === "key" || k === "api" || k === "api_key" || k === "apikey") return "API";
  if (!hasUser && (k === "plan" || k === "balance" || k === "provider")) return "API";
  return "";
}

/**
 * Resolve subscription tier styling (neutral capsule box + restrained semantic text ink)
 * for Quota rows, hover cards, request try rows, and Stage top-right corner pips.
 * @param {any} plan
 * @param {boolean} [light]
 */
export function planTierSpec(plan, light = false) {
  const raw = String(plan || "").trim();
  if (!raw) return null;
  const lc = raw.toLowerCase().replace(/_+/g, " ");
  const core = lc.replace(/\s+(?:plan|tier)$/, "").trim();
  if (!core || /^(?:none|null|undefined|unset|unknown|n\/a|na|error|err|oauth|-+|—+)$/i.test(core)) {
    return null;
  }
  const label = (lc === "api" || lc === "payg")
    ? lc.toUpperCase()
    : raw.replace(/_+/g, " ").replace(/\b([a-z])([a-z]*)\b/g, (_, ch, rest) => ch.toUpperCase() + rest);
  const box = light
    ? { bg: "#f3f4f6", border: "#d8dce3", cornerBg: "#f5f6f8", cornerBorder: "#d2d6de" }
    : { bg: "#21252e", border: "#323844", cornerBg: "#21252e", cornerBorder: "#343a46" };
  if (/(?:^|[^a-z])(max(?:\s*\d+x)?|ultra(?:\s*\d+x)?)(?:$|[^a-z])/.test(lc)) {
    const corner = /(?:^|[^a-z])ultra(?:\s*\d+x)?(?:$|[^a-z])/.test(lc) ? "ULTRA" : "MAX";
    return { label, corner, tier: "max", isBasic: false, bold: true, color: light ? "#9a5812" : "#e2a84b", ...box };
  }
  if (/\b(scale|vip)\b/.test(lc)) {
    const corner = /\bvip\b/.test(lc) ? "VIP" : "SCALE";
    return { label, corner, tier: "max", isBasic: false, bold: true, color: light ? "#9a5812" : "#e2a84b", ...box };
  }
  if (/\bpro\b/.test(lc)) {
    return { label, corner: "PRO", tier: "pro", isBasic: false, bold: false, color: light ? "#434e9e" : "#9da8f2", ...box };
  }
  if (/\b(team|enterprise|business|org)\b/.test(lc)) {
    const corner = /\benterprise\b/.test(lc) ? "ENT" : /\bbusiness\b/.test(lc) ? "BIZ" : "TEAM";
    return { label, corner, tier: "team", isBasic: false, bold: false, color: light ? "#1b6b63" : "#68c4b8", ...box };
  }
  if (/\bplus\b/.test(lc)) {
    return { label, corner: "PLUS", tier: "plus", isBasic: false, bold: false, color: light ? "#1e5f8a" : "#70b5e6", ...box };
  }
  if (/\b(api|payg|pay[- ]as[- ]you[- ]go)\b/.test(lc)) {
    // The Stage border-notch label keeps the API tier quiet with a restrained
    // slate ink; hover-card and quota badges keep the brighter `color`.
    return { label, corner: "API", tier: "api", isBasic: false, bold: false, color: light ? "#475569" : "#cbd5e1", cornerColor: light ? "#64748b" : "#94a3b8", ...box };
  }
  // Basic/non-premium tiers stay visually quiet (neutral muted ink + softer box)
  // while providing a compact uppercase corner tag ONLY for explicitly whitelisted
  // basic tiers. Unrecognized custom plans leave `corner` empty.
  const corner = /\btrial\b/.test(core) ? "TRIAL"
    : /\bfree\b/.test(core) ? "FREE"
    : /\b(student|edu|education)\b/.test(core) ? "EDU"
    : /^(?:chatgpt\s+)?go$/.test(core) ? "GO"
    : /\blite\b/.test(core) ? "LITE"
    : /\bhobby\b/.test(core) ? "HOBBY"
    : /\bstarter\b/.test(core) ? "START"
    : "";
  // Basic tier ink is darkened/lightened for > 6:1 contrast on its own box
  // (#525866 on #f8f9fb light, #9ca3af on #1b1e25 dark).
  return light
    ? { label, corner, tier: "basic", isBasic: true, bold: false, color: "#525866", bg: "#f8f9fb", border: "#e5e7ec", cornerBg: "#f8f9fb", cornerBorder: "#e5e7ec" }
    : { label, corner, tier: "basic", isBasic: true, bold: false, color: "#9ca3af", bg: "#1b1e25", border: "#282c35", cornerBg: "#1b1e25", cornerBorder: "#282c35" };
}

/**
 * Render an inline subscription plan tier micro-badge.
 * @param {NonNullable<ReturnType<typeof planTierSpec>>} spec
 * @param {{ mini?: boolean, id?: string, maxW?: number } | null} [opts]
 */
export function renderPlanBadge(spec, opts = null) {
  const mini = Boolean(opts?.mini);
  // A very long custom plan name must not squeeze out the try-status text or
  // the Quota row beside it: cap the badge at a width derived from its label
  // (overridable via opts.maxW) and truncate inside the cap.
  const capW = Number(opts?.maxW) > 0
    ? Number(opts?.maxW)
    : Math.min(120, Math.max(32, String(spec.label || "").length * 5.2 + 10));
  const el = div()
    .when(Boolean(opts?.id), d => d.id(/** @type {string} */ (opts?.id)))
    .px(mini ? 3.5 : 4)
    .py(mini ? 0 : 0.5)
    .rounded(mini ? 3.5 : 4)
    .text_size(mini ? 8 : 8.5)
    .bg(/** @type {import("gpui-kit").Color} */ (spec.bg))
    .border(1)
    .border_color(/** @type {import("gpui-kit").Color} */ (spec.border))
    .text_color(/** @type {import("gpui-kit").Color} */ (spec.color))
    .when(spec.bold, d => d.font_semibold())
    .when(!spec.bold && !spec.isBasic, d => d.font_medium())
    .flex_none()
    .max_w(capW)
    .truncate()
    .whitespace_nowrap()
    .child(spec.label);
  return el;
}

export const USAGE_PERIODS = /** @type {const} */ (["today", "7d", "30d", "all"]);
/** @typedef {(typeof USAGE_PERIODS)[number]} UsagePeriod */
/** @typedef {{ calls: number, input: number, output: number, cacheRead: number, cacheWrite: number, totalTokens: number, cost: number, dayKey: string | null, fetchedAt: number }} UsageSnapshot */

/** @type {Record<UsagePeriod, {label: string, title: string}>} */
export const USAGE_PERIOD_DISPLAY = {
  today: { label: "1d", title: "Today (since 00:00)" },
  "7d": { label: "7d", title: "Last 7 days" },
  "30d": { label: "30d", title: "Last 30 days" },
  all: { label: "All", title: "All time" },
};

/**
 * Format aggregate usage token counts compactly (e.g. 230M, 14.3M, 908K).
 * @param {any} n
 */
export function fmtUsageTok(n) {
  const raw = Number(n);
  const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  // Promote at the rounded boundary so 999,950 reads 1M, never "1000K".
  if (v >= 999_500_000) return `${(v / 1e9).toFixed(v >= 1e10 ? 1 : 2).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")}B`;
  if (v >= 999_500) return `${v >= 1e8 ? Math.round(v / 1e6) : (v / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (v >= 1e3) return `${v >= 1e5 ? Math.round(v / 1e3) : (v / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(v));
}

/**
 * Format a non-negative integer with thousands separators in pure JS
 * (QuickJS builds may lack a full Intl): 1682 -> "1,682".
 * @param {any} n
 */
export function fmtIntCommas(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Local calendar day key for the Today usage cache (e.g. "2026-12-10").
 * @param {Date} [dt]
 */
export function usageDayKey(dt = new Date()) {
  const d = dt instanceof Date ? dt : new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Pure QuickJS short month/day date formatter (`"Jan 2"`), or `""` for invalid dates.
 * @param {any} iso
 */
export function fmtShortDate(iso) {
  if (!iso) return "";
  const ts = Date.parse(String(iso));
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/**
 * Format aggregate usage USD cost compactly (e.g. $249.07, <$0.01, $0).
 * @param {any} cost
 * @param {boolean} [compact]
 */
export function fmtUsageCost(cost, compact = false) {
  const raw = Number(cost);
  const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  if (v === 0) return "$0";
  if (compact) return v < 0.5 ? "<$1" : `$${Math.round(v)}`;
  if (v < 0.01) return "<$0.01";
  return `$${v.toFixed(2)}`;
}
