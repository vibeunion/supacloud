import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertUniqueCaddyIds, runCaddyStartupPreflight } from "../../src/services/caddy-startup-preflight";

describe("Caddy startup preflight", () => {
    test("assertUniqueCaddyIds accepts unique route IDs and rejects duplicates with locations", () => {
        expect(() => assertUniqueCaddyIds({
            apps: {
                http: {
                    servers: {
                        supacloud: {
                            routes: [
                                { "@id": "route-project-alpha-rest" },
                                { "@id": "route-project-alpha-storage" },
                            ],
                        },
                    },
                },
            },
        })).not.toThrow();

        expect(() => assertUniqueCaddyIds({
            apps: {
                http: {
                    servers: {
                        supacloud: {
                            routes: [
                                { "@id": "route-project-alpha-rest" },
                                { "@id": "route-project-alpha-rest" },
                            ],
                        },
                    },
                },
            },
        })).toThrow("Duplicate Caddy @id 'route-project-alpha-rest'");
    });

    test("runCaddyStartupPreflight isolates listeners, disables admin/TLS, and cleans up workDir", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "supacloud-caddy-preflight-"));
        const binaryPath = join(tempRoot, "fake-caddy.sh");
        const capturedPath = join(tempRoot, "captured-config.json");
        const candidatePath = join(tempRoot, "config.json");

        try {
            await writeFile(
                binaryPath,
                `#!/bin/sh
cp "$3" "${capturedPath}"
printf 'serving initial configuration\\n' >&2
sleep 5
`,
            );
            await chmod(binaryPath, 0o755);

            const candidate = {
                admin: { listen: "127.0.0.1:2019" },
                apps: {
                    tls: { automation: { policies: [{ on_demand: true }] } },
                    http: {
                        servers: {
                            supacloud: {
                                listen: [":80", ":443"],
                                tls_connection_policies: [{}],
                                routes: [{ "@id": "route-project-alpha-rest" }],
                            },
                        },
                    },
                },
            };

            await runCaddyStartupPreflight(binaryPath, candidatePath, candidate);

            const isolated = JSON.parse(await readFile(capturedPath, "utf8")) as {
                admin?: { disabled?: boolean };
                apps?: {
                    tls?: unknown;
                    http?: {
                        servers?: {
                            supacloud?: {
                                listen?: string[];
                                automatic_https?: { disable?: boolean };
                                tls_connection_policies?: unknown;
                            };
                        };
                    };
                };
            };
            expect(isolated.admin).toEqual({ disabled: true });
            expect(isolated.apps?.tls).toBeUndefined();
            expect(isolated.apps?.http?.servers?.supacloud?.listen).toEqual(["127.0.0.1:0"]);
            expect(isolated.apps?.http?.servers?.supacloud?.automatic_https).toEqual({ disable: true });
            expect(isolated.apps?.http?.servers?.supacloud?.tls_connection_policies).toBeUndefined();
            expect(candidate.admin).toEqual({ listen: "127.0.0.1:2019" });
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    test("runCaddyStartupPreflight rejects when Caddy exits before serving initial configuration", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "supacloud-caddy-preflight-fail-"));
        const binaryPath = join(tempRoot, "fake-caddy-fail.sh");
        const candidatePath = join(tempRoot, "config.json");

        try {
            await writeFile(
                binaryPath,
                `#!/bin/sh
printf 'unrecognized HTTP handler: cache\\n' >&2
exit 1
`,
            );
            await chmod(binaryPath, 0o755);

            await expect(
                runCaddyStartupPreflight(binaryPath, candidatePath, { apps: { http: { servers: {} } } }),
            ).rejects.toThrow("Caddy startup preflight failed: unrecognized HTTP handler: cache");
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
});
