// SPDX-License-Identifier: AGPL-3.0-or-later
package main

// The unified model shared by every network. The app's core uses the same
// shapes for XMPP, so the UI never needs to know which network a chat is on.

type Chat struct {
	Network string `json:"network"`
	ID      string `json:"id"`
	Name    string `json:"name"`
	IsGroup bool   `json:"isGroup"`
	Unread  int    `json:"unread"`
	LastTs  int64  `json:"lastTs,omitempty"`
	Preview string `json:"preview,omitempty"`
	Address string `json:"address,omitempty"` // phone number or JID shown under the name
}

type Media struct {
	Kind     string `json:"kind"` // image | video | audio | voice | file | sticker
	Mime     string `json:"mime,omitempty"`
	Name     string `json:"name,omitempty"`
	Size     int64  `json:"size,omitempty"`
	Path     string `json:"path,omitempty"` // local file once downloaded
	Ref      string `json:"ref,omitempty"`  // opaque handle for "download"
	Duration int    `json:"duration,omitempty"`
}

type Reply struct {
	ID     string `json:"id"`
	Sender string `json:"sender,omitempty"`
	Text   string `json:"text,omitempty"`
}

type Contact struct {
	Name  string `json:"name"`
	Phone string `json:"phone,omitempty"`
}

type Message struct {
	Network    string              `json:"network"`
	ChatID     string              `json:"chatId"`
	ID         string              `json:"id"`
	SenderID   string              `json:"senderId"`
	SenderName string              `json:"senderName,omitempty"`
	FromMe     bool                `json:"fromMe"`
	Ts         int64               `json:"ts"` // unix ms
	Text       string              `json:"text,omitempty"`
	Media      *Media              `json:"media,omitempty"`
	ReplyTo    *Reply              `json:"replyTo,omitempty"`
	Status     string              `json:"status,omitempty"` // pending | sent | delivered | read | failed
	Edited     bool                `json:"edited,omitempty"`
	Deleted    bool                `json:"deleted,omitempty"`
	Reactions  map[string][]string `json:"reactions,omitempty"` // emoji -> sender ids
	History    bool                `json:"history,omitempty"`   // came from backfill, don't notify
	Contact    *Contact            `json:"contact,omitempty"`   // a shared contact card
}

type AccountState struct {
	Network  string `json:"network"`
	State    string `json:"state"` // logged_out | pairing | connecting | connected | disconnected | error
	QR       string `json:"qr,omitempty"`
	Me       string `json:"me,omitempty"`
	MeName   string `json:"meName,omitempty"`
	Error    string `json:"error,omitempty"`
	Code     string `json:"code,omitempty"`  // phone pairing code (WhatsApp "link with phone number")
	Emoji    string `json:"emoji,omitempty"` // Google account pairing: the emoji to tap on the phone
	EmojiImg string `json:"emojiImg,omitempty"`
}
