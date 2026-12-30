// SPDX-License-Identifier: AGPL-3.0-or-later
// The hub joins every network into one inbox. Networks emit events in one
// shared shape; the hub stores them, applies receipts/reactions/edits, keeps
// unread counts, and pushes changes to the UI. The UI calls hub methods over
// a local WebSocket (see server.js).
//
// Adding WhatsApp / Google Messages later means adding a network object with
// the same events and methods (the Go bridge in ../bridge already speaks this
// shape) and registering it in `this.networks`.
import "./guard.js";
import { logError, tail, appInfo, logDir } from "./log.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Store } from "./store.js";
import { XmppNetwork } from "./networks/xmpp.js";
import { WhatsAppNetwork } from "./networks/whatsapp.js";
import { GoogleMessagesNetwork } from "./networks/gmessages.js";
import { createBackup, readBackup } from "./backup.js";
import { uuid, kindFromMime, mimeFromName } from "./util.js";
import { coreApi } from "./hub-api.js";
import { extrasApi } from "./hub-api-extras.js";

const SEP = "|";
export const chatKey = (network, id) => network + SEP + id;
export const splitKey = (key) => {
  const i = key.indexOf(SEP);
  return [key.slice(0, i), key.slice(i + 1)];
};

/** A shared XMPP contact: "Name\nxmpp:someone@example.org?roster;name=Name". */
export const isXmpp = (n) => /^xmpp\d*$/.test(n || "");
export const isExtraXmpp = (n) => /^xmpp\d+$/.test(n || "");

export function contactFromText(text) {
  const m = /^(?:([^\n]{1,120})\n)?xmpp:([^?\s/]+@[^?\s/]+)\?roster(?:;name=([^\s;]*))?\s*$/.exec(text.trim());
  if (!m) return undefined;
  let name = m[1];
  try { name = name || decodeURIComponent(m[3] || ""); } catch {}
  return { name: name || m[2], address: decodeURIComponent(m[2]), network: "xmpp" };
}

const DEFAULT_SETTINGS = { readReceipts: true, typingIndicators: true, notifications: true, notificationPreview: true, enterToSend: true, theme: "system", sounds: true, linkPreviews: false, runInBackground: true, startWithWindows: false, autoUpdate: true, separateNetworks: true, emojiStyle: "noto", emoticons: true, emojiSuggest: true, quickReactions: ["👍", "❤️", "😂", "😮", "😢", "🙏"] };

export class Hub extends EventEmitter {
  constructor({ dataDir, secrets, log = console.log }) {
    super();
    this.log = log;
    this.store = new Store(dataDir, { secrets });
    this.store.state.settings = { ...DEFAULT_SETTINGS, ...this.store.state.settings };
    this.store.state.profile ??= {};
    this.store.state.requests ??= [];
    this.cleanUnsupported();
    this.networks = { xmpp: new XmppNetwork({ store: this.store, log }), whatsapp: new WhatsAppNetwork({ store: this.store, log }), gmessages: new GoogleMessagesNetwork({ store: this.store, log }) };
    this.openKey = null;
    this.focused = true;
    this.typingTimers = new Map();
    this.presence = new Map(); // chatKey -> { online, lastSeen, status }
    this.roomInfo = new Map();
    this.capabilities = {};
    for (const [name, net] of Object.entries(this.networks)) this.wire(name, net);
    // more XMPP accounts, saved as "xmpp2", "xmpp3"…
    for (const id of Object.keys(this.store.state.accounts || {}).filter(isExtraXmpp).sort()) this.addXmppNet(id);
  }

  addXmppNet(id) {
    const net = new XmppNetwork({ store: this.store, log: this.log, id });
    this.networks[id] = net;
    this.wire(id, net);
    return net;
  }

  xmppIds() { return Object.keys(this.networks).filter(isXmpp); }

  async start() {
    for (const net of Object.values(this.networks)) net.connect().catch((e) => this.log(`[hub] ${net.network} connect`, e.message));
  }

  async stop() {
    for (const net of Object.values(this.networks)) await net.stop().catch(() => {});
    this.store.flush();
  }

  push(event, data) { this.emit("push", { event, data }); }

  // ---------------- network events -> store -> UI ----------------

  wire(network, net) {
    const K = (id) => chatKey(network, id);
    net.on("state", (s) => {
      if (s.state !== this.lastState?.[network]) this.log(`[${network}]`, "account", s.state + (s.error ? " (error: " + s.error + ")" : ""));
      (this.lastState ||= {})[network] = s.state;
      this.push("account", s);
      if (s.state === "connected") { this.push("toast", null); setTimeout(() => this.flushOutbox(network), 1500); }
    });
    net.on("syncing", (s) => this.push("syncing", { network, ...s }));
    net.on("capabilities", (c) => { this.capabilities[network] = { ...this.capabilities[network], ...c }; this.push("capabilities", this.capabilities); });
    net.on("profile", (p) => { Object.assign(this.store.state.profile, p); this.store.saveState(); this.push("profile", this.store.state.profile); });
    net.on("chat", (c) => {
      const key = K(c.id);
      const prev = this.store.chat(key);
      if (!prev && !c.isGroup && !c.inRoster) return; // don't create empty chats for strangers' presence
      const patch = { key, network, id: c.id, isGroup: !!c.isGroup };
      for (const f of ["name", "address", "subject", "left", "notice", "inRoster"]) if (c[f] !== undefined) patch[f] = c[f];
      if (!prev) {
        patch.createdTs = Date.now();
        if (c.isGroup || c.inRoster === undefined) patch.lastTs = c.lastTs || Date.now();
        patch.hidden = !c.isGroup && !!c.inRoster; // contacts show in "new chat", not the chat list, until there's a message
      }
      this.pushChat(this.store.upsertChat(patch));
    });
    net.on("contact", (c) => this.push("contact", { network, ...c }));
    net.on("subscription", (r) => {
      const reqs = this.store.state.requests.filter((x) => !(x.network === network && x.id === r.id));
      reqs.push({ network, id: r.id, name: r.name, ts: Date.now() });
      this.store.state.requests = reqs;
      this.store.saveState();
      this.push("requests", reqs);
    });
    net.on("invite", (inv) => this.push("invite", { network, ...inv }));
    net.on("presence", (p) => {
      const key = K(p.id);
      const prev = this.presence.get(key) || {};
      const next = { online: p.online, status: p.status, lastSeen: p.online ? prev.lastSeen : (p.lastSeen || prev.lastSeen) };
      this.presence.set(key, next);
      this.push("presence", { key, ...next });
    });
    net.on("avatar", (a) => {
      if (a.id === net.me) {
        if (network !== "xmpp") return; // your photo comes from the first account
        this.store.state.profile.avatar = "/media/" + path.basename(a.path);
        this.store.saveState();
        this.push("profile", this.store.state.profile);
        return;
      }
      const key = K(a.id);
      if (!this.store.chat(key)) {
        this.push("contactAvatar", { key, avatar: "/media/" + path.basename(a.path) });
        return;
      }
      this.pushChat(this.store.upsertChat({ key, avatar: "/media/" + path.basename(a.path) }));
    });
    net.on("roomInfo", (info) => {
      const key = K(info.id);
      this.roomInfo.set(key, info);
      this.push("roomInfo", { key, ...info });
      if (info.name && this.store.chat(key)) this.pushChat(this.store.upsertChat({ key, name: info.name }));
    });
    net.on("typing", (t) => {
      if (!this.store.state.settings.typingIndicators) return;
      const key = K(t.chatId);
      this.push("typing", { key, senderId: t.senderId, senderName: t.senderName, state: t.state });
      const tk = key + "|" + t.senderId;
      clearTimeout(this.typingTimers.get(tk));
      if (t.state === "composing" || t.state === "recording") {
        this.typingTimers.set(tk, setTimeout(() => this.push("typing", { key, senderId: t.senderId, state: "paused" }), 30000));
      }
    });
    net.on("message", ({ chatId, isGroup, msg, chatName }) => this.onMessage(network, chatId, isGroup, msg, chatName));
    net.on("reflected", ({ chatId, id, stanzaId }) => {
      // The group echoed back a message we sent: it's on the server now.
      const key = K(chatId);
      const m = this.store.findMessage(key, id);
      if (!m) { (this.earlyReflections ||= new Map()).set(key + "|" + id, stanzaId); return; }
      if (stanzaId) { if (m.captionId === id) m.captionStanzaId = stanzaId; else m.stanzaId = stanzaId; }
      if (m.status === "pending") m.status = "sent";
      this.store.touch(key);
      this.pushMessage(key, m);
      this.updatePreview(key);
    });
    net.on("receipt", (r) => this.onReceipt(network, r));
    net.on("readSelf", (r) => {
      // We read it on another device: clear the unread badge here too.
      const key = K(r.chatId);
      const c = this.store.chat(key);
      if (c && (c.unread || c.markedUnread || c.mentioned)) this.pushChat(this.store.upsertChat({ key, unread: 0, readTs: Date.now(), markedUnread: false, mentioned: false }));
    });
    net.on("reaction", (r) => {
      const key = K(r.chatId);
      const m = this.store.findMessage(key, r.msgId);
      if (!m) return;
      const reactions = { ...(m.reactions || {}) };
      for (const e of Object.keys(reactions)) {
        reactions[e] = reactions[e].filter((s) => s !== r.senderId);
        if (!reactions[e].length) delete reactions[e];
      }
      for (const e of r.emojis) (reactions[e] ||= []).push(r.senderId);
      m.reactions = reactions;
      this.store.touch(key);
      this.pushMessage(key, m);
      if (!r.fromMe && m.fromMe && r.emojis.length) this.notify(key, { title: this.chatTitle(key), body: `${this.store.chat(key)?.isGroup ? this.senderLabel(key, r.senderId) + " " : ""}reacted ${r.emojis[0]} to "${preview(m)}"` });
    });
    net.on("reactionsSet", (r) => {
      // The whole set of reactions on a message, as the phone sees it now.
      const key = K(r.chatId);
      const m = this.store.findMessage(key, r.msgId);
      if (!m) return;
      const next = {};
      for (const [e, who] of Object.entries(r.reactions || {})) if (who?.length) next[e] = [...new Set(who)];
      if (JSON.stringify(next) === JSON.stringify(m.reactions || {})) return;
      m.reactions = Object.keys(next).length ? next : undefined;
      this.store.touch(key);
      this.pushMessage(key, m);
    });
    net.on("edit", (e) => {
      const key = K(e.chatId);
      const m = this.store.findMessage(key, e.msgId);
      if (!m || !this.sameSender(m, e)) return;
      m.text = e.text;
      m.edited = true;
      this.store.touch(key);
      this.pushMessage(key, m);
      this.updatePreview(key);
    });
    net.on("delete", (d) => {
      const key = K(d.chatId);
      const m = this.store.findMessage(key, d.msgId);
      if (!m || (!d.anyone && !this.sameSender(m, d))) return;
      Object.assign(m, { deleted: true, text: "", media: undefined, reactions: undefined, replyTo: undefined, caption: undefined });
      this.store.touch(key);
      this.pushMessage(key, m);
      this.updatePreview(key);
    });
    // ---- calls ----
    net.on("call", (c) => {
      const key = K(c.peer);
      const prev = this.calls?.get(c.sid);
      (this.calls ||= new Map()).set(c.sid, { ...prev, ...c, key, network });
      if (c.state === "connected" && !prev?.connectedAt) this.calls.get(c.sid).connectedAt = Date.now();
      if (c.group) { this.onGroupLeg(network, net, c, prev); return; }
      this.push("call", { ...this.calls.get(c.sid), name: this.store.chat(key)?.name || c.peer, avatar: this.store.chat(key)?.avatar });
      if (c.state === "ringing" && c.direction === "in") this.notify(key, { title: this.store.chat(key)?.name || c.peer, body: c.video ? "Incoming video call" : "Incoming voice call", mention: true });
      if (c.state === "ended" && !prev?.logged) {
        this.calls.get(c.sid).logged = true;
        const call = this.calls.get(c.sid);
        const missed = call.direction === "in" && (c.reason === "missed" || c.reason === "cancelled");
        this.logCall(network, c.peer, { sid: c.sid, direction: call.direction, video: c.video, missed, duration: call.connectedAt ? Math.round((Date.now() - call.connectedAt) / 1000) : 0, reason: c.reason });
      }
    });
    net.on("callSignal", (sig) => this.push("callSignal", sig));
    net.on("groupCallMembers", ({ from, id, members }) => {
      // Someone in a group call we're in says who else is there: connect to them too.
      const legs = [...(this.calls?.values() || [])].filter((x) => x.network === network && x.group?.id === id && x.state !== "ended");
      if (!legs.some((x) => x.peer === from && x.state !== "ringing")) return;
      const group = legs[0].group;
      for (const j of members) {
        if (j === net.me || legs.some((x) => x.peer === j)) continue;
        net.callStart(j, !!legs[0].video, group).catch((e) => this.log("[hub] group call leg", e.message));
      }
    });
    net.on("callLog", (l) => this.logCall(network, l.chatId, l));
    net.on("mediaReady", ({ chatId, msgId, path: p }) => {
      const key = K(chatId);
      const m = this.store.findMessage(key, msgId);
      if (!m?.media || !p) return;
      m.media.path = p;
      this.store.touch(key);
      this.pushMessage(key, m);
    });
    net.on("autoDownload", ({ chatId, msgId }) => this.api.download.call(this, { chatKey: K(chatId), msgId }).catch((e) => this.log("[hub] auto download", e.message)));
  }

  /** One leg of a group call changed. The window shows them together by group id. */
  onGroupLeg(network, net, c, prev) {
    const roomKey = chatKey(network, c.group.room);
    const room = this.store.chat(roomKey);
    const key = chatKey(network, c.peer);
    const g = (this.groupCalls ||= new Map()).get(c.group.id) || { id: c.group.id, network, roomKey, video: c.video, startedAt: Date.now() };
    this.groupCalls.set(c.group.id, g);
    if (c.state === "connected" && !g.connectedAt) g.connectedAt = Date.now();
    this.push("call", { ...this.calls.get(c.sid), groupKey: roomKey, groupName: room?.name || room?.subject || this.roomInfo.get(roomKey)?.name || c.group.name || c.group.room.split("@")[0], name: this.store.chat(key)?.name || this.contactName?.(network, c.peer) || c.peer.split("@")[0], avatar: this.store.chat(key)?.avatar });
    if (c.state === "ringing" && c.direction === "in" && !g.notified && !net.inGroupCall?.(c.group.id)) {
      g.notified = true;
      this.notify(roomKey, { title: room?.name || "Group call", body: `${this.store.chat(key)?.name || c.peer} is calling the group`, mention: true });
    }
    // A leg we started was answered by another copy of this app: tell them who else is here.
    if (c.direction === "out" && c.um && c.state === "connecting" && prev?.state !== "connecting") {
      const others = [...this.calls.values()].filter((x) => x.group?.id === c.group.id && x.sid !== c.sid && x.um && x.peer !== c.peer && (x.state === "connecting" || x.state === "connected")).map((x) => x.peer);
      if (others.length) net.sendGroupCallMembers(c.peer, c.group, [...new Set(others)]).catch(() => {});
    }
    if (c.state === "ended") {
      const legs = [...this.calls.values()].filter((x) => x.group?.id === c.group.id);
      if (legs.every((x) => x.state === "ended") && !g.logged) {
        g.logged = true;
        const answered = !!g.connectedAt || legs.some((x) => x.connectedAt);
        this.logCall(network, c.group.room, { sid: c.group.id, direction: g.host ? "out" : "in", video: g.video, missed: !answered && !g.host, duration: g.connectedAt ? Math.round((Date.now() - g.connectedAt) / 1000) : 0, group: true });
      }
    }
  }

  logCall(network, peer, { sid, direction, video, missed, duration = 0, ts = Date.now(), reason, group }) {
    const key = chatKey(network, peer);
    if (!this.store.chat(key)) this.store.upsertChat({ key, network, id: peer, isGroup: false, address: peer, createdTs: Date.now(), lastTs: ts });
    if (this.store.findMessage(key, "call-" + sid)) return;
    const kind = (group ? "group " : "") + (video ? "video call" : "voice call");
    const text = missed ? `Missed ${kind}` : direction === "out" && !duration ? `${kind[0].toUpperCase() + kind.slice(1)}${reason === "declined" ? ", declined" : reason === "timeout" ? ", no answer" : ""}` : `${kind[0].toUpperCase() + kind.slice(1)} · ${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, "0")}`;
    const m = { id: "call-" + sid, chatKey: key, network, senderId: direction === "out" ? "me" : peer, senderName: direction === "out" ? "You" : this.chatTitle(key), fromMe: direction === "out", ts, text, call: { video, missed, direction, duration }, status: undefined };
    this.store.putMessage(key, m);
    this.pushMessage(key, m);
    const c = this.store.chat(key);
    this.pushChat(this.store.upsertChat({ key, lastTs: ts, preview: "📞 " + text, previewFromMe: false, hidden: false, unread: missed && this.openKey !== key ? (c.unread || 0) + 1 : c.unread }));
    if (missed) this.notify(key, { title: this.chatTitle(key), body: "📞 " + text });
  }

  /** Put a message on the wire; the bubble's id is the id on the wire, so early receipts find it. */
  async deliver(key, pending, outbox) {
    const { n, chatId } = this.net(key);
    const tempId = pending.id;
    try {
      const sent = await n.sendMessage(chatId, { id: tempId, ...outbox });
      const msg = this.store.findMessage(key, tempId) || pending;
      delete msg.outbox;
      Object.assign(msg, { originId: sent.originId, encrypted: sent.encrypted });
      if (sent.media) msg.media = { ...sent.media, path: outbox.file?.path };
      if (sent.caption) { msg.text = sent.caption.text; msg.captionId = sent.caption.id; }
      const early = this.earlyReflections?.get(key + "|" + tempId);
      if (early !== undefined) { this.earlyReflections.delete(key + "|" + tempId); if (early) msg.stanzaId = early; if (msg.status === "pending") msg.status = "sent"; }
      this.store.touch(key);
      this.pushMessage(key, msg);
      this.updatePreview(key);
      return this.publicMessage(msg);
    } catch (e) {
      // Lost the connection while sending: keep it queued instead of failing.
      if (/not connected|isn't connected|stopped/i.test(e.message) && n.getStatus().state !== "connected") {
        pending.outbox = outbox;
        this.store.touch(key);
        this.pushMessage(key, pending);
        return this.publicMessage(pending);
      }
      delete pending.outbox;
      pending.status = "failed";
      pending.error = e.message;
      this.store.touch(key);
      this.pushMessage(key, pending);
      throw e;
    }
  }

  /** Send everything that was typed while this account was offline, oldest first. */
  async flushOutbox(network) {
    if (this.flushing?.[network]) return;
    (this.flushing ||= {})[network] = true;
    try {
      const queued = [];
      for (const c of this.store.chats()) if (c.network === network) for (const m of this.store.messages(c.key)) if (m.outbox && m.fromMe) queued.push([c.key, m]);
      queued.sort((a, b) => a[1].ts - b[1].ts);
      for (const [key, m] of queued) {
        if (this.networks[network].getStatus().state !== "connected") break;
        await this.deliver(key, m, m.outbox).catch((e) => this.log("[hub] queued send", e.message));
      }
    } finally {
      this.flushing[network] = false;
    }
  }

  sameSender(m, evt) {
    if (evt.fromMe) return m.fromMe;
    if (m.senderId === evt.senderId) return true;
    return !!(m.realSender && evt.realSender && m.realSender === evt.realSender);
  }

  onMessage(network, chatId, isGroup, msg, chatName) {
    const key = chatKey(network, chatId);
    let chat = this.store.chat(key);
    if (!chat) {
      // Someone who isn't in your contacts: show it as a message request.
      const stranger = !isGroup && !msg.fromMe && !this.networks[network]?.roster?.has?.(chatId);
      chat = this.store.upsertChat({ key, network, id: chatId, isGroup, name: chatName, createdTs: Date.now(), address: isGroup ? undefined : chatId, request: stranger || undefined });
    }
    // A pending message we sent comes back from the group (reflection) or a carbon: merge.
    const existing = this.store.findMessage(key, msg.id) || (msg.originId && this.store.findMessage(key, msg.originId));
    if (existing && existing.fromMe) {
      if (msg.stanzaId) { if (existing.captionId && existing.captionId === (msg.originId || msg.id)) existing.captionStanzaId = msg.stanzaId; else existing.stanzaId = msg.stanzaId; }
      if (isGroup && existing.status === "pending") existing.status = "sent";
      this.store.touch(key);
      this.pushMessage(key, existing);
      return;
    }
    // Captions of files we sent arrive as separate messages; skip duplicates.
    if (existing) {
      if (msg.stanzaId && !existing.stanzaId) { existing.stanzaId = msg.stanzaId; this.store.touch(key); }
      return;
    }
    // A text right after a file from the same person is that file's caption
    // (XMPP sends them as two messages); show them as one bubble.
    if (msg.text && !msg.media && !msg.replyTo) {
      const list = this.store.messages(key);
      const prev = list[list.length - 1];
      if (prev && prev.media && ["image", "video", "file"].includes(prev.media.kind) && !prev.text && !prev.captionId && !prev.deleted && prev.senderId === msg.senderId && prev.encrypted === msg.encrypted && Math.abs(msg.ts - prev.ts) < 2500) {
        prev.text = msg.text;
        prev.captionId = msg.id;
        prev.captionStanzaId = msg.stanzaId;
        this.store.touch(key);
        this.pushMessage(key, prev);
        this.updatePreview(key);
        return;
      }
    }
    const rec = { ...msg, chatKey: key, network };
    if (!rec.contact && rec.text) {
      rec.contact = contactFromText(rec.text);
      if (rec.contact && isXmpp(network)) rec.contact.network = network; // add them on the account it came in on
    }
    if (rec.replyTo?.id) {
      const q = this.store.findMessage(key, rec.replyTo.id);
      rec.replyTo = { ...rec.replyTo, text: q ? preview(q) : rec.replyTo.text, senderName: q ? q.senderName : undefined, targetId: q?.id };
    }
    const { msg: stored, isNew } = this.store.putMessage(key, rec);
    if (!isNew) return;
    this.pushMessage(key, stored);
    const isLatest = !chat.lastTs || stored.ts >= chat.lastTs;
    const patch = { key };
    if (isLatest) {
      patch.lastTs = stored.ts;
      patch.preview = (isGroup && !stored.fromMe ? stored.senderName + ": " : "") + preview(stored);
      patch.previewFromMe = stored.fromMe;
      patch.previewStatus = stored.status;
      patch.hidden = false;
      if (chat.archived && !stored.fromMe && !stored.history && !chat.muted) patch.archived = false; // like WhatsApp, new messages unarchive
    }
    const viewing = this.openKey === key && this.focused;
    if (!stored.fromMe && !viewing && stored.ts > (chat.readTs || 0) && !stored.history) patch.unread = (chat.unread || 0) + 1;
    else if (!stored.fromMe && !viewing && stored.history && stored.ts > (chat.readTs || chat.createdTs || 0)) patch.unread = (chat.unread || 0) + 1;
    // You wrote in this chat (here, or on your phone or another device): everything
    // before your message counts as read, like on WhatsApp. Only messages that
    // came in after it stay unread. Your own messages never count.
    if (stored.fromMe && stored.ts >= (chat.readTs || 0)) {
      const after = this.store.messages(key).filter((m) => !m.fromMe && !m.deleted && !m.call && m.ts > stored.ts).length;
      patch.readTs = stored.ts;
      patch.unread = Math.min(chat.unread || 0, after);
      if (!patch.unread) { patch.markedUnread = false; patch.mentioned = false; }
    }
    this.pushChat(this.store.upsertChat(patch));
    if (viewing && !stored.fromMe) this.sendRead(key, stored);
    if (chat.autoTranslate && !stored.fromMe && stored.text && this.store.state.settings.translate?.enabled) this.api.translate.call(this, { key, msgId: stored.id }).catch(() => {});
    if (!stored.fromMe && !stored.history && !viewing) {
      this.notify(key, { title: this.chatTitle(key), body: (isGroup ? stored.senderName + ": " : "") + preview(stored), mention: !!stored.mentionsMe });
    }
    if (stored.mentionsMe && !viewing) this.pushChat(this.store.upsertChat({ key, mentioned: true }));
    if (stored.fromMe && chat.request) this.pushChat(this.store.upsertChat({ key, request: false }));
  }

  onReceipt(network, r) {
    const key = chatKey(network, r.chatId);
    const list = this.store.messages(key);
    const changed = [];
    for (const id of r.ids) {
      const m = this.store.findMessage(key, id);
      if (!m || !m.fromMe) continue;
      if (r.isGroup && r.status === "read") {
        m.readBy = [...new Set([...(m.readBy || []), r.by])];
        changed.push(m);
        continue;
      }
      if (r.status === "failed") {
        m.status = "failed";
        m.error = r.error;
        changed.push(m);
      } else if (rank(r.status) > rank(m.status)) {
        m.status = r.status;
        changed.push(m);
      }
      if (r.cumulative && r.status === "read") {
        // A read marker means everything before it was read too.
        for (const o of list) if (o.fromMe && o.ts <= m.ts && rank(o.status) < rank("read") && o.status !== "failed") { o.status = "read"; changed.push(o); }
      }
    }
    if (!changed.length) return;
    this.store.touch(key);
    for (const m of new Set(changed)) this.pushMessage(key, m);
    const chat = this.store.chat(key);
    const last = list[list.length - 1];
    if (chat && last?.fromMe) this.pushChat(this.store.upsertChat({ key, previewStatus: last.status }));
  }

  // Versions before 0.4.4 showed WhatsApp's HD photo copies, album headers
  // and pins as "(unsupported message)". Take those placeholders out once.
  cleanUnsupported() {
    const st = this.store.state;
    if (st.cleaned?.waUnsupported) return;
    for (const c of this.store.chats()) {
      if (c.network !== "whatsapp") continue;
      const list = this.store.messages(c.key);
      const keep = list.filter((m) => !(m.text === "(unsupported message)" && !m.media));
      if (keep.length === list.length) continue;
      list.splice(0, list.length, ...keep);
      this.store.touch(c.key);
      const last = keep[keep.length - 1];
      this.store.upsertChat({ key: c.key, preview: last ? (c.isGroup && !last.fromMe ? last.senderName + ": " : "") + preview(last) : "" });
    }
    st.cleaned = { ...st.cleaned, waUnsupported: true };
    this.store.saveState();
  }

  updatePreview(key) {
    const list = this.store.messages(key);
    const last = list[list.length - 1];
    const chat = this.store.chat(key);
    if (!last || !chat) return;
    this.pushChat(this.store.upsertChat({ key, preview: (chat.isGroup && !last.fromMe ? last.senderName + ": " : "") + preview(last), previewFromMe: last.fromMe, previewStatus: last.status }));
  }

  chatTitle(key) {
    const c = this.store.chat(key);
    return c?.name || c?.id || key;
  }

  senderLabel(key, senderId) {
    const list = this.store.messages(key);
    return [...list].reverse().find((m) => m.senderId === senderId)?.senderName || String(senderId).split("/").pop();
  }

  isMuted(chat) {
    if (!chat?.muted) return false;
    return chat.muted === true || chat.muted > Date.now();
  }

  notify(key, n) {
    const s = this.store.state.settings;
    const chat = this.store.chat(key);
    if (!s.notifications) return;
    if (this.isMuted(chat) && !n.mention) return; // @mentions still come through, like WhatsApp
    this.push("notify", { key, title: n.title, body: s.notificationPreview ? n.body : "New message", sound: s.sounds !== false });
  }

  sendRead(key, msg) {
    if (!this.store.state.settings.readReceipts) return;
    const [network, chatId] = splitKey(key);
    this.networks[network]?.markDisplayed(chatId, msg).catch(() => {});
  }

  pushChat(c) { if (c) this.push("chat", this.publicChat(c)); }
  pushMessage(key, m) { this.push("message", { key, message: this.publicMessage(m) }); }

  publicChat(c) {
    return { ...c, presence: this.presence.get(c.key) };
  }

  publicMessage(m) {
    const out = { ...m };
    if (out.outbox) { out.queued = true; delete out.outbox; }
    if (m.media) {
      out.media = { ...m.media };
      if (m.media.path && fs.existsSync(m.media.path)) out.media.localUrl = "/media/" + encodeURIComponent(path.basename(m.media.path));
      delete out.media.path;
      delete out.media.ref; // WhatsApp download keys stay in the core
      if (out.media.url?.startsWith("aesgcm://")) out.media.url = undefined; // keep keys out of the UI
    }
    return out;
  }

  callNet(sid) {
    const id = this.calls?.get(sid)?.network;
    return (id && this.networks[id]) || Object.values(this.networks).find((n) => n.calls?.has?.(sid)) || this.networks.xmpp;
  }

  net(key) {
    const [network, chatId] = splitKey(key);
    const n = this.networks[network];
    if (!n) throw new Error(isXmpp(network) ? "That XMPP account isn't signed in on this computer any more." : "Unknown network " + network);
    return { network, chatId, n };
  }

  // ---------------- methods the UI calls ----------------

  async rpc(method, p = {}) {
    const fn = this.api[method];
    if (!fn) throw new Error("unknown method " + method);
    return fn.call(this, p);
  }

  api = { ...coreApi, ...extrasApi };

  contacts() {
    return this.store.chats().filter((c) => !c.isGroup).map((c) => ({ key: c.key, network: c.network, id: c.id, name: c.name, avatar: c.avatar, inRoster: c.inRoster }));
  }
}

const RANKS = { failed: -1, pending: 0, sent: 1, delivered: 2, read: 3 };
const rank = (s) => RANKS[s] ?? 0;

export function preview(m) {
  if (m.deleted) return "🚫 This message was deleted";
  if (m.contact) return "👤 " + m.contact.name;
  if (m.media) {
    const icon = { image: "📷 Photo", video: "🎥 Video", voice: "🎤 Voice message", audio: "🎵 Audio", sticker: "🏷️ Sticker", file: "📄 " + (m.media.name || "File") }[m.media.kind] || "📎 File";
    return m.text ? icon + " " + m.text : icon;
  }
  return (m.text || "").slice(0, 120);
}

// ---- link previews (only when turned on in Settings) ----
// The app fetches the page itself, reads its title, description and picture
// (Open Graph tags), and keeps the picture locally. Pages over 1 MB are skipped.
export async function linkPreview(url, mediaDir, cache) {
  if (!/^https?:\/\//i.test(url)) return null;
  if (cache.has(url)) return cache.get(url);
  const result = (async () => {
    try {
      const u = new URL(url);
      if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(u.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname)) return null;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; UnifiedMessenger link preview)", Accept: "text/html" } });
      clearTimeout(t);
      if (!r.ok || !(r.headers.get("content-type") || "").includes("text/html")) return null;
      const reader = r.body.getReader();
      let html = "";
      const dec = new TextDecoder();
      while (html.length < 1_000_000) {
        const { done, value } = await reader.read();
        if (done) break;
        html += dec.decode(value, { stream: true });
        if (/<\/head>/i.test(html)) break;
      }
      reader.cancel().catch(() => {});
      const meta = (prop) => {
        const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
        const tag = html.match(re)?.[0];
        return tag?.match(/content=["']([^"']*)["']/i)?.[1];
      };
      const decode = (x) => x?.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
      const title = decode(meta("og:title") || meta("twitter:title") || html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]);
      if (!title) return null;
      const description = decode(meta("og:description") || meta("description") || meta("twitter:description"));
      let image;
      const img = meta("og:image") || meta("twitter:image");
      if (img) {
        try {
          const iu = new URL(decode(img), url);
          const ir = await fetch(iu, { signal: AbortSignal.timeout(6000) });
          const type = ir.headers.get("content-type") || "";
          if (ir.ok && /^image\/(png|jpe?g|webp|gif)/.test(type)) {
            const buf = Buffer.from(await ir.arrayBuffer());
            if (buf.length < 3_000_000) {
              const name = "lp-" + Buffer.from(iu.href).toString("base64url").slice(-24) + (type.includes("png") ? ".png" : type.includes("webp") ? ".webp" : type.includes("gif") ? ".gif" : ".jpg");
              fs.writeFileSync(path.join(mediaDir, name), buf);
              image = "/media/" + name;
            }
          }
        } catch {}
      }
      return { url, title: title.slice(0, 200), description: description?.slice(0, 300), image, site: decode(meta("og:site_name")) || u.hostname.replace(/^www\./, "") };
    } catch {
      return null;
    }
  })();
  cache.set(url, result);
  return result;
}
