use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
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
    let dir_file = File::open(dir).map_err(|source| FsAuthorityError::Io {
        path: dir.display().to_string(),
        source,
    })?;
    dir_file.sync_all().map_err(|source| FsAuthorityError::Io {
        path: dir.display().to_string(),
        source,
    })
}

pub fn read_regular_no_follow(path: &Path) -> Result<Option<Vec<u8>>, FsAuthorityError> {
    let lmeta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(FsAuthorityError::Io {
                path: path.display().to_string(),
                source,
            });
        }
    };
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(FsAuthorityError::SymlinkOrSpecialRejected(
            path.display().to_string(),
        ));
    }
    if lmeta.len() > MAX_AUTHORITY_FILE_BYTES {
        return Err(FsAuthorityError::InvalidPath(format!(
            "authority file '{}' exceeds {} bytes",
            path.display(),
            MAX_AUTHORITY_FILE_BYTES
        )));
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }

    let mut file = opts.open(path).map_err(|source| {
        #[cfg(unix)]
        if source.raw_os_error() == Some(libc::ELOOP) {
            return FsAuthorityError::SymlinkOrSpecialRejected(path.display().to_string());
        }
        FsAuthorityError::Io {
            path: path.display().to_string(),
            source,
        }
    })?;

    let fmeta = file.metadata().map_err(|source| FsAuthorityError::Io {
        path: path.display().to_string(),
        source,
    })?;
    if !fmeta.is_file() || fmeta.len() > MAX_AUTHORITY_FILE_BYTES {
        return Err(FsAuthorityError::SymlinkOrSpecialRejected(
            path.display().to_string(),
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if lmeta.dev() != fmeta.dev() || lmeta.ino() != fmeta.ino() {
            return Err(FsAuthorityError::SymlinkOrSpecialRejected(format!(
                "inode race detected reading '{}'",
                path.display()
            )));
        }
    }

    let mut buf = Vec::with_capacity(fmeta.len() as usize);
    file.read_to_end(&mut buf)
        .map_err(|source| FsAuthorityError::Io {
            path: path.display().to_string(),
            source,
        })?;
    Ok(Some(buf))
}

struct TempCleanupGuard {
    path: PathBuf,
    armed: bool,
}

impl Drop for TempCleanupGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn atomic_write_durable(
    dir: &Path,
    filename: &str,
    content: &[u8],
    mode: u32,
) -> Result<PathBuf, FsAuthorityError> {
    validate_safe_segment(filename, "filename")?;
    ensure_real_directory(dir, 0o750)?;

    let target_path = dir.join(filename);
    if let Ok(existing_meta) = fs::symlink_metadata(&target_path) {
        if existing_meta.file_type().is_symlink() || existing_meta.is_dir() {
            return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                target_path.display().to_string(),
            ));
        }
    }

    let tmp_name = format!(".{filename}.{}.tmp", Uuid::new_v4());
    let tmp_path = dir.join(tmp_name);
    let mut guard = TempCleanupGuard {
        path: tmp_path.clone(),
        armed: true,
    };

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }

    {
        let mut file = opts
            .open(&tmp_path)
            .map_err(|source| FsAuthorityError::Io {
                path: tmp_path.display().to_string(),
                source,
            })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(mode))
                .map_err(|source| FsAuthorityError::Io {
                    path: tmp_path.display().to_string(),
                    source,
                })?;
        }
        #[cfg(not(unix))]
        let _ = mode;

        file.write_all(content)
            .map_err(|source| FsAuthorityError::Io {
                path: tmp_path.display().to_string(),
                source,
            })?;
        file.sync_all().map_err(|source| FsAuthorityError::Io {
            path: tmp_path.display().to_string(),
            source,
        })?;
    }

    fs::rename(&tmp_path, &target_path).map_err(|source| FsAuthorityError::Io {
        path: target_path.display().to_string(),
        source,
    })?;
    guard.armed = false;
    sync_directory(dir)?;
    Ok(target_path)
}

pub fn atomic_remove_if_exists(dir: &Path, filename: &str) -> Result<bool, FsAuthorityError> {
    validate_safe_segment(filename, "filename")?;
    let target = dir.join(filename);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(FsAuthorityError::SymlinkOrSpecialRejected(
                    target.display().to_string(),
                ));
            }
            fs::remove_file(&target).map_err(|source| FsAuthorityError::Io {
                path: target.display().to_string(),
                source,
            })?;
            sync_directory(dir)?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(FsAuthorityError::Io {
            path: target.display().to_string(),
            source,
        }),
    }
}
