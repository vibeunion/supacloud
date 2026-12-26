# supacloud (`supacloudctl`)

Unified workstation CLI package that installs both `@supacloud/cli` (project developer CLI) and `@supacloud/admin` (platform operator CLI) behind the single local `supacloudctl` dispatcher.

See the [Unified CLI & MCP Reference](../../docs/cli-guide.md) and [Platform Installation & Operations](../../docs/platform-operations.md).

## Command Routing

```text
supacloudctl cli <args...>    -> @supacloud/cli    (project-scoped dev, app, db, deploy, functions, frontend, mcp)
supacloudctl admin <args...>  -> @supacloud/admin  (operator bootstrap, gateway, platform settings, backups, upgrades, ssh)
```

> **Binary Naming Boundary**: On managed Linux hosts, `/usr/local/bin/supacloud` is reserved for the compiled Rust `supacloud-platformd` multicall server executable. This npm package therefore exposes `supacloudctl` exclusively so installing the workstation umbrella package never shadows the host daemon binary.

## Installation & Usage

```bash
npm install -g supacloud

# Developer project workflow
supacloudctl cli status
supacloudctl cli app verify --changed

# Operator platform workflow
supacloudctl admin status
supacloudctl admin platform effective_settings
```

If you only need project-scoped developer commands on a workstation or CI runner, install `@supacloud/cli` directly (`npm install -g @supacloud/cli`, which provides `supacloud` on workstations without `supacloud-platformd`).
