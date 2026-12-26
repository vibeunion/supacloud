import { resolve } from "node:path";

export type AgentAdapterName = "claude" | "codex" | "gemini" | "agy" | "omp" | "custom";

export interface StagePromptContext {
  readonly stage: string;
  readonly objective: string;
  readonly root: string;
  readonly frontend: string;
  readonly round: number;
  readonly lastError?: string;
}

export interface AdapterCommandSpec {
  readonly bin: string;
  readonly args: readonly string[];
  readonly shellCmd?: string;
}

const EXTENDED_STAGE_GUIDANCE: Readonly<Record<string, string>> = {
  stage01_starter_init: "Initialize project with `governance: \"starter\"` via `app init` and define the initial `Order` ZModel.",
  stage02_first_slice: "Generate `Order` slice (`app generate --kind slice`); rely on `DecoratedModelCommand` and starter `simpleReads` (`effect: false`) without duplicating decorator metadata.",
  stage03_day2_schema_diff: "Evolve `zenstack/schema.zmodel` additively and run `app schema-diff --write` (also syncing `SAMPLE_DEFAULTS` in slice tests).",
  stage04_rls_isolation: "Verify cross-tenant PostgreSQL RLS isolation against embedded Lite HTTP host routes.",
  stage05_cross_table_tx: "Add `OrderItem` slice and cross-model atomic `tx-command` (`checkout`) rather than writing across feature boundaries.",
  stage06_storage_callback: "Keep storage callback providers inside the owning feature module; never leak DB/network IO into `src/shared/` (`SC4204`).",
  stage07_second_feature_import: "Add `Invoice` feature module cleanly and cross-reference other features only via explicit exported ports/contracts.",
  stage08_async_job_slice: "Scaffold async background worker via `app generate --kind job-slice` and compile cleanly.",
  stage09_dead_command_prune: "Remove any unregistered/unbound `@Command` classes surfaced by `SC4222` (`app doctor` / `app fix`).",
  stage10_upgrade_standard_governance: "Upgrade `supacloud.config.ts` from `governance: \"starter\"` to `governance: \"standard\"` and keep `app check` clean.",
  stage11_default_aspects_and_skip: "Configure built-in/custom `defaultAspects` (`@supacloud/app/aspects`) and explicit audited `skipAspects` (`{ name, reason }`); inspect via `app explain --aspects`.",
  stage12_hosted_preflight_and_ratchet: "Pass `hosted-compat-preflight`, `SC4207`–`SC4209` architecture boundaries, `SC4214`/`SC4215` client-ZModel RLS/PII safety, Git governance ratchet (`SC4230`–`SC4233`), and strict `tsc --noEmit`.",
};

/**
 * Generates an actionable, constraint-guarded stage prompt telling an external
 * coding agent which SupaCloud MCP/CLI tools to invoke and which invariants apply.
 */
export function buildStageAgentPrompt(ctx: StagePromptContext): string {
  const stageHint = EXTENDED_STAGE_GUIDANCE[ctx.stage];
  const sections: string[] = [
    `# SupaCloud Vibecoding Benchmark Stage: ${ctx.stage}`,
    `Workspace Root: ${ctx.root}`,
    `Target Frontend Framework: ${ctx.frontend}`,
    `Attempt Round: ${ctx.round}`,
    "",
    "## Stage Objective",
    ctx.objective,
    ...(stageHint ? ["", "## Stage Guidance", `- ${stageHint}`] : []),
    "",
    "## Mandatory Platform Constraints",
    "- Prefer native SupaCloud CLI (`supacloud app ...` / `supacloud mcp`) and MCP tools (`app_generate_slice`, `app_generate_tx_command`, `app_schema_diff`, `app_heal`, `hosted_smoke_check`, `app_graduate`, `preview_check`, `preview_snapshot`) instead of hand-writing boilerplate.",
    "- Keep TypeBox contracts, ZenStack ZModel RLS policies (`@@allow`), and Effects cleanly separated by feature under `src/features/<name>/`; never cross-import internal feature files (`SC4208`) or skip `@Command` on mutation routes (`SC4209`).",
    "- NEVER expose `SUPABASE_SERVICE_ROLE_KEY`, read ZModel tables lacking `@@allow(\"read\")`, directly mutate Command-governed tables from browser code (`SC4214`), or `.select(\"*\")` sensitive/PII columns (`SC4215`).",
    "- Do NOT weaken governance checks (`requirePersistentAdapters`, permission checks, idempotency, transaction boundaries) or introduce `any` / `@ts-ignore`.",
    "",
    "## Empirical Done Check",
    "- Prove empirically that the slice works before finishing: run `supacloud app compile`, `supacloud app heal --write`, `supacloud lite complete --project_dir . --module_file supabase/db/modules.ts --format json` (confirming `completion.done: true` whenever schema or RLS changed), and focused tests, checking actual command outputs rather than assuming compilation implies runtime correctness.",
  ];

  if (ctx.lastError?.trim()) {
    sections.push(
      "",
      "## Previous Attempt Failure (Fix Root Cause First)",
      "- Trace the failure below to its root cause in ZModel policies, TypeBox contracts, or `@Module` wiring. Do NOT leave temporary workaround patches or comments that later stages would copy.",
      ctx.lastError.trim(),
    );
  }

  return `${sections.join("\n")}\n`;
}

/**
 * Maps an adapter name (`claude`, `codex`, `gemini`, `agy`, `custom`) into a concrete
 * non-interactive command invocation ready to execute in the target workspace.
 */
export function resolveAdapterCommand(
  adapter: AgentAdapterName,
  prompt: string,
  customCmd?: string,
): AdapterCommandSpec {
  switch (adapter) {
    case "claude":
      return {
        bin: "claude",
        args: ["-p", prompt, "--permission-mode", "bypassPermissions"],
      };
    case "codex":
      return {
        bin: "codex",
        args: ["exec", "--full-auto", prompt],
      };
    case "gemini":
      return {
        bin: "gemini",
        args: ["-p", prompt, "-y"],
      };
    case "agy":
      return {
        bin: "agy",
        args: ["--prompt", prompt],
      };
    case "omp":
      return {
        bin: "omp",
        args: ["-p", "--no-session", prompt],
      };
    case "custom": {
      const cmd = customCmd?.trim();
      if (!cmd) {
        throw new Error("--adapter custom requires --cmd '<shell command>'");
      }
      return {
        bin: "sh",
        args: ["-lc", cmd],
        shellCmd: cmd,
      };
    }
  }
}

interface CliDriverArgs {
  readonly adapter: AgentAdapterName;
  readonly customCmd?: string;
  readonly dryRunPrompt: boolean;
  readonly stage?: string;
  readonly objective?: string;
  readonly root?: string;
  readonly frontend?: string;
  readonly round?: number;
  readonly lastError?: string;
}

function parseDriverArgs(argv: readonly string[]): CliDriverArgs {
  let adapter: AgentAdapterName = "codex";
  let customCmd: string | undefined;
  let dryRunPrompt = false;
  let stage: string | undefined;
  let objective: string | undefined;
  let root: string | undefined;
  let frontend: string | undefined;
  let round: number | undefined;
  let lastError: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--adapter") {
      const raw = (argv[i + 1] ?? "").trim().toLowerCase();
      if (raw === "claude" || raw === "codex" || raw === "gemini" || raw === "agy" || raw === "omp" || raw === "custom") {
        adapter = raw;
        i += 1;
      } else {
        throw new Error(`Invalid --adapter value: ${JSON.stringify(argv[i + 1])}`);
      }
    } else if (arg === "--cmd") {
      customCmd = argv[i + 1];
      i += 1;
    } else if (arg === "--dry-run-prompt") {
      dryRunPrompt = true;
    } else if (arg === "--stage") {
      stage = argv[i + 1];
      i += 1;
    } else if (arg === "--objective") {
      objective = argv[i + 1];
      i += 1;
    } else if (arg === "--root") {
      root = argv[i + 1];
      i += 1;
    } else if (arg === "--frontend") {
      frontend = argv[i + 1];
      i += 1;
    } else if (arg === "--round") {
      const n = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isFinite(n) && n >= 0) round = n;
      i += 1;
    } else if (arg === "--last-error") {
      lastError = argv[i + 1];
      i += 1;
    }
  }

  return {
    adapter,
    ...(customCmd ? { customCmd } : {}),
    dryRunPrompt,
    ...(stage ? { stage } : {}),
    ...(objective ? { objective } : {}),
    ...(root ? { root } : {}),
    ...(frontend ? { frontend } : {}),
    ...(round !== undefined ? { round } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

async function readStdinBrief(): Promise<Partial<{
  stage: string;
  objective: string;
  root: string;
  frontend: string;
  attempt: number;
  previousFailure: string | null;
}>> {
  if (process.stdin.isTTY) return {};
  try {
    const raw = (await new Response(Bun.stdin.stream()).text()).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, never>;
    }
  } catch {
    // ignore non-JSON stdin
  }
  return {};
}

if (import.meta.main) {
  const args = parseDriverArgs(process.argv.slice(2));
  const stdinBrief = await readStdinBrief();
  const envRound = process.env["SUPACLOUD_EVAL_ROUND"];
  const envAttempt = process.env["SUPACLOUD_EVAL_ATTEMPT"];
  const roundRaw = args.round
    ?? (envRound ? Number.parseInt(envRound, 10) : undefined)
    ?? (envAttempt ? Number.parseInt(envAttempt, 10) : undefined)
    ?? stdinBrief.attempt
    ?? 0;

  const resolvedLastError = (
    args.lastError
    ?? process.env["SUPACLOUD_EVAL_LAST_ERROR"]
    ?? stdinBrief.previousFailure
    ?? ""
  ).trim();

  const context: StagePromptContext = {
    stage: args.stage || process.env["SUPACLOUD_EVAL_STAGE"] || stdinBrief.stage || "day0_init_and_first_slice",
    objective: args.objective || process.env["SUPACLOUD_EVAL_OBJECTIVE"] || stdinBrief.objective || "Complete the requested SupaCloud full-stack stage.",
    root: resolve(args.root || process.env["SUPACLOUD_EVAL_ROOT"] || stdinBrief.root || process.cwd()),
    frontend: args.frontend || process.env["SUPACLOUD_EVAL_FRONTEND"] || stdinBrief.frontend || "react",
    round: Number.isFinite(roundRaw) ? roundRaw : 0,
    ...(resolvedLastError ? { lastError: resolvedLastError } : {}),
  };

  const prompt = buildStageAgentPrompt(context);
  const command = resolveAdapterCommand(args.adapter, prompt, args.customCmd);

  if (args.dryRunPrompt) {
    console.log(JSON.stringify({ adapter: args.adapter, command, prompt, context }, null, 2));
    process.exit(0);
  }

  const proc = Bun.spawn([command.bin, ...command.args], {
    cwd: context.root,
    env: {
      ...process.env,
      SUPACLOUD_AGENT_PROMPT: prompt,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  process.exit(exitCode);
}
