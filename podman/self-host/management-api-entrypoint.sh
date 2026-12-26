#!/bin/sh
set -eu

BIN="${SUPACLOUD_PLATFORMD_BIN:-/usr/local/bin/supacloud-platformd}"
"$BIN" init-db
exec "$BIN" api
