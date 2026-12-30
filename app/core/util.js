// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID, createHash } from "node:crypto";

export const uuid = () => randomUUID();
export const now = () => Date.now();
export const sha1 = (s) => createHash("sha1").update(s).digest("base64");
export const hashName = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);

export const b64 = {
  enc: (buf) => Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf).toString("base64"),
  dec: (s) => Buffer.from(String(s || "").replace(/\s+/g, ""), "base64"),
  decAB: (s) => {
    const b = Buffer.from(String(s || "").replace(/\s+/g, ""), "base64");
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
};

export function toArrayBuffer(u8) {
  const b = Buffer.isBuffer(u8) ? u8 : Buffer.from(u8);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

/** Binary string (one char per byte) <-> bytes, as used by the Signal libraries. */
export const binstr = {
  toBuf: (s) => Buffer.from(s, "latin1"),
  fromBuf: (b) => Buffer.from(b).toString("latin1"),
};

export function debounce(fn, ms) {
  let t = null;
  const d = (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
  d.flush = () => {
    if (t) {
      clearTimeout(t);
      t = null;
      fn();
    }
  };
  return d;
}

export function kindFromMime(mime = "", name = "") {
  // Stickers travel as small pictures named sticker-….webp (or .png).
  if (/(^|\/)sticker[-_][^/]*\.(webp|png)$/i.test(name) && (!mime || mime.startsWith("image/"))) return "sticker";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (["jpg", "jpeg", "png", "gif", "webp", "heic"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "mkv", "3gp"].includes(ext)) return "video";
  if (["m4a", "mp3", "ogg", "oga", "opus", "aac", "wav", "amr"].includes(ext)) return "audio";
  return "file";
}

export const MIME_BY_EXT = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4a: "audio/mp4", mp3: "audio/mpeg",
  ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", aac: "audio/aac", wav: "audio/wav",
  pdf: "application/pdf", txt: "text/plain", zip: "application/zip",
};

export function mimeFromName(name = "") {
  return MIME_BY_EXT[(name.split(".").pop() || "").toLowerCase()] || "application/octet-stream";
}

/** Serialize values containing ArrayBuffers / typed arrays to JSON-safe form and back. */
export function packBinary(v) {
  if (v instanceof ArrayBuffer) return { __ab: Buffer.from(new Uint8Array(v)).toString("base64") };
  if (ArrayBuffer.isView(v)) return { __ab: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64") };
  if (Array.isArray(v)) return v.map(packBinary);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = packBinary(x);
    return o;
  }
  return v;
}
export function unpackBinary(v) {
  if (Array.isArray(v)) return v.map(unpackBinary);
  if (v && typeof v === "object") {
    if (typeof v.__ab === "string" && Object.keys(v).length === 1) return b64.decAB(v.__ab);
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = unpackBinary(x);
    return o;
  }
  return v;
}

export function cleanText(s) {
  return typeof s === "string" ? s.replace(/\r\n/g, "\n") : "";
}

/** Copy the methods of each `Source` class onto `Target` (used to split a big class over files). */
export function mixin(Target, ...Sources) {
  for (const S of Sources) {
    for (const k of Object.getOwnPropertyNames(S.prototype)) {
      if (k === "constructor") continue;
      if (Object.prototype.hasOwnProperty.call(Target.prototype, k)) throw new Error(`mixin: ${Target.name}.${k} defined twice`);
      Object.defineProperty(Target.prototype, k, Object.getOwnPropertyDescriptor(S.prototype, k));
    }
  }
}
