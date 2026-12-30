import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveAuthProfile } from "./auth-store";
import { findProjectRoot, resolveSupaCloudContext } from "./context";

const temporaryDirectories: string[] = [];

afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function temporaryWorkspace(): string {
    const workspace = mkdtempSync(join(tmpdir(), "supacloud-context-"));
    temporaryDirectories.push(workspace);
    return workspace;
}

function writeEnvironment(workspace: string, filename: string, values: Record<string, string>): string {
    const path = join(workspace, filename);
    writeFileSync(path, Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
    return path;
}

describe("resolveSupaCloudContext", () => {
    test("defaults to insecure TLS for internal and production environments", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "production",
            SUPACLOUD_API_URL: "https://management.internal.example",
            SUPACLOUD_API_TOKEN: "token",
            SUPACLOUD_PROJECT_REF: "project-ref",
        }, "/tmp/no-such-supacloud-context");

        expect(context.insecureTls).toBe(true);
    });

    test("allows strict TLS when explicitly configured", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "production",
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_API_TOKEN: "token",
            SUPACLOUD_PROJECT_REF: "project-ref",
            SUPACLOUD_TLS_VERIFY: "true",
        }, "/tmp/no-such-supacloud-context");

        expect(context.insecureTls).toBe(false);
    });

    test("ignores the removed inverse-named TLS setting", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "test",
            SUPACLOUD_API_URL: "https://management.internal.example",
            SUPACLOUD_API_TOKEN: "token",
            SUPACLOUD_PROJECT_REF: "project-ref",
            SUPACLOUD_TLS_INSECURE: "false",
        }, "/tmp/no-such-supacloud-context");

        expect(context.insecureTls).toBe(true);
    });

    test("keeps custom project application credentials out of Management context", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://api.xg.aizhuliren.cn",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("");
        expect(context.host).toBe("api.xg.aizhuliren.cn");
        expect(context.apiToken).toBe("");
        expect(context.inferredSupabaseUrl).toBe("https://api.xg.aizhuliren.cn");
        expect(context.inferredServiceRoleKey).toBe("service-role");
        expect(context.credentialScope).toBe("project_application");
    });

    test("infers only the project ref from a managed project application origin", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://abc123.api.example.com/",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("");
        expect(context.projectRef).toBe("abc123");
        expect(context.inferredSupabaseUrl).toBe("https://abc123.api.example.com");
        expect(context.credentialScope).toBe("project_application");
    });

    test("explicit management API URL wins over Supabase URL inference", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://api.xg.aizhuliren.cn",
            SUPACLOUD_API_URL: "https://management.example.com/",
            SUPACLOUD_API_TOKEN: "token",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("https://management.example.com");
        expect(context.apiToken).toBe("token");
        expect(context.credentialScope).toBe("management");
    });

    test("infers Management API URL when an explicit Management token is provided", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://abc123.api.example.com/",
            SUPACLOUD_API_TOKEN: "management-token",
        }, "/tmp/no-such-supacloud-context");

        expect(context).toMatchObject({
            apiUrl: "https://studio-abc123.example.com",
            apiToken: "management-token",
            projectRef: "abc123",
            credentialScope: "management",
        });
    });

    test("infers a custom Management API host without reusing an application key", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://api.example.com",
            SUPACLOUD_API_TOKEN: "management-token",
            SUPABASE_SERVICE_ROLE_KEY: "application-service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context).toMatchObject({
            apiUrl: "https://studio.example.com",
            apiToken: "management-token",
            inferredServiceRoleKey: "application-service-role",
            credentialScope: "management",
        });
    });

    test("does not infer Management API access from an application service-role key", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://abc123.api.example.com",
            SUPABASE_SERVICE_ROLE_KEY: "application-service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context).toMatchObject({
            apiUrl: "",
            apiToken: "",
            credentialScope: "project_application",
            projectRef: "abc123",
        });
    });

    test("prefers SUPACLOUD_API_TOKEN within one atomic source", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_PROJECT_REF: "project-ref",
            SUPACLOUD_API_TOKEN: "api-token",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiToken).toBe("api-token");
    });

    test("does not substitute an application key for a missing Management token", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_PROJECT_REF: "project-ref",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context).toMatchObject({
            apiUrl: "https://management.example.com",
            apiToken: "",
            credentialScope: "management",
            inferredServiceRoleKey: "service-role",
        });
    });

    test("explicit project ref wins over managed hostname inference", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://inferred.api.example.com",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
            SUPACLOUD_PROJECT_REF: "explicit-ref",
        }, "/tmp/no-such-supacloud-context");

        expect(context.projectRef).toBe("explicit-ref");
        expect(context.apiUrl).toBe("");
    });

    test("invalid placeholder Supabase URL does not throw", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "{API_URL}",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("");
        expect(context.host).toBe("");
        expect(context.inferredSupabaseUrl).toBe("");
        expect(context.apiToken).toBe("");
    });

    test.each([
        "http://management.example.com",
        "https://user:password@management.example.com",
        "https://management.example.com/private",
        "https://management.example.com/%2e",
        "https://management.example.com?token=private",
        "https://management.example.com#private",
    ])("rejects unsafe Management origin %s", (managementUrl) => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: managementUrl,
            SUPACLOUD_API_TOKEN: "management-token",
            SUPACLOUD_PROJECT_REF: "project-ref",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("");
        expect(context.apiToken).toBe("management-token");
        expect(context.credentialScope).toBe("management");
    });

    test.each([
        "https://management.example.com:443",
        "https://management.example.com:443/",
        "http://127.0.0.1:80",
        "http://[::1]:80/",
    ])("rejects non-canonical explicit default port %s", (managementUrl) => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: managementUrl,
            SUPACLOUD_API_TOKEN: "management-token",
            SUPACLOUD_PROJECT_REF: "project-ref",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("");
        expect(context.credentialScope).toBe("management");
    });

    test("rejects an explicit default port on an application origin", () => {
        const context = resolveSupaCloudContext({
            SUPABASE_URL: "https://abc123.api.example.com:443",
            SUPABASE_SERVICE_ROLE_KEY: "service-role",
        }, "/tmp/no-such-supacloud-context");

        expect(context.inferredSupabaseUrl).toBe("");
        expect(context.host).toBe("");
        expect(context.credentialScope).toBe("project_application");
    });

    test("allows HTTP only for literal loopback Management origins", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: "http://127.0.0.1:9090/",
            SUPACLOUD_API_TOKEN: "management-token",
            SUPACLOUD_PROJECT_REF: "project-ref",
        }, "/tmp/no-such-supacloud-context");

        expect(context.apiUrl).toBe("http://127.0.0.1:9090");
        expect(context.credentialScope).toBe("management");
    });

    test("strictly selects a named environment file without mixing process context", () => {
        const workspace = temporaryWorkspace();
        const path = writeEnvironment(workspace, ".env.supacloud.Test", {
            SUPACLOUD_ENV: "test",
            SUPACLOUD_API_URL: "https://test-management.example.com",
            SUPACLOUD_API_TOKEN: "file-token",
            SUPACLOUD_PROJECT_REF: "test-ref",
        });

        const context = resolveSupaCloudContext({
            SUPACLOUD_API_TOKEN: "process-token",
        }, workspace, { environmentName: "Test" });

        expect(context).toMatchObject({
            environment: "test",
            source: "named_env_file",
            sourcePath: path,
            apiToken: "file-token",
            projectRef: "test-ref",
            production: false,
        });
        expect(context.environmentVariables).toMatchObject({
            SUPACLOUD_API_TOKEN: "file-token",
        });
    });

    test("does not fall back when a named environment file is missing", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, ".env", {
            SUPACLOUD_API_URL: "https://legacy.example.com",
            SUPACLOUD_API_TOKEN: "legacy-token",
            SUPACLOUD_PROJECT_REF: "legacy-ref",
        });

        expect(() => resolveSupaCloudContext({}, workspace, { environmentName: "missing" }))
            .toThrow(".env.supacloud.missing");
    });

    test("requires explicit files to declare SUPACLOUD_ENV", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, "custom.env", {
            SUPACLOUD_API_URL: "https://management.example.com",
        });

        expect(() => resolveSupaCloudContext({}, workspace, { envFile: "custom.env" }))
            .toThrow("SUPACLOUD_ENV is required");
    });

    test("loads quoted values from an explicit environment file", () => {
        const workspace = temporaryWorkspace();
        const path = join(workspace, "ci.env");
        writeFileSync(path, [
            'SUPACLOUD_ENV="production"',
            "SUPACLOUD_API_URL='https://management.example.com/'",
            'SUPACLOUD_API_TOKEN="file-token"',
            "SUPACLOUD_PROJECT_REF='prod-ref'",
        ].join("\n") + "\n");

        const context = resolveSupaCloudContext({
            SUPACLOUD_API_TOKEN: "process-token",
        }, workspace, { envFile: "ci.env" });

        expect(context).toMatchObject({
            environment: "production",
            source: "explicit_env_file",
            sourcePath: path,
            apiUrl: "https://management.example.com",
            apiToken: "file-token",
            projectRef: "prod-ref",
            production: true,
        });
    });

    test("rejects a named file whose declared environment differs from its selector", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, ".env.supacloud.test", { SUPACLOUD_ENV: "prod" });

        expect(() => resolveSupaCloudContext({}, workspace, { environmentName: "test" }))
            .toThrow("does not match selector test");
    });

    test("uses complete SUPACLOUD_ENV process context as one CI source", () => {
        const workspace = temporaryWorkspace();
        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "production",
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_API_TOKEN: "process-token",
            SUPACLOUD_PROJECT_REF: "prod-ref",
        }, workspace);

        expect(context).toMatchObject({
            environment: "production",
            source: "process_env",
            sourcePath: null,
            projectRef: "prod-ref",
            production: true,
        });
    });

    test("uses a complete application SUPACLOUD_ENV process context as one source", () => {
        const workspace = temporaryWorkspace();
        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "test",
            SUPABASE_URL: "https://abc123.api.example.com",
            SUPABASE_SERVICE_ROLE_KEY: "application-service-role",
            SUPACLOUD_PROJECT_REF: "abc123",
        }, workspace);

        expect(context).toMatchObject({
            environment: "test",
            source: "process_env",
            sourcePath: null,
            credentialScope: "project_application",
            apiUrl: "",
            apiToken: "",
            projectRef: "abc123",
        });
    });

    test("resolves application deployment settings from the selected environment profile", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, ".env.supacloud.test", {
            SUPACLOUD_ENV: "test",
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_API_TOKEN: "token",
            SUPACLOUD_PROJECT_REF: "test-ref",
            SUPACLOUD_APPLICATION_ID: "orders",
            SUPACLOUD_APPLICATION_CONFIGURATION_PATH: "deploy/configuration.test.json",
        });

        const context = resolveSupaCloudContext({}, workspace, { environmentName: "test" });

        expect(context).toMatchObject({
            applicationId: "orders",
            applicationEnvironmentId: "test",
            applicationConfigurationPath: "deploy/configuration.test.json",
            applicationConfigurationId: "",
            applicationManifestPath: "",
        });
    });

    test("derives management URL and project ref from supacloud.json context metadata", () => {
        const workspace = temporaryWorkspace();
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            context: {
                environments: {
                    test: {
                        api_url: "https://management.example.com",
                        project_ref: "metadata-ref",
                    },
                },
            },
        }) + "\n");
        writeEnvironment(workspace, ".env.supacloud.test", {
            SUPACLOUD_ENV: "test",
            SUPACLOUD_API_TOKEN: "metadata-token",
        });

        const context = resolveSupaCloudContext({}, workspace, { environmentName: "test" });
        expect(context).toMatchObject({
            apiUrl: "https://management.example.com",
            apiToken: "metadata-token",
            projectRef: "metadata-ref",
            environment: "test",
        });
    });

    test("uses SUPACLOUD_ENV as a strict named selector when process context is incomplete", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, ".env.supacloud.test", {
            SUPACLOUD_API_URL: "https://test.example.com",
            SUPACLOUD_API_TOKEN: "file-token",
            SUPACLOUD_PROJECT_REF: "test-ref",
        });

        const context = resolveSupaCloudContext({
            SUPACLOUD_ENV: "test",
            SUPACLOUD_API_TOKEN: "partial-process-token",
        }, workspace);

        expect(context.source).toBe("named_env_file");
        expect(context.apiToken).toBe("file-token");
    });

    test("does not mix partial process context with legacy dotenv", () => {
        const workspace = temporaryWorkspace();
        writeEnvironment(workspace, ".env", {
            SUPACLOUD_API_TOKEN: "dotenv-token",
            SUPACLOUD_PROJECT_REF: "dotenv-ref",
        });

        const context = resolveSupaCloudContext({
            SUPACLOUD_API_URL: "https://process.example.com",
        }, workspace);

        expect(context.source).toBe("process_env");
        expect(context.apiUrl).toBe("https://process.example.com");
        expect(context.apiToken).toBe("");
        expect(context.projectRef).toBe("");
    });

    test("ignores removed Management URL and project-ref aliases", () => {
        const context = resolveSupaCloudContext({
            SUPACLOUD_MANAGEMENT_API_URL: "https://legacy-management.example.com",
            MANAGEMENT_API_URL: "https://legacy-management.example.com",
            X_PROJECT_REF: "legacy-ref",
            SUPACLOUD_API_TOKEN: "token",
        }, "/tmp/no-such-supacloud-context");

        expect(context).toMatchObject({
            apiUrl: "",
            projectRef: "",
            host: "",
            credentialScope: "management",
        });
    });

    test("ignores retired bare .env files when process context is absent", () => {
        const workspace = temporaryWorkspace();
        const configDir = temporaryWorkspace();
        writeEnvironment(workspace, ".env", {
            SUPACLOUD_API_URL: "https://legacy.example.com",
            SUPACLOUD_API_TOKEN: "legacy-token",
            SUPACLOUD_PROJECT_REF: "legacy-ref",
        });

        const context = resolveSupaCloudContext({ SUPACLOUD_CONFIG_DIR: configDir }, workspace);

        expect(context).toMatchObject({
            source: "none",
            sourcePath: null,
            apiUrl: "",
            apiToken: "",
            projectRef: "",
        });
    });

    test("walks upward to find supacloud.json and stops at .git boundary", () => {
        const outer = realpathSync(temporaryWorkspace());
        writeFileSync(join(outer, "supacloud.json"), JSON.stringify({ api_url: "https://outer.example.com" }));
        const repoRoot = join(outer, "repo");
        const nested = join(repoRoot, "apps", "web", "src");
        mkdirSync(join(repoRoot, ".git"), { recursive: true });
        mkdirSync(nested, { recursive: true });

        expect(findProjectRoot(nested)).toBe(nested);

        writeFileSync(join(repoRoot, "supacloud.json"), JSON.stringify({ api_url: "https://repo.example.com" }));
        expect(findProjectRoot(nested)).toBe(repoRoot);
    });

    test("reads context.default_environment, public vars, and stored credentials for matching origin", () => {
        const workspace = temporaryWorkspace();
        const configDir = temporaryWorkspace();
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            vars: {
                VITE_APP_NAME: "supa-demo",
                SECRET_KEY: "must-be-ignored",
            },
            context: {
                default_environment: "staging",
                environments: {
                    staging: {
                        api_url: "https://studio.example.com",
                        project_ref: "staging-ref",
                        public: {
                            VITE_API_URL: "https://staging.api.example.com",
                            API_TOKEN: "must-be-ignored",
                        },
                    },
                },
            },
        }) + "\n");

        const env = { SUPACLOUD_CONFIG_DIR: configDir };
        saveAuthProfile("default", {
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_stored_token_1234567890",
            scope: "admin",
            authKind: "browser",
            updatedAt: new Date().toISOString(),
        }, env);

        const context = resolveSupaCloudContext(env, workspace);
        expect(context).toMatchObject({
            environment: "staging",
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_stored_token_1234567890",
            projectRef: "staging-ref",
            source: "project_config",
        });
        expect(context.environmentVariables).toMatchObject({
            VITE_APP_NAME: "supa-demo",
            VITE_API_URL: "https://staging.api.example.com",
        });
        expect(context.environmentVariables.SECRET_KEY).toBeUndefined();
        expect(context.environmentVariables.API_TOKEN).toBeUndefined();
    });

    test("never sends stored credentials across different Management API origins or mismatched project scope", () => {
        const workspace = temporaryWorkspace();
        const configDir = temporaryWorkspace();
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            context: {
                default_environment: "test",
                environments: {
                    test: {
                        api_url: "https://other-studio.example.com",
                        project_ref: "proj-b",
                    },
                },
            },
        }) + "\n");

        const env = { SUPACLOUD_CONFIG_DIR: configDir };
        saveAuthProfile("default", {
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_origin_a_token_123456",
            scope: "project",
            projectRef: "proj-a",
            updatedAt: new Date().toISOString(),
        }, env);

        const differentOrigin = resolveSupaCloudContext(env, workspace);
        expect(differentOrigin.apiUrl).toBe("https://other-studio.example.com");
        expect(differentOrigin.apiToken).toBe("");

        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            context: {
                default_environment: "test",
                environments: {
                    test: {
                        api_url: "https://studio.example.com",
                        project_ref: "proj-b",
                    },
                },
            },
        }) + "\n");

        const differentProject = resolveSupaCloudContext(env, workspace);
        expect(differentProject.apiUrl).toBe("https://studio.example.com");
        expect(differentProject.projectRef).toBe("proj-b");
        expect(differentProject.apiToken).toBe("");
    });

    test("allows CI single SUPACLOUD_API_TOKEN to combine with supacloud.json defaults", () => {
        const workspace = temporaryWorkspace();
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            context: {
                default_environment: "staging",
                environments: {
                    staging: {
                        api_url: "https://studio.example.com",
                        project_ref: "staging-ref",
                        public: { VITE_ENV: "staging" },
                    },
                },
            },
        }) + "\n");

        const context = resolveSupaCloudContext({
            SUPACLOUD_API_TOKEN: "ci-token",
        }, workspace);

        expect(context).toMatchObject({
            environment: "staging",
            source: "process_env",
            apiUrl: "https://studio.example.com",
            apiToken: "ci-token",
            projectRef: "staging-ref",
        });
        expect(context.environmentVariables.VITE_ENV).toBe("staging");
    });

    test("preserves supacloud.json application id while ignoring retired bare .env files", () => {
        const workspace = temporaryWorkspace();
        const configDir = temporaryWorkspace();
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            application: { id: "orders" },
        }) + "\n");
        writeEnvironment(workspace, ".env", {
            SUPACLOUD_API_URL: "https://legacy.example.com",
            SUPACLOUD_API_TOKEN: "legacy-token",
            SUPACLOUD_PROJECT_REF: "legacy-ref",
        });

        const context = resolveSupaCloudContext({ SUPACLOUD_CONFIG_DIR: configDir }, workspace);
        expect(context).toMatchObject({
            source: "none",
            sourcePath: null,
            apiUrl: "",
            apiToken: "",
            projectRef: "",
            applicationId: "orders",
        });
    });

    test("discovers supacloud.jsonc upward and parses comments and trailing commas", () => {
        const workspace = temporaryWorkspace();
        const nested = join(workspace, "apps", "web", "src");
        mkdirSync(nested, { recursive: true });
        writeFileSync(join(workspace, "supacloud.jsonc"), `{
          // Project configuration comment
          "$schema": "./node_modules/@supacloud/cli/supacloud.schema.json",
          "default_environment": "staging",
          "api_url": "https://studio.jsonc.example.com", /* inline comment */
          "project_ref": "jsonc-proj",
          "vars": {
            "PUBLIC_BASE_URL": "https://api.jsonc.example.com",
          },
        }\n`);

        expect(realpathSync(findProjectRoot(nested))).toBe(realpathSync(workspace));
        const context = resolveSupaCloudContext({ SUPACLOUD_API_TOKEN: "ci-token" }, workspace);
        expect(context).toMatchObject({
            environment: "staging",
            apiUrl: "https://studio.jsonc.example.com",
            projectRef: "jsonc-proj",
            source: "process_env",
        });
        expect(context.environmentVariables.PUBLIC_BASE_URL).toBe("https://api.jsonc.example.com");
    });

    test("preserves stored credentials when shell or .env exports partial URL/ref variables without a token", () => {
        const workspace = temporaryWorkspace();
        const configDir = temporaryWorkspace();
        saveAuthProfile("default", {
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_auth_fallback_token",
            scope: "admin",
            authKind: "browser",
            projectRef: "proj_default",
            updatedAt: new Date().toISOString(),
        }, { SUPACLOUD_CONFIG_DIR: configDir });

        const withSupabaseUrl = resolveSupaCloudContext({
            SUPACLOUD_CONFIG_DIR: configDir,
            SUPABASE_URL: "https://proj_override.api.example.com",
        }, workspace);
        expect(withSupabaseUrl).toMatchObject({
            source: "auth_store",
            credentialScope: "management",
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_auth_fallback_token",
            projectRef: "proj_default",
            inferredSupabaseUrl: "https://proj_override.api.example.com",
        });

        const withMatchingApiUrl = resolveSupaCloudContext({
            SUPACLOUD_CONFIG_DIR: configDir,
            SUPACLOUD_API_URL: "https://studio.example.com",
            SUPACLOUD_PROJECT_REF: "proj_explicit",
        }, workspace);
        expect(withMatchingApiUrl).toMatchObject({
            source: "auth_store",
            credentialScope: "management",
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_auth_fallback_token",
            projectRef: "proj_explicit",
        });

        writeEnvironment(workspace, ".env", {
            SUPACLOUD_API_URL: "https://legacy.example.com",
            SUPACLOUD_PROJECT_REF: "proj_dotenv",
        });
        const withIgnoredDotenv = resolveSupaCloudContext({
            SUPACLOUD_CONFIG_DIR: configDir,
        }, workspace);
        expect(withIgnoredDotenv).toMatchObject({
            source: "auth_store",
            credentialScope: "management",
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_auth_fallback_token",
            projectRef: "proj_default",
        });

        // Explicit service_role without API token still stays project_application
        const explicitApp = resolveSupaCloudContext({
            SUPACLOUD_CONFIG_DIR: configDir,
            SUPABASE_URL: "https://abc123.api.example.com",
            SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
        }, workspace);
        expect(explicitApp.credentialScope).toBe("project_application");
    });

    test("resolves external XDG named profile under ~/.config/supacloud/profiles/<project>/<env>.env without worktree .env files", () => {
        const rootParent = temporaryWorkspace();
        const projectDir = join(rootParent, "xigu-fa");
        const configDir = temporaryWorkspace();
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(projectDir, "supacloud.json"), JSON.stringify({
            frontend: { name: "fa-web", root: "app/fa-web", outputDirectory: "dist" },
        }) + "\n");

        const profilesDir = join(configDir, "profiles", "xigu-fa");
        mkdirSync(profilesDir, { recursive: true });
        const stagingProfile = writeEnvironment(profilesDir, "staging.env", {
            SUPACLOUD_ENV: "staging",
            SUPACLOUD_API_URL: "https://studio.example.com",
            SUPACLOUD_API_TOKEN: "staging-xdg-token",
            SUPACLOUD_PROJECT_REF: "stmiwixcxpdjuftnjxqu",
            SUPACLOUD_PROXY: "http://127.0.0.1:18081",
            SUPACLOUD_NO_PROXY: "127.0.0.1,localhost",
        });

        const context = resolveSupaCloudContext(
            { SUPACLOUD_CONFIG_DIR: configDir },
            projectDir,
            { environmentName: "staging" },
        );

        expect(context).toMatchObject({
            environment: "staging",
            source: "named_env_file",
            sourcePath: stagingProfile,
            apiUrl: "https://studio.example.com",
            apiToken: "staging-xdg-token",
            projectRef: "stmiwixcxpdjuftnjxqu",
            proxyUrl: "http://127.0.0.1:18081",
            httpsProxyUrl: "http://127.0.0.1:18081",
            httpProxyUrl: "http://127.0.0.1:18081",
            noProxy: "127.0.0.1,localhost",
        });

        // Worktree .env.supacloud.<env> takes precedence when explicitly present
        const worktreeProfile = writeEnvironment(projectDir, ".env.supacloud.staging", {
            SUPACLOUD_ENV: "staging",
            SUPACLOUD_API_URL: "https://management.example.com",
            SUPACLOUD_API_TOKEN: "worktree-token",
            SUPACLOUD_PROJECT_REF: "worktree-ref",
        });
        const overridden = resolveSupaCloudContext(
            { SUPACLOUD_CONFIG_DIR: configDir },
            projectDir,
            { environmentName: "staging" },
        );
        expect(overridden.sourcePath).toBe(worktreeProfile);
        expect(overridden.apiToken).toBe("worktree-token");
    });

    test("expands ~/ in --env-file and diagnoses unexpanded f-string or shell templates", () => {
        const fakeHome = temporaryWorkspace();
        const workspace = temporaryWorkspace();
        const externalDir = join(fakeHome, ".config", "xigu-fa");
        mkdirSync(externalDir, { recursive: true });
        const envPath = writeEnvironment(externalDir, "fa.staging.env", {
            SUPACLOUD_ENV: "staging",
            SUPACLOUD_API_URL: "https://studio.example.com",
            SUPACLOUD_API_TOKEN: "tilde-token",
            SUPACLOUD_PROJECT_REF: "stmiwixcxpdjuftnjxqu",
            HTTPS_PROXY: "http://127.0.0.1:18081",
        });

        const resolved = resolveSupaCloudContext(
            { HOME: fakeHome },
            workspace,
            { envFile: "~/.config/xigu-fa/fa.staging.env" },
        );
        expect(resolved).toMatchObject({
            environment: "staging",
            source: "explicit_env_file",
            sourcePath: envPath,
            apiToken: "tilde-token",
            httpsProxyUrl: "http://127.0.0.1:18081",
        });

        expect(() => resolveSupaCloudContext(
            { HOME: fakeHome },
            workspace,
            { envFile: 'f"{HOME}/.config/xigu-fa/fa.staging.env"' },
        )).toThrow("detected unexpanded path template");
    });

    test("never treats proxy configuration keys in supacloud.json as public build variables", () => {
        const workspace = temporaryWorkspace();
        const proxyWithAuth = ["http://", "user:secret@", "127.0.0.1:18081"].join("");
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            vars: {
                VITE_APP_TITLE: "FA",
                HTTPS_PROXY: proxyWithAuth,
                SUPACLOUD_PROXY: proxyWithAuth,
            },
            context: {
                default_environment: "staging",
                environments: {
                    staging: {
                        api_url: "https://studio.example.com",
                        project_ref: "staging-ref",
                        public: {
                            HTTP_PROXY: proxyWithAuth,
                            NO_PROXY: "127.0.0.1",
                        },
                    },
                },
            },
        }) + "\n");

        const context = resolveSupaCloudContext({ SUPACLOUD_API_TOKEN: "ci-token" }, workspace);
        expect(context.environmentVariables.VITE_APP_TITLE).toBe("FA");
        expect(context.environmentVariables.HTTPS_PROXY).toBeUndefined();
        expect(context.environmentVariables.HTTP_PROXY).toBeUndefined();
        expect(context.environmentVariables.SUPACLOUD_PROXY).toBeUndefined();
        expect(context.environmentVariables.NO_PROXY).toBeUndefined();
    });
});
