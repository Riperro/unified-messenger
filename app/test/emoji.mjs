// SPDX-License-Identifier: AGPL-3.0-or-later
// Emoji helpers: search, skin tones, :codes:, text faces, word hints, big emoji.
import { loadEmoji, ALL, GROUPS, bigEmojiCount, convertEmoticon, search, shortcodeAt, shortcodeOf, suggestFor, withTone } from "../ui/src/emoji.js";
await loadEmoji();
let pass = 0, fail = 0; const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); cond ? pass++ : fail++; };
check("every emoji in nine categories", GROUPS.length === 9 && ALL.length > 1800);
check("search by name", search("pizza")[0]?.e === "🍕");
check("search by everyday word", search("lol").some((x) => x.e === "😂"));
check("shorter names first", search("fire")[0]?.e === "🔥");
check("skin tone on a hand", withTone("👍", 3) === "👍🏽");
check("skin tone on a person doing something", withTone("🧑‍💻", 5) === "🧑🏿‍💻");
check("no tone on a face", withTone("😀", 3) === "😀");
check("text face turns into emoji", convertEmoticon("hi :) ", 6)?.value === "hi 🙂 ");
check("heart", convertEmoticon("<3 ", 3)?.value === "❤️ ");
check("links are left alone", convertEmoticon("http://x ", 9) === null && convertEmoticon("a:) ", 4) === null);
check(":code found", shortcodeAt("hi :fir", 7)?.query === "fir" && shortcodeAt("10:30", 5) === null);
check(":code name", shortcodeOf(search("thumbs up")[0]) === ":thumbs_up:");
check("word hint", suggestFor("pizza").some((x) => x.e === "🍕") && suggestFor("the").length === 0);
check("big emoji", bigEmojiCount("😂") === 1 && bigEmojiCount("👍🏽 ❤️") === 2 && bigEmojiCount("🇺🇸") === 1 && bigEmojiCount("hi 😂") === 0 && bigEmojiCount("😂😂😂😂") === 0 && bigEmojiCount("123") === 0);
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
