// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	_ "modernc.org/sqlite"
)

type whatsApp struct {
	dataDir   string
	mu        sync.Mutex
	container *sqlstore.Container
	cli       *whatsmeow.Client
	state     AccountState
	pairStop  context.CancelFunc
}

func newWhatsApp(dataDir string) *whatsApp {
	return &whatsApp{dataDir: dataDir, state: AccountState{Network: "whatsapp", State: "logged_out"}}
}

func (w *whatsApp) setState(s AccountState) {
	s.Network = "whatsapp"
	w.mu.Lock()
	w.state = s
	w.mu.Unlock()
	emit("state", s)
}

func (w *whatsApp) register(h map[string]handler) {
	h["wa.status"] = func(ctx context.Context, _ json.RawMessage) (any, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.state, nil
	}
	h["wa.connect"] = w.connect
	h["wa.login"] = w.login
	h["wa.logout"] = w.logout
	h["wa.sendText"] = w.sendText
	h["wa.sendMedia"] = w.sendMedia
	h["wa.react"] = w.react
	h["wa.edit"] = w.edit
	h["wa.delete"] = w.delete
	h["wa.markRead"] = w.markRead
	h["wa.typing"] = w.typing
	h["wa.download"] = w.download
	h["wa.chats"] = w.chats
	h["wa.resolve"] = w.resolve
	h["wa.sendContact"] = w.sendContact
	h["wa.subscribePresence"] = func(ctx context.Context, raw json.RawMessage) (any, error) {
		a, err := decode[resolveArgs](raw)
		if err != nil {
			return nil, err
		}
		cli, err := w.client()
		if err != nil {
			return nil, err
		}
		j, err := types.ParseJID(a.Phone)
		if err != nil {
			return nil, err
		}
		return true, cli.SubscribePresence(ctx, j)
	}
}

func (w *whatsApp) openStore(ctx context.Context) error {
	if w.container != nil {
		return nil
	}
	dsn := "file:" + filepath.ToSlash(filepath.Join(w.dataDir, "whatsapp.db")) +
		"?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(10000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	c := sqlstore.NewWithDB(db, "sqlite3", logger.Sub("wa-db"))
	if err := c.Upgrade(ctx); err != nil {
		return fmt.Errorf("upgrade whatsapp db: %w", err)
	}
	w.container = c
	return nil
}

func (w *whatsApp) newClient(ctx context.Context) (*whatsmeow.Client, error) {
	if err := w.openStore(ctx); err != nil {
		return nil, err
	}
	store.DeviceProps.Os = proto.String("Unified Messenger")
	dev, err := w.container.GetFirstDevice(ctx)
	if err != nil {
		return nil, err
	}
	cli := whatsmeow.NewClient(dev, logger.Sub("wa"))
	cli.AddEventHandler(w.onEvent)
	cli.EnableAutoReconnect = true
	return cli, nil
}

// connect resumes a saved session. If there is none, it reports logged_out.
func (w *whatsApp) connect(ctx context.Context, _ json.RawMessage) (any, error) {
	w.mu.Lock()
	cli := w.cli
	w.mu.Unlock()
	if cli != nil && cli.IsConnected() {
		return w.state, nil
	}
	cli, err := w.newClient(ctx)
	if err != nil {
		return nil, err
	}
	if cli.Store.ID == nil {
		w.setState(AccountState{State: "logged_out"})
		return w.state, nil
	}
	w.mu.Lock()
	w.cli = cli
	w.mu.Unlock()
	w.setState(AccountState{State: "connecting", Me: cli.Store.ID.ToNonAD().String()})
	if err := cli.Connect(); err != nil {
		w.setState(AccountState{State: "error", Error: err.Error()})
		return nil, err
	}
	return w.state, nil
}

type loginArgs struct {
	Phone string `json:"phone"` // optional: pair with an 8-character code instead of a QR
}

// login starts QR (or phone-code) pairing. QR codes arrive as "state" events.
func (w *whatsApp) login(ctx context.Context, raw json.RawMessage) (any, error) {
	args, err := decode[loginArgs](raw)
	if err != nil {
		return nil, err
	}
	w.mu.Lock()
	if w.pairStop != nil {
		w.pairStop()
	}
	old := w.cli
	w.mu.Unlock()
	if old != nil {
		old.Disconnect()
	}
	cli, err := w.newClient(ctx)
	if err != nil {
		return nil, err
	}
	if cli.Store.ID != nil {
		return nil, errors.New("already paired; log out first")
	}
	pctx, stop := context.WithTimeout(context.Background(), 5*time.Minute)
	w.mu.Lock()
	w.cli = cli
	w.pairStop = stop
	w.mu.Unlock()
	qrChan, err := cli.GetQRChannel(pctx)
	if err != nil {
		stop()
		return nil, err
	}
	if err := cli.Connect(); err != nil {
		stop()
		return nil, err
	}
	if args.Phone != "" {
		code, err := cli.PairPhone(pctx, strings.TrimPrefix(args.Phone, "+"), true, whatsmeow.PairClientChrome, "Chrome (Windows)")
		if err != nil {
			return nil, err
		}
		w.setState(AccountState{State: "pairing", Code: code})
	}
	go func() {
		defer stop()
		for item := range qrChan {
			switch item.Event {
			case "code":
				if args.Phone == "" {
					w.setState(AccountState{State: "pairing", QR: item.Code})
				}
			case "success":
				// PairSuccess / Connected events finish the job.
			case "timeout":
				w.setState(AccountState{State: "logged_out", Error: "QR code expired, try again"})
			case "error":
				msg := "pairing failed"
				if item.Error != nil {
					msg = item.Error.Error()
				}
				w.setState(AccountState{State: "error", Error: msg})
			default:
				if item.Error != nil {
					w.setState(AccountState{State: "error", Error: item.Error.Error()})
				}
			}
		}
	}()
	return map[string]string{"state": "pairing"}, nil
}

func (w *whatsApp) logout(ctx context.Context, _ json.RawMessage) (any, error) {
	w.mu.Lock()
	cli := w.cli
	w.cli = nil
	w.mu.Unlock()
	if cli != nil {
		if cli.Store.ID != nil {
			if err := cli.Logout(ctx); err != nil {
				logger.Warnf("logout: %v", err)
				_ = cli.Store.Delete(ctx)
			}
		}
		cli.Disconnect()
	}
	w.setState(AccountState{State: "logged_out"})
	return true, nil
}

func (w *whatsApp) shutdown() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cli != nil {
		w.cli.Disconnect()
	}
}

func (w *whatsApp) client() (*whatsmeow.Client, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cli == nil || w.cli.Store.ID == nil {
		return nil, errNotConnected
	}
	return w.cli, nil
}

// ---------- incoming ----------

func (w *whatsApp) onEvent(raw any) {
	ctx := context.Background()
	w.mu.Lock()
	cli := w.cli
	w.mu.Unlock()
	if cli == nil {
		return
	}
	switch evt := raw.(type) {
	case *events.PairSuccess:
		w.setState(AccountState{State: "connecting", Me: evt.ID.ToNonAD().String(), MeName: evt.BusinessName})
	case *events.Connected:
		me := ""
		if cli.Store.ID != nil {
			me = cli.Store.ID.ToNonAD().String()
		}
		w.setState(AccountState{State: "connected", Me: me, MeName: cli.Store.PushName})
		_ = cli.SendPresence(ctx, types.PresenceAvailable)
		go w.syncGroups(cli)
	case *events.Disconnected:
		w.setState(AccountState{State: "disconnected"})
	case *events.LoggedOut:
		w.setState(AccountState{State: "logged_out", Error: "WhatsApp logged this device out (" + evt.Reason.String() + ")"})
	case *events.StreamReplaced:
		w.setState(AccountState{State: "error", Error: "this session was opened somewhere else"})
	case *events.TemporaryBan:
		w.setState(AccountState{State: "error", Error: "WhatsApp temporarily banned this number: " + evt.String()})
	case *events.ClientOutdated:
		w.setState(AccountState{State: "error", Error: "WhatsApp says this client is outdated; update the bridge"})
	case *events.Message:
		w.handleMessage(ctx, cli, evt, false)
	case *events.HistorySync:
		w.handleHistory(ctx, cli, evt)
	case *events.MarkChatAsRead:
		// Read (or marked read) on the phone: clear the count here too.
		if evt.Action.GetRead() {
			emit("readSelf", map[string]any{"network": "whatsapp", "chatId": w.chatJID(ctx, cli, evt.JID).String()})
		}
	case *events.Receipt:
		status := ""
		switch evt.Type {
		case types.ReceiptTypeDelivered:
			status = "delivered"
		case types.ReceiptTypeRead, types.ReceiptTypePlayed:
			status = "read"
		case types.ReceiptTypeReadSelf, types.ReceiptTypePlayedSelf:
			emit("readSelf", map[string]any{"network": "whatsapp", "chatId": w.chatJID(ctx, cli, evt.Chat).String(), "ids": evt.MessageIDs})
			return
		default:
			return
		}
		if !evt.IsFromMe {
			emit("receipt", map[string]any{"network": "whatsapp", "chatId": w.chatJID(ctx, cli, evt.Chat).String(), "ids": evt.MessageIDs, "status": status, "by": w.chatJID(ctx, cli, evt.Sender).String()})
		}
	case *events.ChatPresence:
		state := "active"
		if evt.State == types.ChatPresenceComposing {
			state = "composing"
			if evt.Media == types.ChatPresenceMediaAudio {
				state = "recording"
			}
		}
		emit("typing", map[string]any{"network": "whatsapp", "chatId": w.chatJID(ctx, cli, evt.Chat).String(), "senderId": w.chatJID(ctx, cli, evt.Sender).String(), "senderName": w.name(ctx, cli, evt.Sender, ""), "state": state})
	case *events.Presence:
		st := "available"
		if evt.Unavailable {
			st = "unavailable"
		}
		emit("presence", map[string]any{"network": "whatsapp", "id": w.chatJID(ctx, cli, evt.From).String(), "state": st, "lastSeen": evt.LastSeen.UnixMilli()})
	case *events.GroupInfo:
		if evt.Name != nil {
			emit("chat", Chat{Network: "whatsapp", ID: evt.JID.String(), Name: evt.Name.Name, IsGroup: true})
		}
	case *events.JoinedGroup:
		emit("chat", Chat{Network: "whatsapp", ID: evt.JID.String(), Name: evt.Name, IsGroup: true})
	}
}

func (w *whatsApp) syncGroups(cli *whatsmeow.Client) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	groups, err := cli.GetJoinedGroups(ctx)
	if err != nil {
		logger.Warnf("get groups: %v", err)
		return
	}
	for _, g := range groups {
		emit("chat", Chat{Network: "whatsapp", ID: g.JID.String(), Name: g.Name, IsGroup: true})
	}
}

func (w *whatsApp) name(ctx context.Context, cli *whatsmeow.Client, jid types.JID, pushName string) string {
	jid = jid.ToNonAD()
	if c, err := cli.Store.Contacts.GetContact(ctx, jid); err == nil && c.Found {
		for _, n := range []string{c.FullName, c.FirstName, c.BusinessName, c.PushName} {
			if n != "" {
				return n
			}
		}
	}
	if jid.Server == types.HiddenUserServer {
		if pn, err := cli.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
			if c, err := cli.Store.Contacts.GetContact(ctx, pn); err == nil && c.Found && c.FullName != "" {
				return c.FullName
			}
			if pushName != "" {
				return pushName
			}
			return "+" + pn.User
		}
	}
	if pushName != "" {
		return pushName
	}
	if jid.Server == types.DefaultUserServer {
		return "+" + jid.User
	}
	return jid.User
}

// chatJID normalises a chat so that a 1:1 chat is always keyed by its phone
// number JID when WhatsApp tells us one, otherwise by whatever it gave us.
func (w *whatsApp) chatJID(ctx context.Context, cli *whatsmeow.Client, jid types.JID) types.JID {
	jid = jid.ToNonAD()
	if jid.Server == types.HiddenUserServer {
		if pn, err := cli.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
			return pn
		}
	}
	return jid
}

func textOf(m *waE2E.Message) string {
	switch {
	case m == nil:
		return ""
	case m.GetConversation() != "":
		return m.GetConversation()
	case m.GetExtendedTextMessage() != nil:
		return m.GetExtendedTextMessage().GetText()
	case m.GetImageMessage() != nil:
		return m.GetImageMessage().GetCaption()
	case m.GetVideoMessage() != nil:
		return m.GetVideoMessage().GetCaption()
	case m.GetDocumentMessage() != nil:
		return m.GetDocumentMessage().GetCaption()
	case m.GetLocationMessage() != nil:
		l := m.GetLocationMessage()
		return fmt.Sprintf("📍 %s https://maps.google.com/?q=%f,%f", l.GetName(), l.GetDegreesLatitude(), l.GetDegreesLongitude())
	case m.GetContactMessage() != nil:
		return "👤 " + m.GetContactMessage().GetDisplayName()
	case m.GetPollCreationMessage() != nil:
		return "📊 " + m.GetPollCreationMessage().GetName()
	case m.GetPollCreationMessageV3() != nil:
		return "📊 " + m.GetPollCreationMessageV3().GetName()
	case m.GetPollCreationMessageV2() != nil:
		return "📊 " + m.GetPollCreationMessageV2().GetName()
	case m.GetLiveLocationMessage() != nil:
		l := m.GetLiveLocationMessage()
		return fmt.Sprintf("📍 Live location https://maps.google.com/?q=%f,%f", l.GetDegreesLatitude(), l.GetDegreesLongitude())
	case m.GetContactsArrayMessage() != nil:
		var n []string
		for _, c := range m.GetContactsArrayMessage().GetContacts() {
			n = append(n, c.GetDisplayName())
		}
		return "👤 " + strings.Join(n, ", ")
	case m.GetGroupInviteMessage() != nil:
		return "👥 Invitation to join the WhatsApp group " + m.GetGroupInviteMessage().GetGroupName() + " (open it on your phone to join)"
	case m.GetEventMessage() != nil:
		return "📅 " + m.GetEventMessage().GetName()
	case m.GetStickerPackMessage() != nil:
		return "Sticker pack: " + m.GetStickerPackMessage().GetName()
	case m.GetCallLogMesssage() != nil:
		return "📞 WhatsApp call"
	case m.GetPlaceholderMessage() != nil:
		return "Waiting for this message. Open WhatsApp on your phone to load it."
	case m.GetButtonsResponseMessage() != nil:
		return m.GetButtonsResponseMessage().GetSelectedDisplayText()
	case m.GetListResponseMessage() != nil:
		return m.GetListResponseMessage().GetTitle()
	case m.GetTemplateButtonReplyMessage() != nil:
		return m.GetTemplateButtonReplyMessage().GetSelectedDisplayText()
	}
	return ""
}

// normalizeWA unwraps the newer WhatsApp wrappers (photos in an album or sent
// in HD arrive inside an "associated child" message; instant photos and video
// notes have their own fields) into the plain image/video messages we show.
func normalizeWA(m *waE2E.Message) (*waE2E.Message, *waE2E.MessageAssociation) {
	var assoc *waE2E.MessageAssociation
	for i := 0; i < 4 && m != nil; i++ {
		if a := m.GetMessageContextInfo().GetMessageAssociation(); a != nil && assoc == nil {
			assoc = a
		}
		if c := m.GetAssociatedChildMessage().GetMessage(); c != nil {
			m = c
			continue
		}
		break
	}
	if m == nil {
		return m, assoc
	}
	switch {
	case m.GetInstantImageMessage() != nil && m.GetImageMessage() == nil:
		m = &waE2E.Message{ImageMessage: m.GetInstantImageMessage(), MessageContextInfo: m.GetMessageContextInfo()}
	case m.GetPtvMessage() != nil && m.GetVideoMessage() == nil:
		m = &waE2E.Message{VideoMessage: m.GetPtvMessage(), MessageContextInfo: m.GetMessageContextInfo()}
	case m.GetInstantVideoMessage() != nil && m.GetVideoMessage() == nil:
		m = &waE2E.Message{VideoMessage: m.GetInstantVideoMessage(), MessageContextInfo: m.GetMessageContextInfo()}
	}
	if a := m.GetMessageContextInfo().GetMessageAssociation(); a != nil && assoc == nil {
		assoc = a
	}
	return m, assoc
}

// skipWA is true for messages that only add to an earlier one or change
// nothing you'd see: the HD copy of a photo or video we already show, the
// "album" header (its photos come one by one), pins, poll votes and the like.
func skipWA(m *waE2E.Message, assoc *waE2E.MessageAssociation) bool {
	switch assoc.GetAssociationType() {
	case waE2E.MessageAssociation_HD_IMAGE_DUAL_UPLOAD, waE2E.MessageAssociation_HD_VIDEO_DUAL_UPLOAD,
		waE2E.MessageAssociation_HEVC_VIDEO_DUAL_UPLOAD, waE2E.MessageAssociation_AV1_VIDEO_DUAL_UPLOAD,
		waE2E.MessageAssociation_STREAMED_HD_VIDEO_DUAL_UPLOAD, waE2E.MessageAssociation_ORIGINAL_VIDEO_DUAL_UPLOAD,
		waE2E.MessageAssociation_ORIGINAL_IMAGE_DUAL_UPLOAD, waE2E.MessageAssociation_STREAMED_HEVC_VIDEO_DUAL_UPLOAD,
		waE2E.MessageAssociation_AVIF_IMAGE_DUAL_UPLOAD, waE2E.MessageAssociation_MOTION_PHOTO:
		return true
	}
	if m == nil {
		return true
	}
	return m.GetAlbumMessage() != nil || m.GetPollUpdateMessage() != nil || m.GetKeepInChatMessage() != nil ||
		m.GetPinInChatMessage() != nil || m.GetEncReactionMessage() != nil || m.GetMessageHistoryNotice() != nil ||
		m.GetEncEventResponseMessage() != nil || m.GetEncCommentMessage() != nil
}

// setFields names the parts of a message, for the log when we can't show one.
func setFields(m *waE2E.Message) string {
	var names []string
	m.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, _ protoreflect.Value) bool {
		names = append(names, string(fd.Name()))
		return true
	})
	return strings.Join(names, ", ")
}

func contextOf(m *waE2E.Message) *waE2E.ContextInfo {
	switch {
	case m.GetExtendedTextMessage() != nil:
		return m.GetExtendedTextMessage().GetContextInfo()
	case m.GetImageMessage() != nil:
		return m.GetImageMessage().GetContextInfo()
	case m.GetVideoMessage() != nil:
		return m.GetVideoMessage().GetContextInfo()
	case m.GetAudioMessage() != nil:
		return m.GetAudioMessage().GetContextInfo()
	case m.GetDocumentMessage() != nil:
		return m.GetDocumentMessage().GetContextInfo()
	case m.GetStickerMessage() != nil:
		return m.GetStickerMessage().GetContextInfo()
	}
	return nil
}

func mediaOf(m *waE2E.Message) *Media {
	var md *Media
	switch {
	case m.GetImageMessage() != nil:
		x := m.GetImageMessage()
		md = &Media{Kind: "image", Mime: x.GetMimetype(), Size: int64(x.GetFileLength())}
	case m.GetVideoMessage() != nil:
		x := m.GetVideoMessage()
		md = &Media{Kind: "video", Mime: x.GetMimetype(), Size: int64(x.GetFileLength()), Duration: int(x.GetSeconds())}
	case m.GetAudioMessage() != nil:
		x := m.GetAudioMessage()
		kind := "audio"
		if x.GetPTT() {
			kind = "voice"
		}
		md = &Media{Kind: kind, Mime: x.GetMimetype(), Size: int64(x.GetFileLength()), Duration: int(x.GetSeconds())}
	case m.GetDocumentMessage() != nil:
		x := m.GetDocumentMessage()
		md = &Media{Kind: "file", Mime: x.GetMimetype(), Size: int64(x.GetFileLength()), Name: x.GetFileName()}
	case m.GetStickerMessage() != nil:
		x := m.GetStickerMessage()
		md = &Media{Kind: "sticker", Mime: x.GetMimetype(), Size: int64(x.GetFileLength())}
	default:
		return nil
	}
	if b, err := proto.Marshal(m); err == nil {
		md.Ref = base64.StdEncoding.EncodeToString(b)
	}
	return md
}

func (w *whatsApp) handleMessage(ctx context.Context, cli *whatsmeow.Client, evt *events.Message, history bool) {
	info := evt.Info
	chat := w.chatJID(ctx, cli, info.Chat)
	if chat.Server == types.BroadcastServer { // status updates
		return
	}
	chatID := chat.String()
	sender := w.chatJID(ctx, cli, info.Sender)
	senderID := sender.String()
	m := evt.Message
	if m == nil {
		return
	}
	if pm := m.GetProtocolMessage(); pm != nil {
		switch pm.GetType() {
		case waE2E.ProtocolMessage_REVOKE:
			emit("delete", map[string]any{"network": "whatsapp", "chatId": chatID, "msgId": pm.GetKey().GetID(), "senderId": senderID, "fromMe": info.IsFromMe})
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			emit("edit", map[string]any{"network": "whatsapp", "chatId": chatID, "msgId": pm.GetKey().GetID(), "text": textOf(pm.GetEditedMessage()), "senderId": senderID, "fromMe": info.IsFromMe})
		}
		return
	}
	if r := m.GetReactionMessage(); r != nil {
		emit("reaction", map[string]any{"network": "whatsapp", "chatId": chatID, "msgId": r.GetKey().GetID(), "senderId": senderID, "fromMe": info.IsFromMe, "emoji": r.GetText()})
		return
	}
	m, assoc := normalizeWA(m)
	if skipWA(m, assoc) {
		return
	}
	if m.GetSenderKeyDistributionMessage() != nil && textOf(m) == "" && mediaOf(m) == nil {
		return
	}
	msg := Message{
		Network:    "whatsapp",
		ChatID:     chatID,
		ID:         info.ID,
		SenderID:   senderID,
		SenderName: w.name(ctx, cli, info.Sender, info.PushName),
		FromMe:     info.IsFromMe,
		Ts:         info.Timestamp.UnixMilli(),
		Text:       textOf(m),
		Media:      mediaOf(m),
		Status:     "sent",
		History:    history,
	}
	if msg.FromMe {
		msg.SenderName = "You"
	}
	if ci := contextOf(m); ci != nil && ci.GetStanzaID() != "" {
		qm, _ := normalizeWA(ci.GetQuotedMessage())
		msg.ReplyTo = &Reply{ID: ci.GetStanzaID(), Text: textOf(qm)}
		if p := ci.GetParticipant(); p != "" {
			if pj, err := types.ParseJID(p); err == nil {
				msg.ReplyTo.Sender = w.name(ctx, cli, pj, "")
			}
		}
	}
	if c := m.GetContactMessage(); c != nil {
		msg.Contact = &Contact{Name: c.GetDisplayName(), Phone: phoneFromVCard(c.GetVcard())}
	}
	if msg.Text == "" && msg.Media == nil && msg.Contact == nil {
		logger.Infof("wa: message %s has nothing this app can show yet (%s)", info.ID, setFields(m))
		msg.Text = "This kind of WhatsApp message can't be shown here yet. You can see it on your phone."
	}
	emit("message", msg)
	if !info.IsGroup {
		emit("chat", Chat{Network: "whatsapp", ID: chatID, Name: w.name(ctx, cli, chat, pushIfOther(info)), Address: "+" + chat.User})
	}
	// Auto-download small media for live messages so it shows right away.
	if !history && msg.Media != nil && msg.Media.Size < 16*1024*1024 {
		go func() {
			p, err := w.downloadRef(context.Background(), cli, msg.Media.Ref, msg.ID, msg.Media)
			if err == nil {
				emit("mediaReady", map[string]any{"network": "whatsapp", "chatId": chatID, "msgId": msg.ID, "path": p})
			}
		}()
	}
}

// phoneFromVCard finds the WhatsApp number in a shared contact card.
func phoneFromVCard(v string) string {
	for _, line := range strings.Split(v, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(strings.ToUpper(line), "TEL") {
			continue
		}
		if i := strings.Index(line, "waid="); i >= 0 {
			id := line[i+5:]
			if j := strings.IndexAny(id, ":;"); j >= 0 {
				id = id[:j]
			}
			return "+" + id
		}
		if i := strings.LastIndex(line, ":"); i >= 0 {
			return strings.TrimSpace(line[i+1:])
		}
	}
	return ""
}

type contactArgs struct {
	Chat  string `json:"chat"`
	ID    string `json:"id"`
	Name  string `json:"name"`
	Phone string `json:"phone"`
}

// sendContact shares a contact card, like WhatsApp's own "Contact" attachment.
func (w *whatsApp) sendContact(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[contactArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	to, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, a.Phone)
	name := strings.NewReplacer("\n", " ", "\r", " ", ";", " ").Replace(a.Name)
	vcard := fmt.Sprintf("BEGIN:VCARD\nVERSION:3.0\nFN:%s\nTEL;type=CELL;waid=%s:+%s\nEND:VCARD", name, digits, digits)
	m := &waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String(a.Name), Vcard: proto.String(vcard)}}
	resp, err := cli.SendMessage(ctx, to, m, sendExtra(a.ID)...)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": resp.ID, "ts": resp.Timestamp.UnixMilli()}, nil
}

func pushIfOther(info types.MessageInfo) string {
	if info.IsFromMe {
		return ""
	}
	return info.PushName
}

func (w *whatsApp) handleHistory(ctx context.Context, cli *whatsmeow.Client, evt *events.HistorySync) {
	for _, conv := range evt.Data.GetConversations() {
		jid, err := types.ParseJID(conv.GetID())
		if err != nil {
			continue
		}
		chat := w.chatJID(ctx, cli, jid)
		if chat.Server == types.BroadcastServer {
			continue
		}
		name := conv.GetName()
		if name == "" {
			name = w.name(ctx, cli, chat, "")
		}
		c := Chat{Network: "whatsapp", ID: chat.String(), Name: name, IsGroup: chat.Server == types.GroupServer, Unread: int(conv.GetUnreadCount()), LastTs: int64(conv.GetConversationTimestamp()) * 1000}
		if !c.IsGroup {
			c.Address = "+" + chat.User
		}
		emit("chat", c)
		for _, hm := range conv.GetMessages() {
			parsed, err := cli.ParseWebMessage(jid, hm.GetMessage())
			if err != nil {
				continue
			}
			w.handleMessage(ctx, cli, parsed, true)
		}
	}
}

// ---------- outgoing ----------

type sendArgs struct {
	Chat    string `json:"chat"`
	Text    string `json:"text"`
	ReplyTo *struct {
		ID     string `json:"id"`
		Sender string `json:"sender"` // sender JID of the quoted message
		FromMe bool   `json:"fromMe"`
		Text   string `json:"text"`
	} `json:"replyTo"`
	Path     string `json:"path"`
	Mime     string `json:"mime"`
	Kind     string `json:"kind"`
	Name     string `json:"name"`
	Duration int    `json:"duration"`
	ID       string `json:"id"` // message id chosen by the app, so receipts always find the bubble
}

func sendExtra(id string) []whatsmeow.SendRequestExtra {
	if id == "" {
		return nil
	}
	return []whatsmeow.SendRequestExtra{{ID: types.MessageID(id)}}
}

func (w *whatsApp) quote(cli *whatsmeow.Client, a sendArgs) *waE2E.ContextInfo {
	if a.ReplyTo == nil || a.ReplyTo.ID == "" {
		return nil
	}
	ci := &waE2E.ContextInfo{
		StanzaID:      proto.String(a.ReplyTo.ID),
		QuotedMessage: &waE2E.Message{Conversation: proto.String(a.ReplyTo.Text)},
	}
	part := a.ReplyTo.Sender
	if a.ReplyTo.FromMe && cli.Store.ID != nil {
		part = cli.Store.ID.ToNonAD().String()
	}
	if part != "" {
		ci.Participant = proto.String(part)
	}
	return ci
}

func (w *whatsApp) sendText(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[sendArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	to, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	var m *waE2E.Message
	if ci := w.quote(cli, a); ci != nil {
		m = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(a.Text), ContextInfo: ci}}
	} else {
		m = &waE2E.Message{Conversation: proto.String(a.Text)}
	}
	resp, err := cli.SendMessage(ctx, to, m, sendExtra(a.ID)...)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": resp.ID, "ts": resp.Timestamp.UnixMilli()}, nil
}

func (w *whatsApp) sendMedia(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[sendArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	to, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(a.Path)
	if err != nil {
		return nil, err
	}
	if a.Mime == "" {
		a.Mime = mime.TypeByExtension(filepath.Ext(a.Path))
		if a.Mime == "" {
			a.Mime = http.DetectContentType(data)
		}
	}
	if a.Name == "" {
		a.Name = filepath.Base(a.Path)
	}
	if a.Kind == "" {
		a.Kind = kindFromMime(a.Mime)
	}
	mt := whatsmeow.MediaDocument
	switch a.Kind {
	case "image", "sticker":
		mt = whatsmeow.MediaImage
	case "video":
		mt = whatsmeow.MediaVideo
	case "audio", "voice":
		mt = whatsmeow.MediaAudio
	}
	up, err := cli.Upload(ctx, data, mt)
	if err != nil {
		return nil, fmt.Errorf("upload: %w", err)
	}
	ci := w.quote(cli, a)
	m := &waE2E.Message{}
	length := proto.Uint64(uint64(len(data)))
	switch a.Kind {
	case "image":
		m.ImageMessage = &waE2E.ImageMessage{Caption: strPtr(a.Text), Mimetype: proto.String(a.Mime), URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey, FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: length, ContextInfo: ci}
	case "video":
		m.VideoMessage = &waE2E.VideoMessage{Caption: strPtr(a.Text), Mimetype: proto.String(a.Mime), URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey, FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: length, ContextInfo: ci}
	case "sticker":
		m.StickerMessage = &waE2E.StickerMessage{Mimetype: proto.String("image/webp"), URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey, FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: length, Width: proto.Uint32(512), Height: proto.Uint32(512), ContextInfo: ci}
	case "audio", "voice":
		mimeType := a.Mime
		if a.Kind == "voice" {
			mimeType = "audio/ogg; codecs=opus" // WhatsApp only plays voice notes in this format
		}
		m.AudioMessage = &waE2E.AudioMessage{PTT: proto.Bool(a.Kind == "voice"), Seconds: proto.Uint32(uint32(a.Duration)), Mimetype: proto.String(mimeType), URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey, FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: length, ContextInfo: ci}
	default:
		m.DocumentMessage = &waE2E.DocumentMessage{Caption: strPtr(a.Text), FileName: proto.String(a.Name), Title: proto.String(a.Name), Mimetype: proto.String(a.Mime), URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey, FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: length, ContextInfo: ci}
	}
	resp, err := cli.SendMessage(ctx, to, m, sendExtra(a.ID)...)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": resp.ID, "ts": resp.Timestamp.UnixMilli()}, nil
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func kindFromMime(m string) string {
	switch {
	case strings.HasPrefix(m, "image/"):
		return "image"
	case strings.HasPrefix(m, "video/"):
		return "video"
	case strings.HasPrefix(m, "audio/"):
		return "audio"
	}
	return "file"
}

type targetArgs struct {
	Chat   string `json:"chat"`
	MsgID  string `json:"msgId"`
	Sender string `json:"sender"` // who sent the target message (JID)
	FromMe bool   `json:"fromMe"`
	Emoji  string `json:"emoji"` // "" removes the reaction
	Text   string `json:"text"`
}

func (w *whatsApp) targetSender(cli *whatsmeow.Client, a targetArgs) types.JID {
	if a.FromMe && cli.Store.ID != nil {
		return cli.Store.ID.ToNonAD()
	}
	j, _ := types.ParseJID(a.Sender)
	return j
}

func (w *whatsApp) react(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[targetArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	_, err = cli.SendMessage(ctx, chat, cli.BuildReaction(chat, w.targetSender(cli, a), a.MsgID, a.Emoji))
	return err == nil, err
}

func (w *whatsApp) edit(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[targetArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	_, err = cli.SendMessage(ctx, chat, cli.BuildEdit(chat, a.MsgID, &waE2E.Message{Conversation: proto.String(a.Text)}))
	return err == nil, err
}

func (w *whatsApp) delete(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[targetArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	sender := types.EmptyJID
	if !a.FromMe {
		sender = w.targetSender(cli, a) // admin deleting someone else's group message
	}
	_, err = cli.SendMessage(ctx, chat, cli.BuildRevoke(chat, sender, a.MsgID))
	return err == nil, err
}

type readArgs struct {
	Chat   string   `json:"chat"`
	IDs    []string `json:"ids"`
	Sender string   `json:"sender"` // group chats: who sent them
}

func (w *whatsApp) markRead(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[readArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	sender := chat
	if a.Sender != "" {
		if s, err := types.ParseJID(a.Sender); err == nil {
			sender = s
		}
	}
	if len(a.IDs) == 0 {
		return true, nil
	}
	err = cli.MarkRead(ctx, a.IDs, time.Now(), chat, sender)
	return err == nil, err
}

type typingArgs struct {
	Chat  string `json:"chat"`
	State string `json:"state"` // composing | recording | paused
}

func (w *whatsApp) typing(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[typingArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	st, media := types.ChatPresencePaused, types.ChatPresenceMediaText
	switch a.State {
	case "composing":
		st = types.ChatPresenceComposing
	case "recording":
		st, media = types.ChatPresenceComposing, types.ChatPresenceMediaAudio
	}
	err = cli.SendChatPresence(ctx, chat, st, media)
	return err == nil, err
}

type downloadArgs struct {
	Ref   string `json:"ref"`
	MsgID string `json:"msgId"`
	Mime  string `json:"mime"`
	Name  string `json:"name"`
}

func (w *whatsApp) download(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[downloadArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	p, err := w.downloadRef(ctx, cli, a.Ref, a.MsgID, &Media{Mime: a.Mime, Name: a.Name})
	if err != nil {
		return nil, err
	}
	return map[string]string{"path": p}, nil
}

func (w *whatsApp) downloadRef(ctx context.Context, cli *whatsmeow.Client, ref, msgID string, md *Media) (string, error) {
	b, err := base64.StdEncoding.DecodeString(ref)
	if err != nil {
		return "", err
	}
	var m waE2E.Message
	if err := proto.Unmarshal(b, &m); err != nil {
		return "", err
	}
	var dl whatsmeow.DownloadableMessage
	switch {
	case m.GetImageMessage() != nil:
		dl = m.GetImageMessage()
	case m.GetVideoMessage() != nil:
		dl = m.GetVideoMessage()
	case m.GetAudioMessage() != nil:
		dl = m.GetAudioMessage()
	case m.GetDocumentMessage() != nil:
		dl = m.GetDocumentMessage()
	case m.GetStickerMessage() != nil:
		dl = m.GetStickerMessage()
	default:
		return "", errors.New("no media in message")
	}
	data, err := cli.Download(ctx, dl)
	if err != nil {
		return "", err
	}
	return saveMedia(w.dataDir, "wa-"+msgID, md.Mime, md.Name, data)
}

func saveMedia(dataDir, base, mimeType, name string, data []byte) (string, error) {
	ext := filepath.Ext(name)
	if ext == "" {
		mt := strings.TrimSpace(strings.Split(mimeType, ";")[0])
		if exts, _ := mime.ExtensionsByType(mt); len(exts) > 0 {
			ext = exts[0]
		}
		switch mt {
		case "audio/ogg":
			ext = ".ogg"
		case "image/jpeg":
			ext = ".jpg"
		case "audio/mp4":
			ext = ".m4a"
		}
	}
	safe := strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|' {
			return '_'
		}
		return r
	}, base)
	p := filepath.Join(dataDir, "media", safe+ext)
	if err := os.WriteFile(p, data, 0o600); err != nil {
		return "", err
	}
	return p, nil
}

func (w *whatsApp) chats(ctx context.Context, _ json.RawMessage) (any, error) {
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	go w.syncGroups(cli)
	return true, nil
}

type resolveArgs struct {
	Phone string `json:"phone"`
}

// resolve checks a phone number is on WhatsApp and returns the chat id to use.
func (w *whatsApp) resolve(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[resolveArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := w.client()
	if err != nil {
		return nil, err
	}
	phone := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, a.Phone)
	res, err := cli.IsOnWhatsApp(ctx, []string{"+" + phone})
	if err != nil {
		return nil, err
	}
	if len(res) == 0 || !res[0].IsIn {
		return nil, errors.New("that number isn't on WhatsApp")
	}
	jid := res[0].JID.ToNonAD()
	return Chat{Network: "whatsapp", ID: jid.String(), Name: w.name(ctx, cli, jid, ""), Address: "+" + jid.User}, nil
}
