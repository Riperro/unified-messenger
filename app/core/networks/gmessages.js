// SPDX-License-Identifier: AGPL-3.0-or-later
// Google Messages (SMS and RCS from your Android phone), through the same
// helper as WhatsApp. You pair it like messages.google.com: sign in to your
// Google account, then tap the matching emoji on the phone (Google ended QR
// pairing in the US in 2026; the QR way is kept for places that still have it).
// The phone keeps sending and receiving; this app shows the chats and sends
// replies through it.
import { BridgedNetwork } from "../bridge.js";

export class GoogleMessagesNetwork extends BridgedNetwork {
  constructor(opts) {
    super(opts, "gmessages", "Google Messages");
    this.groups = new Set();
    this.tmpToId = new Map(); // our bubble id -> the phone's message id
    this.me = "me"; // your own messages and reactions; your number is shown in the status
    this.emojiImgs = new Map();
  }

  /** The phone draws its emoji with Google's Noto font; show the same picture so it's easy to match. */
  async loadEmojiImg(emoji, url) {
    try {
      if (!/^https:\/\/fonts\.gstatic\.com\//.test(url)) return;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      const svg = Buffer.from(await r.arrayBuffer());
      if (svg.length > 200000) return;
      this.emojiImgs.set(emoji, "data:image/svg+xml;base64," + svg.toString("base64"));
      const s = this.getStatus();
      if (s.state === "pairing" && s.emoji === emoji) this.setStatus({ ...s, emojiImg: this.emojiImgs.get(emoji) });
    } catch {}
  }

  onEvent(event, d) {
    switch (event) {
      case "state": {
        if (d.me) this.phone = d.me;
        if (d.state === "connected" && !this.linked) this.linked = true;
        if (d.state === "logged_out" && this.linked && d.error) this.linked = false;
        this.setStatus({ state: d.state, qr: d.qr, emoji: d.emoji, emojiImg: d.emoji ? this.emojiImgs.get(d.emoji) : undefined, me: d.me || this.phone, error: d.error });
        if (d.emoji && d.emojiImg && !this.emojiImgs.has(d.emoji)) this.loadEmojiImg(d.emoji, d.emojiImg);
        break;
      }
      case "chat":
        if (d.isGroup) this.groups.add(d.id);
        this.emit("chat", { id: d.id, name: d.name || d.address || undefined, isGroup: !!d.isGroup, address: d.address || undefined, inRoster: true, lastTs: d.lastTs || undefined });
        break;
      case "message": {
        const chatId = d.chatId;
        // Our own message coming back from the phone: link its real id to the bubble.
        if (d.fromMe && d.tmpId && d.tmpId !== d.id) {
          this.tmpToId.set(d.tmpId, d.id);
          this.emit("reflected", { chatId, id: d.tmpId, stanzaId: d.id });
        }
        const msg = {
          id: d.fromMe && d.tmpId ? d.tmpId : d.id, stanzaId: d.id, senderId: d.fromMe ? "me" : d.senderId, senderName: d.fromMe ? "You" : d.senderName || d.senderId,
          fromMe: !!d.fromMe, ts: d.ts || Date.now(), text: d.text || "", status: d.fromMe ? d.status || "sent" : undefined, history: !!d.history,
        };
        if (d.media) msg.media = { kind: d.media.kind, mime: d.media.mime, name: d.media.name, size: d.media.size, ref: d.media.ref };
        if (d.replyTo) msg.replyTo = { id: d.replyTo.id };
        this.emit("message", { chatId, isGroup: this.groups.has(chatId), msg });
        if (d.fromMe && d.status) this.emit("receipt", { chatId, ids: [d.id, d.tmpId].filter(Boolean), status: d.status, isGroup: false });
        if (d.reactionSet) this.emit("reactionsSet", { chatId, msgId: msg.id, reactions: d.reactionSet });
        break;
      }
      case "mediaReady":
        this.emit("mediaReady", { chatId: d.chatId, msgId: d.msgId, path: this.adopt(d.path) });
        break;
      case "delete":
        this.emit("delete", { chatId: d.chatId, msgId: d.msgId, anyone: true });
        break;
      case "typing":
        this.emit("typing", { chatId: d.chatId, senderId: d.senderId, senderName: d.senderName, state: d.state });
        break;
    }
  }

  async connect() {
    if (!this.linked) { this.setStatus({ state: "logged_out" }); return; }
    await this.start();
    await this.call("gm.connect");
  }

  /**
   * Start pairing. With p.google ({ cookies, botguard } from the desktop app's
   * Google sign-in window) the phone shows emoji and we show the one to tap.
   * Without it, the old QR way: a code arrives as a state change and refreshes every 30 seconds.
   */
  async login(p = {}) {
    await this.start();
    if (p.google) {
      if (!p.google.cookies || typeof p.google.cookies !== "object") throw new Error("The Google sign-in didn't finish. Try again.");
      await this.call("gm.loginGoogle", { cookies: p.google.cookies, botguard: String(p.google.botguard || "") }, 120000);
    } else {
      await this.call("gm.login", {}, 60000);
    }
  }

  async logout() {
    if (this.proc) await this.call("gm.logout").catch(() => {});
    this.linked = false;
    this.setStatus({ state: "logged_out" });
    await this.stop();
  }

  wireId(msg) { return this.tmpToId.get(msg.id) || msg.stanzaId || msg.id; }
  refId(chatId, msg) { return this.wireId(msg); }

  async sendMessage(chatId, { id, text, replyTo, file, contact }) {
    if (contact) text = `${contact.name}: ${contact.address}`;
    const args = { chat: chatId, id, text: text || "", replyTo: replyTo?.id || "" };
    if (file) await this.call("gm.sendMedia", { ...args, path: file.path, mime: file.mime, name: file.name }, 180000);
    else await this.call("gm.sendText", args);
    return { encrypted: false };
  }

  async react(chatId, msg, emojis) {
    const mine = Object.entries(msg.reactions || {}).find(([, who]) => who.includes("me"))?.[0] || "";
    await this.call("gm.react", { chat: chatId, msgId: this.wireId(msg), emoji: emojis[0] || "", old: mine });
  }

  async edit() { throw new Error("Google Messages can't edit sent messages"); }
  async retract(chatId, msg) { await this.call("gm.delete", { chat: chatId, msgId: this.wireId(msg) }); }

  async markDisplayed(chatId, msg) {
    if (!msg || msg.fromMe || !this.proc) return;
    await this.call("gm.markRead", { chat: chatId, msgId: this.wireId(msg) });
  }

  async chatState(chatId, state) {
    if (!this.proc) return;
    await this.call("gm.typing", { chat: chatId, state: state === "composing" ? "composing" : "paused" });
  }

  async download(media, msgId) {
    if (!media.ref) throw new Error("This file can't be downloaded");
    const r = await this.call("gm.download", { ref: media.ref, msgId, mime: media.mime, name: media.name }, 180000);
    return this.adopt(r.path);
  }

  async lastSeen() { return {}; }

  /** New chat by phone number (the phone creates or finds the conversation). */
  async addContact(address, name) {
    const r = await this.call("gm.newChat", { phone: address });
    return { id: r.id, name: name || r.name || address };
  }

  async encryptionInfo() {
    return { available: true, managed: true, note: "Texts go through your phone. RCS chats with the lock icon in Google Messages are end-to-end encrypted; SMS isn't." };
  }
}
