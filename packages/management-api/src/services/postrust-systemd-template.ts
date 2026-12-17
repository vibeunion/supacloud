import path from "node:path";

export type PostrustSystemdTemplateOptions = {
  postrustRts: string;
  postrustBinary: string;
  tenantConfigDir: string;
  memoryMax: string;
  cpuWeight: number;
};

export function renderPostrustSystemdTemplate(options: PostrustSystemdTemplateOptions): string {
  // Postrust has no Haskell RTS. MemoryMax is the tenant limit.
  void options.postrustRts;
  return `
[Unit]
Description=SupaCloud Postrust REST for tenant %i
Documentation=https://github.com/postrust/postrust
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=simple
User=supacloud-%i
Group=supacloud-%i
Environment="SUPACLOUD_POSTRUST_BIN=${options.postrustBinary}"
Environment="SUPACLOUD_POSTRUST_CONFIG_DIR=${options.tenantConfigDir}"
Environment="SUPACLOUD_POSTRUST_CONFIG_TRUST_ROOT=${path.dirname(options.tenantConfigDir)}"
Environment="SUPACLOUD_POSTRUST_BINARY_TRUST_ROOT=${path.dirname(path.dirname(options.postrustBinary))}"
Environment="SUPACLOUD_POSTRUST_CONTROL_UID=0"
# Keep glibc malloc arenas bounded; the launcher forwards this tuning variable.
Environment="MALLOC_ARENA_MAX=2"
ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i
Restart=on-failure
RestartSec=5

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${options.tenantConfigDir}
MemoryMax=${options.memoryMax}
CPUWeight=${options.cpuWeight}

[Install]
WantedBy=multi-user.target
`.trim();
}
