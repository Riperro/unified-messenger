// SPDX-License-Identifier: AGPL-3.0-or-later
// Pieces every part of the XMPP network shares: namespaces and address helpers.

export const NS = {
  disco: "http://jabber.org/protocol/disco#info",
  items: "http://jabber.org/protocol/disco#items",
  caps: "http://jabber.org/protocol/caps",
  roster: "jabber:iq:roster",
  carbons: "urn:xmpp:carbons:2",
  forward: "urn:xmpp:forward:0",
  delay: "urn:xmpp:delay",
  mam: "urn:xmpp:mam:2",
  rsm: "http://jabber.org/protocol/rsm",
  receipts: "urn:xmpp:receipts",
  markers: "urn:xmpp:chat-markers:0",
  chatstates: "http://jabber.org/protocol/chatstates",
  correct: "urn:xmpp:message-correct:0",
  retract: "urn:xmpp:message-retract:1",
  retract0: "urn:xmpp:message-retract:0",
  fasten: "urn:xmpp:fasten:0",
  reactions: "urn:xmpp:reactions:0",
  reply: "urn:xmpp:reply:0",
  fallback: "urn:xmpp:fallback:0",
  oob: "jabber:x:oob",
  upload: "urn:xmpp:http:upload:0",
  sid: "urn:xmpp:sid:0",
  hints: "urn:xmpp:hints",
  eme: "urn:xmpp:eme:0",
  muc: "http://jabber.org/protocol/muc",
  mucUser: "http://jabber.org/protocol/muc#user",
  mucOwner: "http://jabber.org/protocol/muc#owner",
  mucAdmin: "http://jabber.org/protocol/muc#admin",
  conference: "jabber:x:conference",
  bookmarks: "urn:xmpp:bookmarks:1",
  pubsub: "http://jabber.org/protocol/pubsub",
  pubsubEvent: "http://jabber.org/protocol/pubsub#event",
  avatarMeta: "urn:xmpp:avatar:metadata",
  avatarData: "urn:xmpp:avatar:data",
  vcard: "vcard-temp",
  vcardUpdate: "vcard-temp:x:update",
  nick: "http://jabber.org/protocol/nick",
  last: "jabber:iq:last",
  csi: "urn:xmpp:csi:0",
  blocking: "urn:xmpp:blocking",
  ping: "urn:xmpp:ping",
  version: "jabber:iq:version",
  time: "urn:xmpp:time",
  data: "jabber:x:data",
  reference: "urn:xmpp:reference:0",
  register: "jabber:iq:register",
};

export const bare = (j) => (j ? String(j).split("/")[0].toLowerCase() : "");
export const resourceOf = (j) => {
  const i = String(j || "").indexOf("/");
  return i >= 0 ? String(j).slice(i + 1) : "";
};

// Group calls: everyone in the call connects to everyone else with a normal
// 1:1 call (a "mesh"), each tagged with the group call's id. Other apps just
// see a 1:1 call from whoever rang them.
export const NS_GC = "urn:um:groupcall:0";
export const MAX_GROUP_CALL = 8;
