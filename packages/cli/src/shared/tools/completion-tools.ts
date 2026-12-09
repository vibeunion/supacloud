import { Type } from "typebox";
import { stringEnum, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import { registerTool, type ToolResult, type ToolServer } from "../tool-server";

const TOP_LEVEL_COMMANDS = [
    "login",
    "logout",
    "whoami",
    "link",
    "open",
    "init",
    "status",
    "deploy",
    "logs",
    "tail",
    "env",
    "secrets",
    "secret",
    "project",
    "database",
    "auth",
    "oauth_clients",
    "storage",
    "edge_functions",
    "scheduled_functions",
    "mutations",
    "release",
    "frontend",
    "gateway",
    "branch",
    "queue",
    "app",
    "db",
    "dev",
    "lite",
    "supabase",
    "config",
    "onboard",
    "pipeline",
    "workspace",
    "mcp",
    "ai",
    "completion",
] as const;

const ENV_ACTIONS = ["list", "check", "sync", "pull", "use", "migrate"] as const;
const SECRETS_ACTIONS = ["list", "put", "bulk", "upsert", "delete"] as const;
const COMPLETION_ACTIONS = ["bash", "zsh", "fish"] as const;
const OPEN_SECTIONS = ["overview", "sql", "tables", "database", "auth", "storage", "functions", "logs", "hosting", "settings", "tasks"] as const;

export const completionToolSchema: ToolSchema = {
    action: withDescription(stringEnum(["bash", "zsh", "fish"]), "Shell type (bash, zsh, or fish)"),
};

function bashCompletionScript(): string {
    return `# bash completion for supacloud
_supacloud_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  case "$prev" in
    -e|--env|--env-file|--confirm-production)
      return 0
      ;;
  esac

  if [[ "$COMP_CWORD" -eq 1 ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "-e --env --env-file --confirm-production --help --version" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "${TOP_LEVEL_COMMANDS.join(" ")}" -- "$cur") )
    fi
    return 0
  fi

  case "$cmd" in
    env)
      COMPREPLY=( $(compgen -W "${ENV_ACTIONS.join(" ")}" -- "$cur") )
      ;;
    secrets)
      COMPREPLY=( $(compgen -W "${SECRETS_ACTIONS.join(" ")}" -- "$cur") )
      ;;
    completion)
      COMPREPLY=( $(compgen -W "${COMPLETION_ACTIONS.join(" ")}" -- "$cur") )
      ;;
    open)
      COMPREPLY=( $(compgen -W "${OPEN_SECTIONS.join(" ")}" -- "$cur") )
      ;;
    logs)
      COMPREPLY=( $(compgen -W "--ref --type --limit --follow -f -n --interval" -- "$cur") )
      ;;
  esac
}
complete -F _supacloud_completions supacloud
`;
}

function zshCompletionScript(): string {
    return `#compdef supacloud
_supacloud() {
  local -a commands
  commands=(
${TOP_LEVEL_COMMANDS.map((cmd) => `    '${cmd}'`).join("\n")}
  )

  if (( CURRENT == 2 )); then
    if [[ "$words[2]" == -* ]]; then
      _values 'global flags' '-e' '--env' '--env-file' '--confirm-production' '--help' '--version'
    else
      _describe 'command' commands
    fi
    return
  fi

  case "$words[2]" in
    env)
      _values 'action' ${ENV_ACTIONS.map((a) => `'${a}'`).join(" ")}
      ;;
    secrets)
      _values 'action' ${SECRETS_ACTIONS.map((a) => `'${a}'`).join(" ")}
      ;;
    completion)
      _values 'shell' ${COMPLETION_ACTIONS.map((a) => `'${a}'`).join(" ")}
      ;;
    open)
      _values 'section' ${OPEN_SECTIONS.map((s) => `'${s}'`).join(" ")}
      ;;
    logs)
      _values 'flags' '--ref' '--type' '--limit' '--follow' '-f' '-n' '--interval'
      ;;
  esac
}
compdef _supacloud supacloud
`;
}

function fishCompletionScript(): string {
    const lines: string[] = [
        "# fish completion for supacloud",
        "complete -c supacloud -f",
        "complete -c supacloud -s e -l env -x -d 'Select environment profile'",
        "complete -c supacloud -l env-file -r -d 'Load explicit environment file'",
        "complete -c supacloud -l confirm-production -x -d 'Confirm production project ref'",
    ];
    for (const cmd of TOP_LEVEL_COMMANDS) {
        lines.push(`complete -c supacloud -n "__fish_use_subcommand" -a "${cmd}"`);
    }
    for (const action of ENV_ACTIONS) {
        lines.push(`complete -c supacloud -n "__fish_seen_subcommand_from env" -a "${action}"`);
    }
    for (const action of SECRETS_ACTIONS) {
        lines.push(`complete -c supacloud -n "__fish_seen_subcommand_from secrets" -a "${action}"`);
    }
    for (const shell of COMPLETION_ACTIONS) {
        lines.push(`complete -c supacloud -n "__fish_seen_subcommand_from completion" -a "${shell}"`);
    }
    for (const section of OPEN_SECTIONS) {
        lines.push(`complete -c supacloud -n "__fish_seen_subcommand_from open" -a "${section}"`);
    }
    lines.push('complete -c supacloud -n "__fish_seen_subcommand_from logs" -s f -s n -l ref -l type -l limit -l follow -l interval');
    return `${lines.join("\n")}\n`;
}

export function renderShellCompletion(shell: "bash" | "zsh" | "fish"): string {
    switch (shell) {
        case "bash":
            return bashCompletionScript();
        case "zsh":
            return zshCompletionScript();
        case "fish":
            return fishCompletionScript();
    }
}

export function registerCompletionTools(server: ToolServer): void {
    registerTool(
        server,
        "completion",
        "Generate shell completion script for bash, zsh, or fish (local-only).",
        completionToolSchema,
        async (args): Promise<ToolResult> => {
            const action = String(args.action ?? "") as "bash" | "zsh" | "fish";
            if (!["bash", "zsh", "fish"].includes(action)) {
                return {
                    isError: true,
                    content: [{ type: "text", text: "❌ Supported shells: bash, zsh, fish" }],
                };
            }
            return {
                content: [{ type: "text", text: renderShellCompletion(action) }],
            };
        },
    );
}
