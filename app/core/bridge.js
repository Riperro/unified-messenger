// SPDX-License-Identifier: AGPL-3.0-or-later
// The Go helper (../bridge) that talks to WhatsApp and Google Messages.
//
// It's one background program for both, speaking one JSON object per line on
// stdin/stdout. It only starts once you link one of them (or on start-up if
// you linked one before), and stops when neither needs it.
import { EventEmitter } from "node:events";
import { helperLine } from "./log.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const EXE = process.platform === "win32" ? "um-bridge.exe" : "um-bridge";

/** Where the helper program is: next to the packaged app, or the dev build. */
export function findBridge() {
  const tries = [
    process.env.UM_BRIDGE,
    process.resourcesPath && path.join(process.resourcesPath, "bridge", EXE),
    path.join(here, "..", "bridge-bin", EXE),
    path.join(here, "..", "..", "bridge", EXE),
  ].filter(Boolean);
  return tries.find((p) => fs.existsSync(p)) || null;
}

const shared = new WeakMap();
/** One helper per data folder, shared by the WhatsApp and Google Messages networks. */
export function bridgeFor(store, log) {
  if (!shared.has(store)) shared.set(store, new Bridge(store, log));
  return shared.get(store);
}

class Bridge extends EventEmitter {
  constructor(store, log) {
    super();
    this.store = store;
    this.log = log;
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.users = new Set();
  }

  get running() { return !!this.proc; }

  dataDir() {
    // Older versions kept the WhatsApp session in "whatsapp"; keep using it if it's there.
    const old = path.join(this.store.dir, "whatsapp");
    const dir = fs.existsSync(old) ? old : path.join(this.store.dir, "helper");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async acquire(user) {
    this.users.add(user);
    if (this.proc) return this.ready;
    const exe = findBridge();
    if (!exe) throw new Error("The WhatsApp and Google Messages helper (um-bridge) is missing from this build.");
    const dataDir = this.dataDir();
    // (a .mjs "helper" is the stand-in used by the tests)
    const [cmd, args] = exe.endsWith(".mjs") ? [process.env.UM_NODE || "node", [exe, "-data", dataDir]] : [exe, ["-data", dataDir]];
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.proc = proc;
    this.ready = new Promise((resolve, reject) => {
      this.onReady = resolve;
      proc.once("error", (e) => reject(new Error("Couldn't start the helper: " + e.message)));
    });
    readline.createInterface({ input: proc.stdout }).on("line", (line) => this.onLine(line));
    readline.createInterface({ input: proc.stderr }).on("line", (line) => { helperLine(line); if (process.env.UM_DEBUG) this.log("[helper]", line); });
    proc.on("exit", (code) => {
      this.proc = null;
      for (const p of this.pending.values()) p.reject(new Error("helper stopped"));
      this.pending.clear();
      if (!this.stopping) { this.log("[helper] exited", code); this.emit("exit", code); }
    });
    const t = setTimeout(() => this.onReady?.(), 8000); // older helpers may not say "ready"
    await this.ready;
    clearTimeout(t);
  }

  async release(user) {
    this.users.delete(user);
    if (this.users.size || !this.proc) return;
    this.stopping = true;
    const p = this.proc;
    p.stdin.end();
    await new Promise((r) => { const t = setTimeout(() => { try { p.kill(); } catch {} r(); }, 3000); p.once("exit", () => { clearTimeout(t); r(); }); });
    this.stopping = false;
  }

  call(cmd, args = {}, timeout = 60000) {
    if (!this.proc) return Promise.reject(new Error("not connected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("took too long to answer")); }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc.stdin.write(JSON.stringify({ id, cmd, args }) + "\n");
    });
  }

  onLine(line) {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    if (o.id !== undefined && !o.event) {
      const p = this.pending.get(o.id);
      if (!p) return;
      this.pending.delete(o.id);
      if (o.ok) p.resolve(o.result); else p.reject(new Error(o.error || "error"));
      return;
    }
    if (o.event === "ready") { this.onReady?.(); return; }
    const d = o.data || {};
    this.emit("event:" + (d.network || "whatsapp"), o.event, d);
  }
}

/** What WhatsApp and Google Messages have in common: the helper, the link state and files. */
export class BridgedNetwork extends EventEmitter {
  constructor({ store, log = console.log }, network, label) {
    super();
    this.network = network;
    this.label = label;
    this.store = store;
    this.log = log;
    this.me = "";
    this.roster = { has: () => true }; // these networks show every chat; no message requests
    this.bridge = bridgeFor(store, log);
    this.bridge.on("event:" + network, (ev, d) => {
      try { this.onEvent(ev, d); } catch (e) { this.log(`[${network}] event`, ev, e.message); }
    });
    this.bridge.on("exit", () => {
      if (!this.bridge.users.has(this)) return;
      this.bridge.users.delete(this);
      this.setStatus({ state: "error", error: `The ${label} helper stopped. It will restart in a moment.` });
      if (this.linked) setTimeout(() => this.connect().catch(() => {}), 5000);
    });
    this.status = { network, state: "logged_out", linked: this.linked, available: !!findBridge() };
  }

  get proc() { return this.bridge.users.has(this) && this.bridge.running; }
  get linked() { return !!this.store.state.accounts[this.network]?.linked; }
  set linked(v) {
    if (v) this.store.state.accounts[this.network] = { ...this.store.state.accounts[this.network], linked: true, me: this.me };
    else delete this.store.state.accounts[this.network];
    this.store.saveState();
  }

  getStatus() { return this.status; }
  setStatus(patch) {
    this.status = { network: this.network, ...patch, linked: this.linked, available: !!findBridge() };
    this.emit("state", this.status);
  }

  async start() { await this.bridge.acquire(this); }
  async stop() { await this.bridge.release(this); }

  call(cmd, args, timeout) {
    if (!this.proc) return Promise.reject(new Error(`${this.label} isn't connected right now`));
    return this.bridge.call(cmd, args, timeout).catch((e) => { throw new Error(this.friendly(e.message)); });
  }

  friendly(e) {
    if (/not connected/i.test(e)) return `${this.label} isn't connected right now`;
    if (/dial|websocket|no such host|timeout|connection refused|network is unreachable/i.test(e)) return `Couldn't reach ${this.label}. Check your internet connection and try again.`;
    return e || `${this.label} error`;
  }

  /** Move a file the helper saved into the app's media folder, where the window can show it. */
  adopt(p) {
    if (!p) return p;
    const dest = path.join(this.store.mediaDir, path.basename(p));
    if (dest === p) return p;
    try { fs.renameSync(p, dest); } catch { try { fs.copyFileSync(p, dest); fs.rmSync(p, { force: true }); } catch { return p; } }
    return dest;
  }

  async loadOlder() { return { count: 0, done: true }; }
  setActive() {}
  setTrust() {}
  async notYet() { throw new Error(`That isn't available for ${this.label} chats yet`); }
  createGroup() { return this.notYet(); }
  joinRoom() { return this.notYet(); }
  inviteToGroup() { return this.notYet(); }
  removeFromGroup() { return this.notYet(); }
  setGroupSubject() { return this.notYet(); }
  setGroupRole() { return this.notYet(); }
  block() { return this.notYet(); }
  answerSubscription() { return this.notYet(); }
  async leaveRoom() {} // deleting a group chat here only removes it from this computer
  async renameContact() {} // the new name is kept on this computer only
}
