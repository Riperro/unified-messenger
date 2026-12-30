// SPDX-License-Identifier: AGPL-3.0-or-later
// XMPP network for Unified Messenger.
//
// The goal is that an XMPP account behaves like WhatsApp: messages are end-to-end
// encrypted by default (OMEMO), you see sent/delivered/read ticks and typing,
// you can reply, react, edit and delete for everyone, send files, photos and
// voice notes, and use group chats. Every feature below maps to a standard
// extension (XEP) so it works with other modern XMPP apps too.
//
//   XEP-0030/0115  service discovery + entity caps     XEP-0280 carbons (multi-device)
//   XEP-0198       stream management (reliable resume) XEP-0313 message archive (history/offline)
//   XEP-0184       delivery receipts                   XEP-0333 read markers
//   XEP-0085       typing                              XEP-0308 edit
//   XEP-0424       delete for everyone                 XEP-0444 reactions
//   XEP-0461/0428  replies with fallback               XEP-0363/0066 file upload + links
//   XEP-0045/0249  group chats + invitations           XEP-0402 bookmarks (group list sync)
//   XEP-0384       OMEMO encryption (v0.3)             XEP-0084/0153 avatars
//   XEP-0172       nicknames                           XEP-0012 last seen
//   XEP-0352       client state (battery/data saving)  XEP-0191 blocking
//   XEP-0359       stable message ids                  XEP-0199 ping
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { client, xml, jid as parseJid } from "@xmpp/client";
import { Omemo, NS_OMEMO, NS_OMEMO2, NODE_DEVICES, NODE_DEVICES2, encryptFile, decryptFile } from "../omemo.js";
import { uuid, sha1, kindFromMime, mimeFromName, cleanText, b64 } from "../util.js";
import { NS_JINGLE, NS_JMI } from "../jingle.js";
import { NS, NS_GC, bare, resourceOf } from "./xmpp-common.js";
import { GroupChats } from "./xmpp-groups.js";
import { Calls } from "./xmpp-calls.js";
import { mixin } from "../util.js";

const APP_VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version; } catch { return "unknown"; } })();

const CAPS_NODE = "https://github.com/unified-messenger";
const IDENTITY = { category: "client", type: "pc", name: "Unified Messenger" };
const FEATURES = [
  NS.disco, NS.caps, NS.receipts, NS.markers, NS.chatstates, NS.correct, NS.retract, NS.retract0, NS.reactions,
  NS.reply, NS.oob, NS.muc, "urn:xmpp:reference:0",
  "urn:xmpp:jingle:1", "urn:xmpp:jingle:apps:rtp:1", "urn:xmpp:jingle:apps:rtp:audio", "urn:xmpp:jingle:apps:rtp:video",
  "urn:xmpp:jingle:transports:ice-udp:1", "urn:xmpp:jingle:apps:dtls:0", "urn:xmpp:jingle-message:0", "urn:xmpp:jingle:apps:grouping:0",
  "urn:xmpp:jingle:apps:rtp:rtcp-fb:0", "urn:xmpp:jingle:apps:rtp:rtp-hdrext:0", "urn:xmpp:jingle:apps:rtp:ssma:0", NS.conference, NS.ping, NS.time, NS.version, NS.last, NS_OMEMO + ".devicelist+notify", ...(process.env.UM_OMEMO2 === "0" ? [] : [NODE_DEVICES2 + "+notify"]),
  NS.avatarMeta + "+notify", NS.nick + "+notify", NS.bookmarks + "+notify", "urn:xmpp:bookmarks:1+notify",
].sort();

export class XmppNetwork extends EventEmitter {
  constructor({ store, log = console.log, id = "xmpp" }) {
    super();
    this.network = id; // "xmpp" for the first account, "xmpp2", "xmpp3"… for more
    this.store = store;
    this.log = (...a) => log(`[${id}]`, ...a);
    this.xmpp = null;
    this.me = "";
    this.status = { network: id, state: "logged_out" };
    this.roster = new Map(); // bare -> { name, subscription, ask, groups }
    this.presence = new Map(); // bare -> Map(resource -> {show, status})
    this.rooms = new Map(); // room bare -> { nick, joined, occupants: Map(nick -> {jid, affiliation, role}), name, nonAnonymous, membersOnly, subject }
    this.pendingAcks = new Map(); // stanza id -> { chatId, msgId }
    this.inFlight = new Set();
    this.seen = new Set(); // chat|id of stanzas already handled this session (offline delivery + archive overlap)
    this.sentIds = new Set();
    this.calls = new Map(); // sid -> call // ids of messages sent from this device (to spot group echoes)
    this.uploadService = null;
    this.omemo = null;
    this.active = true;
  }

  // ---------------- account lifecycle ----------------

  getStatus() { return this.status; }

  setStatus(patch) {
    this.status = { network: this.network, ...patch, saved: !!this.store.state.accounts[this.network] };
    this.emit("state", this.status);
  }

  /** Sign in with a new account and remember it. */
  async login({ jid, password, service, resource }) {
    jid = String(jid || "").trim();
    if (!/^[^@\s]+@[^@\s/]+$/.test(jid)) throw new Error("Enter your address like name@example.org");
    if (!password) throw new Error("Enter your password");
    await this.stop();
    const acc = { jid: jid.toLowerCase(), password, service: service || "", resource: resource || "um-" + uuid().slice(0, 8) };
    await this.start(acc, true);
    this.store.setAccount(this.network, { ...acc, mamLast: null });
    this.setStatus({ ...this.status });
  }

  /**
   * Create a new account on a server that allows sign-up from apps
   * (XEP-0077 in-band registration), then sign in with it.
   */
  async register({ jid, password, service }) {
    jid = String(jid || "").trim().toLowerCase();
    if (!/^[^@\s/]+@[^@\s/]+$/.test(jid)) throw new Error("Pick an address like name@example.org");
    if (!password || password.length < 8) throw new Error("Use a password with at least 8 characters");
    const [local, domain] = jid.split("@");
    let failure = null;
    // The sign-in step is where the server is ready for us but we haven't
    // logged in yet: register there, then log in with the new account.
    const credentials = async (authenticate, mechanisms, _fast, entity) => {
      try {
        const form = await entity.iqCaller.request(xml("iq", { type: "get", to: domain }, xml("query", { xmlns: NS.register })), 15000);
        const q = form.getChild("query", NS.register);
        const oob = q?.getChild("x", NS.oob)?.getChildText("url");
        const xform = q?.getChild("x", NS.data);
        const fields = xform?.getChildren("field") || [];
        if (fields.some((f) => f.getChild("media") || /captcha|ocr|qa/i.test(f.attrs.var || ""))) {
          throw Object.assign(new Error("This server wants you to sign up on its website" + (oob ? ": " + oob : "") + ", then sign in here."), { final: true });
        }
        if (!q?.getChild("username") && !fields.some((f) => f.attrs.var === "username")) {
          throw Object.assign(new Error("This server doesn't allow creating accounts from apps" + (oob ? ". You can sign up at " + oob : "") + "."), { final: true });
        }
        const payload = xform
          ? xml("x", { xmlns: NS.data, type: "submit" },
              xml("field", { var: "FORM_TYPE" }, xml("value", {}, NS.register)),
              xml("field", { var: "username" }, xml("value", {}, local)),
              xml("field", { var: "password" }, xml("value", {}, password)))
          : [xml("username", {}, local), xml("password", {}, password)];
        await entity.iqCaller.request(xml("iq", { type: "set", to: domain }, xml("query", { xmlns: NS.register }, payload)), 20000);
      } catch (e) {
        const cond = e.condition || "";
        failure = e.final ? e : new Error(
          cond === "conflict" ? "That address is already taken. Try another name." :
          cond === "not-acceptable" ? "The server didn't accept that name or password." :
          cond === "not-allowed" || cond === "forbidden" ? "This server doesn't allow new accounts right now." :
          cond === "service-unavailable" || cond === "feature-not-implemented" ? "This server doesn't allow creating accounts from apps." :
          cond === "resource-constraint" ? "The server says too many accounts were made recently. Try later." :
          e.message || "Couldn't create the account");
        throw failure;
      }
      const mech = mechanisms.find((m) => m.startsWith("SCRAM")) || mechanisms.find((m) => m === "PLAIN" && entity.isSecure()) || mechanisms[0];
      await authenticate({ username: local, password }, mech);
    };
    const x = client({ service: service || domain, domain, credentials, resource: "um-setup" });
    x.on("error", () => {});
    try {
      await new Promise((resolve, reject) => {
        x.once("online", resolve);
        x.start().catch((e) => reject(failure || e));
        setTimeout(() => reject(failure || new Error("The server didn't answer")), 30000);
      });
    } finally {
      x.reconnect?.stop?.();
      await x.stop().catch(() => {});
    }
    await this.login({ jid, password, service });
  }

  /** Connect with the saved account, if there is one. */
  async connect() {
    const acc = this.store.getAccount(this.network);
    if (!acc || !acc.password) {
      this.setStatus({ state: "logged_out" });
      return;
    }
    await this.start(acc, false).catch((e) => this.log("connect failed", e.message));
  }

  async logout() {
    await this.stop();
    this.store.setAccount(this.network, null);
    this.setStatus({ state: "logged_out" });
  }

  async stop() {
    const x = this.xmpp;
    this.xmpp = null;
    if (x) {
      try { x.reconnect?.stop?.(); } catch {}
      try { await Promise.race([x.stop(), new Promise((r) => setTimeout(r, 3000))]); } catch {}
    }
  }

  start(acc, firstLogin) {
    const [local, domain] = acc.jid.split("@");
    this.me = acc.jid;
    const service = acc.service || domain; // @xmpp/client resolves DNS SRV / host-meta from the domain
    const x = client({ service, domain, username: local, password: acc.password, resource: acc.resource });
    this.xmpp = x;
    this.acc = acc;
    this.setStatus({ state: "connecting", me: acc.jid });

    x.on("error", (err) => {
      this.log("error", err?.condition || err?.message || err);
      if (err?.condition === "not-authorized" || /not-authorized|authentication/i.test(err?.message || "")) {
        this.setStatus({ state: "error", me: acc.jid, error: "Wrong address or password" });
        x.reconnect?.stop?.();
      }
    });
    x.on("offline", () => this.setStatus({ state: "disconnected", me: acc.jid }));
    x.on("status", (s) => {
      if (s === "disconnect" && this.status.state === "connected") this.setStatus({ state: "connecting", me: acc.jid });
    });
    x.on("online", (address) => this.onOnline(address).catch((e) => this.log("setup failed", e.stack || e.message)));
    x.streamManagement?.on("resumed", () => this.setStatus({ state: "connected", me: this.me, resumed: true }));
    x.streamManagement?.on("ack", (st) => this.onAck(st));
    x.streamManagement?.on("fail", (st) => this.onFail(st));
    // Handle stanzas one at a time, in order, so that (say) a delete never
    // overtakes the message it deletes while that one is still decrypting.
    let chain = Promise.resolve();
    x.on("stanza", (st) => {
      chain = chain.then(() => this.onStanza(st)).catch((e) => this.log("stanza handler failed", e.stack || e.message));
    });

    this.setupIqHandlers(x);
    // Remember where each request came from, so an unanswered error can be traced.
    const req = x.iqCaller.request.bind(x.iqCaller);
    x.iqCaller.request = (el, timeout) => {
      const where = new Error().stack.split("\n").slice(2, 5).map((l) => l.trim()).join(" < ");
      return req(el, timeout).catch((e) => { try { e.calledFrom = el.getChildren()[0]?.name + " " + (el.getChildren()[0]?.attrs.xmlns || "") + " @ " + where; } catch {} throw e; });
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const onOnline = () => { if (!settled) { settled = true; resolve(); } };
      x.once("online", onOnline);
      x.start().catch((err) => {
        if (settled) return;
        settled = true;
        const msg = err?.condition === "not-authorized" ? "Wrong address or password" : err?.message || String(err);
        this.setStatus({ state: "error", me: acc.jid, error: msg });
        if (firstLogin) {
          x.reconnect?.stop?.();
          x.stop().catch(() => {});
          this.xmpp = null;
        }
        reject(new Error(msg));
      });
    });
  }

  setupIqHandlers(x) {
    const discoInfo = (ctx) => {
      const node = ctx.element.attrs.node;
      return xml("query", { xmlns: NS.disco, ...(node ? { node } : {}) },
        xml("identity", IDENTITY),
        ...FEATURES.map((v) => xml("feature", { var: v })));
    };
    x.iqCallee.get(NS.disco, "query", discoInfo);
    x.iqCallee.get(NS.ping, "ping", () => true);
    x.iqCallee.get(NS.version, "query", () => xml("query", { xmlns: NS.version }, xml("name", {}, "Unified Messenger"), xml("version", {}, APP_VERSION)));
    x.iqCallee.get(NS.time, "time", () => {
      const d = new Date();
      const off = -d.getTimezoneOffset();
      const tzo = (off >= 0 ? "+" : "-") + String(Math.floor(Math.abs(off) / 60)).padStart(2, "0") + ":" + String(Math.abs(off) % 60).padStart(2, "0");
      return xml("time", { xmlns: NS.time }, xml("tzo", {}, tzo), xml("utc", {}, d.toISOString()));
    });
    x.iqCallee.set(NS_JINGLE, "jingle", (ctx) => this.onJingle(ctx.stanza, ctx.element));
    x.iqCallee.set(NS.roster, "query", (ctx) => {
      // Roster push: only accept from our own server.
      const from = ctx.stanza.attrs.from;
      if (from && bare(from) !== this.me) return;
      for (const item of ctx.element.getChildren("item")) this.applyRosterItem(item);
      return true;
    });
  }

  capsVer() {
    let s = `${IDENTITY.category}/${IDENTITY.type}//${IDENTITY.name}<`;
    for (const f of FEATURES) s += f + "<";
    return sha1(s);
  }

  presenceStanza(attrs = {}, extra = []) {
    const statusText = attrs.to ? "" : (this.store.getAccount(this.network)?.statusText || "");
    return xml("presence", attrs,
      ...(statusText ? [xml("status", {}, statusText)] : []),
      xml("c", { xmlns: NS.caps, hash: "sha-1", node: CAPS_NODE, ver: this.capsVer() }),
      ...extra);
  }

  async iq(el, timeout = 20000) {
    if (!this.xmpp) throw new Error("not connected");
    return this.xmpp.iqCaller.request(el, timeout);
  }

  async send(el) {
    if (!this.xmpp || this.xmpp.status !== "online") throw new Error("not connected");
    await this.xmpp.send(el);
  }

  async onOnline(address) {
    // Let stream management finish enabling before we send or receive
    // anything, otherwise the stanza counters on each side disagree and the
    // server drops the connection.
    const sm = this.xmpp?.streamManagement;
    for (let i = 0; sm && !sm.enabled && i < 50; i++) await new Promise((r) => setTimeout(r, 100));
    this.me = bare(address.toString());
    this.fullJid = address.toString();
    this.setStatus({ state: "connected", me: this.me });
    // Load encryption keys before anything can arrive (offline messages are
    // delivered right after our first presence).
    await this.initOmemo().catch((e) => this.log("omemo init failed", e.stack || e.message));
    await this.send(this.presenceStanza());
    await this.send(xml("iq", { type: "set", id: uuid() }, xml("enable", { xmlns: NS.carbons })));
    if (!this.active) await this.send(xml("inactive", { xmlns: NS.csi })).catch(() => {});
    await this.fetchRoster().catch((e) => this.log("roster", e.message));
    await this.setupOmemo().catch((e) => this.log("omemo setup failed", e.stack || e.message));
    this.discoverUpload().catch((e) => this.log("upload discovery", e.message));
    this.fetchOwnProfile().catch(() => {});
    await this.syncArchive().catch((e) => this.log("mam sync", e.message));
    await this.loadBookmarks().catch((e) => this.log("bookmarks", e.message));
    for (const room of this.rooms.keys()) this.joinRoom(room).catch(() => {});
  }

  async initOmemo() {
    if (this.omemo && this.omemo.own === this.me) {
      this.omemo.xmpp = this.xmpp;
      return;
    }
    const o = new Omemo({ xmpp: this.xmpp, ownJid: this.me, store: this.store, accountKey: this.me.replace(/[^a-z0-9]/gi, "_"), log: this.log });
    await o.init();
    this.omemo = o;
  }

  async setupOmemo() {
    if (!this.omemo) await this.initOmemo();
    await this.omemo.publishOwn();
    this.log("omemo ready, device", this.omemo.deviceId);
  }

  setActive(active) {
    this.active = active;
    if (this.xmpp?.status === "online") this.send(xml(active ? "active" : "inactive", { xmlns: NS.csi })).catch(() => {});
  }

  // ---------------- roster / contacts ----------------

  async fetchRoster() {
    const res = await this.iq(xml("iq", { type: "get" }, xml("query", { xmlns: NS.roster })));
    for (const item of res.getChild("query", NS.roster)?.getChildren("item") || []) this.applyRosterItem(item);
  }

  applyRosterItem(item) {
    const j = bare(item.attrs.jid);
    if (!j) return;
    if (item.attrs.subscription === "remove") {
      this.roster.delete(j);
      this.emit("contact", { id: j, removed: true });
      return;
    }
    const c = { name: item.attrs.name || "", subscription: item.attrs.subscription || "none", ask: item.attrs.ask, groups: item.getChildren("group").map((g) => g.text()) };
    this.roster.set(j, c);
    this.emit("contact", { id: j, name: c.name || j.split("@")[0], subscription: c.subscription, ask: c.ask });
    this.emit("chat", { id: j, name: c.name || undefined, isGroup: false, address: j, inRoster: true });
  }

  nameOf(j) {
    j = bare(j);
    if (j === this.me) return "You";
    return this.roster.get(j)?.name || this.nicks?.get(j) || j.split("@")[0];
  }

  async addContact(j, name) {
    j = bare(j);
    if (!/^[^@\s]+@[^@\s/]+$/.test(j)) throw new Error("Enter an address like name@example.org");
    await this.iq(xml("iq", { type: "set" }, xml("query", { xmlns: NS.roster }, xml("item", { jid: j, ...(name ? { name } : {}) }))));
    await this.send(xml("presence", { to: j, type: "subscribe" }));
    // Pre-approve their request so they see our presence too (like WhatsApp).
    await this.send(xml("presence", { to: j, type: "subscribed" }));
    this.emit("chat", { id: j, name: name || undefined, isGroup: false, address: j, inRoster: true });
    this.omemo?.fetchDevices(j, true).catch(() => {});
    return { id: j };
  }

  async renameContact(j, name) {
    await this.iq(xml("iq", { type: "set" }, xml("query", { xmlns: NS.roster }, xml("item", { jid: bare(j), name }))));
  }

  async answerSubscription(j, accept) {
    j = bare(j);
    await this.send(xml("presence", { to: j, type: accept ? "subscribed" : "unsubscribed" }));
    if (accept && !this.roster.get(j)?.subscription?.match(/to|both/)) await this.send(xml("presence", { to: j, type: "subscribe" }));
  }

  async block(j, blocked = true) {
    await this.iq(xml("iq", { type: "set" }, xml(blocked ? "block" : "unblock", { xmlns: NS.blocking }, xml("item", { jid: bare(j) }))));
  }

  async lastSeen(j) {
    j = bare(j);
    const res = this.presence.get(j);
    if (res && res.size) return { online: true };
    try {
      const r = await this.iq(xml("iq", { type: "get", to: j }, xml("query", { xmlns: NS.last })), 8000);
      const secs = Number(r.getChild("query", NS.last)?.attrs.seconds);
      if (Number.isFinite(secs)) return { online: false, lastSeen: Date.now() - secs * 1000 };
    } catch {}
    return { online: false };
  }

  async setStatusText(text) {
    this.store.patchAccount(this.network, { statusText: text || "" });
    await this.send(this.presenceStanza());
    this.emit("profile", { statusText: text || "" });
  }

  async changePassword(newPassword) {
    if (!newPassword || newPassword.length < 6) throw new Error("Use at least 6 characters");
    const [local, domain] = this.me.split("@");
    await this.iq(xml("iq", { type: "set", to: domain }, xml("query", { xmlns: NS.register }, xml("username", {}, local), xml("password", {}, newPassword))));
    const acc = this.store.getAccount(this.network);
    this.store.setAccount(this.network, { ...acc, password: newPassword });
  }

  async setGroupRole(room, j, affiliation) {
    await this.iq(xml("iq", { type: "set", to: room }, xml("query", { xmlns: NS.mucAdmin }, xml("item", { jid: bare(j), affiliation }))));
    await this.refreshRoomInfo(room).catch(() => {});
  }

  // ---------------- profile & avatars ----------------

  async fetchOwnProfile() {
    const item = await this.pubsubItems(this.me, NS.nick).catch(() => null);
    const nick = item?.getChild("nick", NS.nick)?.text();
    if (nick) { this.ownNick = nick; this.emit("profile", { name: nick }); }
    this.fetchAvatar(this.me).catch(() => {});
  }

  async pubsubItems(jid, node, itemId) {
    const items = xml("items", { node, ...(itemId ? {} : { max_items: "1" }) }, ...(itemId ? [xml("item", { id: itemId })] : []));
    const res = await this.iq(xml("iq", { type: "get", ...(jid && jid !== this.me ? { to: jid } : {}) }, xml("pubsub", { xmlns: NS.pubsub }, items)), 15000);
    return res.getChild("pubsub", NS.pubsub)?.getChild("items")?.getChild("item") || null;
  }

  async publishPep(node, id, payload, access = "presence") {
    const opts = xml("publish-options", {}, xml("x", { xmlns: NS.data, type: "submit" },
      xml("field", { var: "FORM_TYPE", type: "hidden" }, xml("value", {}, NS.pubsub + "#publish-options")),
      xml("field", { var: "pubsub#access_model" }, xml("value", {}, access))));
    await this.iq(xml("iq", { type: "set" }, xml("pubsub", { xmlns: NS.pubsub }, xml("publish", { node }, xml("item", { id }, payload)), opts)));
  }

  async setNick(name) {
    await this.publishPep(NS.nick, "current", xml("nick", { xmlns: NS.nick }, name));
    this.ownNick = name;
    this.emit("profile", { name });
  }

  async setAvatar(filePath, mime = "image/png") {
    const data = fs.readFileSync(filePath);
    const id = sha1Hex(data);
    await this.publishPep(NS.avatarData, id, xml("data", { xmlns: NS.avatarData }, data.toString("base64")));
    await this.publishPep(NS.avatarMeta, id, xml("metadata", { xmlns: NS.avatarMeta }, xml("info", { id, bytes: String(data.length), type: mime })));
    const p = path.join(this.store.mediaDir, `avatar-${id}${mime === "image/jpeg" ? ".jpg" : ".png"}`);
    fs.writeFileSync(p, data);
    this.emit("avatar", { id: this.me, path: p });
  }

  async fetchAvatar(j, hint) {
    j = bare(j);
    this.avatarTried ??= new Set();
    const tryKey = j + (hint || "");
    if (this.avatarTried.has(tryKey)) return;
    this.avatarTried.add(tryKey);
    try {
      let id = hint;
      let mime = "image/png";
      if (!id) {
        const meta = await this.pubsubItems(j, NS.avatarMeta);
        const info = meta?.getChild("metadata", NS.avatarMeta)?.getChild("info");
        if (info) { id = info.attrs.id; mime = info.attrs.type || mime; }
      }
      let data = null;
      if (id) {
        const cached = this.cachedAvatar(id);
        if (cached) return this.emit("avatar", { id: j, path: cached });
        const item = await this.pubsubItems(j, NS.avatarData, id);
        const t = item?.getChild("data", NS.avatarData)?.text();
        if (t) data = b64.dec(t);
      }
      if (!data) {
        // vCard fallback (older clients)
        const r = await this.iq(xml("iq", { type: "get", ...(j === this.me ? {} : { to: j }) }, xml("vCard", { xmlns: NS.vcard })), 10000);
        const photo = r.getChild("vCard", NS.vcard)?.getChild("PHOTO");
        const bin = photo?.getChildText("BINVAL");
        if (bin) { data = b64.dec(bin); mime = photo.getChildText("TYPE") || "image/jpeg"; id = sha1Hex(data); }
      }
      if (!data) return;
      const p = path.join(this.store.mediaDir, `avatar-${id}${mime.includes("jpeg") ? ".jpg" : ".png"}`);
      fs.writeFileSync(p, data);
      this.emit("avatar", { id: j, path: p });
    } catch (e) {
      // no avatar
    }
  }

  cachedAvatar(id) {
    for (const ext of [".png", ".jpg"]) {
      const p = path.join(this.store.mediaDir, `avatar-${id}${ext}`);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  // ---------------- incoming stanzas ----------------

  async onStanza(st) {
    if (st.is("presence")) return this.onPresence(st);
    if (st.is("message")) return this.onMessageStanza(st);
  }

  onPresence(st) {
    const from = st.attrs.from || "";
    const b = bare(from);
    const type = st.attrs.type;
    const mucX = st.getChild("x", NS.mucUser);
    if (this.rooms.has(b) && (mucX || type === "error")) return this.onRoomPresence(st, b, mucX);
    if (type === "subscribe") {
      const c = this.roster.get(b);
      if (c && (c.subscription === "to" || c.subscription === "both" || c.ask === "subscribe")) {
        this.answerSubscription(b, true).catch(() => {}); // already a contact: approve automatically
      } else {
        this.emit("subscription", { id: b, name: st.getChildText("nick", NS.nick) || "" });
      }
      return;
    }
    if (type === "subscribed" || type === "unsubscribe" || type === "unsubscribed" || type === "error") return;
    if (b === this.me && resourceOf(from) === resourceOf(this.fullJid)) return;
    let res = this.presence.get(b);
    if (!res) this.presence.set(b, (res = new Map()));
    if (type === "unavailable") res.delete(resourceOf(from));
    else res.set(resourceOf(from), { show: st.getChildText("show") || "available", status: st.getChildText("status") || "", at: Date.now() });
    // With several devices online, show the newest "about" text any of them set.
    const latest = [...res.values()].filter((r) => r.status).sort((a, b2) => b2.at - a.at)[0];
    if (b !== this.me) this.emit("presence", { id: b, online: res.size > 0, status: latest?.status || "", lastSeen: res.size ? undefined : Date.now() });
    const photo = st.getChild("x", NS.vcardUpdate)?.getChildText("photo");
    if (photo) this.fetchAvatar(b, photo).catch(() => {});
    else if (type !== "unavailable") this.fetchAvatar(b).catch(() => {});
    const nick = st.getChildText("nick", NS.nick);
    if (nick) this.rememberNick(b, nick);
  }

  rememberNick(j, nick) {
    this.nicks ??= new Map();
    if (this.nicks.get(j) === nick) return;
    this.nicks.set(j, nick);
    if (!this.roster.get(j)?.name) this.emit("chat", { id: j, name: nick });
  }

  async onMessageStanza(st) {
    const from = st.attrs.from || this.me;
    const fromBare = bare(from);

    // PubSub/PEP notifications (OMEMO device lists, avatars, nick, bookmarks)
    const event = st.getChild("event", NS.pubsubEvent);
    if (event) return this.onPepEvent(fromBare, event);

    // Archive results (history / offline catch-up)
    const result = st.getChild("result", NS.mam);
    if (result) {
      if (fromBare && fromBare !== this.me && !this.rooms.has(fromBare)) return; // spoofed
      const fwd = result.getChild("forwarded", NS.forward);
      const inner = fwd?.getChild("message");
      if (!inner) return;
      const stamp = fwd.getChild("delay", NS.delay)?.attrs.stamp;
      return this.handleMessage(inner, { mam: true, ts: stamp ? Date.parse(stamp) : undefined, archiveId: result.attrs.id, archiveOf: fromBare || this.me });
    }

    // Carbons (messages from/to our other devices)
    const carbon = st.getChild("received", NS.carbons) || st.getChild("sent", NS.carbons);
    if (carbon) {
      if (fromBare !== this.me) return; // only our own server may send carbons
      const inner = carbon.getChild("forwarded", NS.forward)?.getChild("message");
      if (!inner) return;
      return this.handleMessage(inner, { carbon: carbon.name });
    }

    // Direct group invitation (XEP-0249) or mediated (XEP-0045)
    const dinv = st.getChild("x", NS.conference);
    const minv = st.getChild("x", NS.mucUser)?.getChild("invite");
    if (dinv || minv) {
      const room = bare(dinv ? dinv.attrs.jid : from);
      const inviter = bare(dinv ? from : minv.attrs.from);
      if (room) this.onInvite(room, inviter, dinv?.attrs.reason || minv?.getChildText("reason") || "");
      return;
    }

    return this.handleMessage(st, {});
  }

  onInvite(room, inviter, reason) {
    if (this.rooms.get(room)?.joined) return;
    const known = this.roster.has(inviter);
    if (known) {
      // Like WhatsApp: when a contact adds you to a group, you're in.
      this.joinRoom(room, { bookmark: true }).catch((e) => this.log("auto-join failed", e.message));
    } else {
      this.emit("invite", { room, inviter, reason });
    }
  }

  onPepEvent(fromBare, event) {
    const items = event.getChild("items");
    if (!items) return;
    const node = items.attrs.node;
    const item = items.getChild("item");
    if (node === NODE_DEVICES || node === NODE_DEVICES2) {
      this.omemo?.onDeviceListNotification(fromBare, item, node === NODE_DEVICES2 ? NS_OMEMO2 : NS_OMEMO);
    } else if (node === NS.avatarMeta) {
      const info = item?.getChild("metadata", NS.avatarMeta)?.getChild("info");
      if (info?.attrs.id) {
        this.avatarTried?.delete(fromBare + info.attrs.id);
        this.fetchAvatar(fromBare, info.attrs.id).catch(() => {});
      }
    } else if (node === NS.nick) {
      const nick = item?.getChildText("nick", NS.nick);
      if (nick) {
        if (fromBare === this.me) this.emit("profile", { name: nick });
        else this.rememberNick(fromBare, nick);
      }
    } else if (node === NS.bookmarks && fromBare === this.me) {
      const retract = items.getChild("retract");
      if (retract) {
        const room = bare(retract.attrs.id);
        if (this.rooms.has(room)) this.leaveRoom(room, { keepBookmark: true }).catch(() => {});
      } else if (item) {
        this.applyBookmark(item);
      }
    }
  }

  /**
   * Turn a message stanza into unified events. `ctx.carbon` is "sent"/"received"
   * for carbons; `ctx.mam` marks archive results.
   */
  async handleMessage(st, ctx) {
    const type = st.attrs.type || "normal";
    const from = st.attrs.from || this.me;
    const to = st.attrs.to || this.me;
    const fromBare = bare(from);
    const isGroup = type === "groupchat";
    if (type === "error") return this.onErrorMessage(st);
    if (type === "headline") return;

    let chatId, senderId, fromMe;
    if (isGroup) {
      chatId = fromBare;
      const room = this.rooms.get(chatId);
      const nick = resourceOf(from);
      if (!nick) {
        const subject = st.getChildText("subject");
        if (subject !== null && room) {
          room.subject = subject;
          this.emit("chat", { id: chatId, isGroup: true, subject });
        }
        return;
      }
      fromMe = !!room && nick === room.nick;
      senderId = from; // room@conf/nick
      if (!st.getChild("body") && st.getChildText("subject") !== null) {
        if (room) room.subject = st.getChildText("subject");
        this.emit("chat", { id: chatId, isGroup: true, subject: st.getChildText("subject") });
        return;
      }
    } else {
      fromMe = fromBare === this.me;
      if (fromMe) {
        chatId = bare(to);
        if (!chatId || chatId === this.me) chatId = this.me; // note to self
      } else {
        chatId = fromBare;
      }
      senderId = fromMe ? this.me : fromBare;
      if (this.rooms.has(fromBare) && !fromMe) {
        chatId = from; // private message inside a group (room/nick)
        senderId = from;
      }
    }

    const stanzaIdEl = st.getChildren("stanza-id", NS.sid).find((e) => bare(e.attrs.by) === (isGroup ? chatId : this.me));
    const stanzaId = ctx.archiveId || stanzaIdEl?.attrs.id;
    const originId = st.getChild("origin-id", NS.sid)?.attrs.id;
    const id = st.attrs.id || originId || stanzaId || uuid();
    const delay = st.getChild("delay", NS.delay)?.attrs.stamp;
    const ts = ctx.ts || (delay ? Date.parse(delay) : Date.now());
    const history = !!ctx.mam || !!delay;
    // In groups, the room tells us who really sent a message (needed to
    // decrypt it and to show the right name), even for people offline now.
    const mucItemJid = isGroup ? st.getChild("x", NS.mucUser)?.getChild("item")?.attrs.jid : undefined;
    const realSender = isGroup ? (mucItemJid ? bare(mucItemJid) : this.rooms.get(chatId)?.occupants.get(resourceOf(from))?.jid) : senderId;
    if (isGroup && fromMe === false && realSender && bare(realSender) === this.me) fromMe = true;
    const senderName = isGroup ? (realSender && this.roster.get(bare(realSender))?.name) || (realSender && bare(realSender) === this.me ? "You" : this.occupantName(chatId, resourceOf(from))) : this.nameOf(senderId);

    // ---- calls: ringing, answered, declined (XEP-0353) ----
    const jmi = st.children?.find((c) => c.attrs?.xmlns === NS_JMI);
    if (jmi && !isGroup) { this.onJmi(jmi, from, fromMe, ctx, ts); return; }
    const gcm = !isGroup && !fromMe && !ctx.mam && st.getChild("members", NS_GC);
    if (gcm) {
      // Who else is in a group call we just joined, from the person who rang us.
      this.emit("groupCallMembers", { from: bare(from), id: gcm.attrs.id, room: gcm.attrs.room, members: gcm.getChildren("m").map((m) => bare(m.attrs.jid)).filter(Boolean) });
      return;
    }

    // ---- delivery receipts and read markers ----
    const rec = st.getChild("received", NS.receipts);
    if (rec?.attrs.id && !fromMe) {
      this.emit("receipt", { chatId, ids: [rec.attrs.id], status: "delivered", by: senderId });
    }
    const mRec = st.getChild("received", NS.markers);
    if (mRec?.attrs.id && !fromMe) this.emit("receipt", { chatId, ids: [mRec.attrs.id], status: "delivered", by: senderId });
    const disp = st.getChild("displayed", NS.markers);
    if (disp?.attrs.id) {
      if (fromMe) this.emit("readSelf", { chatId, upTo: disp.attrs.id });
      else this.emit("receipt", { chatId, ids: [disp.attrs.id], status: "read", by: senderId, cumulative: true, isGroup });
    }

    // ---- typing ----
    const cs = st.children?.find((c) => c.attrs?.xmlns === NS.chatstates);
    if (cs && !fromMe && !history) {
      this.emit("typing", { chatId, senderId, senderName, state: cs.name === "composing" ? "composing" : "paused" });
    }

    // ---- reactions ----
    const reactions = st.getChild("reactions", NS.reactions);
    if (reactions?.attrs.id) {
      const emojis = reactions.getChildren("reaction").map((r) => r.text()).filter(Boolean);
      this.emit("reaction", { chatId, msgId: reactions.attrs.id, senderId: fromMe ? this.me : senderId, emojis, fromMe });
      return;
    }

    // ---- delete for everyone ----
    const retract = st.getChild("retract", NS.retract) || st.getChild("apply-to", NS.fasten)?.getChild("retract", NS.retract0) && { attrs: { id: st.getChild("apply-to", NS.fasten).attrs.id } };
    if (retract?.attrs?.id) {
      this.emit("delete", { chatId, msgId: retract.attrs.id, senderId: fromMe ? this.me : senderId, realSender, fromMe });
      return;
    }

    // ---- a message we sent from this device coming back (group echo, archive) ----
    if (fromMe && (this.sentIds.has(id) || (originId && this.sentIds.has(originId)) || this.store.findMessage("xmpp|" + chatId, originId || id))) {
      this.emit("reflected", { chatId, id: originId || id, stanzaId });
      return;
    }

    // ---- the same message twice (offline delivery + archive): keep the first ----
    const dupKey = chatId + "|" + (originId || id);
    if (this.seen.has(dupKey) || this.store.findMessage("xmpp|" + chatId, originId || id) || (stanzaId && this.store.findMessage("xmpp|" + chatId, stanzaId)) || this.inFlight.has(dupKey)) return;
    this.inFlight.add(dupKey);
    this.seen.add(dupKey);
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value);
    try {
      return await this.handleBody(st, ctx, { type, from, fromBare, isGroup, chatId, senderId, fromMe, stanzaId, originId, id, ts, history, senderName, realSender });
    } finally {
      this.inFlight.delete(dupKey);
    }
  }

  async handleBody(st, ctx, { type, from, fromBare, isGroup, chatId, senderId, fromMe, stanzaId, originId, id, ts, history, senderName, realSender }) {
    // ---- body (maybe encrypted) ----
    let body = st.getChildText("body");
    let encrypted = false;
    const enc = this.omemo ? this.omemo.pick(st) : st.getChild("encrypted", NS_OMEMO) || st.getChild("encrypted", NS_OMEMO2);
    if (enc && this.omemo) {
      const fromReal = isGroup ? realSender && bare(realSender) : (fromMe ? this.me : fromBare);
      try {
        if (!fromReal) throw new Error("can't see the sender's address in this group");
        const r = await this.omemo.decrypt(fromReal, enc);
        if (!r) {
          // Not addressed to this device: either meant for our other devices
          // only, or sent before this device existed (old history). Like
          // WhatsApp on a newly linked device, those just don't show up. A new
          // incoming message the sender couldn't encrypt for us gets a note.
          if (fromMe || history) return;
          body = "🔒 This message was encrypted for your other devices. Ask the sender to send it again.";
        } else if (r.text === null) {
          return; // key transport / session repair
        } else {
          body = r.text;
          encrypted = true;
        }
      } catch (e) {
        this.log("omemo decrypt failed", e.message);
        if (st.getChild("replace", NS.correct) || history) return; // never overwrite a good message with an error, or fill history with them
        body = "🔒 Couldn't decrypt this message. Ask the sender to send it again.";
      }
    }

    const replace = st.getChild("replace", NS.correct)?.attrs.id;
    if (body === null || body === undefined) {
      if (!replace) {
        // Chat markers, receipts, chat states: nothing more to show. Answer receipts though.
        return;
      }
      body = "";
    }

    // ---- replies (strip fallback quote) ----
    const replyEl = st.getChild("reply", NS.reply);
    let replyTo;
    if (replyEl?.attrs.id) {
      const stripped = stripFallback(st, body, NS.reply);
      const quoted = body.length > stripped.length ? body.slice(0, body.length - stripped.length) : "";
      body = stripped;
      replyTo = { id: replyEl.attrs.id, senderId: replyEl.attrs.to ? (isGroup ? replyEl.attrs.to : bare(replyEl.attrs.to)) : undefined, text: quoted.split("\n").map((l) => l.replace(/^>\s?/, "")).join("\n").trim() || undefined };
    }

    // ---- edit ----
    if (replace) {
      this.emit("edit", { chatId, msgId: replace, text: cleanText(body), senderId: fromMe ? this.me : senderId, realSender, fromMe, encrypted });
      return;
    }

    // ---- files ----
    let media;
    const oobUrl = st.getChild("x", NS.oob)?.getChildText("url");
    const trimmed = body.trim();
    if (/^aesgcm:\/\/\S+$/i.test(trimmed) || (oobUrl && oobUrl === trimmed)) {
      const url = trimmed;
      const name = decodeURIComponent((url.split("#")[0].split("/").pop() || "file").split("?")[0]);
      const mime = mimeFromName(name);
      media = { kind: kindFromMime(mime, name), mime, name, url };
      if (media.kind === "audio" && /^(voice|audio|recording|ptt)[-_ ]|\.(m4a|oga|opus)$/i.test(name)) media.kind = "voice";
      body = "";
    }

    // ---- @mentions (XEP-0372 references, or the plain @nick in the text) ----
    let mentionsMe = false;
    const mentions = [];
    for (const ref of st.getChildren("reference", NS.reference)) {
      if (ref.attrs.type !== "mention" || !ref.attrs.uri) continue;
      const target = decodeURIComponent(ref.attrs.uri.replace(/^xmpp:/, "").split("?")[0]);
      mentions.push(target);
      const room = this.rooms.get(chatId);
      if (bare(target) === this.me || (room && target === `${chatId}/${room.nick}`)) mentionsMe = true;
    }
    if (isGroup && !fromMe && !mentionsMe) {
      const nick = this.rooms.get(chatId)?.nick;
      const names = [nick, this.ownNick].filter(Boolean).map((n) => n.toLowerCase());
      mentionsMe = names.some((n) => new RegExp("(^|\\s)@" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(body));
    }

    const msg = {
      id, originId, stanzaId, senderId: fromMe ? this.me : senderId, senderName: fromMe ? "You" : senderName,
      realSender: realSender ? bare(realSender) : undefined, fromMe, ts, text: cleanText(body), media, replyTo,
      status: fromMe ? (isGroup ? "sent" : "sent") : undefined, encrypted, history,
      mentions: mentions.length ? mentions : undefined, mentionsMe: mentionsMe || undefined,
      geo: /^geo:-?\d/.test(body.trim()) ? body.trim() : undefined,
    };
    this.emit("message", { chatId, isGroup, msg, chatName: isGroup ? this.rooms.get(chatId)?.name : (fromMe ? undefined : this.nameOf(chatId)) });

    // Answer receipt / marker requests for live incoming messages.
    if (!fromMe && !history && !isGroup) {
      if (st.getChild("request", NS.receipts)) {
        this.send(xml("message", { to: from, id: uuid() }, xml("received", { xmlns: NS.receipts, id }), xml("store", { xmlns: NS.hints }))).catch(() => {});
      }
    }
    if (media && ts > Date.now() - 3 * 864e5) {
      // Pre-fetch small files (photos, voice notes) like WhatsApp does.
      if (["image", "voice", "audio", "sticker"].includes(media.kind)) this.emit("autoDownload", { chatId, msgId: id });
    }
  }

  onErrorMessage(st) {
    const id = st.attrs.id;
    const entry = this.pendingAcks.get(id);
    const text = st.getChild("error")?.getChildText("text") || st.getChild("error")?.children?.[0]?.name || "error";
    this.emit("receipt", { chatId: entry?.chatId || bare(st.attrs.from), ids: [entry?.msgId || id], status: "failed", error: text });
  }

  onAck(stanza) {
    const id = stanza?.attrs?.id;
    const e = id && this.pendingAcks.get(id);
    if (!e) return;
    this.pendingAcks.delete(id);
    if (!e.group) this.emit("receipt", { chatId: e.chatId, ids: [e.msgId], status: "sent" });
  }

  onFail(stanza) {
    const id = stanza?.attrs?.id;
    const e = id && this.pendingAcks.get(id);
    if (!e) return;
    this.pendingAcks.delete(id);
    this.emit("receipt", { chatId: e.chatId, ids: [e.msgId], status: "failed", error: "not delivered to the server" });
  }

  // ---------------- archive (history, offline catch-up) ----------------

  async mamQuery({ to, withJid, after, before, max = 100, start }) {
    const queryid = uuid();
    const fields = [xml("field", { var: "FORM_TYPE", type: "hidden" }, xml("value", {}, NS.mam))];
    if (withJid) fields.push(xml("field", { var: "with" }, xml("value", {}, withJid)));
    if (start) fields.push(xml("field", { var: "start" }, xml("value", {}, new Date(start).toISOString())));
    const set = [xml("max", {}, String(max))];
    if (after) set.push(xml("after", {}, after));
    if (before !== undefined) set.push(xml("before", {}, before || ""));
    const res = await this.iq(xml("iq", { type: "set", ...(to ? { to } : {}) },
      xml("query", { xmlns: NS.mam, queryid }, xml("x", { xmlns: NS.data, type: "submit" }, ...fields), xml("set", { xmlns: NS.rsm }, ...set))), 60000);
    const fin = res.getChild("fin", NS.mam);
    return {
      complete: fin?.attrs.complete === "true",
      first: fin?.getChild("set", NS.rsm)?.getChildText("first"),
      last: fin?.getChild("set", NS.rsm)?.getChildText("last"),
      count: Number(fin?.getChild("set", NS.rsm)?.getChildText("count") || 0),
    };
  }

  /** Catch up on everything since we were last online (or the latest page on first login). */
  async syncArchive() {
    this.emit("syncing", { on: true });
    try {
      const acc = this.store.getAccount(this.network) || {};
      let last = acc.mamLast;
      if (!last) {
        const r = await this.mamQuery({ before: "", max: 300 });
        last = r.last;
      } else {
        for (let i = 0; i < 50; i++) {
          let r;
          try {
            r = await this.mamQuery({ after: last, max: 200 });
          } catch (e) {
            if (/item-not-found/.test(e.message || e.condition)) { // archive item expired: restart from latest page
              r = await this.mamQuery({ before: "", max: 300 });
              last = r.last || last;
              break;
            }
            throw e;
          }
          if (r.last) last = r.last;
          if (r.complete || !r.last) break;
        }
      }
      if (last) this.store.patchAccount(this.network, { mamLast: last });
    } finally {
      this.emit("syncing", { on: false });
    }
  }

  /** Load older messages of one chat (scrolling up). */
  async loadOlder(chatId, beforeArchiveId) {
    const room = this.rooms.get(chatId);
    const r = room
      ? await this.mamQuery({ to: chatId, before: beforeArchiveId || "", max: 50 })
      : await this.mamQuery({ withJid: chatId, before: beforeArchiveId || "", max: 50 });
    return { complete: r.complete };
  }

  // ---------------- sending ----------------

  isRoom(chatId) { return this.rooms.has(bare(chatId)) && !resourceOf(chatId); }

  /** Should this chat be encrypted? Default on when every recipient supports OMEMO. */
  async shouldEncrypt(chatId, pref) {
    if (pref === false || !this.omemo) return false;
    const recips = await this.recipientsFor(chatId);
    if (!recips) return false;
    const ok = await this.omemo.canEncryptTo(recips).catch(() => false);
    if (pref === true && !ok) throw new Error("This chat can't be encrypted: someone in it has no OMEMO support");
    return ok;
  }

  async recipientsFor(chatId) {
    const room = this.rooms.get(chatId);
    if (!room) return resourceOf(chatId) ? null : [bare(chatId)];
    if (!room.nonAnonymous || !room.membersOnly) return null; // OMEMO needs to see members' real addresses
    const members = new Set();
    for (const o of room.occupants.values()) if (o.jid) members.add(bare(o.jid));
    for (const m of room.members || []) members.add(m);
    members.delete(this.me);
    return [...members];
  }

  baseMessage(chatId, id) {
    const group = this.isRoom(chatId);
    return {
      group,
      el: xml("message", { to: chatId, type: group ? "groupchat" : "chat", id }, xml("origin-id", { xmlns: NS.sid, id })),
    };
  }

  /**
   * Send text and/or a file. `opts`: { text, replyTo: {id, senderId, text}, file: {path, name, mime, kind, duration}, encrypt }
   * Returns the message record to show right away (status "pending").
   */
  async sendMessage(chatId, opts) {
    const id = opts.id || uuid();
    const { group, el } = this.baseMessage(chatId, id);
    const encrypt = await this.shouldEncrypt(chatId, opts.encrypt);
    let text = cleanText(opts.text || "");
    // A contact card goes as a standard xmpp: link that every XMPP app understands.
    if (opts.contact) text = `${opts.contact.name}\nxmpp:${opts.contact.address}?roster;name=${encodeURIComponent(opts.contact.name || "")}`;
    let media;

    if (opts.file) {
      const up = await this.upload(opts.file, encrypt);
      media = { kind: opts.file.kind || kindFromMime(up.mime, opts.file.name), mime: up.mime, name: opts.file.name, size: up.size, url: up.url, path: opts.file.path, duration: opts.file.duration };
      // Files go as their own message (like Conversations); a caption follows as text.
      await this.sendBody(chatId, { id, group, el, body: up.url, oob: encrypt ? null : up.url, encrypt });
      const rec = { id, originId: id, senderId: this.me, senderName: "You", fromMe: true, ts: Date.now(), text: "", media, status: "pending", encrypted: encrypt };
      if (text) {
        const capId = uuid();
        const b = this.baseMessage(chatId, capId);
        await this.sendBody(chatId, { id: capId, group, el: b.el, body: text, encrypt });
        rec.caption = { id: capId, text };
      }
      return rec;
    }

    let fallbackBody = text;
    if (opts.replyTo?.id) {
      const quoted = (opts.replyTo.text || "").split("\n").map((l) => "> " + l).join("\n") + "\n";
      el.append(xml("reply", { xmlns: NS.reply, id: opts.replyTo.id, ...(opts.replyTo.senderId ? { to: opts.replyTo.senderId } : {}) }));
      if (!encrypt) {
        fallbackBody = quoted + text;
        el.append(xml("fallback", { xmlns: NS.fallback, for: NS.reply }, xml("body", { start: "0", end: String([...quoted].length) })));
      }
    }
    for (const mnt of opts.mentions || []) {
      // mnt: { uri target, begin, end } positions in the text (code points)
      const shift = [...fallbackBody].length - [...text].length;
      el.append(xml("reference", { xmlns: NS.reference, type: "mention", uri: "xmpp:" + mnt.target, begin: String(mnt.begin + shift), end: String(mnt.end + shift) }));
    }
    await this.sendBody(chatId, { id, group, el, body: fallbackBody, encrypt, markable: true });
    return { id, originId: id, senderId: this.me, senderName: "You", fromMe: true, ts: Date.now(), text, replyTo: opts.replyTo ? { id: opts.replyTo.id, senderId: opts.replyTo.senderId } : undefined, status: "pending", encrypted: encrypt };
  }

  async sendBody(chatId, { id, group, el, body, oob, encrypt, markable = true }) {
    if (encrypt) {
      const recips = await this.recipientsFor(chatId);
      const encEls = await this.omemo.encrypt(recips, body, { to: chatId });
      for (const e of encEls) el.append(e);
      // EME names one; 0.3 when it's there, since more apps know it.
      el.append(xml("encryption", { xmlns: NS.eme, namespace: encEls.some((e) => e.attrs.xmlns === NS_OMEMO) ? NS_OMEMO : NS_OMEMO2, name: "OMEMO" }));
      el.append(xml("body", {}, "I sent you an OMEMO encrypted message but your client doesn't seem to support that."));
      el.append(xml("store", { xmlns: NS.hints }));
    } else {
      el.append(xml("body", {}, body));
      if (oob) el.append(xml("x", { xmlns: NS.oob }, xml("url", {}, oob)));
    }
    if (!group) el.append(xml("request", { xmlns: NS.receipts }));
    if (markable) el.append(xml("markable", { xmlns: NS.markers }));
    el.append(xml("active", { xmlns: NS.chatstates }));
    this.pendingAcks.set(id, { chatId, msgId: id, group });
    this.sentIds.add(id);
    if (this.sentIds.size > 2000) this.sentIds.delete(this.sentIds.values().next().value);
    await this.send(el);
    if (!this.xmpp.streamManagement?.enabled && !group) this.emit("receipt", { chatId, ids: [id], status: "sent" });
  }

  refId(chatId, msg) {
    // Groups reference messages by the id the room gave them; 1:1 chats by the sender's id.
    return this.isRoom(chatId) ? (msg.stanzaId || msg.id) : (msg.originId || msg.id);
  }

  async react(chatId, msg, emojis) {
    const id = uuid();
    const { el } = this.baseMessage(chatId, id);
    el.append(xml("reactions", { xmlns: NS.reactions, id: this.refId(chatId, msg) }, ...emojis.map((e) => xml("reaction", {}, e))));
    el.append(xml("store", { xmlns: NS.hints }));
    await this.send(el);
  }

  async edit(chatId, msg, text) {
    const id = uuid();
    const { group, el } = this.baseMessage(chatId, id);
    el.append(xml("replace", { xmlns: NS.correct, id: msg.originId || msg.id }));
    const encrypt = msg.encrypted && (await this.shouldEncrypt(chatId).catch(() => false));
    await this.sendBody(chatId, { id, group, el, body: text, encrypt, markable: false });
  }

  async retract(chatId, msg) {
    const id = uuid();
    const { el } = this.baseMessage(chatId, id);
    const ref = this.refId(chatId, msg);
    el.append(xml("retract", { xmlns: NS.retract, id: ref }));
    el.append(xml("apply-to", { xmlns: NS.fasten, id: ref }, xml("retract", { xmlns: NS.retract0 })));
    el.append(xml("fallback", { xmlns: NS.fallback, for: NS.retract }));
    el.append(xml("body", {}, "This person attempted to delete a previous message, but your app doesn't support that."));
    el.append(xml("store", { xmlns: NS.hints }));
    await this.send(el);
  }

  async markDisplayed(chatId, msg) {
    if (!msg) return;
    const group = this.isRoom(chatId);
    const ref = group ? msg.stanzaId : (msg.originId || msg.id);
    if (!ref) return;
    const el = xml("message", { to: group ? chatId : (msg.senderFull || chatId), type: group ? "groupchat" : "chat", id: uuid() },
      xml("displayed", { xmlns: NS.markers, id: ref }), xml("store", { xmlns: NS.hints }));
    await this.send(el);
  }

  async chatState(chatId, state) {
    const group = this.isRoom(chatId);
    if (group && !this.rooms.get(chatId)?.joined) return;
    const name = state === "composing" || state === "recording" ? "composing" : state === "paused" ? "paused" : "active";
    await this.send(xml("message", { to: chatId, type: group ? "groupchat" : "chat" }, xml(name, { xmlns: NS.chatstates }), xml("no-store", { xmlns: NS.hints })));
  }

  // ---------------- files ----------------

  async discoverUpload() {
    const domain = this.me.split("@")[1];
    const items = await this.iq(xml("iq", { type: "get", to: domain }, xml("query", { xmlns: NS.items })));
    const candidates = [domain, ...(items.getChild("query", NS.items)?.getChildren("item").map((i) => i.attrs.jid) || [])];
    for (const c of candidates) {
      try {
        const info = await this.iq(xml("iq", { type: "get", to: c }, xml("query", { xmlns: NS.disco })), 10000);
        const q = info.getChild("query", NS.disco);
        if (q?.getChildren("feature").some((f) => f.attrs.var === NS.upload)) {
          let max = 0;
          for (const x of q.getChildren("x", NS.data)) {
            const f = x.getChildren("field").find((f) => f.attrs.var === "max-file-size");
            if (f) max = Number(f.getChildText("value")) || 0;
          }
          this.uploadService = { jid: c, max };
          this.emit("capabilities", { upload: true, maxUpload: max });
          return;
        }
      } catch {}
    }
    this.emit("capabilities", { upload: false });
  }

  async upload(file, encrypt) {
    if (!this.uploadService) await this.discoverUpload();
    if (!this.uploadService) throw new Error("Your XMPP server doesn't support file sharing (XEP-0363)");
    let data = fs.readFileSync(file.path);
    const mime = file.mime || mimeFromName(file.name);
    let fragment = "";
    if (encrypt) {
      const e = encryptFile(data);
      data = e.data;
      fragment = e.fragment;
    }
    if (this.uploadService.max && data.length > this.uploadService.max) {
      throw new Error(`File is too big for your server (max ${(this.uploadService.max / 1048576).toFixed(0)} MB)`);
    }
    const safeName = (file.name || "file").replace(/[^\w.\-]+/g, "_");
    const res = await this.iq(xml("iq", { type: "get", to: this.uploadService.jid },
      xml("request", { xmlns: NS.upload, filename: safeName, size: String(data.length), "content-type": encrypt ? "application/octet-stream" : mime })));
    const slot = res.getChild("slot", NS.upload);
    const put = slot.getChild("put");
    const get = slot.getChild("get").attrs.url;
    const headers = { "Content-Type": encrypt ? "application/octet-stream" : mime };
    for (const h of put.getChildren("header")) {
      const n = h.attrs.name;
      if (/^(authorization|cookie|expires)$/i.test(n)) headers[n] = h.text().replace(/[\r\n]/g, "");
    }
    const r = await fetch(put.attrs.url, { method: "PUT", headers, body: data });
    if (!r.ok) throw new Error(`Upload failed (${r.status})`);
    const url = encrypt ? get.replace(/^https?:\/\//, "aesgcm://") + "#" + fragment : get;
    return { url, size: data.length, mime };
  }

  /** Download a file shared in a chat, decrypting aesgcm:// links. Returns the local path. */
  async download(media, msgId) {
    const isEnc = /^aesgcm:\/\//i.test(media.url);
    const [u, frag] = media.url.split("#");
    const httpUrl = isEnc ? u.replace(/^aesgcm:\/\//i, process.env.UM_AESGCM_HTTP ? "http://" : "https://") : media.url;
    const r = await fetch(httpUrl);
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    let buf = Buffer.from(await r.arrayBuffer());
    if (isEnc) buf = decryptFile(buf, frag || "");
    const ext = path.extname(media.name || "") || "";
    const p = path.join(this.store.mediaDir, `x-${msgId.replace(/[^\w-]/g, "_")}${ext}`);
    fs.writeFileSync(p, buf);
    return p;
  }

  // ---------------- encryption info ----------------

  async encryptionInfo(chatId) {
    if (!this.omemo) return { available: false };
    const recips = (await this.recipientsFor(chatId)) || [];
    const devices = [];
    for (const j of recips) devices.push(...(await this.omemo.deviceInfo(j)));
    const own = await this.omemo.deviceInfo(this.me);
    return {
      available: recips.length > 0 && (await this.omemo.canEncryptTo(recips).catch(() => false)),
      ownFingerprint: this.omemo.ownFingerprint(),
      ownDeviceId: this.omemo.deviceId,
      devices,
      ownDevices: own,
    };
  }

  setTrust(j, deviceId, trust) {
    this.omemo?.setTrust(bare(j), Number(deviceId), trust);
  }
}

function stripFallback(st, body, forNs) {
  const fb = st.getChildren("fallback", NS.fallback).find((f) => f.attrs.for === forNs);
  if (!fb) {
    // No marker: strip a leading quote block anyway (older clients).
    return body.replace(/^(>[^\n]*\n)+/, "");
  }
  const b = fb.getChild("body");
  if (!b) return "";
  const chars = [...body];
  const start = Number(b.attrs.start || 0);
  const end = Number(b.attrs.end || 0);
  return (chars.slice(0, start).join("") + chars.slice(end).join("")).replace(/^\n/, "");
}

function sha1Hex(buf) {
  return createHashHex(buf);
}
import { createHash } from "node:crypto";
function createHashHex(buf) {
  return createHash("sha1").update(buf).digest("hex");
}

export { NS, NS_GC, bare, resourceOf };

// Group chats and calls live in their own files; their methods join the class here.
mixin(XmppNetwork, GroupChats, Calls);
