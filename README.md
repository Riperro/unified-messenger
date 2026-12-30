# Unified Messenger

One desktop app for your chats: **XMPP, WhatsApp and Google Messages** (your
phone's texts) in the same window. Once you use more than one, a dark side bar
on the left has a button for each network (and each XMPP account) with its
unread count. **Keep networks separate** (the switch at the top of that side
bar, also in Settings → Chats, on to begin with) keeps each network on its own,
like separate apps, with no All list; the app opens on the one you used last.
Turn it off to get an All list where every chat has a coloured label such as
"WhatsApp".

The number on the taskbar and tray counts only messages you've received and
not read, across all networks. A message you send, here or from your phone,
never counts, and everything before it in that chat counts as read.

## Run it on Windows

**Best:** run `UnifiedMessenger-0.5.0-setup.exe` from the Releases page. It
installs for you only (no admin needed), adds the app to the Start menu and
updates itself. **Or** run `UnifiedMessenger-0.5.0-portable.exe`, which needs
no install but doesn't update itself. Neither is code-signed, so Windows SmartScreen may warn you the first time:
click **More info → Run anyway**.

**From source** (needs [Node.js 22 or newer](https://nodejs.org)):

```bat
cd app
npm install
npm start
```

`npm start` builds the window and opens the app. `npm run dist` builds the
portable `.exe` into `app\release\` (`npm run dist:linux` for the Linux
AppImage and `.deb`).

You can also run the app's core alone and use it in a browser:
`npm run core`, then open the address it prints.

### Pop-ups, the tray and unread numbers on Windows

Closing the window keeps the app running in the system tray (by the clock), so
messages keep coming. The tray icon and the taskbar button show the number of
unread messages (1, 2, 3… up to 99+). Right-click the tray icon and choose
**Quit** to close it for good.

- **Pop-ups:** Windows only shows message pop-ups for apps in the Start menu.
  The portable copy isn't there until you add it, so the app offers **Add to
  Start menu** the first time (also in Settings → Desktop). Keep the `.exe`
  in the same place afterwards, since the Start menu entry points to it.
- **Tray icon hidden?** Windows 11 tucks new tray icons behind the **^**
  arrow. Drag it from there onto the taskbar, or turn it on in Windows Settings →
  Personalization → Taskbar → Other system tray icons.

## Run it on Linux

Download `UnifiedMessenger-0.5.0-x86_64.AppImage`, make it runnable and open it:

```sh
chmod +x UnifiedMessenger-0.5.0-x86_64.AppImage
./UnifiedMessenger-0.5.0-x86_64.AppImage
```

If it complains about FUSE, install `libfuse2` (Ubuntu/Debian:
`sudo apt install libfuse2`) or run it with `--appimage-extract-and-run`.
App data lives in `~/.config/Unified Messenger/data`. Some desktops (GNOME)
hide tray icons; if you close the window, open the app again to bring it
back, or turn off "Keep running in the tray" in Settings.

On Ubuntu or Debian you can install the `.deb` instead, which adds the app
to your menu: `sudo apt install ./unified-messenger_0.5.0_amd64.deb`.

Build it yourself with `npm run dist:linux` in `app/`.

## Updates

Get new versions from the repository's Releases page on GitHub. The installed
Windows app and the Linux AppImage check there every few hours, download a
new version in the background and install it the next time the app starts
(or press "Restart to update" in the side bar). The portable `.exe` and the
`.deb` can't replace themselves, so they show that a new version is out and
link its download page. Turn this off in Settings → Desktop.

## Run it on Android

Install `UnifiedMessenger-<version>-android-arm64.apk` on the phone (allow
installing from your browser or file manager when Android asks). It isn't on
the Play Store. The phone app has all three networks, with the same screens
as on the computer, and stays connected in the background so messages arrive
with the app closed. Android shows a small "Unified Messenger is connected"
notification for that; you can hide it in Android's notification settings.

The phone app is a separate device for each network: link WhatsApp and Google
Messages again on the phone, and sign in to XMPP again. Needs Android 8 or
newer on a 64-bit phone (nearly every phone from the last several years).

## If something goes wrong

Open **Settings → Help**: **Show recent errors**, **Open log folder**, or
**Copy for a bug report** (copies the app version and the latest errors, ready
to paste into a message). The app writes two files in its data folder's
`logs` folder: `app.log` (sign-ins, connections, warnings and errors) and
`errors.log` (errors only). Passwords, keys and tokens are blanked out before
anything is written. Each file is kept under 2 MB, with the previous one kept
as `.1` and `.2`. The folder is
(`%APPDATA%\Unified Messenger\data\logs` on Windows,
`~/.config/Unified Messenger/data/logs` on Linux). Send `errors.log` along with
what you were doing.

## Sign in

Use any XMPP account (`name@server`) and its password, or pick **Create
account** to make a new one on a server that allows sign-ups. If the server isn't
found automatically, click **Show advanced options** and enter the server's
address, for example `xmpp://chat.example.org:5222`.

For everything below to work, the server needs these standard features. Most
modern servers (Prosody 0.12+, ejabberd 23+) have them on:

| Server feature | What it gives you |
| --- | --- |
| Message archive (XEP-0313) | History, and messages that came while you were offline |
| Carbons (XEP-0280) | Your phone and this PC both see every chat |
| File upload (XEP-0363) | Photos, videos, voice notes, files |
| PEP / personal storage (XEP-0163) | Encryption keys, avatars, group list |
| Group chats with archive (XEP-0045 + MUC MAM) | WhatsApp-style groups |
| Stream management (XEP-0198) | Nothing lost on flaky Wi-Fi |

Your password is encrypted with your Windows login (DPAPI) before it's saved.
App data lives in `%APPDATA%\Unified Messenger\data` (`%APPDATA%\unified-messenger\data` when run from source).

## WhatsApp

Open the **⋮** menu and choose **Link WhatsApp** (or Settings → Accounts).
Tick the box, click **Link WhatsApp**, then on your phone go to WhatsApp →
**Settings → Linked devices → Link a device** and scan the code. If scanning
is awkward, choose **Use my phone number** and type the 8-character code your
phone asks for instead.

Your WhatsApp chats then show in the same list with a grey **WhatsApp** label, with the
recent history your phone sends. You can read and reply, send photos, files
and voice notes, react, edit, delete for everyone, and see ticks and typing.
Start a new WhatsApp chat from **New chat** by phone number. Group admin
tasks, calls and status updates stay on your phone for now.

> **Heads up:** this uses an unofficial WhatsApp connection (the open-source
> [whatsmeow](https://github.com/tulir/whatsmeow) library, the same one other
> bridges use). WhatsApp's terms don't allow unofficial apps and WhatsApp has
> banned numbers it caught using them. Try it with a spare number first.

To unlink: Settings → Accounts → WhatsApp → Manage → **Unlink WhatsApp**
(or remove "Unified Messenger" from Linked devices on your phone).

The WhatsApp part runs as a small helper program (`resources\bridge\um-bridge.exe`)
that only starts once you link WhatsApp or pair Google Messages.

## Google Messages (texts)

Open the **⋮** menu and choose **Pair Google Messages** (or Settings →
Accounts). Tick the box and click **Sign in with Google**. Google's own sign-in
page opens in a small window: sign in there with the Google account that
Google Messages on your phone uses (profile picture → Device pairing shows it).
The app then shows an emoji. Your phone asks you to pick one: tap the same
emoji and you're paired. You type your password only on Google's page; the app
never sees it, and the sign-in window is wiped once it's done.

Google turned off QR code pairing in the US in 2026. If your phone still offers
**Device pairing → QR code scanner**, the **QR code** choice in the same window
still works.

Your texts (SMS and RCS) then show in the chat list with a blue **Texts** label, and under the **M** button in the side bar. You can
read and reply, send photos and files, react, delete, see typing and read
status, and start a new text by phone number. Editing isn't possible for
texts. Your phone does the actual sending, so it needs to stay on and online,
just like messages.google.com.

> **Heads up:** this uses an unofficial connection to Google Messages (the
> open-source [mautrix-gmessages](https://github.com/mautrix/gmessages) library).
> Google doesn't support it officially and could sign this computer out or stop
> it working at any time.

To unpair: Settings → Accounts → Google Messages → Manage → **Unpair**.

## What works like WhatsApp (XMPP)

All of these pass the automated tests (`npm test`, 103 checks) against a local
Prosody 13 server, app to app:

- **End-to-end encryption on by default** with OMEMO when everyone in the chat
  supports it, including groups you create here. Both versions are spoken:
  **OMEMO 2** (Dino, Gajim, Kaidan) and the older **OMEMO 0.3** (Conversations,
  Monal, Siskin); each of a contact's devices gets the newest one it knows.
  Each contact's key codes are in contact info, where you can mark them
  verified or not trusted.
- **Ticks:** clock (sending), ✓ sent, ✓✓ delivered, blue ✓✓ read. Read
  receipts can be turned off in Settings.
- **Typing** and **recording audio…** indicators, **online / last seen**.
- **Reply** to a message (quoted), **react** with an emoji (one per person, tap
  again to remove), **edit**, **delete for you** or **for everyone**. Only the
  person who sent a message can edit or delete it.
- **Photos, videos, files, voice notes** (record with the mic button). Files are
  encrypted when the chat is. Photos and voice notes download by themselves.
- **Groups:** create one with your contacts and they're added automatically
  (like WhatsApp), add or remove members, set the group subject, leave. Group messages show
  who read them.
- **Offline delivery:** messages sent while the app was closed show up when it
  opens. **Multiple devices:** messages you send from your phone appear here
  too, and the other way round.
- Contact requests, block, mute, pin, archive, unread badges, search, desktop
  notifications, light and dark mode.
- **Voice and video calls** with one person (Jingle + WebRTC, the same way
  Conversations and Dino call). Missed and finished calls show in the chat.
- **Group voice and video calls** for up to 8 people: the call button in a
  group rings everyone who's online. Everyone running this app connects to
  everyone else; someone on another app joins as a 1:1 call with whoever rang
  them. The call carries on if the person who started it leaves.
- **Search in a chat** (Ctrl+F) with up/down to jump between matches, and
  **Photos, videos and files** for each chat from the button in its header,
  opening a full-screen viewer (← → to move, Save, Show in chat).
- **Drafts** stay with each chat, even after closing the app. **Note to
  self** (New chat → Note to self) shows on your other devices too.
- **Messages queue** while you're offline (a clock on the bubble) and go out
  by themselves when you're back online.
- **Emoji** (the smiley button, or Ctrl+E): every emoji in nine categories,
  search by name or everyday word, recently used, and skin tones (pick a
  default, or right-click / press and hold one emoji for its own tone). Type
  `:fire` for a list of matching emoji, or a word like "pizza" for a
  suggestion above the box. `:)` `<3` and other text faces turn into emoji
  (Settings can turn that off). A message of only one to three emoji shows
  big. **React with any emoji** with the + on the reaction bar, choose your
  own six quick reactions in Settings → Emoji, and hover a reaction to see
  who reacted. Emoji use Google's Noto pictures by default, so they look like
  on Android phones and flags show on Windows (Settings → Emoji style).
- **Stickers and GIFs** (the smiley button → Stickers / GIFs): turn an emoji
  or a picture into a sticker, add your own GIFs, keep stickers people send you.
- **Contact cards** (paperclip → Contact): send someone's address; the other
  side gets a card with a Message button.
- **Several XMPP accounts at once** (Settings → Accounts → Add another XMPP
  account). Each account's chats get its name, and New chat / New group ask
  which account to use.
- **Translate** messages (needs a [LibreTranslate](https://libretranslate.com)
  server, yours or a public one, set in Settings → Translation), by hand or
  automatically for a chat.
- **Backup and restore** (Settings → Backup): one passphrase-protected file
  with your chats, history and, if you choose, photos and files. Passwords,
  encryption keys and the WhatsApp/Google link aren't in it, so you sign in and
  link again after restoring.
- **Forward** messages, **star** them (Starred messages in the menu),
  **@mention** people in groups (mentions notify you even when a chat is
  muted), add a **caption** to a photo or file before you send it.
- **Unread line** and a jump-to-latest button, **right-click a chat** to pin,
  mute for 8 hours / 1 week / always, archive, mark unread or delete.
- **Message requests:** messages from people not in your contacts wait behind
  a Block / Add bar.
- **Runs in the tray** (closing the window keeps it running so you still get
  pop-ups and sounds), optional **start with Windows**, unread count on the
  taskbar icon.
- **About** text, a **QR code** of your address to share, **change password**,
  **export a chat** to a text file, **link previews** (off until you turn them
  on, because fetching a preview tells the site you opened the link), group
  **admin roles**, keyboard shortcuts (listed in Settings).
- **Chat list** can be made wider or narrower by dragging its edge, and hidden
  with the panel button or **Ctrl+B**.

## Not done yet

- Polls, disappearing messages, status / stories, sending your location.
- **GIF search** (it needs an account with a GIF service such as Tenor or
  GIPHY); for now you add GIF files yourself. GIFs sent to WhatsApp arrive as
  pictures.
- **Notifications when the app is fully quit** (it keeps working from the tray).
- Opening `xmpp:` links from a browser.

**Not tested yet:** WhatsApp and Google Messages with a real phone (both are
tested against a stand-in that speaks the same protocol, `npm run test:wa`
and `npm run test:gm`), talking to other XMPP apps (Conversations, Monal,
Gajim, Dino), OMEMO 2 with other apps, calls with other XMPP apps, group
calls across the internet, calls
across the internet (they use the server's TURN relay when it offers one), public servers, the Windows build on a real Windows PC, and voice notes
recorded on Windows (the app records `.m4a` when Windows offers it, otherwise
Opus).

## For developers

```
app/
  core/                    the app's brain (Node): store, hub, local server
    hub.js                 the inbox: network events -> store -> window
    hub-api.js             what the window can ask: chats, messages, groups, settings
    hub-api-extras.js      backup, translation, stickers, calls
    log.js                 app.log and errors.log (secrets hidden)
    networks/xmpp.js       XMPP accounts, messages, files (one XEP per section)
    networks/xmpp-groups.js  XMPP group chats
    networks/xmpp-calls.js   voice, video and group calls
    networks/whatsapp.js   WhatsApp through the helper
    networks/gmessages.js  Google Messages through the helper
    bridge.js              starts the helper and shares it between the two
    omemo.js               OMEMO 0.3 and OMEMO 2 on top of libomemo.js
    backup.js              the encrypted backup file
  ui/src/                  the window (React + Vite)
    App.jsx                app frame, chat list, sign-in
    Chat.jsx               the open chat: bubbles, composer, viewer, stickers
    EmojiPicker.jsx        the emoji picker (search, categories, skin tones)
    emoji.js               emoji list, search, :codes:, text faces, recents
    emoji-data.json        made by scripts/make-emoji-data.mjs
    Dialogs.jsx            new chat, groups, forward, starred, search
    Settings.jsx           settings, linking WhatsApp / Google Messages, backup, help
    Calls.jsx              call screens (1:1 and group)
    mobile.mjs             the core on Android (started by the Android app)
  electron/                desktop shell (tray, badges, Start menu, Google sign-in window)
  test/                    automated tests (npm test)
  dev/prosody/             config for a local test server
bridge/                    WhatsApp + Google Messages helper in Go
android/                   Android app: a small Kotlin shell that runs the core with
                           Node (nodejs-mobile) and shows the same screens in a WebView
scripts/prepare-android.sh puts the core, helper and Node into android/ before Gradle
.github/workflows/build.yml  builds Windows, Linux and Android on GitHub
```

Builds: every push to GitHub builds the Windows installer and portable `.exe`,
the Linux AppImage and `.deb`, and the Android APK; a tag like `v0.5.0` puts
them on a release. To build the APK yourself you need Node 20+, Go, JDK 17 and
the Android SDK with NDK: `bash scripts/prepare-android.sh`, then
`gradle assembleRelease` in `android/`.

Every network sends the same events (`message`, `receipt`, `reaction`,
`edit`, `delete`, `typing`, …) to `core/hub.js`, which stores them and pushes
them to the window. WhatsApp and Google Messages are two more networks.

Run the test server and tests (Docker):

```sh
docker run -d --name umprosody --network host \
  -v "$PWD/app/dev/prosody/prosody.cfg.lua:/etc/prosody/prosody.cfg.lua:ro" prosodyim/prosody:13.0
for u in alice bob carol; do docker exec umprosody prosodyctl register $u localhost pass123; done
cd app && npm test
```

## License

Free software under the **GNU Affero General Public License, version 3 or later**
(AGPL-3.0-or-later), in `LICENSE`. Every part it's built from is open source;
`app/THIRD-PARTY-LICENSES.md` lists them and their licenses. The AGPL is needed
because the Google Messages library is AGPL-3.0, and it means anyone who gives
out a changed copy, or runs one for others over a network, shares its source too.

