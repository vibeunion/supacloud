import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside JSON strings so standard JSON.parse can parse `.jsonc` files without
 * altering string literals such as `https://studio.example.com`.
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
    const withoutComments: string[] = [];
    let i = 0;
    const len = input.length;
    let inString = false;

    while (i < len) {
        const ch = input[i]!;
        const next = i + 1 < len ? input[i + 1] : "";

        if (inString) {
            withoutComments.push(ch);
            if (ch === "\\" && i + 1 < len) {
                withoutComments.push(input[i + 1]!);
                i += 2;
                continue;
            }
            if (ch === "\"") {
                inString = false;
            }
            i += 1;
            continue;
        }

        if (ch === "\"") {
            inString = true;
            withoutComments.push(ch);
            i += 1;
            continue;
        }

        if (ch === "/" && next === "/") {
            i += 2;
            while (i < len && input[i] !== "\n" && input[i] !== "\r") {
                i += 1;
            }
            continue;
        }

        if (ch === "/" && next === "*") {
            i += 2;
            let closed = false;
            while (i < len) {
                if (input[i] === "*" && input[i + 1] === "/") {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                throw new SyntaxError("Unterminated block comment in JSONC");
            }
            withoutComments.push(" ");
            continue;
        }

        withoutComments.push(ch);
        i += 1;
    }

    const compact = withoutComments.join("");
    const result: string[] = [];
    inString = false;
    i = 0;

    while (i < compact.length) {
        const ch = compact[i]!;
        if (inString) {
            result.push(ch);
            if (ch === "\\" && i + 1 < compact.length) {
                result.push(compact[i + 1]!);
                i += 2;
                continue;
            }
            if (ch === "\"") {
                inString = false;
            }
            i += 1;
            continue;
        }

        if (ch === "\"") {
            inString = true;
            result.push(ch);
            i += 1;
            continue;
        }

        if (ch === ",") {
            let j = i + 1;
            while (j < compact.length && /\s/.test(compact[j]!)) {
                j += 1;
            }
            const nextToken = compact[j];
            if (nextToken === "}" || nextToken === "]") {
                i += 1;
                continue;
            }
        }

        result.push(ch);
        i += 1;
    }

    return result.join("");
}

export function parseJsonc(input: string): unknown {
    return JSON.parse(stripJsonCommentsAndTrailingCommas(input));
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
 * comments when an exact `"<key>"` property line is already present.
 */
export function updateTopLevelJsoncStringField(content: string, key: string, value: string): string {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const serialized = JSON.stringify(value);
    const propertyPattern = new RegExp(`(^|\\n)([ \\t]*"${escapedKey}"[ \\t]*:[ \\t]*)"(?:[^"\\\\]|\\\\.)*"`, "m");
    if (propertyPattern.test(content)) {
        return content.replace(propertyPattern, `$1$2${serialized}`);
    }
    const openBrace = content.indexOf("{");
    if (openBrace === -1) {
        return `${JSON.stringify({ [key]: value }, null, 2)}\n`;
    }
    const afterBrace = content.slice(openBrace + 1);
    const hasTrailingContent = /\S/.test(afterBrace.replace(/\}\s*$/, ""));
    const indentMatch = afterBrace.match(/\n([ \t]+)"/);
    const indent = indentMatch?.[1] ?? "  ";
    const insertion = `\n${indent}${JSON.stringify(key)}: ${serialized}${hasTrailingContent ? "," : ""}`;
    return `${content.slice(0, openBrace + 1)}${insertion}${afterBrace}`;
}

function skipJsoncWhitespaceAndComments(content: string, start: number): number {
    let i = start;
    const len = content.length;
    while (i < len) {
        const ch = content[i]!;
        const next = i + 1 < len ? content[i + 1] : "";
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === "/" && next === "/") {
            i += 2;
            while (i < len && content[i] !== "\n" && content[i] !== "\r") i += 1;
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < len && !(content[i] === "*" && content[i + 1] === "/")) i += 1;
            if (i >= len) return len;
            i += 2;
            continue;
        }
        break;
    }
    return i;
}

function scanJsoncStringEnd(content: string, start: number): number {
    let i = start + 1;
    while (i < content.length) {
        const ch = content[i]!;
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === "\"") return i + 1;
        i += 1;
    }
    return content.length;
}

function scanJsoncValueEnd(content: string, start: number): number {
    const ch = content[start];
    if (ch === "\"") return scanJsoncStringEnd(content, start);
    if (ch === "{" || ch === "[") {
        let depth = 0;
        let i = start;
        while (i < content.length) {
            const cur = content[i]!;
            const next = i + 1 < content.length ? content[i + 1] : "";
            if (cur === "\"") {
                i = scanJsoncStringEnd(content, i);
                continue;
            }
            if (cur === "/" && next === "/") {
                i += 2;
                while (i < content.length && content[i] !== "\n" && content[i] !== "\r") i += 1;
                continue;
            }
            if (cur === "/" && next === "*") {
                i += 2;
                while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) i += 1;
                i = Math.min(content.length, i + 2);
                continue;
            }
            if (cur === "{" || cur === "[") depth += 1;
            else if (cur === "}" || cur === "]") {
                depth -= 1;
                if (depth === 0) return i + 1;
            }
            i += 1;
        }
        return content.length;
    }
    let i = start;
    while (i < content.length) {
        const cur = content[i]!;
        const next = i + 1 < content.length ? content[i + 1] : "";
        if (cur === "," || cur === "}" || /\s/.test(cur)) break;
        if (cur === "/" && (next === "/" || next === "*")) break;
        i += 1;
    }
    return i;
}

/**
 * Update or insert any top-level JSON/JSONC field while preserving existing
 * comments and formatting around sibling properties.
 */
export function upsertTopLevelJsoncObjectField(content: string, key: string, value: unknown): string {
    const rootStart = skipJsoncWhitespaceAndComments(content, 0);
    if (rootStart >= content.length || content[rootStart] !== "{") {
        return `${JSON.stringify({ [key]: value }, null, 2)}\n`;
    }

    const afterBrace = content.slice(rootStart + 1);
    const indentMatch = afterBrace.match(/\n([ \t]+)"/);
    const indent = indentMatch?.[1] ?? "  ";
    const serialized = JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);

    let i = skipJsoncWhitespaceAndComments(content, rootStart + 1);
    while (i < content.length && content[i] !== "}") {
        if (content[i] === ",") {
            i = skipJsoncWhitespaceAndComments(content, i + 1);
            continue;
        }
        if (content[i] !== "\"") break;
        const keyEnd = scanJsoncStringEnd(content, i);
        let propName = "";
        try {
            propName = JSON.parse(content.slice(i, keyEnd)) as string;
        } catch {
            break;
        }
        const colonIdx = skipJsoncWhitespaceAndComments(content, keyEnd);
        if (content[colonIdx] !== ":") break;
        const valStart = skipJsoncWhitespaceAndComments(content, colonIdx + 1);
        const valEnd = scanJsoncValueEnd(content, valStart);
        if (propName === key) {
            return `${content.slice(0, valStart)}${serialized}${content.slice(valEnd)}`;
        }
        i = skipJsoncWhitespaceAndComments(content, valEnd);
    }

    const strippedBody = stripJsonCommentsAndTrailingCommas(content).trim();
    const isEmptyObject = strippedBody === "{}";
    const insertion = `\n${indent}${JSON.stringify(key)}: ${serialized}${isEmptyObject ? "" : ","}`;
    return `${content.slice(0, rootStart + 1)}${insertion}${afterBrace}`;
}
