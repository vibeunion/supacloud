//! Bridge delegating `supacloud app *` and TS Edge Function bundling to project-local
//! `@supacloud/compiler` (`supacloud-compiler`), handling remote app lifecycle directly in Rust,
//! and providing zero-Node native fallbacks for `app init`, `app generate`, and `app graduate`.

use crate::control_plane::{outcome_to_result, require_project_ref, ControlPlaneHttp};
use crate::jsonc_context::{
    encode_path_segment, enforce_project_write_policy, find_flag_value, parse_json_payload_arg,
    GlobalCliFlags, LinkedProjectContext,
};
use crate::toolchain::{build_graduation_plan, scaffold_pgmq_job_slice, scaffold_vertical_slice};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCompiler {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
    pub entrypoint: PathBuf,
}

fn find_executable_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            for ext in ["cmd", "exe", "bat"] {
                let win_cand = dir.join(format!("{name}.{ext}"));
                if win_cand.is_file() {
                    return Some(win_cand);
                }
            }
        }
    }
    None
}

fn find_js_runtime(prefer_bun: bool) -> Option<PathBuf> {
    if prefer_bun {
        if let Ok(explicit) = std::env::var("SUPACLOUD_BUN_BIN") {
            let p = PathBuf::from(explicit.trim());
            if p.is_file() {
                return Some(p);
            }
        }
        if let Some(bun) = find_executable_on_path("bun") {
            return Some(bun);
        }
    }
    if let Some(node) = find_executable_on_path("node") {
        return Some(node);
    }
    if !prefer_bun {
        if let Some(bun) = find_executable_on_path("bun") {
            return Some(bun);
        }
    }
    None
}

fn wrap_entrypoint(entrypoint: PathBuf) -> Result<ResolvedCompiler, String> {
    let ext = entrypoint
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "ts" {
        let bun = find_js_runtime(true).filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.contains("bun"))
                .unwrap_or(false)
        });
        let Some(runner) = bun else {
            return Err(format!(
                "TypeScript entrypoint '{}' requires 'bun' on PATH",
                entrypoint.display()
            ));
        };
        return Ok(ResolvedCompiler {
            program: runner,
            prefix_args: vec![entrypoint.to_string_lossy().into_owned()],
            entrypoint,
        });
    }
    if ext == "js" || ext == "mjs" {
        let Some(runner) = find_js_runtime(true) else {
            return Err(format!(
                "JavaScript compiler entrypoint '{}' requires 'bun' or 'node' on PATH",
                entrypoint.display()
            ));
        };
        return Ok(ResolvedCompiler {
            program: runner,
            prefix_args: vec![entrypoint.to_string_lossy().into_owned()],
            entrypoint,
        });
    }
    Ok(ResolvedCompiler {
        program: entrypoint.clone(),
        prefix_args: Vec::new(),
        entrypoint,
    })
}

/// Resolves project-local or workspace `@supacloud/compiler` binary deterministically,
/// eliminating version skew between a global CLI install and project `devDependencies`.
pub fn resolve_supacloud_compiler(project_root: &Path) -> Result<ResolvedCompiler, String> {
    if let Ok(explicit) = std::env::var("SUPACLOUD_COMPILER_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return wrap_entrypoint(p);
        }
    }

    let start = fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let mut cur = start.as_path();
    loop {
        for rel in [
            "node_modules/.bin/supacloud-compiler",
            "node_modules/@supacloud/compiler/dist/cli.js",
            "packages/compiler/dist/cli.js",
            "packages/compiler/src/cli.ts",
        ] {
            let cand = cur.join(rel);
            if cand.is_file() {
                return wrap_entrypoint(cand);
            }
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent;
    }

    if let Some(bin) = find_executable_on_path("supacloud-compiler") {
        return wrap_entrypoint(bin);
    }

    Err(
        "Could not locate @supacloud/compiler (`supacloud-compiler`). Install it in your project devDependencies or set SUPACLOUD_COMPILER_BIN."
            .to_owned(),
    )
}

pub fn resolve_legacy_ts_cli(project_root: &Path) -> Option<ResolvedCompiler> {
    // Hard loop-breaker: never bounce back into @supacloud/cli if we were already spawned
    // from @supacloud/cli or if legacy delegation was explicitly suppressed.
    if std::env::var("SUPACLOUD_FROM_TS_CLI")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true"))
        || std::env::var("SUPACLOUD_NO_LEGACY_TS_CLI")
            .ok()
            .is_some_and(|v| matches!(v.trim(), "1" | "true"))
    {
        return None;
    }
    if let Ok(explicit) = std::env::var("SUPACLOUD_TS_CLI_ENTRY") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return wrap_entrypoint(p).ok();
        }
    }
    let start = fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let mut cur = start.as_path();
    loop {
        for rel in [
            "node_modules/@supacloud/cli/dist/index.js",
            "packages/cli/dist/index.js",
            "packages/cli/src/index.ts",
        ] {
            let cand = cur.join(rel);
            if cand.is_file() {
                if let Ok(resolved) = wrap_entrypoint(cand) {
                    return Some(resolved);
                }
            }
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent;
    }
    None
}

fn spawn_compiler_inherit(
    compiler: &ResolvedCompiler,
    args: &[String],
    cwd: &Path,
) -> Result<i32, String> {
    let status = Command::new(&compiler.program)
        .args(&compiler.prefix_args)
        .args(args)
        .current_dir(cwd)
        .env("SUPACLOUD_FORCE_LEGACY", "true")
        .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
        .env("SUPACLOUD_FROM_TS_CLI", "1")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| format!("failed to launch supacloud-compiler: {e}"))?;
    Ok(status.code().unwrap_or(1))
}

pub fn bundle_edge_function_via_compiler(
    project_root: &Path,
    entrypoint: &Path,
    out_file: &Path,
) -> Result<Value, String> {
    let compiler = resolve_supacloud_compiler(project_root)?;
    let args = vec![
        "bundle-edge".to_owned(),
        entrypoint.to_string_lossy().into_owned(),
        "--out".to_owned(),
        out_file.to_string_lossy().into_owned(),
        "--verify-zero-eval".to_owned(),
        "--json".to_owned(),
    ];
    let output = Command::new(&compiler.program)
        .args(&compiler.prefix_args)
        .args(&args)
        .current_dir(project_root)
        .env("SUPACLOUD_FORCE_LEGACY", "true")
        .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
        .env("SUPACLOUD_FROM_TS_CLI", "1")
        .output()
        .map_err(|e| format!("failed to invoke supacloud-compiler bundle-edge: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(format!(
            "bundle-edge failed: {}{}",
            stderr.trim(),
            if stderr.trim().is_empty() {
                stdout.trim()
            } else {
                ""
            }
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(serde_json::from_str(&stdout)
        .unwrap_or_else(|_| json!({ "ok": true, "raw": stdout.trim() })))
}

fn is_direct_compiler_action(action: &str) -> bool {
    matches!(
        action,
        "compile"
            | "check"
            | "diagnostics"
            | "dev"
            | "graph"
            | "health-graph"
            | "explain"
            | "context"
            | "aot"
            | "explain-aot"
            | "aspects"
            | "lens"
            | "semantic-diff"
            | "preview-fix"
            | "dev-context"
            | "environment-bindings"
            | "release-evidence"
            | "doctor"
            | "migrate"
            | "migration-assess"
            | "plan"
            | "build"
            | "build-delivery"
            | "derive-binary"
            | "bundle-edge"
            | "openapi-export"
            | "openapi-diff"
            | "graphql-schema"
            | "graphql"
            | "database-contracts"
            | "client-sdk"
            | "lsp"
            | "content-mapper"
    )
}

fn is_remote_app_action(action: &str) -> bool {
    matches!(
        action,
        "status"
            | "evidence"
            | "history"
            | "logs"
            | "deploy-plan"
            | "diff"
            | "configure"
            | "upload"
            | "deploy"
            | "rollback"
            | "rollback-plan"
            | "reconcile"
            | "retire"
            | "preview-plan"
            | "preview"
            | "preview-create"
            | "previews"
            | "preview-list"
            | "preview-status"
            | "preview-reconcile"
            | "preview-cleanup"
            | "preview-pr"
            | "promote-plan"
            | "promote"
            | "promote-status"
            | "promote-reconcile"
            | "transfer-plan"
            | "transfer"
    )
}

fn normalize_compiler_args(action: &str, rest: &[String]) -> Vec<String> {
    let mapped_action = if action == "build" {
        "build-delivery"
    } else {
        action
    };
    let mut target_arg: Option<String> = None;
    let mut normalized = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let cur = rest[i].as_str();
        if cur == "--format=json" {
            normalized.push("--json".to_owned());
        } else if cur == "--format" {
            if let Some(val) = rest.get(i + 1) {
                if val == "json" {
                    normalized.push("--json".to_owned());
                }
                i += 2;
                continue;
            }
        } else if matches!(action, "explain" | "context") && cur == "--target" {
            if let Some(val) = rest.get(i + 1) {
                target_arg = Some(val.clone());
                i += 2;
                continue;
            }
        } else if matches!(action, "explain" | "context") && cur.starts_with("--target=") {
            target_arg = cur.strip_prefix("--target=").map(str::to_owned);
        } else {
            normalized.push(cur.to_owned());
        }
        i += 1;
    }

    let mut out = Vec::with_capacity(normalized.len() + 2);
    if action == "context"
        && target_arg.is_none()
        && normalized
            .first()
            .map(|s| s.starts_with('-'))
            .unwrap_or(true)
    {
        out.push("dev-context".to_owned());
    } else {
        out.push(mapped_action.to_owned());
    }
    if let Some(t) = target_arg {
        out.push(t);
    }
    out.extend(normalized);
    out
}

pub fn scaffold_minimal_app_native(root: &Path, name: &str) -> Result<Value, String> {
    fs::create_dir_all(root.join("src/features/health")).map_err(|e| e.to_string())?;
    fs::create_dir_all(root.join("src/shared")).map_err(|e| e.to_string())?;
    fs::create_dir_all(root.join("generated")).map_err(|e| e.to_string())?;
    fs::create_dir_all(root.join(".supacloud")).map_err(|e| e.to_string())?;

    let app_name_literal = serde_json::to_string(name).unwrap_or_else(|_| "\"my-app\"".to_owned());
    let files: &[(&str, String)] = &[
        (
            "package.json",
            serde_json::to_string_pretty(&json!({
                "name": name,
                "version": "0.0.0",
                "private": true,
                "type": "module",
                "engines": { "bun": ">=1.5.0" },
                "scripts": {
                    "compile": "supacloud-compiler compile .",
                    "check:generated": "supacloud-compiler check .",
                    "typecheck": "bun check --no-script",
                    "check": "bun run compile && bun run check:generated && bun run typecheck && bun run test",
                    "dev": "bun run src/application.ts",
                    "test": "bun test"
                },
                "dependencies": {
                    "@supacloud/app": "latest",
                    "@supacloud/commands": "latest",
                    "@supacloud/contracts": "latest",
                    "@supacloud/host": "latest",
                    "@supabase/supabase-js": "^2.118.0",
                    "effect": "4.2.1",
                    "typebox": "1.4.9"
                },
                "devDependencies": {
                    "@supacloud/compiler": "latest",
                    "@types/bun": "^1.5.0",
                    "typescript": "7.1.2"
                }
            }))
            .unwrap_or_default()
                + "\n",
        ),
        (
            "tsconfig.json",
            serde_json::to_string_pretty(&json!({
                "compilerOptions": {
                    "target": "ES2022",
                    "module": "ESNext",
                    "moduleResolution": "bundler",
                    "strict": true,
                    "experimentalDecorators": true,
                    "skipLibCheck": true,
                    "noUncheckedIndexedAccess": true,
                    "exactOptionalPropertyTypes": true,
                    "noImplicitOverride": true,
                    "noPropertyAccessFromIndexSignature": true,
                    "noFallthroughCasesInSwitch": true,
                    "forceConsistentCasingInFileNames": true,
                    "useUnknownInCatchVariables": true,
                    "noEmit": true,
                    "types": ["bun"]
                },
                "include": ["src/**/*.ts", "generated/**/*.ts", "supacloud.config.ts"]
            }))
            .unwrap_or_default()
                + "\n",
        ),
        ("bunfig.toml", "env = false\n".to_owned()),
        (
            "supacloud.config.ts",
            "import { defineSupacloudConfig } from \"@supacloud/compiler\";\n\nexport default defineSupacloudConfig({\n  governance: \"standard\",\n  publishAot: false,\n});\n".to_owned(),
        ),
        (
            "generated/application.ts",
            "// BOOTSTRAP ARTIFACT: `bun run compile` replaces this file.\nexport function createCompiledModules(): never {\n  throw new Error(\"Run bun run compile before starting the application\");\n}\n".to_owned(),
        ),
        (
            "src/features/health/contracts.ts",
            "import { t } from \"@supacloud/host\";\n\nexport const HealthResult = t.Object({ ok: t.Boolean() });\n".to_owned(),
        ),
        (
            "src/features/health/service.ts",
            "import { Effect } from \"effect\";\nimport { Injectable } from \"@supacloud/app/core\";\n\n@Injectable()\nexport class HealthService {\n  status(): Effect.Effect<{ readonly ok: boolean }, never, never> {\n    return Effect.succeed({ ok: true });\n  }\n}\n".to_owned(),
        ),
        (
            "src/features/health/controller.ts",
            "import { Effect } from \"effect\";\nimport { Controller, Get, Module } from \"@supacloud/app/core\";\nimport { HealthResult } from \"./contracts\";\nimport { HealthService } from \"./service\";\n\n@Controller(\"/health\")\nexport class HealthController {\n  constructor(private readonly healthService: HealthService) {}\n\n  @Get(\"/\", {\n    responses: { 200: HealthResult },\n    effect: { required: true, dependencies: [], errors: [], retry: \"none\" },\n  })\n  health(): Effect.Effect<{ readonly ok: boolean }, never, never> {\n    return this.healthService.status();\n  }\n}\n\n@Module({\n  name: \"health\",\n  tags: [\"type:feature\"],\n  controllers: [HealthController],\n  providers: [HealthService],\n})\nexport class HealthModule {}\n".to_owned(),
        ),
        (
            "src/features/health/index.ts",
            "export { HealthResult } from \"./contracts\";\nexport { HealthController, HealthModule } from \"./controller\";\nexport { HealthService } from \"./service\";\n".to_owned(),
        ),
        (
            "src/app.module.ts",
            "import { Module } from \"@supacloud/app/core\";\nimport { HealthModule } from \"./features/health\";\n\n@Module({ name: \"application-root\", tags: [\"type:app\"], imports: [HealthModule] })\nexport class AppModule {}\n".to_owned(),
        ),
        (
            "src/application.ts",
            format!(
                "import {{\n  createApplication,\n  isApplicationHost,\n  type CommandGovernance,\n  type ExecutionObserver,\n}} from \"@supacloud/host\";\nimport {{ createCompiledModules }} from \"../generated/application\";\n\nexport interface AppAdapters {{\n  deps: Record<string, unknown>;\n  requestContext: (\n    request: Request,\n    context: unknown,\n    signal?: AbortSignal,\n  ) => unknown | Promise<unknown>;\n  commandGovernance: CommandGovernance;\n  onExecution?: ExecutionObserver;\n}}\n\nexport function createApp(adapters: AppAdapters) {{\n  const application: unknown = createApplication({{\n    deps: adapters.deps,\n    requestContext: adapters.requestContext,\n    commandGovernance: adapters.commandGovernance,\n    name: {app_name_literal},\n    modules: createCompiledModules(),\n    ...(adapters.onExecution === undefined ? {{}} : {{ onExecution: adapters.onExecution }}),\n  }});\n  if (!isApplicationHost(application)) {{\n    throw new Error(\"createApplication returned an invalid application host\");\n  }}\n  return application;\n}}\n"
            ),
        ),
        (
            ".supacloud/ai-digest.md",
            format!(
                "# {name} — AI Context Digest\n\n- Entry: `src/application.ts` (`@supacloud/host` pure `bun-native`)\n- Module root: `src/app.module.ts` (`@supacloud/app/core`)\n- Slices: `src/features/health`\n"
            ),
        ),
    ];

    let mut created = Vec::new();
    for (rel, body) in files {
        let target = root.join(rel);
        fs::write(&target, body)
            .map_err(|e| format!("failed to write '{}': {e}", target.display()))?;
        created.push((*rel).to_owned());
    }
    Ok(json!({
        "ok": true,
        "engine": "rust-native-minimal-scaffold",
        "root": root.to_string_lossy(),
        "name": name,
        "files": created,
    }))
}

async fn run_remote_app_action(
    action: &str,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let http = ControlPlaneHttp::from_context(ctx)?;
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    let app_id = find_flag_value(sub_args, &["--id", "--app-id", "--application_id"])
        .ok_or_else(|| (2, "missing --id <application-id>".to_owned()))?;
    let enc_app = encode_path_segment(&app_id);
    let env_id = find_flag_value(sub_args, &["--environment_id", "--environment-id"])
        .or_else(|| ctx.environment.clone())
        .unwrap_or_else(|| "staging".to_owned());
    let enc_env = encode_path_segment(&env_id);
    let env_base = format!("/v1/projects/{enc_r}/applications/{enc_app}/environments/{enc_env}");

    match action {
        "status" => outcome_to_result(http.get(&format!("{env_base}/runtime")).await),
        "evidence" => outcome_to_result(http.get(&format!("{env_base}/deployment-evidence")).await),
        "history" => outcome_to_result(http.get(&format!("{env_base}/history")).await),
        "logs" => outcome_to_result(http.get(&format!("{env_base}/logs")).await),
        "rollback-plan" => {
            outcome_to_result(http.get(&format!("{env_base}/rollback-snapshot")).await)
        }
        "deploy-plan" | "diff" => {
            let mut params = Vec::new();
            for (flags_list, key) in [
                (&["--release_id", "--release-id"][..], "release_id"),
                (
                    &["--configuration_id", "--configuration-id"][..],
                    "configuration_id",
                ),
                (
                    &["--source_environment_id", "--source-environment-id"][..],
                    "source_environment_id",
                ),
                (&["--source_ref", "--source-ref"][..], "source_ref"),
            ] {
                if let Some(v) = find_flag_value(sub_args, flags_list) {
                    params.push(format!("{key}={}", encode_path_segment(&v)));
                }
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            let endpoint = if action == "diff"
                && find_flag_value(
                    sub_args,
                    &["--source_environment_id", "--source-environment-id"],
                )
                .is_some()
            {
                "promotion-plan"
            } else {
                "deploy-plan"
            };
            outcome_to_result(http.get(&format!("{env_base}/{endpoint}{qs}")).await)
        }
        "upload" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let manifest_path = find_flag_value(sub_args, &["--manifest_path", "--manifest-path"])
                .ok_or_else(|| {
                    (
                        2,
                        "missing --manifest_path <delivery.manifest.json>".to_owned(),
                    )
                })?;
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| (1, format!("failed to read '{manifest_path}': {e}")))?;
            let body: Value = serde_json::from_str(&raw)
                .map_err(|e| (2, format!("invalid manifest JSON: {e}")))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/applications/{enc_app}/releases"),
                    Some(&body),
                )
                .await,
            )
        }
        "configure" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let cfg_path =
                find_flag_value(sub_args, &["--configuration_path", "--configuration-path"])
                    .ok_or_else(|| (2, "missing --configuration_path <file.json>".to_owned()))?;
            let raw = fs::read_to_string(&cfg_path)
                .map_err(|e| (1, format!("failed to read '{cfg_path}': {e}")))?;
            let body: Value =
                serde_json::from_str(&raw).map_err(|e| (2, format!("invalid config JSON: {e}")))?;
            outcome_to_result(
                http.put(&format!("{env_base}/configuration"), Some(&body))
                    .await,
            )
        }
        "deploy" | "rollback" => {
            let destructive = action == "rollback";
            enforce_project_write_policy(ctx, true, destructive, Some(&r), flags)
                .map_err(|e| (1, e))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(obj) = body.as_object_mut() {
                for (flags_list, key) in [
                    (&["--release_id", "--release-id"][..], "release_id"),
                    (
                        &["--configuration_id", "--configuration-id"][..],
                        "configuration_id",
                    ),
                    (&["--activation_id", "--activation-id"][..], "activation_id"),
                    (
                        &["--expected_activation_id", "--expected-activation-id"][..],
                        "expected_activation_id",
                    ),
                ] {
                    if let Some(v) = find_flag_value(sub_args, flags_list) {
                        obj.insert(key.to_owned(), Value::String(v));
                    }
                }
                if action == "rollback" {
                    obj.entry("intent".to_owned())
                        .or_insert_with(|| Value::String("rollback".to_owned()));
                }
            }
            outcome_to_result(
                http.post(&format!("{env_base}/activations"), Some(&body))
                    .await,
            )
        }
        "reconcile" | "retire" => {
            let destructive = action == "retire";
            enforce_project_write_policy(ctx, true, destructive, Some(&r), flags)
                .map_err(|e| (1, e))?;
            let act_id = find_flag_value(sub_args, &["--activation_id", "--activation-id"])
                .ok_or_else(|| (2, "missing --activation_id <uuid>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!(
                        "{env_base}/activations/{}/{action}",
                        encode_path_segment(&act_id)
                    ),
                    Some(&body),
                )
                .await,
            )
        }
        "previews" | "preview-list" => {
            outcome_to_result(http.get(&format!("{env_base}/previews")).await)
        }
        "preview-status" | "preview-reconcile" | "preview-cleanup" => {
            let pid = find_flag_value(sub_args, &["--preview_id", "--preview-id"])
                .ok_or_else(|| (2, "missing --preview_id <uuid>".to_owned()))?;
            let enc_p = encode_path_segment(&pid);
            if action == "preview-status" {
                outcome_to_result(http.get(&format!("{env_base}/previews/{enc_p}")).await)
            } else if action == "preview-reconcile" {
                enforce_project_write_policy(ctx, true, false, Some(&r), flags)
                    .map_err(|e| (1, e))?;
                outcome_to_result(
                    http.post(
                        &format!("{env_base}/previews/{enc_p}/reconcile"),
                        Some(&json!({})),
                    )
                    .await,
                )
            } else {
                enforce_project_write_policy(ctx, true, false, Some(&r), flags)
                    .map_err(|e| (1, e))?;
                outcome_to_result(http.delete(&format!("{env_base}/previews/{enc_p}")).await)
            }
        }
        "preview-plan" => {
            let mut params = Vec::new();
            for (flags_list, key) in [
                (&["--release_id", "--release-id"][..], "release_id"),
                (
                    &["--configuration_id", "--configuration-id"][..],
                    "configuration_id",
                ),
                (&["--branch_ref", "--branch-ref"][..], "branch_ref"),
                (&["--data_mode", "--data-mode"][..], "data_mode"),
                (&["--ttl_seconds", "--ttl-seconds"][..], "ttl_seconds"),
            ] {
                if let Some(v) = find_flag_value(sub_args, flags_list) {
                    params.push(format!("{key}={}", encode_path_segment(&v)));
                }
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            outcome_to_result(http.get(&format!("{env_base}/preview-plan{qs}")).await)
        }
        "preview-pr" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(&format!("{env_base}/preview-pull-requests"), Some(&body))
                    .await,
            )
        }
        "preview" | "preview-create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(&format!("{env_base}/previews"), Some(&body))
                    .await,
            )
        }
        "promote-plan" => {
            let mut params = Vec::new();
            for (flags_list, key) in [
                (&["--source_ref", "--source-ref"][..], "source_ref"),
                (
                    &["--source_environment_id", "--source-environment-id"][..],
                    "source_environment_id",
                ),
                (
                    &["--configuration_id", "--configuration-id"][..],
                    "configuration_id",
                ),
            ] {
                if let Some(v) = find_flag_value(sub_args, flags_list) {
                    params.push(format!("{key}={}", encode_path_segment(&v)));
                }
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            outcome_to_result(http.get(&format!("{env_base}/promotion-plan{qs}")).await)
        }
        "transfer-plan" => {
            let mut params = Vec::new();
            for (flags_list, key) in [
                (
                    &[
                        "--source_project_ref",
                        "--source-project-ref",
                        "--source_ref",
                    ][..],
                    "source_project_ref",
                ),
                (&["--release_id", "--release-id"][..], "release_id"),
            ] {
                if let Some(v) = find_flag_value(sub_args, flags_list) {
                    params.push(format!("{key}={}", encode_path_segment(&v)));
                }
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/applications/{enc_app}/release-transfer-plan{qs}"
                ))
                .await,
            )
        }
        "transfer" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/applications/{enc_app}/release-transfers"),
                    Some(&body),
                )
                .await,
            )
        }
        "promote" | "promote-status" | "promote-reconcile" => {
            if action == "promote-status" || action == "promote-reconcile" {
                let mid = find_flag_value(sub_args, &["--mutation_id", "--mutation-id"])
                    .ok_or_else(|| (2, "missing --mutation_id <uuid>".to_owned()))?;
                let enc_m = encode_path_segment(&mid);
                if action == "promote-status" {
                    outcome_to_result(http.get(&format!("{env_base}/promotions/{enc_m}")).await)
                } else {
                    enforce_project_write_policy(ctx, true, false, Some(&r), flags)
                        .map_err(|e| (1, e))?;
                    outcome_to_result(
                        http.post(
                            &format!("{env_base}/promotions/{enc_m}/reconcile"),
                            Some(&json!({})),
                        )
                        .await,
                    )
                }
            } else {
                enforce_project_write_policy(ctx, true, true, Some(&r), flags)
                    .map_err(|e| (1, e))?;
                let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
                outcome_to_result(
                    http.post(&format!("{env_base}/promotions"), Some(&body))
                        .await,
                )
            }
        }
        other => Err((2, format!("unsupported remote app action '{other}'"))),
    }
}

pub async fn run_app_subcommand(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> i32 {
    let action = sub_args.first().map(String::as_str).unwrap_or("help");
    if action == "help" || action == "--help" || action == "-h" {
        println!(
            "supacloud app (Rust host + @supacloud/compiler bridge)\n\n\
             Compiler commands (delegated to project-local supacloud-compiler):\n  \
             compile|check|diagnostics|dev|graph|health-graph|explain|context|aot|explain-aot|aspects|lens|semantic-diff|doctor|migrate|migration-assess|plan|build|build-delivery|derive-binary|bundle-edge|openapi-export|openapi-diff|graphql-schema|graphql|database-contracts|client-sdk|lsp|content-mapper\n\n\
             Scaffolding & Vibecoding:\n  \
             init|generate|verify|heal|smoke|schema-diff|infer|adopt|graduate|fix\n\n\
             Remote lifecycle (pure Rust HTTPS):\n  \
             upload|configure|deploy-plan|diff|deploy|status|evidence|history|logs|rollback|rollback-plan|reconcile|retire|preview*|promote*"
        );
        return 0;
    }

    let rest = if sub_args.len() > 1 {
        &sub_args[1..]
    } else {
        &[]
    };
    let explicit_root = find_flag_value(rest, &["--root", "-r"])
        .map(|p| {
            let pb = PathBuf::from(p);
            if pb.is_absolute() {
                pb
            } else {
                cwd.join(pb)
            }
        })
        .unwrap_or_else(|| cwd.to_path_buf());

    if is_remote_app_action(action) {
        return match run_remote_app_action(action, sub_args, ctx, flags).await {
            Ok(val) => {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                0
            }
            Err((code, msg)) => {
                eprintln!("{msg}");
                code
            }
        };
    }

    let is_fix_from_doctor = action == "fix" && rest.iter().any(|a| a == "--from-doctor");
    if is_direct_compiler_action(action) && !is_fix_from_doctor
        || (action == "fix" && !is_fix_from_doctor)
    {
        match resolve_supacloud_compiler(&explicit_root) {
            Ok(compiler) => {
                let forwarded = normalize_compiler_args(action, rest);
                return match spawn_compiler_inherit(&compiler, &forwarded, cwd) {
                    Ok(code) => code,
                    Err(e) => {
                        eprintln!("{e}");
                        1
                    }
                };
            }
            Err(err) => {
                if action == "context" {
                    let digest = explicit_root.join(".supacloud").join("ai-digest.md");
                    if let Ok(text) = fs::read_to_string(&digest) {
                        println!("{text}");
                        return 0;
                    }
                }
                eprintln!("{err}");
                return 1;
            }
        }
    }

    // Category 3: Local Vibecoding & Scaffolding — prefer local TS CLI when installed,
    // with zero-Node Rust fallbacks for init (minimal), generate (slice|job), graduate, and verify.
    if action != "graduate" {
        if let Some(ts_cli) = resolve_legacy_ts_cli(&explicit_root) {
            let mut full_args = vec!["app".to_owned()];
            full_args.extend(sub_args.iter().cloned());
            if let Ok(code) = spawn_compiler_inherit(&ts_cli, &full_args, cwd) {
                return code;
            }
        }
    }

    match action {
        "graduate" => {
            let target = find_flag_value(rest, &["--target-ref", "--target_ref"])
                .or_else(|| ctx.project_ref.clone())
                .unwrap_or_else(|| "production".to_owned());
            match build_graduation_plan(&explicit_root, &target) {
                Ok(plan) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&plan).unwrap_or_default()
                    );
                    if plan.ready_to_graduate {
                        0
                    } else {
                        1
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "generate" => {
            let kind = find_flag_value(rest, &["--kind"]).unwrap_or_else(|| "slice".to_owned());
            let Some(name) = find_flag_value(rest, &["--name"]) else {
                eprintln!("Usage: supacloud app generate --kind <slice|job> --name <slug>");
                return 2;
            };
            let res = match kind.as_str() {
                "job" => scaffold_pgmq_job_slice(&explicit_root, &name),
                _ => scaffold_vertical_slice(&explicit_root, &name),
            };
            match res {
                Ok(files) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({ "ok": true, "files": files }))
                            .unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "init" => {
            let name = find_flag_value(rest, &["--name"]).unwrap_or_else(|| {
                explicit_root
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("my-app")
                    .to_owned()
            });
            match scaffold_minimal_app_native(&explicit_root, &name) {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "verify" => {
            let compiler = match resolve_supacloud_compiler(&explicit_root) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let check_args = vec![
                "check".to_owned(),
                explicit_root.to_string_lossy().into_owned(),
            ];
            let check_code = match spawn_compiler_inherit(&compiler, &check_args, cwd) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            if check_code != 0 {
                return check_code;
            }
            if let Some(bun) = find_executable_on_path("bun") {
                let status = Command::new(bun)
                    .arg("test")
                    .current_dir(&explicit_root)
                    .status();
                return match status {
                    Ok(s) => s.code().unwrap_or(1),
                    Err(e) => {
                        eprintln!("failed to run bun test: {e}");
                        1
                    }
                };
            }
            0
        }
        other => {
            eprintln!("app '{other}' requires @supacloud/cli JS tooling or @supacloud/compiler installed locally");
            1
        }
    }
}
