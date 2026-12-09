import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
    parseToolArguments,
    schemaDescription,
    schemaEnumValues,
    schemaProperties,
} from "./schema";
import type { ToolSchema } from "./schema";
import { redactSshOutput } from "./transports/ssh";
import type { ToolInvocation } from "@supacloud/cli/tool-runtime";

interface CliRunOptions {
    commandName?: string;
}

interface CliToolResult {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
}

export function cliToolResultIsError(toolResult: CliToolResult): boolean {
    if (toolResult.isError === true) return true;
    return toolResult.content?.some((chunk) =>
        chunk.type === "text" && chunk.text?.trimStart().startsWith("❌") === true
    ) ?? false;
}

function coerceCliValue(value: string): string | number | boolean {
    if (value === "true") return true;
    if (value === "false") return false;
    if (value.trim() !== "" && !Number.isNaN(Number(value))) return Number(value);
    return value;
}

function sanitizedCliDiagnostic(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactSshOutput(message)
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, 1_000);
}

function nestedCliDiagnostics(error: unknown): string[] {
    if (error instanceof AggregateError) {
        return [
            sanitizedCliDiagnostic(error),
            ...error.errors.flatMap(candidate => nestedCliDiagnostics(candidate)),
        ];
    }
    return [sanitizedCliDiagnostic(error)];
}

export function formatCliError(error: unknown): string {
    const summary = sanitizedCliDiagnostic(error);
    const diagnostics = [...new Set(nestedCliDiagnostics(error))].filter(message => message && message !== summary);
    if (diagnostics.length === 0) return summary;
    return `${summary}\nDetails:\n${diagnostics.map(message => `  - ${message}`).join("\n")}`;
}

const ADMIN_ACTION_POSITIONAL_FIELD: Record<string, Record<string, string>> = {
    project: {
        get: "ref",
        endpoints: "ref",
        health: "ref",
        logs: "ref",
        api_keys: "ref",
        settings: "ref",
        services: "ref",
        runtime_snapshot: "ref",
        pause: "ref",
        restore: "ref",
        restart: "ref",
        delete: "ref",
    },
    platform: {
        list_backups: "ref",
        create_backup: "ref",
        list_logical_backups: "ref",
        create_logical_backup: "ref",
        network: "ref",
        get_org: "slug",
    },
    gateway: {
        routes: "ref",
    },
    frontend: {
        list_releases: "ref",
    },
    host: {
        add: "name",
        use: "name",
        remove: "name",
    },
};

function editDistance(a: string, b: string): number {
    const la = a.length;
    const lb = b.length;
    if (la === 0) return lb;
    if (lb === 0) return la;
    let prev = Array.from({ length: lb + 1 }, (_, i) => i);
    for (let i = 1; i <= la; i++) {
        const curr = [i];
        for (let j = 1; j <= lb; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
        }
        prev = curr;
    }
    return prev[lb]!;
}

export function suggestAdminClosest(input: string, candidates: readonly string[]): string | null {
    const normalized = input.trim().toLowerCase();
    if (!normalized) return null;
    const maxDistance = normalized.length <= 3 ? 1 : 2;
    let best: string | null = null;
    let bestDistance = maxDistance + 1;
    let bestPrefix = false;
    for (const candidate of candidates) {
        const lower = candidate.toLowerCase();
        const distance = editDistance(normalized, lower);
        const isPrefix = lower.startsWith(normalized) || normalized.startsWith(lower);
        if (distance <= maxDistance || (normalized.length >= 2 && isPrefix && distance <= 3)) {
            if (distance < bestDistance || (distance === bestDistance && isPrefix && !bestPrefix)) {
                best = candidate;
                bestDistance = distance;
                bestPrefix = isPrefix;
            }
        }
    }
    return best;
}

function isBooleanOnlyField(field: TSchema | undefined): boolean {
    if (!field) return false;
    return Value.Check(field, true) && !Value.Check(field, "__supacloud_non_boolean_probe__");
}

export function parseAdminCliArgs(
    toolName: string,
    tool: { schema: ToolSchema },
    args: string[],
): Record<string, unknown> {
    const fields = schemaProperties(tool.schema);
    const hasActionField = Object.hasOwn(fields, "action");
    const parsedArgs: Record<string, unknown> = {};
    let startIdx = 1;

    if (hasActionField && args.length > 1 && !args[1].startsWith("-")) {
        parsedArgs.action = args[1];
        startIdx = 2;
    }

    const positionalField = hasActionField && startIdx === 2
        ? ADMIN_ACTION_POSITIONAL_FIELD[toolName]?.[args[1]]
        : undefined;

    for (let i = startIdx; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith("--") && arg.length > 2) {
            const rawFlag = arg.slice(2);
            const equalsIndex = rawFlag.indexOf("=");
            const key = equalsIndex >= 0 ? rawFlag.slice(0, equalsIndex) : rawFlag;
            const normalizedKey = key.replaceAll("-", "_");
            const schemaKey = Object.hasOwn(fields, key)
                ? key
                : Object.hasOwn(fields, normalizedKey) ? normalizedKey : key;
            const field = fields[schemaKey];
            let val: string | number | boolean = true;
            if (equalsIndex >= 0) {
                const rawVal = rawFlag.slice(equalsIndex + 1);
                val = field && Value.Check(field, rawVal) ? rawVal : coerceCliValue(rawVal);
            } else if (isBooleanOnlyField(field)) {
                const next = args[i + 1];
                if (next === "true" || next === "false") {
                    val = next === "true";
                    i += 1;
                }
            } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
                const rawVal = args[++i];
                val = field && Value.Check(field, rawVal) ? rawVal : coerceCliValue(rawVal);
            }
            parsedArgs[schemaKey] = val;
            continue;
        }
        if (
            arg !== undefined
            && !arg.startsWith("-")
            && positionalField
            && Object.hasOwn(fields, positionalField)
            && !Object.hasOwn(parsedArgs, positionalField)
        ) {
            const field = fields[positionalField];
            parsedArgs[positionalField] = field && Value.Check(field, arg) ? arg : coerceCliValue(arg);
        }
    }

    return parsedArgs;
}

export async function runCli(
    cliTools: Record<string, { schema: ToolSchema; callback: ToolInvocation }>,
    args: string[],
    options: CliRunOptions = {}
) {
    const commandName = options.commandName || "supacloud-admin";
    const formatAvailableCommands = () =>
        Object.keys(cliTools)
            .filter((k) => !["setup_help", "deploy_web_console"].includes(k))
            .join("\n  ");

    const getSchemaShape = (schema: ToolSchema) => schemaProperties(schema);
    const getEnumOptions = (field: TSchema | undefined) => (field ? schemaEnumValues(field) : []);
    const getDescription = (field: TSchema) => schemaDescription(field);

    const formatToolHelp = (toolName: string, tool: { schema: ToolSchema }) => {
        const shape = getSchemaShape(tool.schema);
        const actionField = shape.action;
        const actionOptions = getEnumOptions(actionField);
        const otherFields = Object.entries(shape).filter(([name]) => name !== "action");

        const actionLines = actionOptions.length
            ? `Available actions:\n  ${actionOptions.join("\n  ")}`
            : "This command does not declare action metadata.";

        const argLines = otherFields.length
            ? otherFields
                .map(([name, field]) => {
                    const description = getDescription(field) || "(no description)";
                    return `  --${name}  ${description}`;
                })
                .join("\n")
            : "  (no additional flags)";

        return [
            `Usage: ${commandName} ${toolName} <action> [--flags]`,
            "",
            actionLines,
            "",
            "Flags:",
            argLines,
        ].join("\n");
    };

    const formatActionHelp = (
        toolName: string,
        action: string,
        tool: { schema: ToolSchema }
    ) => {
        const shape = getSchemaShape(tool.schema);
        const otherFields = Object.entries(shape).filter(([name]) => name !== "action");
        const relevantFields = otherFields.filter(([, field]) => {
            const description = getDescription(field);
            return description.includes(`[${action}]`) || description.includes("[*]");
        });

        const argLines = relevantFields.length
            ? relevantFields
                .map(([name, field]) => `  --${name}  ${getDescription(field) || "(no description)"}`)
                .join("\n")
            : "  (no documented action-specific flags)";

        return [
            `Usage: ${commandName} ${toolName} ${action} [--flags]`,
            "",
            "Flags:",
            argLines,
        ].join("\n");
    };

    const toolName = args[0];
    const tool = cliTools[toolName];

    if (!tool) {
        const availableNames = Object.keys(cliTools).filter((k) => !["setup_help", "deploy_web_console"].includes(k));
        const suggestion = suggestAdminClosest(toolName, availableNames);
        console.error(`❌ Unknown command: ${toolName}`);
        if (suggestion) {
            console.error(`Did you mean: ${commandName} ${suggestion}?`);
        }
        console.error(`Available commands: \n  ${formatAvailableCommands()}`);
        process.exit(1);
    }

    if (args.length === 1 || args[1] === "--help" || args[1] === "-h") {
        console.error(formatToolHelp(toolName, tool));
        process.exit(0);
    }

    const hasActionField = Object.hasOwn(schemaProperties(tool.schema), "action");
    if (
        hasActionField
        && args.length > 2
        && !args[1].startsWith("-")
        && (args[2] === "--help" || args[2] === "-h")
    ) {
        console.error(formatActionHelp(toolName, args[1], tool));
        process.exit(0);
    }

    const parsedArgs = parseAdminCliArgs(toolName, tool, args);

    try {
        const validatedArgs = parseToolArguments(tool.schema, parsedArgs);

        const result = await tool.callback(validatedArgs);
        if (result && result.content && Array.isArray(result.content)) {
            for (const c of result.content) {
                if (c.type === "text") {
                    console.log(c.text);
                }
            }
        } else {
            console.log(JSON.stringify(result, null, 2));
        }
        process.exit(cliToolResultIsError(result) ? 1 : 0);
    } catch (error: unknown) {
        const message = formatCliError(error);
        console.error(`❌ Error: ${message}`);
        if (hasActionField && typeof parsedArgs.action === "string") {
            const actionOptions = getEnumOptions(schemaProperties(tool.schema).action);
            if (actionOptions.length > 0 && !actionOptions.includes(parsedArgs.action)) {
                const suggestion = suggestAdminClosest(parsedArgs.action, actionOptions);
                if (suggestion) {
                    console.error(`Did you mean: ${commandName} ${toolName} ${suggestion}?`);
                }
            }
        }
        if (message.includes("required")) {
            console.error(`Hint: Pass arguments like --ref YOUR_REF`);
        } else if (/(?:401|Invalid or expired CLI session|Authentication rejected)/i.test(message)) {
            console.error(`Hint: Your admin session may have expired. Run \`${commandName} login\` to re-authenticate.`);
        }
        process.exit(1);
    }
}
