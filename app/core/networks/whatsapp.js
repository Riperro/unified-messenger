// SPDX-License-Identifier: AGPL-3.0-or-later
// WhatsApp, through the Go helper in ../../bridge (whatsmeow).
//
// The helper is a separate program that speaks one JSON object per line on
// stdin/stdout. It is only started once you choose "Link WhatsApp" in
// Settings, or on start-up if you linked it before. This file turns its
// events into the same events the XMPP network sends, so the hub and the
// window treat both the same way.
import crypto from "node:crypto";
import { BridgedNetwork } from "../bridge.js";
export { findBridge } from "../bridge.js";

const isGroup = (id) => String(id).endsWith("@g.us");

export class WhatsAppNetwork extends BridgedNetwork {
  constructor(opts) {
    super(opts, "whatsapp", "WhatsApp");
  }

  onEvent(event, d) {
    switch (event) {
      case "state": {
        if (d.me) this.me = d.me;
        if (d.state === "connected" && !this.linked) this.linked = true;
        if (d.state === "logged_out" && this.linked && d.error) this.linked = false; // WhatsApp unlinked us
        this.setStatus({ state: d.state, qr: d.qr, code: d.code, me: d.me || this.me, name: d.meName, error: d.error });
        break;
      }
      case "chat":
        this.emit("chat", { id: d.id, name: d.name || undefined, isGroup: !!d.isGroup, address: d.address || undefined, inRoster: true, lastTs: d.lastTs || (d.isGroup ? 1 : undefined) });
        break;
      case "message": {
        const msg = {
          id: d.id, senderId: d.fromMe ? this.me : d.senderId, senderName: d.fromMe ? "You" : d.senderName || d.senderId,
          fromMe: !!d.fromMe, ts: d.ts || Date.now(), text: d.text || "", status: d.fromMe ? (d.status || "sent") : undefined,
          history: !!d.history, encrypted: true,
        };
        if (d.media) msg.media = { kind: d.media.kind, mime: d.media.mime, name: d.media.name, size: d.media.size, duration: d.media.duration, ref: d.media.ref };
        if (d.contact) msg.contact = { name: d.contact.name, address: d.contact.phone, network: "whatsapp" };
        if (d.replyTo) msg.replyTo = { id: d.replyTo.id, text: d.replyTo.text, senderName: d.replyTo.sender };
        this.emit("message", { chatId: d.chatId, isGroup: isGroup(d.chatId), msg, chatName: isGroup(d.chatId) ? undefined : (d.fromMe ? undefined : d.senderName) });
        break;
      }
      case "mediaReady":
        this.emit("mediaReady", { chatId: d.chatId, msgId: d.msgId, path: this.adopt(d.path) });
        break;
      case "receipt":
        this.emit("receipt", { chatId: d.chatId, ids: d.ids || [], status: d.status, by: d.by, isGroup: isGroup(d.chatId) });
        break;
      case "readSelf":
        this.emit("readSelf", { chatId: d.chatId, ids: d.ids });
        break;
      case "reaction":
        this.emit("reaction", { chatId: d.chatId, msgId: d.msgId, senderId: d.fromMe ? this.me : d.senderId, fromMe: !!d.fromMe, emojis: d.emoji ? [d.emoji] : [] });
        break;
      case "edit":
        this.emit("edit", { chatId: d.chatId, msgId: d.msgId, text: d.text, senderId: d.fromMe ? this.me : d.senderId, fromMe: !!d.fromMe });
        break;
      case "delete":
        this.emit("delete", { chatId: d.chatId, msgId: d.msgId, senderId: d.fromMe ? this.me : d.senderId, fromMe: !!d.fromMe });
        break;
      case "typing":
        this.emit("typing", { chatId: d.chatId, senderId: d.senderId, senderName: d.senderName, state: d.state === "active" ? "paused" : d.state });
        break;
      case "presence":
        this.emit("presence", { id: d.id, online: d.state === "available", lastSeen: d.lastSeen > 0 ? d.lastSeen : undefined });
        break;
    }
  }

  // ---------------- account ----------------

  /** On start-up: reconnect only if you linked WhatsApp before. */
  async connect() {
    if (!this.linked) { this.setStatus({ state: "logged_out" }); return; }
    await this.start();
    await this.call("wa.connect");
  }

  /** Start linking: a QR code (or a phone code) arrives as a state change. */
  async login({ phone } = {}) {
    await this.start();
    const digits = phone ? String(phone).replace(/[^\d]/g, "") : "";
    if (phone && digits.length < 8) throw new Error("Enter your full number with the country code, like +1 214 555 0100");
    await this.call("wa.login", digits ? { phone: digits } : {}, 120000);
  }

  async logout() {
    if (this.proc) await this.call("wa.logout").catch(() => {});
    this.linked = false;
    this.setStatus({ state: "logged_out" });
    await this.stop();
  }

  // ---------------- messages ----------------

  /** WhatsApp-style message id, so the bubble's id is the id on the wire. */
  newMessageId() { return "3EB0" + crypto.randomBytes(9).toString("hex").toUpperCase(); }

  refId(chatId, msg) { return msg.id; }

  replyArgs(replyTo) {
    if (!replyTo) return undefined;
    return { id: replyTo.id, sender: replyTo.senderId === this.me ? "" : replyTo.senderId, fromMe: replyTo.senderId === this.me, text: replyTo.text || "" };
  }

  async sendMessage(chatId, { id, text, replyTo, file, contact }) {
    const base = { chat: chatId, id, text: text || "", replyTo: this.replyArgs(replyTo) };
    let r;
    if (contact) r = await this.call("wa.sendContact", { chat: chatId, id, name: contact.name, phone: contact.address });
    else if (file) r = await this.call("wa.sendMedia", { ...base, path: file.path, mime: file.mime, kind: file.kind, name: file.name, duration: Math.round(file.duration || 0) }, 180000);
    else r = await this.call("wa.sendText", base);
    if (r?.id && r.id !== id) return { originId: r.id, encrypted: true };
    return { encrypted: true };
  }

  target(chatId, msg) {
    return { chat: chatId, msgId: msg.originId || msg.id, sender: msg.fromMe ? "" : msg.senderId, fromMe: !!msg.fromMe };
  }

  async react(chatId, msg, emojis) { await this.call("wa.react", { ...this.target(chatId, msg), emoji: emojis[0] || "" }); }
  async edit(chatId, msg, text) { await this.call("wa.edit", { ...this.target(chatId, msg), text }); }
  async retract(chatId, msg) { await this.call("wa.delete", this.target(chatId, msg)); }

  async markDisplayed(chatId, msg) {
    if (!msg || msg.fromMe || !this.proc) return;
    await this.call("wa.markRead", { chat: chatId, ids: [msg.originId || msg.id], sender: isGroup(chatId) ? msg.senderId : "" });
  }

  async chatState(chatId, state) {
    if (!this.proc) return;
    await this.call("wa.typing", { chat: chatId, state: state === "active" || state === "inactive" ? "paused" : state });
  }

  async download(media, msgId) {
    if (!media.ref) throw new Error("This file can't be downloaded");
    const r = await this.call("wa.download", { ref: media.ref, msgId, mime: media.mime, name: media.name }, 180000);
    return this.adopt(r.path);
  }

  async lastSeen(chatId) {
    if (!isGroup(chatId) && this.proc) this.call("wa.subscribePresence", { phone: chatId }).catch(() => {});
    return {};
  }

  /** New chat by phone number. */
  async addContact(address, name) {
    const r = await this.call("wa.resolve", { phone: address });
    return { id: r.id, name: name || r.name };
  }

  async encryptionInfo() {
    return { available: true, managed: true, note: "WhatsApp encrypts this chat end to end." };
  }

  friendly(e) {
    if (/already paired/i.test(e)) return "WhatsApp is already linked. Unlink it first.";
    return super.friendly(e);
  }
}

