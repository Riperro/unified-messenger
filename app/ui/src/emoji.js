// SPDX-License-Identifier: AGPL-3.0-or-later
// Everything about emoji that isn't drawing: the full list by category,
// search, skin tones, recently used, :shortcodes:, text faces like :) and
// "is this message only emoji?" for big emoji.

export const GROUP_ICONS = ["🙂", "👋", "🐻", "🍔", "✈️", "⚽", "💡", "💕", "🏳️"];
export const TONES = ["", "🏻", "🏼", "🏽", "🏾", "🏿"];
export const TONE_NAMES = ["Default", "Light", "Medium-light", "Medium", "Medium-dark", "Dark"];

// The newest emoji need the app's own emoji font; with the computer's font they'd show as boxes.
const SYSTEM_MAX_VERSION = 15.0;

// The emoji list (about 170 KB) loads on its own, after the window is up,
// so it doesn't slow the start. Everything below works (with nothing found)
// until it has arrived.
/** [{ name, icon, emojis: [{ e, name, tone, ver, words }] }] */
export let GROUPS = [];
export let ALL = [];
let BY_EMOJI = new Map();
let loading = null;
export function loadEmoji() {
  return (loading ||= import("./emoji-data.json", { with: { type: "json" } }).then(({ default: DATA }) => {
    GROUPS = DATA.map((g, i) => ({
      name: g.name,
      icon: GROUP_ICONS[i] || "•",
      emojis: g.emojis.map(([e, name, tone, ver, words]) => ({ e, name, tone: !!tone, ver, words: words ? words.split("|") : [] })),
    }));
    ALL = GROUPS.flatMap((g) => g.emojis);
    BY_EMOJI = new Map(ALL.map((x) => [x.e, x]));
    wordIndex = null;
    return true;
  }));
}
export const infoFor = (e) => BY_EMOJI.get(e) || BY_EMOJI.get(e.replace(/\uFE0F/g, "")) || BY_EMOJI.get(stripTone(e));

export function visible(x, style) {
  return style !== "system" || x.ver <= SYSTEM_MAX_VERSION;
}

/** Search by name and by the everyday words people use for it ("lol", "love", "pizza"). */
export function search(q, style, limit = 80) {
  q = q.trim().toLowerCase().replace(/_/g, " ");
  if (!q) return [];
  const scored = [];
  for (const x of ALL) {
    if (!visible(x, style)) continue;
    let s = 0;
    if (x.name === q) s = 100;
    else if (x.name.startsWith(q)) s = 80;
    else if (x.name.split(/[\s:-]+/).some((w) => w.startsWith(q))) s = 60;
    else if (x.words.some((w) => w === q)) s = 55;
    else if (x.words.some((w) => w.startsWith(q))) s = 40;
    else if (x.name.includes(q)) s = 30;
    else if (q.length > 2 && x.words.some((w) => w.includes(q))) s = 10;
    if (s) scored.push([s, x]);
  }
  return scored.sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length).slice(0, limit).map(([, x]) => x);
}

// Word typed in the message box -> emoji for it, like Gboard's suggestion strip.
let wordIndex = null;
export function suggestFor(word, style) {
  word = word.toLowerCase();
  if (word.length < 3 || !/^[a-z]+$/.test(word)) return [];
  if (!wordIndex) {
    wordIndex = new Map();
    const STOP = new Set(["the", "and", "with", "for", "from", "out", "off", "over", "under", "its", "his", "her", "you", "are", "not", "but", "button", "symbol", "sign", "mark"]);
    const add = (w, x) => { if (w.length < 3 || STOP.has(w)) return; const l = wordIndex.get(w) || []; if (!l.includes(x) && l.length < 8) l.push(x); wordIndex.set(w, l); };
    for (const x of ALL) {
      for (const w of x.name.split(/[\s:-]+/)) add(w, x);
      for (const w of x.words) if (!w.includes(" ")) add(w, x);
    }
    // Plurals: "cats", "dogs", "pizzas".
    for (const [w, l] of [...wordIndex]) if (!wordIndex.has(w + "s")) wordIndex.set(w + "s", l);
  }
  return (wordIndex.get(word) || []).filter((x) => visible(x, style)).slice(0, 6);
}

// ---------- skin tones ----------
// Code points that take a skin tone (Unicode's Emoji_Modifier_Base list).
const BASES = [[0x261d], [0x26f9], [0x270a, 0x270d], [0x1f385], [0x1f3c2, 0x1f3c4], [0x1f3c7], [0x1f3ca, 0x1f3cc], [0x1f442, 0x1f443], [0x1f446, 0x1f450], [0x1f466, 0x1f478], [0x1f47c], [0x1f481, 0x1f483], [0x1f485, 0x1f487], [0x1f48f], [0x1f491], [0x1f4aa], [0x1f574, 0x1f575], [0x1f57a], [0x1f590], [0x1f595, 0x1f596], [0x1f645, 0x1f647], [0x1f64b, 0x1f64f], [0x1f6a3], [0x1f6b4, 0x1f6b6], [0x1f6c0], [0x1f6cc], [0x1f90c], [0x1f90f], [0x1f918, 0x1f91f], [0x1f926], [0x1f930, 0x1f939], [0x1f93c, 0x1f93e], [0x1f977], [0x1f9b5, 0x1f9b6], [0x1f9b8, 0x1f9b9], [0x1f9bb], [0x1f9cd, 0x1f9cf], [0x1f9d1, 0x1f9dd], [0x1fac3, 0x1fac5], [0x1faf0, 0x1faf8]];
const isBase = (cp) => BASES.some(([a, b = a]) => cp >= a && cp <= b);

export function stripTone(e) { return e.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, ""); }

/** Put a skin tone (1-5) on an emoji that takes one, on every person or hand in it. */
export function withTone(e, tone) {
  const x = BY_EMOJI.get(e);
  if (!tone || !x?.tone) return e;
  return e.split("\u200D").map((part) => {
    const cps = [...part];
    const cp = cps[0]?.codePointAt(0);
    if (!isBase(cp)) return part;
    const rest = cps.slice(1).join("").replace(/^\uFE0F/, "");
    return cps[0] + TONES[tone] + rest;
  }).join("\u200D");
}

const LS = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const SAVE = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

export const getTone = () => LS("um.emoji.tone", 0);
export const setTone = (t) => SAVE("um.emoji.tone", t);
// A tone picked for one emoji (right-click or long-press it) wins over the default, like Gboard.
export const getOwnTone = (e) => LS("um.emoji.tones", {})[e];
export function setOwnTone(e, t) { const m = LS("um.emoji.tones", {}); m[e] = t; SAVE("um.emoji.tones", m); }
export function toned(e) { const own = getOwnTone(e); return withTone(e, own ?? getTone()); }

// ---------- recently used ----------
export function recent(limit = 32) {
  const r = LS("um.emoji.recent", []);
  return Array.isArray(r) ? r.slice(0, limit) : [];
}
export function noteUsed(e) {
  if (!e) return;
  const base = stripTone(e);
  const r = recent(60).filter((x) => stripTone(x) !== base);
  SAVE("um.emoji.recent", [e, ...r].slice(0, 60));
}
export function noteUsedInText(text) {
  for (const e of emojisIn(text).slice(0, 10)) noteUsed(e);
}

// ---------- reading text ----------
const seg = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const PICTO = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const graphemes = (s) => (seg ? [...seg.segment(s)].map((x) => x.segment) : [...s]);
export const isEmojiGrapheme = (g) => PICTO.test(g);
export function emojisIn(text) { return graphemes(text || "").filter(isEmojiGrapheme); }

/** 1 to 3 emoji and nothing else: shown big without a bubble, like WhatsApp and Telegram. */
export function bigEmojiCount(text) {
  const t = (text || "").replace(/\s+/g, "");
  if (!t || t.length > 40) return 0;
  const g = graphemes(t);
  if (g.length > 3 || !g.every(isEmojiGrapheme)) return 0;
  return g.length;
}

// Text faces turned into emoji as you type (Settings → Chats can turn this off).
export const EMOTICONS = {
  ":)": "🙂", ":-)": "🙂", "(:": "🙂", ":D": "😄", ":-D": "😄", "xD": "😆", "XD": "😆", ";)": "😉", ";-)": "😉",
  ":(": "🙁", ":-(": "🙁", ":'(": "😢", ":P": "😛", ":p": "😛", ":-P": "😛", ";P": "😜", ":O": "😮", ":o": "😮", ":-O": "😮",
  ":*": "😘", ":-*": "😘", "<3": "❤️", "</3": "💔", "B)": "😎", "8)": "😎", ":|": "😐", ":-|": "😐", ":/": "😕", ":-/": "😕",
  ":$": "😳", "^_^": "😊", "^^": "😊", "-_-": "😑", "o_O": "😳", "O_o": "😳", ">:(": "😠", ":@": "😠", "<(^_^)>": "🤗",
};
const EMO_KEYS = Object.keys(EMOTICONS).sort((a, b) => b.length - a.length);

/** If the text just typed ends with "<face><space>", swap the face. Returns the new text and caret, or null. */
export function convertEmoticon(value, caret) {
  const before = value.slice(0, caret);
  if (!/\s$/.test(before)) return null;
  const head = before.slice(0, -1);
  for (const k of EMO_KEYS) {
    if (!head.endsWith(k)) continue;
    const start = head.length - k.length;
    if (start > 0 && !/\s/.test(head[start - 1])) return null; // part of a word or a link
    const e = EMOTICONS[k];
    const next = head.slice(0, start) + e + before.slice(-1) + value.slice(caret);
    return { value: next, caret: start + e.length + 1 };
  }
  return null;
}

/** ":fire" before the caret -> matches for the :shortcode: list. */
export function shortcodeAt(value, caret) {
  const m = value.slice(0, caret).match(/(^|[\s(])(:[a-z0-9_+-]{2,})$/i);
  if (!m) return null;
  return { start: caret - m[2].length, query: m[2].slice(1) };
}
export const shortcodeOf = (x) => ":" + x.name.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "").toLowerCase() + ":";

export const DEFAULT_QUICK = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
