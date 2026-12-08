import { describe, expect, test } from "bun:test";
import { registerAdminCompletionTools, renderAdminShellCompletion } from "./completion-tools";

describe("admin shell completion generator", () => {
    test.each(["bash", "zsh", "fish"] as const)("generates valid %s completion script for supacloud-admin", (shell) => {
        const script = renderAdminShellCompletion(shell);
        expect(script).toContain("supacloud-admin");
        expect(script).toContain("login");
        expect(script).toContain("project");
        expect(script).toContain("platform");
        expect(script).toContain("gateway");
        expect(script).toContain("frontend");
        expect(script).toContain("ssh");
        expect(script).toContain("completion");
        expect(script).toContain("confirm-production");
    });

    test("registers admin completion tool handler", async () => {
        let handler: ((args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>) | undefined;
        registerAdminCompletionTools({
            tool(_name, _desc, _schema, cb) {
                handler = cb as typeof handler;
            },
        });
        expect(handler).toBeDefined();
        const res = await handler!({ action: "zsh" });
        expect(res.isError).not.toBe(true);
        expect(res.content[0]?.text).toContain("#compdef supacloud-admin");
    });
});
