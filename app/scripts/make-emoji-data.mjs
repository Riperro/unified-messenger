// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds ui/src/emoji-data.json from two MIT-licensed lists: unicode-emoji-json
// (every emoji, its group and whether it takes a skin tone) and emojilib
// (search words). Run it again after updating either package:
//   node scripts/make-emoji-data.mjs
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const groups = require("unicode-emoji-json/data-by-group.json");
const words = require("emojilib/dist/emoji-en-US.json");
const SHORT = { "Smileys & Emotion": "Smileys", "People & Body": "People", "Animals & Nature": "Animals and nature", "Food & Drink": "Food and drink", "Travel & Places": "Travel and places", "Activities": "Activities", "Objects": "Objects", "Symbols": "Symbols", "Flags": "Flags" };
const out = groups.map((g) => ({
  name: SHORT[g.name] || g.name,
  // [emoji, name, takes skin tone (1/0), emoji version, search words]
  emojis: g.emojis.map((e) => {
    const extra = (words[e.emoji] || []).map((w) => w.toLowerCase().replace(/_/g, " ")).filter((w) => w !== e.name && /^[\w .'&-]+$/.test(w));
    return [e.emoji, e.name, e.skin_tone_support ? 1 : 0, +e.emoji_version, [...new Set(extra)].join("|")];
  }),
}));
fs.writeFileSync(new URL("../ui/src/emoji-data.json", import.meta.url), JSON.stringify(out));
console.log("emoji:", out.reduce((n, g) => n + g.emojis.length, 0));
