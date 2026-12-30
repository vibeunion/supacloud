import { describe, expect, test } from "bun:test";
import {
  CORE_OFFLINE_COMPONENTS,
  OFFLINE_BUNDLE_MANIFEST_SCHEMA,
  classifyComponentUpgradeRisk,
  evaluateExternalPostgresPreflight,
  evaluateOfflineUpgradePreflight,
  generateOfflineBundleSigningKeyPair,
  normalizeExternalPostgresConnection,
  parseOfflineBundleManifest,
  redactPostgresUrl,
  renderPortableBinarySystemdUnit,
  renderPortableContainerSystemdUnit,
  resolveLinuxDistroCompatibility,
  resolveSystemdAfterUnitsForDatabaseMode,
  signOfflineBundleManifest,
  verifyOfflineBundleManifestSignature,
  type OfflineBundleManifest,
  type OfflineComponentEntry,
} from "./offline-bundle";

function makeCoreManifest(arch: "amd64" | "arm64" = "arm64"): OfflineBundleManifest {
  const components: OfflineComponentEntry[] = CORE_OFFLINE_COMPONENTS.map((id, index) => {
    const upgradeClass = classifyComponentUpgradeRisk(id);
    return {
      id,
      version: id === "postrust" ? "6.0.0+supacloud.1" : "0.159.0",
      category: "core",
      delivery_kind:
        id === "postgres"
          ? "oci-image-archive"
          : id === "web-console"
            ? "static-web-archive"
            : "native-binary",
      upgrade_class: upgradeClass,
      relative_path: `core/${id}.artifact`,
      sha256: `${String(index).padStart(2, "0")}${"a".repeat(62)}`,
      size_bytes: 10 * 1024 * 1024,
      requires_db_backup: upgradeClass === "class-b",
      supports_arm64_64k_page: true,
      ...(id === "postrust" ? { patch_stamp: "postrust-v6.0.0-graphql-type-names" } : {}),
      health_endpoint: "http://127.0.0.1:9090/health",
    };
  });

  return {
    schema: OFFLINE_BUNDLE_MANIFEST_SCHEMA,
    bundle_id: `supacloud-offline-0.159.0-linux-${arch}`,
    bundle_kind: "core",
    release_version: "0.159.0",
    architecture: arch,
    built_at: "2026-12-16T08:00:00.000Z",
    source_commit: "9ba0954d40000000000000000000000000000000",
    min_glibc_version: "2.28",
    supported_distro_families: ["debian", "ubuntu", "rhel", "openeuler", "anolis", "opencloudos"],
    total_unpacked_bytes: CORE_OFFLINE_COMPONENTS.length * 10 * 1024 * 1024,
    components,
  };
}

describe("offline-bundle Linux & domestic OS compatibility", () => {
  test("supports openEuler 22.03 LTS on Kunpeng ARM64 with 64KB pages, SELinux enforcing, and Podman 3.4 without Quadlet", () => {
    const report = resolveLinuxDistroCompatibility({
      osReleaseText: [
        'NAME="openEuler"',
        'VERSION="22.03 (LTS-SP3)"',
        'ID="openEuler"',
        'VERSION_ID="22.03"',
        'PRETTY_NAME="openEuler 22.03 (LTS-SP3)"',
      ].join("\n"),
      unameMachine: "aarch64",
      pageSizeBytes: 65536,
      selinuxMode: "enforcing",
      podmanVersion: "3.4.4",
    });

    expect(report.supported).toBe(true);
    expect(report.distroFamily).toBe("openeuler");
    expect(report.architecture).toBe("arm64");
    expect(report.requires64kPageCompatibleRuntime).toBe(true);
    expect(report.quadletSupported).toBe(false);
    expect(report.systemdUnitStrategy).toBe("standard-service");
    expect(report.selinuxVolumeFlag).toBe(":Z");
    expect(report.requiresRestorecon).toBe(true);
    expect(report.hostRepoIsolation).toBe("strict-zero-mutation");
    expect(report.blockers).toEqual([]);
  });

  test("supports Anolis OS 8 with pre-installed Docker Engine and OpenCloudOS 9 with Podman 4.9", () => {
    const anolis = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="anolis"\nVERSION_ID="8.8"\nPRETTY_NAME="Anolis OS 8.8"\n',
      unameMachine: "x86_64",
      pageSizeBytes: 4096,
      selinuxMode: "disabled",
      dockerVersion: "24.0.7",
    });
    expect(anolis.supported).toBe(true);
    expect(anolis.distroFamily).toBe("anolis");
    expect(anolis.containerRuntime).toBe("docker");
    expect(anolis.systemdUnitStrategy).toBe("standard-service");

    const opencloud = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="opencloudos"\nVERSION_ID="9.2"\nPRETTY_NAME="OpenCloudOS 9.2"\n',
      unameMachine: "x86_64",
      pageSizeBytes: 4096,
      selinuxMode: "enforcing",
      podmanVersion: "4.9.4",
    });
    expect(opencloud.supported).toBe(true);
    expect(opencloud.distroFamily).toBe("opencloudos");
    expect(opencloud.quadletSupported).toBe(true);
  });

  test("supports Debian 12, Ubuntu 24.04, and Rocky Linux 9, blocks missing container runtimes in bundled DB mode, and allows bare metal in external DB mode", () => {
    for (const [id, ver] of [
      ["debian", "12"],
      ["ubuntu", "24.04"],
      ["rocky", "9.4"],
    ] as const) {
      const ok = resolveLinuxDistroCompatibility({
        osReleaseText: `ID="${id}"\nVERSION_ID="${ver}"\n`,
        unameMachine: "x86_64",
        pageSizeBytes: 4096,
        selinuxMode: "disabled",
        podmanVersion: "4.3.1",
      });
      expect(ok.supported).toBe(true);
    }

    const bareHostBundled = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="openEuler"\nVERSION_ID="24.03"\n',
      unameMachine: "x86_64",
      pageSizeBytes: 4096,
      selinuxMode: "enforcing",
    });
    expect(bareHostBundled.supported).toBe(false);
    expect(bareHostBundled.blockers[0]).toContain("addon-runtime-podman");

    const bareHostExternalDb = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="openEuler"\nVERSION_ID="24.03"\n',
      unameMachine: "x86_64",
      pageSizeBytes: 4096,
      selinuxMode: "enforcing",
      databaseMode: "external",
    });
    expect(bareHostExternalDb.supported).toBe(true);
    expect(bareHostExternalDb.blockers).toEqual([]);
    expect(bareHostExternalDb.warnings.some((w) => w.includes("external database mode"))).toBe(true);
  });
});

describe("Ed25519 signing, Class A/B/C preflight, and portable non-Quadlet systemd rendering", () => {
  test("signs and verifies core offline manifest offline and computes Class-B preflight backup requirement", () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const manifest = makeCoreManifest("arm64");
    const sig = signOfflineBundleManifest(manifest, keys.privateKeyPem);

    expect(verifyOfflineBundleManifestSignature(manifest, sig, keys.publicKeyPem)).toBe(true);
    const tampered = structuredClone(manifest);
    tampered.release_version = "0.159.1";
    expect(verifyOfflineBundleManifestSignature(tampered, sig, keys.publicKeyPem)).toBe(false);

    const host = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="openEuler"\nVERSION_ID="22.03"\n',
      unameMachine: "aarch64",
      pageSizeBytes: 65536,
      selinuxMode: "enforcing",
      podmanVersion: "3.4.4",
    });

    const preflight = evaluateOfflineUpgradePreflight({
      manifest,
      signatureBase64: sig,
      trustedPublicKeyPem: keys.publicKeyPem,
      hostCompatibility: host,
      availableDiskBytes: 5 * 1024 * 1024 * 1024,
      installedComponentVersions: {
        "management-api": "0.158.0",
        postrust: "3.5.0+supacloud.2",
      },
      artifactDigestsVerified: true,
    });

    expect(preflight.ready).toBe(true);
    expect(preflight.signatureVerified).toBe(true);
    expect(preflight.highestRiskClass).toBe("class-b");
    expect(preflight.requiresPreUpgradeBackup).toBe(true);
  });


  test("blocks ARM64 64KB hosts when bundle components do not declare verified 64KB support", () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const manifest = makeCoreManifest("arm64");
    for (const component of manifest.components) {
      component.supports_arm64_64k_page = false;
    }
    const sig = signOfflineBundleManifest(manifest, keys.privateKeyPem);
    const host = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="openEuler"\nVERSION_ID="22.03"\n',
      unameMachine: "aarch64",
      pageSizeBytes: 65536,
      selinuxMode: "enforcing",
      podmanVersion: "3.4.4",
    });
    const preflight = evaluateOfflineUpgradePreflight({
      manifest,
      signatureBase64: sig,
      trustedPublicKeyPem: keys.publicKeyPem,
      hostCompatibility: host,
      availableDiskBytes: 5 * 1024 * 1024 * 1024,
      installedComponentVersions: {},
      artifactDigestsVerified: true,
    });
    expect(preflight.ready).toBe(false);
    expect(preflight.blockers.join(" ")).toContain("Components incompatible with ARM64 64KB kernel page size");
  });

  test("validates Class-A single-component hot-patch bundle without requiring DB backup", () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const patchManifest = parseOfflineBundleManifest({
      schema: OFFLINE_BUNDLE_MANIFEST_SCHEMA,
      bundle_id: "patch-postrust-6.0.0-supacloud.1-linux-amd64",
      bundle_kind: "patch",
      release_version: "0.163.0",
      architecture: "amd64",
      built_at: "2026-12-30T08:30:00.000Z",
      source_commit: "9ba0954d40000000000000000000000000000000",
      min_glibc_version: "2.28",
      supported_distro_families: ["debian", "ubuntu", "rhel", "openeuler", "anolis", "opencloudos"],
      target_component: "postrust",
      total_unpacked_bytes: 25 * 1024 * 1024,
      components: [
        {
          id: "postrust",
          version: "6.0.0+supacloud.1",
          category: "core",
          delivery_kind: "native-binary",
          upgrade_class: "class-a",
          relative_path: "patch/postrust",
          sha256: "b".repeat(64),
          size_bytes: 25 * 1024 * 1024,
          requires_db_backup: false,
          supports_arm64_64k_page: true,
          patch_stamp: "postrust-v6.0.0-graphql-type-names",
        },
      ],
    });
    const sig = signOfflineBundleManifest(patchManifest, keys.privateKeyPem);
    const host = resolveLinuxDistroCompatibility({
      osReleaseText: 'ID="opencloudos"\nVERSION_ID="9.0"\n',
      unameMachine: "x86_64",
      pageSizeBytes: 4096,
      selinuxMode: "enforcing",
      podmanVersion: "4.9.0",
    });

    const preflight = evaluateOfflineUpgradePreflight({
      manifest: patchManifest,
      signatureBase64: sig,
      trustedPublicKeyPem: keys.publicKeyPem,
      hostCompatibility: host,
      availableDiskBytes: 2 * 1024 * 1024 * 1024,
      installedComponentVersions: { postrust: "3.5.0+supacloud.2" },
      artifactDigestsVerified: true,
    });

    expect(preflight.ready).toBe(true);
    expect(preflight.highestRiskClass).toBe("class-a");
    expect(preflight.requiresPreUpgradeBackup).toBe(false);
  });

  test("renders portable systemd .service units for bundled vs external database modes", () => {
    const unit = renderPortableContainerSystemdUnit({
      unitName: "supacloud-postgres.service",
      description: "SupaCloud Bundled PostgreSQL",
      runtimeExecutable: "/usr/bin/podman",
      containerName: "supacloud-postgres",
      imageRef: "localhost/supacloud-postgres:0.159.0",
      networkName: "supacloud",
      envFiles: ["/etc/supacloud/postgres.env"],
      volumes: [{ hostPath: "/var/lib/supacloud/postgres", containerPath: "/var/lib/postgresql/data" }],
      publishedPorts: [{ hostIp: "127.0.0.1", hostPort: 5432, containerPort: 5432 }],
      selinuxVolumeFlag: ":Z",
    });

    expect(unit).toContain("Type=notify");
    expect(unit).toContain("--sdnotify=conmon");
    expect(unit).toContain("-v /var/lib/supacloud/postgres:/var/lib/postgresql/data:Z");
    expect(unit).toContain("-p 127.0.0.1:5432:5432");

    const bundledApiUnit = renderPortableBinarySystemdUnit({
      unitName: "supacloud.service",
      description: "SupaCloud API",
      executablePath: "/opt/supacloud/current/core/bin/supacloud",
      afterUnits: resolveSystemdAfterUnitsForDatabaseMode("bundled"),
    });
    expect(bundledApiUnit).toContain("After=network-online.target supacloud-postgres.service");

    const externalApiUnit = renderPortableBinarySystemdUnit({
      unitName: "supacloud.service",
      description: "SupaCloud API",
      executablePath: "/opt/supacloud/current/core/bin/supacloud",
      afterUnits: resolveSystemdAfterUnitsForDatabaseMode("external"),
    });
    expect(externalApiUnit).toContain("After=network-online.target\n");
    expect(externalApiUnit).not.toContain("supacloud-postgres.service");
  });
});

describe("dual database mode: external PostgreSQL normalization, redaction, and preflight", () => {
  test("normalizes structured fields and URLs, encodes special password characters, and redacts secrets", () => {
    const fromFields = normalizeExternalPostgresConnection({
      host: "127.0.0.1",
      port: 5433,
      database: "supacloud_meta",
      username: "supa_admin",
      password: "p@ss:w/rd#1",
      sslMode: "require",
    });
    expect(fromFields.databaseUrl).toBe(
      "postgresql://supa_admin:p%40ss%3Aw%2Frd%231@127.0.0.1:5433/supacloud_meta?sslmode=require",
    );
    expect(fromFields.redactedDatabaseUrl).toBe(
      "postgresql://supa_admin:***@127.0.0.1:5433/supacloud_meta?sslmode=require",
    );
    expect(fromFields.redactedDatabaseUrl).not.toContain("p@ss");
    expect(redactPostgresUrl(fromFields.databaseUrl)).toBe(fromFields.redactedDatabaseUrl);

    const fromUrl = normalizeExternalPostgresConnection({
      databaseUrl: "postgres://rds_admin:topsecret@127.0.0.1:5432/postgres",
    });
    expect(fromUrl.host).toBe("127.0.0.1");
    expect(fromUrl.port).toBe(5432);
    expect(fromUrl.database).toBe("postgres");
    expect(fromUrl.username).toBe("rds_admin");
    expect(fromUrl.password).toBe("topsecret");
    expect(fromUrl.sslMode).toBe("prefer");
    expect(fromUrl.redactedDatabaseUrl).toBe("postgresql://rds_admin:***@127.0.0.1:5432/postgres?sslmode=prefer");

    expect(() =>
      normalizeExternalPostgresConnection({ databaseUrl: "mysql://root:pass@127.0.0.1:3306/db" }),
    ).toThrow();
    expect(() =>
      normalizeExternalPostgresConnection({
        host: "127.0.0.1",
        port: 99999,
        database: "postgres",
        username: "postgres",
      }),
    ).toThrow();
    expect(() =>
      normalizeExternalPostgresConnection({
        databaseUrl: "postgresql://postgres:bad\nline@127.0.0.1:5432/postgres",
      }),
    ).toThrow();
  });

  test("evaluates external PostgreSQL preflight for enterprise RDS (CREATEDB+CREATEROLE) vs missing extensions/version", () => {
    const rdsReady = evaluateExternalPostgresPreflight({
      reachable: true,
      serverVersionNum: 180007,
      serverVersionText: "18.7",
      isSuperuser: false,
      canCreateDb: true,
      canCreateRole: true,
      availableExtensions: ["pgcrypto", "uuid-ossp", "vector", "pg_stat_statements"],
    });
    expect(rdsReady.ready).toBe(true);
    expect(rdsReady.majorVersion).toBe(18);
    expect(rdsReady.multiTenantProvisioningReady).toBe(true);
    expect(rdsReady.missingRequiredExtensions).toEqual([]);
    expect(rdsReady.blockers).toEqual([]);

    const restrictedRole = evaluateExternalPostgresPreflight({
      reachable: true,
      serverVersionNum: 160004,
      serverVersionText: "16.4",
      isSuperuser: false,
      canCreateDb: false,
      canCreateRole: false,
      availableExtensions: ["pgcrypto", "uuid-ossp"],
    });
    expect(restrictedRole.ready).toBe(true);
    expect(restrictedRole.multiTenantProvisioningReady).toBe(false);
    expect(restrictedRole.warnings.some((w) => w.includes("CREATEDB CREATEROLE"))).toBe(true);

    const legacyPgAndMissingExt = evaluateExternalPostgresPreflight({
      reachable: true,
      serverVersionNum: 140011,
      serverVersionText: "14.11",
      isSuperuser: true,
      availableExtensions: ["uuid-ossp"],
    });
    expect(legacyPgAndMissingExt.ready).toBe(false);
    expect(legacyPgAndMissingExt.missingRequiredExtensions).toEqual(["pgcrypto"]);
    expect(legacyPgAndMissingExt.blockers.length).toBe(2);
  });
});
