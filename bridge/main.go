// SPDX-License-Identifier: AGPL-3.0-or-later
// Command um-bridge is the WhatsApp + Google Messages side of Unified Messenger.
//
// It is started by the app as a child process and speaks newline-delimited JSON
// over stdin/stdout:
//
//	request  -> {"id":1,"cmd":"wa.sendText","args":{...}}
//	response <- {"id":1,"ok":true,"result":{...}}   or {"id":1,"ok":false,"error":"..."}
//	event    <- {"event":"message","data":{...}}
//
// Logs go to stderr. Nothing in this process talks to the network until the
// app sends a "*.connect" or "*.login" command.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync"
)

type request struct {
	ID   int64           `json:"id"`
	Cmd  string          `json:"cmd"`
	Args json.RawMessage `json:"args"`
}

type response struct {
	ID     int64  `json:"id"`
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

type eventOut struct {
	Event string `json:"event"`
	Data  any    `json:"data"`
}

var (
	outMu  sync.Mutex
	out    = json.NewEncoder(os.Stdout)
	logger = newLogger()
)

func writeOut(v any) {
	outMu.Lock()
	defer outMu.Unlock()
	if err := out.Encode(v); err != nil {
		logger.Errorf("write stdout: %v", err)
	}
}

// emit sends an asynchronous event to the app.
func emit(event string, data any) { writeOut(eventOut{Event: event, Data: data}) }

type handler func(ctx context.Context, args json.RawMessage) (any, error)

func main() {
	dataDir := flag.String("data", "", "directory for session databases and media cache")
	flag.Parse()
	if *dataDir == "" {
		home, _ := os.UserConfigDir()
		*dataDir = filepath.Join(home, "UnifiedMessenger", "bridge")
	}
	if err := os.MkdirAll(filepath.Join(*dataDir, "media"), 0o700); err != nil {
		fmt.Fprintln(os.Stderr, "cannot create data dir:", err)
		os.Exit(1)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wa := newWhatsApp(*dataDir)
	gm := newGMessages(*dataDir)
	handlers := map[string]handler{
		"ping": func(context.Context, json.RawMessage) (any, error) { return "pong", nil },
	}
	wa.register(handlers)
	gm.register(handlers)

	emit("ready", map[string]any{"networks": []string{"whatsapp", "gmessages"}})

	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		var req request
		if err := json.Unmarshal(sc.Bytes(), &req); err != nil {
			logger.Warnf("bad request line: %v", err)
			continue
		}
		h, ok := handlers[req.Cmd]
		if !ok {
			writeOut(response{ID: req.ID, Error: "unknown command " + req.Cmd})
			continue
		}
		go func(req request) {
			defer func() {
				if r := recover(); r != nil {
					logger.Errorf("panic in %s: %v\n%s", req.Cmd, r, debug.Stack())
					writeOut(response{ID: req.ID, Error: fmt.Sprintf("internal error: %v", r)})
				}
			}()
			res, err := h(ctx, req.Args)
			if err != nil {
				writeOut(response{ID: req.ID, Error: err.Error()})
				return
			}
			writeOut(response{ID: req.ID, OK: true, Result: res})
		}(req)
	}
	// stdin closed: the app went away.
	wa.shutdown()
	gm.shutdown()
}

func decode[T any](raw json.RawMessage) (T, error) {
	var v T
	if len(raw) == 0 {
		return v, nil
	}
	err := json.Unmarshal(raw, &v)
	return v, err
}

var errNotConnected = errors.New("not connected")
