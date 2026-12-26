#!/usr/bin/env bash
# Idempotent, symlink-rejecting filesystem migration from legacy `supa-<ref>`
# tenant storage directories to native Rust `supacloud-<ref>` directories.
#
# Note: Native Rust `supacloud-data-gateway` refuses symlinks (`O_NOFOLLOW` +
# `cap-std` confinement), so this script moves/merges real directories and
# regular files instead of creating compatibility symlinks.
#
# Usage:
#   scripts/migrate_storage_tenant_prefix.sh --dry-run [--mount-point /data/storage] [--project-ref <ref>]
#   sudo scripts/migrate_storage_tenant_prefix.sh --apply [--mount-point /data/storage] [--project-ref <ref>]
set -euo pipefail

MODE="dry-run"
MOUNT_POINT="${STORAGE_MOUNT_POINT:-}"
FILTER_REF=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) MODE="dry-run"; shift ;;
        --apply) MODE="apply"; shift ;;
        --mount-point) MOUNT_POINT="${2:-}"; shift 2 ;;
        --project-ref) FILTER_REF="${2:-}"; shift 2 ;;
        -h|--help)
            cat <<'EOF'
Usage: scripts/migrate_storage_tenant_prefix.sh [--dry-run | --apply] [--mount-point <dir>] [--project-ref <ref>]

Migrates legacy `<mount_point>/supa-<ref>` tenant directories to `<mount_point>/supacloud-<ref>`.
- Rejects symbolic links at `<mount_point>` or anywhere inside `supa-<ref>` / `supacloud-<ref>`.
- Performs an atomic directory rename when `supacloud-<ref>` does not exist yet.
- Merges regular files without overwriting newer files in `supacloud-<ref>` when both exist.
EOF
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

resolve_mount_point() {
    if [[ -n "$MOUNT_POINT" ]]; then
        printf '%s' "$MOUNT_POINT"
        return 0
    fi
    local env_file val
    for env_file in /etc/supabase/data-gateway.env /etc/supabase/management-api.env /etc/supabase/supacloud-credentials.env; do
        [[ -f "$env_file" ]] || continue
        val="$(python3 - "$env_file" <<'PY'
import re
import sys
from pathlib import Path

p = Path(sys.argv[1])
pat = re.compile(r'^\s*(?:export\s+)?STORAGE_MOUNT_POINT=(.*)$')
for line in p.read_text().splitlines():
    m = pat.match(line)
    if not m:
        continue
    v = m.group(1).strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
        v = v[1:-1]
    if v:
        print(v, end="")
        break
PY
)"
        if [[ -n "$val" ]]; then
            printf '%s' "$val"
            return 0
        fi
    done
    if [[ -d /data/storage && ! -d /var/supacloud/storage ]]; then
        printf '/data/storage'
    else
        printf '/var/supacloud/storage'
    fi
}

TARGET_MOUNT="$(resolve_mount_point)"

python3 - "$MODE" "$TARGET_MOUNT" "$FILTER_REF" <<'PY'
import filecmp
import os
import re
import shutil
import stat
import sys
from pathlib import Path

mode, raw_mount, filter_ref = sys.argv[1], sys.argv[2], sys.argv[3].strip()
apply_changes = mode == "apply"

if not raw_mount or not raw_mount.startswith("/"):
    raise SystemExit(f"ERROR: mount point must be an absolute path: {raw_mount!r}")

mount = Path(raw_mount)
if not os.path.lexists(mount):
    print(f"[INFO] Mount point {mount} does not exist; nothing to migrate.")
    raise SystemExit(0)

mount_st = os.lstat(mount)
if stat.S_ISLNK(mount_st.st_mode):
    raise SystemExit(f"ERROR: refusing migration on symlink mount point: {mount}")
if not stat.S_ISDIR(mount_st.st_mode):
    raise SystemExit(f"ERROR: mount point is not a directory: {mount}")
mount = mount.resolve(strict=True)

ref_pattern = re.compile(r"^[a-z0-9][a-z0-9_-]{1,62}$")

def assert_tree_has_no_symlinks(root: Path) -> None:
    root_st = os.lstat(root)
    if stat.S_ISLNK(root_st.st_mode):
        raise SystemExit(f"ERROR: symlink detected at {root}; aborting.")
    if not stat.S_ISDIR(root_st.st_mode):
        raise SystemExit(f"ERROR: expected directory at {root}; aborting.")
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for name in [*dirnames, *filenames]:
            cand = base / name
            cst = os.lstat(cand)
            if stat.S_ISLNK(cst.st_mode):
                raise SystemExit(f"ERROR: symlink detected inside storage tree at {cand}; aborting.")

renamed_dirs = 0
merged_files = 0
deduped_files = 0
conflicts = 0

entries = sorted(os.listdir(mount))
for name in entries:
    if not name.startswith("supa-") or name.startswith("supacloud-"):
        continue
    raw_ref = name[len("supa-"):]
    if not ref_pattern.match(raw_ref):
        continue
    norm_ref = raw_ref.replace("_", "-")
    if filter_ref and filter_ref not in (raw_ref, norm_ref):
        continue

    src_dir = mount / name
    dst_dir = mount / f"supacloud-{norm_ref}"
    assert_tree_has_no_symlinks(src_dir)

    if not os.path.lexists(dst_dir):
        if apply_changes:
            os.replace(src_dir, dst_dir)
            print(f"[APPLY] Renamed {src_dir} -> {dst_dir}")
        else:
            print(f"[DRY-RUN] Would rename {src_dir} -> {dst_dir}")
        renamed_dirs += 1
        continue

    assert_tree_has_no_symlinks(dst_dir)

    for dirpath, _dirnames, filenames in os.walk(src_dir, topdown=False, followlinks=False):
        cur_src = Path(dirpath)
        rel_dir = cur_src.relative_to(src_dir)
        cur_dst = dst_dir / rel_dir

        for fname in sorted(filenames):
            src_file = cur_src / fname
            dst_file = cur_dst / fname
            src_st = os.lstat(src_file)
            if not stat.S_ISREG(src_st.st_mode):
                continue
            if not os.path.lexists(dst_file):
                if apply_changes:
                    cur_dst.mkdir(parents=True, exist_ok=True)
                    try:
                        os.replace(src_file, dst_file)
                    except OSError:
                        shutil.copy2(src_file, dst_file)
                        os.unlink(src_file)
                    print(f"[APPLY] Moved {src_file} -> {dst_file}")
                else:
                    print(f"[DRY-RUN] Would move {src_file} -> {dst_file}")
                merged_files += 1
            else:
                dst_st = os.lstat(dst_file)
                if stat.S_ISLNK(dst_st.st_mode) or not stat.S_ISREG(dst_st.st_mode):
                    raise SystemExit(f"ERROR: non-regular target collision at {dst_file}")
                if src_st.st_size == dst_st.st_size and filecmp.cmp(src_file, dst_file, shallow=False):
                    if apply_changes:
                        os.unlink(src_file)
                        print(f"[APPLY] Removed identical legacy duplicate {src_file}")
                    else:
                        print(f"[DRY-RUN] Would remove identical legacy duplicate {src_file}")
                    deduped_files += 1
                else:
                    print(
                        f"[CONFLICT] Keeping newer target {dst_file}; retaining differing legacy file {src_file}",
                        file=sys.stderr,
                    )
                    conflicts += 1

        if apply_changes:
            try:
                if not os.listdir(cur_src):
                    os.rmdir(cur_src)
            except OSError:
                pass

summary_mode = "APPLY" if apply_changes else "DRY-RUN"
print(
    f"[{summary_mode} SUMMARY] mount={mount} renamed_dirs={renamed_dirs} "
    f"merged_files={merged_files} deduped_files={deduped_files} conflicts={conflicts}"
)
if conflicts > 0:
    raise SystemExit(3)
PY
