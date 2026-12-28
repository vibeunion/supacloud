//! Web Console archive validation, release extraction, and atomic symlink activation.

use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

pub const WEB_CONSOLE_ASSET: &str = "web-console-build.tar.gz";
const WEB_CONSOLE_MAX_ENTRIES: usize = 10_000;
const WEB_CONSOLE_MAX_EXTRACTED_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebConsoleOwner {
    pub uid: u32,
    pub gid: u32,
}

impl WebConsoleOwner {
    pub fn current() -> Result<Self, String> {
        Ok(Self {
            uid: rustix::process::geteuid().as_raw(),
            gid: rustix::process::getegid().as_raw(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct WebConsoleArchiveInventory {
    pub directories: Vec<String>,
    pub files: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct StagedWebConsole {
    pub release_dir: PathBuf,
    pub tree_sha256: String,
}

#[derive(Debug, Clone)]
pub struct WebConsoleLayoutMigrationState {
    pub current_link: PathBuf,
    pub legacy_dir: Option<PathBuf>,
    pub migrated: bool,
    pub owner: WebConsoleOwner,
    pub parent: PathBuf,
    pub releases_dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct WebConsoleLinkActivationState {
    pub activated: bool,
    pub current_link: PathBuf,
    pub next_link: PathBuf,
    pub owner: WebConsoleOwner,
    pub parent: PathBuf,
    pub previous_target: Option<String>,
    pub target: PathBuf,
}

fn normalize_archive_entry(entry: &str) -> Result<Option<(String, bool)>, String> {
    if entry.is_empty()
        || entry.len() > 1024
        || entry.chars().any(|ch| ch.is_control())
        || entry.contains('\\')
        || entry.starts_with('/')
    {
        return Err(format!(
            "Web Console archive contains an unsafe path: {entry}"
        ));
    }
    if entry == "." || entry == "./" {
        return Ok(None);
    }
    let stripped = entry.strip_prefix("./").unwrap_or(entry);
    if stripped.is_empty() || stripped.starts_with('/') {
        return Err(format!(
            "Web Console archive contains an unsafe path: {entry}"
        ));
    }
    let directory = stripped.ends_with('/');
    let trimmed = if directory {
        &stripped[..stripped.len() - 1]
    } else {
        stripped
    };
    if trimmed.is_empty()
        || trimmed
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(format!(
            "Web Console archive contains an unsafe path: {entry}"
        ));
    }
    let path = Path::new(trimmed);
    for component in path.components() {
        match component {
            Component::Normal(_) => {}
            _ => {
                return Err(format!(
                    "Web Console archive contains an unsafe path: {entry}"
                ))
            }
        }
    }
    Ok(Some((trimmed.to_owned(), directory)))
}

pub fn validate_web_console_archive_entries(
    listed: &str,
    verbose: &str,
) -> Result<WebConsoleArchiveInventory, String> {
    let mut directories = Vec::new();
    let mut files = Vec::new();
    let mut seen = BTreeSet::new();
    let mut saw_root_dir = false;
    for line in listed.lines().filter(|line| !line.is_empty()) {
        let Some((relative, directory)) = normalize_archive_entry(line)? else {
            if saw_root_dir {
                return Err("Web Console archive contains duplicate entries".to_owned());
            }
            saw_root_dir = true;
            continue;
        };
        let normalized = if directory {
            format!("{relative}/")
        } else {
            relative.clone()
        };
        if !seen.insert(normalized) {
            return Err("Web Console archive contains duplicate entries".to_owned());
        }
        if directory {
            directories.push(relative);
        } else {
            files.push(relative);
        }
    }
    if directories.len() + files.len() > WEB_CONSOLE_MAX_ENTRIES {
        return Err("Web Console release materializes too many entries".to_owned());
    }
    if !files.iter().any(|file| file == "index.html") {
        return Err(format!(
            "{WEB_CONSOLE_ASSET} is invalid: index.html not found at archive root"
        ));
    }
    for line in verbose.lines().filter(|line| !line.is_empty()) {
        let first = line.chars().next().unwrap_or('?');
        if first != '-' && first != 'd' {
            return Err(format!(
                "{WEB_CONSOLE_ASSET} contains links or special files"
            ));
        }
    }
    directories.sort();
    files.sort();
    Ok(WebConsoleArchiveInventory { directories, files })
}

fn run_tar_list(archive_path: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("tar")
        .args(args)
        .arg(archive_path)
        .output()
        .map_err(|e| format!("failed to execute tar: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "{WEB_CONSOLE_ASSET} is not a readable gzip tarball: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn verify_archive_expanded_size(archive_path: &Path) -> Result<(), String> {
    let mut child = Command::new("tar")
        .args(["-xOzf"])
        .arg(archive_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to execute tar for expanded-size verification: {e}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "tar stdout unavailable".to_owned())?;
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = stdout
            .read(&mut buffer)
            .map_err(|e| format!("failed reading Web Console expanded archive: {e}"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > WEB_CONSOLE_MAX_EXTRACTED_BYTES {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Web Console archive exceeds the expanded size limit".to_owned());
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Failed to inspect Web Console expanded size".to_owned());
    }
    Ok(())
}

pub fn validate_web_console_archive(
    archive_path: &Path,
) -> Result<WebConsoleArchiveInventory, String> {
    let listed = run_tar_list(archive_path, &["-tzf"])?;
    let verbose = run_tar_list(archive_path, &["-tvzf"])?;
    let inventory = validate_web_console_archive_entries(&listed, &verbose)?;
    verify_archive_expanded_size(archive_path)?;
    Ok(inventory)
}

fn assert_dir_owner(
    path: &Path,
    owner: WebConsoleOwner,
    label: &str,
    exact_mode: bool,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{label} is unavailable: {e}"))?;
    if !meta.file_type().is_dir()
        || meta.file_type().is_symlink()
        || meta.uid() != owner.uid
        || meta.gid() != owner.gid
    {
        return Err(format!(
            "{label} must be a direct directory owned by the upgrade operator"
        ));
    }
    let mode = meta.mode() & 0o7777;
    if mode & 0o022 != 0 {
        return Err(format!("{label} must not be group- or world-writable"));
    }
    if mode & 0o7000 != 0 {
        return Err(format!("{label} contains special mode bits"));
    }
    if exact_mode && mode != 0o755 {
        return Err(format!("{label} mode must be exactly 0755"));
    }
    Ok(())
}

fn ensure_releases_dir(releases_dir: &Path, owner: WebConsoleOwner) -> Result<(), String> {
    let parent = releases_dir
        .parent()
        .ok_or_else(|| "Web Console root is unavailable".to_owned())?;
    assert_dir_owner(parent, owner, "Web Console root", false)?;
    fs::set_permissions(parent, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    assert_dir_owner(parent, owner, "Web Console root", true)?;
    if !releases_dir.exists() {
        fs::create_dir(releases_dir).map_err(|e| e.to_string())?;
    }
    assert_dir_owner(releases_dir, owner, "Web Console releases root", false)?;
    fs::set_permissions(releases_dir, fs::Permissions::from_mode(0o755))
        .map_err(|e| e.to_string())?;
    assert_dir_owner(releases_dir, owner, "Web Console releases root", true)?;
    Ok(())
}

fn tree_entries(
    root: &Path,
    current: &Path,
    owner: WebConsoleOwner,
    final_modes: bool,
    entries: &mut Vec<(String, bool, Vec<u8>)>,
    total_bytes: &mut u64,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(current).map_err(|e| e.to_string())?;
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Err("Web Console release contains an unsafe directory".to_owned());
    }
    if meta.uid() != owner.uid || meta.gid() != owner.gid {
        return Err("Web Console release contains a directory owned by another user".to_owned());
    }
    let mode = meta.mode() & 0o7777;
    if mode & 0o022 != 0 || mode & 0o7000 != 0 {
        return Err("Web Console release contains an unsafe directory mode".to_owned());
    }
    let mut names: Vec<_> = fs::read_dir(current)
        .map_err(|e| e.to_string())?
        .map(|entry| entry.map(|e| e.file_name()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    names.sort();
    for name in names {
        let name_string = name
            .to_str()
            .ok_or_else(|| "Web Console release contains an unsafe filename".to_owned())?
            .to_owned();
        if name_string.is_empty() || name_string.chars().any(char::is_control) {
            return Err("Web Console release contains an unsafe filename".to_owned());
        }
        let child = current.join(&name);
        let relative = current
            .strip_prefix(root)
            .unwrap_or(Path::new(""))
            .join(&name)
            .to_string_lossy()
            .into_owned();
        let child_meta = fs::symlink_metadata(&child).map_err(|e| e.to_string())?;
        if child_meta.file_type().is_dir() {
            tree_entries(root, &child, owner, final_modes, entries, total_bytes)?;
        } else if child_meta.file_type().is_file() {
            if child_meta.nlink() != 1
                || child_meta.uid() != owner.uid
                || child_meta.gid() != owner.gid
            {
                return Err("Web Console release contains a link or foreign file".to_owned());
            }
            let file_mode = child_meta.mode() & 0o7777;
            if file_mode & 0o022 != 0
                || file_mode & 0o7000 != 0
                || (final_modes && file_mode != 0o644)
            {
                return Err("Web Console release contains an unsafe file mode".to_owned());
            }
            let bytes = fs::read(&child).map_err(|e| e.to_string())?;
            *total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            if *total_bytes > WEB_CONSOLE_MAX_EXTRACTED_BYTES {
                return Err("Web Console release exceeds the extracted size limit".to_owned());
            }
            entries.push((relative, false, bytes));
        } else {
            return Err("Web Console release contains a link or special file".to_owned());
        }
        if entries.len() > WEB_CONSOLE_MAX_ENTRIES {
            return Err("Web Console release materializes too many entries".to_owned());
        }
    }
    let rel = current
        .strip_prefix(root)
        .unwrap_or(Path::new("."))
        .to_string_lossy()
        .into_owned();
    entries.push((rel, true, Vec::new()));
    Ok(())
}

pub fn inspect_and_hash_web_console_tree(
    release_dir: &Path,
    owner: WebConsoleOwner,
    final_modes: bool,
) -> Result<(Vec<String>, Vec<String>, String), String> {
    let mut entries = Vec::new();
    let mut total_bytes = 0u64;
    tree_entries(
        release_dir,
        release_dir,
        owner,
        final_modes,
        &mut entries,
        &mut total_bytes,
    )?;
    entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut directories = Vec::new();
    let mut files = Vec::new();
    let mut digest = Sha256::new();
    for (relative, is_dir, bytes) in entries {
        if is_dir {
            if !relative.is_empty() {
                directories.push(relative.clone());
            }
            let digest_relative = if relative.is_empty() {
                "."
            } else {
                relative.as_str()
            };
            digest.update(format!("d\0{digest_relative}\0").as_bytes());
        } else {
            files.push(relative.clone());
            let file_sha = hex::encode(Sha256::digest(&bytes));
            digest.update(format!("f\0{relative}\0{}\0{file_sha}", bytes.len()).as_bytes());
        }
    }
    Ok((directories, files, hex::encode(digest.finalize())))
}

fn assert_web_console_link(
    path: &Path,
    expected_target: Option<&str>,
    owner: WebConsoleOwner,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_symlink() || meta.uid() != owner.uid || meta.gid() != owner.gid {
        return Err("Web Console activation link identity is invalid".to_owned());
    }
    let actual = fs::read_link(path).map_err(|e| e.to_string())?;
    let actual = actual.to_string_lossy().into_owned();
    if expected_target.is_some_and(|expected| expected != actual) {
        return Err("Web Console activation link target is invalid".to_owned());
    }
    Ok(())
}

pub fn read_web_console_link_target(current_link: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(current_link) {
        Ok(meta) => {
            if !meta.file_type().is_symlink() {
                return Err("Web Console current target must be a symbolic link".to_owned());
            }
            let target = fs::read_link(current_link).map_err(|e| e.to_string())?;
            let target = target.to_string_lossy().into_owned();
            if target.is_empty() {
                return Err("Web Console current symbolic link target is empty".to_owned());
            }
            Ok(Some(target))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn assert_managed_web_console_current(
    current_link: &Path,
    releases_dir: &Path,
    owner: WebConsoleOwner,
) -> Result<(), String> {
    let target = read_web_console_link_target(current_link)?
        .ok_or_else(|| "Web Console current symbolic link target is empty".to_owned())?;
    assert_web_console_link(current_link, Some(&target), owner)?;
    let target_path = if Path::new(&target).is_absolute() {
        PathBuf::from(&target)
    } else {
        current_link
            .parent()
            .unwrap_or(Path::new("/"))
            .join(&target)
    };
    let resolved_releases = fs::canonicalize(releases_dir).map_err(|e| e.to_string())?;
    let resolved_target = fs::canonicalize(&target_path).map_err(|e| e.to_string())?;
    let release_name = resolved_target
        .strip_prefix(&resolved_releases)
        .map_err(|_| {
            "Web Console current symbolic link escapes the managed releases directory".to_owned()
        })?;
    if release_name.components().count() != 1 {
        return Err(
            "Web Console current symbolic link escapes the managed releases directory".to_owned(),
        );
    }
    assert_dir_owner(&target_path, owner, "Web Console current release", false)?;
    let index = target_path.join("index.html");
    let index_meta = fs::symlink_metadata(&index).map_err(|e| e.to_string())?;
    if !index_meta.file_type().is_file()
        || index_meta.uid() != owner.uid
        || index_meta.gid() != owner.gid
        || index_meta.mode() & 0o7022 != 0
    {
        return Err("Web Console current release must contain a safe index.html".to_owned());
    }
    Ok(())
}

pub fn prepare_web_console_layout(
    current_link: &Path,
    releases_dir: &Path,
    owner: WebConsoleOwner,
) -> Result<WebConsoleLayoutMigrationState, String> {
    let parent = current_link
        .parent()
        .ok_or_else(|| "Web Console current link must have a parent directory".to_owned())?
        .to_path_buf();
    if releases_dir.parent() != Some(parent.as_path()) {
        return Err(
            "Web Console releases directory must be a direct child of the Web Console root"
                .to_owned(),
        );
    }
    ensure_releases_dir(releases_dir, owner)?;
    match fs::symlink_metadata(current_link) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(WebConsoleLayoutMigrationState {
                current_link: current_link.to_path_buf(),
                legacy_dir: None,
                migrated: false,
                owner,
                parent,
                releases_dir: releases_dir.to_path_buf(),
            })
        }
        Ok(meta) if meta.file_type().is_symlink() => {
            assert_managed_web_console_current(current_link, releases_dir, owner)?;
            Ok(WebConsoleLayoutMigrationState {
                current_link: current_link.to_path_buf(),
                legacy_dir: None,
                migrated: false,
                owner,
                parent,
                releases_dir: releases_dir.to_path_buf(),
            })
        }
        Ok(meta) => {
            if !meta.file_type().is_dir() || meta.uid() != owner.uid || meta.gid() != owner.gid {
                return Err(
                    "Web Console current must be a managed directory or symbolic link".to_owned(),
                );
            }
            let index = current_link.join("index.html");
            if !index.is_file() {
                return Err(
                    "Web Console legacy current directory must contain index.html".to_owned(),
                );
            }
            let legacy_dir = releases_dir.join(format!(
                "legacy-current-{}-{}",
                std::process::id(),
                Uuid::new_v4()
            ));
            fs::rename(current_link, &legacy_dir).map_err(|e| e.to_string())?;
            let next_link = PathBuf::from(format!(
                "{}.legacy-{}",
                current_link.display(),
                Uuid::new_v4()
            ));
            let migration = WebConsoleLayoutMigrationState {
                current_link: current_link.to_path_buf(),
                legacy_dir: Some(legacy_dir.clone()),
                migrated: true,
                owner,
                parent,
                releases_dir: releases_dir.to_path_buf(),
            };
            if let Err(error) = (|| -> Result<(), String> {
                symlink(&legacy_dir, &next_link).map_err(|e| e.to_string())?;
                assert_web_console_link(
                    &next_link,
                    Some(legacy_dir.to_string_lossy().as_ref()),
                    owner,
                )?;
                fs::rename(&next_link, current_link).map_err(|e| e.to_string())?;
                assert_managed_web_console_current(current_link, releases_dir, owner)?;
                Ok(())
            })() {
                let _ = fs::remove_file(&next_link);
                let _ = fs::remove_file(current_link);
                let _ = fs::rename(&legacy_dir, current_link);
                return Err(error);
            }
            Ok(migration)
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn restore_web_console_layout(
    migration: &mut WebConsoleLayoutMigrationState,
) -> Result<(), String> {
    if !migration.migrated {
        return Ok(());
    }
    let Some(legacy_dir) = migration.legacy_dir.clone() else {
        return Ok(());
    };
    let target = read_web_console_link_target(&migration.current_link)?;
    if target.as_deref() != Some(legacy_dir.to_string_lossy().as_ref()) {
        return Err("Web Console legacy layout changed before rollback".to_owned());
    }
    let displaced = PathBuf::from(format!(
        "{}.rollback-{}",
        migration.current_link.display(),
        Uuid::new_v4()
    ));
    fs::rename(&migration.current_link, &displaced).map_err(|e| e.to_string())?;
    if let Err(error) = fs::rename(&legacy_dir, &migration.current_link) {
        let _ = fs::rename(&displaced, &migration.current_link);
        return Err(error.to_string());
    }
    let _ = fs::remove_file(&displaced);
    migration.migrated = false;
    Ok(())
}

pub fn stage_web_console_archive(
    archive_path: &Path,
    version: &str,
    releases_dir: &Path,
    owner: WebConsoleOwner,
) -> Result<StagedWebConsole, String> {
    let inventory = validate_web_console_archive(archive_path)?;
    ensure_releases_dir(releases_dir, owner)?;
    let safe_version: String = version
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let release_dir = releases_dir.join(format!(
        "{safe_version}-{}-{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    fs::create_dir(&release_dir).map_err(|e| e.to_string())?;
    fs::set_permissions(&release_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    std::os::unix::fs::chown(&release_dir, Some(owner.uid), Some(owner.gid))
        .map_err(|e| e.to_string())?;
    let result = (|| -> Result<StagedWebConsole, String> {
        let status = Command::new("tar")
            .arg("--no-same-owner")
            .arg("--no-same-permissions")
            .arg("-xzf")
            .arg(archive_path)
            .arg("-C")
            .arg(&release_dir)
            .status()
            .map_err(|e| format!("failed to execute tar: {e}"))?;
        if !status.success() {
            return Err(format!("Failed to extract {WEB_CONSOLE_ASSET}"));
        }
        let index = release_dir.join("index.html");
        let index_meta = fs::symlink_metadata(&index).map_err(|e| e.to_string())?;
        if !index_meta.file_type().is_file() || index_meta.file_type().is_symlink() {
            return Err(format!(
                "{WEB_CONSOLE_ASSET} is invalid: index.html not found at archive root"
            ));
        }
        let (before_dirs, before_files, before_sha) =
            inspect_and_hash_web_console_tree(&release_dir, owner, false)?;
        if before_dirs != inventory.directories || before_files != inventory.files {
            return Err(
                "Extracted Web Console inventory does not match the verified archive".to_owned(),
            );
        }
        for directory in &before_dirs {
            if !directory.is_empty() && directory != "." {
                let path = release_dir.join(directory);
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
                    .map_err(|e| e.to_string())?;
            }
        }
        for file in &before_files {
            let path = release_dir.join(file);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
                .map_err(|e| e.to_string())?;
        }
        fs::set_permissions(&release_dir, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
        let (directories, files, tree_sha256) =
            inspect_and_hash_web_console_tree(&release_dir, owner, true)?;
        if directories != before_dirs || files != before_files || tree_sha256 != before_sha {
            return Err(
                "Web Console content tree changed while final modes were applied".to_owned(),
            );
        }
        Ok(StagedWebConsole {
            release_dir: release_dir.clone(),
            tree_sha256,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&release_dir);
    }
    result
}

pub fn prepare_web_console_link_activation(
    current_link: &Path,
    target: &Path,
    owner: WebConsoleOwner,
) -> Result<WebConsoleLinkActivationState, String> {
    let parent = current_link
        .parent()
        .ok_or_else(|| "Web Console current link must have a parent directory".to_owned())?
        .to_path_buf();
    assert_dir_owner(&parent, owner, "Web Console root", false)?;
    let previous_target = read_web_console_link_target(current_link)?;
    let next_link = PathBuf::from(format!(
        "{}.next-{}",
        current_link.display(),
        Uuid::new_v4()
    ));
    let target_string = target.to_string_lossy().into_owned();
    if let Err(error) = (|| -> Result<(), String> {
        symlink(target, &next_link).map_err(|e| e.to_string())?;
        assert_web_console_link(&next_link, Some(&target_string), owner)?;
        Ok(())
    })() {
        let _ = fs::remove_file(&next_link);
        return Err(error);
    }
    Ok(WebConsoleLinkActivationState {
        activated: false,
        current_link: current_link.to_path_buf(),
        next_link,
        owner,
        parent,
        previous_target,
        target: target.to_path_buf(),
    })
}

pub fn activate_web_console_link(state: &mut WebConsoleLinkActivationState) -> Result<(), String> {
    let current = read_web_console_link_target(&state.current_link)?;
    if current != state.previous_target {
        return Err("Web Console current target changed before activation".to_owned());
    }
    assert_web_console_link(
        &state.next_link,
        Some(state.target.to_string_lossy().as_ref()),
        state.owner,
    )?;
    fs::rename(&state.next_link, &state.current_link).map_err(|e| e.to_string())?;
    state.activated = true;
    assert_web_console_link(
        &state.current_link,
        Some(state.target.to_string_lossy().as_ref()),
        state.owner,
    )?;
    Ok(())
}

pub fn restore_web_console_link(state: &mut WebConsoleLinkActivationState) -> Result<(), String> {
    if !state.activated {
        return Ok(());
    }
    let current = read_web_console_link_target(&state.current_link)?;
    if current.as_deref() != Some(state.target.to_string_lossy().as_ref()) {
        return Err("Activated Web Console current target changed before rollback".to_owned());
    }
    let Some(previous_target) = state.previous_target.clone() else {
        fs::remove_file(&state.current_link).map_err(|e| e.to_string())?;
        state.activated = false;
        return Ok(());
    };
    let restore_link = PathBuf::from(format!(
        "{}.restore-{}",
        state.current_link.display(),
        Uuid::new_v4()
    ));
    let result = (|| -> Result<(), String> {
        symlink(&previous_target, &restore_link).map_err(|e| e.to_string())?;
        assert_web_console_link(&restore_link, Some(&previous_target), state.owner)?;
        fs::rename(&restore_link, &state.current_link).map_err(|e| e.to_string())?;
        assert_web_console_link(&state.current_link, Some(&previous_target), state.owner)?;
        state.activated = false;
        Ok(())
    })();
    let _ = fs::remove_file(&restore_link);
    result
}

pub fn verify_activated_web_console(
    current_link: &Path,
    staged: &StagedWebConsole,
    owner: WebConsoleOwner,
) -> Result<(), String> {
    let target = read_web_console_link_target(current_link)?
        .ok_or_else(|| "Web Console current symbolic link is missing".to_owned())?;
    if target != staged.release_dir.to_string_lossy() {
        return Err(
            "Activated Web Console target does not match the staged verified release".to_owned(),
        );
    }
    let (_, _, tree_sha256) = inspect_and_hash_web_console_tree(&staged.release_dir, owner, true)?;
    if tree_sha256 != staged.tree_sha256 {
        return Err("Staged Web Console content tree changed before activation".to_owned());
    }
    Ok(())
}

pub fn cleanup_staged_web_console(staged: &StagedWebConsole) {
    let _ = fs::remove_dir_all(&staged.release_dir);
}

#[allow(dead_code)]
fn assert_file_mode(path: &Path, mode: u32) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.mode() & 0o7777 != mode {
        return Err(format!("{} mode must be 0{mode:o}", path.display()));
    }
    Ok(())
}

#[allow(dead_code)]
fn write_exclusive_file(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_safe_archive_entries_and_rejects_traversal_or_links() {
        let inventory = validate_web_console_archive_entries(
            "index.html\nassets/\nassets/app.js\n",
            "-rw-r--r-- 0 0 0 1 Jan 1 00:00 index.html\ndrwxr-xr-x 0 0 0 0 Jan 1 00:00 assets/\n-rw-r--r-- 0 0 0 1 Jan 1 00:00 assets/app.js\n",
        )
        .unwrap();
        assert_eq!(inventory.directories, vec!["assets"]);
        assert_eq!(inventory.files, vec!["assets/app.js", "index.html"]);
        assert!(validate_web_console_archive_entries("../index.html", "-rw-r--r--").is_err());
        assert!(validate_web_console_archive_entries("/index.html", "-rw-r--r--").is_err());
        assert!(validate_web_console_archive_entries(
            "index.html\n",
            "lrwxrwxrwx 0 0 0 1 Jan 1 00:00 index.html -> /etc/passwd"
        )
        .is_err());
        assert!(validate_web_console_archive_entries("assets/a.js\n", "-rw-r--r--").is_err());
    }

    #[test]
    fn validates_dot_slash_archive_entries_and_stages_dot_root_tarball() {
        let inventory = validate_web_console_archive_entries(
            "./\n./index.html\n./_app/\n./_app/app.js\n",
            "drwxr-xr-x 0 0 0 0 Jan 1 00:00 ./\n-rw-r--r-- 0 0 0 1 Jan 1 00:00 ./index.html\ndrwxr-xr-x 0 0 0 0 Jan 1 00:00 ./_app/\n-rw-r--r-- 0 0 0 1 Jan 1 00:00 ./_app/app.js\n",
        )
        .unwrap();
        assert_eq!(inventory.directories, vec!["_app"]);
        assert_eq!(inventory.files, vec!["_app/app.js", "index.html"]);

        assert!(validate_web_console_archive_entries("./../index.html", "-rw-r--r--").is_err());
        assert!(validate_web_console_archive_entries("././index.html", "-rw-r--r--").is_err());
        assert!(validate_web_console_archive_entries(
            "assets/./app.js\nindex.html\n",
            "-rw-r--r--\n-rw-r--r--\n"
        )
        .is_err());
        assert!(validate_web_console_archive_entries(
            "./index.html\nindex.html\n",
            "-rw-r--r--\n-rw-r--r--\n"
        )
        .is_err());
        assert!(validate_web_console_archive_entries(
            "./\n./\n./index.html\n",
            "drwxr-xr-x\ndrwxr-xr-x\n-rw-r--r--\n"
        )
        .is_err());

        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("build");
        fs::create_dir_all(src.join("_app")).unwrap();
        fs::write(src.join("index.html"), b"<html>ok</html>").unwrap();
        fs::write(src.join("_app/app.js"), b"console.log(1);").unwrap();
        let archive = tmp.path().join(WEB_CONSOLE_ASSET);
        let status = Command::new("tar")
            .args(["-czf"])
            .arg(&archive)
            .args(["-C"])
            .arg(&src)
            .arg(".")
            .status()
            .unwrap();
        assert!(status.success());

        let root = tmp.path().join("web-console");
        let releases = root.join("releases");
        fs::create_dir_all(&releases).unwrap();
        let owner = WebConsoleOwner::current().unwrap();
        let staged = stage_web_console_archive(&archive, "0.77.2", &releases, owner).unwrap();
        assert!(staged.release_dir.join("index.html").is_file());
        assert!(staged.release_dir.join("_app/app.js").is_file());
    }

    #[test]
    fn link_activation_and_rollback_preserve_previous_target() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("web-console");
        let releases = root.join("releases");
        fs::create_dir_all(&releases).unwrap();
        let owner = WebConsoleOwner::current().unwrap();
        let old_release = releases.join("old");
        let new_release = releases.join("new");
        fs::create_dir(&old_release).unwrap();
        fs::create_dir(&new_release).unwrap();
        fs::write(old_release.join("index.html"), b"old").unwrap();
        fs::write(new_release.join("index.html"), b"new").unwrap();
        let current = root.join("current");
        symlink(&old_release, &current).unwrap();

        let mut state = prepare_web_console_link_activation(&current, &new_release, owner).unwrap();
        activate_web_console_link(&mut state).unwrap();
        assert_eq!(
            read_web_console_link_target(&current).unwrap().unwrap(),
            new_release.to_string_lossy()
        );
        restore_web_console_link(&mut state).unwrap();
        assert_eq!(
            read_web_console_link_target(&current).unwrap().unwrap(),
            old_release.to_string_lossy()
        );
    }
}
