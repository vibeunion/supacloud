use cap_std::ambient_authority;
use cap_std::fs::{Dir, OpenOptions};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use supacloud_contracts::ContractError;
use thiserror::Error;
use uuid::Uuid;

pub const MAX_AUTHORITY_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum FsAuthorityError {
    #[error("invalid path or identifier: {0}")]
    InvalidPath(String),
    #[error("symlink or non-regular file rejected at '{0}'")]
    SymlinkOrSpecialRejected(String),
    #[error(
        "compare-and-swap conflict on '{resource}': expected '{expected}', observed '{observed}'"
    )]
    CasConflict {
        resource: String,
        expected: String,
        observed: String,
    },
    #[error("artifact or authority digest mismatch: {0}")]
    DigestMismatch(String),
    #[error("contract validation error: {0}")]
    Contract(#[from] ContractError),
    #[error("I/O failure on '{path}': {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
}

pub fn validate_safe_segment(segment: &str, label: &str) -> Result<(), FsAuthorityError> {
    if segment.is_empty()
        || segment.len() > 128
        || segment == "."
        || segment == ".."
        || segment.contains('/')
        || segment.contains('\\')
        || segment.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(FsAuthorityError::InvalidPath(format!(
            "{label} '{segment}' is unsafe"
        )));
    }
    Ok(())
}

fn validate_relative_subpath(rel: &Path) -> Result<(), FsAuthorityError> {
    if rel.as_os_str().is_empty() {
        return Ok(());
    }
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str().ok_or_else(|| {
                    FsAuthorityError::InvalidPath("non-UTF8 path segment".to_owned())
                })?;
                validate_safe_segment(s, "subpath")?;
            }
            _ => {
                return Err(FsAuthorityError::InvalidPath(format!(
                    "non-normal relative path '{}'",
                    rel.display()
                )));
            }
        }
    }
    Ok(())
}

pub fn ensure_real_directory(dir: &Path, mode: u32) -> Result<(), FsAuthorityError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                    dir.display().to_string(),
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dir).map_err(|source| FsAuthorityError::Io {
                path: dir.display().to_string(),
                source,
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(dir, fs::Permissions::from_mode(mode)).map_err(|source| {
                    FsAuthorityError::Io {
                        path: dir.display().to_string(),
                        source,
                    }
                })?;
            }
            #[cfg(not(unix))]
            let _ = mode;
            if let Some(parent) = dir.parent() {
                let _ = sync_directory(parent);
            }
            Ok(())
        }
        Err(source) => Err(FsAuthorityError::Io {
            path: dir.display().to_string(),
            source,
        }),
    }
}

pub fn sync_directory(dir: &Path) -> Result<(), FsAuthorityError> {
    let cap_dir = open_confined_root(dir)?;
    sync_cap_dir(&cap_dir, dir)
}

fn sync_cap_dir(cap_dir: &Dir, display_path: &Path) -> Result<(), FsAuthorityError> {
    #[cfg(unix)]
    {
        use rustix::fs::{fsync, openat, Mode, OFlags};
        let dir_fd = openat(
            cap_dir,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|err| FsAuthorityError::Io {
            path: display_path.display().to_string(),
            source: std::io::Error::from(err),
        })?;
        fsync(&dir_fd).map_err(|err| FsAuthorityError::Io {
            path: display_path.display().to_string(),
            source: std::io::Error::from(err),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (cap_dir, display_path);
        Ok(())
    }
}

pub fn open_confined_root(root: &Path) -> Result<Dir, FsAuthorityError> {
    let lmeta = fs::symlink_metadata(root).map_err(|source| FsAuthorityError::Io {
        path: root.display().to_string(),
        source,
    })?;
    if lmeta.file_type().is_symlink() || !lmeta.is_dir() {
        return Err(FsAuthorityError::SymlinkOrSpecialRejected(
            root.display().to_string(),
        ));
    }
    Dir::open_ambient_dir(root, ambient_authority()).map_err(|source| {
        if is_symlink_escape_error(&source) {
            FsAuthorityError::SymlinkOrSpecialRejected(root.display().to_string())
        } else {
            FsAuthorityError::Io {
                path: root.display().to_string(),
                source,
            }
        }
    })
}

fn is_symlink_escape_error(err: &std::io::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("symbolic link")
        || msg.contains("symlink")
        || msg.contains("too many levels")
        || msg.contains("outside")
        || err.raw_os_error() == Some(40) // Linux ELOOP
        || err.raw_os_error() == Some(62) // macOS ELOOP
        || err.raw_os_error() == Some(18) // EXDEV
}

fn open_or_create_confined_subdir(
    root: &Path,
    rel_dir: &Path,
    create_if_missing: bool,
    mode: u32,
) -> Result<Option<Dir>, FsAuthorityError> {
    validate_relative_subpath(rel_dir)?;
    if create_if_missing {
        ensure_real_directory(root, 0o750)?;
    } else if !root.exists() {
        return Ok(None);
    }
    let mut current = open_confined_root(root)?;
    let mut current_display = root.to_path_buf();

    for comp in rel_dir.components() {
        let Component::Normal(seg) = comp else {
            return Err(FsAuthorityError::InvalidPath(rel_dir.display().to_string()));
        };
        let seg_str = seg
            .to_str()
            .ok_or_else(|| FsAuthorityError::InvalidPath("non-UTF8 segment".to_owned()))?;
        current_display.push(seg_str);

        match current.symlink_metadata(seg_str) {
            Ok(meta) => {
                if meta.is_symlink() || !meta.is_dir() {
                    return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                        current_display.display().to_string(),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if !create_if_missing {
                    return Ok(None);
                }
                current
                    .create_dir(seg_str)
                    .map_err(|source| FsAuthorityError::Io {
                        path: current_display.display().to_string(),
                        source,
                    })?;
                #[cfg(unix)]
                {
                    use cap_std::fs::{Permissions, PermissionsExt};
                    current
                        .set_permissions(seg_str, Permissions::from_mode(mode))
                        .map_err(|source| FsAuthorityError::Io {
                            path: current_display.display().to_string(),
                            source,
                        })?;
                }
                #[cfg(not(unix))]
                let _ = mode;
                let _ = sync_cap_dir(&current, current_display.parent().unwrap_or(root));
            }
            Err(source) => {
                return Err(if is_symlink_escape_error(&source) {
                    FsAuthorityError::SymlinkOrSpecialRejected(
                        current_display.display().to_string(),
                    )
                } else {
                    FsAuthorityError::Io {
                        path: current_display.display().to_string(),
                        source,
                    }
                });
            }
        }

        current = current.open_dir(seg_str).map_err(|source| {
            if is_symlink_escape_error(&source) {
                FsAuthorityError::SymlinkOrSpecialRejected(current_display.display().to_string())
            } else {
                FsAuthorityError::Io {
                    path: current_display.display().to_string(),
                    source,
                }
            }
        })?;
    }

    Ok(Some(current))
}

/// Confined capability-based read under `root`: traverses every intermediate
/// directory via `cap_std::fs::Dir` (`openat2` / dirfd confinement), rejecting
/// both leaf symlinks and intermediate parent-directory symlink swaps.
pub fn read_confined_regular(
    root: &Path,
    rel_dir: &Path,
    filename: &str,
) -> Result<Option<Vec<u8>>, FsAuthorityError> {
    validate_safe_segment(filename, "filename")?;
    let Some(dir) = open_or_create_confined_subdir(root, rel_dir, false, 0o750)? else {
        return Ok(None);
    };
    let full_display = root.join(rel_dir).join(filename);
    let lmeta = match dir.symlink_metadata(filename) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(if is_symlink_escape_error(&source) {
                FsAuthorityError::SymlinkOrSpecialRejected(full_display.display().to_string())
            } else {
                FsAuthorityError::Io {
                    path: full_display.display().to_string(),
                    source,
                }
            });
        }
    };
    if lmeta.is_symlink() || !lmeta.is_file() {
        return Err(FsAuthorityError::SymlinkOrSpecialRejected(
            full_display.display().to_string(),
        ));
    }
    if lmeta.len() > MAX_AUTHORITY_FILE_BYTES {
        return Err(FsAuthorityError::InvalidPath(format!(
            "authority file '{}' exceeds {} bytes",
            full_display.display(),
            MAX_AUTHORITY_FILE_BYTES
        )));
    }

    let mut file = dir.open(filename).map_err(|source| {
        if is_symlink_escape_error(&source) {
            FsAuthorityError::SymlinkOrSpecialRejected(full_display.display().to_string())
        } else {
            FsAuthorityError::Io {
                path: full_display.display().to_string(),
                source,
            }
        }
    })?;
    let fmeta = file.metadata().map_err(|source| FsAuthorityError::Io {
        path: full_display.display().to_string(),
        source,
    })?;
    if !fmeta.is_file() || fmeta.len() > MAX_AUTHORITY_FILE_BYTES {
        return Err(FsAuthorityError::SymlinkOrSpecialRejected(
            full_display.display().to_string(),
        ));
    }
    let mut buf = Vec::with_capacity(fmeta.len() as usize);
    file.read_to_end(&mut buf)
        .map_err(|source| FsAuthorityError::Io {
            path: full_display.display().to_string(),
            source,
        })?;
    Ok(Some(buf))
}

pub fn atomic_write_confined(
    root: &Path,
    rel_dir: &Path,
    filename: &str,
    content: &[u8],
    mode: u32,
) -> Result<PathBuf, FsAuthorityError> {
    validate_safe_segment(filename, "filename")?;
    let dir = open_or_create_confined_subdir(root, rel_dir, true, 0o750)?
        .ok_or_else(|| FsAuthorityError::InvalidPath(root.display().to_string()))?;
    let target_dir_display = root.join(rel_dir);
    let target_display = target_dir_display.join(filename);

    if let Ok(existing) = dir.symlink_metadata(filename) {
        if existing.is_symlink() || existing.is_dir() {
            return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                target_display.display().to_string(),
            ));
        }
    }

    let tmp_name = format!(".{filename}.{}.tmp", Uuid::new_v4());
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        opts.mode(mode);
    }

    let write_res = (|| -> Result<(), FsAuthorityError> {
        let mut file = dir
            .open_with(&tmp_name, &opts)
            .map_err(|source| FsAuthorityError::Io {
                path: target_dir_display.join(&tmp_name).display().to_string(),
                source,
            })?;
        #[cfg(unix)]
        {
            use cap_std::fs::{Permissions, PermissionsExt};
            file.set_permissions(Permissions::from_mode(mode))
                .map_err(|source| FsAuthorityError::Io {
                    path: target_dir_display.join(&tmp_name).display().to_string(),
                    source,
                })?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        file.write_all(content)
            .map_err(|source| FsAuthorityError::Io {
                path: target_dir_display.join(&tmp_name).display().to_string(),
                source,
            })?;
        file.sync_all().map_err(|source| FsAuthorityError::Io {
            path: target_dir_display.join(&tmp_name).display().to_string(),
            source,
        })?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = dir.remove_file(&tmp_name);
        return Err(err);
    }

    if let Err(source) = dir.rename(&tmp_name, &dir, filename) {
        let _ = dir.remove_file(&tmp_name);
        return Err(FsAuthorityError::Io {
            path: target_display.display().to_string(),
            source,
        });
    }
    sync_cap_dir(&dir, &target_dir_display)?;
    Ok(target_display)
}

pub fn atomic_remove_confined(
    root: &Path,
    rel_dir: &Path,
    filename: &str,
) -> Result<bool, FsAuthorityError> {
    validate_safe_segment(filename, "filename")?;
    let Some(dir) = open_or_create_confined_subdir(root, rel_dir, false, 0o750)? else {
        return Ok(false);
    };
    let target_dir_display = root.join(rel_dir);
    let target_display = target_dir_display.join(filename);
    match dir.symlink_metadata(filename) {
        Ok(meta) => {
            if meta.is_symlink() || !meta.is_file() {
                return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                    target_display.display().to_string(),
                ));
            }
            dir.remove_file(filename)
                .map_err(|source| FsAuthorityError::Io {
                    path: target_display.display().to_string(),
                    source,
                })?;
            sync_cap_dir(&dir, &target_dir_display)?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(FsAuthorityError::Io {
            path: target_display.display().to_string(),
            source,
        }),
    }
}

pub fn read_regular_no_follow(path: &Path) -> Result<Option<Vec<u8>>, FsAuthorityError> {
    let Some(parent) = path.parent() else {
        return Err(FsAuthorityError::InvalidPath(path.display().to_string()));
    };
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return Err(FsAuthorityError::InvalidPath(path.display().to_string()));
    };
    read_confined_regular(parent, Path::new(""), name)
}

pub fn atomic_write_durable(
    dir: &Path,
    filename: &str,
    content: &[u8],
    mode: u32,
) -> Result<PathBuf, FsAuthorityError> {
    atomic_write_confined(dir, Path::new(""), filename, content, mode)
}

pub fn atomic_remove_if_exists(dir: &Path, filename: &str) -> Result<bool, FsAuthorityError> {
    atomic_remove_confined(dir, Path::new(""), filename)
}
