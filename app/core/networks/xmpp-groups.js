// SPDX-License-Identifier: AGPL-3.0-or-later
// XMPP group chats (XEP-0045 rooms, XEP-0249 invitations, XEP-0402 bookmarks).
// These methods are part of XmppNetwork (see the mixin at the end of xmpp.js).
import { xml } from "@xmpp/client";
import { uuid } from "../util.js";
import { NS, bare, resourceOf } from "./xmpp-common.js";

export class GroupChats {
  // ---------------- groups ----------------

  occupantName(room, nick) {
    const o = this.rooms.get(room)?.occupants.get(nick);
    if (o?.jid && bare(o.jid) === this.me) return "You";
    if (o?.jid && this.roster.get(bare(o.jid))?.name) return this.roster.get(bare(o.jid)).name;
    return nick || room.split("@")[0];
  }

  async loadBookmarks() {
    const res = await this.iq(xml("iq", { type: "get" }, xml("pubsub", { xmlns: NS.pubsub }, xml("items", { node: NS.bookmarks }))), 15000).catch(() => null);
    for (const item of res?.getChild("pubsub", NS.pubsub)?.getChild("items")?.getChildren("item") || []) this.applyBookmark(item);
  }

  applyBookmark(item) {
    const room = bare(item.attrs.id);
    const conf = item.getChild("conference", NS.bookmarks);
    if (!room || !conf) return;
    this.emit("chat", { id: room, isGroup: true, name: conf.attrs.name || undefined });
    if (conf.attrs.autojoin === "true" || conf.attrs.autojoin === "1") {
      if (!this.rooms.get(room)?.joined) this.joinRoom(room, { nick: conf.getChildText("nick") || undefined }).catch((e) => this.log("join", room, e.message));
    }
  }

  async saveBookmark(room, name, nick) {
    await this.iq(xml("iq", { type: "set" }, xml("pubsub", { xmlns: NS.pubsub },
      xml("publish", { node: NS.bookmarks }, xml("item", { id: room },
        xml("conference", { xmlns: NS.bookmarks, autojoin: "true", ...(name ? { name } : {}) }, xml("nick", {}, nick)))),
      xml("publish-options", {}, xml("x", { xmlns: NS.data, type: "submit" },
        xml("field", { var: "FORM_TYPE", type: "hidden" }, xml("value", {}, NS.pubsub + "#publish-options")),
        xml("field", { var: "pubsub#persist_items" }, xml("value", {}, "true")),
        xml("field", { var: "pubsub#max_items" }, xml("value", {}, "max")),
        xml("field", { var: "pubsub#send_last_published_item" }, xml("value", {}, "never")),
        xml("field", { var: "pubsub#access_model" }, xml("value", {}, "whitelist")))))));
  }

  async removeBookmark(room) {
    await this.iq(xml("iq", { type: "set" }, xml("pubsub", { xmlns: NS.pubsub },
      xml("retract", { node: NS.bookmarks, notify: "true" }, xml("item", { id: room }))))).catch(() => {});
  }

  defaultNick() {
    return (this.ownNick || this.me.split("@")[0]).replace(/[\s/]+/g, "_");
  }

  /** Join a group. Resolves when the room confirms (or rejects) us. */
  joinRoom(room, { nick, bookmark = false, create = false, name } = {}) {
    room = bare(room);
    let r = this.rooms.get(room);
    if (!r) {
      r = { nick: nick || this.defaultNick(), joined: false, occupants: new Map(), name: name || "", members: [] };
      this.rooms.set(room, r);
    } else if (nick) {
      r.nick = nick;
    }
    if (r.joining) return r.joining;
    r.joining = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { r.waiter = null; r.joining = null; reject(new Error("The group didn't answer")); }, 20000);
      r.waiter = { resolve: (v) => { clearTimeout(timer); r.joining = null; resolve(v); }, reject: (e) => { clearTimeout(timer); r.joining = null; reject(e); }, create, bookmark, name };
      this.send(this.presenceStanza({ to: `${room}/${r.nick}` }, [xml("x", { xmlns: NS.muc }, xml("history", { maxstanzas: "0" }))])).catch((e) => r.waiter?.reject(e));
    });
    return r.joining;
  }

  onRoomPresence(st, room, mucX) {
    const r = this.rooms.get(room);
    const nick = resourceOf(st.attrs.from);
    if (st.attrs.type === "error") {
      const cond = st.getChild("error")?.children?.find((c) => c.attrs?.xmlns === "urn:ietf:params:xml:ns:xmpp-stanzas")?.name;
      if (cond === "conflict" && r.waiter) {
        r.nick += "_";
        this.send(this.presenceStanza({ to: `${room}/${r.nick}` }, [xml("x", { xmlns: NS.muc }, xml("history", { maxstanzas: "0" }))])).catch(() => {});
        return;
      }
      const msg = { "registration-required": "This group is members-only and you're not a member", forbidden: "You're banned from this group", "item-not-found": "That group doesn't exist", "not-authorized": "This group needs a password" }[cond] || "Couldn't join the group (" + cond + ")";
      r.waiter?.reject(new Error(msg));
      r.waiter = null;
      if (!r.joined) this.rooms.delete(room);
      return;
    }
    const item = mucX?.getChild("item");
    const codes = new Set(mucX?.getChildren("status").map((s) => s.attrs.code));
    const self = codes.has("110") || nick === r.nick;
    if (st.attrs.type === "unavailable") {
      r.occupants.delete(nick);
      if (self && !codes.has("303")) {
        r.joined = false;
        if (codes.has("307") || codes.has("301") || codes.has("321")) this.emit("chat", { id: room, isGroup: true, left: true, notice: "You were removed from this group" });
      }
      this.emitRoomInfo(room);
      return;
    }
    r.occupants.set(nick, { jid: item?.attrs.jid ? bare(item.attrs.jid) : r.occupants.get(nick)?.jid, affiliation: item?.attrs.affiliation, role: item?.attrs.role });
    if (codes.has("100")) r.nonAnonymous = true;
    if (self) {
      r.nick = nick;
      r.affiliation = item?.attrs.affiliation;
      if (!r.joined) {
        r.joined = true;
        this.onJoined(room, codes).then(() => r.waiter?.resolve({ id: room }), (e) => r.waiter?.reject(e)).finally(() => { r.waiter = null; });
      }
    }
    this.emitRoomInfo(room);
  }

  async onJoined(room, codes) {
    const r = this.rooms.get(room);
    const w = r.waiter || {};
    if (codes.has("201")) {
      // New room: make it work like a WhatsApp group (members only, everyone
      // sees real addresses so encryption works, history kept).
      await this.configureRoom(room, w.name || room.split("@")[0]);
    }
    await this.refreshRoomInfo(room).catch(() => {});
    if (w.bookmark || codes.has("201")) await this.saveBookmark(room, r.name || w.name, r.nick).catch((e) => this.log("bookmark save", e.message));
    this.emit("chat", { id: room, isGroup: true, name: r.name || undefined, left: false });
    // Fill in what we missed since last time.
    const msgs = this.store.messages(`xmpp|${room}`);
    const lastArchived = [...msgs].reverse().find((m) => m.stanzaId)?.stanzaId;
    try {
      if (lastArchived) {
        for (let i = 0; i < 20; i++) {
          const q = await this.mamQuery({ to: room, after: lastArchived, max: 100 });
          if (q.complete || !q.last) break;
        }
      } else {
        await this.mamQuery({ to: room, before: "", max: 100 });
      }
    } catch (e) {
      this.log("room history", room, e.message);
    }
  }

  async configureRoom(room, name) {
    const res = await this.iq(xml("iq", { type: "get", to: room }, xml("query", { xmlns: NS.mucOwner })));
    const form = res.getChild("query", NS.mucOwner)?.getChild("x", NS.data);
    const want = {
      "muc#roomconfig_roomname": name,
      "muc#roomconfig_persistentroom": "1",
      "muc#roomconfig_membersonly": "1",
      "muc#roomconfig_whois": "anyone",
      "muc#roomconfig_publicroom": "0",
      "muc#roomconfig_allowinvites": "1",
      "muc#roomconfig_changesubject": "1",
      "muc#roomconfig_enablearchiving": "1",
      "mam": "1",
      "muc#roomconfig_historylength": "50",
    };
    const fields = [xml("field", { var: "FORM_TYPE" }, xml("value", {}, "http://jabber.org/protocol/muc#roomconfig"))];
    for (const f of form?.getChildren("field") || []) {
      if (f.attrs.var in want) fields.push(xml("field", { var: f.attrs.var }, xml("value", {}, want[f.attrs.var])));
    }
    await this.iq(xml("iq", { type: "set", to: room }, xml("query", { xmlns: NS.mucOwner }, xml("x", { xmlns: NS.data, type: "submit" }, ...fields))));
    const r = this.rooms.get(room);
    r.name = name;
  }

  async refreshRoomInfo(room) {
    const r = this.rooms.get(room);
    const info = await this.iq(xml("iq", { type: "get", to: room }, xml("query", { xmlns: NS.disco })), 10000);
    const q = info.getChild("query", NS.disco);
    const feats = new Set(q.getChildren("feature").map((f) => f.attrs.var));
    r.nonAnonymous = feats.has("muc_nonanonymous");
    r.membersOnly = feats.has("muc_membersonly");
    r.name = q.getChild("identity")?.attrs.name || r.name;
    // Member list (needed to encrypt to people who are offline right now).
    const members = new Set();
    for (const aff of ["owner", "admin", "member"]) {
      try {
        const res = await this.iq(xml("iq", { type: "get", to: room }, xml("query", { xmlns: NS.mucAdmin }, xml("item", { affiliation: aff }))), 10000);
        for (const it of res.getChild("query", NS.mucAdmin)?.getChildren("item") || []) if (it.attrs.jid) members.add(bare(it.attrs.jid));
      } catch {}
    }
    r.members = [...members];
    this.emitRoomInfo(room);
  }

  emitRoomInfo(room) {
    const r = this.rooms.get(room);
    if (!r) return;
    const participants = [...r.occupants.entries()].map(([nick, o]) => ({ nick, jid: o.jid, affiliation: o.affiliation, role: o.role, name: this.occupantName(room, nick) }));
    this.emit("roomInfo", { id: room, name: r.name, subject: r.subject, participants, members: r.members, encryptable: !!(r.nonAnonymous && r.membersOnly), joined: r.joined, nick: r.nick, affiliation: r.affiliation });
  }

  /** Create a WhatsApp-style group with these members. */
  async createGroup(name, memberJids) {
    const domain = this.me.split("@")[1];
    const mucService = await this.findMucService(domain);
    const slug = (name || "group").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "group";
    const room = `${slug}-${uuid().slice(0, 6)}@${mucService}`;
    await this.joinRoom(room, { create: true, name, bookmark: true });
    await this.inviteToGroup(room, memberJids);
    return { id: room };
  }

  async findMucService(domain) {
    if (this.mucService) return this.mucService;
    const items = await this.iq(xml("iq", { type: "get", to: domain }, xml("query", { xmlns: NS.items })));
    for (const it of items.getChild("query", NS.items)?.getChildren("item") || []) {
      try {
        const info = await this.iq(xml("iq", { type: "get", to: it.attrs.jid }, xml("query", { xmlns: NS.disco })), 8000);
        const q = info.getChild("query", NS.disco);
        if (q.getChildren("identity").some((i) => i.attrs.category === "conference" && i.attrs.type === "text") && q.getChildren("feature").some((f) => f.attrs.var === NS.muc)) {
          this.mucService = it.attrs.jid;
          return this.mucService;
        }
      } catch {}
    }
    throw new Error("Your XMPP server doesn't offer group chats");
  }

  async inviteToGroup(room, memberJids = []) {
    for (const j of memberJids.map(bare).filter(Boolean)) {
      // Make them a member so they can join a members-only room, then send a direct invite.
      await this.iq(xml("iq", { type: "set", to: room }, xml("query", { xmlns: NS.mucAdmin }, xml("item", { jid: j, affiliation: "member" })))).catch((e) => this.log("set member", j, e.message));
      await this.send(xml("message", { to: j, id: uuid() }, xml("x", { xmlns: NS.conference, jid: room, reason: this.rooms.get(room)?.name || "" })));
    }
    await this.refreshRoomInfo(room).catch(() => {});
  }

  async removeFromGroup(room, j) {
    await this.iq(xml("iq", { type: "set", to: room }, xml("query", { xmlns: NS.mucAdmin }, xml("item", { jid: bare(j), affiliation: "none" }))));
    await this.refreshRoomInfo(room).catch(() => {});
  }

  async setGroupSubject(room, subject) {
    await this.send(xml("message", { to: room, type: "groupchat", id: uuid() }, xml("subject", {}, subject)));
  }

  async leaveRoom(room, { keepBookmark = false } = {}) {
    room = bare(room);
    const r = this.rooms.get(room);
    if (r) await this.send(xml("presence", { to: `${room}/${r.nick}`, type: "unavailable" })).catch(() => {});
    this.rooms.delete(room);
    if (!keepBookmark) await this.removeBookmark(room);
    this.emit("chat", { id: room, isGroup: true, left: true });
  }
}
