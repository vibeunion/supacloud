import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
    validateToolArguments,
    schemaDescription,
    schemaEnumValues,
    schemaProperties,
} from "./schema";
import type { ToolSchema } from "./schema";
import type { ToolInvocation } from "./tool-server";
import { outcomeUnknownGuidance } from "./outcome-guidance";
import { assertCurrentDeploymentInput } from "./deployment-upgrade";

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

const DUPLICATE_CLI_FLAG_MESSAGE = "Duplicate CLI flag is not allowed";

const SHORT_FLAG_ALIASES: Record<string, string> = {
    f: "follow",
    n: "limit",
};

const ACTIONLESS_POSITIONAL_FIELD: Record<string, string> = {
    link: "ref",
    logs: "type",
    open: "section",
};

const ACTION_POSITIONAL_FIELD: Record<string, Record<string, string>> = {
    secrets: {
        put: "name",
        delete: "name",
        bulk: "file",
    },
    env: {
        use: "environment",
    },
    config: {
        explain: "key",
    },
    database: {
        query: "sql",
    },
    project: {
        task_detail: "task_id",
        task_cancel: "task_id",
        task_retry: "task_id",
    },
    edge_functions: {
        get_config: "slug",
        source: "slug",
        delete: "slug",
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

export function suggestClosest(input: string, candidates: readonly string[]): string | null {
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

interface CliFlag {
    name: string;
    rawValue?: string;
    nextIndex: number;
}

function resolveSchemaFieldName(rawName: string, fields: Record<string, TSchema>): string {
    const normalizedName = rawName.replaceAll("-", "_");
    if (Object.hasOwn(fields, rawName)) return rawName;
    if (Object.hasOwn(fields, normalizedName)) return normalizedName;
    return rawName;
}

function isKnownShortFlag(argument: string | undefined, fields: Record<string, TSchema>): boolean {
    if (!argument || !argument.startsWith("-") || argument.startsWith("--") || argument.length < 2) {
        return false;
    }
    const equalsIndex = argument.indexOf("=");
    const shortKey = equalsIndex >= 0 ? argument.slice(1, equalsIndex) : argument.slice(1);
    if (shortKey.length !== 1 || !Object.hasOwn(SHORT_FLAG_ALIASES, shortKey)) {
        return false;
    }
    const targetField = SHORT_FLAG_ALIASES[shortKey]!;
    return Object.hasOwn(fields, targetField);
}

function isBooleanOnlyField(field: TSchema | undefined): boolean {
    if (!field) return false;
    return Value.Check(field, true) && !Value.Check(field, "__supacloud_non_boolean_probe__");
}

function cliFlagAt(args: string[], index: number, fields: Record<string, TSchema>): CliFlag | null {
    const argument = args[index];
    if (!argument) return null;

    if (argument.startsWith("--") && argument.length > 2) {
        const rawFlag = argument.slice(2);
        const equalsIndex = rawFlag.indexOf("=");
        if (equalsIndex >= 0) {
            return { name: rawFlag.slice(0, equalsIndex), rawValue: rawFlag.slice(equalsIndex + 1), nextIndex: index };
        }
        const schemaName = resolveSchemaFieldName(rawFlag, fields);
        const nextArgument = args[index + 1];
        if (isBooleanOnlyField(fields[schemaName])) {
            if (nextArgument === "true" || nextArgument === "false") {
                return { name: rawFlag, rawValue: nextArgument, nextIndex: index + 1 };
            }
            return { name: rawFlag, nextIndex: index };
        }
        if (nextArgument !== undefined && !nextArgument.startsWith("--") && !isKnownShortFlag(nextArgument, fields)) {
            return { name: rawFlag, rawValue: nextArgument, nextIndex: index + 1 };
        }
        return { name: rawFlag, nextIndex: index };
    }

    if (isKnownShortFlag(argument, fields)) {
        const equalsIndex = argument.indexOf("=");
        const shortKey = equalsIndex >= 0 ? argument.slice(1, equalsIndex) : argument.slice(1);
        const targetField = SHORT_FLAG_ALIASES[shortKey]!;
        if (equalsIndex >= 0) {
            return { name: targetField, rawValue: argument.slice(equalsIndex + 1), nextIndex: index };
        }
        const nextArgument = args[index + 1];
        if (isBooleanOnlyField(fields[targetField])) {
            if (nextArgument === "true" || nextArgument === "false") {
                return { name: targetField, rawValue: nextArgument, nextIndex: index + 1 };
            }
            return { name: targetField, nextIndex: index };
        }
        if (nextArgument !== undefined && !nextArgument.startsWith("--") && !isKnownShortFlag(nextArgument, fields)) {
            return { name: targetField, rawValue: nextArgument, nextIndex: index + 1 };
        }
        return { name: targetField, nextIndex: index };
    }

    return null;
}

function schemaCompatibleCliValue(field: TSchema | undefined, rawValue: string): string | number | boolean {
    return field && Value.Check(field, rawValue) ? rawValue : coerceCliValue(rawValue);
}

function parseCliFlags(
    args: string[],
    startIndex: number,
    schema: ToolSchema,
    positionalField?: string,
): Record<string, unknown> {
    const parsedFlags: Record<string, unknown> = Object.create(null);
    const fields = schemaProperties(schema);
    for (let index = startIndex; index < args.length; index++) {
        const flag = cliFlagAt(args, index, fields);
        if (!flag) {
            const token = args[index];
            if (
                token !== undefined
                && !token.startsWith("-")
                && positionalField
                && Object.hasOwn(fields, positionalField)
            ) {
                if (Object.hasOwn(parsedFlags, positionalField)) throw new Error(DUPLICATE_CLI_FLAG_MESSAGE);
                parsedFlags[positionalField] = schemaCompatibleCliValue(fields[positionalField], token);
            }
            continue;
        }
        index = flag.nextIndex;
        // The CLI accepts kebab-case flags; tool schemas declare snake_case fields.
        // Resolve one schema field instead of every tool maintaining alias entries.
        const schemaName = resolveSchemaFieldName(flag.name, fields);
        if (Object.hasOwn(parsedFlags, schemaName)) throw new Error(DUPLICATE_CLI_FLAG_MESSAGE);
        parsedFlags[schemaName] = flag.rawValue === undefined
            ? true
            : schemaCompatibleCliValue(fields[schemaName], flag.rawValue);
    }
    return parsedFlags;
}

export function parseCliToolArgs(
    toolName: string,
    tool: { schema: ToolSchema },
    args: string[],
): Record<string, unknown> {
    const hasActionField = Object.hasOwn(schemaProperties(tool.schema), "action");
    let startIdx = 1;
    let nestedAction: string | undefined;
    let mappedAction: string | undefined;

    if (hasActionField && args.length > 1 && !args[1].startsWith("-")) {
        startIdx = 2;
        if (toolName === "db" && args[1] === "operation-ownership"
            && args[2] !== undefined && !args[2].startsWith("-")) {
            nestedAction = args[2];
            startIdx = 3;
        } else if (toolName === "auth" && (args[1] === "oauth-clients" || args[1] === "oauth_clients")
            && args[2] !== undefined && !args[2].startsWith("-")) {
            mappedAction = `oauth_clients_${args[2].replaceAll("-", "_")}`;
            startIdx = 3;
        }
    }

    const positionalField = hasActionField
        ? (startIdx === 2 ? ACTION_POSITIONAL_FIELD[toolName]?.[args[1]] : undefined)
        : ACTIONLESS_POSITIONAL_FIELD[toolName];

    const parsedArgs = parseCliFlags(args, startIdx, tool.schema, positionalField);
    if (nestedAction !== undefined) {
        parsedArgs.action = args[1];
        parsedArgs.operation_action = nestedAction;
    } else if (mappedAction !== undefined) {
        parsedArgs.action = mappedAction;
    } else if (startIdx === 2) {
        parsedArgs.action = args[1];
    }
    return parsedArgs;
}

export async function runCli(
    cliTools: Record<string, { schema: ToolSchema; callback: ToolInvocation }>,
    args: string[],
    options: CliRunOptions = {}
) {
    const commandName = options.commandName || "supacloud";
    const formatAvailableCommands = () =>
        Object.keys(cliTools)
            .filter((k) => !["setup_help", "deploy_web_console"].includes(k))
            .join("\n  ");

    const getSchemaShape = (schema: ToolSchema) => schemaProperties(schema);
    const getEnumOptions = (field: TSchema | undefined) => schemaEnumValues(field);
    const getDescription = (field: TSchema | undefined) => field ? schemaDescription(field) : "";

    const formatToolHelp = (toolName: string, tool: { schema: ToolSchema }) => {
        const shape = getSchemaShape(tool.schema);
        const actionField = shape.action;
        const actionOptions = getEnumOptions(actionField);
        const actionless = actionOptions.length === 0;
        const otherFields = Object.entries(shape).filter(([name]) => name !== "action");

        const actionLines = actionOptions.length
            ? `Available actions:\n  ${actionOptions.join("\n  ")}`
            : actionless ? "" : "This command does not declare action metadata.";
        const actionUsage = actionOptions.length
            ? toolName === "deploy" ? " [action]" : " <action>"
            : "";

        const argLines = otherFields.length
            ? otherFields
                .map(([name, field]) => {
                    const description = getDescription(field) || "(no description)";
                    return `  --${name}  ${description}`;
                })
                .join("\n")
            : "  (no additional flags)";

        return [
            `Usage: ${commandName} ${toolName}${actionUsage} [--flags]`,
            "",
            ...(actionLines ? [actionLines, ""] : []),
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
            const scopes = [...description.matchAll(/\[([^\]]+)\]/g)]
                .flatMap((match) => match[1]?.split("/") || []);
            return scopes.includes(action) || scopes.includes("*");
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
        const suggestion = suggestClosest(toolName, availableNames);
        console.error(`❌ Unknown command: ${toolName}`);
        if (suggestion) {
            console.error(`Did you mean: ${commandName} ${suggestion}?`);
        }
        console.error(`Available commands: \n  ${formatAvailableCommands()}`);
        process.exitCode = 1;
        return;
    }

    if (args.length === 1 || args[1] === "--help" || args[1] === "-h") {
        console.error(formatToolHelp(toolName, tool));
        process.exitCode = 0;
        return;
    }

    const hasActionField = Object.hasOwn(schemaProperties(tool.schema), "action");
    if (
        hasActionField
        && args.length > 2
        && !args[1].startsWith("-")
        && (args[2] === "--help" || args[2] === "-h")
    ) {
        console.error(formatActionHelp(toolName, args[1], tool));
        process.exitCode = 0;
        return;
    }
    if (!hasActionField && args.slice(1).some((arg) => arg === "--help" || arg === "-h")) {
        console.error(formatToolHelp(toolName, tool));
        process.exitCode = 0;
        return;
    }

    let startIdx: number = 1;
    let nestedAction: string | undefined;
    let mappedAction: string | undefined;

    // Check if there is an action argument when the tool declares an `action` field.
    if (hasActionField && args.length > 1 && !args[1].startsWith("-")) {
        startIdx = 2;
        // Database ownership and Auth OAuth client commands support a nested surface
        // (`db operation-ownership suggest`, `auth oauth-clients list`).
        if (toolName === "db" && args[1] === "operation-ownership"
            && args[2] !== undefined && !args[2].startsWith("-")) {
            nestedAction = args[2];
            startIdx = 3;
        } else if (toolName === "auth" && (args[1] === "oauth-clients" || args[1] === "oauth_clients")
            && args[2] !== undefined && !args[2].startsWith("-")) {
            if (args[3] === "--help" || args[3] === "-h") {
                console.error(formatActionHelp(toolName, `oauth_clients_${args[2].replaceAll("-", "_")}`, tool));
                process.exitCode = 0;
                return;
            }
            mappedAction = `oauth_clients_${args[2].replaceAll("-", "_")}`;
            startIdx = 3;
        }
    }

    const positionalField = hasActionField
        ? (startIdx === 2 ? ACTION_POSITIONAL_FIELD[toolName]?.[args[1]] : undefined)
        : ACTIONLESS_POSITIONAL_FIELD[toolName];

    try {
        const parsedArgs = parseCliFlags(args, startIdx, tool.schema, positionalField);
        if (nestedAction !== undefined) {
            parsedArgs.action = args[1];
            parsedArgs.operation_action = nestedAction;
        } else if (mappedAction !== undefined) {
            parsedArgs.action = mappedAction;
        } else if (startIdx === 2) {
            parsedArgs.action = args[1];
        }
        assertCurrentDeploymentInput(args[0], parsedArgs);
        validateToolArguments(tool.schema, parsedArgs);

        const result = await tool.callback(parsedArgs);
        if (result && result.content && Array.isArray(result.content)) {
            for (const c of result.content) {
                if (c.type === "text") {
                    console.log(c.text);
                    const guidance = outcomeUnknownGuidance(c.text ?? "");
                    if (guidance) console.error(guidance);
                }
            }
        } else {
            console.log(JSON.stringify(result, null, 2));
        }
        process.exitCode = cliToolResultIsError(result) ? 1 : 0;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ Error: ${message}`);
        if (hasActionField && startIdx === 2 && typeof args[1] === "string") {
            const actionOptions = getEnumOptions(schemaProperties(tool.schema).action);
            if (actionOptions.length > 0 && !actionOptions.includes(args[1])) {
                const suggestion = suggestClosest(args[1], actionOptions);
                if (suggestion) {
                    console.error(`Did you mean: ${commandName} ${toolName} ${suggestion}?`);
                }
            }
        }
        if (message.includes("required")) {
            console.error(`Hint: Pass --ref <project-ref> or run \`${commandName} link\` to bind this directory.`);
        } else if (/(?:401|Invalid or expired CLI session|Authentication rejected)/i.test(message)) {
            console.error(`Hint: Your session may have expired. Run \`${commandName} login\` to re-authenticate.`);
        }
        process.exitCode = 1;
    }
}
