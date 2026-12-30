// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { rpc, on } from "./api.js";
import { Avatar, Icon, isXmpp, netName, fmtTime } from "./bits.jsx";
import { FromAccount, Modal, accountLabel, contactsOf, isMuted, xmppAccounts } from "./shared.jsx";

export function NewChat({ hub, onClose, onOpen, setModal }) {
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const contacts = contactsOf(hub).filter((c) => !q || (c.name || c.id).toLowerCase().includes(q.toLowerCase()));
  const phoneNets = [["whatsapp", "WhatsApp"], ["gmessages", "Text (SMS/RCS)"]].filter(([n]) => hub.accounts[n]?.state === "connected");
  const hasXmpp = xmppAccounts(hub).length > 0;
  const [net, setNet] = useState(hasXmpp ? "xmpp" : phoneNets[0]?.[0] || "xmpp");
  const [from, setFrom] = useState(xmppAccounts(hub)[0] || "xmpp");
  const start = async (e) => {
    e?.preventDefault();
    setBusy(true); setErr("");
    try { const c = await rpc("newChat", { network: net === "xmpp" ? from : net, address: address.trim(), name: name.trim() || undefined }); onOpen(c.key); }
    catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  return (
    <Modal title="New chat" onClose={onClose}>
      {hasXmpp && <button className="list-btn" onClick={() => setModal("newGroup")}><Icon name="group" /> New group</button>}
      {hasXmpp && <button className="list-btn" onClick={async () => { try { const c = await rpc("noteToSelf"); onOpen(c.key); } catch (x) { setErr(x.message); } }}><Icon name="pin" /> Note to self</button>}
      <form onSubmit={start} className="form">
        {phoneNets.length + (hasXmpp ? 1 : 0) > 1 && <div className="seg">{hasXmpp && <button type="button" className={net === "xmpp" ? "on" : ""} onClick={() => setNet("xmpp")}>XMPP</button>}{phoneNets.map(([n, l]) => <button key={n} type="button" className={net === n ? "on" : ""} onClick={() => setNet(n)}>{l}</button>)}</div>}
        {net === "xmpp" && <FromAccount hub={hub} value={from} onChange={setFrom} />}
        {net === "xmpp" ? <label>Their XMPP address<input autoFocus value={address} onChange={(e) => setAddress(e.target.value)} placeholder="friend@example.org" /></label>
          : <label>Their phone number<input autoFocus value={address} onChange={(e) => setAddress(e.target.value)} placeholder="+1 214 555 0100" /></label>}
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="How they show up for you" /></label>
        {err && <div className="error">{err}</div>}
        <button className="btn primary" disabled={busy || (net === "xmpp" ? !address.includes("@") : address.replace(/\D/g, "").length < 8)}>{busy ? "Adding…" : "Start chat"}</button>
      </form>
      {contactsOf(hub).length > 0 && (
        <>
          <h4>Contacts</h4>
          <div className="search"><Icon name="search" /><input placeholder="Search contacts" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <div className="pick-list">
            {contacts.map((c) => (
              <button key={c.key} className="member-row clickable" onClick={async () => { await rpc("startChat", { key: c.key }); onOpen(c.key); }}>
                <Avatar name={c.name || c.id} src={c.avatar || hub.contactAvatars[c.key]} size={38} online={c.presence?.online} />
                <div className="grow min0"><div className="ellipsis">{c.name || c.id}</div><div className="muted small ellipsis">{c.id}{isXmpp(c.network) && xmppAccounts(hub).length > 1 ? " · on " + String(accountLabel(hub, c.network)).split("@")[0] : !isXmpp(c.network) ? " · " + netName(c.network) : ""}</div></div>
              </button>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

export function PickContacts({ hub, title, exclude = new Set(), onClose, onPick, extra, actionLabel = "Add", network = "xmpp" }) {
  const [sel, setSel] = useState(new Set());
  const [manual, setManual] = useState("");
  const list = contactsOf(hub, [network]).filter((c) => !exclude.has(c.id));
  const toggle = (id) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <Modal title={title} onClose={onClose}>
      {extra}
      <div className="pick-list">
        {list.map((c) => (
          <label key={c.key} className="member-row clickable">
            <input type="checkbox" checked={sel.has(c.id)} onChange={() => toggle(c.id)} />
            <Avatar name={c.name || c.id} src={c.avatar} size={34} />
            <div className="grow min0"><div className="ellipsis">{c.name || c.id}</div><div className="muted small ellipsis">{c.id}</div></div>
          </label>
        ))}
        {!list.length && <p className="muted small">No contacts yet. You can type addresses below.</p>}
      </div>
      <label className="form">Other addresses (comma separated)<input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="a@example.org, b@example.org" /></label>
      <div className="row end gap">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={() => onPick([...sel, ...manual.split(/[,\s]+/).filter((x) => x.includes("@"))])}>{actionLabel}</button>
      </div>
    </Modal>
  );
}

export function NewGroup({ hub, onClose, onOpen }) {
  const [name, setName] = useState("");
  const [from, setFrom] = useState("xmpp");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  if (busy) return <Modal title="New group" onClose={() => {}}><p>Creating the group…</p></Modal>;
  return (
    <PickContacts hub={hub} title="New group" onClose={onClose} actionLabel="Create group" network={from}
      extra={<><div className="form"><FromAccount hub={hub} value={from} onChange={setFrom} /></div><label className="form">Group name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Family, Team, Weekend trip…" /></label>{err && <div className="error">{err}</div>}<h4>Add members</h4></>}
      onPick={async (ids) => {
        if (!name.trim()) { setErr("Give the group a name"); return; }
        setBusy(true);
        try { const c = await rpc("createGroup", { network: from, name, members: ids }); onOpen(c.key); }
        catch (e) { setErr(e.message); setBusy(false); }
      }} />
  );
}

export function JoinGroup({ hub, onClose, onOpen }) {
  const [address, setAddress] = useState("");
  const [from, setFrom] = useState("xmpp");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Join a group" onClose={onClose}>
      <form className="form" onSubmit={async (e) => { e.preventDefault(); setBusy(true); setErr(""); try { const c = await rpc("joinGroup", { network: from, address: address.replace(/^xmpp:/, "").replace(/\?join$/, "") }); onOpen(c.key); } catch (x) { setErr(x.message); } finally { setBusy(false); } }}>
        <FromAccount hub={hub} value={from} onChange={setFrom} />
        <label>Group address<input autoFocus value={address} onChange={(e) => setAddress(e.target.value)} placeholder="room@conference.example.org" /></label>
        {err && <div className="error">{err}</div>}
        <button className="btn primary" disabled={busy || !address.includes("@")}>{busy ? "Joining…" : "Join"}</button>
      </form>
    </Modal>
  );
}

export function Requests({ hub, onClose }) {
  return (
    <Modal title="Contact requests" onClose={onClose}>
      {hub.requests.map((r) => (
        <div key={r.id} className="member-row">
          <Avatar name={r.name || r.id} size={38} />
          <div className="grow min0"><div className="ellipsis">{r.name || r.id}</div><div className="muted small">{r.id} wants to add you</div></div>
          <button className="btn" onClick={() => rpc("answerRequest", { network: r.network, id: r.id, accept: false })}>Decline</button>
          <button className="btn primary" onClick={() => rpc("answerRequest", { network: r.network, id: r.id, accept: true })}>Accept</button>
        </div>
      ))}
      {!hub.requests.length && <p className="muted">No requests.</p>}
    </Modal>
  );
}

export function SearchMessages({ onClose, onOpen }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState([]);
  useEffect(() => { const t = setTimeout(() => rpc("search", { q }).then(setRes).catch(() => {}), 200); return () => clearTimeout(t); }, [q]);
  return (
    <Modal title="Search messages" onClose={onClose} wide>
      <div className="search"><Icon name="search" /><input autoFocus placeholder="Search all chats" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="pick-list tall">
        {res.map((r) => (
          <button key={r.key + r.message.id} className="member-row clickable" onClick={() => onOpen(r.key, r.message.id)}>
            <div className="grow min0"><div className="row between"><b className="ellipsis">{r.chatName}</b><span className="muted small">{fmtTime(r.message.ts, true)}</span></div><div className="ellipsis muted">{r.message.fromMe ? "You: " : ""}{r.message.text}</div></div>
          </button>
        ))}
        {q && !res.length && <p className="muted">Nothing found.</p>}
      </div>
    </Modal>
  );
}

export const MUTE_OPTIONS = [["8 hours", 8 * 3600e3], ["1 week", 7 * 864e5], ["Always", true]];

export function ChatMenu({ c, x, y, onClose, onDeleted }) {
  const ref = useRef(null);
  const [sub, setSub] = useState(false);
  useEffect(() => {
    const d = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const k = (e) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", d);
    document.addEventListener("keydown", k);
    return () => { document.removeEventListener("mousedown", d); document.removeEventListener("keydown", k); };
  }, [onClose]);
  const flag = (patch) => { rpc("setChatFlags", { key: c.key, ...patch }); onClose(); };
  const muted = isMuted(c);
  const top = Math.min(y, window.innerHeight - 280);
  return (
    <div ref={ref} className="menu floating" style={{ left: x, top }}>
      <button onClick={() => flag({ pinned: !c.pinned })}>{c.pinned ? "Unpin chat" : "Pin chat"}</button>
      {muted ? <button onClick={() => flag({ muted: null })}>Unmute notifications</button> : <button onClick={() => setSub((v) => !v)}>Mute notifications ›</button>}
      {sub && MUTE_OPTIONS.map(([label, v]) => <button key={label} className="sub" onClick={() => flag({ muted: v === true ? true : Date.now() + v })}>{label}</button>)}
      <button onClick={() => flag({ archived: !c.archived })}>{c.archived ? "Unarchive chat" : "Archive chat"}</button>
      {c.unread || c.markedUnread ? <button onClick={() => { rpc("openChat", { key: c.key }).then(() => rpc("closeChat")); onClose(); }}>Mark as read</button> : <button onClick={() => flag({ markedUnread: true })}>Mark as unread</button>}
      <button className="danger" onClick={async () => { onClose(); if (confirm(`Delete the chat with ${c.name || c.id} from this computer?`)) { await rpc("deleteChat", { key: c.key }); onDeleted(); } }}>Delete chat</button>
    </div>
  );
}

export function Forward({ hub, msg, onClose, flash }) {
  const [sel, setSel] = useState(new Set());
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const chats = Object.values(hub.chats).filter((c) => !c.left && !c.hidden && (!q || (c.name || c.id).toLowerCase().includes(q.toLowerCase()))).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  const toggle = (k) => setSel((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  return (
    <Modal title="Forward to…" onClose={onClose}>
      <div className="search"><Icon name="search" /><input autoFocus placeholder="Search chats" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="pick-list">
        {chats.map((c) => (
          <label key={c.key} className="member-row clickable">
            <input type="checkbox" checked={sel.has(c.key)} onChange={() => toggle(c.key)} />
            <Avatar name={c.name || c.id} src={c.avatar} size={34} group={c.isGroup} />
            <div className="grow min0 ellipsis">{c.name || c.id}</div>
          </label>
        ))}
      </div>
      <div className="row end gap">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!sel.size || busy} onClick={async () => {
          setBusy(true);
          try { await rpc("forward", { key: msg.key, msgId: msg.msg.id, toKeys: [...sel] }); flash(`Forwarded to ${sel.size} chat${sel.size > 1 ? "s" : ""}`); onClose(); }
          catch (e) { flash(e.message, "error"); setBusy(false); }
        }}>{busy ? "Sending…" : `Send${sel.size ? ` (${sel.size})` : ""}`}</button>
      </div>
    </Modal>
  );
}

export function Starred({ onClose, onOpen }) {
  const [list, setList] = useState(null);
  useEffect(() => { rpc("starred").then(setList).catch(() => setList([])); }, []);
  return (
    <Modal title="Starred messages" onClose={onClose} wide>
      <div className="pick-list tall">
        {(list || []).map((r) => (
          <button key={r.key + r.message.id} className="member-row clickable" onClick={() => onOpen(r.key, r.message.id)}>
            <div className="grow min0"><div className="row between"><b className="ellipsis">★ {r.chatName}</b><span className="muted small">{fmtTime(r.message.ts, true)}</span></div><div className="ellipsis muted">{r.message.fromMe ? "You: " : r.message.senderName + ": "}{r.message.text || (r.message.media ? "📎 " + (r.message.media.name || r.message.media.kind) : "")}</div></div>
          </button>
        ))}
        {list && !list.length && <p className="muted">No starred messages yet. Hover a message, open its menu and choose Star.</p>}
      </div>
    </Modal>
  );
}
