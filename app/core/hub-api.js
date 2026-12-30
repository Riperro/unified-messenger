// SPDX-License-Identifier: AGPL-3.0-or-later
// What the window can ask the hub: accounts, chats, messages, groups, settings.
// Each runs with `this` set to the Hub (see Hub.rpc).
import { appInfo, logDir, logError, tail } from "./log.js";
import fs from "node:fs";
import path from "node:path";
import { kindFromMime, mimeFromName, uuid } from "./util.js";
import { chatKey, isExtraXmpp, splitKey, preview, linkPreview } from "./hub.js";

export const coreApi = {
    /** An error in the window, written to the log. */
    async logClientError({ where = "window", message = "", stack = "" }) {
      logError("window: " + String(where).slice(0, 60), String(stack || message).slice(0, 4000));
      return true;
    },

    /** Settings → Help: what the log says lately. */
    async recentErrors() {
      return { info: appInfo(), dir: logDir(), lines: tail("errors.log", 60) };
    },

    async snapshot() {
      return {
        accounts: Object.fromEntries(Object.entries(this.networks).map(([k, n]) => [k, n.getStatus()])),
        chats: this.store.chats().map((c) => this.publicChat(c)),
        settings: this.store.state.settings,
        profile: { ...this.store.state.profile, statusText: this.store.state.accounts.xmpp?.statusText || "" },
        requests: this.store.state.requests,
        capabilities: this.capabilities,
        contacts: this.contacts(),
        networks: [
          ...this.xmppIds().map((id) => ({ id, name: "XMPP", ready: true, me: this.networks[id].me || this.store.getAccount(id)?.jid })),
          { id: "whatsapp", name: "WhatsApp", ready: true },
          { id: "gmessages", name: "Google Messages", ready: true },
        ],
      };
    },

    async login(p) {
      const n = this.networks[p.network || "xmpp"];
      await n.login(p);
      return n.getStatus();
    },

    async logout(p) {
      const id = p.network || "xmpp";
      await this.networks[id].logout();
      if (isExtraXmpp(id)) {
        this.networks[id].removeAllListeners();
        delete this.networks[id];
        this.push("accountRemoved", { network: id });
      }
      return true;
    },

    /** Sign in to (or make) one more XMPP account, alongside the first. */
    async addXmppAccount({ jid, password, service, register = false }) {
      const j = String(jid || "").trim().toLowerCase();
      for (const id of this.xmppIds()) {
        const have = (this.networks[id].me || this.store.getAccount(id)?.jid || "").toLowerCase();
        if (have && have === j) throw new Error("That account is already signed in here.");
      }
      let n = 2;
      while (this.networks["xmpp" + n] || this.store.getAccount("xmpp" + n)) n++;
      const id = "xmpp" + n;
      const net = this.addXmppNet(id);
      try {
        if (register) await net.register({ jid, password, service });
        else await net.login({ jid, password, service });
      } catch (e) {
        await net.stop().catch(() => {});
        net.removeAllListeners();
        delete this.networks[id];
        this.store.setAccount(id, null);
        this.push("accountRemoved", { network: id });
        throw e;
      }
      return net.getStatus();
    },

    async messages({ key, limit = 80, beforeTs, aroundId }) {
      const list = this.store.messages(key);
      if (aroundId) {
        // Everything from a little before that message to the newest, so the chat can jump there.
        const i = list.findIndex((m) => m.id === aroundId);
        const start = Math.max(0, (i < 0 ? list.length : i) - 30);
        return { messages: list.slice(start).map((m) => this.publicMessage(m)), more: start > 0 };
      }
      let end = list.length;
      if (beforeTs) end = list.findIndex((m) => m.ts >= beforeTs);
      if (end < 0) end = list.length;
      const page = list.slice(Math.max(0, end - limit), end).map((m) => this.publicMessage(m));
      return { messages: page, more: end - limit > 0 };
    },

    async loadOlder({ key }) {
      const { n, chatId } = this.net(key);
      const list = this.store.messages(key);
      const oldest = list.find((m) => m.stanzaId);
      const r = await n.loadOlder(chatId, oldest?.stanzaId);
      return r;
    },

    async openChat({ key }) {
      this.openKey = key;
      const c = this.store.chat(key);
      if (!c) return null;
      const firstUnreadTs = c.unread ? (this.store.messages(key).filter((m) => !m.fromMe).slice(-c.unread)[0]?.ts) : undefined;
      const list = this.store.messages(key);
      const lastIn = [...list].reverse().find((m) => !m.fromMe && !m.deleted);
      this.pushChat(this.store.upsertChat({ key, unread: 0, readTs: Date.now(), markedUnread: false, mentioned: false }));
      if (lastIn && this.focused) this.sendRead(key, lastIn);
      const { n, chatId } = this.net(key);
      if (!c.isGroup) {
        n.lastSeen?.(chatId).then((p) => {
          const prev = this.presence.get(key) || {};
          const next = { ...prev, online: p.online, lastSeen: p.lastSeen ?? prev.lastSeen };
          this.presence.set(key, next);
          this.push("presence", { key, ...next });
        }).catch(() => {});
      }
      return { ...this.publicChat(this.store.chat(key)), firstUnreadTs };
    },

    async closeChat() { this.openKey = null; return true; },

    async setFocus({ focused }) {
      this.focused = !!focused;
      for (const n of Object.values(this.networks)) n.setActive?.(this.focused);
      if (this.focused && this.openKey) await this.api.openChat.call(this, { key: this.openKey });
      return true;
    },

    async sendContact({ key, contactKey }) {
      const c = this.store.chat(contactKey);
      if (!c) throw new Error("Pick a contact");
      const [network] = splitKey(key);
      if (c.network !== network) throw new Error("You can share contacts from the same network as this chat");
      const address = network === "whatsapp" ? "+" + String(c.id).split("@")[0] : c.id;
      return this.api.send.call(this, { key, contact: { name: c.name || address, address, network } });
    },

    async send({ key, text, replyToId, file, encrypt, mentions, contact }) {
      const { n, chatId, network } = this.net(key);
      const chat = this.store.chat(key);
      let replyTo;
      if (replyToId) {
        const q = this.store.findMessage(key, replyToId);
        if (q) replyTo = { id: n.refId(chatId, q), senderId: q.fromMe ? n.me : (chat?.isGroup ? q.senderId : q.senderId), text: preview(q), targetId: q.id, senderName: q.senderName };
      }
      let fileArg;
      if (file) {
        const p = path.join(this.store.tmpDir, path.basename(file.tmpName));
        if (!fs.existsSync(p)) throw new Error("upload missing");
        const name = file.name || path.basename(p);
        const mime = file.mime || mimeFromName(name);
        // Keep our own copy so the bubble can show it right away.
        const keep = path.join(this.store.mediaDir, "s-" + uuid().slice(0, 8) + path.extname(name));
        fs.renameSync(p, keep);
        fileArg = { path: keep, name, mime, kind: file.kind || kindFromMime(mime, name), duration: file.duration };
      }
      // Show the bubble immediately, then send.
      const tempId = n.newMessageId?.() || uuid();
      const pending = { id: tempId, chatKey: key, network, senderId: n.me, senderName: "You", fromMe: true, ts: Date.now(), text: text || "", contact, status: "pending", replyTo, media: fileArg ? { kind: fileArg.kind, mime: fileArg.mime, name: fileArg.name, path: fileArg.path, duration: fileArg.duration, size: fs.statSync(fileArg.path).size } : undefined };
      this.store.putMessage(key, pending);
      this.pushMessage(key, pending);
      this.pushChat(this.store.upsertChat({ key, lastTs: pending.ts, preview: preview(pending), previewFromMe: true, previewStatus: "pending", hidden: false, archived: false }));
      const outbox = { text, replyTo, file: fileArg, encrypt: encrypt ?? chat?.encrypt, mentions, contact };
      // Offline: keep it with a clock and send it as soon as the account reconnects.
      if (n.getStatus().state !== "connected") {
        pending.outbox = outbox;
        this.store.touch(key);
        this.pushMessage(key, pending);
        return this.publicMessage(pending);
      }
      return this.deliver(key, pending, outbox);
    },

    async retry({ key, msgId }) {
      const m = this.store.findMessage(key, msgId);
      if (!m || m.status !== "failed") return false;
      this.store.removeMessage(key, msgId);
      this.push("messageRemoved", { key, id: msgId });
      let file;
      if (m.media?.path) {
        const tmpName = "r-" + uuid().slice(0, 8) + path.extname(m.media.name || "");
        fs.copyFileSync(m.media.path, path.join(this.store.tmpDir, tmpName));
        file = { tmpName, name: m.media.name, mime: m.media.mime, kind: m.media.kind, duration: m.media.duration };
      }
      return this.api.send.call(this, { key, text: m.text, replyToId: m.replyTo?.targetId, file });
    },

    async react({ key, msgId, emoji }) {
      const { n, chatId } = this.net(key);
      const m = this.store.findMessage(key, msgId);
      if (!m) throw new Error("message not found");
      const mine = Object.entries(m.reactions || {}).filter(([, who]) => who.includes(n.me)).map(([e]) => e);
      // WhatsApp style: one reaction per person; tapping the same one removes it.
      const next = mine.includes(emoji) ? [] : [emoji];
      await n.react(chatId, m, next);
      const reactions = { ...(m.reactions || {}) };
      for (const e of Object.keys(reactions)) {
        reactions[e] = reactions[e].filter((s) => s !== n.me);
        if (!reactions[e].length) delete reactions[e];
      }
      for (const e of next) (reactions[e] ||= []).push(n.me);
      m.reactions = reactions;
      this.store.touch(key);
      this.pushMessage(key, m);
      return true;
    },

    async edit({ key, msgId, text }) {
      const { n, chatId } = this.net(key);
      const m = this.store.findMessage(key, msgId);
      if (!m?.fromMe) throw new Error("You can only edit your own messages");
      if (!text.trim()) throw new Error("Message can't be empty");
      await n.edit(chatId, m, text);
      m.text = text;
      m.edited = true;
      this.store.touch(key);
      this.pushMessage(key, m);
      this.updatePreview(key);
      return true;
    },

    async deleteForEveryone({ key, msgId }) {
      const { n, chatId } = this.net(key);
      const m = this.store.findMessage(key, msgId);
      if (!m?.fromMe) throw new Error("You can only delete your own messages for everyone");
      await n.retract(chatId, m);
      Object.assign(m, { deleted: true, text: "", media: undefined, reactions: undefined, replyTo: undefined });
      this.store.touch(key);
      this.pushMessage(key, m);
      this.updatePreview(key);
      return true;
    },

    async deleteForMe({ key, msgId }) {
      this.store.removeMessage(key, msgId);
      this.push("messageRemoved", { key, id: msgId });
      this.updatePreview(key);
      return true;
    },

    async clearChat({ key }) {
      this.store.messages(key).length = 0;
      this.store.touch(key);
      this.pushChat(this.store.upsertChat({ key, preview: "", previewFromMe: false }));
      this.push("chatCleared", { key });
      return true;
    },

    async deleteChat({ key }) {
      const c = this.store.chat(key);
      if (c?.isGroup && !c.left) {
        const { n, chatId } = this.net(key);
        await n.leaveRoom(chatId).catch(() => {});
      }
      this.store.removeChat(key);
      this.push("chatRemoved", { key });
      return true;
    },

    async typing({ key, state }) {
      if (!this.store.state.settings.typingIndicators) return false;
      const { n, chatId } = this.net(key);
      await n.chatState(chatId, state).catch(() => {});
      return true;
    },

    async newChat({ network = "xmpp", address, name }) {
      const n = this.networks[network];
      const { id } = await n.addContact(address, name);
      const key = chatKey(network, id);
      const c = this.store.upsertChat({ key, network, id, isGroup: false, name: name || this.store.chat(key)?.name, address: id, hidden: false, lastTs: this.store.chat(key)?.lastTs || Date.now() });
      this.pushChat(c);
      return this.publicChat(c);
    },

    async noteToSelf({ network = "xmpp" } = {}) {
      // A chat with your own address: notes and files you send here show on your other devices too.
      const n = this.networks[network];
      if (!n?.me) throw new Error("Sign in first");
      const key = chatKey(network, n.me);
      const prev = this.store.chat(key);
      const c = this.store.upsertChat({ key, network, id: n.me, isGroup: false, isSelf: true, name: "Note to self", address: n.me, hidden: false, lastTs: prev?.lastTs || Date.now(), createdTs: prev?.createdTs || Date.now() });
      this.pushChat(c);
      return this.publicChat(c);
    },

    async startChat({ key }) {
      // Open a chat with someone already in contacts.
      const c = this.store.chat(key);
      if (!c) throw new Error("unknown contact");
      this.pushChat(this.store.upsertChat({ key, hidden: false, lastTs: c.lastTs || Date.now() }));
      return this.publicChat(this.store.chat(key));
    },

    async createGroup({ network = "xmpp", name, members = [] }) {
      if (!name?.trim()) throw new Error("Give the group a name");
      const n = this.networks[network];
      const { id } = await n.createGroup(name.trim(), members);
      const key = chatKey(network, id);
      const c = this.store.upsertChat({ key, network, id, isGroup: true, name: name.trim(), lastTs: Date.now(), hidden: false });
      this.pushChat(c);
      return this.publicChat(c);
    },

    async joinGroup({ network = "xmpp", address }) {
      const n = this.networks[network];
      const { id } = await n.joinRoom(address.trim(), { bookmark: true });
      const key = chatKey(network, id);
      const c = this.store.upsertChat({ key, network, id, isGroup: true, lastTs: Date.now(), hidden: false, left: false });
      this.pushChat(c);
      return this.publicChat(c);
    },

    async leaveGroup({ key }) {
      const { n, chatId } = this.net(key);
      await n.leaveRoom(chatId);
      this.pushChat(this.store.upsertChat({ key, left: true }));
      return true;
    },

    async inviteToGroup({ key, members }) {
      const { n, chatId } = this.net(key);
      await n.inviteToGroup(chatId, members);
      return true;
    },

    async removeFromGroup({ key, member }) {
      const { n, chatId } = this.net(key);
      await n.removeFromGroup(chatId, member);
      return true;
    },

    async setGroupSubject({ key, subject }) {
      const { n, chatId } = this.net(key);
      await n.setGroupSubject(chatId, subject);
      return true;
    },

    async setDraft({ key, text }) {
      const c = this.store.chat(key);
      if (!c) return false;
      const draft = String(text || "").slice(0, 20000);
      if ((c.draft || "") === draft) return true;
      if (draft) c.draft = draft; else delete c.draft;
      this.store.saveState();
      this.pushChat(c);
      return true;
    },

    async chatMedia({ key }) {
      // Photos, videos and files in a chat, newest last, for the media viewer.
      return this.store.messages(key).filter((m) => m.media && !m.deleted).map((m) => this.publicMessage(m));
    },

    async chatInfo({ key }) {
      const { n, chatId } = this.net(key);
      const c = this.store.chat(key);
      const enc = await n.encryptionInfo?.(chatId).catch((e) => ({ available: false, error: e.message }));
      const media = this.store.messages(key).filter((m) => m.media && !m.deleted).slice(-60).map((m) => this.publicMessage(m));
      return { chat: c && this.publicChat(c), presence: this.presence.get(key), encryption: enc, group: this.roomInfo.get(key) || null, media };
    },

    async setTrust({ key, jid, deviceId, trust }) {
      const { n } = this.net(key);
      n.setTrust(jid, deviceId, trust);
      return true;
    },

    async setChatFlags({ key, ...flags }) {
      const allowed = {};
      const c = this.store.chat(key);
      if (!c) throw new Error("unknown chat");
      for (const f of ["pinned", "muted", "archived", "encrypt", "markedUnread", "request", "autoTranslate"]) {
        if (!(f in flags)) continue;
        if (flags[f] === null) delete c[f]; // back to the default
        else allowed[f] = flags[f];
      }
      this.pushChat(this.store.upsertChat({ key, ...allowed }));
      return true;
    },

    async answerRequest({ network = "xmpp", id, accept }) {
      const n = this.networks[network];
      await n.answerSubscription(id, accept);
      if (accept) await n.addContact(id).catch(() => {});
      this.store.state.requests = this.store.state.requests.filter((r) => !(r.network === network && r.id === id));
      this.store.saveState();
      this.push("requests", this.store.state.requests);
      return true;
    },

    async block({ key, blocked = true }) {
      const { n, chatId } = this.net(key);
      await n.block(chatId, blocked);
      this.pushChat(this.store.upsertChat({ key, blocked }));
      return true;
    },

    async renameContact({ key, name }) {
      const { n, chatId } = this.net(key);
      await n.renameContact(chatId, name);
      this.pushChat(this.store.upsertChat({ key, name }));
      return true;
    },

    async setProfile({ name, avatarTmp }) {
      const n = this.networks.xmpp;
      // Without an XMPP account (WhatsApp or texts only) your name and photo just stay on this computer.
      if (!this.store.state.accounts.xmpp) {
        if (name !== undefined && name.trim()) this.store.state.profile.name = name.trim();
        if (avatarTmp) throw new Error("A profile photo needs an XMPP account. Your WhatsApp photo is set in WhatsApp on your phone.");
        this.store.saveState();
        this.push("profile", this.store.state.profile);
        return this.store.state.profile;
      }
      if (name !== undefined && name.trim()) await n.setNick(name.trim());
      if (avatarTmp) {
        // (photo is published to your account so contacts see it)
        const p = path.join(this.store.tmpDir, path.basename(avatarTmp));
        await n.setAvatar(p, mimeFromName(p));
      }
      return this.store.state.profile;
    },

    async settings(patch = {}) {
      if ("quickReactions" in patch) {
        const q = Array.isArray(patch.quickReactions) ? patch.quickReactions.filter((e) => typeof e === "string" && e && e.length <= 32).slice(0, 6) : [];
        patch = { ...patch, quickReactions: q.length ? q : ["👍", "❤️", "😂", "😮", "😢", "🙏"] };
      }
      Object.assign(this.store.state.settings, patch);
      this.store.saveState();
      this.push("settings", this.store.state.settings);
      return this.store.state.settings;
    },

    async download({ chatKey: key, msgId }) {
      const m = this.store.findMessage(key, msgId);
      if (!m?.media) throw new Error("no file in this message");
      if (m.media.path && fs.existsSync(m.media.path)) return this.publicMessage(m);
      if (m.downloading) return this.publicMessage(m);
      m.downloading = true;
      try {
        const { n } = this.net(key);
        m.media.path = await n.download(m.media, m.id);
      } finally {
        delete m.downloading;
      }
      this.store.touch(key);
      this.pushMessage(key, m);
      return this.publicMessage(m);
    },

    async forward({ key, msgId, toKeys }) {
      const m = this.store.findMessage(key, msgId);
      if (!m || m.deleted) throw new Error("message not found");
      if (m.media && !(m.media.path && fs.existsSync(m.media.path))) await this.api.download.call(this, { chatKey: key, msgId });
      let ok = 0;
      for (const to of toKeys) {
        let file;
        if (m.media?.path) {
          const tmpName = "f-" + uuid().slice(0, 8) + path.extname(m.media.name || m.media.path);
          fs.copyFileSync(m.media.path, path.join(this.store.tmpDir, tmpName));
          file = { tmpName, name: m.media.name || path.basename(m.media.path), mime: m.media.mime, kind: m.media.kind, duration: m.media.duration };
        }
        const sent = await this.api.send.call(this, { key: to, text: m.text, file });
        const rec = this.store.findMessage(to, sent.id);
        if (rec) { rec.forwarded = true; this.store.touch(to); this.pushMessage(to, rec); }
        ok++;
      }
      return { sent: ok };
    },

    async star({ key, msgId, starred }) {
      const m = this.store.findMessage(key, msgId);
      if (!m) throw new Error("message not found");
      m.starred = starred ? Date.now() : undefined;
      this.store.touch(key);
      this.pushMessage(key, m);
      return true;
    },

    async starred() {
      const out = [];
      for (const c of this.store.chats()) for (const m of this.store.messages(c.key)) if (m.starred && !m.deleted) out.push({ key: c.key, chatName: c.name || c.id, message: this.publicMessage(m) });
      return out.sort((a, b) => b.message.starred - a.message.starred);
    },

    async exportChat({ key }) {
      const c = this.store.chat(key);
      const lines = [`Chat with ${c?.name || c?.id} (${c?.network}), exported ${new Date().toLocaleString()}`, ""];
      for (const m of this.store.messages(key)) {
        const when = new Date(m.ts).toLocaleString();
        const what = m.deleted ? "(deleted)" : [m.media ? `<${m.media.kind}: ${m.media.name || "file"}>` : "", m.text || ""].filter(Boolean).join(" ");
        lines.push(`[${when}] ${m.fromMe ? "You" : m.senderName}: ${what}`);
      }
      return { name: `${(c?.name || c?.id || "chat").replace(/[^\w.-]+/g, "_")}.txt`, text: lines.join("\r\n") };
    },

    async linkPreview({ url }) {
      if (!this.store.state.settings.linkPreviews) return null;
      return linkPreview(url, this.store.mediaDir, this.previewCache ||= new Map());
    },

    async register(p) {
      await this.networks[p.network || "xmpp"].register(p);
      return this.networks[p.network || "xmpp"].getStatus();
    },

    async changePassword({ password, network = "xmpp" }) {
      await this.networks[network].changePassword(password);
      return true;
    },

    async setStatusText({ text }) {
      for (const id of this.xmppIds()) {
        if (!this.store.state.accounts[id]) continue;
        await this.networks[id].setStatusText(text).catch((e) => { if (id === "xmpp") throw e; });
      }
      return true;
    },

    async setGroupRole({ key, member, role }) {
      const { n, chatId } = this.net(key);
      await n.setGroupRole(chatId, member, role);
      return true;
    },

    async search({ q, key }) {
      q = String(q || "").toLowerCase().trim();
      if (!q) return [];
      const out = [];
      for (const c of this.store.chats()) {
        if (key && c.key !== key) continue;
        for (const m of this.store.messages(c.key)) {
          if (!m.deleted && m.text && m.text.toLowerCase().includes(q)) out.push({ key: c.key, chatName: c.name || c.id, message: this.publicMessage(m) });
          if (out.length > (key ? 1000 : 200)) break;
        }
      }
      return out.sort((a, b) => b.message.ts - a.message.ts);
    },
};
