import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolve the single-file SupaCloud Standalone binary without legacy npm package wrappers. */
export function resolveLiteCommand(workdir: string, environment: NodeJS.ProcessEnv = process.env): string[] {
    const explicitStandalone = environment.SUPACLOUD_STANDALONE_BIN?.trim();
    if (explicitStandalone) {
        if (explicitStandalone.includes("\0")) throw new Error("Invalid SUPACLOUD_STANDALONE_BIN");
        return [explicitStandalone];
    }
    const explicitBinary = environment.SUPACLOUD_LITE_CLI_BIN?.trim();
    if (explicitBinary) {
        if (explicitBinary.includes("\0")) throw new Error("Invalid SUPACLOUD_LITE_CLI_BIN");
        return [explicitBinary];
    }
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(currentDir, "../../../../..");
    const relativeWorkdir = relative(repoRoot, resolve(workdir));
    const workdirInRepo = relativeWorkdir === "" || (!relativeWorkdir.startsWith("..") && !isAbsolute(relativeWorkdir));
    if (workdirInRepo) {
        const exeSuffix = process.platform === "win32" ? ".exe" : "";
        for (const candidate of [
            join(repoRoot, "crates", "target", "release", `supacloud-standalone${exeSuffix}`),
            join(repoRoot, "target", "release", `supacloud-standalone${exeSuffix}`),
            join(repoRoot, "crates", "target", "debug", `supacloud-standalone${exeSuffix}`),
            join(repoRoot, "target", "debug", `supacloud-standalone${exeSuffix}`),
        ]) {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
                return [candidate];
            }
        }
    }
    return ["supacloud-standalone"];
}
