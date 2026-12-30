// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/rs/zerolog"
	waLog "go.mau.fi/whatsmeow/util/log"
)

type stderrLogger struct{ mod string }

func newLogger() stderrLogger { return stderrLogger{"bridge"} }

func (l stderrLogger) p(level, msg string, args ...any) {
	fmt.Fprintf(os.Stderr, "%s [%s %s] %s\n", time.Now().Format("15:04:05.000"), l.mod, level, fmt.Sprintf(msg, args...))
}
func (l stderrLogger) Debugf(m string, a ...any) {
	if os.Getenv("UM_DEBUG") != "" {
		l.p("DEBUG", m, a...)
	}
}
func (l stderrLogger) Infof(m string, a ...any)  { l.p("INFO", m, a...) }
func (l stderrLogger) Warnf(m string, a ...any)  { l.p("WARN", m, a...) }
func (l stderrLogger) Errorf(m string, a ...any) { l.p("ERROR", m, a...) }
func (l stderrLogger) Sub(m string) waLog.Logger { return stderrLogger{l.mod + "/" + m} }

func zlog(component string) zerolog.Logger {
	level := zerolog.InfoLevel
	if os.Getenv("UM_DEBUG") != "" {
		level = zerolog.DebugLevel
	}
	return zerolog.New(zerolog.ConsoleWriter{Out: os.Stderr, TimeFormat: "15:04:05.000", NoColor: true}).
		With().Timestamp().Str("component", component).Logger().Level(level)
}
