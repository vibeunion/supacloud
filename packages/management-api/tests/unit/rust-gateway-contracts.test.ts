import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { CreateBindingRequest } from "../../src/contracts/rust/jit-gateway";
import { TenantConfig, TenantRegistrationEnvelope } from "../../src/contracts/rust/realtime-gateway";
import { jitGatewayBindingRequest } from "../../src/services/jit-database-gateway.service";
import { buildRealtimeTenantPayload } from "../../src/services/realtime-tenant-payload";
import { renderRustGatewayModule, rustGatewayContracts } from "../../scripts/rust-gateway-typebox";

const repoRoot = join(import.meta.dir, "../../../..");

describe("Rust gateway wire contracts", () => {
  test("generated TypeBox matches the schemars snapshots", () => {
    for (const target of rustGatewayContracts) {
      const schema = JSON.parse(readFileSync(join(repoRoot, target.schemaPath), "utf8"));
      const generated = renderRustGatewayModule(schema, target.schemaPath);
      const committed = readFileSync(join(repoRoot, target.outputPath), "utf8");
      expect(committed).toBe(generated);
    }
  });

  test("JIT control JSON validates against the Rust request schema", () => {
    const body = jitGatewayBindingRequest({
      credentialId: "cred",
      port: 0,
      expiresAt: new Date(1_700_000_000_000),
      allowedNetworks: { ipv4: ["127.0.0.1/32"], ipv6: [] },
    });
    expect(body).toEqual({
      credential_id: "cred",
      port: 0,
      expires_at_ms: 1_700_000_000_000,
      allowed_networks: { ipv4: ["127.0.0.1/32"], ipv6: [] },
    });
    expect(Value.Check(CreateBindingRequest, body)).toBe(true);
    expect(Value.Check(CreateBindingRequest, { ...body, credential_id: 1 })).toBe(false);
    expect(Value.Check(CreateBindingRequest, { ...body, port: 70000 })).toBe(false);
  });

  test("Realtime registration JSON validates against the Rust envelope", () => {
    const payload = buildRealtimeTenantPayload({
      projectRef: "testref",
      dbHost: "127.0.0.1",
      dbPort: "5432",
      dbName: "supa_testref",
      adminDbPassword: "database-secret",
      jwtSecret: "jwt-secret",
      slotName: "supabase_realtime_testref",
    });
    expect(Value.Check(TenantRegistrationEnvelope, payload)).toBe(true);
    expect(payload.tenant.extensions[0]?.settings.db_port).toBe("5432");

    const missingType = structuredClone(payload);
    delete (missingType.tenant.extensions[0] as { type?: string }).type;
    expect(Value.Check(TenantRegistrationEnvelope, missingType)).toBe(false);

    expect(Value.Check(TenantConfig, {
      id: "proj_demo",
      jwt_secret: "demo_jwt_secret",
      external_id: "demo-external",
      db_host: "127.0.0.1",
      db_port: 5432,
      db_name: "db_demo",
      db_user: "postgres",
      db_password: "password",
    })).toBe(true);
    expect(Value.Check(TenantConfig, {
      id: "proj_demo",
      jwt_secret: "demo_jwt_secret",
      db_port: "5432",
    })).toBe(false);
  });
});
