import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    findProjectConfigFile,
    parseJsonc,
    readJsoncObject,
    stripJsonCommentsAndTrailingCommas,
    updateTopLevelJsoncStringField,
    upsertTopLevelJsoncObjectField,
} from "./jsonc";

const dirs: string[] = [];

afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-jsonc-"));
    dirs.push(dir);
    return dir;
}

describe("jsonc parser", () => {
    test("strips line comments, block comments, and trailing commas while preserving URLs inside strings", () => {
        const input = `{
          // Primary endpoint comment
          "$schema": "./supacloud.schema.json",
          "api_url": "https://studio.example.com/v1/*", /* inline block comment */
          /* multi-line
             comment */
          "default_environment": "test",
          "vars": {
            "GREETING": "hello // world",
            "ITEMS": [
              "a",
              "b",
            ],
          },
        }`;

        expect(parseJsonc(input)).toEqual({
            $schema: "./supacloud.schema.json",
            api_url: "https://studio.example.com/v1/*",
            default_environment: "test",
            vars: {
                GREETING: "hello // world",
                ITEMS: ["a", "b"],
            },
        });
    });

    test("throws on unterminated block comment or malformed JSON", () => {
        expect(() => stripJsonCommentsAndTrailingCommas("{ /* unterminated")).toThrow("Unterminated block comment");
        expect(() => parseJsonc("{ invalid: true }")).toThrow();
    });

    test("discovers supacloud.jsonc and preserves comments when updating top-level string fields", async () => {
        const root = await makeWorkspace();
        const jsoncPath = join(root, "supacloud.jsonc");
        await writeFile(jsoncPath, `{
  // Active env comment
  "default_environment": "test",
  "project_ref": "proj_1",
}\n`);

        expect(findProjectConfigFile(root)).toBe(jsoncPath);
        const parsed = await readJsoncObject(jsoncPath);
        expect(parsed.default_environment).toBe("test");

        const updated = updateTopLevelJsoncStringField(
            `{\n  // Active env comment\n  "default_environment": "test",\n  "project_ref": "proj_1",\n}\n`,
            "default_environment",
            "production",
        );
        expect(updated).toContain("// Active env comment");
        expect(parseJsonc(updated)).toEqual({
            default_environment: "production",
            project_ref: "proj_1",
        });
    });

    test("preserves comments when upserting or inserting top-level JSONC objects", () => {
        const input = `{
  // Team config header
  "$schema": "./supacloud.schema.json",
  // Existing linked context
  "context": {
    "default_environment": "test",
    "environments": {
      "test": { "project_ref": "old" }
    }
  },
}
`;
        const withContext = upsertTopLevelJsoncObjectField(input, "context", {
            default_environment: "staging",
            environments: { staging: { api_url: "https://studio.example.com", project_ref: "new" } },
        });
        expect(withContext).toContain("// Team config header");
        expect(withContext).toContain("// Existing linked context");

        const withFrontend = upsertTopLevelJsoncObjectField(withContext, "frontend", {
            root: ".",
            outputDirectory: "dist",
        });
        expect(withFrontend).toContain("// Team config header");
        expect(parseJsonc(withFrontend)).toEqual({
            $schema: "./supacloud.schema.json",
            context: {
                default_environment: "staging",
                environments: { staging: { api_url: "https://studio.example.com", project_ref: "new" } },
            },
            frontend: {
                root: ".",
                outputDirectory: "dist",
            },
        });
    });
});
