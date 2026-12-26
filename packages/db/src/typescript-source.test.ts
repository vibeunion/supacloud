import { describe, expect, test } from "bun:test";
import {
  createSourceFile,
  peekSharedSyntaxApiForTesting,
  withSourceFile,
} from "./typescript-source";
import { printNode, transpileModule } from "./typescript";

describe("shared TypeScript syntax API pooling & closed-connection recovery", () => {
  test("reuses one tsgo API session across sequential and re-entrant AST calls, recovers on premature close, and disposes when idle", async () => {
    const first = await createSourceFile("a.ts", "export const alpha = 1;");
    const firstApi = peekSharedSyntaxApiForTesting();
    expect(firstApi).toBeDefined();

    // Sequential parse + print + transpile reuse the same warm session
    for (let i = 0; i < 20; i += 1) {
      const sf = await createSourceFile(`f-${i}.ts`, `export const v${i} = ${i};`);
      expect(sf.statements).toHaveLength(1);
    }
    expect(peekSharedSyntaxApiForTesting()).toBe(firstApi);

    // Re-entrant withSourceFile -> printNode works without deadlocking
    const printed = await withSourceFile("reentrant.ts", "export const nested = 42;", async (sf) => {
      return await printNode(sf.statements[0]!);
    });
    expect(printed).toContain("nested = 42");
    expect(peekSharedSyntaxApiForTesting()).toBe(firstApi);

    const transpiled = await transpileModule("export const typed: number = 7;", {});
    expect(transpiled.outputText).toContain("typed = 7");
    expect(peekSharedSyntaxApiForTesting()).toBe(firstApi);
    expect(await printNode(first.statements[0]!)).toContain("alpha = 1");

    // Simulate an external timeout / signal killing the underlying tsgo RPC transport
    await firstApi!.close();

    // Next call must transparently evict the closed session and succeed on a fresh API
    const recovered = await createSourceFile("recovered.ts", "export const ok = true;");
    expect(recovered.statements).toHaveLength(1);
    const secondApi = peekSharedSyntaxApiForTesting();
    expect(secondApi).toBeDefined();
    expect(secondApi).not.toBe(firstApi);

    // Visitor exceptions must not be retried twice
    let visits = 0;
    await expect(
      withSourceFile("once.ts", "export const x = 1;", () => {
        visits += 1;
        throw new Error("visitor failure");
      }),
    ).rejects.toThrow("visitor failure");
    expect(visits).toBe(1);

    // After the idle window expires, the pooled session auto-closes cleanly
    await Bun.sleep(350);
    expect(peekSharedSyntaxApiForTesting()).toBeUndefined();
  });
});
