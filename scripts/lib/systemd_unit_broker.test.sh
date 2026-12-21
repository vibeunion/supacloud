#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/bin" "$TMP_DIR/requests" "$TMP_DIR/units"

cat > "$TMP_DIR/bin/install" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
source_file="$3"; target="$4"
[[ "$1" == "-m" && "$2" == "0644" ]] || exit 2
mkdir -p "$(dirname "$target")"
cp "$source_file" "$target"
SH
cat > "$TMP_DIR/bin/systemctl" <<'SH'
#!/usr/bin/env bash
[[ "$1" == "daemon-reload" ]] || exit 2
SH
chmod 755 "$TMP_DIR/bin/"*

render_canonical_postrust_unit() {
  local opsd_bin="$ROOT_DIR/crates/target/debug/supacloud-opsd"
  if [[ -x "$opsd_bin" ]]; then
    "$opsd_bin" systemd render-postrust-template "/opt/supacloud/postrust-v16.5/bin/postrust" "/etc/supabase/tenants" "64M" "20" "-N2 -A8m"
  else
    cargo run --manifest-path "$ROOT_DIR/crates/Cargo.toml" --locked -q -p supacloud-opsd -- systemd render-postrust-template "/opt/supacloud/postrust-v16.5/bin/postrust" "/etc/supabase/tenants" "64M" "20" "-N2 -A8m"
  fi
}

token=01234567-89ab-cdef-0123-456789abcdef
printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
render_canonical_postrust_unit > "$TMP_DIR/requests/$token.unit"

sed \
  -e "s#request_dir=\"/run/supacloud-unit-requests\"#request_dir=\"$TMP_DIR/requests\"#" \
  -e "s#/etc/systemd/system/#$TMP_DIR/units/#g" \
  "$ROOT_DIR/scripts/lib/systemd_unit_broker.sh" > "$TMP_DIR/broker.sh"
PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token"
grep -Fq 'ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i' "$TMP_DIR/units/supacloud-postrust@.service"
[[ ! -e "$TMP_DIR/requests/$token.request" ]]
[[ ! -e "$TMP_DIR/requests/$token.unit" ]]

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=misplaced\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nStartLimitBurst=3\nStartLimitIntervalSec=60\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStart=/usr/local/libexec/supacloud/postrust-launcher %%i\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted Service-scoped start limits" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStart=/usr/local/libexec/supacloud/postrust-launcher %%i\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token"
grep -Fq 'EnvironmentFile=/etc/supabase/tenants/%i.env' "$TMP_DIR/units/supacloud-postrust@.service"

printf 'operation=remove\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token"
[[ ! -e "$TMP_DIR/units/supacloud-postrust@.service" ]]

printf 'operation=install\nunit_name=evil.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Service]\nExecStart=/bin/sh\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted an unapproved unit name" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=root\nGroup=root\nNoNewPrivileges=true\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted a root systemd identity" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStartPre=/bin/sh\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted an unsupported systemd directive" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nExecStart=+/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted a privileged execution prefix" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=bad\001value\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted a control character" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nEnvironmentFile=-/etc/supabase/management-api.env\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted the control-plane environment file" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-postrust@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nEnvironmentFile=/etc/supabase/tenants/%%i.env\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted duplicate Postrust environment files" >&2
  exit 1
fi

printf 'operation=install\nunit_name=supacloud-gotrue@.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-%%i\nGroup=supacloud-%%i\nNoNewPrivileges=true\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted a GoTrue unit without its environment file" >&2
  exit 1
fi


printf 'operation=install\nunit_name=supacloud-frontend-demo-abc123ff.service\n' > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=test\n[Service]\nType=oneshot\nUser=supacloud-demo\nGroup=supacloud-demo\nNoNewPrivileges=true\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
  echo "broker accepted a frontend unit without its environment file" >&2
  exit 1
fi

application_unit="supacloud-application-demo-01234567-89ab-4def-8123-456789abcdef-api.service"
printf 'operation=install\nunit_name=%s\n' "$application_unit" > "$TMP_DIR/requests/$token.request"
printf '[Unit]\nDescription=SupaCloud Application demo (api)\nAfter=network.target\n[Service]\nType=simple\nUser=supacloud-demo\nGroup=supacloud-demo\nNoNewPrivileges=true\nEnvironmentFile=/var/supacloud/application-runtime/demo/01234567-89ab-4def-8123-456789abcdef/api.env\nExecStart=/bin/true\nRestart=always\nTimeoutStopSec=15\n[Install]\nWantedBy=multi-user.target\n' > "$TMP_DIR/requests/$token.unit"
cp "$TMP_DIR/requests/$token.unit" "$TMP_DIR/application.unit"
PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token"
grep -Fq 'TimeoutStopSec=15' "$TMP_DIR/units/$application_unit"

for replacement in \
  's#/api.env#/jobs.env#' \
  's#supacloud-demo#supacloud-other#g' \
  's#EnvironmentFile=#EnvironmentFile=-#'; do
  printf 'operation=install\nunit_name=%s\n' "$application_unit" > "$TMP_DIR/requests/$token.request"
  sed "$replacement" "$TMP_DIR/application.unit" > "$TMP_DIR/requests/$token.unit"
  if PATH="$TMP_DIR/bin:$PATH" bash "$TMP_DIR/broker.sh" "$token" >/dev/null 2>&1; then
    echo "broker accepted an application runtime identity mismatch" >&2
    exit 1
  fi
done
