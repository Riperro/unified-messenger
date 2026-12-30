// SPDX-License-Identifier: AGPL-3.0-or-later
package main

// Google Messages through libgm (from mautrix-gmessages), the same way
// messages.google.com works: your Android phone stays the one that sends
// and receives SMS/RCS, and this app is a paired "web" device.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/util"
	"go.mau.fi/util/exhttp"
	"google.golang.org/protobuf/proto"
)

type gMessages struct {
	dataDir string

	mu       sync.Mutex
	cli      *libgm.Client
	auth     *libgm.AuthData
	selfIDs  map[string]bool
	sims     map[string]*gmproto.SIMCard // by our own participant id
	convs    map[string]*gmproto.Conversation
	state    AccountState
	pairStop context.CancelFunc
	synced   bool
}

func newGMessages(d string) *gMessages {
	return &gMessages{
		dataDir: d,
		selfIDs: map[string]bool{},
		sims:    map[string]*gmproto.SIMCard{},
		convs:   map[string]*gmproto.Conversation{},
		state:   AccountState{Network: "gmessages", State: "logged_out"},
	}
}

func (g *gMessages) sessionFile() string { return filepath.Join(g.dataDir, "gmessages.json") }

type gmSaved struct {
	Auth    *libgm.AuthData `json:"auth"`
	SelfIDs []string        `json:"self_ids"`
	SIMs    []string        `json:"sims"` // base64 protobuf
}

func (g *gMessages) save() {
	g.mu.Lock()
	s := gmSaved{Auth: g.auth}
	for id := range g.selfIDs {
		s.SelfIDs = append(s.SelfIDs, id)
	}
	for _, sim := range g.sims {
		if b, err := proto.Marshal(sim); err == nil {
			s.SIMs = append(s.SIMs, base64.StdEncoding.EncodeToString(b))
		}
	}
	g.mu.Unlock()
	b, err := json.Marshal(s)
	if err != nil {
		logger.Errorf("gm save: %v", err)
		return
	}
	tmp := g.sessionFile() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err == nil {
		_ = os.Rename(tmp, g.sessionFile())
	}
}

func (g *gMessages) load() bool {
	b, err := os.ReadFile(g.sessionFile())
	if err != nil {
		return false
	}
	var s gmSaved
	if json.Unmarshal(b, &s) != nil || s.Auth == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.auth = s.Auth
	for _, id := range s.SelfIDs {
		g.selfIDs[id] = true
	}
	for _, enc := range s.SIMs {
		raw, err := base64.StdEncoding.DecodeString(enc)
		if err != nil {
			continue
		}
		var sim gmproto.SIMCard
		if proto.Unmarshal(raw, &sim) == nil {
			g.sims[sim.GetSIMParticipant().GetID()] = &sim
		}
	}
	return true
}

func (g *gMessages) setState(s AccountState) {
	s.Network = "gmessages"
	g.mu.Lock()
	g.state = s
	g.mu.Unlock()
	emit("state", s)
}

func (g *gMessages) register(h map[string]handler) {
	h["gm.status"] = func(context.Context, json.RawMessage) (any, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		return g.state, nil
	}
	h["gm.connect"] = g.connect
	h["gm.login"] = g.login
	h["gm.loginGoogle"] = g.loginGoogle
	h["gm.logout"] = g.logout
	h["gm.sendText"] = g.sendText
	h["gm.sendMedia"] = g.sendText // same call: a file is just another part of the message
	h["gm.react"] = g.react
	h["gm.delete"] = g.delete
	h["gm.markRead"] = g.markRead
	h["gm.typing"] = g.typing
	h["gm.download"] = g.download
	h["gm.newChat"] = g.newChat
}

func (g *gMessages) newClient(auth *libgm.AuthData) *libgm.Client {
	cli := libgm.NewClient(auth, nil, zlog("gm"), exhttp.SensibleClientSettings)
	bd := proto.Clone(util.BrowserDetailsMessage).(*gmproto.BrowserDetails)
	bd.OS = "Unified Messenger"
	cli.BrowserDetails = bd
	return cli
}

func (g *gMessages) client() (*libgm.Client, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cli == nil || g.auth == nil {
		return nil, errNotConnected
	}
	return g.cli, nil
}

// connect resumes a saved pairing.
func (g *gMessages) connect(ctx context.Context, _ json.RawMessage) (any, error) {
	if !g.load() {
		g.setState(AccountState{State: "logged_out"})
		return g.state, nil
	}
	g.mu.Lock()
	if g.cli != nil && g.cli.IsConnected() {
		g.mu.Unlock()
		return g.state, nil
	}
	cli := g.newClient(g.auth)
	g.cli = cli
	g.mu.Unlock()
	cli.SetEventHandler(g.onEvent)
	g.setState(AccountState{State: "connecting"})
	if err := cli.Connect(context.Background()); err != nil {
		g.setState(AccountState{State: "error", Error: friendlyGM(err)})
		return nil, err
	}
	g.setState(AccountState{State: "connected", Me: g.myNumber()})
	go g.initialSync(cli)
	return g.state, nil
}

func (g *gMessages) myNumber() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, sim := range g.sims {
		if n := sim.GetSIMData().GetFormattedPhoneNumber(); n != "" {
			return n
		}
	}
	return ""
}

// login shows a QR code to scan in Google Messages on the phone
// (Device pairing > QR code scanner), refreshing it like the website does.
func (g *gMessages) login(ctx context.Context, _ json.RawMessage) (any, error) {
	g.mu.Lock()
	if g.pairStop != nil {
		g.pairStop()
	}
	old := g.cli
	g.cli = nil
	g.mu.Unlock()
	if old != nil {
		old.Disconnect()
	}
	cli := g.newClient(libgm.NewAuthData())
	cli.SetEventHandler(func(evt any) {})
	paired := make(chan *gmproto.PairedData, 1)
	cb := func(data *gmproto.PairedData) { paired <- data }
	cli.PairCallback.Store(&cb)
	if err := cli.FetchConfig(ctx); err != nil {
		return nil, errors.New(friendlyGM(err))
	}
	pctx, stop := context.WithCancel(context.Background())
	g.mu.Lock()
	g.pairStop = stop
	g.mu.Unlock()
	qr, err := cli.StartLogin(pctx)
	if err != nil {
		stop()
		return nil, errors.New(friendlyGM(err))
	}
	g.setState(AccountState{State: "pairing", QR: qr})
	go func() {
		defer stop()
		for attempt := 0; attempt < 8; attempt++ {
			select {
			case data := <-paired:
				cli.Disconnect()
				g.mu.Lock()
				g.auth = cli.AuthData
				g.selfIDs = map[string]bool{}
				g.mu.Unlock()
				_ = data
				g.save()
				g.setState(AccountState{State: "connecting"})
				// Give the phone a moment to store the pairing before reconnecting.
				time.Sleep(2 * time.Second)
				if _, err := g.connect(context.Background(), nil); err != nil {
					logger.Warnf("gm connect after pairing: %v", err)
				}
				return
			case <-time.After(30 * time.Second):
				newQR, err := cli.RefreshPhoneRelay()
				if err != nil {
					g.setState(AccountState{State: "error", Error: friendlyGM(err)})
					cli.Disconnect()
					return
				}
				g.setState(AccountState{State: "pairing", QR: newQR})
			case <-pctx.Done():
				cli.Disconnect()
				return
			}
		}
		cli.Disconnect()
		g.setState(AccountState{State: "logged_out", Error: "The code expired. Try again when your phone is ready."})
	}()
	return map[string]string{"state": "pairing"}, nil
}

// loginGoogle pairs the way messages.google.com does now: the person signs
// in to their Google account in the app's own sign-in window, the app hands
// the resulting cookies (and the page's BotGuard token) to us, and the phone
// shows a set of emoji. Tapping the one we show finishes pairing.
type gmGoogleArgs struct {
	Cookies  map[string]string `json:"cookies"`
	BotGuard string            `json:"botguard"`
}

func (g *gMessages) loginGoogle(ctx context.Context, raw json.RawMessage) (any, error) {
	var a gmGoogleArgs
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, err
	}
	if a.Cookies["SID"] == "" || a.Cookies["OSID"] == "" && a.Cookies["__Secure-OSID"] == "" {
		return nil, errors.New("The Google sign-in didn't finish. Try again and sign in all the way.")
	}
	token, err := libgm.ParseBotGuardToken(a.BotGuard)
	if err != nil {
		logger.Warnf("gm botguard: %v", err)
		token = nil
	}
	g.mu.Lock()
	if g.pairStop != nil {
		g.pairStop()
	}
	old := g.cli
	g.cli = nil
	g.mu.Unlock()
	if old != nil {
		old.Disconnect()
	}
	ad := libgm.NewAuthData()
	ad.SetCookies(a.Cookies)
	cli := g.newClient(ad)
	cli.SetEventHandler(func(evt any) {})
	if err := cli.FetchConfig(ctx); err != nil {
		return nil, errors.New(friendlyGM(err))
	}
	bg, stop := context.WithCancel(context.Background())
	g.mu.Lock()
	g.pairStop = stop
	g.mu.Unlock()
	emoji, sess, err := cli.StartGaiaPairing(ctx, bg, token)
	if err != nil {
		stop()
		cli.Disconnect()
		return nil, errors.New(friendlyGM(err))
	}
	g.setState(AccountState{State: "pairing", Emoji: emoji, EmojiImg: libgm.GetEmojiSVG(emoji)})
	go func() {
		defer stop()
		wctx, cancel := context.WithTimeout(bg, 5*time.Minute)
		defer cancel()
		_, err := cli.FinishGaiaPairing(wctx, sess)
		if err != nil {
			_ = cli.CancelGaiaPairing(context.Background(), sess)
			cli.Disconnect()
			if errors.Is(err, context.Canceled) {
				return
			}
			g.setState(AccountState{State: "logged_out", Error: friendlyGM(err)})
			return
		}
		cli.Disconnect()
		g.mu.Lock()
		g.auth = cli.AuthData
		g.selfIDs = map[string]bool{}
		g.mu.Unlock()
		g.save()
		g.setState(AccountState{State: "connecting"})
		if _, err := g.connect(context.Background(), nil); err != nil {
			logger.Warnf("gm connect after google pairing: %v", err)
		}
	}()
	return map[string]string{"state": "pairing", "emoji": emoji}, nil
}

func (g *gMessages) logout(ctx context.Context, _ json.RawMessage) (any, error) {
	g.mu.Lock()
	if g.pairStop != nil {
		g.pairStop()
		g.pairStop = nil
	}
	cli := g.cli
	g.cli = nil
	g.auth = nil
	g.synced = false
	g.mu.Unlock()
	if cli != nil {
		if err := cli.Unpair(ctx); err != nil {
			logger.Warnf("gm unpair: %v", err)
		}
		cli.Disconnect()
	}
	_ = os.Remove(g.sessionFile())
	g.setState(AccountState{State: "logged_out"})
	return true, nil
}

func (g *gMessages) shutdown() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cli != nil {
		g.cli.Disconnect()
	}
}

// ---------- incoming ----------

func (g *gMessages) onEvent(raw any) {
	switch evt := raw.(type) {
	case *events.ClientReady:
		for _, c := range evt.Conversations {
			g.onConversation(c)
		}
	case *gmproto.Conversation:
		g.onConversation(evt)
	case *libgm.WrappedMessage:
		g.onMessage(evt.Message, evt.IsOld)
	case *gmproto.TypingData:
		state := "paused"
		if evt.GetType() == gmproto.TypingTypes_STARTED_TYPING {
			state = "composing"
		}
		emit("typing", map[string]any{"network": "gmessages", "chatId": evt.GetConversationID(), "senderId": evt.GetUser().GetNumber(), "senderName": g.nameForNumber(evt.GetConversationID(), evt.GetUser().GetNumber()), "state": state})
	case *gmproto.Settings:
		g.mu.Lock()
		for _, sim := range evt.GetSIMCards() {
			id := sim.GetSIMParticipant().GetID()
			if id != "" {
				g.sims[id] = sim
				g.selfIDs[id] = true
			}
		}
		g.mu.Unlock()
		g.save()
		if n := g.myNumber(); n != "" && g.state.State == "connected" {
			g.setState(AccountState{State: "connected", Me: n})
		}
	case *events.AuthTokenRefreshed:
		g.save()
	case *events.PhoneNotResponding:
		g.setState(AccountState{State: "error", Me: g.myNumber(), Error: "Your phone isn't responding. Check that it's on and has internet."})
	case *events.PhoneRespondingAgain, *events.ListenRecovered:
		g.setState(AccountState{State: "connected", Me: g.myNumber()})
	case *events.ListenTemporaryError:
		g.setState(AccountState{State: "connecting", Me: g.myNumber()})
	case *events.ListenFatalError:
		g.setState(AccountState{State: "error", Me: g.myNumber(), Error: friendlyGM(evt.Error)})
	case *gmproto.RevokePairData, *events.GaiaLoggedOut:
		g.mu.Lock()
		g.auth = nil
		g.mu.Unlock()
		_ = os.Remove(g.sessionFile())
		g.setState(AccountState{State: "logged_out", Error: "Google Messages unpaired this computer"})
	}
}

func (g *gMessages) onConversation(c *gmproto.Conversation) {
	g.mu.Lock()
	g.convs[c.GetConversationID()] = c
	for _, p := range c.GetParticipants() {
		if p.GetIsMe() && p.GetID().GetParticipantID() != "" {
			g.selfIDs[p.GetID().GetParticipantID()] = true
		}
	}
	g.mu.Unlock()
	ch := Chat{Network: "gmessages", ID: c.GetConversationID(), Name: c.GetName(), IsGroup: c.GetIsGroupChat(), LastTs: c.GetLastMessageTimestamp() / 1000}
	if !ch.IsGroup {
		for _, p := range c.GetParticipants() {
			if !p.GetIsMe() {
				ch.Address = p.GetFormattedNumber()
				if ch.Name == "" {
					ch.Name = p.GetFullName()
				}
			}
		}
	}
	emit("chat", ch)
}

func (g *gMessages) nameForNumber(convID, number string) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	if c := g.convs[convID]; c != nil {
		for _, p := range c.GetParticipants() {
			if p.GetID().GetNumber() == number || p.GetFormattedNumber() == number {
				return p.GetFullName()
			}
		}
	}
	return number
}

func (g *gMessages) participantName(convID, pid string) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	if c := g.convs[convID]; c != nil {
		for _, p := range c.GetParticipants() {
			if p.GetID().GetParticipantID() == pid {
				if p.GetFullName() != "" {
					return p.GetFullName()
				}
				return p.GetFormattedNumber()
			}
		}
	}
	return pid
}

func gmStatus(s gmproto.MessageStatusType) (fromMe bool, status string, skip bool) {
	name := s.String()
	switch {
	case s == gmproto.MessageStatusType_OUTGOING_DISPLAYED:
		return true, "read", false
	case s == gmproto.MessageStatusType_OUTGOING_DELIVERED:
		return true, "delivered", false
	case s == gmproto.MessageStatusType_OUTGOING_COMPLETE:
		return true, "sent", false
	case strings.HasPrefix(name, "OUTGOING_FAILED") || s == gmproto.MessageStatusType_OUTGOING_CANCELED || s == gmproto.MessageStatusType_OUTGOING_RESTRICTED:
		return true, "failed", false
	case strings.HasPrefix(name, "OUTGOING_"):
		return true, "pending", false
	case strings.HasPrefix(name, "INCOMING_"):
		return false, "", false
	}
	return false, "", true // tombstones and system notices
}

func (g *gMessages) onMessage(m *gmproto.Message, old bool) {
	convID := m.GetConversationID()
	st := m.GetMessageStatus().GetStatus()
	if st == gmproto.MessageStatusType_MESSAGE_DELETED {
		emit("delete", map[string]any{"network": "gmessages", "chatId": convID, "msgId": m.GetMessageID(), "anyone": true})
		return
	}
	fromMe, status, skip := gmStatus(st)
	if skip {
		return
	}
	g.mu.Lock()
	if g.selfIDs[m.GetParticipantID()] {
		fromMe = true
	}
	g.mu.Unlock()
	msg := Message{
		Network:  "gmessages",
		ChatID:   convID,
		ID:       m.GetMessageID(),
		SenderID: m.GetParticipantID(),
		FromMe:   fromMe,
		Ts:       m.GetTimestamp() / 1000,
		Status:   status,
		History:  old,
	}
	if !fromMe {
		msg.SenderName = g.participantName(convID, m.GetParticipantID())
	} else {
		msg.SenderName = "You"
	}
	var texts []string
	for _, info := range m.GetMessageInfo() {
		if mc := info.GetMessageContent(); mc != nil && mc.GetContent() != "" {
			texts = append(texts, mc.GetContent())
		}
		if md := info.GetMediaContent(); md != nil && msg.Media == nil {
			ref, _ := json.Marshal(map[string]string{"id": md.GetMediaID(), "key": base64.StdEncoding.EncodeToString(md.GetDecryptionKey())})
			msg.Media = &Media{Kind: kindFromMime(md.GetMimeType()), Mime: md.GetMimeType(), Name: md.GetMediaName(), Size: md.GetSize(), Ref: string(ref)}
		}
	}
	msg.Text = strings.Join(texts, "\n")
	if r := m.GetReplyMessage(); r != nil && r.GetMessageID() != "" {
		msg.ReplyTo = &Reply{ID: r.GetMessageID()}
	}
	if msg.Text == "" && msg.Media == nil {
		return
	}
	type gmOut struct {
		Message
		TmpID     string              `json:"tmpId,omitempty"`
		Reactions map[string][]string `json:"reactionSet"`
	}
	out := gmOut{Message: msg, TmpID: m.GetTmpID(), Reactions: map[string][]string{}}
	for _, r := range m.GetReactions() {
		e := r.GetData().GetUnicode()
		if t := r.GetData().GetType(); t != gmproto.EmojiType_CUSTOM && t != gmproto.EmojiType_EMOTIFY {
			e = t.Unicode()
		}
		if e != "" {
			for _, pid := range r.GetParticipantIDs() {
				g.mu.Lock()
				self := g.selfIDs[pid]
				g.mu.Unlock()
				if self {
					pid = "me"
				}
				out.Reactions[e] = append(out.Reactions[e], pid)
			}
		}
	}
	emit("message", out)
	if !old && msg.Media != nil && msg.Media.Size < 16*1024*1024 && !fromMe {
		go func() {
			if p, err := g.downloadRef(context.Background(), msg.Media.Ref, msg.ID, msg.Media); err == nil {
				emit("mediaReady", map[string]any{"network": "gmessages", "chatId": convID, "msgId": msg.ID, "path": p})
			}
		}()
	}
}

func (g *gMessages) initialSync(cli *libgm.Client) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	resp, err := cli.ListConversations(ctx, &gmproto.ListConversationsRequest{Count: 30, Folder: gmproto.ListConversationsRequest_INBOX})
	if err != nil {
		logger.Warnf("gm list conversations: %v", err)
		return
	}
	for _, c := range resp.GetConversations() {
		g.onConversation(c)
		msgs, err := cli.FetchMessages(ctx, c.GetConversationID(), 25, nil)
		if err != nil {
			continue
		}
		list := msgs.GetMessages()
		for i := len(list) - 1; i >= 0; i-- { // oldest first
			g.onMessage(list[i], true)
		}
	}
}

// ---------- outgoing ----------

type gmSendArgs struct {
	Chat    string `json:"chat"`
	ID      string `json:"id"`
	Text    string `json:"text"`
	ReplyTo string `json:"replyTo"`
	Path    string `json:"path"`
	Mime    string `json:"mime"`
	Name    string `json:"name"`
}

func (g *gMessages) simFor(convID string) (*gmproto.SIMPayload, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	c := g.convs[convID]
	out := ""
	if c != nil {
		out = c.GetDefaultOutgoingID()
	}
	if sim := g.sims[out]; sim != nil {
		return sim.GetSIMData().GetSIMPayload(), out
	}
	for id, sim := range g.sims {
		return sim.GetSIMData().GetSIMPayload(), id
	}
	return nil, out
}

func (g *gMessages) sendText(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmSendArgs](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	sim, outID := g.simFor(a.Chat)
	tmp := a.ID
	if tmp == "" {
		tmp = fmt.Sprintf("tmp_%d", time.Now().UnixNano())
	}
	var infos []*gmproto.MessageInfo
	if a.Path != "" {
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
		up, err := cli.UploadMedia(ctx, data, a.Name, a.Mime)
		if err != nil {
			return nil, fmt.Errorf("upload: %w", err)
		}
		infos = append(infos, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: up}})
	}
	if a.Text != "" {
		infos = append(infos, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: a.Text}}})
	}
	req := &gmproto.SendMessageRequest{
		ConversationID: a.Chat,
		MessagePayload: &gmproto.MessagePayload{TmpID: tmp, ConversationID: a.Chat, ParticipantID: outID, TmpID2: tmp, MessageInfo: infos},
		SIMPayload:     sim,
		TmpID:          tmp,
	}
	if a.ReplyTo != "" {
		req.Reply = &gmproto.ReplyPayload{MessageID: a.ReplyTo}
	}
	resp, err := cli.SendMessage(ctx, req)
	if err != nil {
		return nil, err
	}
	if resp.GetStatus() != gmproto.SendMessageResponse_SUCCESS {
		return nil, fmt.Errorf("your phone didn't accept the message (%s)", resp.GetStatus().String())
	}
	return map[string]any{"id": tmp}, nil
}

type gmTarget struct {
	Chat  string `json:"chat"`
	MsgID string `json:"msgId"`
	Emoji string `json:"emoji"`
	Old   string `json:"old"`
	State string `json:"state"`
}

func (g *gMessages) react(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmTarget](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	sim, _ := g.simFor(a.Chat)
	action, emoji := gmproto.SendReactionRequest_ADD, a.Emoji
	switch {
	case a.Emoji == "" && a.Old != "":
		action, emoji = gmproto.SendReactionRequest_REMOVE, a.Old
	case a.Old != "":
		action = gmproto.SendReactionRequest_SWITCH
	}
	_, err = cli.SendReaction(ctx, &gmproto.SendReactionRequest{MessageID: a.MsgID, ReactionData: gmproto.MakeReactionData(emoji), Action: action, SIMPayload: sim})
	return err == nil, err
}

func (g *gMessages) delete(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmTarget](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	resp, err := cli.DeleteMessage(ctx, a.MsgID)
	if err == nil && !resp.GetSuccess() {
		err = errors.New("your phone didn't delete it")
	}
	return err == nil, err
}

func (g *gMessages) markRead(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmTarget](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	return true, cli.MarkRead(ctx, a.Chat, a.MsgID)
}

func (g *gMessages) typing(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmTarget](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	sim, _ := g.simFor(a.Chat)
	return true, cli.SetTyping(ctx, a.Chat, a.State == "composing", sim)
}

func (g *gMessages) download(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[downloadArgs](raw)
	if err != nil {
		return nil, err
	}
	p, err := g.downloadRef(ctx, a.Ref, a.MsgID, &Media{Mime: a.Mime, Name: a.Name})
	if err != nil {
		return nil, err
	}
	return map[string]string{"path": p}, nil
}

func (g *gMessages) downloadRef(ctx context.Context, ref, msgID string, md *Media) (string, error) {
	cli, err := g.client()
	if err != nil {
		return "", err
	}
	var r struct{ ID, Key string }
	if err := json.Unmarshal([]byte(ref), &r); err != nil || r.ID == "" {
		return "", errors.New("this file can't be downloaded")
	}
	key, _ := base64.StdEncoding.DecodeString(r.Key)
	body, err := cli.DownloadMedia(ctx, r.ID, key)
	if err != nil {
		return "", err
	}
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, 200*1024*1024))
	if err != nil {
		return "", err
	}
	return saveMedia(g.dataDir, "gm-"+msgID, md.Mime, md.Name, data)
}

type gmNewChat struct {
	Phone string `json:"phone"`
}

func (g *gMessages) newChat(ctx context.Context, raw json.RawMessage) (any, error) {
	a, err := decode[gmNewChat](raw)
	if err != nil {
		return nil, err
	}
	cli, err := g.client()
	if err != nil {
		return nil, err
	}
	num := strings.TrimSpace(a.Phone)
	resp, err := cli.GetOrCreateConversation(ctx, &gmproto.GetOrCreateConversationRequest{Numbers: []*gmproto.ContactNumber{{MysteriousInt: 2, Number: num, Number2: num}}})
	if err != nil {
		return nil, err
	}
	c := resp.GetConversation()
	if c == nil {
		return nil, errors.New("your phone couldn't start that chat")
	}
	g.onConversation(c)
	name := c.GetName()
	return Chat{Network: "gmessages", ID: c.GetConversationID(), Name: name, IsGroup: c.GetIsGroupChat(), Address: num}, nil
}

func friendlyGM(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, libgm.ErrNoDevicesFound):
		return "Google didn't find a phone for this account. On your phone open Google Messages, tap your profile picture, then Device pairing, and make sure it's signed in to this same Google account."
	case errors.Is(err, libgm.ErrPhoneInactive), errors.Is(err, libgm.ErrPhoneNotFound):
		return "Your phone isn't ready to pair. Open Google Messages on it, check it uses the same Google account, then try again."
	case errors.Is(err, libgm.ErrPairingInitTimeout):
		return "Your phone didn't answer. Keep Google Messages open on it, check its internet connection, and try again."
	case errors.Is(err, libgm.ErrIncorrectEmoji):
		return "A different emoji was tapped on the phone. Try again and tap the one shown here."
	case errors.Is(err, libgm.ErrPairingCancelled):
		return "Pairing was cancelled on the phone."
	case errors.Is(err, libgm.ErrPairingTimeout):
		return "Pairing took too long. Try again."
	case errors.Is(err, events.ErrAttestationRequired):
		return "Google asked for an extra security check this app can't do right now. Open Google Messages on your phone and try again later."
	case errors.Is(err, events.ErrCallerNoPermission):
		return "Google doesn't allow this account to pair (work and family-managed accounts often can't). Try a personal Google account."
	}
	e := err.Error()
	switch {
	case strings.Contains(e, "dial") || strings.Contains(e, "no such host") || strings.Contains(e, "timeout"):
		return "Couldn't reach Google Messages. Check your internet connection and try again."
	case strings.Contains(e, "401") || strings.Contains(e, "unauthenticated"):
		return "Google Messages signed this computer out. Pair it again."
	}
	return e
}
