// SPDX-License-Identifier: AGPL-3.0-or-later
// Voice and video calls. The window does the audio/video (WebRTC); the app
// core does the XMPP signaling (Jingle), so calls work with Conversations,
// Monal, Dino and other apps that support them.
import { useEffect, useRef, useState } from "react";
import { rpc, on } from "./api.js";
import { Avatar, Icon, fmtDuration } from "./bits.jsx";

function tone(kind) {
  // incoming: two-note ring; outgoing: soft ringback. Returns a stop function.
  try {
    const ctx = new AudioContext();
    let stopped = false;
    const beep = (f, t0, len) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t0);
      g.gain.exponentialRampToValueAtTime(kind === "in" ? 0.12 : 0.05, ctx.currentTime + t0 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t0 + len);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + t0);
      o.stop(ctx.currentTime + t0 + len + 0.05);
    };
    const loop = () => {
      if (stopped) return;
      if (kind === "in") { beep(784, 0, 0.35); beep(988, 0.4, 0.35); } else { beep(440, 0, 1.2); }
      setTimeout(loop, kind === "in" ? 2000 : 3500);
    };
    loop();
    return () => { stopped = true; ctx.close().catch(() => {}); };
  } catch { return () => {}; }
}

async function waitIce(pc, ms = 3000) {
  if (pc.iceGatheringState === "complete") return;
  await new Promise((res) => {
    const t = setTimeout(res, ms);
    pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); res(); } });
  });
}

/** One participant's video/audio in a group call. */
function Tile({ leg, stream }) {
  const v = useRef(null);
  const a = useRef(null);
  useEffect(() => { if (v.current) v.current.srcObject = stream || null; if (a.current) a.current.srcObject = stream || null; }, [stream]);
  const hasVideo = !!stream?.getVideoTracks().some((t) => t.readyState === "live");
  return (
    <div className="gc-tile">
      <audio ref={a} autoPlay />
      {hasVideo ? <video ref={v} autoPlay playsInline /> : <Avatar name={leg.name} src={leg.avatar} size={84} />}
      <div className="gc-name">{leg.name}{leg.state !== "connected" ? " · " + (leg.state === "calling" ? "ringing…" : "connecting…") : ""}</div>
    </div>
  );
}

export default function CallManager({ flash }) {
  // Every call "leg" (one connection to one person) by sid. A 1:1 call is one
  // leg; a group call is one leg per other person, sharing the group id.
  const [legs, setLegs] = useState({});
  const [streams, setStreams] = useState({}); // sid -> remote MediaStream
  const [muted, setMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [ended, setEnded] = useState(null); // last call that ended, shown for a moment
  const pcs = useRef(new Map()); // sid -> { pc, cands, sentOffer }
  const localRef = useRef(null);
  const remoteRef = useRef(null);
  const audioRef = useRef(null);
  const streamRef = useRef(null);
  const streamWait = useRef(null);
  const legsRef = useRef({});
  legsRef.current = legs;

  const live = Object.values(legs).filter((c) => c.state !== "ended");
  // What the screen shows: a group call we're in, a group call ringing us, or a 1:1 call.
  const joinedGroup = live.find((c) => c.group && c.state !== "ringing")?.group?.id;
  const ringingGroup = !joinedGroup && live.find((c) => c.group && c.state === "ringing")?.group?.id;
  const groupId = joinedGroup || ringingGroup;
  const groupLegs = groupId ? live.filter((c) => c.group?.id === groupId) : [];
  const single = !groupId ? live.find((c) => !c.group) : null;

  const stopLocal = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    streamWait.current = null;
    setMuted(false);
    setCamOff(false);
  };
  const closeLeg = (sid) => {
    const l = pcs.current.get(sid);
    l?.pc.close();
    pcs.current.delete(sid);
    setStreams((p) => { const n = { ...p }; delete n[sid]; return n; });
    if (!pcs.current.size && !Object.values(legsRef.current).some((c) => c.sid !== sid && c.state !== "ended" && c.state !== "ringing")) stopLocal();
  };

  // One microphone/camera for all legs.
  const localStream = (video) => {
    if (streamRef.current) return Promise.resolve(streamRef.current);
    if (streamWait.current) return streamWait.current;
    streamWait.current = (async () => {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { width: 1280, height: 720 } : false });
      } catch (e) {
        if (!video) throw e;
        flash("Camera not available, continuing with audio only");
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
      streamRef.current = stream;
      if (localRef.current) localRef.current.srcObject = stream;
      return stream;
    })();
    return streamWait.current;
  };

  const makePc = async (sid, video) => {
    const iceServers = await rpc("callIceServers").catch(() => []);
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    const leg = { pc, cands: [], sentOffer: false };
    pcs.current.set(sid, leg);
    pc.onicecandidate = (e) => {
      // Candidates found after we already sent our offer/answer go out one by one.
      if (e.candidate && leg.sentOffer) rpc("callCandidate", { sid, mid: e.candidate.sdpMid, candidate: e.candidate.candidate }).catch(() => {});
    };
    pc.ontrack = (e) => {
      const [stream] = e.streams;
      if (!stream) return;
      setStreams((p) => ({ ...p, [sid]: stream }));
      if (!legsRef.current[sid]?.group) {
        if (remoteRef.current) remoteRef.current.srcObject = stream;
        if (audioRef.current) audioRef.current.srcObject = stream;
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") rpc("callConnected", { sid }).catch(() => {});
      if (pc.connectionState === "failed") {
        flash(legsRef.current[sid]?.group ? `Couldn't connect to ${legsRef.current[sid]?.name || "someone"} in the call.` : "The call couldn't connect. Your server may need a TURN relay for calls across networks.", "error");
        rpc("callHangup", { sid, reason: "failed" }).catch(() => {});
      }
    };
    const stream = await localStream(video);
    for (const t of stream.getTracks()) pc.addTrack(t, stream);
    return pc;
  };

  const flushCands = async (sid) => {
    const l = pcs.current.get(sid);
    if (!l?.pc.remoteDescription) return;
    for (const c of l.cands.splice(0)) await l.pc.addIceCandidate(c).catch(() => {});
  };

  useEffect(() => {
    const offs = [
      on("call", (c) => {
        const prev = legsRef.current;
        // A 1:1 call ringing while we're already in another call is answered "busy" by the core; ignore it here.
        if (c.state === "ended") {
          closeLeg(c.sid);
          setLegs((p) => { const n = { ...p }; if (n[c.sid]) n[c.sid] = { ...n[c.sid], ...c }; return n; });
          const stillLive = Object.values(prev).filter((x) => x.sid !== c.sid && x.state !== "ended");
          const wasShown = prev[c.sid];
          if (wasShown && !stillLive.some((x) => (c.group ? x.group?.id === c.group.id : !x.group))) {
            setEnded({ ...wasShown, ...c });
            setTimeout(() => setEnded((e) => (e?.sid === c.sid ? null : e)), 1800);
          }
          setTimeout(() => setLegs((p) => { if (p[c.sid]?.state !== "ended") return p; const n = { ...p }; delete n[c.sid]; return n; }), 2000);
          return;
        }
        setLegs((p) => ({ ...p, [c.sid]: { ...p[c.sid], ...c } }));
      }),
      on("callSignal", async (sig) => {
        const c = legsRef.current[sig.sid];
        if (!c) return;
        try {
          if (sig.type === "makeOffer") {
            const pc = await makePc(sig.sid, c.video);
            await pc.setLocalDescription(await pc.createOffer());
            await waitIce(pc);
            await rpc("callOffer", { sid: sig.sid, sdp: pc.localDescription.sdp });
            pcs.current.get(sig.sid).sentOffer = true;
          } else if (sig.type === "remoteOffer") {
            const pc = await makePc(sig.sid, sig.video ?? c.video);
            await pc.setRemoteDescription({ type: "offer", sdp: sig.sdp });
            await flushCands(sig.sid);
            await pc.setLocalDescription(await pc.createAnswer());
            await waitIce(pc);
            await rpc("callAnswer", { sid: sig.sid, sdp: pc.localDescription.sdp });
            pcs.current.get(sig.sid).sentOffer = true;
          } else if (sig.type === "remoteAnswer") {
            await pcs.current.get(sig.sid)?.pc.setRemoteDescription({ type: "answer", sdp: sig.sdp });
            await flushCands(sig.sid);
          } else if (sig.type === "remoteCandidate") {
            const l = pcs.current.get(sig.sid);
            if (l) { l.cands.push({ candidate: sig.candidate, sdpMid: sig.mid }); await flushCands(sig.sid); }
          }
        } catch (e) {
          flash("Call problem: " + e.message, "error");
          rpc("callHangup", { sid: sig.sid, reason: "failed" }).catch(() => {});
        }
      }),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  // Keep the local preview attached when the screen re-renders.
  useEffect(() => { if (localRef.current && streamRef.current && localRef.current.srcObject !== streamRef.current) localRef.current.srcObject = streamRef.current; });

  // Ringing sounds
  const ringKind = ringingGroup ? "in" : single?.state === "ringing" && single.direction === "in" ? "in" : single?.state === "calling" || (joinedGroup && groupLegs.every((c) => c.state === "calling")) ? "out" : null;
  useEffect(() => { if (ringKind) return tone(ringKind); }, [ringKind]);

  // Call timer
  const connectedAt = single?.state === "connected" ? single.connectedAt || Date.now() : joinedGroup ? Math.min(...groupLegs.filter((c) => c.connectedAt).map((c) => c.connectedAt), Infinity) : null;
  useEffect(() => {
    if (!connectedAt || connectedAt === Infinity) return;
    const t = setInterval(() => setElapsed((Date.now() - connectedAt) / 1000), 500);
    return () => clearInterval(t);
  }, [connectedAt]);

  const controls = (video, onHang) => (
    <>
      <button className={"cbtn" + (muted ? " on" : "")} title={muted ? "Unmute" : "Mute"} onClick={() => { const m = !muted; setMuted(m); streamRef.current?.getAudioTracks().forEach((t) => (t.enabled = !m)); }}><Icon name={muted ? "mic-off" : "mic"} /></button>
      {video && <button className={"cbtn" + (camOff ? " on" : "")} title={camOff ? "Turn camera on" : "Turn camera off"} onClick={() => { const v = !camOff; setCamOff(v); streamRef.current?.getVideoTracks().forEach((t) => (t.enabled = !v)); }}><Icon name="video" /></button>}
      <button className="cbtn red" onClick={onHang} title="Hang up"><Icon name="phone-off" /></button>
    </>
  );

  // ---- group call ----
  if (groupId) {
    const first = groupLegs[0];
    const video = groupLegs.some((c) => c.video);
    if (ringingGroup) {
      const callers = [...new Set(groupLegs.map((c) => c.name))];
      return (
        <div className="call-screen">
          <div className="call-info">
            <Avatar name={first.groupName} size={110} group />
            <h2>{first.groupName}</h2>
            <div className="call-status">{callers.join(", ")} {callers.length > 1 ? "are" : "is"} calling the group{video ? " (video)" : ""}</div>
          </div>
          <div className="call-buttons">
            <button className="cbtn red" onClick={() => rpc("groupCallHangup", { group: groupId }).catch(() => {})} title="Decline"><Icon name="phone-off" /></button>
            <button className="cbtn green" onClick={() => rpc("groupCallAccept", { group: groupId }).catch((e) => flash(e.message, "error"))} title="Join"><Icon name={video ? "video" : "phone"} /></button>
          </div>
        </div>
      );
    }
    const people = groupLegs.length;
    const anyConnected = groupLegs.some((c) => c.state === "connected");
    return (
      <div className="call-screen group">
        <div className="gc-head"><b>{first.groupName}</b> · {anyConnected ? fmtDuration(elapsed) : "Calling…"} · {people + 1} people</div>
        <div className={"gc-grid n" + Math.min(people, 6)}>
          {groupLegs.map((c) => <Tile key={c.sid} leg={c} stream={streams[c.sid]} />)}
        </div>
        {video && <video ref={localRef} className="local" autoPlay playsInline muted style={{ display: camOff ? "none" : "block" }} />}
        <div className="call-buttons">{controls(video, () => rpc("groupCallHangup", { group: groupId }).catch(() => {}))}</div>
      </div>
    );
  }

  // ---- 1:1 call ----
  const call = single || (ended && !ended.group ? ended : null);
  if (!call) {
    if (ended?.group) return <div className="call-screen"><div className="call-info"><h2>{ended.groupName}</h2><div className="call-status">Call ended</div></div><div /></div>;
    return null;
  }
  const hang = () => rpc("callHangup", { sid: call.sid }).catch(() => {});
  const status = {
    calling: call.ringing ? "Ringing…" : "Calling…",
    ringing: call.video ? "Incoming video call" : "Incoming voice call",
    connecting: "Connecting…",
    connected: fmtDuration(elapsed),
    ended: ({ declined: "Declined", timeout: "No answer", busy: "Busy", missed: "Missed call", failed: "Call failed", "answered elsewhere": "Answered on another device" })[call.reason] || "Call ended",
  }[call.state];
  const showVideo = call.video && (call.state === "connected" || call.state === "connecting");

  return (
    <div className={"call-screen" + (showVideo ? " video" : "")}>
      <audio ref={audioRef} autoPlay />
      {call.video && <video ref={remoteRef} className="remote" autoPlay playsInline style={{ display: showVideo ? "block" : "none" }} />}
      {call.video && <video ref={localRef} className="local" autoPlay playsInline muted style={{ display: showVideo && !camOff ? "block" : "none" }} />}
      <div className="call-info">
        {!showVideo && <Avatar name={call.name} src={call.avatar} size={110} />}
        <h2>{call.name}</h2>
        <div className="call-status">{status}</div>
      </div>
      <div className="call-buttons">
        {call.state === "ringing" && call.direction === "in" ? (
          <>
            <button className="cbtn red" onClick={hang} title="Decline"><Icon name="phone-off" /></button>
            <button className="cbtn green" onClick={() => rpc("callAccept", { sid: call.sid }).catch((e) => flash(e.message, "error"))} title="Answer"><Icon name={call.video ? "video" : "phone"} /></button>
          </>
        ) : call.state !== "ended" ? controls(call.video, hang) : null}
      </div>
    </div>
  );
}
