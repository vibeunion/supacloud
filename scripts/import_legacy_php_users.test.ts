import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPhpPasswordHash,
  DEFAULT_LEGACY_PHP_NAMESPACE,
  parseCsv,
  parseLegacyInput,
  parseLegacyPhpCliArgs,
  runLegacyPhpUserImport,
  uuidv5,
} from "./import_legacy_php_users.ts";

const tempDirs: string[] = [];
const valid2y = `$2y$10$${"a".repeat(53)}`;
const valid2b = `$2b$12$${"b".repeat(53)}`;
const unsupportedArgon2 =
  "$argon2id$v=19$m=65536,t=4,p=1$c29tZXNhbHQ$c29tZWhhc2g";

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "legacy-php-import-"));
  tempDirs.push(dir);
  return dir;
}

describe("legacy PHP user import planning", () => {
  test("accepts only FerrisKey bcrypt envelope ($2a/$2b/$2y cost 04..14, 60 chars)", () => {
    expect(classifyPhpPasswordHash(valid2y)).toMatchObject({
      kind: "valid_bcrypt",
      variant: "2y",
      cost: 10,
    });
    expect(classifyPhpPasswordHash(valid2b)).toMatchObject({
      kind: "valid_bcrypt",
      variant: "2b",
      cost: 12,
    });
    expect(classifyPhpPasswordHash(null)).toEqual({ kind: "passwordless" });
    expect(classifyPhpPasswordHash("   ")).toEqual({ kind: "passwordless" });
    expect(
      classifyPhpPasswordHash(`$2y$15$${"c".repeat(53)}`),
    ).toMatchObject({ kind: "unsupported" });
    expect(classifyPhpPasswordHash(unsupportedArgon2)).toMatchObject({
      kind: "unsupported",
    });
    expect(classifyPhpPasswordHash("$P$B1234567890abcdef")).toMatchObject({
      kind: "unsupported",
    });
  });

  test("parses RFC 4180 CSV rows and produces stable UUIDv5 mappings", () => {
    const rows = parseCsv(
      [
        "legacy_id,email,password_hash,user_metadata",
        `1001,"Alice@Example.com","${valid2y}","{""name"":""a,b""}"`,
      ].join("\n"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["legacy_id"]).toBe("1001");
    expect(rows[0]?.["email"]).toBe("Alice@Example.com");
    expect(rows[0]?.["user_metadata"]).toBe('{"name":"a,b"}');

    const first = uuidv5("legacy-php:legacy:1001", DEFAULT_LEGACY_PHP_NAMESPACE);
    const second = uuidv5(
      "legacy-php:legacy:1001",
      DEFAULT_LEGACY_PHP_NAMESPACE,
    );
    expect(first).toBe(second);
    expect(first).not.toBe(uuidv5("legacy-php:legacy:1002"));
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
  });

  test("writes FerrisKey-ready artifacts with private permissions and redacted reports", async () => {
    const dir = await makeTempDir();
    const input = join(dir, "legacy-users.csv");
    const output = join(dir, "out");
    const explicitUuid = "11111111-1111-4111-8111-111111111111";
    await writeFile(
      input,
      [
        "id,email,phone,password_hash,email_verified,roles,user_metadata,created_at",
        `1001,Alice@Example.com,,${valid2y},1,"admin:ops,editor","{""plan"":""pro""}",2024-01-02T03:04:05Z`,
        `${explicitUuid},bob@example.com,+8613800000000,"${unsupportedArgon2}",,member,,1700000000`,
        `1003,carol@example.com,,,false,,,`,
      ].join("\n"),
    );

    const blocked = await runLegacyPhpUserImport({
      inputFile: input,
      outputDir: output,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.report.blockers).toBe(1);
    expect(blocked.report.written_files).toEqual([
      join(output, "report.json"),
    ]);
    await expect(stat(join(output, "legacy-users.csv"))).rejects.toThrow();

    const result = await runLegacyPhpUserImport({
      inputFile: input,
      outputDir: output,
      allowUnsupportedHashes: true,
    });
    expect(result.ok).toBe(true);
    expect(result.report.summary).toEqual({
      total_rows: 3,
      eligible_users: 3,
      bcrypt_hashes: 1,
      passwordless_users: 1,
      unsupported_hash_users: 1,
      reset_required_users: 1,
      skipped_deleted: 0,
      skipped_anonymous: 0,
      invalid_rows: 0,
      duplicate_rows: 0,
      sanitized_colon_roles: 1,
    });

    const usersCsv = await readFile(join(output, "legacy-users.csv"), "utf8");
    expect(usersCsv).toContain(
      "id,email,encrypted_password,email_verified,created_at",
    );
    expect(usersCsv).toContain(
      `${uuidv5("legacy-php:legacy:1001")},alice@example.com,${valid2y},true,2024-01-02T03:04:05.000Z`,
    );
    expect(usersCsv).toContain(
      `${explicitUuid},bob@example.com,,false,2023-11-14T22:13:20.000Z`,
    );
    expect(usersCsv).not.toContain("argon2");
    expect(usersCsv.split("\n")).toHaveLength(5);

    const request = JSON.parse(
      await readFile(join(output, "migrate-ferriskey-request.json"), "utf8"),
    ) as { source_users: Array<Record<string, unknown>> };
    expect(request.source_users).toHaveLength(3);
    expect(request.source_users[0]).toMatchObject({
      id: uuidv5("legacy-php:legacy:1001"),
      email: "alice@example.com",
      email_confirmed: true,
      encrypted_password: valid2y,
      is_anonymous: false,
      deleted: false,
    });
    const firstMeta = request.source_users[0]?.["raw_user_meta_data"] as Record<
      string,
      unknown
    >;
    expect(firstMeta).toMatchObject({
      legacy_id: "1001",
      legacy_source: "legacy-php",
      plan: "pro",
    });
    const firstAppMeta = request.source_users[0]?.["raw_app_meta_data"] as Record<
      string,
      unknown
    >;
    expect(firstAppMeta["roles"]).toEqual([
      "authenticated",
      "admin_ops",
      "editor",
    ]);
    expect(firstAppMeta["role"]).toBe("admin_ops");
    expect(request.source_users[1]).toMatchObject({
      id: explicitUuid,
      encrypted_password: null,
    });
    expect(
      (request.source_users[1]?.["raw_app_meta_data"] as Record<string, unknown>)[
        "password_reset_required"
      ],
    ).toBe(true);

    const idMap = await readFile(join(output, "id-map.csv"), "utf8");
    expect(idMap).toContain(
      `1001,${uuidv5("legacy-php:legacy:1001")},alice@example.com,`,
    );
    expect(idMap).toContain(`${explicitUuid},bob@example.com,+8613800000000`);

    const reportRaw = await readFile(join(output, "report.json"), "utf8");
    const persistedReport = JSON.parse(reportRaw) as {
      written_files: string[];
    };
    expect(reportRaw).toContain('"ok": true');
    expect(persistedReport.written_files).toHaveLength(4);
    expect(reportRaw).not.toContain(valid2y);
    expect(reportRaw).not.toContain("argon2");
    for (const file of [
      "legacy-users.csv",
      "migrate-ferriskey-request.json",
      "id-map.csv",
      "report.json",
    ]) {
      const fileStat = await stat(join(output, file));
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });

  test("blocks invalid, duplicate, and plaintext-password rows instead of silently exporting them", async () => {
    const dir = await makeTempDir();
    const input = join(dir, "bad.csv");
    await writeFile(
      input,
      [
        "legacy_id,email,password,password_hash",
        "1,dup@example.com,,${valid2y}",
        "2,dup@example.com,,${valid2y}",
        "3,,plaintext-secret,${valid2y}",
        ",,,note",
      ].join("\n"),
    );

    const result = await runLegacyPhpUserImport({
      inputFile: input,
      outputDir: join(dir, "out"),
      allowUnsupportedHashes: true,
    });
    expect(result.ok).toBe(false);
    const codes = result.report.issues.map((issue) => issue.code);
    expect(codes).toContain("duplicate_email");
    expect(codes).toContain("plaintext_password_not_allowed");
    expect(codes).toContain("missing_identity");
    expect(result.report.summary.invalid_rows).toBe(1);
    expect(result.report.summary.duplicate_rows).toBe(1);
    expect(JSON.stringify(result.report)).not.toContain("plaintext-secret");
  });

  test("supports JSONL input and deterministic email fallback without legacy IDs", async () => {
    const parsed = parseLegacyInput(
      "users.jsonl",
      [
        JSON.stringify({
          legacy_id: "7",
          email: "A@Example.com",
          password_hash: valid2b,
          email_verified: true,
          roles: ["staff"],
        }),
        JSON.stringify({ email: "fallback@example.com", deleted: true }),
        JSON.stringify({ email: "anon@example.com", is_anonymous: true }),
      ].join("\n"),
    );
    expect(parsed.format).toBe("jsonl");
    expect(parsed.records).toHaveLength(3);

    const dir = await makeTempDir();
    const input = join(dir, "users.jsonl");
    const output = join(dir, "out");
    await writeFile(
      input,
      [
        JSON.stringify({
          legacy_id: "7",
          email: "A@Example.com",
          password_hash: valid2b,
          email_verified: true,
          roles: ["staff"],
        }),
        JSON.stringify({
          email: "fallback@example.com",
          phone: "+8613900000000",
        }),
        JSON.stringify({ email: "deleted@example.com", deleted: true }),
        JSON.stringify({ email: "anon@example.com", is_anonymous: true }),
      ].join("\n"),
    );

    const result = await runLegacyPhpUserImport({
      inputFile: input,
      outputDir: output,
    });
    expect(result.ok).toBe(true);
    expect(result.report.input_format).toBe("jsonl");
    expect(result.report.summary.eligible_users).toBe(2);
    expect(result.report.summary.skipped_deleted).toBe(1);
    expect(result.report.summary.skipped_anonymous).toBe(1);
    const request = JSON.parse(
      await readFile(join(output, "migrate-ferriskey-request.json"), "utf8"),
    ) as { source_users: Array<{ id: string; email: string }> };
    expect(request.source_users[0]?.id).toBe(
      uuidv5("legacy-php:legacy:7"),
    );
    expect(request.source_users[1]?.id).toBe(
      uuidv5("legacy-php:email:fallback@example.com"),
    );
  });

  test("parses CLI flags safely and requires explicit output directory", () => {
    expect(
      parseLegacyPhpCliArgs(["--input", "users.csv", "--output-dir", "out"]),
    ).toMatchObject({
      help: false,
      inputFile: "users.csv",
      outputDir: "out",
      sourceName: "legacy-php",
      allowUnsupportedHashes: false,
      strict: false,
    });
    expect(() => parseLegacyPhpCliArgs(["--input", "users.csv"])).toThrow(
      "--output-dir",
    );
    expect(() =>
      parseLegacyPhpCliArgs([
        "--input",
        "users.csv",
        "--output-dir",
        "out",
        "--unknown",
      ]),
    ).toThrow("Unknown argument");
  });
});
