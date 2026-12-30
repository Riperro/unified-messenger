# um-bridge

The WhatsApp side of Unified Messenger (Google Messages later). It is a small
Go program the app starts in the background once you link WhatsApp
(`app/core/networks/whatsapp.js`). It speaks one JSON message per line on stdin/stdout, using the
same chat/message shapes as the XMPP side (see `model.go`).

- `wa.go`: WhatsApp through [whatsmeow](https://github.com/tulir/whatsmeow)
  (QR or phone-code linking, text, media, replies, reactions, edit, delete,
  read receipts, typing, history sync). Tested against a stand-in, not yet a real phone.
- `gm.go`: Google Messages through libgm from
  [mautrix-gmessages](https://github.com/mautrix/gmessages). Placeholder only.

Build for Windows from any OS (no C compiler needed):

    GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o ../app/bridge-bin/um-bridge.exe .

`npm run dist` in `app/` packs `bridge-bin/um-bridge.exe` into the app.

WhatsApp can ban numbers it catches using unofficial clients. Test with a
spare number first.
