import { stringEnum, withDescription } from "../schema";
import { registerTool, type ToolResult, type ToolSchema, type ToolServer } from "@supacloud/cli/tool-runtime";

const ADMIN_TOP_LEVEL_COMMANDS = [
    "login",
    "logout",
    "whoami",
    "status",
    "project",
    "platform",
    "gateway",
    "frontend",
    "ssh",
    "host",
    "completion",
] as const;

const HOST_ACTIONS = ["add", "list", "use", "remove"] as const;
const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;

export const adminCompletionToolSchema = {
    action: withDescription(stringEnum(["bash", "zsh", "fish"]), "Shell type (bash, zsh, or fish)"),
} satisfies ToolSchema;

function bashCompletionScript(): string {
    return `# bash completion for supacloud-admin
_supacloud_admin_completions() {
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
      COMPREPLY=( $(compgen -W "${ADMIN_TOP_LEVEL_COMMANDS.join(" ")}" -- "$cur") )
    fi
    return 0
  fi

  case "$cmd" in
    host)
      COMPREPLY=( $(compgen -W "${HOST_ACTIONS.join(" ")}" -- "$cur") )
      ;;
    completion)
      COMPREPLY=( $(compgen -W "${COMPLETION_SHELLS.join(" ")}" -- "$cur") )
      ;;
  esac
}
complete -F _supacloud_admin_completions supacloud-admin
`;
}

function zshCompletionScript(): string {
    return `#compdef supacloud-admin
_supacloud_admin() {
  local -a commands
  commands=(
${ADMIN_TOP_LEVEL_COMMANDS.map((cmd) => `    '${cmd}'`).join("\n")}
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
    host)
      _values 'action' ${HOST_ACTIONS.map((a) => `'${a}'`).join(" ")}
      ;;
    completion)
      _values 'shell' ${COMPLETION_SHELLS.map((s) => `'${s}'`).join(" ")}
      ;;
  esac
}
compdef _supacloud_admin supacloud-admin
`;
}

function fishCompletionScript(): string {
    const lines: string[] = [
        "# fish completion for supacloud-admin",
        "complete -c supacloud-admin -f",
        "complete -c supacloud-admin -s e -l env -x -d 'Select environment profile'",
        "complete -c supacloud-admin -l env-file -r -d 'Load explicit environment file'",
        "complete -c supacloud-admin -l confirm-production -x -d 'Confirm production target'",
    ];
    for (const cmd of ADMIN_TOP_LEVEL_COMMANDS) {
        lines.push(`complete -c supacloud-admin -n "__fish_use_subcommand" -a "${cmd}"`);
    }
    for (const action of HOST_ACTIONS) {
        lines.push(`complete -c supacloud-admin -n "__fish_seen_subcommand_from host" -a "${action}"`);
    }
    for (const shell of COMPLETION_SHELLS) {
        lines.push(`complete -c supacloud-admin -n "__fish_seen_subcommand_from completion" -a "${shell}"`);
    }
    return `${lines.join("\n")}\n`;
}

export function renderAdminShellCompletion(shell: "bash" | "zsh" | "fish"): string {
    switch (shell) {
        case "bash":
            return bashCompletionScript();
        case "zsh":
            return zshCompletionScript();
        case "fish":
            return fishCompletionScript();
    }
}

export function registerAdminCompletionTools(server: ToolServer): void {
    registerTool(
        server,
        "completion",
        "Generate shell completion script for supacloud-admin (bash, zsh, or fish).",
        adminCompletionToolSchema,
        async (args): Promise<ToolResult> => {
            const action = String(args.action ?? "") as "bash" | "zsh" | "fish";
            if (!["bash", "zsh", "fish"].includes(action)) {
                return {
                    isError: true,
                    content: [{ type: "text", text: "❌ Supported shells: bash, zsh, fish" }],
                };
            }
            return {
                content: [{ type: "text", text: renderAdminShellCompletion(action) }],
            };
        },
    );
}
