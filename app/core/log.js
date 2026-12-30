// SPDX-License-Identifier: AGPL-3.0-or-later
// The app's log files, in the data folder's logs/ folder:
//   app.log     everything worth knowing (sign-ins, connections, helper
//               messages, warnings and errors), newest at the bottom
//   errors.log  errors only, so a problem is easy to find and send
// Each file is capped (app.log 2 MB, errors.log 1 MB) and the previous one
// is kept as .1 / .2. Passwords, keys and tokens are blanked before writing.
import fs from "node:fs";
import path from "node:path";

let dir = null;
let header = "";
const LIMITS = { "app.log": 2 * 1024 * 1024, "errors.log": 1024 * 1024 };
const KEEP = 2;
const debug = () => !!process.env.UM_DEBUG;

export function setLogDir(d, info = {}) {
  try {
    fs.mkdirSync(d, { recursive: true });
    dir = d;
    header = `Unified Messenger ${info.version || "?"} · ${process.platform} ${process.arch} · Node ${process.versions.node}${process.versions.electron ? " · Electron " + process.versions.electron : ""}`;
    write("info", "app", "started: " + header);
  } catch { dir = null; }
}
export const logDir = () => dir;

/** Blank out anything that looks like a secret. */
export function redact(s) {
  return String(s)
    .replace(/("?(?:password|passwd|pass|apiKey|api_key|token|secret|authorization|credential|cookie)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1[hidden]")
    .replace(/([?&](?:token|key|sig|signature|auth|access_token|code)=)[^&\s"']+/gi, "$1[hidden]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [hidden]")
    .replace(/<auth\b[^>]*>[^<]*<\/auth>/g, "<auth>[hidden]</auth>")
    .replace(/[A-Za-z0-9+/]{200,}={0,2}/g, (m) => `[${m.length} chars of data]`);
}

function rotate(file, limit) {
  try {
    if (fs.statSync(file).size < limit) return;
    for (let i = KEEP; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i}`);
    }
  } catch {}
}

function append(name, line) {
  if (!dir) return;
  const file = path.join(dir, name);
  rotate(file, LIMITS[name]);
  try { fs.appendFileSync(file, line, { mode: 0o600 }); } catch {}
}

function text(x) {
  if (x instanceof Error) return x.stack || x.message;
  if (typeof x === "string") return x;
  try { return JSON.stringify(x); } catch { return String(x); }
}

export function write(level, area, ...parts) {
  const msg = redact(parts.map(text).join(" ")).slice(0, 8000);
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${area}] ${msg}\n`;
  if (level === "error" || debug()) (level === "error" ? console.error : console.log)(line.trimEnd());
  append("app.log", line);
  if (level === "error") append("errors.log", line);
}

export const logError = (where, e) => write("error", where, e?.calledFrom ? `${text(e)}\n  called from ${e.calledFrom}` : e);
export const logWarn = (where, ...m) => write("warn", where, ...m);
export const logInfo = (where, ...m) => write("info", where, ...m);

/**
 * A `log(...)` function for the core and the networks. Their lines start
 * with a tag like "[xmpp]"; words like "failed" make it a warning.
 */
export function makeLogger() {
  return (...a) => {
    let area = "core";
    if (typeof a[0] === "string" && /^\[[^\]]+\]$/.test(a[0])) area = a.shift().slice(1, -1);
    const s = a.map(text).join(" ");
    const level = /\b(error|failed|fail|couldn't|cannot|can't|exception|crash)/i.test(s) ? "warn" : "info";
    write(level, area, s);
  };
}

/** Lines from the helper program (WhatsApp / Google Messages), which says its own level. */
export function helperLine(line) {
  const lvl = /\b(ERR|ERROR|FATAL|PANIC)\b/.test(line) ? "error" : /\b(WRN|WARN)\b/.test(line) ? "warn" : /\bDEBUG|DBG\b/.test(line) ? null : "info";
  if (lvl) write(lvl, "helper", line);
}

/** The newest lines of a log, for Settings → Help. */
export function tail(name = "errors.log", lines = 60) {
  if (!dir || !LIMITS[name]) return [];
  const out = [];
  for (const f of [`${name}.1`, name]) {
    try { out.push(...fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean)); } catch {}
  }
  return out.slice(-lines);
}
export const appInfo = () => header;
