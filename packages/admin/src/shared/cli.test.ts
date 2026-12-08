import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { parseAdminCliArgs, suggestAdminClosest } from "./cli";

describe("admin cli parsing and typo suggestions", () => {
    test("binds positional refs/slugs for common admin actions without breaking actionless commands", () => {
        const projectSchema = {
            action: Type.Enum(["get", "logs", "pause"]),
            ref: Type.Optional(Type.String()),
            verbose: Type.Optional(Type.Boolean()),
        };
        const platformSchema = {
            action: Type.Enum(["get_org", "network"]),
            slug: Type.Optional(Type.String()),
            ref: Type.Optional(Type.String()),
        };
        const gatewaySchema = {
            action: Type.Enum(["routes"]),
            ref: Type.Optional(Type.String()),
        };
        const frontendSchema = {
            action: Type.Enum(["list_releases"]),
            ref: Type.Optional(Type.String()),
        };
        const whoamiSchema = {
            all: Type.Optional(Type.Boolean()),
            format: Type.Optional(Type.String()),
        };

        expect(parseAdminCliArgs("project", { schema: projectSchema }, ["project", "get", "proj_1", "--verbose"]))
            .toEqual({ action: "get", ref: "proj_1", verbose: true });
        expect(parseAdminCliArgs("project", { schema: projectSchema }, ["project", "get", "--verbose", "proj_1"]))
            .toEqual({ action: "get", verbose: true, ref: "proj_1" });
        expect(parseAdminCliArgs("platform", { schema: platformSchema }, ["platform", "get_org", "acme"]))
            .toEqual({ action: "get_org", slug: "acme" });
        expect(parseAdminCliArgs("gateway", { schema: gatewaySchema }, ["gateway", "routes", "proj_1"]))
            .toEqual({ action: "routes", ref: "proj_1" });
        expect(parseAdminCliArgs("frontend", { schema: frontendSchema }, ["frontend", "list_releases", "proj_1"]))
            .toEqual({ action: "list_releases", ref: "proj_1" });
        expect(parseAdminCliArgs("whoami", { schema: whoamiSchema }, ["whoami", "--all", "--format", "json"]))
            .toEqual({ all: true, format: "json" });
    });

    test("suggestAdminClosest catches common command and action typos", () => {
        expect(suggestAdminClosest("projct", ["project", "platform", "gateway"])).toBe("project");
        expect(suggestAdminClosest("lst", ["list", "get", "create"])).toBe("list");
        expect(suggestAdminClosest("zzzzz", ["project", "platform"])).toBeNull();
    });
});
