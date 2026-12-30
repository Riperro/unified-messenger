// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

func assoc(t waE2E.MessageAssociation_AssociationType) *waE2E.MessageContextInfo {
	return &waE2E.MessageContextInfo{MessageAssociation: &waE2E.MessageAssociation{AssociationType: t.Enum()}}
}

func TestWhatsAppPhotoWrappers(t *testing.T) {
	img := &waE2E.ImageMessage{Mimetype: proto.String("image/jpeg"), FileLength: proto.Uint64(1000)}
	// A photo in an album arrives inside an "associated child" message.
	album := &waE2E.Message{AssociatedChildMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: img, MessageContextInfo: assoc(waE2E.MessageAssociation_MEDIA_ALBUM)}}}
	m, a := normalizeWA(album)
	if skipWA(m, a) || mediaOf(m) == nil || mediaOf(m).Kind != "image" {
		t.Fatalf("album photo should show as a photo")
	}
	// The HD copy of a photo we already show is skipped, not shown as "unsupported".
	hd := &waE2E.Message{AssociatedChildMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: img, MessageContextInfo: assoc(waE2E.MessageAssociation_HD_IMAGE_DUAL_UPLOAD)}}}
	if m, a := normalizeWA(hd); !skipWA(m, a) {
		t.Fatalf("HD copy should be skipped")
	}
	// The album header itself has no picture; its photos come one by one.
	if m, a := normalizeWA(&waE2E.Message{AlbumMessage: &waE2E.AlbumMessage{}}); !skipWA(m, a) {
		t.Fatalf("album header should be skipped")
	}
	// Video notes and instant photos have their own fields.
	if m, _ := normalizeWA(&waE2E.Message{PtvMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}); mediaOf(m) == nil || mediaOf(m).Kind != "video" {
		t.Fatalf("video note should show as a video")
	}
	if m, _ := normalizeWA(&waE2E.Message{InstantImageMessage: img}); mediaOf(m) == nil || mediaOf(m).Kind != "image" {
		t.Fatalf("instant photo should show as a photo")
	}
	// A plain caption still comes through.
	cap := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("look")}}
	if m, a := normalizeWA(cap); skipWA(m, a) || textOf(m) != "look" {
		t.Fatalf("caption lost")
	}
	if textOf(&waE2E.Message{GroupInviteMessage: &waE2E.GroupInviteMessage{GroupName: proto.String("Family")}}) == "" {
		t.Fatalf("group invite should have text")
	}
}
