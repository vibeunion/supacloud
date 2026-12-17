import { createHash } from "node:crypto";
import path from "node:path";

export type PostrustSystemdTemplateOptions = {
  postrustRts: string;
  postrustBinary: string;
  tenantConfigDir: string;
  memoryMax: string;
  cpuWeight: number;
};

const UNIT_SHA256_PLACEHOLDER = "__SUPACLOUD_POSTRUST_UNIT_SHA256__";
const UNIT_SHA256_LINE_PATTERN =
  /^Environment="SUPACLOUD_POSTRUST_UNIT_SHA256=([a-f0-9]{64})"$/m;

function renderPostrustSystemdTemplateWithToken(
  options: PostrustSystemdTemplateOptions,
  unitSha256Token: string,
): string {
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
Environment="SUPACLOUD_POSTRUST_UNIT_SHA256=${unitSha256Token}"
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

export function computePostrustSystemdTemplateSha256(
  options: PostrustSystemdTemplateOptions,
): string {
  const canonicalSkeleton = renderPostrustSystemdTemplateWithToken(
    options,
    UNIT_SHA256_PLACEHOLDER,
  );
  return createHash("sha256").update(canonicalSkeleton, "utf8").digest("hex");
}

export function extractPostrustSystemdTemplateSha256(
  unitContent: string,
): string | null {
  return unitContent.match(UNIT_SHA256_LINE_PATTERN)?.[1] ?? null;
}

export function renderPostrustSystemdTemplate(
  options: PostrustSystemdTemplateOptions,
): string {
  const unitSha256 = computePostrustSystemdTemplateSha256(options);
  return renderPostrustSystemdTemplateWithToken(options, unitSha256);
}
