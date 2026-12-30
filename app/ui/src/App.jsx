// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CallManager from "./Calls.jsx";
import { rpc, on, onConnection } from "./api.js";
import { Avatar, Icon, Ticks, NetworkBadge, isXmpp, netName, netShort, netColor, fmtTime } from "./bits.jsx";
import { ChatView, InfoPanel } from "./Chat.jsx";
import { ChatMenu, Forward, JoinGroup, NewChat, NewGroup, Requests, SearchMessages, Starred } from "./Dialogs.jsx";
import { LinkAccount, Settings, StartMenuBanner, XmppSignIn, drawBadges } from "./Settings.jsx";
import { HubCtx, Modal, accountLabel, isMuted, phoneOf, playPing, xmppAccounts } from "./shared.jsx";

function useHubState() {
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(true);
  const [accounts, setAccounts] = useState({});
  const [chats, setChats] = useState({});
  const [settings, setSettings] = useState({});
  const [profile, setProfile] = useState({});
  const [requests, setRequests] = useState([]);
  const [networks, setNetworks] = useState([]);
  const [typing, setTyping] = useState({}); // key -> {senderId: {name, state}}
  const [roomInfo, setRoomInfo] = useState({});
  const [syncing, setSyncing] = useState(false);
  const [contactAvatars, setContactAvatars] = useState({});
  const [invite, setInvite] = useState(null);
  const [caps, setCaps] = useState({});

  const load = useCallback(async () => {
    const s = await rpc("snapshot");
    setAccounts(s.accounts);
    setChats(Object.fromEntries(s.chats.map((c) => [c.key, c])));
    setSettings(s.settings);
    setProfile(s.profile || {});
    setRequests(s.requests || []);
    setNetworks(s.networks || []);
    setCaps(s.capabilities || {});
    setReady(true);
  }, []);

  useEffect(() => {
    onConnection((ok) => {
      setConnected(ok);
      if (ok) load().catch(() => {});
    });
    load().catch(() => {});
    const offs = [
      on("account", (a) => setAccounts((p) => ({ ...p, [a.network]: a }))),
      on("accountRemoved", ({ network }) => setAccounts((p) => { const n = { ...p }; delete n[network]; return n; })),
      on("chat", (c) => setChats((p) => ({ ...p, [c.key]: { ...c, presence: c.presence || p[c.key]?.presence } }))), // the core always sends the whole chat
      on("chatRemoved", ({ key }) => setChats((p) => { const n = { ...p }; delete n[key]; return n; })),
      on("settings", setSettings),
      on("reload", () => load().catch(() => {})),
      on("profile", (pr) => setProfile({ ...pr })),
      on("requests", setRequests),
      on("capabilities", setCaps),
      on("syncing", (s) => setSyncing(s.on)),
      on("invite", setInvite),
      on("contactAvatar", ({ key, avatar }) => setContactAvatars((p) => ({ ...p, [key]: avatar }))),
      on("roomInfo", (r) => setRoomInfo((p) => ({ ...p, [r.key]: r }))),
      on("presence", (pr) => setChats((p) => (p[pr.key] ? { ...p, [pr.key]: { ...p[pr.key], presence: { online: pr.online, lastSeen: pr.lastSeen, status: pr.status } } } : p))),
      on("typing", (t) => setTyping((p) => {
        const cur = { ...(p[t.key] || {}) };
        if (t.state === "composing" || t.state === "recording") cur[t.senderId] = { name: t.senderName, state: t.state };
        else delete cur[t.senderId];
        return { ...p, [t.key]: cur };
      })),
      on("message", (m) => {
        // A new message from someone clears their typing dot.
        if (!m.message.fromMe) setTyping((p) => {
          if (!p[m.key]?.[m.message.senderId]) return p;
          const cur = { ...p[m.key] };
          delete cur[m.message.senderId];
          return { ...p, [m.key]: cur };
        });
      }),
    ];
    return () => offs.forEach((f) => f());
  }, [load]);

  return { ready, connected, accounts, chats, settings, profile, requests, networks, typing, roomInfo, syncing, contactAvatars, invite, setInvite, caps };
}

// ---------------------------------------------------------------- app

export default function App() {
  const hub = useHubState();
  const [openKey, setOpenKey] = useState(null);
  const [modal, setModal] = useState(null);
  const [showInfo, setShowInfo] = useState(false);
  const [sideW, setSideW] = useState(() => Math.min(600, Math.max(240, Number(localStorage.getItem("um.sideW")) || 360)));
  const [sideHidden, setSideHidden] = useState(() => localStorage.getItem("um.sideHidden") === "1");
  useEffect(() => { localStorage.setItem("um.sideW", String(Math.round(sideW))); }, [sideW]);
  useEffect(() => { localStorage.setItem("um.sideHidden", sideHidden ? "1" : "0"); }, [sideHidden]);
  const toggleSide = useCallback(() => setSideHidden((v) => !v), []);
  const startResize = useCallback((e) => {
    e.preventDefault();
    document.body.classList.add("resizing");
    const move = (ev) => setSideW(Math.min(600, Math.max(240, ev.clientX)));
    const up = () => { document.body.classList.remove("resizing"); window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }, []);
  const [toast, setToast] = useState(null);
  const [forwarding, setForwarding] = useState(null);
  const theme = hub.settings.theme || "system";

  useEffect(() => {
    const dark = theme === "dark" || (theme === "system" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [theme]);
  // Emoji drawn with Google's Noto font unless you pick your computer's own in Settings.
  useEffect(() => { document.body.classList.toggle("emoji-noto", hub.settings.emojiStyle !== "system"); }, [hub.settings.emojiStyle]);

  // Window focus -> client state + read receipts
  useEffect(() => {
    const f = () => rpc("setFocus", { focused: document.hasFocus() && !document.hidden }).catch(() => {});
    window.addEventListener("focus", f);
    window.addEventListener("blur", f);
    document.addEventListener("visibilitychange", f);
    return () => { window.removeEventListener("focus", f); window.removeEventListener("blur", f); document.removeEventListener("visibilitychange", f); };
  }, []);

  // Desktop notifications
  useEffect(() => on("notify", (n) => {
    if (window.umMobile) return; // Android shows its own notifications, even with the window closed
    if (n.sound) playPing();
    window.umDesktop?.flash();
    if (!("Notification" in window)) return;
    const show = () => {
      const notif = new Notification(n.title, { body: n.body, tag: n.key, icon: "/icon.png", silent: true });
      notif.onclick = () => { window.umDesktop?.show(); window.focus(); openChatRef.current?.(n.key); };
    };
    if (Notification.permission === "granted") show();
    else if (Notification.permission !== "denied") Notification.requestPermission().then((p) => p === "granted" && show());
  }), []);

  useEffect(() => {
    const now = Date.now();
    const unread = Object.values(hub.chats).reduce((a, c) => a + (c.muted === true || c.muted > now ? 0 : c.unread || 0), 0);
    const name = `Unified Messenger ${__APP_VERSION__}`;
    document.title = unread ? `(${unread}) ${name}` : name;
    if (window.umDesktop) drawBadges(unread).then(([overlay, tray]) => window.umDesktop.setUnread(unread, overlay, tray)).catch(() => window.umDesktop.setUnread(unread));
  }, [hub.chats]);

  const flash = useCallback((text, kind = "info") => {
    setToast({ text, kind });
    setTimeout(() => setToast(null), 4500);
  }, []);

  const [unreadMark, setUnreadMark] = useState(null);
  const [jumpId, setJumpId] = useState(null);
  const openChat = useCallback((key) => {
    setOpenKey(key);
    setShowInfo(false);
    setUnreadMark(null);
    if (key) rpc("openChat", { key }).then((c) => setUnreadMark(c?.firstUnreadTs ? { key, ts: c.firstUnreadTs } : null)).catch(() => {});
    else rpc("closeChat").catch(() => {});
  }, []);
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;

  // A downloaded update, or a newer version for copies that can't update themselves.
  const [update, setUpdate] = useState(null);
  useEffect(() => {
    if (!window.umDesktop?.onUpdate) return;
    window.umDesktop.updates("state").then(setUpdate).catch(() => {});
    return window.umDesktop.onUpdate(setUpdate);
  }, []);

  // Android's Back button: close a dialog, then the info panel, then the chat.
  const backState = useRef({});
  backState.current = { openKey, showInfo };
  useEffect(() => {
    window.__umBack = () => {
      if (document.querySelector(".modal-bg, .emoji-panel, .viewer")) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      }
      if (backState.current.showInfo) { setShowInfo(false); return true; }
      if (backState.current.openKey) { openChatRef.current(null); return true; }
      return false;
    };
    return () => { delete window.__umBack; };
  }, []);

  useEffect(() => {
    const f = (e) => openChatRef.current(e.detail);
    window.addEventListener("um-open-chat", f);
    return () => window.removeEventListener("um-open-chat", f);
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const k = (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === "n") { e.preventDefault(); setModal("newChat"); }
      else if (ctrl && e.key.toLowerCase() === "b") { e.preventDefault(); setSideHidden((v) => !v); }
      else if (ctrl && e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); setModal("search"); }
      else if (ctrl && e.key.toLowerCase() === "f" && document.querySelector(".chat")) { e.preventDefault(); window.dispatchEvent(new Event("um-chat-search")); }
      else if (ctrl && (e.key.toLowerCase() === "k" || e.key.toLowerCase() === "f")) { e.preventDefault(); document.querySelector(".sidebar .search input")?.focus(); }
      else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const rows = [...document.querySelectorAll(".chat-row")];
        const i = rows.findIndex((r) => r.classList.contains("active"));
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowUp" ? -1 : 1)))];
        next?.click();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  if (!hub.ready) return <div className="splash"><img src="/icon.svg" alt="" /><p>{hub.connected ? "Starting…" : "Connecting to the app core…"}</p></div>;

  const xmpp = hub.accounts.xmpp;
  // The app opens once any one network is set up: XMPP, WhatsApp or Google Messages.
  const xmppReady = xmpp && xmpp.state !== "logged_out" && xmpp.saved;
  const otherReady = ["whatsapp", "gmessages"].some((n) => hub.accounts[n]?.linked);
  if (!xmppReady && !otherReady) {
    return <Welcome hub={hub} account={xmpp} />;
  }

  const chat = openKey ? hub.chats[openKey] : null;

  return (
    <HubCtx.Provider value={hub}>
    <div className={"app" + (chat ? " has-chat" : "") + (showInfo && chat ? " has-info" : "") + (sideHidden && chat ? " side-hidden" : "")} style={{ "--side-w": sideW + "px" }}>
      <Sidebar hub={hub} openKey={openKey} onOpen={openChat} setModal={setModal} onHide={chat ? toggleSide : null} onResize={startResize} onResetWidth={() => setSideW(360)} update={update} />
      {chat ? (
        <ChatView key={chat.key} hub={hub} chat={chat} sideHidden={sideHidden} onShowSide={toggleSide} jumpId={jumpId} onJumped={() => setJumpId(null)} onBack={() => openChat(null)} onInfo={() => setShowInfo((v) => !v)} flash={flash} unreadTs={unreadMark?.key === chat.key ? unreadMark.ts : null} onForward={setForwarding} />
      ) : (
        <div className="empty-pane">
          <img src="/icon.svg" alt="" />
          <h2>Unified Messenger</h2>
          <p>Pick a chat on the left, or start a new one.</p>
          <p className="muted small"><Icon name="lock" /> Messages are end-to-end encrypted when the other side supports it.</p>
        </div>
      )}
      {chat && showInfo && <InfoPanel hub={hub} chat={chat} onClose={() => setShowInfo(false)} flash={flash} onDeleted={() => openChat(null)} />}
      {modal === "newChat" && <NewChat hub={hub} onClose={() => setModal(null)} onOpen={(k) => { setModal(null); openChat(k); }} setModal={setModal} />}
      {modal === "newGroup" && <NewGroup hub={hub} onClose={() => setModal(null)} onOpen={(k) => { setModal(null); openChat(k); }} />}
      {modal === "joinGroup" && <JoinGroup hub={hub} onClose={() => setModal(null)} onOpen={(k) => { setModal(null); openChat(k); }} />}
      {modal === "settings" && <Settings hub={hub} onClose={() => setModal(null)} flash={flash} />}
      {modal === "requests" && <Requests hub={hub} onClose={() => setModal(null)} />}
      {modal === "search" && <SearchMessages onClose={() => setModal(null)} onOpen={(k, id) => { setModal(null); openChat(k); setJumpId(id); }} />}
      {(modal === "whatsapp" || modal === "gmessages") && <LinkAccount hub={hub} network={modal} onClose={() => setModal(null)} flash={flash} />}
      {modal === "starred" && <Starred onClose={() => setModal(null)} onOpen={(k) => { setModal(null); openChat(k); }} />}
      {forwarding && <Forward hub={hub} msg={forwarding} onClose={() => setForwarding(null)} flash={flash} />}
      {hub.invite && (
        <Modal title="Group invitation" onClose={() => hub.setInvite(null)}>
          <p><b>{hub.invite.inviter}</b> invited you to <b>{hub.invite.room}</b>{hub.invite.reason ? ` (“${hub.invite.reason}”)` : ""}.</p>
          <p className="muted small">They aren't in your contacts, so I didn't join automatically.</p>
          <div className="row end gap">
            <button className="btn" onClick={() => hub.setInvite(null)}>Ignore</button>
            <button className="btn primary" onClick={async () => { const c = await rpc("joinGroup", { address: hub.invite.room }).catch((e) => flash(e.message, "error")); hub.setInvite(null); if (c) openChat(c.key); }}>Join</button>
          </div>
        </Modal>
      )}
      <CallManager flash={flash} />
      <StartMenuBanner />
      {!hub.connected && <div className="banner warn">The app core isn't responding. Reconnecting…</div>}
      {toast && <div className={"toast " + toast.kind}>{toast.text}</div>}
    </div>
    </HubCtx.Provider>
  );
}

// ---------------------------------------------------------------- welcome / sign in

function Welcome({ hub, account }) {
  const [tab, setTab] = useState("xmpp");
  const [err, setErr] = useState("");
  const flash = (msg, kind) => setErr(kind === "error" ? msg : "");
  return (
    <div className="welcome">
      <div className="welcome-card">
        <img src="/icon.svg" className="logo" alt="" />
        <h1>Unified Messenger</h1>
        <p className="muted">All your chats in one window. Start with any one of these; you can add the others later in Settings.</p>
        <div className="tabs">
          {hub.networks.filter((n) => isXmpp(n.id) ? n.id === "xmpp" : true).map((n) => (
            <button key={n.id} className={"tab" + (tab === n.id ? " active" : "")} onClick={() => { setTab(n.id); setErr(""); }}>
              <NetworkBadge network={n.id} /> {n.name}
            </button>
          ))}
        </div>
        {tab === "xmpp" ? <XmppSignIn account={account} /> : <LinkAccount key={tab} hub={hub} network={tab} inline flash={flash} onClose={() => setTab("xmpp")} />}
        {tab !== "xmpp" && err && <div className="error">{err}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- sidebar

function Sidebar({ hub, openKey, onOpen, setModal, onHide, onResize, onResetWidth, update }) {
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  // The side bar's pick: all, or one network/account. With "Keep networks separate"
  // on (the default) there's no All: each network is its own space, and the app
  // opens on the one you used last.
  const [net, setNetState] = useState(() => { try { return localStorage.getItem("um.lastNet") || "all"; } catch { return "all"; } });
  const setNet = (n) => { setNetState(n); try { if (n !== "all") localStorage.setItem("um.lastNet", n); } catch {} };
  const separate = hub.settings.separateNetworks !== false;
  const [menu, setMenu] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [rowMenu, setRowMenu] = useState(null);
  // Header status: the network you're in, else your XMPP account, else the first other network.
  const acc = (net !== "all" && hub.accounts[net]) || (hub.accounts.xmpp?.saved ? hub.accounts.xmpp : hub.accounts[["whatsapp", "gmessages"].find((n) => hub.accounts[n]?.linked)] || hub.accounts.xmpp);

  const list = useMemo(() => {
    const all = Object.values(hub.chats).filter((c) => !c.hidden);
    const ql = q.trim().toLowerCase();
    return all
      .filter((c) => (showArchived ? c.archived : !c.archived))
      .filter((c) => !ql || (c.name || c.id).toLowerCase().includes(ql) || (c.preview || "").toLowerCase().includes(ql))
      .filter((c) => net === "all" || c.network === net)
      .filter((c) => filter === "all" || (filter === "unread" && (c.unread || c.markedUnread)) || (filter === "groups" && c.isGroup))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.lastTs || 0) - (a.lastTs || 0));
  }, [hub.chats, q, filter, net, showArchived]);
  // One side-bar button per signed-in XMPP account and linked phone network.
  const sources = [...xmppAccounts(hub), ...["whatsapp", "gmessages"].filter((n) => hub.accounts[n]?.linked)];
  const showRail = sources.length > 1;
  const splitOn = separate && showRail;
  useEffect(() => {
    if (net !== "all" && !sources.includes(net)) setNetState(splitOn ? sources[0] : "all");
    else if (net === "all" && splitOn) setNetState(sources.includes(localStorageNet()) ? localStorageNet() : sources[0]);
  }, [sources.join(), net, splitOn]); // eslint-disable-line
  // Opening a chat from another network (a notification, search) moves to that network.
  useEffect(() => {
    const c = openKey && hub.chats[openKey];
    if (splitOn && c && c.network !== net && sources.includes(c.network)) setNet(c.network);
  }, [openKey, splitOn]); // eslint-disable-line
  const now = Date.now();
  const unreadOf = (n) => Object.values(hub.chats).reduce((a, c) => a + ((n === "all" || c.network === n) && !c.hidden && !c.archived && !(c.muted === true || c.muted > now) ? c.unread || 0 : 0), 0);
  const railLabel = (n) => (isXmpp(n) ? `XMPP · ${accountLabel(hub, n)}` : netName(n));
  const railLetter = (n) => (isXmpp(n) && xmppAccounts(hub).length > 1 ? String(accountLabel(hub, n)).slice(0, 2).toUpperCase() : (n === "xmpp" || isXmpp(n) ? "X" : n === "whatsapp" ? "W" : "M"));
  const archivedCount = Object.values(hub.chats).filter((c) => c.archived && !c.hidden).length;

  return (
    <aside className={"sidebar" + (showRail ? " with-rail" : "")}>
      <div className="side-resizer" onMouseDown={onResize} onDoubleClick={onResetWidth} title="Drag to resize. Double-click to reset." />
      {showRail && (
        <nav className="net-rail" aria-label="Networks">
          <div className="rail-switch">
            <button className={"switch" + (splitOn ? " on" : "")} role="switch" aria-checked={splitOn} aria-label="Keep networks separate" title={splitOn ? "Networks kept separate. Click to show All." : "Click to keep networks separate (no All list)."} onClick={() => rpc("settings", { separateNetworks: !splitOn }).catch(() => {})}><span /></button>
            <span>{splitOn ? "Separate" : "Together"}</span>
          </div>
          {(splitOn ? sources : ["all", ...sources]).map((n) => {
            const u = unreadOf(n);
            const label = n === "all" ? "All chats" : railLabel(n);
            return (
              <button key={n} className={"rail-btn" + (net === n ? " on" : "")} style={n === "all" ? undefined : { "--rail": netColor(n) }} title={label} aria-label={label + (u ? `, ${u} unread` : "")} aria-pressed={net === n} onClick={() => setNet(n)}>
                {n === "all" ? "All" : railLetter(n)}
                {u > 0 && <span className="rail-count" aria-hidden="true">{u > 99 ? "99+" : u}</span>}
              </button>
            );
          })}
        </nav>
      )}
      <div className="side-main">
      <header className="side-head">
        <button className="avatar-btn" onClick={() => setModal("settings")} title="Profile and settings">
          <Avatar name={hub.profile.name || (isXmpp(acc?.network) ? acc?.me : "Me")} src={hub.profile.avatar} size={38} />
        </button>
        <div className="grow min0">
          <div className="title ellipsis">{splitOn && net !== "all" ? netShort(net) : "Chats"}</div>
          <div className={"conn ellipsis " + (acc?.state || "")}>{splitOn && net !== "all" && !isXmpp(net) && acc?.state === "connected" ? phoneOf(acc.me || "") : connLabel(acc, hub.syncing)}</div>
        </div>
        {hub.requests.length > 0 && <button className="icon-btn badge-btn" onClick={() => setModal("requests")} title="Contact requests"><Icon name="person-add" /><span className="dot">{hub.requests.length}</span></button>}
        <button className="icon-btn" onClick={() => setModal("newChat")} title="New chat"><Icon name="compose" /></button>
        <div className="menu-wrap">
          <button className="icon-btn" onClick={() => setMenu((v) => !v)} title="Menu"><Icon name="more" /></button>
          {menu && (
            <div className="menu" onMouseLeave={() => setMenu(false)}>
              {xmppAccounts(hub).length > 0 ? <>
                <button onClick={() => { setMenu(false); setModal("newGroup"); }}>New group</button>
                <button onClick={() => { setMenu(false); setModal("joinGroup"); }}>Join a group</button>
              </> : <button onClick={() => { setMenu(false); setModal("settings"); }}>Sign in to XMPP (in Settings)</button>}
              <button onClick={() => { setMenu(false); setModal("search"); }}>Search messages</button>
              <button onClick={() => { setMenu(false); setModal("starred"); }}>Starred messages</button>
              <button onClick={() => { setMenu(false); setModal("whatsapp"); }}>{hub.accounts.whatsapp?.linked ? "WhatsApp" : "Link WhatsApp"}</button>
              <button onClick={() => { setMenu(false); setModal("gmessages"); }}>{hub.accounts.gmessages?.linked ? "Google Messages" : "Pair Google Messages"}</button>
              <button onClick={() => { setMenu(false); setModal("settings"); }}>Settings</button>
            </div>
          )}
        </div>
        {onHide && <button className="icon-btn hide-side" onClick={onHide} title="Hide chat list (Ctrl+B)"><Icon name="panel" /></button>}
      </header>
      {update?.state === "ready" && <div className="update-bar">Version {update.version} is ready.<button className="btn primary small" onClick={() => window.umDesktop.updates("install")}>Restart to update</button></div>}
      {update?.state === "manual" && <div className="update-bar">Version {update.version} is out.<a className="btn small" href={update.url} target="_blank" rel="noreferrer">Download</a></div>}
      <div className="search"><Icon name="search" /><input placeholder={splitOn && net !== "all" ? `Search ${netShort(net)}` : "Search chats"} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="chips">
        {[["all", "All"], ["unread", "Unread"], ["groups", "Groups"]].map(([id, label]) => (
          <button key={id} className={"chip" + (filter === id ? " on" : "")} onClick={() => setFilter(id)}>{label}</button>
        ))}
      </div>
      <div className="chat-list">
        {!showArchived && archivedCount > 0 && <button className="archived-row" onClick={() => setShowArchived(true)}><Icon name="archive" /> Archived <span className="muted">{archivedCount}</span></button>}
        {showArchived && <button className="archived-row" onClick={() => setShowArchived(false)}><Icon name="back" /> Back to chats</button>}
        {list.map((c) => (
          <ChatRow key={c.key} c={c} tag={showRail && net === "all" ? (isXmpp(c.network) && xmppAccounts(hub).length > 1 ? String(accountLabel(hub, c.network)).split("@")[0] : netShort(c.network)) : null} active={c.key === openKey} typing={hub.typing[c.key]} onClick={() => onOpen(c.key)} onMenu={(e) => { e.preventDefault(); setRowMenu({ c, x: e.clientX, y: e.clientY }); }} />
        ))}
        {rowMenu && <ChatMenu c={rowMenu.c} x={rowMenu.x} y={rowMenu.y} onClose={() => setRowMenu(null)} onDeleted={() => rowMenu.c.key === openKey && onOpen(null)} />}
        {!list.length && <div className="empty-list muted">{q ? "No chats match." : showArchived ? "Nothing archived." : net !== "all" ? `No ${railLabel(net)} chats yet.` : "No chats yet. Tap the pencil to start one."}</div>}
      </div>
      </div>
    </aside>
  );
}

function localStorageNet() { try { return localStorage.getItem("um.lastNet"); } catch { return null; } }

function connLabel(acc, syncing) {
  if (!acc) return "";
  if (acc.state === "connected") return syncing ? "Updating…" : isXmpp(acc.network) ? acc.me : `${netName(acc.network)} · ${phoneOf(acc.me || "")}`;
  if (acc.state === "connecting") return "Connecting…";
  if (acc.state === "disconnected") return "Offline, retrying…";
  if (acc.state === "error") return acc.error || "Connection problem";
  return acc.state;
}

function ChatRow({ c, active, typing, onClick, onMenu, tag }) {
  const typers = Object.values(typing || {});
  return (
    <button className={"chat-row" + (active ? " active" : "")} onClick={onClick} onContextMenu={onMenu}>
      <Avatar name={c.name || c.id} src={c.avatar} size={48} group={c.isGroup} online={!c.isGroup && c.presence?.online} />
      <div className="grow min0">
        <div className="row between">
          <span className="name ellipsis">{c.name || c.id}</span>
          {tag && <span className="net-tag" style={{ "--net": netColor(c.network) }}>{tag}</span>}
          <span className={"time" + (c.unread ? " hot" : "")}>{c.lastTs ? fmtTime(c.lastTs, true) : ""}</span>
        </div>
        <div className="row between">
          <span className="preview ellipsis">
            {typers.length ? <i className="typing-text">{c.isGroup ? `${typers[0].name} is typing…` : "typing…"}</i> : (
              c.draft && !active ? <><span className="draft-label">Draft:</span> {c.draft}</> :
              <>{c.previewFromMe && <Ticks status={c.previewStatus} />}{c.preview || <span className="muted">{c.isGroup ? "Group" : c.address}</span>}</>
            )}
          </span>
          <span className="row gap4">
            {c.mentioned && <span className="mention-dot" title="You were mentioned">@</span>}
            {isMuted(c) && <Icon name="mute" className="muted" />}
            {c.pinned && <Icon name="pin" className="muted" />}
            {(c.unread > 0 || c.markedUnread) && <span className="unread">{c.unread || ""}</span>}
          </span>
        </div>
      </div>
    </button>
  );
}

// ---------------------------------------------------------------- chat view
