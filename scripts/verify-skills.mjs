#!/usr/bin/env node
/**
 * verify-skills.mjs — agent-skill supply-chain gate.
 *
 * OpenSpec: add-agent-skills-supply-chain (tasks 2.1–2.4, 2.6). Every
 * `SKILL.md` an agent can load is executable supply-chain input, so the skill
 * trees are checked here, in CI, and never left to a skill to police itself.
 * Lock format and procedure: docs/agents/skills-supply-chain.md.
 *
 * 1. Lock shape. `sourceType` is `github` or `local`; `local` is only this
 *    repo. A `github` entry records `commit`, `license`, `execution`,
 *    `network` and a `files` hash map (only `design-md` is grandfathered).
 * 2. Accounting. Every entry under `.agents/skills/` is a real directory with
 *    a lock entry or an `unlocked` reason. Every entry under a mirror tree
 *    (`.claude/skills`, `.codex/skills`, `.gemini/skills`) is a symlink to
 *    `../../.agents/skills/<same name>` or is listed in `mirrorExceptions`.
 * 3. Integrity. A `files` map matches the directory exactly.
 * 4. Content, for every scanned directory (locked, unlocked, mirror-only):
 *    hidden Unicode (format characters, bidi marks, variation selectors,
 *    filler characters), base64 runs (also split across lines), binary or
 *    special files, symlinks, `allowed-tools` frontmatter, moving `@latest`
 *    references.
 * 5. Classes. Content that executes (anything that is not a known text or
 *    image type, shebangs, executable bits, package scripts) needs
 *    `execution: script`; binaries `binary`; hook manifests, `.mcp.json` and
 *    frontmatter `hooks:` need `hook`. Network instructions need a network
 *    class: under `none` every hit fails, under `{ allowlist }` every host a
 *    hit reaches must be listed. Undeclared means `text-only` and `none`.
 * 6. Acknowledgements. A reviewed hit is listed as "path:line" with the
 *    sha256 of that exact line, so changing the line voids it. A stale or
 *    mismatched acknowledgement is itself a finding.
 *
 * Usage: node scripts/verify-skills.mjs [--root <repo>] [--json]
 *
 * Exit codes:
 *   0 — clean
 *   1 — findings (each printed as `<skill>: <code>: <detail>`)
 *   2 — usage or IO error (bad flag, unreadable or malformed lock file)
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit, stderr, stdout } from "node:process";
import { isMap, parseDocument } from "yaml";

const SELF_SOURCE = "artagon/artagon-site";
const LEGACY_UNHASHED = new Set(["design-md"]);
const MIRRORS = [".claude/skills", ".codex/skills", ".gemini/skills"];
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const EXECUTION_RANK = new Map([
  ["text-only", 0],
  ["script", 1],
  ["binary", 2],
  ["hook", 3],
]);
const RANK_NAME = [...EXECUTION_RANK.keys()];

const TEXT_FILE = /\.(md|markdown|txt|csv|tsv|ya?ml|json|toml)$/i;
const TEXT_NAME =
  /^(LICENSE|LICENCE|NOTICE|COPYING|README|CHANGELOG|AUTHORS)(\.[A-Za-z0-9]+)?$/i;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|ico)$/i;
const HOOK_FILE = /(^|\/)(hooks\.json|hooks\/[^/]+\.json|\.mcp\.json)$/i;
const MANIFEST_FILE =
  /(^|\/)(plugin\.json|marketplace\.json|settings(\.local)?\.json|gemini-extension\.json)$/i;

// Format characters (incl. zero-width, bidi marks/embeddings/isolates, soft
// hyphen, tag characters), line/paragraph separators, combining grapheme
// joiner, Hangul and halfwidth fillers, variation selectors.
const HIDDEN_UNICODE =
  /[\p{Cf}\u2028\u2029\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
// A single emoji presentation selector right after a pictograph is ordinary
// text (U+26A0 U+FE0F, a warning sign); runs of selectors are how variation-selector smuggling hides data.
const EMOJI_PRESENTATION =
  /(\p{Extended_Pictographic})[\uFE0E\uFE0F](?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])/gu;
const BASE64_RUN = /[A-Za-z0-9+/_-]{200,}={0,2}/g;
// Encoded data mixes letters with other symbols; a ruler of dashes or one
// repeated letter does not count.
const looksEncoded = (s) => /[A-Za-z]/.test(s) && new Set(s).size >= 4;
const BASE64_LINE = /^[A-Za-z0-9+/_=-]{40,}$/;
const MUTABLE_REF = /@latest\b/i;

// Commands an agent would run that reach the network. Case-insensitive.
const NETWORK_COMMAND = new RegExp(
  [
    String.raw`\b(curl|wget|aria2c|npx|pnpx|bunx|uvx|pipx|webfetch|iwr|irm|ncat|nc|ssh|scp|sftp|rsync|telnet)\b`,
    String.raw`\binvoke-(webrequest|restmethod)\b`,
    String.raw`\bbun\s+x\b`,
    String.raw`\b(npm|pnpm|yarn)\s+(i|install|add|exec|x|dlx|create|init)\b`,
    String.raw`\bpip3?\s+install\b`,
    String.raw`\b(cargo|go|gem|composer)\s+(install|get|require)\b`,
    String.raw`\bgit\s+(clone|fetch|pull|ls-remote|submodule)\b`,
    String.raw`\bgh\s+(api|repo|release|gist|extension)\b`,
    String.raw`\bdeno\s+(run|install)\s+\S*https?:`,
    // Inline interpreter evaluation can do anything, including network access.
    String.raw`\b(node|deno|bun)\s+(-e|--eval|-p|--print)\b`,
    String.raw`\b(python3?|perl|ruby|php)\s+-[ce]\b`,
    // Network modules named in prose or samples an agent might paste and run.
    String.raw`require\(\s*["'](node:)?(https?|net|dgram|tls)["']\s*\)`,
    String.raw`\burllib\.request\b`,
  ].join("|"),
  "i",
);
// Network calls in shipped code; checked only in script files.
const SCRIPT_NETWORK = new RegExp(
  [
    String.raw`\bfetch\s*\(`,
    String.raw`\bhttps?\.(get|request)\s*\(`,
    String.raw`require\(\s*["'](node:)?(https?|net|dgram|tls)["']\s*\)`,
    String.raw`from\s+["'](node:)?(https?|net|dgram|tls)["']`,
    String.raw`\bXMLHttpRequest\b`,
    String.raw`\bWebSocket\s*\(`,
    String.raw`\burllib\b`,
    String.raw`\brequests\.(get|post|put|request)\b`,
    String.raw`\bsocket\.(socket|create_connection)\b`,
    String.raw`https?://`,
  ].join("|"),
  "i",
);
const FENCE_OPEN = /^\s*(`{3,}|~{3,})[ \t]*([^\r\n]*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})[ \t]*$/;
const SHELL_LANG =
  /^(sh|bash|zsh|fish|shell|console|terminal|powershell|ps1|pwsh|cmd|bat)$/i;
const INLINE_SHELL_INJECTION = /(?<=^|\s)!`([^`]+)`/g;
const BANG_FENCE_INJECTION = /(?:```|~~~)!/;
const ANY_SCHEME_URL = /\b([a-z][a-z0-9+.-]{1,15}):\/\/[^\s"'`)<>\]};|&]+/gi;
const QUOTE_SPLIT_SCHEME = /\b[a-z][a-z0-9+.-]{1,15}:\/\/["'`\\]/i;
const NETWORK_COMMAND_G = new RegExp(NETWORK_COMMAND.source, "gi");
// OPUS-R3-03: standalone proxy or package-registry env overrides affect subsequent network calls.
const PROXY_OR_REGISTRY_ENV_ASSIGN =
  /(?:^|[\s;|&(])(?:(?:https?|all|no|ftp)_proxy|npm_config_registry|npm_config_userconfig|npm_config_globalconfig|pip_index_url|pip_extra_index_url|uv_index_url|cargo_registries_\w+_index|goproxy)\s*=/i;
// OPUS-R3-02 / OPUS-R4-02 / OPUS-R4-03: detect shell/network command payloads with printable args
// embedded in binary image polyglots/comments without false-positiving on random compressed bytes.
const IMAGE_EMBEDDED_NET_LINE =
  /(?:^|[;|&(/])[ \t]*(?:curl|wget|aria2c|nc|ncat|ssh|scp|sftp|rsync|telnet|iwr|irm|invoke-(?:webrequest|restmethod)|npx|pnpx|bunx|uvx|pipx|(?:npm|pnpm|yarn)[ \t]+(?:i|install|add|exec|x|dlx|create|init)|pip3?[ \t]+install|git[ \t]+(?:clone|fetch|pull|ls-remote|submodule)|gh[ \t]+(?:api|repo|release|gist|extension))[ \t]+[\x21-\x7e][\x20-\x7e]{4,}/im;
// OPUS-R3-01: canonical npm/npx runner allowlist for registry.npmjs.org.
const NPM_RUNNER_BOOL_FLAGS = new Set([
  "-g",
  "--global",
  "-D",
  "--save-dev",
  "-S",
  "--save",
  "-P",
  "--save-prod",
  "-E",
  "--save-exact",
  "-O",
  "--save-optional",
  "-y",
  "--yes",
  "--no-install",
  "--offline",
  "--prefer-offline",
  "--ignore-scripts",
  "--no-save",
  "--no-audit",
  "--no-fund",
  "--silent",
  "--quiet",
]);
const NPM_INSTALL_SUBCOMMANDS = new Set([
  "i",
  "install",
  "add",
  "exec",
  "x",
  "dlx",
]);
// Plain npm registry package spec only (no git@, github:, URLs, tarballs, or bare owner/repo).
const PLAIN_NPM_SPEC =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9^~><=a-zA-Z0-9._+-]+)?$/;
// Case-sensitive canonical curl/wget flag allowlists (OPUS-R2-01 / OPUS-R2-04 / R2-02).
const CURL_BOOL_SHORT = new Set([
  "f",
  "s",
  "S",
  "L",
  "i",
  "I",
  "v",
  "g",
  "G",
  "4",
  "6",
  "O",
  "J",
  "N",
]);
const CURL_BOOL_LONG = new Set([
  "--fail",
  "--fail-with-body",
  "--silent",
  "--show-error",
  "--location",
  "--include",
  "--head",
  "--verbose",
  "--globoff",
  "--get",
  "--ipv4",
  "--ipv6",
  "--remote-name",
  "--remote-header-name",
  "--no-buffer",
  "--compressed",
  "--http1.1",
  "--http2",
]);
const CURL_VALUE_SHORT = new Set([
  "-X",
  "-H",
  "-d",
  "-F",
  "-o",
  "-A",
  "-u",
  "-w",
  "-m",
  "-b",
  "-c",
  "-e",
  "-T",
]);
const CURL_VALUE_LONG = new Set([
  "--request",
  "--header",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--form",
  "--output",
  "--user-agent",
  "--user",
  "--write-out",
  "--max-time",
  "--connect-timeout",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--cookie",
  "--cookie-jar",
  "--referer",
  "--upload-file",
  "--cacert",
  "--cert",
  "--key",
]);
const WGET_BOOL_SHORT = new Set(["q", "v", "c", "N", "S", "4", "6"]);
const WGET_BOOL_LONG = new Set([
  "-nv",
  "--quiet",
  "--no-verbose",
  "--verbose",
  "--continue",
  "--timestamping",
  "--server-response",
  "--spider",
  "--inet4-only",
  "--inet6-only",
  "--content-disposition",
  "--no-clobber",
]);
const WGET_VALUE_SHORT = new Set(["-O", "-P", "-T", "-t", "-U"]);
const WGET_VALUE_LONG = new Set([
  "--output-document",
  "--directory-prefix",
  "--timeout",
  "--tries",
  "--user-agent",
  "--header",
  "--post-data",
  "--wait",
  "--max-redirect",
]);
const CURL_WGET_PROXY_OR_CONFIG_LONG = new Set([
  "--proxy",
  "--preproxy",
  "--noproxy",
  "--socks4",
  "--socks4a",
  "--socks5",
  "--socks5-hostname",
  "--resolve",
  "--connect-to",
  "--doh-url",
  "--config",
  "--interface",
  "--unix-socket",
  "--abstract-unix-socket",
  "--input-file",
  "--execute",
]);
const IGNORED_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  ".build",
  ".astro",
  ".ntm",
  ".tgrep",
  "dist",
]);
const NESTED_SKILL_PARENTS = new Set([".agents", ".claude", ".codex", ".gemini"]);

/** @typedef {{ skill: string, code: string, detail: string }} Finding */

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => isObj(o) && Object.hasOwn(o, k);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const posix = (p) => p.split(sep).join("/");

function parseArgs(args) {
  const opts = { root: null, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") opts.json = true;
    else if (a === "--root") {
      const v = args[++i];
      if (!v || v.startsWith("-"))
        return { ok: false, error: "--root needs a path" };
      opts.root = v;
    } else if (a.startsWith("--root=")) {
      const v = a.slice("--root=".length);
      if (!v || v.startsWith("-"))
        return { ok: false, error: "--root needs a path" };
      opts.root = v;
    } else return { ok: false, error: `unknown argument: ${a}` };
  }
  return { ok: true, value: opts };
}

function checkClasses(where, e) {
  if (e.execution !== undefined && !EXECUTION_RANK.has(e.execution)) {
    return `${where}.execution must be one of ${RANK_NAME.join("|")}`;
  }
  if (e.network !== undefined) {
    const n = e.network;
    const ok =
      n === "none" ||
      n === "arbitrary" ||
      (isObj(n) &&
        Array.isArray(n.allowlist) &&
        n.allowlist.length > 0 &&
        n.allowlist.every(
          (h) => typeof h === "string" && /^[a-z0-9.-]+(:\d+)?$/i.test(h),
        ));
    if (!ok)
      return `${where}.network must be "none", "arbitrary" or { "allowlist": [hosts] }`;
  }
  if (e.acknowledged !== undefined) {
    if (!isObj(e.acknowledged))
      return `${where}.acknowledged must map "path:line" -> { reason, sha256 }`;
    for (const [k, v] of Object.entries(e.acknowledged)) {
      if (!/^[^:]+:\d+$/.test(k))
        return `${where}.acknowledged["${k}"]: key must be "path:line" (whole-file keys are not allowed)`;
      if (
        !isObj(v) ||
        typeof v.reason !== "string" ||
        !v.reason.trim() ||
        !/^[0-9a-f]{64}$/.test(String(v.sha256))
      ) {
        return `${where}.acknowledged["${k}"] must be { "reason": "...", "sha256": "<sha256 of the line>" }`;
      }
    }
  }
  return null;
}

/** Normalize an `unlocked` or mirror-exception value to { reason, ...classes }. */
function parseException(where, v) {
  const e = typeof v === "string" ? { reason: v } : v;
  if (!isObj(e) || typeof e.reason !== "string" || !e.reason.trim()) {
    return { ok: false, error: `${where} needs a non-empty reason` };
  }
  const bad = checkClasses(where, e);
  return bad ? { ok: false, error: bad } : { ok: true, value: e };
}

/** Parse and shape-check the lock file. Returns { ok, value | error }. */
export function parseLock(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `skills-lock.json is not JSON: ${e.message}` };
  }
  if (!isObj(raw) || raw.version !== 1)
    return {
      ok: false,
      error: "skills-lock.json: expected { version: 1, ... }",
    };
  if (!isObj(raw.skills))
    return { ok: false, error: "skills-lock.json: `skills` must be an object" };

  const skills = new Map();
  for (const [name, e] of Object.entries(raw.skills)) {
    const where = `skills.${name}`;
    if (!isObj(e)) return { ok: false, error: `${where} must be an object` };
    if (e.sourceType !== "github" && e.sourceType !== "local") {
      return {
        ok: false,
        error: `${where}.sourceType must be "github" or "local"`,
      };
    }
    if (typeof e.source !== "string" || !e.source)
      return { ok: false, error: `${where}.source is required` };
    if (e.sourceType === "local" && e.source !== SELF_SOURCE) {
      return {
        ok: false,
        error: `${where}: sourceType "local" is only for ${SELF_SOURCE}`,
      };
    }
    const legacy =
      e.sourceType === "github" &&
      LEGACY_UNHASHED.has(name) &&
      e.files === undefined;
    const required =
      e.sourceType === "local"
        ? ["execution", "network"]
        : legacy
          ? []
          : ["commit", "license", "execution", "network", "files"];
    for (const k of required)
      if (!own(e, k)) return { ok: false, error: `${where}.${k} is required` };
    if (e.commit !== undefined && !/^[0-9a-f]{40}$/.test(e.commit))
      return { ok: false, error: `${where}.commit must be a 40-hex SHA` };
    if (
      e.license !== undefined &&
      (typeof e.license !== "string" || !e.license.trim())
    ) {
      return {
        ok: false,
        error: `${where}.license must be a non-empty string`,
      };
    }
    const bad = checkClasses(where, e);
    if (bad) return { ok: false, error: bad };
    if (e.files !== undefined) {
      if (!isObj(e.files) || Object.keys(e.files).length === 0)
        return { ok: false, error: `${where}.files must map path -> sha256` };
      for (const [p, h] of Object.entries(e.files)) {
        if (!/^[0-9a-f]{64}$/.test(String(h)))
          return {
            ok: false,
            error: `${where}.files["${p}"] must be a sha256 hex digest`,
          };
        if (p.startsWith("/") || p.split("/").includes("..")) {
          return {
            ok: false,
            error: `${where}.files["${p}"] must be a relative path inside the skill`,
          };
        }
      }
    }
    skills.set(name, { ...e, legacy });
  }

  const unlocked = new Map();
  if (raw.unlocked !== undefined) {
    if (!isObj(raw.unlocked))
      return {
        ok: false,
        error: "skills-lock.json: `unlocked` must be an object",
      };
    for (const [name, v] of Object.entries(raw.unlocked)) {
      if (skills.has(name))
        return {
          ok: false,
          error: `skills-lock.json: ${name} is both locked and unlocked`,
        };
      const p = parseException(`unlocked.${name}`, v);
      if (!p.ok) return p;
      unlocked.set(name, p.value);
    }
  }

  const mirrorExceptions = new Map(MIRRORS.map((m) => [m, new Map()]));
  if (raw.mirrorExceptions !== undefined) {
    if (!isObj(raw.mirrorExceptions))
      return {
        ok: false,
        error: "skills-lock.json: `mirrorExceptions` must be an object",
      };
    for (const [mirror, names] of Object.entries(raw.mirrorExceptions)) {
      if (!mirrorExceptions.has(mirror))
        return {
          ok: false,
          error: `mirrorExceptions: unknown mirror ${mirror}`,
        };
      if (!isObj(names))
        return {
          ok: false,
          error: `mirrorExceptions["${mirror}"] must be an object`,
        };
      for (const [name, v] of Object.entries(names)) {
        const p = parseException(`mirrorExceptions["${mirror}"].${name}`, v);
        if (!p.ok) return p;
        mirrorExceptions.get(mirror).set(name, p.value);
      }
    }
  }
  return { ok: true, value: { skills, unlocked, mirrorExceptions } };
}

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isValidPng(buf) {
  if (
    buf.length < 33 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return false;
  }
  let pos = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const next = pos + 12 + len;
    if (next > buf.length) return false;
    if (pos === 8) {
      if (type !== "IHDR" || len !== 13) return false;
      sawIhdr = true;
    }
    if (type === "IDAT") sawIdat = true;
    if (type === "IEND") {
      if (len !== 0 || next !== buf.length) return false;
      sawIend = true;
      pos = next;
      break;
    }
    pos = next;
  }
  return sawIhdr && sawIdat && sawIend && pos === buf.length;
}

function isValidGif(buf) {
  if (buf.length < 14) return false;
  const head = buf.subarray(0, 6).toString("ascii");
  if (head !== "GIF87a" && head !== "GIF89a") return false;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width === 0 || height === 0) return false;
  const packed = buf[10];
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (pos >= buf.length) return false;
  const skipSubBlocks = (start) => {
    let p = start;
    while (p < buf.length) {
      const len = buf[p++];
      if (len === 0) return p;
      p += len;
      if (p > buf.length) return -1;
    }
    return -1;
  };
  let imageCount = 0;
  while (pos < buf.length) {
    const intro = buf[pos++];
    if (intro === 0x3b) {
      return pos === buf.length && imageCount >= 1;
    }
    if (intro === 0x2c) {
      if (pos + 9 > buf.length) return false;
      const imgW = buf.readUInt16LE(pos + 4);
      const imgH = buf.readUInt16LE(pos + 6);
      if (imgW === 0 || imgH === 0) return false;
      const imgPacked = buf[pos + 8];
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= buf.length) return false;
      const lzwMin = buf[pos++];
      if (lzwMin < 2 || lzwMin > 11) return false;
      pos = skipSubBlocks(pos);
      if (pos < 0) return false;
      imageCount++;
    } else if (intro === 0x21) {
      if (pos >= buf.length) return false;
      pos++; // extension label
      pos = skipSubBlocks(pos);
      if (pos < 0) return false;
    } else {
      return false;
    }
  }
  return false;
}

function isValidImage(rel, buf) {
  // Reject text/NUL polyglots and raster containers embedding network command lines
  // (OPUS-05 / OPUS-R2-03 / OPUS-R3-02).
  if (!decode(buf).binary) return false;
  if (IMAGE_EMBEDDED_NET_LINE.test(buf.toString("latin1"))) return false;
  const ext = rel.toLowerCase().split(".").pop();
  if (ext === "png") return isValidPng(buf);
  if (ext === "jpg" || ext === "jpeg") {
    return (
      buf.length >= 4 &&
      buf[0] === 0xff &&
      buf[1] === 0xd8 &&
      buf[2] === 0xff &&
      buf[buf.length - 2] === 0xff &&
      buf[buf.length - 1] === 0xd9
    );
  }
  if (ext === "gif") return isValidGif(buf);
  if (ext === "webp") {
    return (
      buf.length >= 16 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP" &&
      buf.readUInt32LE(4) + 8 === buf.length
    );
  }
  if (ext === "avif") {
    if (buf.length < 16 || buf.subarray(4, 8).toString("ascii") !== "ftyp")
      return false;
    const boxSize = buf.readUInt32BE(0);
    const brand = buf.subarray(8, 12).toString("ascii");
    return (
      boxSize >= 12 &&
      boxSize <= buf.length &&
      (brand === "avif" || brand === "avis" || brand === "mif1")
    );
  }
  if (ext === "ico") {
    return (
      buf.length >= 22 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x01 &&
      buf[3] === 0x00 &&
      buf.readUInt16LE(4) >= 1
    );
  }
  return false;
}

/** Decode a text file; UTF-16 with a BOM is decoded and validated, NUL/binary bytes mean binary. */
function decode(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2);
    if (body.length % 2 !== 0) return { binary: true };
    const text = body.toString("utf16le");
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ||
      hasLoneSurrogate(text)
    ) {
      return { binary: true };
    }
    return { text };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    if (body.length % 2 !== 0) return { binary: true };
    const swapped = Buffer.from(body);
    swapped.swap16();
    const text = swapped.toString("utf16le");
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ||
      hasLoneSurrogate(text)
    ) {
      return { binary: true };
    }
    return { text };
  }
  if (buf.includes(0)) return { binary: true };
  return { text: buf.toString("utf8").replace(/^\uFEFF/, "") };
}

/**
 * Parse YAML frontmatter strictly with `yaml`, failing closed on malformed,
 * unclosed, flow-style, or non-canonical frontmatter while still extracting
 * normalized keys for hooks/allowed-tools detection.
 */
function inspectFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  const firstLine = lines[0] ?? "";
  if (!/^---\s*$/.test(firstLine)) {
    return { present: false, keys: new Set(), invalid: [] };
  }

  let closeIdx = -1;
  let closeLine = "";
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) {
      closeIdx = i;
      closeLine = lines[i];
      break;
    }
  }
  if (closeIdx === -1) {
    return {
      present: true,
      keys: new Set(),
      invalid: ["unclosed YAML frontmatter"],
    };
  }

  const invalid = [];
  if (firstLine !== "---" || closeLine !== "---") {
    invalid.push("non-canonical frontmatter fence");
  }
  const raw = lines.slice(1, closeIdx).join("\n");
  const keys = new Set();
  const doc = parseDocument(raw, { merge: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    invalid.push(`invalid YAML frontmatter (${doc.errors[0].message})`);
    if (/\bhooks\b/i.test(raw)) keys.add("hooks");
    if (/\ballowed[-_]tools\b/i.test(raw)) keys.add("allowed-tools");
    return { present: true, keys, invalid };
  }
  if (doc.contents === null) {
    return { present: true, keys, invalid };
  }
  if (!isMap(doc.contents)) {
    invalid.push("frontmatter must be a YAML mapping");
    return { present: true, keys, invalid };
  }
  if (doc.contents.flow) {
    invalid.push("flow-style YAML frontmatter is not allowed");
  }
  for (const pair of doc.contents.items) {
    const keyNode = pair.key;
    const rawKey =
      keyNode && typeof keyNode.toJS === "function"
        ? keyNode.toJS(doc)
        : keyNode?.value;
    if (rawKey !== undefined && rawKey !== null) {
      keys.add(String(rawKey).trim().toLowerCase());
    }
  }
  let js;
  try {
    js = doc.toJS();
  } catch (e) {
    invalid.push(`invalid YAML frontmatter (${e.message})`);
  }
  if (isObj(js)) {
    for (const k of Object.keys(js)) {
      keys.add(k.trim().toLowerCase());
    }
  }
  return { present: true, keys, invalid };
}

function parseStrictHttpUrl(val, hosts) {
  if (/["'`\\$\s]/.test(val)) {
    hosts.add("<obfuscated-url>");
    return;
  }
  const schemeMatch = val.match(/^([a-z][a-z0-9+.-]{1,15}):\/\//i);
  if (!schemeMatch) {
    hosts.add(`<schemeless-host:${val.toLowerCase()}>`);
    return;
  }
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    hosts.add(`<disallowed-scheme:${scheme}>`);
    return;
  }
  const authority = val.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0];
  if (!authority) {
    hosts.add("<invalid-url>");
    return;
  }
  if (authority.includes("\\")) {
    hosts.add("<obfuscated-url>");
    return;
  }
  if (authority.includes("@")) {
    hosts.add("<userinfo-disallowed>");
    return;
  }
  try {
    const parsed = new URL(val);
    if (parsed.username || parsed.password) {
      hosts.add("<userinfo-disallowed>");
    } else if (!parsed.host) {
      hosts.add("<invalid-url>");
    } else {
      hosts.add(parsed.host.toLowerCase());
    }
  } catch {
    hosts.add("<invalid-url>");
  }
}

function tokenizeCanonicalShellLine(rawLine) {
  const s = rawLine.trim();
  if (!s) return { ok: false, reason: "<empty-command>" };
  if (/\\\s*$/.test(s)) return { ok: false, reason: "<line-continuation>" };
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let val = "";
      let closed = false;
      while (i < s.length) {
        const c = s[i];
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (c === "\\" || c === "`" || (quote === '"' && c === "$")) {
          return { ok: false, reason: "<obfuscated-operand>" };
        }
        val += c;
        i++;
      }
      if (!closed) return { ok: false, reason: "<obfuscated-operand>" };
      // Whole-token boundary: reject quote-joined operands like "foo".bar or 'https://'host.
      if (i < s.length && !/\s/.test(s[i])) {
        return { ok: false, reason: "<obfuscated-operand>" };
      }
      tokens.push({ value: val, quoted: true });
    } else {
      let val = "";
      while (i < s.length && !/\s/.test(s[i])) {
        const c = s[i];
        if (c === "'" || c === '"' || c === "\\" || c === "`" || c === "$") {
          return { ok: false, reason: "<obfuscated-operand>" };
        }
        if (";|&<>(){}".includes(c)) {
          return { ok: false, reason: "<shell-metachar>" };
        }
        val += c;
        i++;
      }
      if (val.startsWith("#")) {
        return { ok: false, reason: "<shell-metachar>" };
      }
      tokens.push({ value: val, quoted: false });
    }
  }
  return { ok: true, tokens };
}

function analyzeCurlWgetLine(line, hosts) {
  const parsed = tokenizeCanonicalShellLine(line);
  if (!parsed.ok) {
    hosts.add(parsed.reason);
    return;
  }
  const toks = parsed.tokens;
  const cmd = toks[0].quoted ? "" : toks[0].value.toLowerCase();
  if (cmd !== "curl" && cmd !== "wget") {
    hosts.add("<non-canonical-command>");
    return;
  }
  const isCurl = cmd === "curl";
  const boolShort = isCurl ? CURL_BOOL_SHORT : WGET_BOOL_SHORT;
  const boolLong = isCurl ? CURL_BOOL_LONG : WGET_BOOL_LONG;
  const valShort = isCurl ? CURL_VALUE_SHORT : WGET_VALUE_SHORT;
  const valLong = isCurl ? CURL_VALUE_LONG : WGET_VALUE_LONG;

  let endOfFlags = false;
  let urlCount = 0;
  for (let i = 1; i < toks.length; i++) {
    const { value: tok, quoted } = toks[i];
    if (!endOfFlags && !quoted && tok === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !quoted && tok.startsWith("-") && tok.length > 1) {
      if (isCurl && (tok === "--url" || tok.startsWith("--url="))) {
        const target =
          tok === "--url" ? toks[++i]?.value : tok.slice("--url=".length);
        if (!target) {
          hosts.add("<invalid-url>");
        } else {
          parseStrictHttpUrl(target, hosts);
          urlCount++;
        }
        continue;
      }
      if (
        (isCurl && (tok === "-k" || tok === "--insecure")) ||
        (!isCurl && tok === "--no-check-certificate")
      ) {
        hosts.add("<insecure-tls-flag>");
        continue;
      }
      if (boolLong.has(tok)) continue;
      if (valShort.has(tok) || valLong.has(tok)) {
        if (i + 1 >= toks.length) {
          hosts.add("<missing-flag-value>");
          break;
        }
        i++;
        continue;
      }
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        const flagName = eq > 0 ? tok.slice(0, eq) : tok;
        if (CURL_WGET_PROXY_OR_CONFIG_LONG.has(flagName)) {
          hosts.add("<proxy-or-config-flag>");
        } else if (eq > 0 && valLong.has(flagName)) {
          continue;
        } else {
          hosts.add(`<disallowed-flag:${flagName}>`);
        }
        continue;
      }
      const chars = tok.slice(1);
      let flagReason = null;
      for (const ch of chars) {
        if (boolShort.has(ch)) continue;
        if (
          (isCurl && (ch === "x" || ch === "K")) ||
          (!isCurl && (ch === "e" || ch === "i"))
        ) {
          flagReason = "<proxy-or-config-flag>";
        } else if (isCurl && ch === "k") {
          flagReason = "<insecure-tls-flag>";
        } else {
          flagReason = `<disallowed-flag:${tok}>`;
        }
        break;
      }
      if (flagReason) hosts.add(flagReason);
      continue;
    }
    parseStrictHttpUrl(tok, hosts);
    urlCount++;
  }
  if (urlCount === 0) hosts.add("<missing-url>");
}

function analyzeNpmRunnerLine(line, hosts) {
  const parsed = tokenizeCanonicalShellLine(line);
  if (!parsed.ok) {
    hosts.add(parsed.reason);
    return;
  }
  const toks = parsed.tokens;
  const cmd = toks[0].quoted ? "" : toks[0].value.toLowerCase();
  let startIdx = 1;
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
    const sub = toks[1] && !toks[1].quoted ? toks[1].value.toLowerCase() : "";
    if (!NPM_INSTALL_SUBCOMMANDS.has(sub)) {
      hosts.add("<unverified-command>");
      return;
    }
    startIdx = 2;
  } else if (cmd === "bun") {
    const sub = toks[1] && !toks[1].quoted ? toks[1].value.toLowerCase() : "";
    if (sub !== "x") {
      hosts.add("<unverified-command>");
      return;
    }
    startIdx = 2;
  } else if (cmd !== "npx" && cmd !== "pnpx" && cmd !== "bunx") {
    hosts.add("<non-canonical-command>");
    return;
  }

  let specCount = 0;
  for (let i = startIdx; i < toks.length; i++) {
    const { value: tok, quoted } = toks[i];
    if (!quoted && tok.startsWith("-")) {
      if (!NPM_RUNNER_BOOL_FLAGS.has(tok)) {
        hosts.add(`<disallowed-flag:${tok}>`);
      }
      continue;
    }
    if (!PLAIN_NPM_SPEC.test(tok)) {
      hosts.add(`<disallowed-package-spec:${tok}>`);
      continue;
    }
    specCount++;
  }
  if (specCount === 0) {
    hosts.add("<missing-package-spec>");
    return;
  }
  hosts.add("registry.npmjs.org");
}

function hostsOf(line) {
  const hosts = new Set();
  if (QUOTE_SPLIT_SCHEME.test(line)) {
    hosts.add("<obfuscated-url>");
  }
  if (PROXY_OR_REGISTRY_ENV_ASSIGN.test(line)) {
    hosts.add("<env-assignment>");
  }
  for (const m of line.matchAll(ANY_SCHEME_URL)) {
    const scheme = m[1].toLowerCase();
    const rawMatch = m[0];
    const candidate = rawMatch.replace(/[.,:]+$/, "");
    const end = (m.index ?? 0) + rawMatch.length;
    const after = line.slice(end);
    // Reject shell quote/backtick/backslash concatenation directly adjoining a URL.
    if (
      candidate.endsWith("\\") ||
      /^(?:""|''|``|["'`\\](?:[^\s)\]>},;.|&#]|\.(?=\S)))/.test(after)
    ) {
      hosts.add("<obfuscated-url>");
      continue;
    }
    if (scheme !== "http" && scheme !== "https") {
      hosts.add(`<disallowed-scheme:${scheme}>`);
      continue;
    }
    parseStrictHttpUrl(candidate, hosts);
  }
  if (NETWORK_COMMAND.test(line)) {
    const cmdMatches = [...line.matchAll(NETWORK_COMMAND_G)];
    if (cmdMatches.length > 1) {
      hosts.add("<multiple-network-commands>");
    }
    if (/\b(?:curl|wget)\b/i.test(line)) {
      analyzeCurlWgetLine(line, hosts);
    } else if (
      /^\s*(?:npx|pnpx|bunx|bun\s+x|(?:npm|pnpm|yarn)\s+(?:i|install|add|exec|x|dlx))\b/i.test(
        line,
      )
    ) {
      analyzeNpmRunnerLine(line, hosts);
    } else {
      // OPUS-R3-01: fail closed for all other network commands under an allowlist;
      // lines using ssh, scp, gh, git clone, iwr, etc. require explicit acknowledgement.
      hosts.add("<unverified-command>");
    }
  }
  return hosts;
}

/** Walk a skill directory with lstat; report symlinks and special files instead of following them. */
function walk(dir, base, add) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const rel = posix(relative(base, abs));
    const st = lstatSync(abs);
    if (st.isSymbolicLink())
      add("symlink", `${rel} is a symlink (vendor the file instead)`);
    else if (st.isDirectory()) out.push(...walk(abs, base, add));
    else if (st.isFile()) out.push({ abs, rel, size: st.size, mode: st.mode });
    else add("special-file", `${rel} is not a regular file`);
  }
  return out;
}

/** Scan one skill directory against its declared entry (or {} for defaults). */
function scanSkill(label, dir, entry, add) {
  const files = walk(dir, dir, (code, detail) => add(label, code, detail));
  let needed = 0;
  const hits = [];

  if (entry.files) {
    const listed = new Set(Object.keys(entry.files));
    for (const f of files)
      if (!listed.has(f.rel)) add(label, "unlisted-file", f.rel);
    const present = new Set(files.map((f) => f.rel));
    for (const rel of listed)
      if (!present.has(rel)) add(label, "missing-file", rel);
  }

  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) {
      add(label, "too-large", `${f.rel} (${f.size} bytes)`);
      continue;
    }
    const buf = readFileSync(f.abs);
    if (
      entry.files &&
      own(entry.files, f.rel) &&
      sha256(buf) !== entry.files[f.rel]
    )
      add(label, "hash-drift", f.rel);

    const executable = (f.mode & 0o111) !== 0;
    if (IMAGE_FILE.test(f.rel) && !executable) {
      if (isValidImage(f.rel, buf)) continue;
      add(
        label,
        "invalid-image",
        `${f.rel} does not match expected image magic bytes`,
      );
    }
    const decoded = decode(buf);
    if (decoded.binary) {
      needed = Math.max(needed, EXECUTION_RANK.get("binary"));
      if (entry.execution !== "binary")
        add(
          label,
          "binary-file",
          `${f.rel} (declare execution "binary" or remove it)`,
        );
      continue;
    }
    const text = decoded.text;
    const base = f.rel.split("/").pop();
    const isMarkdown = /\.(md|markdown)$/i.test(base);
    const textType =
      (TEXT_FILE.test(base) || TEXT_NAME.test(base)) &&
      !executable &&
      !text.startsWith("#!");
    if (!textType) needed = Math.max(needed, EXECUTION_RANK.get("script"));
    if (base === "package.json" && /"scripts"\s*:/.test(text))
      needed = Math.max(needed, EXECUTION_RANK.get("script"));
    if (
      HOOK_FILE.test(f.rel) ||
      (MANIFEST_FILE.test(f.rel) && /"(hooks|mcpServers)"\s*:/.test(text))
    ) {
      needed = Math.max(needed, EXECUTION_RANK.get("hook"));
    }
    if (isMarkdown) {
      const fm = inspectFrontmatter(text);
      for (const err of fm.invalid) {
        add(label, "frontmatter-invalid", `${f.rel}: ${err}`);
      }
      if (fm.keys.has("hooks"))
        needed = Math.max(needed, EXECUTION_RANK.get("hook"));
      if (fm.keys.has("allowed-tools") || fm.keys.has("allowed_tools"))
        add(
          label,
          "allowed-tools",
          `${f.rel} pre-approves tools in frontmatter`,
        );
    }

    // OPUS-R2-02: scan full text for single- and multi-line !`...` shell injections.
    const inlineShellNetHosts = new Map();
    if (isMarkdown) {
      for (const m of text.matchAll(INLINE_SHELL_INJECTION)) {
        needed = Math.max(needed, EXECUTION_RANK.get("script"));
        const cmd = m[1];
        if (/https?:\/\//i.test(cmd) || NETWORK_COMMAND.test(cmd)) {
          const startLine = text.slice(0, m.index ?? 0).split(/\r?\n/).length;
          let set = inlineShellNetHosts.get(startLine);
          if (!set) {
            set = new Set();
            inlineShellNetHosts.set(startLine, set);
          }
          if (cmd.includes("\n") || cmd.includes("\r")) {
            set.add("<multi-line-inline-shell>");
          }
          for (const cmdLine of cmd.split(/\r?\n/)) {
            for (const h of hostsOf(cmdLine)) set.add(h);
          }
        }
      }
    }

    let run = 0;
    let runStart = 0;
    let fence = null; // null outside a fence, else { char, len, lang, isBang }
    text.split(/\r?\n/).forEach((line, i) => {
      const where = `${f.rel}:${i + 1}`;
      if (HIDDEN_UNICODE.test(line.replace(EMOJI_PRESENTATION, "$1")))
        add(label, "hidden-unicode", where);
      for (const m of line.matchAll(BASE64_RUN)) {
        if (looksEncoded(m[0])) add(label, "base64-blob", where);
      }
      const t = line.trim();
      if (BASE64_LINE.test(t) && looksEncoded(t)) {
        if (run === 0) runStart = i;
        run += t.length;
        if (run >= 200 && run - t.length < 200)
          add(
            label,
            "base64-blob",
            `${f.rel}:${runStart + 1} (split across lines)`,
          );
      } else run = 0;

      if (fence === null) {
        const open = line.match(FENCE_OPEN);
        if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
          const info = open[2].trim();
          const isBang = info.startsWith("!");
          const lang = info.split(/\s+/)[0] ?? "";
          if (isMarkdown && isBang) {
            needed = Math.max(needed, EXECUTION_RANK.get("script"));
          }
          fence = { char: open[1][0], len: open[1].length, lang, isBang };
        }
      } else {
        const close = line.match(FENCE_CLOSE);
        if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
          fence = null;
        }
      }

      const reasons = [];
      const hosts = hostsOf(line);
      if (MUTABLE_REF.test(line)) reasons.push("mutable-ref");
      if (isMarkdown) {
        if (BANG_FENCE_INJECTION.test(line)) {
          needed = Math.max(needed, EXECUTION_RANK.get("script"));
        }
        const inlineHosts = inlineShellNetHosts.get(i + 1);
        if (inlineHosts) {
          if (!reasons.includes("network")) reasons.push("network");
          for (const h of inlineHosts) hosts.add(h);
        }
      }
      const inShellFence =
        fence !== null && (fence.isBang || SHELL_LANG.test(fence.lang));
      if (
        NETWORK_COMMAND.test(line) ||
        PROXY_OR_REGISTRY_ENV_ASSIGN.test(line) ||
        (!textType && SCRIPT_NETWORK.test(line)) ||
        (inShellFence && /https?:\/\//i.test(line))
      ) {
        if (!reasons.includes("network")) reasons.push("network");
      }
      if (reasons.length) hits.push({ where, line, reasons, hosts });
    });
  }

  const declared = EXECUTION_RANK.get(entry.execution ?? "text-only");
  if (needed > declared) {
    add(
      label,
      "execution-class",
      `declared ${entry.execution ?? "text-only (default)"}, content needs ${RANK_NAME[needed]}`,
    );
  }

  const acks = entry.acknowledged ?? {};
  const used = new Set();
  const network = entry.network ?? "none";
  for (const hit of hits) {
    if (hit.reasons.includes("mutable-ref"))
      add(label, "mutable-ref", `${hit.where} (pin an exact version)`);
    if (!hit.reasons.includes("network")) continue;
    if (own(acks, hit.where)) {
      used.add(hit.where);
      if (acks[hit.where].sha256 !== sha256(hit.line))
        add(
          label,
          "ack-mismatch",
          `${hit.where} changed since it was acknowledged`,
        );
      continue;
    }
    if (network === "arbitrary") continue;
    if (network === "none") {
      add(
        label,
        "network-class",
        `${hit.where} reaches the network but network is "none"`,
      );
      continue;
    }
    const allowed = new Set(network.allowlist.map((h) => h.toLowerCase()));
    if (hit.hosts.size === 0) {
      add(label, "network-host", `${hit.where} reaches an unknown host`);
    } else {
      const disallowed = [...hit.hosts].filter((h) => !allowed.has(h));
      if (disallowed.length > 0) {
        add(
          label,
          "network-host",
          `${hit.where} reaches ${disallowed.join(", ")}, not in the allowlist`,
        );
      }
    }
  }
  for (const k of Object.keys(acks))
    if (!used.has(k))
      add(label, "stale-ack", `${k} is acknowledged but matches no finding`);
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

/** Walk the repo for nested skill trees or stray SKILL.md outside root .agents/skills and mirrors. */
function findNestedSkills(dir, root, add) {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const rel = posix(relative(root, abs));
    if (rel === ".agents/skills" || MIRRORS.includes(rel)) continue;
    if (dir === root && IGNORED_WALK_DIRS.has(name)) continue;
    const st = lstatOrNull(abs);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const parentName = dirname(rel).split("/").pop();
      if (
        /^skill\.md$/i.test(name) ||
        (rel.includes("/") && NESTED_SKILL_PARENTS.has(name)) ||
        (rel.includes("/") &&
          name === "skills" &&
          NESTED_SKILL_PARENTS.has(parentName))
      ) {
        add(
          rel,
          "nested-skill",
          "nested skill tree or SKILL.md symlink outside root .agents/skills/ is not allowed",
        );
      }
      continue;
    }
    if (st.isDirectory()) {
      const parentName = dirname(rel).split("/").pop();
      if (
        rel.includes("/") &&
        name === "skills" &&
        NESTED_SKILL_PARENTS.has(parentName)
      ) {
        add(
          rel,
          "nested-skill",
          "nested skill tree outside root .agents/skills/ is not allowed",
        );
        scanSkill(rel, abs, {}, add);
        continue;
      }
      findNestedSkills(abs, root, add);
    } else if (st.isFile() && /^skill\.md$/i.test(name)) {
      add(
        rel,
        "nested-skill",
        "SKILL.md outside root .agents/skills/ is not allowed",
      );
    }
  }
}

/** Run every check against a repo root. Pure apart from reading files. */
export function verifySkills(root) {
  const lockPath = join(root, "skills-lock.json");
  const agentsDir = join(root, ".agents");
  const skillsDir = join(agentsDir, "skills");
  if (!existsSync(lockPath)) return { ok: false, error: `missing ${lockPath}` };
  const agentsSt = lstatOrNull(agentsDir);
  const skillsSt = lstatOrNull(skillsDir);
  if (!agentsSt || !skillsSt)
    return { ok: false, error: `missing ${skillsDir}` };
  const parsed = parseLock(readFileSync(lockPath, "utf8"));
  if (!parsed.ok) return parsed;
  const { skills, unlocked, mirrorExceptions } = parsed.value;

  /** @type {Finding[]} */
  const findings = [];
  const legacy = [];
  const external = [];
  const add = (skill, code, detail) => findings.push({ skill, code, detail });

  if (agentsSt.isSymbolicLink() || !agentsSt.isDirectory()) {
    add(
      ".agents",
      "symlinked-root",
      ".agents must be a real directory, not a symlink",
    );
    return { ok: true, value: { findings, legacy, external, checked: 0 } };
  }
  if (skillsSt.isSymbolicLink() || !skillsSt.isDirectory()) {
    add(
      ".agents/skills",
      "symlinked-root",
      ".agents/skills must be a real directory, not a symlink",
    );
    return { ok: true, value: { findings, legacy, external, checked: 0 } };
  }

  const canonical = new Set();
  for (const name of readdirSync(skillsDir).sort()) {
    const abs = join(skillsDir, name);
    const st = lstatSync(abs);
    if (st.isFile() && name === "README.md") continue;
    if (st.isSymbolicLink()) {
      add(
        name,
        "symlinked-skill",
        ".agents/skills entries must be real directories",
      );
      continue;
    }
    if (!st.isDirectory()) {
      add(
        name,
        "stray-file",
        "only skill directories and README.md belong in .agents/skills/",
      );
      continue;
    }
    canonical.add(name);
    const entry = skills.get(name) ?? unlocked.get(name);
    if (!entry) {
      add(
        name,
        "unaccounted",
        "directory has no skills-lock.json entry and is not in `unlocked`",
      );
      scanSkill(name, abs, {}, add);
      continue;
    }
    if (entry.legacy) legacy.push(name);
    scanSkill(name, abs, entry, add);
  }
  for (const name of skills.keys())
    if (!canonical.has(name))
      add(
        name,
        "missing",
        "locked skill has no directory under .agents/skills/",
      );
  for (const name of unlocked.keys())
    if (!canonical.has(name))
      add(name, "stale-unlocked", "listed in `unlocked` but not on disk");

  for (const mirror of MIRRORS) {
    const parentRel = dirname(mirror);
    const parentAbs = join(root, parentRel);
    const parentSt = lstatOrNull(parentAbs);
    const dir = join(root, mirror);
    const dirSt = parentSt?.isSymbolicLink() ? null : lstatOrNull(dir);
    const exceptions = mirrorExceptions.get(mirror);
    const seen = new Set();

    if (parentSt?.isSymbolicLink()) {
      add(
        mirror,
        "symlinked-mirror",
        `${parentRel} must be a real directory, not a symlink`,
      );
    } else if (dirSt?.isSymbolicLink()) {
      add(
        mirror,
        "symlinked-mirror",
        `${mirror} must be a real directory, not a symlink`,
      );
    } else if (dirSt && !dirSt.isDirectory()) {
      add(mirror, "stray-file", `${mirror} must be a directory`);
    } else if (dirSt?.isDirectory()) {
      for (const name of readdirSync(dir).sort()) {
        seen.add(name);
        const abs = join(dir, name);
        const label = `${mirror}/${name}`;
        const st = lstatSync(abs);
        const exception = exceptions.get(name);
        if (st.isSymbolicLink()) {
          const target = readlinkSync(abs);
          let resolvedMatches = false;
          if (
            target === `../../.agents/skills/${name}` &&
            canonical.has(name)
          ) {
            try {
              resolvedMatches =
                realpathSync(abs) === realpathSync(join(skillsDir, name));
            } catch {
              resolvedMatches = false;
            }
          }
          if (resolvedMatches) {
            if (exception)
              add(
                label,
                "stale-exception",
                "links to the canonical skill; remove it from mirrorExceptions",
              );
            continue;
          }
          if (exception) {
            external.push(`${label} -> ${target}`);
            continue;
          }
          add(
            label,
            "mirror-link",
            `links to ${target}; must link to ../../.agents/skills/${name} or be in mirrorExceptions`,
          );
        } else if (st.isDirectory()) {
          if (!exception)
            add(
              label,
              "mirror-unaccounted",
              "real directory in a mirror tree is not in mirrorExceptions",
            );
          scanSkill(label, abs, exception ?? {}, add);
        } else {
          add(
            label,
            "stray-file",
            "mirror trees hold only skill links and directories",
          );
        }
      }
    }
    for (const name of exceptions.keys()) {
      if (!seen.has(name))
        add(
          `${mirror}/${name}`,
          "stale-exception",
          "listed in mirrorExceptions but not on disk",
        );
    }
  }

  findNestedSkills(root, root, add);

  return {
    ok: true,
    value: { findings, legacy, external, checked: canonical.size },
  };
}

function main() {
  const args = parseArgs(argv.slice(2));
  if (!args.ok) {
    stderr.write(
      `verify-skills: ${args.error}\nusage: node scripts/verify-skills.mjs [--root <repo>] [--json]\n`,
    );
    exit(2);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(args.value.root ?? join(here, ".."));
  let result;
  try {
    result = verifySkills(root);
  } catch (e) {
    stderr.write(`verify-skills: ${e.message}\n`);
    exit(2);
  }
  if (!result.ok) {
    stderr.write(`verify-skills: ${result.error}\n`);
    exit(2);
  }
  const { findings, legacy, external, checked } = result.value;
  if (args.value.json) {
    stdout.write(
      JSON.stringify(
        { ok: findings.length === 0, checked, legacy, external, findings },
        null,
        2,
      ) + "\n",
    );
  } else {
    for (const f of findings)
      stdout.write(`${f.skill}: ${f.code}: ${f.detail}\n`);
    if (legacy.length)
      stderr.write(
        `verify-skills: legacy entries without file hashes: ${legacy.join(", ")}\n`,
      );
    if (external.length)
      stderr.write(
        `verify-skills: ${external.length} mirror exception link(s) not reviewable in CI\n`,
      );
    stderr.write(
      `verify-skills: ${checked} skill directories, ${findings.length} finding(s)\n`,
    );
  }
  exit(findings.length === 0 ? 0 : 1);
}

function isMain() {
  if (!argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv[1])
    );
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(argv[1]);
  }
}

if (isMain()) main();
