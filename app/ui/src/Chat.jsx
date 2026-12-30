// SPDX-License-Identifier: AGPL-3.0-or-later
import { forwardRef, useCallback, useContext, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { rpc, on, uploadFile } from "./api.js";
import { Avatar, Icon, Ticks, NetworkBadge, NetworkPill, isXmpp, netName, fmtTime, fmtDay, fmtLastSeen, fmtDuration, fmtSize, EMOJI_QUICK } from "./bits.jsx";
import { Forward, PickContacts, Starred } from "./Dialogs.jsx";
import { loadEmoji, bigEmojiCount, convertEmoticon, noteUsed, noteUsedInText, search as searchEmoji, shortcodeAt, shortcodeOf, suggestFor, toned } from "./emoji.js";
import { HubCtx, LinkPreview, Modal, accountLabel, autoGrow, colorFor, contactsOf, geoLink, isMuted, richText, xmppAccounts } from "./shared.jsx";
const EmojiPicker = lazy(() => import("./EmojiPicker.jsx").then((m) => ({ default: m.EmojiPicker })));
const PickerSlot = (props) => <Suspense fallback={<div className="muted small" style={{ padding: 12 }}>Loading emoji…</div>}><EmojiPicker {...props} /></Suspense>;

export function useMessages(key) {
  const [msgs, setMsgs] = useState([]);
  const [more, setMore] = useState(false);
  useEffect(() => {
    let alive = true;
    rpc("messages", { key, limit: 120 }).then((r) => {
      if (!alive) return;
      // Keep anything that arrived while this page was loading.
      setMsgs((p) => {
        const ids = new Set(r.messages.map((m) => m.id));
        return [...r.messages, ...p.filter((m) => !ids.has(m.id))].sort((a, b) => a.ts - b.ts);
      });
      setMore(r.more);
    });
    const offs = [
      on("message", ({ key: k, message }) => {
        if (k !== key) return;
        setMsgs((p) => {
          const i = p.findIndex((m) => m.id === message.id);
          if (i >= 0) { const n = p.slice(); n[i] = message; return n; }
          const n = [...p, message];
          if (n.length > 1 && n[n.length - 2].ts > message.ts) n.sort((a, b) => a.ts - b.ts);
          return n;
        });
      }),
      on("messageRemoved", ({ key: k, id }) => k === key && setMsgs((p) => p.filter((m) => m.id !== id))),
      on("chatCleared", ({ key: k }) => k === key && setMsgs([])),
    ];
    return () => { alive = false; offs.forEach((f) => f()); };
  }, [key]);
  const loadMore = async () => {
    if (!msgs.length) return;
    const r = await rpc("messages", { key, limit: 80, beforeTs: msgs[0].ts });
    if (r.messages.length) setMsgs((p) => [...r.messages.filter((m) => !p.some((x) => x.id === m.id)), ...p]);
    setMore(r.more);
    if (!r.more) rpc("loadOlder", { key }).catch(() => {});
  };
  const jumpTo = async (id) => {
    const r = await rpc("messages", { key, aroundId: id });
    setMsgs((p) => {
      const ids = new Set(r.messages.map((m) => m.id));
      return [...r.messages, ...p.filter((m) => !ids.has(m.id))].sort((a, b) => a.ts - b.ts);
    });
    setMore(r.more);
  };
  return { msgs, more, loadMore, jumpTo };
}

export function ChatView({ hub, chat, onBack, onInfo, flash, unreadTs, onForward, sideHidden, onShowSide, jumpId, onJumped }) {
  const { msgs, more, loadMore, jumpTo } = useMessages(chat.key);
  const [highlight, setHighlight] = useState(null);
  const [searching, setSearching] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [viewer, setViewer] = useState(null); // { items, index }
  const [replyTo, setReplyTo] = useState(null);
  const [editing, setEditing] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [newBelow, setNewBelow] = useState(0);
  const [pendingFiles, setPendingFiles] = useState(null); // files waiting in the "send preview" window
  const lastCount = useRef(0);
  const listRef = useRef(null);
  const stick = useRef(true);
  const composer = useRef(null);
  const typers = Object.values(hub.typing[chat.key] || {});
  const group = hub.roomInfo[chat.key];

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (msgs.length > lastCount.current) setNewBelow((n) => n + msgs.slice(lastCount.current).filter((m) => !m.fromMe).length);
    lastCount.current = msgs.length;
  }, [msgs, typers.length]);

  // Open at the first unread message, like WhatsApp.
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || !unreadTs || !msgs.length) return;
    const el = document.getElementById("unread-divider");
    if (el) { jumped.current = true; stick.current = false; el.scrollIntoView({ block: "start" }); }
  }, [unreadTs, msgs]);

  // Jump to one message (from search or "show in chat") and light it up.
  const goTo = useCallback(async (id) => {
    stick.current = false;
    if (!msgs.some((m) => m.id === id)) await jumpTo(id);
    setHighlight({ id, n: Date.now() });
  }, [msgs, jumpTo]);
  useEffect(() => {
    if (!highlight) return;
    const el = document.getElementById("m-" + highlight.id);
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
    const t = setTimeout(() => setHighlight(null), 2200);
    return () => clearTimeout(t);
  }, [highlight, msgs]);
  useEffect(() => {
    if (jumpId) { goTo(jumpId); onJumped?.(); }
  }, [jumpId]); // eslint-disable-line

  useEffect(() => {
    const f = () => setSearching(true);
    window.addEventListener("um-chat-search", f);
    return () => window.removeEventListener("um-chat-search", f);
  }, []);

  const openViewer = async (urlOrId) => {
    const all = (await rpc("chatMedia", { key: chat.key }).catch(() => [])).filter((m) => m.media.localUrl && ["image", "video", "sticker"].includes(m.media.kind));
    const index = Math.max(0, all.findIndex((m) => m.id === urlOrId || m.media.localUrl === urlOrId));
    if (all.length) setViewer({ items: all, index });
  };

  const toBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    stick.current = true;
    setNewBelow(0);
  };

  const onScroll = (e) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAtBottom(stick.current);
    if (stick.current) setNewBelow(0);
    if (el.scrollTop < 40 && more) {
      const h = el.scrollHeight;
      loadMore().then(() => requestAnimationFrame(() => { el.scrollTop = el.scrollHeight - h; }));
    }
  };

  const subtitle = (() => {
    if (typers.length) return chat.isGroup ? `${typers.map((t) => t.name).join(", ")} ${typers.length > 1 ? "are" : "is"} ${typers[0].state === "recording" ? "recording audio" : "typing"}…` : typers[0].state === "recording" ? "recording audio…" : "typing…";
    if (chat.isGroup) {
      if (chat.left) return "You're no longer in this group";
      const names = new Set((group?.participants || []).map((p) => p.name));
      for (const j of group?.members || []) if (!(group?.participants || []).some((p) => p.jid === j)) names.add(hub.chats[chat.network + "|" + j]?.name || j.split("@")[0]);
      return names.size ? [...names].slice(0, 10).join(", ") : "Tap for group info";
    }
    if (chat.isSelf) return "Notes and files here show on your other devices too";
    if (chat.presence?.online) return "online";
    if (chat.presence?.lastSeen) return fmtLastSeen(chat.presence.lastSeen);
    return chat.address || chat.id;
  })();

  const sendFiles = async (files, extra = {}, caption = "") => {
    let first = true;
    for (const f of files) {
      try {
        const up = await uploadFile(f, extra.name);
        await rpc("send", { key: chat.key, file: { ...up, ...extra }, replyToId: replyTo?.id, text: first ? caption : "" });
        setReplyTo(null);
        first = false;
      } catch (e) {
        flash(e.message, "error");
      }
    }
  };
  // Photos, videos and files open a preview first so you can add a caption.
  const pickFiles = (files) => files.length && setPendingFiles(files);

  const onDrop = (e) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) pickFiles([...e.dataTransfer.files]);
  };

  // Group messages by day
  const items = [];
  let lastDay = "";
  let prev = null;
  let dividerDone = false;
  for (const m of msgs) {
    if (unreadTs && !dividerDone && m.ts >= unreadTs && !m.fromMe) {
      dividerDone = true;
      items.push({ divider: true, id: "unread-divider", count: msgs.filter((x) => x.ts >= unreadTs && !x.fromMe).length });
      prev = null;
    }
    const d = fmtDay(m.ts);
    if (d !== lastDay) { items.push({ day: d, id: "d" + m.ts }); lastDay = d; prev = null; }
    const firstOfRun = !prev || prev.senderId !== m.senderId || m.ts - prev.ts > 5 * 60000;
    items.push({ m, firstOfRun });
    prev = m;
  }

  return (
    <section className={"chat net-" + chat.network} onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)} onDrop={onDrop}>
      <header className="chat-head" onClick={onInfo}>
        <button className="icon-btn back" onClick={(e) => { e.stopPropagation(); onBack(); }} title="Back"><Icon name="back" /></button>
        {sideHidden && <button className="icon-btn show-side" onClick={(e) => { e.stopPropagation(); onShowSide(); }} title="Show chat list (Ctrl+B)"><Icon name="panel" /></button>}
        <Avatar name={chat.name || chat.id} src={chat.avatar} size={40} group={chat.isGroup} />
        <div className="grow min0">
          <div className="name ellipsis">{chat.name || chat.id} <NetworkPill network={chat.network} account={isXmpp(chat.network) && xmppAccounts(hub).length > 1 ? accountLabel(hub, chat.network) : undefined} /></div>
          <div className={"sub ellipsis" + (typers.length ? " typing-text" : "")}>{subtitle}</div>
        </div>
        {!chat.isSelf && !chat.left && isXmpp(chat.network) && <>
          <button className="icon-btn" title={chat.isGroup ? "Group video call" : "Video call"} onClick={(e) => { e.stopPropagation(); rpc("callStart", { key: chat.key, video: true }).catch((x) => flash(x.message, "error")); }}><Icon name="video" /></button>
          <button className="icon-btn" title={chat.isGroup ? "Group voice call" : "Voice call"} onClick={(e) => { e.stopPropagation(); rpc("callStart", { key: chat.key, video: false }).catch((x) => flash(x.message, "error")); }}><Icon name="phone" /></button>
        </>}
        <button className={"icon-btn" + (searching ? " on" : "")} title="Search in this chat (Ctrl+F)" onClick={(e) => { e.stopPropagation(); setSearching((v) => !v); }}><Icon name="search" /></button>
        <button className="icon-btn" title="Photos, videos and files" onClick={(e) => { e.stopPropagation(); setGallery(true); }}><Icon name="gallery" /></button>
        <button className="icon-btn" title={chat.isGroup ? "Group info" : "Contact info"} onClick={(e) => { e.stopPropagation(); onInfo(); }}><Icon name="info" /></button>
      </header>
      {searching && <ChatSearch chatKey={chat.key} onGo={goTo} onClose={() => setSearching(false)} />}
      <div className="messages" ref={listRef} onScroll={onScroll}>
        <div className="enc-note"><Icon name="lock" /> {chat.network === "whatsapp" ? "Messages in this chat are end-to-end encrypted by WhatsApp." : chat.network === "gmessages" ? "Texts go through your phone. SMS isn't encrypted; RCS chats with a lock in Google Messages are." : chat.encrypt === false ? "Encryption is off for this chat." : "Messages are end-to-end encrypted with OMEMO when everyone in the chat supports it. Tap the chat name to check."}</div>
        {chat.notice && <div className="system-note">{chat.notice}</div>}
        {items.map((it) => it.divider ? <div key={it.id} id="unread-divider" className="unread-divider"><span>{it.count} unread message{it.count === 1 ? "" : "s"}</span></div> : it.day ? <div key={it.id} className="day"><span>{it.day}</span></div> : (
          <Bubble key={it.m.id} m={it.m} chat={chat} firstOfRun={it.firstOfRun} me={hub.accounts[chat.network]?.me}
            onReply={() => { setReplyTo(it.m); setEditing(null); composer.current?.focus(); }}
            onEdit={() => { setEditing(it.m); setReplyTo(null); }}
            onOpenImage={() => openViewer(it.m.id)} hl={highlight?.id === it.m.id} translateOn={!!hub.settings.translate?.enabled} flash={flash} participants={group?.participants?.length} people={group?.participants} onForward={() => onForward({ key: chat.key, msg: it.m })} linkPreviews={hub.settings.linkPreviews} myNick={group?.nick} />
        ))}
        {typers.length > 0 && <div className="bubble-row in"><div className="bubble typing-bubble"><span /><span /><span /></div></div>}
      </div>
      {!atBottom && <button className="jump-btn" onClick={toBottom} title="Jump to the latest message">{newBelow > 0 && <span className="unread">{newBelow}</span>}<Icon name="chevron" /></button>}
      {chat.request && !chat.isGroup && (
        <div className="request-bar">
          <div className="grow"><b>{chat.name || chat.id}</b> isn't in your contacts.</div>
          <button className="btn danger" onClick={async () => { await rpc("block", { key: chat.key, blocked: true }).catch((e) => flash(e.message, "error")); await rpc("setChatFlags", { key: chat.key, request: false }); }}>Block</button>
          <button className="btn primary" onClick={async () => { await rpc("newChat", { address: chat.id, name: chat.name }).catch((e) => flash(e.message, "error")); await rpc("setChatFlags", { key: chat.key, request: false }); }}>Add to contacts</button>
        </div>
      )}
      {chat.left ? (
        <div className="composer locked">You can't send messages to this group because you're no longer a member.</div>
      ) : chat.blocked ? (
        <div className="composer locked">You blocked this contact. Unblock them in contact info to send messages.</div>
      ) : (
        <Composer ref={composer} chat={chat} replyTo={replyTo} editing={editing} clearReply={() => setReplyTo(null)} clearEdit={() => setEditing(null)} sendFiles={sendFiles} pickFiles={pickFiles} flash={flash} enterToSend={hub.settings.enterToSend !== false} caps={hub.caps[chat.network]} participants={chat.isGroup ? group?.participants || [] : null} />
      )}
      {pendingFiles && <SendPreview files={pendingFiles} chatName={chat.name || chat.id} onCancel={() => setPendingFiles(null)} onSend={(caption) => { const f = pendingFiles; setPendingFiles(null); sendFiles(f, {}, caption); }} />}
      {dragOver && <div className="drop-hint">Drop to send</div>}
      {viewer && <MediaViewer items={viewer.items} start={viewer.index} onClose={() => setViewer(null)} onShow={(id) => { setViewer(null); setGallery(false); goTo(id); }} />}
      {gallery && <Gallery chat={chat} onClose={() => setGallery(false)} onOpen={(m) => openViewer(m.id)} onShow={(id) => { setGallery(false); goTo(id); }} />}
    </section>
  );
}

export function Bubble({ m, chat, me, firstOfRun, onReply, onEdit, onOpenImage, flash, participants, people, onForward, linkPreviews, myNick, hl, translateOn }) {
  const hub = useContext(HubCtx);
  const quick = hub?.settings?.quickReactions?.length ? hub.settings.quickReactions : EMOJI_QUICK;
  const [fullPicker, setFullPicker] = useState(false);
  const [hover, setHover] = useState(false);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [place, setPlace] = useState({ below: false, up: false });
  const rowRef = useRef(null);
  const mine = m.fromMe;

  // The reaction bar and the menu stay open until you pick something, click
  // elsewhere or press Esc (moving the mouse onto them used to close them).
  useEffect(() => {
    if (!picker && !menu) return;
    const down = (e) => { if (!rowRef.current?.contains(e.target)) { setPicker(false); setMenu(false); setFullPicker(false); setHover(false); } };
    const key = (e) => { if (e.key === "Escape") { setPicker(false); setMenu(false); setFullPicker(false); } };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [picker, menu]);

  const measure = () => {
    const row = rowRef.current?.getBoundingClientRect();
    const box = rowRef.current?.closest(".messages")?.getBoundingClientRect();
    if (!row || !box) return { below: false, up: false };
    return { below: row.top - box.top < 60, up: box.bottom - row.bottom < 240 };
  };
  const openPicker = () => { setPlace(measure()); setMenu(false); setFullPicker(false); setPicker((v) => !v); };
  const openMenu = () => { setPlace(measure()); setPicker(false); setMenu((v) => !v); };

  const react = (e) => { setPicker(false); setMenu(false); setFullPicker(false); noteUsed(e); rpc("react", { key: chat.key, msgId: m.id, emoji: e }).catch((err) => flash(err.message, "error")); };
  const del = async (everyone) => {
    setMenu(false);
    if (!confirm(everyone ? "Delete this message for everyone?" : "Delete this message for you? Others will still see it.")) return;
    await rpc(everyone ? "deleteForEveryone" : "deleteForMe", { key: chat.key, msgId: m.id }).catch((e) => flash(e.message, "error"));
  };

  if (m.call) {
    return (
      <div className={"bubble-row " + (mine ? "out" : "in")}>
        <div className={"bubble call-log" + (m.call.missed ? " missed" : "")}><Icon name={m.call.video ? "video" : "phone"} /> {m.text}<span className="meta">{fmtTime(m.ts)}</span></div>
      </div>
    );
  }

  if (m.deleted) {
    return (
      <div className={"bubble-row " + (mine ? "out" : "in")}>
        <div className="bubble deleted"><Icon name="ban" /> {mine ? "You deleted this message" : "This message was deleted"}<span className="meta">{fmtTime(m.ts)}</span></div>
      </div>
    );
  }

  const reactions = Object.entries(m.reactions || {});
  const isMe = (id) => id === "me" || (me && (id === me || String(id).split("/")[0] === String(me).split("/")[0]));
  const nameOf = (id) => {
    if (isMe(id)) return "You";
    const p = people?.find((x) => x.nick === id || x.jid === id || (x.jid && String(id).split("/")[0] === x.jid) || `${chat.id}/${x.nick}` === id);
    if (p) return p.name || p.nick;
    if (!chat.isGroup) return chat.name || id;
    return String(id).split("/").pop().split("@")[0];
  };
  const big = !m.media && !m.replyTo && !m.contact && !m.geo && !m.forwarded ? bigEmojiCount(m.text) : 0;
  return (
    <div ref={rowRef} id={"m-" + m.id} className={"bubble-row " + (mine ? "out" : "in") + (firstOfRun ? " first" : "") + (hl ? " hl" : "")} onMouseEnter={() => setHover(true)} onMouseLeave={() => { if (!picker && !menu) setHover(false); }}>
      <div className={"bubble" + (big ? " big-emoji n" + big : "") + (m.media && !m.text ? (["image", "video", "sticker"].includes(m.media.kind) ? " media-only" : " media-bare") : "") + (m.status === "failed" ? " failed" : "")} onDoubleClick={onReply} onContextMenu={(e) => { if (window.getSelection()?.toString()) return; e.preventDefault(); openMenu(); }}>
        {chat.isGroup && !mine && firstOfRun && <div className="sender" style={{ color: colorFor(m.senderId) }}>{m.senderName}</div>}
        {m.forwarded && <div className="forwarded"><Icon name="forward" /> Forwarded</div>}
        {m.replyTo && <div className="quote" onClick={() => document.getElementById("m-" + m.replyTo.targetId)?.scrollIntoView({ behavior: "smooth", block: "center" })}><b>{m.replyTo.senderName || "Reply"}</b><div className="ellipsis2">{m.replyTo.text || "…"}</div></div>}
        {m.media && <Media m={m} chat={chat} onOpenImage={onOpenImage} flash={flash} />}
        {m.geo ? <a className="geo" href={geoLink(m.geo)} target="_blank" rel="noreferrer noopener">📍 Shared location · open map</a>
          : m.contact ? <ContactCard c={m.contact} flash={flash} />
          : m.text && <div className={"text" + (m.mentionsMe ? " mentioned" : "")}>{richText(m.text, myNick)}</div>}
        {m.translation && !m.deleted && <div className="translation"><span className="muted small">Translated{m.translation.from ? ` from ${m.translation.from}` : ""}</span><div>{m.translation.text}</div></div>}
        {linkPreviews && m.text && !m.media && <LinkPreview text={m.text} />}
        <span className="meta" title={m.queued ? "Waiting for a connection. It sends by itself when you're back online." : undefined}>
          {m.encrypted === false && isXmpp(m.network) && !m.history && <span title="Not end-to-end encrypted" className="unlock">⚠</span>}
          {m.starred && <span title="Starred">★</span>}
          {m.edited && <span className="edited">edited</span>}
          {fmtTime(m.ts)}
          {mine && <Ticks status={m.status} />}
        </span>
        {m.status === "failed" && <div className="fail-row">Not sent{m.error ? `: ${m.error}` : ""}. <button className="link" onClick={() => rpc("retry", { key: chat.key, msgId: m.id }).catch((e) => flash(e.message, "error"))}>Retry</button></div>}
        {reactions.length > 0 && (
          <div className="reactions">
            {reactions.map(([e, who]) => <button key={e} className={who.some(isMe) ? "mine" : ""} title={`${e} ${who.map(nameOf).join(", ")}${who.some(isMe) ? " (click to take yours back)" : " (click to add yours)"}`} onClick={() => react(e)}>{e}{who.length > 1 ? <small>{who.length}</small> : null}</button>)}
          </div>
        )}
        {(hover || picker || menu) && (
          <div className="hover-tools">
            <button className={"tool" + (picker ? " on" : "")} onClick={openPicker} title="React">🙂</button>
            <button className={"tool" + (menu ? " on" : "")} onClick={openMenu} title="More"><Icon name="chevron" /></button>
          </div>
        )}
        {picker && (
          <div className={"emoji-bar" + (place.below ? " below" : "")}>
            {quick.map((e) => <button key={e} onClick={() => react(e)} title={`React ${e}`}>{e}</button>)}
            <button className="more" title="React with any emoji" aria-label="React with any emoji" onClick={() => {
              // Open it where it fits on screen: above the message if there's room, otherwise below.
              const b = rowRef.current?.querySelector(".bubble")?.getBoundingClientRect();
              if (b) {
                const H = 380, W = 360;
                const top = b.top - H - 8 >= 8 ? b.top - H - 8 : Math.min(b.bottom + 8, window.innerHeight - H - 8);
                const left = mine ? Math.max(8, b.right - W) : Math.min(b.left, window.innerWidth - W - 8);
                setFullPicker({ top: Math.max(8, top), left });
              } else setFullPicker((v) => !v);
            }}>+</button>
          </div>
        )}
        {picker && fullPicker && (
          <div className="react-picker" style={typeof fullPicker === "object" ? { position: "fixed", top: fullPicker.top, left: fullPicker.left, right: "auto" } : undefined}>
            <PickerSlot autoFocus emojiStyle={hub?.settings?.emojiStyle} onPick={(e) => react(e)} />
          </div>
        )}
        {menu && (
          <div className={"menu bubble-menu" + (place.up ? " up" : "")}>
            <button onClick={() => { setMenu(false); onReply(); }}>Reply</button>
            {m.text && <button onClick={() => { setMenu(false); navigator.clipboard?.writeText(m.text); flash("Copied"); }}>Copy</button>}
            <button onClick={() => { setMenu(false); onForward(); }}>Forward</button>
            {m.text && !m.contact && translateOn && <button onClick={() => { setMenu(false); rpc("translate", { key: chat.key, msgId: m.id }).catch((e) => flash(e.message, "error")); }}>Translate</button>}
            {m.media?.localUrl && (m.media.kind === "sticker" || m.media.kind === "image") && <button onClick={() => { setMenu(false); rpc("saveSticker", { key: chat.key, msgId: m.id }).then(() => flash(m.media.mime === "image/gif" || /\.gif$/i.test(m.media.name || "") ? "Kept in your GIFs" : "Kept in your stickers")).catch((e) => flash(e.message, "error")); }}>{m.media.mime === "image/gif" || /\.gif$/i.test(m.media.name || "") ? "Keep GIF" : m.media.kind === "sticker" ? "Keep sticker" : "Make it a sticker"}</button>}
            <button onClick={() => { setMenu(false); rpc("star", { key: chat.key, msgId: m.id, starred: !m.starred }).catch((e) => flash(e.message, "error")); }}>{m.starred ? "Unstar" : "Star"}</button>
            {mine && m.text && !m.media && !m.contact && chat.network !== "gmessages" && <button onClick={() => { setMenu(false); onEdit(); }}>Edit</button>}
            {mine && <button onClick={() => { setMenu(false); setShowInfo(true); }}>Message info</button>}
            <button onClick={() => del(false)}>Delete for me</button>
            {mine && m.status !== "failed" && m.status !== "pending" && <button className="danger" onClick={() => del(true)}>{chat.network === "gmessages" ? "Delete from my phone too" : "Delete for everyone"}</button>}
          </div>
        )}
      </div>
      {showInfo && (
        <Modal title="Message info" onClose={() => setShowInfo(false)}>
          <p><Ticks status={m.status} /> {({ pending: "Waiting to send", sent: "Sent to the server", delivered: "Delivered", read: "Read", failed: "Not sent" })[m.status] || m.status}</p>
          {chat.isGroup && <p>Read by {m.readBy?.length || 0}{participants ? ` of ${Math.max(participants - 1, 0)}` : ""}: {(m.readBy || []).map((r) => String(r).split("/").pop()).join(", ") || "nobody yet"}</p>}
          <p>{m.encrypted ? "🔒 End-to-end encrypted (OMEMO)" : "Not end-to-end encrypted"}</p>
          <p className="muted small">Sent {new Date(m.ts).toLocaleString()}</p>
        </Modal>
      )}
    </div>
  );
}

export function Media({ m, chat, onOpenImage, flash }) {
  const md = m.media;
  const [busy, setBusy] = useState(false);
  const get = async () => {
    setBusy(true);
    try { await rpc("download", { chatKey: chat.key, msgId: m.id }); } catch (e) { flash(e.message, "error"); } finally { setBusy(false); }
  };
  const url = md.localUrl;
  if (md.kind === "image" || md.kind === "sticker") {
    return url ? <img className={"media-img" + (md.kind === "sticker" ? " sticker" : "")} src={url} alt={md.name || ""} onClick={() => onOpenImage(url)} />
      : <button className="media-placeholder" onClick={get} disabled={busy}><Icon name="image" /> {busy ? "Downloading…" : `Photo${md.size ? " · " + fmtSize(md.size) : ""} · tap to download`}</button>;
  }
  if (md.kind === "video") {
    return url ? <video className="media-img" src={url} controls preload="metadata" />
      : <button className="media-placeholder" onClick={get} disabled={busy}><Icon name="video" /> {busy ? "Downloading…" : `Video${md.size ? " · " + fmtSize(md.size) : ""} · tap to download`}</button>;
  }
  if (md.kind === "voice" || md.kind === "audio") {
    return url ? <VoicePlayer url={url} duration={md.duration} voice={md.kind === "voice"} />
      : <button className="media-placeholder" onClick={get} disabled={busy}><Icon name="mic" /> {busy ? "Downloading…" : md.kind === "voice" ? "Voice message · tap to load" : "Audio · tap to load"}</button>;
  }
  return (
    <div className="file-card">
      <Icon name="file" />
      <div className="grow min0"><div className="ellipsis">{md.name || "File"}</div><div className="muted small">{md.size ? fmtSize(md.size) : md.mime}</div></div>
      {url ? <a className="icon-btn" href={url + "?dl=" + encodeURIComponent(md.name || "file")} title="Save"><Icon name="download" /></a>
        : <button className="icon-btn" onClick={get} disabled={busy} title="Download"><Icon name="download" /></button>}
    </div>
  );
}

export function VoicePlayer({ url, duration, voice }) {
  const a = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [d, setD] = useState(duration || 0);
  const [rate, setRate] = useState(1);
  return (
    <div className="voice">
      <audio ref={a} src={url} preload="metadata" onLoadedMetadata={(e) => isFinite(e.target.duration) && setD(e.target.duration)} onTimeUpdate={(e) => setT(e.target.currentTime)} onEnded={() => { setPlaying(false); setT(0); }} />
      <button className="play" onClick={() => { if (playing) { a.current.pause(); setPlaying(false); } else { a.current.play(); setPlaying(true); } }}>{playing ? "❚❚" : "▶"}</button>
      <input type="range" min="0" max={d || 1} step="0.05" value={t} onChange={(e) => { a.current.currentTime = Number(e.target.value); setT(Number(e.target.value)); }} />
      <span className="muted small">{fmtDuration(playing || t ? t : d)}</span>
      {voice && <button className="rate" onClick={() => { const r = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1; setRate(r); a.current.playbackRate = r; }}>{rate}×</button>}
    </div>
  );
}

export const Composer = forwardRef(function Composer({ chat, replyTo, editing, clearReply, clearEdit, sendFiles, pickFiles, flash, enterToSend, caps, participants }, ref) {
  const hub = useContext(HubCtx);
  const st = hub?.settings || {};
  const [suggest, setSuggest] = useState(null); // { query, start, items, index }
  const [codes, setCodes] = useState(null); // :shortcode: list { start, caret, items, index }
  const [wordEmoji, setWordEmoji] = useState(null); // Gboard-style emoji for the word just typed { end, items }
  const [text, setText] = useState(() => chat.draft || "");
  const [emoji, setEmoji] = useState(false);
  const [attach, setAttach] = useState(false);
  const [pickContact, setPickContact] = useState(false);
  const [rec, setRec] = useState(null); // { started, recorder, chunks, stream }
  const [recTime, setRecTime] = useState(0);
  const fileRef = useRef(null);
  const typingTimer = useRef(null);
  const typingState = useRef("active");
  const inner = useRef(null);
  useEffect(() => { if (ref) ref.current = inner.current; }, [ref]);

  useEffect(() => { if (editing) { setText(editing.text); inner.current?.focus(); } }, [editing]);
  // Drafts are kept per chat by the app core, so they survive a restart.
  useEffect(() => {
    if (editing) return;
    const t = setTimeout(() => { if ((chat.draft || "") !== text) rpc("setDraft", { key: chat.key, text }).catch(() => {}); }, 400);
    return () => clearTimeout(t);
  }, [text, chat.key, editing]); // eslint-disable-line
  useEffect(() => () => { clearTimeout(typingTimer.current); if (typingState.current === "composing") rpc("typing", { key: chat.key, state: "paused" }).catch(() => {}); }, [chat.key]);

  const setTyping = (state) => {
    if (typingState.current === state) return;
    typingState.current = state;
    rpc("typing", { key: chat.key, state }).catch(() => {});
  };

  const updateEmojiHints = (value, caret) => {
    const sc = shortcodeAt(value, caret);
    const items = sc ? searchEmoji(sc.query, st.emojiStyle, 8) : [];
    setCodes(items.length ? { start: sc.start, caret, items, index: 0 } : null);
    if (st.emojiSuggest === false || sc) return setWordEmoji(null);
    const w = value.slice(0, caret).match(/([A-Za-z]{3,})(\s?)$/);
    const list = w ? suggestFor(w[1], st.emojiStyle) : [];
    setWordEmoji(list.length ? { end: caret, items: list } : null);
  };
  const pickCode = (x) => {
    const ta = inner.current;
    const e = toned(x.e);
    const next = text.slice(0, codes.start) + e + " " + text.slice(codes.caret);
    noteUsed(e);
    setText(next); setCodes(null);
    requestAnimationFrame(() => { ta.focus(); const pos = codes.start + e.length + 1; ta.setSelectionRange(pos, pos); autoGrow(ta); });
  };
  // Put text where the cursor is (not at the end), like every keyboard does.
  const insertAtCaret = (str) => {
    const ta = inner.current;
    const a = ta ? ta.selectionStart : text.length, b = ta ? ta.selectionEnd : text.length;
    const next = text.slice(0, a) + str + text.slice(b);
    setText(next);
    requestAnimationFrame(() => { if (!ta) return; ta.focus(); ta.setSelectionRange(a + str.length, a + str.length); autoGrow(ta); });
  };
  const pickWordEmoji = (x) => {
    const e = toned(x.e);
    const ta = inner.current;
    const pos = wordEmoji.end;
    const sp = text[pos - 1] === " " ? "" : " ";
    const next = text.slice(0, pos) + sp + e + " " + text.slice(pos);
    noteUsed(e);
    setText(next); setWordEmoji(null);
    requestAnimationFrame(() => { ta?.focus(); const p2 = pos + sp.length + e.length + 1; ta?.setSelectionRange(p2, p2); });
  };
  useEffect(() => { const t = setTimeout(loadEmoji, 1500); return () => clearTimeout(t); }, []); // for :codes: and word hints
  useEffect(() => {
    // Ctrl+E opens the emoji panel from the message box.
    const k = (e) => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "e" && document.activeElement === inner.current) { e.preventDefault(); setEmoji((v) => !v); } };
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, []);

  const updateSuggest = (value, caret) => {
    updateEmojiHints(value, caret);
    if (!participants?.length) return setSuggest(null);
    const before = value.slice(0, caret);
    const mm = before.match(/(^|\s)@([\w.\-]*)$/);
    if (!mm) return setSuggest(null);
    const q = mm[2].toLowerCase();
    const items = participants.filter((p) => p.name !== "You" && (p.nick.toLowerCase().includes(q) || (p.name || "").toLowerCase().includes(q))).slice(0, 6);
    setSuggest(items.length ? { start: caret - mm[2].length - 1, caret, items, index: 0 } : null);
  };
  const pickMention = (p) => {
    const ta = inner.current;
    const nick = p.nick.replace(/\s+/g, "_");
    const next = text.slice(0, suggest.start) + "@" + nick + " " + text.slice(suggest.caret);
    setText(next);
    setSuggest(null);
    requestAnimationFrame(() => { ta.focus(); const pos = suggest.start + nick.length + 2; ta.setSelectionRange(pos, pos); });
  };

  const onChange = (e) => {
    // :) and friends become emoji when you type a space after them (Settings → Chats).
    const conv = st.emoticons !== false && e.nativeEvent?.inputType === "insertText" ? convertEmoticon(e.target.value, e.target.selectionStart) : null;
    if (conv) {
      const ta = e.target;
      setText(conv.value);
      requestAnimationFrame(() => ta.setSelectionRange(conv.caret, conv.caret));
      updateSuggest(conv.value, conv.caret);
    } else {
      setText(e.target.value);
      updateSuggest(e.target.value, e.target.selectionStart);
    }
    autoGrow(e.target);
    if (editing) return;
    setTyping(e.target.value ? "composing" : "active");
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setTyping("paused"), 5000);
  };

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setCodes(null); setWordEmoji(null);
    noteUsedInText(t);
    try {
      if (editing) {
        await rpc("edit", { key: chat.key, msgId: editing.id, text: t });
        clearEdit();
      } else {
        setTyping("active");
        // Turn @nick into proper mentions so other apps can highlight them too.
        const mentions = [];
        if (participants?.length) {
          const chars = [...t];
          const str = chars.join("");
          for (const p of participants) {
            const tag = "@" + p.nick.replace(/\s+/g, "_");
            let i = str.indexOf(tag);
            while (i >= 0) {
              const begin = [...str.slice(0, i)].length;
              mentions.push({ target: p.jid || `${chat.id}/${p.nick}`, begin, end: begin + [...tag].length });
              i = str.indexOf(tag, i + tag.length);
            }
          }
        }
        rpc("send", { key: chat.key, text: t, replyToId: replyTo?.id, mentions }).catch((e) => flash(e.message, "error"));
        clearReply();
      }
      setText("");
      rpc("setDraft", { key: chat.key, text: "" }).catch(() => {});
      if (inner.current) inner.current.style.height = "";
    } catch (e) {
      flash(e.message, "error");
    }
  };

  const onKey = (e) => {
    if (codes) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setCodes((c) => ({ ...c, index: (c.index + (e.key === "ArrowDown" ? 1 : c.items.length - 1)) % c.items.length })); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickCode(codes.items[codes.index]); return; }
      if (e.key === "Escape") { setCodes(null); return; }
    }
    if (suggest) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setSuggest((s2) => ({ ...s2, index: (s2.index + (e.key === "ArrowDown" ? 1 : s2.items.length - 1)) % s2.items.length })); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickMention(suggest.items[suggest.index]); return; }
      if (e.key === "Escape") { setSuggest(null); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && enterToSend) { e.preventDefault(); send(); }
    if (e.key === "Escape") { if (editing) { clearEdit(); setText(""); } else clearReply(); }
    if (e.key === "ArrowUp" && !text && !editing) e.currentTarget.dispatchEvent(new CustomEvent("edit-last", { bubbles: true }));
  };

  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); pickFiles(files); }
  };

  const startRec = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const types = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm;codecs=opus"];
      const mimeType = types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 48000 } : undefined);
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.start(250);
      const started = Date.now();
      setRec({ started, recorder, chunks, stream, mimeType: recorder.mimeType || mimeType });
      setRecTime(0);
      setTyping("recording");
    } catch (e) {
      flash("Microphone not available: " + e.message, "error");
    }
  };
  useEffect(() => {
    if (!rec) return;
    const t = setInterval(() => setRecTime((Date.now() - rec.started) / 1000), 200);
    return () => clearInterval(t);
  }, [rec]);
  const stopRec = (sendIt) => {
    if (!rec) return;
    const { recorder, chunks, stream, started, mimeType } = rec;
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      setTyping("active");
      const seconds = Math.round((Date.now() - started) / 1000);
      if (!sendIt || seconds < 1) return;
      const base = (mimeType || "audio/webm").split(";")[0];
      const ext = { "audio/mp4": "m4a", "audio/ogg": "oga", "audio/webm": "weba" }[base] || "m4a";
      const blob = new Blob(chunks, { type: base });
      sendFiles([new File([blob], `voice-${Date.now()}.${ext}`, { type: base })], { kind: "voice", duration: seconds });
    };
    recorder.stop();
    setRec(null);
  };

  if (rec) {
    return (
      <div className="composer recording">
        <button className="icon-btn danger" onClick={() => stopRec(false)} title="Cancel"><Icon name="trash" /></button>
        <span className="rec-dot" /> <span className="grow">{fmtDuration(recTime)}</span>
        <button className="send-btn" onClick={() => stopRec(true)} title="Send voice message"><Icon name="send" /></button>
      </div>
    );
  }

  return (
    <div className="composer-wrap">
      {(replyTo || editing) && (
        <div className="reply-bar">
          <div className="quote grow"><b>{editing ? "Edit message" : replyTo.fromMe ? "You" : replyTo.senderName}</b><div className="ellipsis">{(editing || replyTo).text || (replyTo?.media ? "📎 " + (replyTo.media.name || replyTo.media.kind) : "")}</div></div>
          <button className="icon-btn" onClick={() => { if (editing) { clearEdit(); setText(""); } else clearReply(); }} title="Cancel"><Icon name="close" /></button>
        </div>
      )}
      <div className="composer">
        <div className="menu-wrap">
          <button className="icon-btn emoji-toggle" onClick={() => setEmoji((v) => !v)} title="Emoji, stickers and GIFs">🙂</button>
          {emoji && <EmojiPanel chat={chat} flash={flash} onEmoji={insertAtCaret} onClose={() => setEmoji(false)} />}
        </div>
        {!editing && (
          <div className="menu-wrap">
            <button className="icon-btn" onClick={() => setAttach((v) => !v)} title="Attach"><Icon name="attach" /></button>
            {attach && (
              <div className="menu up-menu" onMouseLeave={() => setAttach(false)}>
                <button onClick={() => { setAttach(false); fileRef.current.click(); }} disabled={caps?.upload === false} title={caps?.upload === false ? "Your server doesn't support file sharing" : undefined}><Icon name="image" /> Photos, videos or files</button>
                <button onClick={() => { setAttach(false); setPickContact(true); }}><Icon name="person-add" /> Contact</button>
              </div>
            )}
          </div>
        )}
        {pickContact && <ShareContact chat={chat} onClose={() => setPickContact(false)} flash={flash} />}
        <input type="file" multiple hidden ref={fileRef} onChange={(e) => { pickFiles([...e.target.files]); e.target.value = ""; }} />
        {codes && (
          <div className="mention-list emoji-codes" role="listbox" aria-label="Emoji">
            {codes.items.map((x, i) => <button key={x.e} role="option" aria-selected={i === codes.index} className={i === codes.index ? "on" : ""} onMouseDown={(e) => { e.preventDefault(); pickCode(x); }}><span className="code-e">{toned(x.e)}</span> <span>{shortcodeOf(x)}</span></button>)}
          </div>
        )}
        {!codes && !suggest && wordEmoji && (
          <div className="word-emoji" aria-label="Emoji for this word">
            {wordEmoji.items.map((x) => <button key={x.e} title={x.name} onMouseDown={(e) => { e.preventDefault(); pickWordEmoji(x); }}>{toned(x.e)}</button>)}
            <button className="x" title="Hide" onMouseDown={(e) => { e.preventDefault(); setWordEmoji(null); }}>×</button>
          </div>
        )}
        {suggest && (
          <div className="mention-list">
            {suggest.items.map((p, i) => <button key={p.nick} className={i === suggest.index ? "on" : ""} onMouseDown={(e) => { e.preventDefault(); pickMention(p); }}><Avatar name={p.name} size={26} /> <span>{p.name}</span> <span className="muted small">@{p.nick}</span></button>)}
          </div>
        )}
        <textarea ref={inner} rows={1} placeholder="Type a message" onBlur={() => setTimeout(() => { setCodes(null); }, 150)} value={text} onChange={onChange} onKeyDown={onKey} onPaste={onPaste} />
        {text.trim() || editing ? (
          <button className="send-btn" onClick={send} title={editing ? "Save edit" : "Send"}><Icon name={editing ? "check" : "send"} /></button>
        ) : (
          <button className="send-btn" onClick={startRec} title="Record a voice message"><Icon name="mic" /></button>
        )}
      </div>
    </div>
  );
});

export function InfoPanel({ hub, chat, onClose, flash, onDeleted }) {
  const [info, setInfo] = useState(null);
  const [name, setName] = useState(chat.name || "");
  const [adding, setAdding] = useState(false);
  const reload = useCallback(() => rpc("chatInfo", { key: chat.key }).then(setInfo).catch((e) => flash(e.message, "error")), [chat.key, flash]);
  useEffect(() => { reload(); }, [reload]);
  const group = hub.roomInfo[chat.key] || info?.group;
  const enc = info?.encryption;
  const flag = (f, v) => rpc("setChatFlags", { key: chat.key, [f]: v }).catch((e) => flash(e.message, "error"));

  return (
    <aside className="info-panel">
      <header className="chat-head"><button className="icon-btn" onClick={onClose}><Icon name="close" /></button><div className="name">{chat.isGroup ? "Group info" : "Contact info"}</div></header>
      <div className="info-body">
        <div className="info-top">
          <Avatar name={chat.name || chat.id} src={chat.avatar} size={96} group={chat.isGroup} />
          <input className="name-edit" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== chat.name && name.trim() && (chat.isGroup ? rpc("setGroupSubject", { key: chat.key, subject: name }) : rpc("renameContact", { key: chat.key, name })).catch((e) => flash(e.message, "error"))} />
          <div className="muted">{chat.isGroup ? `Group · ${Math.max(group?.members?.length || 0, group?.participants?.length || 0)} members` : chat.address || chat.id}</div>
          {!chat.isGroup && chat.presence?.status && <div className="about">“{chat.presence.status}”</div>}
          {chat.isGroup && group?.subject && <div className="about">{group.subject}</div>}
          <div className="muted small"><NetworkBadge network={chat.network} small /> {netName(chat.network)}{isXmpp(chat.network) && xmppAccounts(hub).length > 1 ? " · " + accountLabel(hub, chat.network) : ""}</div>
        </div>

        {chat.isGroup && group && (
          <section>
            <h4>{group.members?.length || group.participants.length} members</h4>
            {!chat.left && isXmpp(chat.network) && <button className="list-btn" onClick={() => setAdding(true)}><Icon name="person-add" /> Add members</button>}
            {(group.participants || []).map((p) => (
              <div key={p.nick} className="member-row">
                <Avatar name={p.name} size={34} online />
                <div className="grow min0"><div className="ellipsis">{p.name}</div><div className="muted small ellipsis">{p.jid || p.nick}</div></div>
                {(p.affiliation === "owner" || p.affiliation === "admin") && <span className="pill">Admin</span>}
                {group.affiliation === "owner" && p.jid && p.name !== "You" && <button className="link small" onClick={() => rpc("setGroupRole", { key: chat.key, member: p.jid, role: p.affiliation === "admin" ? "member" : "admin" }).catch((e) => flash(e.message, "error"))}>{p.affiliation === "admin" ? "Remove admin" : "Make admin"}</button>}
                {group.affiliation === "owner" && p.jid && p.name !== "You" && <button className="link small" onClick={() => confirm(`Remove ${p.name}?`) && rpc("removeFromGroup", { key: chat.key, member: p.jid }).catch((e) => flash(e.message, "error"))}>Remove</button>}
              </div>
            ))}
            {(group.members || []).filter((j) => !(group.participants || []).some((p) => p.jid === j)).map((j) => (
              <div key={j} className="member-row"><Avatar name={hub.chats[chat.network + "|" + j]?.name || j} src={hub.chats[chat.network + "|" + j]?.avatar} size={34} /><div className="grow min0"><div className="ellipsis">{hub.chats[chat.network + "|" + j]?.name || j}</div><div className="muted small ellipsis">{j}</div></div><span className="muted small">offline</span></div>
            ))}
            {!group.encryptable && <p className="muted small">This group shows nicknames only, so it can't be end-to-end encrypted. Groups you create here can.</p>}
          </section>
        )}

        <section>
          <h4><Icon name="lock" /> Encryption</h4>
          {enc?.managed ? <p className="muted small">{enc.note}</p> : enc ? (
            <>
              <label className="toggle"><input type="checkbox" checked={chat.encrypt !== false} onChange={(e) => flag("encrypt", e.target.checked ? null : false)} /> End-to-end encrypt (OMEMO)</label>
              <p className="muted small">{enc.available ? "Everyone here supports OMEMO, so messages are encrypted on your device and only their devices can read them." : chat.isGroup ? "Not everyone in this group can be encrypted to, so messages go without end-to-end encryption." : "This contact's app doesn't support OMEMO yet, so messages go without end-to-end encryption."}</p>
              {enc.devices?.length > 0 && <p className="small">Compare these codes with what their app shows to verify:</p>}
              {(enc.devices || []).map((d) => (
                <div key={d.jid + d.deviceId} className="fp-row">
                  <div className="grow min0"><code className="fp">{d.fingerprint || "(key not seen yet)"}</code>{d.version && <div className="muted small">{d.version}</div>}</div>
                  <select value={d.trust} onChange={async (e) => { await rpc("setTrust", { key: chat.key, jid: d.jid, deviceId: d.deviceId, trust: e.target.value }); reload(); }}>
                    <option value="unverified">Not verified</option>
                    <option value="verified">Verified</option>
                    <option value="untrusted">Don't trust</option>
                  </select>
                </div>
              ))}
              {enc.ownFingerprint && <p className="muted small">Your code on this computer:<br /><code className="fp">{enc.ownFingerprint}</code></p>}
            </>
          ) : <p className="muted small">Checking…</p>}
        </section>

        {info?.media?.length > 0 && (
          <section>
            <h4>Media, links and docs</h4>
            <div className="media-grid">
              {info.media.filter((m) => m.media.localUrl && m.media.kind === "image").slice(-12).map((m) => <img key={m.id} src={m.media.localUrl} alt="" />)}
            </div>
            <div className="muted small">{info.media.length} {info.media.length === 1 ? "file" : "files"}</div>
          </section>
        )}

        <section className="actions">
          <label className="form">Notifications<select value={isMuted(chat) ? (chat.muted === true ? "always" : "until") : "on"} onChange={(e) => { const v = e.target.value; flag("muted", v === "on" ? null : v === "8h" ? Date.now() + 8 * 3600e3 : v === "1w" ? Date.now() + 7 * 864e5 : true); }}>
            <option value="on">On</option><option value="8h">Mute for 8 hours</option><option value="1w">Mute for 1 week</option><option value="always">Mute always</option>
            {isMuted(chat) && chat.muted !== true && <option value="until">Muted until {new Date(chat.muted).toLocaleString()}</option>}
          </select></label>
          {hub.settings.translate?.enabled && <label className="toggle"><input type="checkbox" checked={!!chat.autoTranslate} onChange={(e) => flag("autoTranslate", e.target.checked || null)} /> Translate new messages in this chat</label>}
          <label className="toggle"><input type="checkbox" checked={!!chat.pinned} onChange={(e) => flag("pinned", e.target.checked)} /> Pin to top</label>
          <label className="toggle"><input type="checkbox" checked={!!chat.archived} onChange={(e) => flag("archived", e.target.checked)} /> Archive</label>
          {!chat.isGroup && !chat.isSelf && isXmpp(chat.network) && <button className="list-btn danger" onClick={() => rpc("block", { key: chat.key, blocked: !chat.blocked }).catch((e) => flash(e.message, "error"))}><Icon name="ban" /> {chat.blocked ? "Unblock" : "Block"} {chat.name || chat.id}</button>}
          <button className="list-btn" onClick={async () => { const r = await rpc("exportChat", { key: chat.key }); const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([r.text], { type: "text/plain" })); a.download = r.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }}><Icon name="download" /> Export chat</button>
          <button className="list-btn danger" onClick={() => confirm("Clear all messages in this chat on this computer?") && rpc("clearChat", { key: chat.key })}><Icon name="trash" /> Clear chat</button>
          {chat.isGroup && !chat.left && isXmpp(chat.network) && <button className="list-btn danger" onClick={() => confirm("Leave this group?") && rpc("leaveGroup", { key: chat.key }).catch((e) => flash(e.message, "error"))}><Icon name="exit" /> Exit group</button>}
          <button className="list-btn danger" onClick={async () => { if (confirm("Delete this chat from this computer?")) { await rpc("deleteChat", { key: chat.key }); onDeleted(); } }}><Icon name="trash" /> Delete chat</button>
        </section>
      </div>
      {adding && <PickContacts hub={hub} title="Add members" exclude={new Set([...(group?.members || []), ...(group?.participants || []).map((p) => p.jid)])} onClose={() => setAdding(false)} onPick={async (ids) => { setAdding(false); await rpc("inviteToGroup", { key: chat.key, members: ids }).catch((e) => flash(e.message, "error")); }} />}
    </aside>
  );
}

// ---------------------------------------------------------------- modals

export function ChatSearch({ chatKey, onGo, onClose }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState([]);
  const [i, setI] = useState(0);
  useEffect(() => {
    if (!q.trim()) { setHits([]); return; }
    const t = setTimeout(() => rpc("search", { q, key: chatKey }).then((r) => { setHits(r); setI(0); if (r[0]) onGo(r[0].message.id); }).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q, chatKey]); // eslint-disable-line
  const step = (d) => { if (!hits.length) return; const n = (i + d + hits.length) % hits.length; setI(n); onGo(hits[n].message.id); };
  return (
    <div className="chat-search">
      <Icon name="search" />
      <input autoFocus placeholder="Search this chat" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") step(e.shiftKey ? -1 : 1); if (e.key === "Escape") onClose(); }} />
      <span className="muted small">{q.trim() ? (hits.length ? `${i + 1} of ${hits.length}` : "No matches") : ""}</span>
      <button className="icon-btn" title="Older match (Enter)" disabled={!hits.length} onClick={() => step(1)}><Icon name="up" /></button>
      <button className="icon-btn" title="Newer match (Shift+Enter)" disabled={!hits.length} onClick={() => step(-1)}><Icon name="chevron" /></button>
      <button className="icon-btn" title="Close search" onClick={onClose}><Icon name="close" /></button>
    </div>
  );
}

export function Gallery({ chat, onClose, onOpen, onShow }) {
  const [items, setItems] = useState(null);
  const [tab, setTab] = useState("media");
  useEffect(() => { rpc("chatMedia", { key: chat.key }).then(setItems).catch(() => setItems([])); }, [chat.key]);
  const media = (items || []).filter((m) => ["image", "video", "sticker"].includes(m.media.kind)).reverse();
  const files = (items || []).filter((m) => !["image", "video", "sticker"].includes(m.media.kind)).reverse();
  return (
    <Modal title={`Media in ${chat.name || chat.id}`} onClose={onClose} wide>
      <div className="seg"><button className={tab === "media" ? "on" : ""} onClick={() => setTab("media")}>Photos and videos ({media.length})</button><button className={tab === "files" ? "on" : ""} onClick={() => setTab("files")}>Files and voice ({files.length})</button></div>
      {items === null ? <p className="muted">Loading…</p> : tab === "media" ? (
        media.length ? <div className="gallery-grid">{media.map((m) => (
          <button key={m.id} className="g-item" onClick={() => m.media.localUrl ? onOpen(m) : onShow(m.id)} title={fmtTime(m.ts, true)}>
            {m.media.localUrl ? (m.media.kind === "video" ? <video src={m.media.localUrl} muted preload="metadata" /> : <img src={m.media.localUrl} alt="" loading="lazy" />) : <span className="muted small"><Icon name={m.media.kind === "video" ? "video" : "image"} /> not downloaded</span>}
            {m.media.kind === "video" && <span className="g-badge"><Icon name="video" /></span>}
          </button>
        ))}</div> : <p className="muted">No photos or videos in this chat yet.</p>
      ) : (
        files.length ? <div className="pick-list tall">{files.map((m) => (
          <button key={m.id} className="member-row clickable" onClick={() => onShow(m.id)}>
            <Icon name={m.media.kind === "voice" || m.media.kind === "audio" ? "mic" : "file"} />
            <div className="grow min0"><div className="ellipsis">{m.media.name || (m.media.kind === "voice" ? "Voice message" : "File")}</div><div className="muted small">{m.fromMe ? "You" : m.senderName} · {fmtTime(m.ts, true)}</div></div>
            {m.media.localUrl && <a className="btn" href={m.media.localUrl + "?dl=" + encodeURIComponent(m.media.name || "file")} onClick={(e) => e.stopPropagation()}>Save</a>}
          </button>
        ))}</div> : <p className="muted">No files in this chat yet.</p>
      )}
    </Modal>
  );
}

export function MediaViewer({ items, start, onClose, onShow }) {
  const [i, setI] = useState(start);
  const m = items[i];
  useEffect(() => {
    const k = (e) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") setI((x) => Math.max(0, x - 1));
      else if (e.key === "ArrowRight") setI((x) => Math.min(items.length - 1, x + 1));
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [items.length, onClose]);
  if (!m) return null;
  const ext = (m.media.name && m.media.name.includes(".")) ? m.media.name : (m.media.kind === "video" ? "video.mp4" : "photo.jpg");
  return (
    <div className="viewer" onClick={onClose}>
      <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
        <div className="grow min0"><b>{m.fromMe ? "You" : m.senderName}</b> <span className="muted small">{fmtTime(m.ts, true)} · {i + 1} of {items.length}</span></div>
        <button className="btn" onClick={() => onShow(m.id)}>Show in chat</button>
        <a className="btn" href={m.media.localUrl + "?dl=" + encodeURIComponent(ext)}>Save</a>
        <button className="icon-btn" title="Close (Esc)" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="viewer-stage" onClick={(e) => e.stopPropagation()}>
        {m.media.kind === "video" ? <video key={m.id} src={m.media.localUrl} controls autoPlay /> : <img key={m.id} src={m.media.localUrl} alt="" />}
        {m.text && <div className="viewer-caption">{m.text}</div>}
      </div>
      {i > 0 && <button className="viewer-nav prev" title="Previous (←)" onClick={(e) => { e.stopPropagation(); setI(i - 1); }}><Icon name="left" /></button>}
      {i < items.length - 1 && <button className="viewer-nav next" title="Next (→)" onClick={(e) => { e.stopPropagation(); setI(i + 1); }}><Icon name="right" /></button>}
    </div>
  );
}

// A sticker drawn from an emoji: big, with a white outline and a soft shadow.
export async function emojiSticker(e) {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d");
  g.textAlign = "center"; g.textBaseline = "middle";
  g.font = '360px "UM Emoji", "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
  g.shadowColor = "rgba(0,0,0,0.25)"; g.shadowBlur = 18; g.shadowOffsetY = 8;
  // Outline: draw the emoji in white a few pixels around, then the emoji itself.
  const o = document.createElement("canvas"); o.width = o.height = 512;
  const og = o.getContext("2d"); og.textAlign = "center"; og.textBaseline = "middle"; og.font = g.font;
  og.fillText(e, 256, 276);
  og.globalCompositeOperation = "source-in"; og.fillStyle = "#fff"; og.fillRect(0, 0, 512, 512);
  for (let a = 0; a < 16; a++) g.drawImage(o, Math.cos((a / 16) * Math.PI * 2) * 12, Math.sin((a / 16) * Math.PI * 2) * 12);
  g.shadowColor = "transparent";
  g.fillText(e, 256, 276);
  const blob = await new Promise((r) => c.toBlob(r, "image/webp", 0.92));
  return new File([blob], `sticker-${Date.now().toString(36)}.webp`, { type: "image/webp" });
}

// A sticker from your own picture: fitted into a 512 × 512 square.
export async function pictureSticker(file) {
  const img = await createImageBitmap(file);
  const c = document.createElement("canvas"); c.width = c.height = 512;
  const s = Math.min(512 / img.width, 512 / img.height);
  c.getContext("2d").drawImage(img, (512 - img.width * s) / 2, (512 - img.height * s) / 2, img.width * s, img.height * s);
  const blob = await new Promise((r) => c.toBlob(r, "image/webp", 0.9));
  return new File([blob], `sticker-${Date.now().toString(36)}.webp`, { type: "image/webp" });
}

export const STICKER_EMOJI = "😂 🥰 😎 🤩 🥳 😭 😡 🤯 😱 🤔 🙄 😴 🤗 🙏 👍 👏 💪 🔥 ❤️ 💯 🎉 ✨ 👀 💀 🤝 ☕ 🍕 🐶 🐱 🦄 🌈 ☀️".split(" ");

export function EmojiPanel({ chat, flash, onEmoji, onClose }) {
  const hub = useContext(HubCtx);
  const [tab, setTab] = useState("emoji");
  const [mine, setMine] = useState([]);
  const fileRef = useRef(null);
  const ref = useRef(null);
  const reload = () => rpc("stickers").then(setMine).catch(() => {});
  useEffect(() => { reload(); }, []);
  useEffect(() => {
    const d = (e) => { if (!ref.current?.contains(e.target) && !e.target.closest?.(".emoji-toggle")) onClose(); };
    const k = (e) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", d); document.addEventListener("keydown", k);
    return () => { document.removeEventListener("mousedown", d); document.removeEventListener("keydown", k); };
  }, [onClose]);
  const sendFile = async (file, kind) => {
    onClose();
    try { const up = await uploadFile(file); await rpc("send", { key: chat.key, file: { ...up, name: file.name, kind } }); }
    catch (x) { flash(x.message, "error"); }
  };
  const add = async (file) => {
    if (!file) return;
    try {
      if (tab === "gifs") {
        if (file.type !== "image/gif") return flash("Pick a .gif file", "error");
        const up = await uploadFile(file); await rpc("addSticker", { tmpName: up.tmpName, kind: "gif" });
      } else {
        const st = await pictureSticker(file); const up = await uploadFile(st); await rpc("addSticker", { tmpName: up.tmpName, kind: "sticker" });
      }
      reload();
    } catch (x) { flash(x.message, "error"); }
  };
  const list = mine.filter((x) => (tab === "gifs" ? x.kind === "gif" : x.kind === "sticker"));
  return (
    <div className="emoji-panel tabs" ref={ref}>
      <div className="seg small-seg">
        <button className={tab === "emoji" ? "on" : ""} onClick={() => setTab("emoji")}>Emoji</button>
        <button className={tab === "stickers" ? "on" : ""} onClick={() => setTab("stickers")}>Stickers</button>
        <button className={tab === "gifs" ? "on" : ""} onClick={() => setTab("gifs")}>GIFs</button>
      </div>
      {tab === "emoji" ? (
        <PickerSlot keepOpen emojiStyle={hub?.settings?.emojiStyle} onPick={onEmoji} />
      ) : (
        <div className="sticker-scroll">
          <div className="sticker-head"><span className="muted small">{tab === "gifs" ? "Your GIFs" : "Your stickers"}</span><button className="link small" onClick={() => fileRef.current.click()}>{tab === "gifs" ? "+ Add a GIF" : "+ Make one from a picture"}</button></div>
          <input type="file" hidden ref={fileRef} accept={tab === "gifs" ? "image/gif" : "image/*"} onChange={(e) => { add(e.target.files[0]); e.target.value = ""; }} />
          {list.length > 0 ? (
            <div className="sticker-grid">{list.map((x) => (
              <div key={x.id} className="sticker-cell">
                <button onClick={async () => { onClose(); await rpc("sendSticker", { key: chat.key, id: x.id }).catch((e) => flash(e.message, "error")); }} title="Send"><img src={x.url} alt="" loading="lazy" /></button>
                <button className="sticker-x" title="Remove" onClick={async () => { await rpc("removeSticker", { id: x.id }); reload(); }}>×</button>
              </div>
            ))}</div>
          ) : <p className="muted small">{tab === "gifs" ? "Add GIFs from your computer, or keep one someone sent you (right-click it, Keep GIF)." : "Make stickers from your pictures, or keep one someone sent you (right-click it, Keep sticker)."}</p>}
          {tab === "stickers" && <>
            <div className="sticker-head"><span className="muted small">Emoji stickers</span></div>
            <div className="sticker-grid emoji-st">{STICKER_EMOJI.map((e) => <button key={e} title="Send as a sticker" onClick={async () => sendFile(await emojiSticker(e), "sticker")}>{e}</button>)}</div>
          </>}
        </div>
      )}
    </div>
  );
}

export function ContactCard({ c, flash }) {
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      const chat = await rpc("newChat", { network: c.network, address: c.address, name: c.name });
      window.dispatchEvent(new CustomEvent("um-open-chat", { detail: chat.key }));
    } catch (x) { flash(x.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="contact-card">
      <div className="row gap"><Avatar name={c.name} size={42} /><div className="min0"><b className="ellipsis">{c.name}</b><div className="muted small ellipsis">{c.address}</div></div></div>
      <button className="btn" disabled={busy} onClick={open}>{isXmpp(c.network) ? "Message and add" : "Message"}</button>
    </div>
  );
}

export function ShareContact({ chat, onClose, flash }) {
  const hub = useContext(HubCtx);
  const [q, setQ] = useState("");
  const list = contactsOf(hub, [chat.network]).filter((c) => !c.isSelf && c.key !== chat.key && (!q || (c.name || c.id).toLowerCase().includes(q.toLowerCase())));
  return (
    <Modal title="Share a contact" onClose={onClose}>
      <div className="search"><Icon name="search" /><input autoFocus placeholder="Search contacts" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="pick-list tall">
        {list.map((c) => (
          <button key={c.key} className="member-row clickable" onClick={async () => { onClose(); await rpc("sendContact", { key: chat.key, contactKey: c.key }).catch((x) => flash(x.message, "error")); }}>
            <Avatar name={c.name || c.id} src={c.avatar} size={36} />
            <div className="grow min0"><div className="ellipsis">{c.name || c.id}</div><div className="muted small ellipsis">{c.address || c.id}</div></div>
          </button>
        ))}
        {!list.length && <p className="muted">No contacts on this network yet.</p>}
      </div>
    </Modal>
  );
}

export function SendPreview({ files, chatName, onCancel, onSend }) {
  const [caption, setCaption] = useState("");
  const [i, setI] = useState(0);
  const urls = useMemo(() => files.map((f) => (f.type?.startsWith("image/") || f.type?.startsWith("video/") ? URL.createObjectURL(f) : null)), [files]);
  useEffect(() => () => urls.forEach((u) => u && URL.revokeObjectURL(u)), [urls]);
  const f = files[i];
  return (
    <div className="send-preview">
      <header className="row between"><button className="icon-btn" onClick={onCancel} title="Cancel"><Icon name="close" /></button><span>Send to {chatName}</span><span /></header>
      <div className="sp-main">
        {urls[i] && f.type.startsWith("image/") ? <img src={urls[i]} alt="" /> : urls[i] ? <video src={urls[i]} controls /> : (
          <div className="file-card big"><Icon name="file" /><div><div>{f.name}</div><div className="muted small">{fmtSize(f.size)}</div></div></div>
        )}
      </div>
      {files.length > 1 && <div className="sp-thumbs">{files.map((x, j) => <button key={j} className={j === i ? "on" : ""} onClick={() => setI(j)}>{urls[j] && x.type.startsWith("image/") ? <img src={urls[j]} alt="" /> : <Icon name="file" />}</button>)}</div>}
      <div className="composer">
        <textarea autoFocus rows={1} placeholder="Add a caption" value={caption} onChange={(e) => setCaption(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(caption); } if (e.key === "Escape") onCancel(); }} />
        <button className="send-btn" onClick={() => onSend(caption)} title={`Send ${files.length} file${files.length > 1 ? "s" : ""}`}><Icon name="send" /></button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- helpers
