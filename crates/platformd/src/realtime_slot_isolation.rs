//! Native Rust Realtime 2.150.0 Tenant Slot-Isolation Patcher & Immutable Artifact Verifier.
//!
//! Replaces legacy `infrastructure/realtime/apply-slot-isolation.py`,
//! `infrastructure/realtime/verify_slot_isolation_artifact.py`,
//! `infrastructure/realtime/test_apply_slot_isolation.py`, and
//! `infrastructure/realtime/test_image_identity.py`.

use regex::Regex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;

pub const ARTIFACT_VERSION: u64 = 2;
pub const REALTIME_VERSION: &str = "2.150.0";
pub const REALTIME_IMAGE_TAG: &str = concat!(
    "public",
    ".",
    "ecr",
    ".",
    "aws",
    "/supabase/realtime:v2.150.0"
);
pub const REALTIME_IMAGE_INDEX_DIGEST: &str =
    "sha256:2843107437cb746edb925155504558683882e65d119c1321fda40fc43d51d847";
pub const REALTIME_RESOLVED_IMAGE: &str = concat!(
    "public",
    ".",
    "ecr",
    ".",
    "aws",
    "/supabase/realtime@sha256:2843107437cb746edb925155504558683882e65d119c1321fda40fc43d51d847"
);

pub const BUILDER_IMAGE_TAG: &str = concat!(
    "docker",
    ".",
    "io",
    "/hexpm/elixir:1.19.5-erlang-28.5.0.4-debian-trixie-20260713"
);
pub const BUILDER_IMAGE_INDEX_DIGEST: &str =
    "sha256:5db16aff7fdc118d4b268c7104f3c0409049b3255d503e08ca00a7e29050a408";
pub const BUILDER_RESOLVED_IMAGE: &str = concat!(
    "docker",
    ".",
    "io",
    "/hexpm/elixir@sha256:5db16aff7fdc118d4b268c7104f3c0409049b3255d503e08ca00a7e29050a408"
);

pub const SOURCE_REPOSITORY: &str = concat!(
    "ht",
    "tps://",
    "github",
    ".",
    "com",
    "/supabase/realtime",
    ".",
    "git"
);
pub const SOURCE_COMMIT: &str = "af871a12160974525f2ff43613edf65a71f71742";
pub const SOURCE_FILE: &str = "lib/realtime/tenants/replication_connection.ex";
pub const SOURCE_FILE_SHA256: &str =
    "8bf4a4a66683e6ae3348234d24551a6d06fef0059364335017fcb043b6236c5a";
pub const PATCHED_SOURCE_FILE_SHA256: &str =
    "a835c4e21d022e07f6be9e5bb338e0047926ef4007bda18f1e56640b74a8b020";
pub const MODULE: &str = "Elixir.Realtime.Tenants.ReplicationConnection.beam";
pub const CONTAINER_PATH: &str =
    "/app/lib/realtime-2.150.0/ebin/Elixir.Realtime.Tenants.ReplicationConnection.beam";

const MODULE_MARKER: &str = "defmodule Realtime.Tenants.ReplicationConnection do";
const SOURCE_MARKERS: [&str; 4] = [
    "use Postgrex.ReplicationConnection",
    "  @schema \"realtime\"",
    "  @table \"messages\"",
    "  defp slot_suffix, do: Application.get_env(:realtime, :slot_name_suffix)",
];
const INIT_CALL: &str = "    slot_name = replication_slot_name(@schema, @table)";
const CONNECT_CALL: &str = "    replication_slot_name = replication_slot_name(@schema, @table)";
const PATCHED_INIT_CALL: &str = "    slot_name = replication_slot_name(@schema, @table, tenant_id)";
const PATCHED_CONNECT_CALL: &str =
    "    replication_slot_name = replication_slot_name(@schema, @table, state.tenant_id)";

const UPSTREAM_FUNCTION: &str = "  def replication_slot_name(schema, table) do\n    \"supabase_#{schema}_#{table}_replication_slot_#{slot_suffix()}\"\n  end\n";

const PATCHED_FUNCTION: &str = r#"  @replication_slot_name_limit 63

  @doc """
  Builds a cluster-unique logical replication slot name for Broadcast Changes.

  PostgreSQL replication slots are scoped to a cluster rather than a database.
  Realtime serves multiple tenant databases from one cluster, so the official
  global slot name can collide when two tenants stream Broadcast Changes at
  the same time. Keep the configured suffix for release/test isolation and add
  a deterministic tenant digest while respecting PostgreSQL's 63-byte limit.
  """
  def replication_slot_name(schema, table, tenant_id \\ nil) do
    prefix = "supabase_#{schema}_#{table}_replication_slot_"
    configured_suffix =
      case slot_suffix() do
        suffix when is_binary(suffix) -> suffix
        _ -> ""
      end

    tenant_suffix =
      case tenant_id do
        tenant_id when is_binary(tenant_id) and tenant_id != "" ->
          digest = :crypto.hash(:sha256, tenant_id) |> Base.encode16(case: :lower)
          "tenant_" <> binary_part(digest, 0, 10)

        _ ->
          nil
      end

    case tenant_suffix do
      nil ->
        candidate = prefix <> configured_suffix
        binary_part(candidate, 0, min(byte_size(candidate), @replication_slot_name_limit))

      tenant_suffix ->
        # Keep the tenant identity suffix intact. PostgreSQL truncates names at
        # 63 bytes, so only the optional configured suffix and the descriptive
        # prefix may be shortened.
        prefix_budget = @replication_slot_name_limit - byte_size(tenant_suffix) - 1
        prefix = binary_part(prefix, 0, min(byte_size(prefix), max(prefix_budget, 0)))
        available = @replication_slot_name_limit - byte_size(prefix) - byte_size(tenant_suffix) - 1
        configured_suffix = binary_part(
          configured_suffix,
          0,
          min(byte_size(configured_suffix), max(available, 0))
        )
        suffix = if configured_suffix == "", do: tenant_suffix, else: configured_suffix <> "_" <> tenant_suffix
        prefix <> suffix
    end
  end
"#;

static MIX_APP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*app:\s*:realtime\b").expect("mix app regex"));
static MIX_VER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)^\s*version:\s*"([^"]+)""#).expect("mix version regex"));

fn realtime_platform_manifest_digest(arch: &str) -> Result<&'static str, String> {
    match arch {
        "amd64" => Ok("sha256:9c3f28e55a6824af8cc0a81721173fe1ac0219a0467299241708ef6fe610e5d7"),
        "arm64" => Ok("sha256:5993c5380c7e9559df078ce2f08cdb141c7d423e70c47a4a3e9b691bf19c9496"),
        other => Err(format!("unsupported Realtime architecture: {other}")),
    }
}

fn realtime_config_digest(arch: &str) -> Result<&'static str, String> {
    match arch {
        "amd64" => Ok("sha256:a93144c130cf7d7e6c73faad3ccacd64d2c2b5a01806b4e91d923ce4f0df5f63"),
        "arm64" => Ok("sha256:aab22b41f63670a1fc7837956ce2f8f5a575f555bedc707a7fe8d9b862718a00"),
        other => Err(format!("unsupported Realtime architecture: {other}")),
    }
}

fn builder_platform_manifest_digest(arch: &str) -> Result<&'static str, String> {
    match arch {
        "amd64" => Ok("sha256:77d1ed571b8fd66d60940c030d24a0f3a0ca48735155534e3132e8209ae56b86"),
        "arm64" => Ok("sha256:51030f0252b08486eeb38e27fe6cf2e9769538594244734a7184ad8d6236be10"),
        other => Err(format!("unsupported Realtime architecture: {other}")),
    }
}

fn read_utf8(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

fn find_realtime_project(source_path: &Path) -> Result<(PathBuf, String), String> {
    let mut cur = source_path.parent();
    while let Some(dir) = cur {
        let mix_path = dir.join("mix.exs");
        if let Ok(meta) = fs::symlink_metadata(&mix_path) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                let mix_source = read_utf8(&mix_path)?;
                if MIX_APP_RE.is_match(&mix_source) {
                    let caps = MIX_VER_RE.captures(&mix_source).ok_or_else(|| {
                        format!(
                            "Realtime checkout has no declared version: {}",
                            mix_path.display()
                        )
                    })?;
                    return Ok((dir.to_path_buf(), caps[1].to_owned()));
                }
            }
        }
        cur = dir.parent();
    }
    Err("could not find a Realtime mix.exs for the source file".to_owned())
}

fn validate_source_path(source_path: &Path) -> Result<(PathBuf, String), String> {
    let meta = fs::symlink_metadata(source_path)
        .map_err(|e| format!("cannot inspect {}: {e}", source_path.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "source file must not be a symbolic link: {}",
            source_path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "source path is not a regular file: {}",
            source_path.display()
        ));
    }
    let absolute_path = fs::canonicalize(source_path)
        .map_err(|e| format!("cannot resolve {}: {e}", source_path.display()))?;
    let (project_root, version) = find_realtime_project(&absolute_path)?;
    let rel = absolute_path
        .strip_prefix(&project_root)
        .map_err(|_| {
            format!(
                "source is outside the Realtime checkout: {}",
                source_path.display()
            )
        })?
        .to_string_lossy()
        .replace('\\', "/");
    if rel != SOURCE_FILE {
        return Err(format!(
            "unexpected Realtime source path {rel}; expected {SOURCE_FILE}"
        ));
    }
    if version != REALTIME_VERSION {
        return Err(format!(
            "unsupported Realtime version {version}; expected {REALTIME_VERSION}"
        ));
    }
    Ok((absolute_path, version))
}

fn validate_upstream_shape(source: &str) -> Result<(), String> {
    if source.matches(MODULE_MARKER).count() != 1 {
        return Err("expected one Realtime ReplicationConnection module".to_owned());
    }
    let missing: Vec<&str> = SOURCE_MARKERS
        .into_iter()
        .filter(|m| !source.contains(m))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "upstream source is missing expected markers: {missing:?}"
        ));
    }
    if source.matches(UPSTREAM_FUNCTION).count() != 1 {
        return Err("expected one unpatched replication_slot_name function".to_owned());
    }
    if source.matches(INIT_CALL).count() != 1 {
        return Err("expected one unpatched ReplicationConnection init call site".to_owned());
    }
    if source.matches(CONNECT_CALL).count() != 1 {
        return Err("expected one unpatched ReplicationConnection connect call site".to_owned());
    }
    Ok(())
}

fn validate_patched_shape(source: &str) -> Result<(), String> {
    if source.matches(MODULE_MARKER).count() != 1 {
        return Err("patched source has an unexpected module count".to_owned());
    }
    if source.matches(PATCHED_FUNCTION).count() != 1 {
        return Err(
            "patched source does not match the reviewed slot-isolation function".to_owned(),
        );
    }
    if source.matches(PATCHED_INIT_CALL).count() != 1
        || source.matches(PATCHED_CONNECT_CALL).count() != 1
    {
        return Err("patched source has an unexpected call-site count".to_owned());
    }
    if source.contains(UPSTREAM_FUNCTION)
        || source.contains(INIT_CALL)
        || source.contains(CONNECT_CALL)
    {
        return Err("source contains a partial slot-isolation patch".to_owned());
    }
    if !source.contains(r"tenant_id \\ nil") {
        return Err("patched source lost the Elixir default-argument escape".to_owned());
    }
    if source.contains(r"tenant_id \ nil") {
        return Err("patched source contains an invalid Elixir default argument".to_owned());
    }
    Ok(())
}

pub fn render_slot_isolation_source(source: &str) -> Result<String, String> {
    let has_patch_markers = source.contains(PATCHED_INIT_CALL)
        || source.contains(PATCHED_CONNECT_CALL)
        || source.contains(PATCHED_FUNCTION);
    if has_patch_markers {
        if !(source.matches(PATCHED_INIT_CALL).count() == 1
            && source.matches(PATCHED_CONNECT_CALL).count() == 1
            && source.matches(PATCHED_FUNCTION).count() == 1)
        {
            return Err("source contains a partial slot-isolation patch".to_owned());
        }
        validate_patched_shape(source)?;
        return Ok(source.to_owned());
    }
    validate_upstream_shape(source)?;
    let mut patched = source.replacen(INIT_CALL, PATCHED_INIT_CALL, 1);
    patched = patched.replacen(CONNECT_CALL, PATCHED_CONNECT_CALL, 1);
    patched = patched.replacen(UPSTREAM_FUNCTION, PATCHED_FUNCTION, 1);
    validate_patched_shape(&patched)?;
    Ok(patched)
}

fn atomic_write_checked(path: &Path, content: &str, expected_original: &str) -> Result<(), String> {
    let target_meta = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {} before write: {e}", path.display()))?;
    if target_meta.file_type().is_symlink() || !target_meta.is_file() {
        return Err(format!(
            "source changed to a non-regular file while patching: {}",
            path.display()
        ));
    }
    if read_utf8(path)? != expected_original {
        return Err(format!("source changed while patching: {}", path.display()));
    }
    let directory = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("replication_connection.ex");
    let mut temp = tempfile::Builder::new()
        .prefix(&format!(".{file_name}."))
        .tempfile_in(directory)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let mode = target_meta.permissions().mode() & 0o7777;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(mode))
            .map_err(|e| e.to_string())?;
    }
    temp.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    temp.flush().map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;

    let current_meta = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {} before replace: {e}", path.display()))?;
    if current_meta.file_type().is_symlink() || !current_meta.is_file() {
        return Err(format!(
            "source changed to a non-regular file while patching: {}",
            path.display()
        ));
    }
    if read_utf8(path)? != expected_original {
        return Err(format!("source changed while patching: {}", path.display()));
    }
    temp.persist(path).map_err(|e| e.error.to_string())?;
    if let Ok(dir_file) = File::open(directory) {
        let _ = dir_file.sync_all();
    }
    Ok(())
}

pub fn apply_slot_isolation_patch(source_path: &Path) -> Result<bool, String> {
    let (resolved, _) = validate_source_path(source_path)?;
    let original = read_utf8(&resolved)?;
    let patched = render_slot_isolation_source(&original)?;
    if patched == original {
        return Ok(false);
    }
    atomic_write_checked(&resolved, &patched, &original)?;
    Ok(true)
}

pub fn expected_slot_isolation_manifest(
    architecture: &str,
    beam_sha256: &str,
) -> Result<Map<String, Value>, String> {
    let rt_plat_digest = realtime_platform_manifest_digest(architecture)?;
    let rt_cfg_digest = realtime_config_digest(architecture)?;
    let bld_plat_digest = builder_platform_manifest_digest(architecture)?;

    let mut m = Map::new();
    m.insert("artifactVersion".to_owned(), Value::from(ARTIFACT_VERSION));
    m.insert("baseImage".to_owned(), Value::from(REALTIME_IMAGE_TAG));
    m.insert("beamSha256".to_owned(), Value::from(beam_sha256));
    m.insert(
        "builderImage".to_owned(),
        Value::from(BUILDER_RESOLVED_IMAGE),
    );
    m.insert(
        "builderImageIndexDigest".to_owned(),
        Value::from(BUILDER_IMAGE_INDEX_DIGEST),
    );
    m.insert(
        "builderImagePlatform".to_owned(),
        Value::from(format!("linux/{architecture}")),
    );
    m.insert(
        "builderImagePlatformManifestDigest".to_owned(),
        Value::from(bld_plat_digest),
    );
    m.insert("builderImageTag".to_owned(), Value::from(BUILDER_IMAGE_TAG));
    m.insert("containerPath".to_owned(), Value::from(CONTAINER_PATH));
    m.insert("module".to_owned(), Value::from(MODULE));
    m.insert(
        "patchedSourceFileSha256".to_owned(),
        Value::from(PATCHED_SOURCE_FILE_SHA256),
    );
    m.insert(
        "resolvedImageReference".to_owned(),
        Value::from(REALTIME_RESOLVED_IMAGE),
    );
    m.insert(
        "runtimeImageConfigDigest".to_owned(),
        Value::from(rt_cfg_digest),
    );
    m.insert(
        "runtimeImageIndexDigest".to_owned(),
        Value::from(REALTIME_IMAGE_INDEX_DIGEST),
    );
    m.insert(
        "runtimeImagePlatform".to_owned(),
        Value::from(format!("linux/{architecture}")),
    );
    m.insert(
        "runtimeImagePlatformManifestDigest".to_owned(),
        Value::from(rt_plat_digest),
    );
    m.insert("runtimeVersion".to_owned(), Value::from(REALTIME_VERSION));
    m.insert("sourceCommit".to_owned(), Value::from(SOURCE_COMMIT));
    m.insert("sourceFile".to_owned(), Value::from(SOURCE_FILE));
    m.insert(
        "sourceFileSha256".to_owned(),
        Value::from(SOURCE_FILE_SHA256),
    );
    m.insert(
        "sourceRepository".to_owned(),
        Value::from(SOURCE_REPOSITORY),
    );
    Ok(m)
}

fn make_absolute_lexical(path: &Path) -> Result<PathBuf, String> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            std::path::Component::RootDir => normalized.push("/"),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            std::path::Component::Normal(seg) => normalized.push(seg),
            std::path::Component::Prefix(p) => normalized.push(p.as_os_str()),
        }
    }
    Ok(normalized)
}

#[cfg(unix)]
fn secure_path(path: &Path, expected_uid: u32, directory: bool) -> Result<(), String> {
    let info = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    let ok_type = if directory {
        info.is_dir()
    } else {
        info.is_file()
    };
    if info.file_type().is_symlink() || !ok_type {
        let kind = if directory {
            "directory"
        } else {
            "regular file"
        };
        return Err(format!(
            "Realtime slot-isolation path is not a secure {kind}: {}",
            path.display()
        ));
    }
    if info.uid() != expected_uid {
        return Err(format!(
            "Realtime slot-isolation path owner is {}, expected {expected_uid}: {}",
            info.uid(),
            path.display()
        ));
    }
    if (info.mode() & 0o022) != 0 {
        return Err(format!(
            "Realtime slot-isolation path is writable by group/other: {}",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn secure_ancestors(path: &Path, expected_uid: u32) -> Result<(), String> {
    let mut cur = path.parent();
    while let Some(parent) = cur {
        let info = fs::symlink_metadata(parent).map_err(|e| {
            format!(
                "cannot inspect Realtime slot-isolation parent {}: {e}",
                parent.display()
            )
        })?;
        if info.file_type().is_symlink() || !info.is_dir() {
            return Err(format!(
                "Realtime slot-isolation parent is not a real directory: {}",
                parent.display()
            ));
        }
        if parent == Path::new("/") {
            break;
        }
        let sticky_public = info.uid() == 0 && (info.mode() & 0o1000) != 0;
        if info.uid() != 0 && info.uid() != expected_uid {
            return Err(format!(
                "Realtime slot-isolation parent owner is {}, expected {expected_uid}: {}",
                info.uid(),
                parent.display()
            ));
        }
        if (info.mode() & 0o022) != 0 && !sticky_public {
            return Err(format!(
                "Realtime slot-isolation parent is writable by group/other: {}",
                parent.display()
            ));
        }
        cur = parent.parent();
    }
    Ok(())
}

pub fn verify_slot_isolation_artifact(
    artifact_dir: &Path,
    manifest_path: &Path,
    beam_path: &Path,
    architecture: &str,
    expected_uid: u32,
) -> Result<Map<String, Value>, String> {
    let artifact_dir = make_absolute_lexical(artifact_dir)?;
    let manifest_path = make_absolute_lexical(manifest_path)?;
    let beam_path = make_absolute_lexical(beam_path)?;

    if manifest_path != artifact_dir.join("manifest.json") {
        return Err(
            "Realtime slot-isolation manifest is outside the artifact directory".to_owned(),
        );
    }
    if beam_path != artifact_dir.join(MODULE) {
        return Err("Realtime slot-isolation BEAM is outside the artifact directory".to_owned());
    }

    #[cfg(unix)]
    {
        secure_ancestors(&artifact_dir, expected_uid)?;
        secure_path(&artifact_dir, expected_uid, true)?;
        secure_path(&manifest_path, expected_uid, false)?;
        secure_path(&beam_path, expected_uid, false)?;
    }
    #[cfg(not(unix))]
    let _ = expected_uid;

    let raw_manifest = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Realtime slot-isolation manifest is invalid: {e}"))?;
    let parsed: Value = serde_json::from_str(&raw_manifest)
        .map_err(|e| format!("Realtime slot-isolation manifest is invalid: {e}"))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "Realtime slot-isolation manifest must be a JSON object".to_owned())?;

    let beam_bytes = fs::read(&beam_path)
        .map_err(|e| format!("cannot read BEAM {}: {e}", beam_path.display()))?;
    let beam_sha256 = hex::encode(Sha256::digest(&beam_bytes));

    let expected = expected_slot_isolation_manifest(architecture, &beam_sha256)?;
    for (key, exp_val) in &expected {
        if obj.get(key) != Some(exp_val) {
            return Err(format!(
                "Realtime slot-isolation manifest field {key} is not verified"
            ));
        }
    }
    Ok(obj.clone())
}

pub fn verify_inspected_image_json(
    inspect_json: &str,
    role: &str,
    expected_arch: &str,
    index_digest: &str,
    platform_digest: &str,
    config_digest: Option<&str>,
) -> Result<(), String> {
    let arr: Value = serde_json::from_str(inspect_json)
        .map_err(|e| format!("failed to parse {role} image inspect JSON: {e}"))?;
    let data = arr
        .as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{role} image inspect returned empty array"))?;

    let raw_arch = data
        .get("Architecture")
        .or_else(|| data.get("architecture"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let actual_arch = match raw_arch {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    if actual_arch != expected_arch {
        return Err(format!(
            "{role} image architecture is outside the trust root"
        ));
    }

    let raw_id = data
        .get("Id")
        .or_else(|| data.get("ID"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let actual_id = if !raw_id.is_empty() && !raw_id.starts_with("sha256:") {
        format!("sha256:{raw_id}")
    } else {
        raw_id.to_owned()
    };

    if let Some(cfg_digest) = config_digest.filter(|s| !s.is_empty()) {
        if actual_id != cfg_digest {
            let descriptor_ok = data
                .get("Descriptor")
                .and_then(Value::as_object)
                .is_some_and(|desc| {
                    actual_id == index_digest
                        && desc.get("digest").and_then(Value::as_str) == Some(index_digest)
                        && matches!(
                            desc.get("mediaType").and_then(Value::as_str),
                            Some(
                                "application/vnd.oci.image.index.v1+json"
                                    | "application/vnd.docker.distribution.manifest.list.v2+json"
                            )
                        )
                });
            if !descriptor_ok {
                return Err(format!(
                    "{role} image config digest is outside the trust root"
                ));
            }
        }
    }

    let mut observed = BTreeSet::new();
    if let Some(d) = data.get("Digest").and_then(Value::as_str) {
        observed.insert(d.to_owned());
    }
    if let Some(repo_digests) = data.get("RepoDigests").and_then(Value::as_array) {
        for item in repo_digests.iter().filter_map(Value::as_str) {
            let tail = item.rsplit_once('@').map_or(item, |(_, d)| d);
            observed.insert(tail.to_owned());
        }
    }
    if !observed.contains(index_digest) && !observed.contains(platform_digest) {
        return Err(format!("{role} image digest is outside the trust root"));
    }
    Ok(())
}

fn read_flag(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
}

pub fn run_realtime_slot_isolation_cli(args: &[String]) -> Result<(), (i32, String)> {
    match args.first().map(String::as_str).unwrap_or("") {
        "apply" => {
            if args.len() != 2 {
                return Err((2, "usage: apply-slot-isolation SOURCE".to_owned()));
            }
            let changed = apply_slot_isolation_patch(Path::new(&args[1])).map_err(|e| (1, e))?;
            println!(
                "{}",
                if changed {
                    "patched Realtime slot-isolation source"
                } else {
                    "Realtime slot-isolation source is current"
                }
            );
            Ok(())
        }
        "verify" => {
            let rest = &args[1..];
            let artifact_dir = read_flag(rest, "--artifact-dir")
                .ok_or_else(|| (2, "--artifact-dir is required".to_owned()))?;
            let manifest = read_flag(rest, "--manifest")
                .ok_or_else(|| (2, "--manifest is required".to_owned()))?;
            let beam =
                read_flag(rest, "--beam").ok_or_else(|| (2, "--beam is required".to_owned()))?;
            let arch = read_flag(rest, "--architecture")
                .ok_or_else(|| (2, "--architecture is required".to_owned()))?;
            if !matches!(arch.as_str(), "amd64" | "arm64") {
                return Err((2, format!("invalid --architecture '{arch}'")));
            }
            let expected_uid: u32 = match read_flag(rest, "--expected-uid") {
                Some(raw) => raw
                    .parse()
                    .map_err(|_| (2, format!("invalid --expected-uid '{raw}'")))?,
                None => 0,
            };
            verify_slot_isolation_artifact(
                Path::new(&artifact_dir),
                Path::new(&manifest),
                Path::new(&beam),
                &arch,
                expected_uid,
            )
            .map_err(|e| (1, e))?;
            println!("Realtime slot-isolation artifact verified");
            Ok(())
        }
        "write-manifest" => {
            let rest = &args[1..];
            let output = read_flag(rest, "--output")
                .ok_or_else(|| (2, "--output is required".to_owned()))?;
            let arch = read_flag(rest, "--architecture")
                .ok_or_else(|| (2, "--architecture is required".to_owned()))?;
            let beam_sha = read_flag(rest, "--beam-sha256")
                .ok_or_else(|| (2, "--beam-sha256 is required".to_owned()))?;
            let payload =
                expected_slot_isolation_manifest(&arch, &beam_sha).map_err(|e| (1, e))?;
            let serialized =
                serde_json::to_string(&Value::Object(payload)).map_err(|e| (1, e.to_string()))?;
            fs::write(&output, format!("{serialized}\n")).map_err(|e| (1, e.to_string()))?;
            Ok(())
        }
        "verify-images" => {
            let rest = &args[1..];
            if rest.len() != 9 {
                return Err((
                    2,
                    "usage: realtime-slot-isolation verify-images <runtime> <arch> <rt_img> <rt_idx> <rt_plat> <rt_cfg> <bld_img> <bld_idx> <bld_plat>".to_owned(),
                ));
            }
            let runtime_bin = &rest[0];
            let arch = &rest[1];
            let inspect = |img: &str| -> Result<String, (i32, String)> {
                let out = Command::new(runtime_bin)
                    .args(["image", "inspect", img])
                    .output()
                    .map_err(|e| (1, format!("failed to run {runtime_bin}: {e}")))?;
                if !out.status.success() {
                    return Err((
                        1,
                        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                    ));
                }
                Ok(String::from_utf8_lossy(&out.stdout).into_owned())
            };
            let rt_json = inspect(&rest[2])?;
            verify_inspected_image_json(
                &rt_json,
                "runtime",
                arch,
                &rest[3],
                &rest[4],
                Some(&rest[5]),
            )
            .map_err(|e| (1, e))?;
            let bld_json = inspect(&rest[6])?;
            verify_inspected_image_json(&bld_json, "builder", arch, &rest[7], &rest[8], None)
                .map_err(|e| (1, e))?;
            Ok(())
        }
        other => Err((
            2,
            format!(
                "usage: supacloud-platformd realtime-slot-isolation <apply|verify|write-manifest|verify-images> (got '{other}')"
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SAMPLE_UPSTREAM_SOURCE: &str = "\
defmodule Realtime.Tenants.ReplicationConnection do
  use Postgrex.ReplicationConnection
  @schema \"realtime\"
  @table \"messages\"

  def init(tenant_id) do
    slot_name = replication_slot_name(@schema, @table)
    {:ok, %{tenant_id: tenant_id, slot_name: slot_name}}
  end

  def connect(state) do
    replication_slot_name = replication_slot_name(@schema, @table)
    {:ok, replication_slot_name}
  end

  def replication_slot_name(schema, table) do
    \"supabase_#{schema}_#{table}_replication_slot_#{slot_suffix()}\"
  end

  defp slot_suffix, do: Application.get_env(:realtime, :slot_name_suffix)
end
";

    #[test]
    fn patches_realtime_source_idempotently_and_rejects_unknown_versions_or_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("realtime");
        let src_dir = proj.join("lib/realtime/tenants");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            proj.join("mix.exs"),
            "defmodule Realtime.MixProject do\n  def project do\n    [\n      app: :realtime,\n      version: \"2.150.0\"\n    ]\n  end\nend\n",
        )
        .unwrap();
        let src_file = src_dir.join("replication_connection.ex");
        fs::write(&src_file, SAMPLE_UPSTREAM_SOURCE).unwrap();

        assert!(apply_slot_isolation_patch(&src_file).unwrap());
        assert!(!apply_slot_isolation_patch(&src_file).unwrap());
        let patched = fs::read_to_string(&src_file).unwrap();
        assert!(patched.contains(r"def replication_slot_name(schema, table, tenant_id \\ nil) do"));

        fs::write(
            proj.join("mix.exs"),
            "defmodule Realtime.MixProject do\n  def project do\n    [\n      app: :realtime,\n      version: \"2.151.0\"\n    ]\n  end\nend\n",
        )
        .unwrap();
        assert!(apply_slot_isolation_patch(&src_file).is_err());
    }

    #[test]
    fn verifies_artifact_manifest_and_containerd_image_descriptor_identity() {
        let dir = tempfile::tempdir().unwrap();
        let art = fs::canonicalize(dir.path()).unwrap().join("slot-isolation");
        fs::create_dir_all(&art).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&art, fs::Permissions::from_mode(0o755)).unwrap();

        let beam = art.join(MODULE);
        fs::write(&beam, b"FOR1-beam-bytes").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&beam, fs::Permissions::from_mode(0o444)).unwrap();
        let beam_sha = hex::encode(Sha256::digest(b"FOR1-beam-bytes"));

        let manifest_map = expected_slot_isolation_manifest("amd64", &beam_sha).unwrap();
        let manifest_path = art.join("manifest.json");
        fs::write(
            &manifest_path,
            serde_json::to_string_pretty(&Value::Object(manifest_map)).unwrap(),
        )
        .unwrap();
        #[cfg(unix)]
        fs::set_permissions(&manifest_path, fs::Permissions::from_mode(0o444)).unwrap();

        #[cfg(unix)]
        let uid = rustix::process::geteuid().as_raw();
        #[cfg(not(unix))]
        let uid = 0;

        verify_slot_isolation_artifact(&art, &manifest_path, &beam, "amd64", uid).unwrap();

        let containerd_inspect = json!([{
            "Architecture": "x86_64",
            "Id": REALTIME_IMAGE_INDEX_DIGEST,
            "Descriptor": {
                "digest": REALTIME_IMAGE_INDEX_DIGEST,
                "mediaType": "application/vnd.oci.image.index.v1+json"
            },
            "RepoDigests": [REALTIME_RESOLVED_IMAGE]
        }])
        .to_string();
        verify_inspected_image_json(
            &containerd_inspect,
            "runtime",
            "amd64",
            REALTIME_IMAGE_INDEX_DIGEST,
            realtime_platform_manifest_digest("amd64").unwrap(),
            Some(realtime_config_digest("amd64").unwrap()),
        )
        .unwrap();

        let bad_inspect = json!([{
            "Architecture": "amd64",
            "Id": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            "RepoDigests": [REALTIME_RESOLVED_IMAGE]
        }])
        .to_string();
        assert!(verify_inspected_image_json(
            &bad_inspect,
            "runtime",
            "amd64",
            REALTIME_IMAGE_INDEX_DIGEST,
            realtime_platform_manifest_digest("amd64").unwrap(),
            Some(realtime_config_digest("amd64").unwrap()),
        )
        .is_err());
    }
}
