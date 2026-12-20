import { createBunNativeApplication } from "@supacloud/elysia/bun-native";
import { createCompiledModules } from "./generated/application.ts";

const HOST = "127.0.0.1";
const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (key && value) args.set(key, value);
}

const port = Number(args.get("--port"));
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("Usage: standalone-native --port <port>");
}

const app = createBunNativeApplication({
  modules: createCompiledModules(),
  requireStaticValidators: true,
});
const server = app.start({ hostname: HOST, port });

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await server.stop(true);
  } finally {
    process.exit(0);
  }
}

process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });

console.log(JSON.stringify({
  event: "ready",
  adapter: "supacloud-bun-native-compiled",
  runtime: `bun ${Bun.version} (--compile --bytecode --trim)`,
  packageVersions: {
    supacloudCore: process.env["SUPACLOUD_CORE_VERSION"] ?? "workspace",
  },
}));
