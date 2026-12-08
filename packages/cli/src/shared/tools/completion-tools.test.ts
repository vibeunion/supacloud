import { describe, expect, test } from "bun:test";
import { registerCompletionTools, renderShellCompletion } from "./completion-tools";

describe("shell completion generator", () => {
    test.each(["bash", "zsh", "fish"] as const)("generates valid %s completion script with core commands", (shell) => {
        const script = renderShellCompletion(shell);
        expect(script).toContain("supacloud");
        expect(script).toContain("login");
        expect(script).toContain("open");
        expect(script).toContain("logs");
        expect(script).toContain("follow");
        expect(script).toContain("secrets");
        expect(script).toContain("env");
        expect(script).toContain("completion");
        expect(script).toContain("confirm-production");
    });

    test("registers completion tool handler", async () => {
        let handler: ((args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>) | undefined;
        registerCompletionTools({
            tool(_name, _desc, _schema, cb) {
                handler = cb as typeof handler;
            },
        });
        expect(handler).toBeDefined();
        const res = await handler!({ action: "zsh" });
        expect(res.isError).not.toBe(true);
        expect(res.content[0]?.text).toContain("#compdef supacloud");
    });
});
