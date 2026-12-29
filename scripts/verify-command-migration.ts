import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const connection = process.env["SUPACLOUD_COMMAND_TEST_URL"];
if (!connection) throw new Error("SUPACLOUD_COMMAND_TEST_URL is required; native acceptance must not silently skip");
const url = new URL(connection);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/supacloud_commands_test") {
  throw new Error("Use the isolated local supacloud_commands_test database");
}

const logDir = resolve(root, "output/command-migration");
await mkdir(logDir, { recursive: true });
let step = 0;
async function run(cwd: string, args: string[], executable = process.execPath) {
  console.log(`\n${cwd}: ${args.join(" ")}`);
  const child = Bun.spawn([executable, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [status, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  const output = `${stdout}\n${stderr}`;
  await Bun.write(resolve(logDir, `${String(++step).padStart(2, "0")}.log`), output);
  // Successful steps stay compact; failures must retain their assertion and stack
  // in Actions logs, not only in a runner-local file that disappears after the job.
  console.log(status === 0 ? output.trim().split("\n").slice(-8).join("\n") : output.trim());
  if (status !== 0) throw new Error(`Command migration gate failed in ${cwd}: ${args.join(" ")}`);
}

await run(root, ["scripts/prepare-command-test-database.ts"]);
await run(resolve(root, "packages/delivery"), ["install", "--frozen-lockfile"]);
await run(resolve(root, "packages/query"), ["install", "--frozen-lockfile"]);
await run(resolve(root, "packages/query"), ["run", "build"]);
// Compiler acceptance imports the VS Code extension source, which now uses vscode-jsonrpc.
await run(resolve(root, "packages/vscode-extension"), ["install", "--frozen-lockfile"]);
for (const name of ["contracts", "commands", "compiler", "db", "db-zenstack", "model-tooling", "app", "app-svelte", "supacloud-js", "host"]) {
  const cwd = resolve(root, "packages", name);
  // db tests import the CLI source; install it after the compiler build so its
  // file dependency carries the generated declarations and typebox resolution.
  if (name === "db") {
    await run(resolve(root, "packages/cli"), ["install", "--force", "--ignore-scripts", "--frozen-lockfile"]);
    // The ReBAC integration test executes against the @supacloud/testing PGlite micro-harness.
    await run(resolve(root, "packages/testing"), ["install", "--force", "--ignore-scripts", "--frozen-lockfile"]);
    // The policy-RLS integration test imports the required adapter source.
    const adapter = resolve(root, "packages/db-zenstack");
    await run(adapter, ["install", "--force", "--ignore-scripts", "--frozen-lockfile"]);
    await run(adapter, ["run", "build"]);
  }
  // Bun copies file dependencies; refresh them after upstream builds.
  await run(cwd, ["install", "--force", "--ignore-scripts", "--frozen-lockfile"]);
  await run(cwd, ["run", "typecheck"]);
  await run(cwd, ["run", "typecheck:test"]);
  if (name === "db" || name === "supacloud-js") await run(cwd, ["-p", "tsconfig.commands.json"], resolve(cwd, "node_modules/.bin/tsc"));
  // supacloud-js asserts its built export map; the adapter test packs the built
  // package CLI. Both need dist before tests; other packages stay source-first.
  if (name === "supacloud-js" || name === "db-zenstack" || name === "model-tooling") await run(cwd, ["run", "build"]);
  await run(cwd, name === "compiler" ? ["test", "--parallel=3", "--timeout=10000", "--isolate"] : ["test"]);
  if (name !== "supacloud-js") await run(cwd, ["run", "build"]);
  if (name === "supacloud-js") await run(cwd, ["run", "typecheck:consumer"]);
}
await run(root, ["run", "check:boundaries"]);
const node = Bun.which("node");
if (!node) throw new Error("Node.js is required for release script tests");
await run(root, ["--test", ".github/scripts/prepare-command-package.test.mjs", ".github/scripts/ai-review-merge.test.mjs"], node);
await run(root, ["check", "--no-script", "-p", "scripts/tsconfig.commands.json"]);
console.log("\nCommand migration package/native gates passed. Run the Svelte browser acceptance separately.");
