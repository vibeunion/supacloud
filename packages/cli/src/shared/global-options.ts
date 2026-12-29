import { parseArgs } from "node:util";

export interface GlobalCliOptions {
    environmentName?: string;
    envFile?: string;
    confirmProduction?: string;
    args: string[];
}

const GLOBAL_OPTION_KEYS = {
    env: "environmentName",
    "env-file": "envFile",
    "confirm-production": "confirmProduction",
} as const;

const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type GlobalOptionName = keyof typeof GLOBAL_OPTION_KEYS;
type GlobalOptionKey = typeof GLOBAL_OPTION_KEYS[GlobalOptionName];

function isGlobalOptionName(name: string): name is GlobalOptionName {
    return Object.hasOwn(GLOBAL_OPTION_KEYS, name);
}

export function normalizeEnvironmentName(name: string): string {
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
        throw new Error("--env and SUPACLOUD_ENV must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
    }
    const normalized = name.toLowerCase();
    return normalized === "prod" || normalized === "production" ? "production" : normalized;
}

export function parseGlobalOptions(args: string[]): GlobalCliOptions {
    const values: Partial<Record<GlobalOptionKey, string>> = {};
    const consumedIndices = new Set<number>();

    const { tokens } = parseArgs({
        args,
        tokens: true,
        strict: false,
        allowPositionals: true,
        options: {
            env: { type: "string", short: "e" },
            "env-file": { type: "string" },
            "confirm-production": { type: "string" },
        },
    });

    for (const token of tokens ?? []) {
        if (token.kind === "option-terminator") {
            break;
        }
        if (token.kind !== "option" || !isGlobalOptionName(token.name)) {
            continue;
        }
        const rawArg = args[token.index] ?? "";
        if (token.rawName === "-e" && rawArg !== "-e" && !rawArg.startsWith("-e=")) {
            continue;
        }

        const key = GLOBAL_OPTION_KEYS[token.name];
        const canonicalFlag = `--${token.name}`;
        if (values[key] !== undefined) {
            throw new Error(`${canonicalFlag} may be provided only once`);
        }

        if (token.inlineValue === true) {
            const inlineVal = token.rawName === "-e"
                ? rawArg.slice("-e=".length)
                : (token.value ?? "");
            if (!inlineVal) {
                throw new Error(`${token.rawName} requires a value`);
            }
            values[key] = inlineVal;
            consumedIndices.add(token.index);
        } else {
            const nextVal = token.value;
            if (!nextVal || nextVal.startsWith("-")) {
                throw new Error(`${token.rawName} requires a value`);
            }
            values[key] = nextVal;
            consumedIndices.add(token.index);
            consumedIndices.add(token.index + 1);
        }
    }

    if (values.environmentName && values.envFile) {
        throw new Error("--env and --env-file are mutually exclusive");
    }
    if (values.environmentName) normalizeEnvironmentName(values.environmentName);

    const remainingArgs = args.filter((_, idx) => !consumedIndices.has(idx));
    return { ...values, args: remainingArgs };
}
