-- Local test server for Unified Messenger. NOT for internet use:
-- it allows open registration and unencrypted logins on localhost.
admins = { }
modules_enabled = {
  "roster"; "saslauth"; "tls"; "dialback"; "disco"; "carbons"; "pep"; "private";
  "blocklist"; "vcard4"; "vcard_legacy"; "version"; "uptime"; "time"; "ping";
  "register"; "mam"; "csi_simple"; "smacks"; "bookmarks"; "websocket"; "http";
  "admin_shell"; "cloud_notify";
}
allow_registration = true
c2s_require_encryption = false
allow_unencrypted_plain_auth = true
consider_websocket_secure = true
cross_domain_websocket = true
http_ports = { 5280 }
http_interfaces = { "*" }
http_external_url = "http://localhost:5280/"
archive_expires_after = "1y"
default_archive_policy = true
storage = "internal"
log = { info = "*console" }
pidfile = "/tmp/prosody.pid"
certificates = "certs"

VirtualHost "localhost"
Component "upload.localhost" "http_file_share"
  http_file_share_size_limit = 100*1024*1024
  http_host = "localhost"
  http_external_url = "http://localhost:5280/"
Component "conference.localhost" "muc"
  modules_enabled = { "muc_mam" }
  restrict_room_creation = false
