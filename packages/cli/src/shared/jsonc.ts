import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
    applyEdits,
    createScanner,
    modify,
    parse,
    parseTree,
    ParseErrorCode,
    printParseErrorCode,
    ScanError,
    SyntaxKind,
    type FormattingOptions,
    type ParseError,
} from "jsonc-parser/lib/esm/main.js";

const DEFAULT_JSONC_FORMATTING: FormattingOptions = {
    tabSize: 2,
    insertSpaces: true,
    eol: "\n",
};

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside JSON strings via `jsonc-parser`'s lexical scanner so standard
 * `JSON.parse` can parse `.jsonc` files without altering string literals.
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
    const scanner = createScanner(input, false);
    const out: string[] = [];
    let pendingCommaIndex: number | null = null;

    while (true) {
        const token = scanner.scan();
        if (scanner.getTokenError() === ScanError.UnexpectedEndOfComment) {
            throw new SyntaxError("Unterminated block comment in JSONC");
        }
        if (token === SyntaxKind.EOF) {
            break;
        }
        if (token === SyntaxKind.LineCommentTrivia) {
            continue;
        }
        if (token === SyntaxKind.BlockCommentTrivia) {
            out.push(" ");
            continue;
        }
        const rawSlice = input.slice(
            scanner.getTokenOffset(),
            scanner.getTokenOffset() + scanner.getTokenLength(),
        );
        if (token === SyntaxKind.Trivia || token === SyntaxKind.LineBreakTrivia) {
            out.push(rawSlice);
            continue;
        }

        if (pendingCommaIndex !== null) {
            if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) {
                out[pendingCommaIndex] = "";
            }
            pendingCommaIndex = null;
        }

        if (token === SyntaxKind.CommaToken) {
            pendingCommaIndex = out.length;
            out.push(",");
            continue;
        }

        out.push(rawSlice);
    }

    return out.join("");
}

export function parseJsonc(input: string): unknown {
    const errors: ParseError[] = [];
    const parsed: unknown = parse(input, errors, {
        allowTrailingComma: true,
        disallowComments: false,
        allowEmptyContent: false,
    });
    if (errors.length > 0) {
        if (errors.some((entry) => entry.error === ParseErrorCode.UnexpectedEndOfComment)) {
            throw new SyntaxError("Unterminated block comment in JSONC");
        }
        const first = errors[0]!;
        throw new SyntaxError(
            `Invalid JSONC (${printParseErrorCode(first.error)} at offset ${first.offset})`,
        );
    }
    if (parsed === undefined) {
        throw new SyntaxError("Unexpected end of JSONC input");
    }
    return parsed;
}

export function findProjectConfigFile(directory: string): string | null {
    const jsonPath = join(directory, "supacloud.json");
    if (existsSync(jsonPath)) return jsonPath;
    const jsoncPath = join(directory, "supacloud.jsonc");
    if (existsSync(jsoncPath)) return jsoncPath;
    return null;
}

export function readJsoncObjectSync(path: string): Record<string, unknown> {
    if (!existsSync(path)) return {};
    const parsed = parseJsonc(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${path} must contain a JSON object`);
    }
    return parsed as Record<string, unknown>;
}

export async function readJsoncObject(path: string): Promise<Record<string, unknown>> {
    if (!existsSync(path)) return {};
    const parsed = parseJsonc(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${path} must contain a JSON object`);
    }
    return parsed as Record<string, unknown>;
}

/**
 * Update or insert a top-level string field in JSONC content while preserving
 * comments and nested properties with identical names.
 */
export function updateTopLevelJsoncStringField(content: string, key: string, value: string): string {
    return upsertTopLevelJsoncObjectField(content, key, value);
}

/**
 * Update or insert any top-level JSON/JSONC field while preserving existing
 * comments and formatting around sibling properties.
 */
export function upsertTopLevelJsoncObjectField(content: string, key: string, value: unknown): string {
    const tree = parseTree(content, [], {
        allowTrailingComma: true,
        disallowComments: false,
    });
    if (!tree || tree.type !== "object") {
        return `${JSON.stringify({ [key]: value }, null, 2)}\n`;
    }
    const edits = modify(content, [key], value, {
        formattingOptions: DEFAULT_JSONC_FORMATTING,
    });
    return applyEdits(content, edits);
}
