# Third-party software in Unified Messenger

Unified Messenger is free software under the **GNU Affero General Public
License, version 3 or later** (AGPL-3.0-or-later); see `LICENSE`. The AGPL is
needed because the Google Messages library it uses is AGPL-3.0. Everything it
is built from is free and open source. The list below names each part and its
license; each project's full license text comes with its source code.

## The app core (Node.js), shipped in the app

| Part | License | Source |
| --- | --- | --- |
| @xmpp/client and its @xmpp/* packages 0.14 | ISC | https://github.com/xmppjs/xmpp.js |
| ltx 3.1 | MIT | https://github.com/xmppjs/ltx |
| libomemo.js 3.0 (OMEMO encryption) | GPL-3.0 | https://github.com/conversejs/libomemo.js |
| protobufjs 8.8 | BSD-3-Clause | https://github.com/protobufjs/protobuf.js |
| long 5.3 | Apache-2.0 | https://github.com/dcodeIO/long.js |
| ws 8.23 | MIT | https://github.com/websockets/ws |
| events 3.3, koa-compose 4.3 | MIT | npm |
| sasl-plain, sasl-anonymous, sasl-scram-sha-1, saslmechanisms | MIT | npm |

## The window (built into the app)

| Part | License | Source |
| --- | --- | --- |
| React 19, React DOM 19 | MIT | https://github.com/facebook/react |
| qrcode 1.5 | MIT | https://github.com/soldair/node-qrcode |
| unicode-emoji-json 0.9 (emoji list, built into emoji-data.json) | MIT | https://github.com/muan/unicode-emoji-json |
| emojilib 4 (emoji search words, built into emoji-data.json) | MIT | https://github.com/muan/emojilib |
| Noto Color Emoji font (ui/public/fonts) | OFL-1.1 | https://github.com/googlefonts/noto-emoji |
| Inter font (system fallback if missing) | OFL-1.1 | https://github.com/rsms/inter |

## The desktop shell

electron/gm-botguard.js is copied from mautrix-gmessages (AGPL-3.0) and runs in
the Google sign-in window to get the page's anti-bot token for pairing.


| Part | License | Source |
| --- | --- | --- |
| Electron 45 | MIT | https://github.com/electron/electron |
| Chromium and Node.js inside Electron | BSD-3-Clause and others | listed in `LICENSES.chromium.html` next to the app |

## The WhatsApp and Google Messages helper (Go), shipped as um-bridge

| Part | License | Source |
| --- | --- | --- |
| whatsmeow | MPL-2.0 | https://github.com/tulir/whatsmeow |
| mautrix-gmessages (libgm) | AGPL-3.0 | https://github.com/mautrix/gmessages |
| go.mau.fi/util | MPL-2.0 | https://github.com/mautrix/go-util |
| go.mau.fi/libsignal | GPL-3.0 | https://github.com/tulir/libsignal-protocol-go |
| modernc.org/sqlite, libc, mathutil, memory | BSD-3-Clause | https://gitlab.com/cznic |
| google.golang.org/protobuf | BSD-3-Clause | https://github.com/protocolbuffers/protobuf-go |
| golang.org/x/crypto, net, sync, sys, text, exp | BSD-3-Clause | https://go.googlesource.com |
| filippo.io/edwards25519 | BSD-3-Clause | https://github.com/FiloSottile/edwards25519 |
| github.com/rs/zerolog | MIT | https://github.com/rs/zerolog |
| github.com/coder/websocket | ISC | https://github.com/coder/websocket |
| github.com/google/uuid | BSD-3-Clause | https://github.com/google/uuid |
| github.com/beeper/argo-go | MIT | https://github.com/beeper/argo-go |
| github.com/vektah/gqlparser/v2 | MIT | https://github.com/vektah/gqlparser |
| github.com/elliotchance/orderedmap/v3 | MIT | https://github.com/elliotchance/orderedmap |
| github.com/dustin/go-humanize | MIT | https://github.com/dustin/go-humanize |
| github.com/mattn/go-colorable, go-isatty | MIT | https://github.com/mattn |
| github.com/petermattis/goid | Apache-2.0 | https://github.com/petermattis/goid |
| github.com/remyoudompheng/bigfft | BSD-3-Clause | https://github.com/remyoudompheng/bigfft |

## Building only (not shipped)

Vite, @vitejs/plugin-react and electron-builder (MIT), and the Go toolchain (BSD-3-Clause).

## Not affiliated

WhatsApp is a trademark of WhatsApp LLC and Google Messages a trademark of
Google LLC. This app isn't made, approved or supported by either company.

## Android app

- **nodejs-mobile** (Node.js for Android, `libnode.so`), MIT, plus the licenses
  of Node.js and the libraries it includes (OpenSSL, libuv, V8 and others),
  listed in Node.js's own LICENSE file. https://github.com/nodejs-mobile/nodejs-mobile
- **AndroidX** (core, activity, webkit), Apache-2.0.
- **Kotlin standard library**, Apache-2.0.
