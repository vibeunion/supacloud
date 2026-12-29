import { parseArgs } from "node:util";

export interface GlobalAdminOptions {
    environmentName?: string;
    envFile?: string;
    confirmProduction?: string;
    args: string[];
}

const GLOBAL_OPTION_SPECS = {
    env: { key: "environmentName", canonicalFlag: "--env" },
    "env-file": { key: "envFile", canonicalFlag: "--env-file" },
    "confirm-production": { key: "confirmProduction", canonicalFlag: "--confirm-production" },
} as const;

const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type GlobalOptionName = keyof typeof GLOBAL_OPTION_SPECS;
type GlobalOptionKey = (typeof GLOBAL_OPTION_SPECS)[GlobalOptionName]["key"];

function isGlobalOptionName(name: string): name is GlobalOptionName {
    return Object.hasOwn(GLOBAL_OPTION_SPECS, name);
}

export function normalizeEnvironmentName(name: string): string {
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
        throw new Error("--env and SUPACLOUD_ENV must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
    }
    const normalized = name.toLowerCase();
    return normalized === "prod" || normalized === "production" ? "production" : normalized;
}

function validateEnvironmentSelection(selectedOptions: Partial<Record<GlobalOptionKey, string>>): void {
    if (selectedOptions.environmentName && selectedOptions.envFile) {
        throw new Error("--env and --env-file are mutually exclusive");
    }
    if (selectedOptions.environmentName) normalizeEnvironmentName(selectedOptions.environmentName);
}

export function parseGlobalAdminOptions(args: string[]): GlobalAdminOptions {
    const selectedOptions: Partial<Record<GlobalOptionKey, string>> = {};
    const commandArgs: string[] = [];
    const forwardedUnknownOptionIndices = new Set<number>();

    const { tokens } = parseArgs({
        args,
        tokens: true,
        strict: false,
        options: {
            env: { type: "string", short: "e" },
            "env-file": { type: "string" },
            "confirm-production": { type: "string" },
        },
    });

    for (const token of tokens) {
        if (token.kind === "option-terminator") {
            commandArgs.push(...args.slice(token.index));
            break;
        }
        if (token.kind === "positional") {
            commandArgs.push(token.value);
            continue;
        }
        if (!isGlobalOptionName(token.name)) {
            if (!forwardedUnknownOptionIndices.has(token.index)) {
                forwardedUnknownOptionIndices.add(token.index);
                const rawArg = args[token.index];
                if (rawArg !== undefined) {
                    commandArgs.push(rawArg);
                }
            }
            continue;
        }

        const spec = GLOBAL_OPTION_SPECS[token.name];
        if (selectedOptions[spec.key] !== undefined) {
            throw new Error(`${spec.canonicalFlag} may be provided only once`);
        }

        const rawFlag = token.rawName;
        let resolvedValue = typeof token.value === "string" ? token.value : undefined;
        if (
            rawFlag === "-e"
            && token.inlineValue
            && resolvedValue !== undefined
            && args[token.index]?.startsWith("-e=")
        ) {
            resolvedValue = resolvedValue.slice(1);
        }

        if (!resolvedValue || (!token.inlineValue && resolvedValue.startsWith("-"))) {
            throw new Error(`${rawFlag} requires a value`);
        }

        selectedOptions[spec.key] = resolvedValue;
    }

    validateEnvironmentSelection(selectedOptions);
    return { ...selectedOptions, args: commandArgs };
}
