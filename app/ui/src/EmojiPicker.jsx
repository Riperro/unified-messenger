// SPDX-License-Identifier: AGPL-3.0-or-later
// The full emoji picker, used in the message box and for reacting with any
// emoji: search, recently used, every category, skin tones (a default for all,
// or right-click / press and hold one emoji to pick a tone just for it), and
// arrow keys to move around.
import { useEffect, useMemo, useRef, useState } from "react";
import { GROUPS, loadEmoji, TONES, TONE_NAMES, getOwnTone, getTone, infoFor, noteUsed, recent, search, setOwnTone, setTone, shortcodeOf, stripTone, toned, visible, withTone } from "./emoji.js";

export function EmojiPicker({ onPick, emojiStyle, autoFocus, keepOpen }) {
  const [loaded, setLoaded] = useState(GROUPS.length > 0);
  useEffect(() => { if (!loaded) loadEmoji().then(() => setLoaded(true)); }, [loaded]);
  const [q, setQ] = useState("");
  const [tone, setToneState] = useState(getTone());
  const [toneMenu, setToneMenu] = useState(false);
  const [own, setOwn] = useState(null); // { e, x, y } tone choice for one emoji
  const [hoverX, setHoverX] = useState(null);
  const [recents, setRecents] = useState(recent());
  const [active, setActive] = useState(0);
  const scroller = useRef(null);
  const searchRef = useRef(null);
  const press = useRef(null);

  useEffect(() => { if (autoFocus) searchRef.current?.focus(); }, [autoFocus]);

  const pick = (e) => {
    noteUsed(e);
    if (keepOpen) setRecents(recent());
    onPick(e);
  };
  const results = useMemo(() => (q.trim() ? search(q, emojiStyle) : null), [q, emojiStyle, loaded]);
  const sections = useMemo(() => {
    if (results) return [{ name: results.length ? "Search results" : "No emoji match that", icon: "🔎", list: results.map((x) => x.e) }];
    const s = [];
    if (recents.length) s.push({ name: "Recently used", icon: "🕘", list: recents, raw: true });
    for (const g of GROUPS) s.push({ name: g.name, icon: g.icon, list: g.emojis.filter((x) => visible(x, emojiStyle)).map((x) => x.e) });
    return s;
  }, [results, recents, emojiStyle, loaded]); // eslint-disable-line

  const show = (e, raw) => (raw ? e : toned(e));
  const jump = (i) => {
    const el = scroller.current?.querySelector(`[data-sec="${i}"]`);
    if (el) scroller.current.scrollTo({ top: el.offsetTop, behavior: "smooth" });
    setActive(i);
  };
  const onScroll = () => {
    const box = scroller.current;
    if (!box || results) return;
    const secs = [...box.querySelectorAll("[data-sec]")];
    let cur = 0;
    for (const s of secs) if (s.offsetTop <= box.scrollTop + 8) cur = +s.dataset.sec;
    setActive(cur);
  };

  // Right-click, or press and hold, on an emoji that takes a skin tone.
  const toneFor = (ev, e) => {
    if (!infoFor(stripTone(e))?.tone) return false;
    ev.preventDefault();
    const r = ev.currentTarget.getBoundingClientRect();
    const box = scroller.current.getBoundingClientRect();
    const above = r.top - box.top - 46;
    // Above the emoji when there's room, otherwise just below it.
    const y = (above >= 0 ? above : r.bottom - box.top + 4) + scroller.current.scrollTop;
    setOwn({ e: stripTone(e), x: Math.min(Math.max(r.left - box.left - 90, 0), box.width - 230), y });
    return true;
  };

  // Arrow keys move between emoji; Enter picks.
  const onGridKey = (ev) => {
    const btns = [...scroller.current.querySelectorAll("button.em")];
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    const cols = Math.max(1, Math.round(btns[i].parentElement.clientWidth / btns[i].offsetWidth));
    const move = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[ev.key];
    if (move) {
      ev.preventDefault();
      const n = i + move;
      if (n < 0) return searchRef.current?.focus();
      btns[Math.min(n, btns.length - 1)]?.focus();
    }
  };

  return (
    <div className="emoji-picker" onKeyDown={onGridKey}>
      <div className="ep-top">
        <input ref={searchRef} className="ep-search" placeholder="Search emoji" value={q} aria-label="Search emoji"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); scroller.current?.querySelector("button.em")?.focus(); }
            if (e.key === "Enter" && results?.[0]) { e.preventDefault(); pick(toned(results[0].e)); if (keepOpen) setQ(""); }
            if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); }
          }} />
        <div className="ep-tone-wrap">
          <button className="ep-tone" title={`Skin tone: ${TONE_NAMES[tone]}`} aria-label="Skin tone" onClick={() => setToneMenu((v) => !v)}>{withTone("✋", tone)}</button>
          {toneMenu && (
            <div className="ep-tones" role="menu">
              {TONES.map((_, i) => <button key={i} className={i === tone ? "on" : ""} title={TONE_NAMES[i]} onClick={() => { setTone(i); setToneState(i); setToneMenu(false); }}>{withTone("✋", i)}</button>)}
            </div>
          )}
        </div>
      </div>
      {!results && (
        <div className="ep-cats" role="tablist">
          {sections.map((s, i) => <button key={s.name} role="tab" aria-selected={active === i} className={active === i ? "on" : ""} title={s.name} onClick={() => jump(i)}>{s.icon}</button>)}
        </div>
      )}
      <div className="ep-scroll" ref={scroller} onScroll={onScroll}>
        {sections.map((s, i) => (
          <section key={s.name} data-sec={i}>
            <div className="ep-head">{s.name}</div>
            <div className="ep-grid">
              {s.list.map((e) => {
                const shown = show(e, s.raw);
                return (
                  <button key={e} className="em" title={infoFor(stripTone(e))?.name || ""}
                    onClick={() => { if (press.current === "held") { press.current = null; return; } pick(shown); }}
                    onContextMenu={(ev) => toneFor(ev, e)}
                    onPointerDown={(ev) => { const t = ev.currentTarget; press.current = setTimeout(() => { if (toneFor({ preventDefault() {}, currentTarget: t }, e)) press.current = "held"; }, 450); }}
                    onPointerUp={() => { if (press.current !== "held") clearTimeout(press.current); }}
                    onPointerLeave={() => { if (press.current !== "held") clearTimeout(press.current); }}
                    onMouseEnter={() => setHoverX(stripTone(e))} onFocus={() => setHoverX(stripTone(e))}>{shown}</button>
                );
              })}
            </div>
          </section>
        ))}
        {own && (
          <div className="ep-own" style={{ left: own.x, top: own.y }} onMouseLeave={() => setOwn(null)}>
            {TONES.map((_, i) => <button key={i} className={(getOwnTone(own.e) ?? -1) === i ? "on" : ""} title={TONE_NAMES[i]} onClick={() => { setOwnTone(own.e, i); setOwn(null); press.current = null; pick(withTone(own.e, i)); }}>{withTone(own.e, i)}</button>)}
          </div>
        )}
      </div>
      <div className="ep-foot">{hoverX ? <><span className="ep-big">{toned(hoverX)}</span><span className="ellipsis">{infoFor(hoverX)?.name}</span><span className="muted small">{infoFor(hoverX) ? shortcodeOf(infoFor(hoverX)) : ""}</span></> : <span className="muted small">Right-click or press and hold an emoji for its skin tones</span>}</div>
    </div>
  );
}
