import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    compileAiManifestToGatewayPayload,
    validateAiManifest,
    type SupaCloudAiManifest,
} from "./ai-manifest";

const validManifest: SupaCloudAiManifest = {
    models: {
        fast: {
            provider: "openai",
            model: "gpt-4.1-mini",
            fallback: ["balanced"],
            secret_ref: "OPENAI_API_KEY",
            timeout_ms: 15000,
            declarative_adapter: "openai-compatible",
        },
        balanced: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            secret_ref: "vault://ai/anthropic",
        },
    },
    budget: {
        rpm_limit: 120,
        tpm_limit: 90000,
        monthly_usd_limit: 250.5,
        on_exceed: "degrade",
    },
    mcp: {
        servers: {
            docs: {
                url: "https://mcp.example.com/sse",
                transport: "streamable-http",
                secret_ref: "MCP_DOCS_TOKEN",
                allowed_tools: ["search", "read:*"],
                denied_tools: ["delete:*"],
            },
        },
    },
    egress: {
        allowed_hosts: ["*.example.com", "api.openai.com", "localhost:8787"],
        fallback_sidecar: {
            kind: "elygate",
            base_url: "https://mcp.example.com/v1",
            secret_ref: "ELYGATE_TOKEN",
        },
    },
};

describe("AI manifest preflight and compilation", () => {
    test("compiles a valid manifest to the deterministic gateway payload", () => {
        expect(validateAiManifest(validManifest)).toEqual({ valid: true, issues: [] });

        expect(compileAiManifestToGatewayPayload("proj-ref_1", validManifest)).toEqual({
            schema_version: 1,
            project_ref: "proj-ref_1",
            models: {
                fast: {
                    provider: "openai",
                    model: "gpt-4.1-mini",
                    fallback: ["balanced"],
                    secret_ref: "OPENAI_API_KEY",
                    timeout_ms: 15000,
                    declarative_adapter: "openai-compatible",
                },
                balanced: {
                    provider: "anthropic",
                    model: "claude-sonnet-4",
                    fallback: [],
                    secret_ref: "vault://ai/anthropic",
                    timeout_ms: null,
                    declarative_adapter: null,
                },
            },
            budget: {
                rpm_limit: 120,
                tpm_limit: 90000,
                monthly_usd_limit: 250.5,
                on_exceed: "degrade",
            },
            mcp: {
                servers: {
                    docs: {
                        url: "https://mcp.example.com/sse",
                        transport: "streamable-http",
                        secret_ref: "MCP_DOCS_TOKEN",
                        allowed_tools: ["search", "read:*"],
                        denied_tools: ["delete:*"],
                    },
                },
            },
            egress: {
                allowed_hosts: ["*.example.com", "api.openai.com", "localhost:8787"],
                fallback_sidecar: {
                    kind: "elygate",
                    base_url: "https://mcp.example.com/v1",
                    secret_ref: "ELYGATE_TOKEN",
                },
            },
        });
    });

    test("rejects plaintext API keys and bearer credentials anywhere in the manifest", () => {
        const withSkKey: SupaCloudAiManifest = {
            models: {
                fast: {
                    provider: "openai",
                    model: "gpt-4.1-mini",
                    secret_ref: "sk-proj-thisisasecretkey123456",
                },
            },
        };
        const skResult = validateAiManifest(withSkKey);
        expect(skResult.valid).toBe(false);
        expect(skResult.issues.map((issue) => issue.code)).toContain("plaintext_secret");
        expect(() => compileAiManifestToGatewayPayload("proj", withSkKey)).toThrow("Invalid AI manifest preflight");

        const withBearer: SupaCloudAiManifest = {
            mcp: {
                servers: {
                    docs: {
                        url: "https://mcp.example.com/sse?token=abc12345",
                        transport: "sse",
                    },
                },
            },
            egress: {
                allowed_hosts: ["mcp.example.com"],
                fallback_sidecar: {
                    kind: "custom",
                    base_url: "https://sidecar.example.com",
                    secret_ref: "Bearer secret-token-value",
                },
            },
        };
        const bearerResult = validateAiManifest(withBearer);
        expect(bearerResult.valid).toBe(false);
        const codes = bearerResult.issues.map((issue) => issue.code);
        expect(codes).toContain("plaintext_secret");
        expect(codes).toContain("invalid_secret_ref");
    });

    test("detects direct and transitive model fallback cycles", () => {
        const directCycle: SupaCloudAiManifest = {
            models: {
                loop: { provider: "openai", model: "a", fallback: "loop" },
            },
        };
        const directResult = validateAiManifest(directCycle);
        expect(directResult.valid).toBe(false);
        expect(directResult.issues.some((issue) => issue.code === "model_fallback_cycle")).toBe(true);

        const transitiveCycle: SupaCloudAiManifest = {
            models: {
                a: { provider: "openai", model: "m-a", fallback: ["b"] },
                b: { provider: "openai", model: "m-b", fallback: "c" },
                c: { provider: "openai", model: "m-c", fallback: "a" },
            },
        };
        const transitiveResult = validateAiManifest(transitiveCycle);
        expect(transitiveResult.valid).toBe(false);
        const cycleIssues = transitiveResult.issues.filter((issue) => issue.code === "model_fallback_cycle");
        expect(cycleIssues.length).toBeGreaterThan(0);
        expect(cycleIssues[0]?.message).toContain("a -> b -> c -> a");

        const unknownFallback: SupaCloudAiManifest = {
            models: {
                a: { provider: "openai", model: "m-a", fallback: "missing" },
            },
        };
        expect(validateAiManifest(unknownFallback).issues.map((issue) => issue.code))
            .toContain("model_fallback_unknown");
    });

    test("validates MCP server URLs, transports and tool policies", () => {
        const invalid: SupaCloudAiManifest = {
            mcp: {
                servers: {
                    remote: {
                        url: "http://mcp.example.com/sse",
                        transport: "sse",
                        allowed_tools: ["search", "search", "bad tool"],
                        denied_tools: ["search"],
                    },
                    creds: {
                        url: "https://user:pass@mcp.example.com/sse",
                        transport: "websocket" as never,
                        secret_ref: "MCP_TOKEN",
                    },
                },
            },
        };
        const result = validateAiManifest(invalid);
        expect(result.valid).toBe(false);
        const codes = result.issues.map((issue) => issue.code);
        expect(codes).toContain("insecure_url");
        expect(codes).toContain("url_credentials");
        expect(codes).toContain("invalid_mcp_transport");
        expect(codes).toContain("duplicate_mcp_tool");
        expect(codes).toContain("invalid_mcp_tool_name");
        expect(codes).toContain("mcp_tool_policy_conflict");

        const validLocal: SupaCloudAiManifest = {
            mcp: {
                servers: {
                    local: {
                        url: "http://localhost:8787/mcp",
                        transport: "streamable-http",
                        allowed_tools: ["*"],
                    },
                },
            },
        };
        expect(validateAiManifest(validLocal).valid).toBe(true);
    });

    test("validates budget and egress constraints", () => {
        const invalid: SupaCloudAiManifest = {
            budget: {
                rpm_limit: 0,
                tpm_limit: 1.5,
                monthly_usd_limit: -1,
                on_exceed: "warn" as never,
            },
            egress: {
                allowed_hosts: ["https://api.example.com", "bad host", "api.example.com"],
                fallback_sidecar: {
                    kind: "custom",
                    base_url: "https://sidecar.example.org/v1",
                },
            },
        };
        const result = validateAiManifest(invalid);
        expect(result.valid).toBe(false);
        const codes = result.issues.map((issue) => issue.code);
        expect(codes).toContain("invalid_budget_limit");
        expect(codes).toContain("invalid_budget_policy");
        expect(codes).toContain("invalid_allowed_host");
        expect(codes).toContain("egress_sidecar_not_allowed");
    });

    test("rejects invalid project refs during compilation", () => {
        expect(() => compileAiManifestToGatewayPayload("bad ref", {})).toThrow("Invalid project ref");
        expect(compileAiManifestToGatewayPayload("empty-manifest", {})).toEqual({
            schema_version: 1,
            project_ref: "empty-manifest",
            models: {},
            budget: null,
            mcp: { servers: {} },
            egress: { allowed_hosts: [], fallback_sidecar: null },
        });
    });
});

describe("supacloud.schema.json AI manifest schema", () => {
    const schemaPath = resolve(import.meta.dir, "../../supacloud.schema.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;

    test("is valid JSON with the expected top-level AI schema", () => {
        expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
        const properties = schema.properties as Record<string, Record<string, unknown>>;
        expect(properties.ai).toBeDefined();
        expect(properties.ai.type).toBe("object");
        expect(properties.ai.additionalProperties).toBe(false);

        const aiProps = properties.ai.properties as Record<string, Record<string, unknown>>;
        expect(Object.keys(aiProps).sort()).toEqual(["budget", "egress", "mcp", "models"]);

        const modelSchema = (aiProps.models.additionalProperties as Record<string, unknown>);
        expect(modelSchema.required).toEqual(["provider", "model"]);
        const modelProps = modelSchema.properties as Record<string, unknown>;
        for (const field of ["fallback", "secret_ref", "timeout_ms", "declarative_adapter"]) {
            expect(modelProps[field]).toBeDefined();
        }

        const budgetProps = aiProps.budget.properties as Record<string, Record<string, unknown>>;
        for (const field of ["rpm_limit", "tpm_limit", "monthly_usd_limit", "on_exceed"]) {
            expect(budgetProps[field]).toBeDefined();
        }
        expect(budgetProps.on_exceed.enum).toEqual(["reject", "degrade"]);

        const serverSchema = ((aiProps.mcp.properties as Record<string, Record<string, unknown>>).servers.additionalProperties as Record<string, unknown>);
        expect(serverSchema.required).toEqual(["url", "transport"]);
        const serverProps = serverSchema.properties as Record<string, Record<string, unknown>>;
        expect(serverProps.transport.enum).toEqual(["sse", "streamable-http"]);
        for (const field of ["secret_ref", "allowed_tools", "denied_tools"]) {
            expect(serverProps[field]).toBeDefined();
        }

        const egressProps = aiProps.egress.properties as Record<string, Record<string, unknown>>;
        expect(egressProps.allowed_hosts.type).toBe("array");
        const sidecarSchema = egressProps.fallback_sidecar as Record<string, unknown>;
        expect(sidecarSchema.required).toEqual(["kind", "base_url"]);
        const sidecarProps = sidecarSchema.properties as Record<string, Record<string, unknown>>;
        expect(sidecarProps.kind.enum).toEqual(["elygate", "custom"]);
        for (const field of ["base_url", "secret_ref"]) {
            expect(sidecarProps[field]).toBeDefined();
        }
    });
});
