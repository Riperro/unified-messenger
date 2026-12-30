// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore of your chats.
//
// A backup file holds your settings, chat list, messages and (if you choose)
// photos and files. It is locked with a passphrase you pick (AES-256-GCM,
// key from scrypt), because it contains every message in readable form.
// Left out on purpose: your saved passwords (they are locked to this
// computer anyway), your encryption device keys (a restored copy becomes a
// new device) and the WhatsApp link (link again after restoring).
//
// File layout: "UMBK1" | salt(16) | iv(12) | encrypted gzip stream | tag(16)
// The gzip stream is a list of entries: u16 name length, name, u64 size, bytes.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";

const MAGIC = Buffer.from("UMBK1");
const KEYLEN = 32;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function deriveKey(pass, salt) {
  return new Promise((res, rej) => crypto.scrypt(String(pass).normalize("NFC"), salt, KEYLEN, SCRYPT, (e, k) => (e ? rej(e) : res(k))));
}

function* entriesOf(dataDir, { includeMedia }) {
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  // Keep which accounts you use, but not their locked passwords.
  for (const a of Object.values(state.accounts || {})) { delete a.passwordEnc; delete a.password; }
  yield ["state.json", Buffer.from(JSON.stringify(state))];
  const dirs = ["msgs", ...(includeMedia ? ["media"] : [])];
  for (const d of dirs) {
    const full = path.join(dataDir, d);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full)) {
      const p = path.join(full, f);
      if (fs.statSync(p).isFile()) yield [d + "/" + f, p];
    }
  }
}

async function* records(dataDir, opts) {
  for (const [name, src] of entriesOf(dataDir, opts)) {
    const nameBuf = Buffer.from(name);
    const size = Buffer.isBuffer(src) ? src.length : fs.statSync(src).size;
    const head = Buffer.alloc(2 + nameBuf.length + 8);
    head.writeUInt16BE(nameBuf.length, 0);
    nameBuf.copy(head, 2);
    head.writeBigUInt64BE(BigInt(size), 2 + nameBuf.length);
    yield head;
    if (Buffer.isBuffer(src)) yield src;
    else for await (const chunk of fs.createReadStream(src)) yield chunk;
  }
}

/** Write a locked backup file to `outFile`. */
export async function createBackup(dataDir, outFile, { passphrase, includeMedia = true }) {
  if (!passphrase || String(passphrase).length < 8) throw new Error("Pick a passphrase of at least 8 characters");
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = await deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, salt, iv]));
  await pipeline(Readable.from(records(dataDir, { includeMedia })), zlib.createGzip({ level: 6 }), cipher, out, { end: false });
  await new Promise((res, rej) => out.end(cipher.getAuthTag(), (e) => (e ? rej(e) : res())));
  return { size: fs.statSync(outFile).size };
}

/** Unlock a backup file and return its entries as { name -> Buffer|tmpPath }. */
export async function readBackup(file, passphrase, tmpDir) {
  const fd = fs.openSync(file, "r");
  const total = fs.fstatSync(fd).size;
  const head = Buffer.alloc(MAGIC.length + 28);
  fs.readSync(fd, head, 0, head.length, 0);
  const tag = Buffer.alloc(16);
  fs.readSync(fd, tag, 0, 16, total - 16);
  fs.closeSync(fd);
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("That isn't a Unified Messenger backup");
  const salt = head.subarray(MAGIC.length, MAGIC.length + 16), iv = head.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const key = await deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  // Parse entries as they stream out; big files go to a temporary folder.
  const work = fs.mkdtempSync(path.join(tmpDir, "restore-"));
  const entries = [];
  let buf = Buffer.alloc(0), cur = null;
  const parser = new Transform({
    transform(chunk, _enc, cb) {
      buf = Buffer.concat([buf, chunk]);
      try {
        for (;;) {
          if (!cur) {
            if (buf.length < 2) break;
            const nl = buf.readUInt16BE(0);
            if (buf.length < 2 + nl + 8) break;
            const name = buf.subarray(2, 2 + nl).toString();
            if (name.includes("..") || path.isAbsolute(name) || !/^(state\.json|msgs\/[^/]+|media\/[^/]+)$/.test(name)) throw new Error("Backup file is damaged");
            const size = Number(buf.readBigUInt64BE(2 + nl));
            const tmp = path.join(work, String(entries.length));
            cur = { name, left: size, tmp, fd: fs.openSync(tmp, "w", 0o600) };
            buf = buf.subarray(2 + nl + 8);
          }
          const take = Math.min(cur.left, buf.length);
          if (take) fs.writeSync(cur.fd, buf.subarray(0, take));
          cur.left -= take;
          buf = buf.subarray(take);
          if (cur.left === 0) { fs.closeSync(cur.fd); entries.push({ name: cur.name, tmp: cur.tmp }); cur = null; continue; }
          break;
        }
        cb();
      } catch (e) { cb(e); }
    },
  });
  try {
    await pipeline(fs.createReadStream(file, { start: head.length, end: total - 17 }), decipher, zlib.createGunzip(), parser);
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    if (/unable to authenticate|bad decrypt|unsupported state/i.test(e.message)) throw new Error("Wrong passphrase, or the backup file is damaged");
    throw e;
  }
  if (!entries.some((e) => e.name === "state.json")) { fs.rmSync(work, { recursive: true, force: true }); throw new Error("Backup file is damaged"); }
  return { entries, work };
}
