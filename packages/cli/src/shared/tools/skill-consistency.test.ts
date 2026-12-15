import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { schemaEnumValues, schemaProperties, type ToolSchema } from "../schema";
import type { ToolServer } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import { registerAdvancedTools } from "./advanced-tools";
import { registerAiTools } from "./ai-tools";
import { registerAppTools } from "./app-tools";
import { registerApplicationTools } from "./application-tools";
import { registerAuthTools } from "./auth-tools";
import { registerBranchTools } from "./branch-tools";
import { registerCliAuthTools } from "./cli-auth-tools";
import { registerConfigurationTools } from "./configuration-tools";
import { registerDatabaseTools } from "./database-tools";
import { registerDbGovernanceTools } from "./db-governance-tools";
import { registerDeployTools } from "./deploy-tools";
import { registerDeveloperExperienceTools } from "./developer-experience-tools";
import { registerFrontendTools } from "./frontend-tools";
import { registerGatewayTools } from "./gateway-tools";
import { registerLiteCliTools } from "./lite-cli-tools";
import { registerLocalDevTools } from "./local-dev-tools";
import { registerMcpTools } from "./mcp-tools";
import { registerMutationTools } from "./mutation-tools";
import { registerOAuthClientTools } from "./oauth-client-tools";
import { registerPipelineTools } from "./pipeline-tools";
import { registerUserProjectCliTools } from "./project-cli-tools";
import { registerQueueTools } from "./queue-tools";
import { registerReleaseTools } from "./release-tools";
import { registerRemoteDevTools } from "./remote-dev-tools";
import { registerScheduledFunctionTools } from "./scheduled-function-tools";
import { registerStorageTools } from "./storage-tools";
import { registerSupabaseCliTools } from "./supabase-cli-tools";
import { registerWorkspaceTools } from "./workspace-plan";

const GLOBAL_FLAGS = new Set(["env", "e", "env_file", "confirm_production", "help", "h", "version"]);

function collectCliSchemas(): Record<string, ToolSchema> {
    const schemas: Record<string, ToolSchema> = {
        status: {},
    };
    const server: ToolServer = {
        tool(name, _description, schema) {
            schemas[name] = schema;
        },
    };
    const dummyHttp = {} as HttpTransport;
    registerCliAuthTools(server, { cwd: process.cwd(), env: {} });
    registerSupabaseCliTools(server, {});
    registerLiteCliTools(server);
    registerLocalDevTools(server, { cwd: process.cwd() });
    registerAiTools(server);
    registerMcpTools(server, {
        host: "",
        sshUser: "",
        sshPort: 22,
        sshKey: "",
        sshPass: "",
        credentialScope: "incomplete",
        source: "none",
        sourcePath: null,
        apiUrl: "",
        apiToken: "",
        projectRef: "",
        environment: "",
        environmentVariables: {},
        inferredSupabaseUrl: "",
        inferredServiceRoleKey: "",
        readOnly: false,
        production: false,
        insecureTls: false,
        applicationId: "",
        applicationEnvironmentId: "",
        applicationConfigurationPath: "",
        applicationConfigurationId: "",
        applicationManifestPath: "",
    });
    registerDeveloperExperienceTools(server, { cwd: process.cwd(), env: {} });
    registerConfigurationTools(server, { cwd: process.cwd() });
    registerPipelineTools(server, { cwd: process.cwd() });
    registerWorkspaceTools(server, { cwd: process.cwd(), getHttp: () => null });
    registerAppTools(server);
    registerDbGovernanceTools(server, {});
    registerUserProjectCliTools(server, dummyHttp);
    registerDatabaseTools(server, dummyHttp);
    registerRemoteDevTools(server, { cwd: process.cwd() });
    registerAuthTools(server, dummyHttp);
    registerOAuthClientTools(server, dummyHttp);
    registerStorageTools(server, dummyHttp);
    registerAdvancedTools(server, dummyHttp, {});
    registerScheduledFunctionTools(server, dummyHttp, {});
    registerMutationTools(server, dummyHttp);
    registerReleaseTools(server, dummyHttp);
    registerFrontendTools(server, dummyHttp);
    registerApplicationTools(server, dummyHttp);
    registerDeployTools(server, dummyHttp);
    registerGatewayTools(server, dummyHttp);
    registerBranchTools(server, dummyHttp);
    registerQueueTools(server, dummyHttp);
    return schemas;
}

function loadSkillFiles(): Array<{ name: string; content: string }> {
    const skillRoot = resolve(import.meta.dir, "../../../skills/supacloud");
    const files: Array<{ name: string; content: string }> = [
        { name: "SKILL.md", content: readFileSync(join(skillRoot, "SKILL.md"), "utf8") },
    ];
    const refsDir = join(skillRoot, "references");
    for (const entry of readdirSync(refsDir).sort()) {
        if (entry.endsWith(".md")) {
            files.push({
                name: `references/${entry}`,
                content: readFileSync(join(refsDir, entry), "utf8"),
            });
        }
    }
    return files;
}

function extractSupacloudCommandLines(markdown: string): string[] {
    const lines: string[] = [];
    const fenceRegex = /```(?:bash|sh|zsh)?\n([\s\S]*?)```/g;
    for (const match of markdown.matchAll(fenceRegex)) {
        const block = match[1] ?? "";
        const joined = block.replace(/\\\r?\n/g, " ");
        for (const rawLine of joined.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            for (const segment of trimmed.split(/\s*(?:\|\||&&|;|\|)\s*/)) {
                const candidate = segment.trim();
                if (candidate.startsWith("supacloud ")) {
                    lines.push(candidate);
                }
            }
        }
    }
    const inlineRegex = /`(supacloud\s+[^`\n]+)`/g;
    for (const match of markdown.matchAll(inlineRegex)) {
        const candidate = (match[1] ?? "").trim();
        if (!candidate.includes("<module>") && !candidate.includes("|")) {
            lines.push(candidate);
        }
    }
    return lines;
}

function tokenizeCommand(line: string): string[] {
    const tokens: string[] = [];
    const tokenRegex = /"[^"]*"|'[^']*'|[^\s]+/g;
    for (const match of line.matchAll(tokenRegex)) {
        tokens.push(match[0]);
    }
    return tokens;
}

describe("Bundled SKILL.md ↔ CLI schema consistency", () => {
    test("every supacloud command, action, and flag in bundled skill docs matches real CLI schemas", () => {
        const schemas = collectCliSchemas();
        const files = loadSkillFiles();

        for (const file of files) {
            const commands = extractSupacloudCommandLines(file.content);
            expect(commands.length).toBeGreaterThan(0);

            for (const cmdLine of commands) {
                const tokens = tokenizeCommand(cmdLine);
                if (tokens[0] !== "supacloud") continue;

                // Strip leading global flags like `--env <name>`
                let idx = 1;
                while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
                    const flag = tokens[idx]!;
                    if ((flag === "--env" || flag === "-e" || flag === "--env-file" || flag === "--confirm-production") && !flag.includes("=")) {
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                }
                const toolName = tokens[idx];
                if (!toolName || toolName.startsWith("<")) continue;
                expect({ file: file.name, cmdLine, toolExists: Object.hasOwn(schemas, toolName) }).toEqual({
                    file: file.name,
                    cmdLine,
                    toolExists: true,
                });

                const schema = schemas[toolName]!;
                const fields = schemaProperties(schema);
                const actionField = fields.action;
                const actionValues = actionField ? schemaEnumValues(actionField).map(String) : [];

                let flagStart = idx + 1;
                const maybeAction = tokens[idx + 1];
                if (maybeAction && !maybeAction.startsWith("-") && !maybeAction.startsWith("<")) {
                    flagStart = idx + 2;
                    if (actionValues.length > 0) {
                        expect({ file: file.name, cmdLine, actionValid: actionValues.includes(maybeAction) }).toEqual({
                            file: file.name,
                            cmdLine,
                            actionValid: true,
                        });
                    }
                }

                for (let fIdx = flagStart; fIdx < tokens.length; fIdx++) {
                    const token = tokens[fIdx]!;
                    if (!token.startsWith("--")) continue;
                    const rawFlag = token.slice(2).split("=")[0]!;
                    const normalized = rawFlag.replaceAll("-", "_");
                    if (GLOBAL_FLAGS.has(rawFlag) || GLOBAL_FLAGS.has(normalized)) continue;
                    const known = Object.hasOwn(fields, rawFlag) || Object.hasOwn(fields, normalized);
                    expect({ file: file.name, cmdLine, flag: rawFlag, known }).toEqual({
                        file: file.name,
                        cmdLine,
                        flag: rawFlag,
                        known: true,
                    });
                }
            }
        }
    });

    test("bundled skill covers unified dev, lite --studio/--apphost, dev tokens, doctor fix, and @supacloud/testing", () => {
        const files = loadSkillFiles();
        const combined = files.map((f) => f.content).join("\n");
        expect(combined).toContain("supacloud dev");
        expect(combined).toContain("lite dev");
        expect(combined).toContain("--studio");
        expect(combined).toContain("--apphost");
        expect(combined).toContain("--from-doctor");
        expect(combined).toContain("auth_dev_tokens");
        expect(combined).toContain("@supacloud/testing");
        expect(combined).toContain("remote-dev");
    });

    test("references/vibecoding-autogen.md stays 100% in sync with renderBundledVibecodingAutogenSkillRef() and is linked from SKILL.md", async () => {
        const { renderBundledVibecodingAutogenSkillRef } = await import("./app-adopt-and-manifest");
        const files = loadSkillFiles();
        const skillMain = files.find((f) => f.name === "SKILL.md");
        const autogenRef = files.find((f) => f.name === "references/vibecoding-autogen.md");
        expect(skillMain?.content).toContain("references/vibecoding-autogen.md");
        expect(autogenRef?.content).toBe(renderBundledVibecodingAutogenSkillRef());
    });
});
