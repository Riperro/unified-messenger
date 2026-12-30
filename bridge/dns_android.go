// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build android

package main

// Android has no /etc/resolv.conf, so Go's own resolver (we build without
// cgo) would ask 127.0.0.1 and fail. The Android app passes the phone's DNS
// servers in UM_DNS ("1.2.3.4,5.6.7.8"); we fall back to public resolvers.

import (
	"context"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

func init() {
	var servers []string
	for _, s := range strings.Split(os.Getenv("UM_DNS"), ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if ip := net.ParseIP(s); ip != nil {
			servers = append(servers, net.JoinHostPort(ip.String(), "53"))
		}
	}
	servers = append(servers, "1.1.1.1:53", "8.8.8.8:53")
	var next atomic.Uint32
	d := net.Dialer{Timeout: 5 * time.Second}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var err error
			for i := 0; i < len(servers); i++ {
				addr := servers[int(next.Add(1))%len(servers)]
				var c net.Conn
				if c, err = d.DialContext(ctx, network, addr); err == nil {
					return c, nil
				}
			}
			return nil, err
		},
	}
}
