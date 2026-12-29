import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertZeroEvalBundledFunction } from "./bundle-function.ts";

function transpileFunctionSourceIfNeeded(filePath: string, rawSource: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") {
    return new Bun.Transpiler({ loader: "ts" }).transformSync(rawSource);
  }
  if (ext === ".tsx") {
    return new Bun.Transpiler({ loader: "tsx" }).transformSync(rawSource);
  }
  if (ext === ".jsx") {
    return new Bun.Transpiler({ loader: "jsx" }).transformSync(rawSource);
  }
  return rawSource;
}

export async function verifyStandaloneFunctionSourceZeroEval(
  filePath: string,
  rawSource: string,
): Promise<void> {
  const jsCode = transpileFunctionSourceIfNeeded(filePath, rawSource);
  await assertZeroEvalBundledFunction(jsCode);
}

export async function verifyStandaloneFunctionEntrypointZeroEval(
  filePath: string,
): Promise<void> {
  const rawSource = await readFile(filePath, "utf8");
  await verifyStandaloneFunctionSourceZeroEval(filePath, rawSource);
}
