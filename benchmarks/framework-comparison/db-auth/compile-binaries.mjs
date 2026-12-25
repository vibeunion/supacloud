import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bundleStage1AotArtifact,
  compileDerivedDeliveryBinary,
  compileStandaloneBunBinary,
} from "../../../packages/compiler/dist/index.js";

const dbAuthDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(dbAuthDir, "..");
const standaloneEntry = resolve(dbAuthDir, "standalone-native.ts");

const buildDir = process.argv[2];
if (!buildDir) {
  throw new Error("Usage: bun db-auth/compile-binaries.mjs <buildDir>");
}

const stage1Dir = resolve(buildDir, "stage1-bundle");
const supacloudStage2AotBin = resolve(buildDir, "supacloud-db-auth-stage2-aot");
const supacloudBytecodeBin = resolve(buildDir, "supacloud-db-auth-bytecode");

const stage1 = await bundleStage1AotArtifact({
  entrypoint: standaloneEntry,
  outdir: stage1Dir,
  cwd: benchRoot,
  pureAot: true,
});
if (!stage1.aotTsPath || !stage1.aotTsSha256) {
  throw new Error("Expected Stage-1 index.aot.ts to be emitted for db-auth/standalone-native.ts");
}

const [stage2Aot, bytecodeBin] = await Promise.all([
  compileDerivedDeliveryBinary({
    bundlePath: stage1.aotTsPath,
    expectedSha256: stage1.aotTsSha256,
    outfile: supacloudStage2AotBin,
    mode: "aot",
    pureAot: true,
  }),
  compileStandaloneBunBinary({
    entrypoint: standaloneEntry,
    outfile: supacloudBytecodeBin,
    cwd: benchRoot,
    mode: "bytecode",
    pureAot: true,
    verifyZeroEval: true,
  }),
]);

console.log(JSON.stringify({
  stage1AotTsBytes: stage1.aotTsBytes,
  stage2AotBytes: stage2Aot.bytes,
  bytecodeBytes: bytecodeBin.bytes,
}));
