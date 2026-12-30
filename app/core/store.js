// SPDX-License-Identifier: AGPL-3.0-or-later
// Very small on-disk store. Everything lives under one data directory:
//   state.json            accounts, chats, settings
//   msgs/<hash>.json      messages of one chat
//   media/                downloaded and sent files
//   omemo-<account>.json  encryption keys and sessions
import fs from "node:fs";
import path from "node:path";
import { debounce, hashName } from "./util.js";

export class Store {
  constructor(dataDir, { secrets } = {}) {
    this.dir = dataDir;
    this.secrets = secrets; // { encrypt(str)->str, decrypt(str)->str } or null
    fs.mkdirSync(path.join(dataDir, "msgs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "media"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "tmp"), { recursive: true });
    this.state = readJSON(path.join(dataDir, "state.json"), { accounts: {}, chats: {}, settings: {} });
    this.msgCache = new Map(); // chatKey -> array
    this.dirty = new Set();
    this.saveState = debounce(() => writeJSON(path.join(this.dir, "state.json"), this.state), 300);
    this.saveMsgs = debounce(() => {
      for (const k of this.dirty) writeJSON(this.msgPath(k), this.msgCache.get(k) || []);
      this.dirty.clear();
    }, 400);
  }

  get mediaDir() { return path.join(this.dir, "media"); }
  get tmpDir() { return path.join(this.dir, "tmp"); }
  msgPath(chatKey) { return path.join(this.dir, "msgs", hashName(chatKey) + ".json"); }

  // ---- accounts ----
  getAccount(network) {
    const a = this.state.accounts[network];
    if (!a) return null;
    const out = { ...a };
    if (a.passwordEnc && this.secrets) {
      try { out.password = this.secrets.decrypt(a.passwordEnc); } catch { out.password = ""; }
    }
    delete out.passwordEnc;
    return out;
  }
  setAccount(network, acc) {
    if (!acc) {
      delete this.state.accounts[network];
    } else {
      const a = { ...acc };
      if (this.secrets && a.password) {
        a.passwordEnc = this.secrets.encrypt(a.password);
        delete a.password;
      }
      this.state.accounts[network] = a;
    }
    this.saveState();
  }
  patchAccount(network, patch) {
    const a = this.state.accounts[network];
    if (!a) return;
    Object.assign(a, patch);
    this.saveState();
  }

  // ---- chats ----
  chats() { return Object.values(this.state.chats); }
  chat(key) { return this.state.chats[key]; }
  upsertChat(c) {
    const prev = this.state.chats[c.key];
    const next = { unread: 0, ...prev, ...stripUndef(c) };
    this.state.chats[c.key] = next;
    this.saveState();
    return next;
  }
  removeChat(key) {
    delete this.state.chats[key];
    this.msgCache.delete(key);
    try { fs.rmSync(this.msgPath(key)); } catch {}
    this.saveState();
  }

  // ---- messages ----
  messages(chatKey) {
    if (!this.msgCache.has(chatKey)) this.msgCache.set(chatKey, readJSON(this.msgPath(chatKey), []));
    return this.msgCache.get(chatKey);
  }
  findMessage(chatKey, id) {
    if (!id) return null;
    const list = this.messages(chatKey);
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.id === id || m.stanzaId === id || m.originId === id || m.captionId === id || m.captionStanzaId === id) return m;
    }
    return null;
  }
  /** Insert or merge a message. Returns { msg, isNew }. */
  putMessage(chatKey, m) {
    const list = this.messages(chatKey);
    const existing = this.findMessage(chatKey, m.id) || (m.stanzaId && this.findMessage(chatKey, m.stanzaId));
    if (existing) {
      // Keep the better status and never resurrect a deleted message.
      const status = betterStatus(existing.status, m.status);
      Object.assign(existing, stripUndef({ ...m, reactions: existing.reactions, deleted: existing.deleted || m.deleted, edited: existing.edited || m.edited, text: existing.edited ? existing.text : m.text }), { status });
      this.touch(chatKey);
      return { msg: existing, isNew: false };
    }
    list.push(m);
    if (list.length > 1 && list[list.length - 2].ts > m.ts) list.sort((a, b) => a.ts - b.ts);
    this.touch(chatKey);
    return { msg: m, isNew: true };
  }
  removeMessage(chatKey, id) {
    const list = this.messages(chatKey);
    const i = list.findIndex((m) => m.id === id);
    if (i >= 0) list.splice(i, 1);
    this.touch(chatKey);
  }
  touch(chatKey) {
    this.dirty.add(chatKey);
    this.saveMsgs();
  }
  flush() {
    this.saveState.flush();
    this.saveMsgs.flush();
  }

  // ---- generic json blobs (omemo keys etc.) ----
  readBlob(name, def) { return readJSON(path.join(this.dir, name), def); }
  writeBlob(name, v) { writeJSON(path.join(this.dir, name), v); }
}

const RANK = { failed: 0, pending: 1, sent: 2, delivered: 3, read: 4 };
export function betterStatus(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a === "failed" && b !== "failed") return b;
  return (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a;
}

function stripUndef(o) {
  const r = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) r[k] = v;
  return r;
}

function readJSON(p, def) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return def; }
}
function writeJSON(p, v) {
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 }); // only your user account can read it
  fs.renameSync(tmp, p);
}
