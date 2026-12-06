#!/usr/bin/env bash
set -euo pipefail

ZFS_DATASET="${SUPACLOUD_ZFS_DATASET:-}"
JUICEFS_ROOT="${SUPACLOUD_JUICEFS_ROOT:-}"

validate_ref() {
  local value="$1"
  if [[ ! "$value" =~ ^[a-zA-Z0-9_-]{1,64}$ ]]; then
    echo "Invalid branch/project ref: $value" >&2
    exit 2
  fi
}

validate_zfs_dataset() {
  local ds="$1"
  if [[ -z "$ds" || ! "$ds" =~ ^[a-zA-Z0-9._:/-]+$ || "$ds" == *".."* ]]; then
    return 1
  fi
  return 0
}

validate_juicefs_root() {
  local dir="$1"
  if [[ -z "$dir" || "$dir" == "/" || ! "$dir" =~ ^/[a-zA-Z0-9._/-]+$ || "$dir" == *".."* ]]; then
    return 1
  fi
  return 0
}

has_zfs() {
  command -v zfs >/dev/null 2>&1 \
    && validate_zfs_dataset "$ZFS_DATASET" \
    && zfs list -H -o name "$ZFS_DATASET" >/dev/null 2>&1
}

has_juicefs() {
  command -v juicefs >/dev/null 2>&1 \
    && validate_juicefs_root "$JUICEFS_ROOT" \
    && [[ -d "$JUICEFS_ROOT" ]]
}

cmd="${1:-}"
case "$cmd" in
  probe)
    zfs_ok=false
    juicefs_ok=false
    if has_zfs; then zfs_ok=true; fi
    if has_juicefs; then juicefs_ok=true; fi
    printf '{"zfs_clone_supported":%s,"juicefs_clone_supported":%s,"zfs_dataset":"%s","juicefs_root":"%s"}\n' \
      "$zfs_ok" "$juicefs_ok" "$ZFS_DATASET" "$JUICEFS_ROOT"
    ;;
  zfs_clone)
    src_ref="${2:-}"
    dst_ref="${3:-}"
    validate_ref "$src_ref"
    validate_ref "$dst_ref"
    if ! has_zfs; then
      echo "ZFS CoW backend unavailable (check SUPACLOUD_ZFS_DATASET)" >&2
      exit 3
    fi
    src_ds="${ZFS_DATASET}/${src_ref}"
    dst_ds="${ZFS_DATASET}/${dst_ref}"
    snap="${src_ds}@br_${dst_ref}"
    if ! zfs list -H -o name "$src_ds" >/dev/null 2>&1; then
      echo "Source ZFS dataset not found: ${src_ds}" >&2
      exit 4
    fi
    zfs snapshot "$snap"
    zfs clone "$snap" "$dst_ds"
    mountpoint="$(zfs get -H -o value mountpoint "$dst_ds" 2>/dev/null || echo "")"
    printf '{"backend":"zfs_clone","dataset":"%s","snapshot":"%s","mountpoint":"%s"}\n' \
      "$dst_ds" "$snap" "$mountpoint"
    ;;
  zfs_destroy)
    dst_ref="${2:-}"
    src_ref="${3:-}"
    validate_ref "$dst_ref"
    if ! validate_zfs_dataset "$ZFS_DATASET" || ! command -v zfs >/dev/null 2>&1; then
      exit 0
    fi
    dst_ds="${ZFS_DATASET}/${dst_ref}"
    if zfs list -H -o name "$dst_ds" >/dev/null 2>&1; then
      zfs destroy -r "$dst_ds"
    fi
    if [[ -n "$src_ref" ]]; then
      validate_ref "$src_ref"
      snap="${ZFS_DATASET}/${src_ref}@br_${dst_ref}"
      if zfs list -t snapshot -H -o name "$snap" >/dev/null 2>&1; then
        zfs destroy "$snap" || true
      fi
    fi
    printf '{"destroyed":true,"backend":"zfs_clone","ref":"%s"}\n' "$dst_ref"
    ;;
  juicefs_clone)
    src_ref="${2:-}"
    dst_ref="${3:-}"
    validate_ref "$src_ref"
    validate_ref "$dst_ref"
    if ! has_juicefs; then
      echo "JuiceFS CoW backend unavailable (check SUPACLOUD_JUICEFS_ROOT)" >&2
      exit 3
    fi
    src_path="${JUICEFS_ROOT%/}/${src_ref}"
    dst_path="${JUICEFS_ROOT%/}/${dst_ref}"
    if [[ ! -d "$src_path" ]]; then
      echo "Source JuiceFS directory not found: ${src_path}" >&2
      exit 4
    fi
    juicefs clone -p "$src_path" "$dst_path"
    printf '{"backend":"juicefs_clone","path":"%s"}\n' "$dst_path"
    ;;
  juicefs_destroy)
    dst_ref="${2:-}"
    validate_ref "$dst_ref"
    if ! validate_juicefs_root "$JUICEFS_ROOT"; then
      exit 0
    fi
    dst_path="${JUICEFS_ROOT%/}/${dst_ref}"
    if [[ -d "$dst_path" ]]; then
      rm -rf "$dst_path"
    fi
    printf '{"destroyed":true,"backend":"juicefs_clone","ref":"%s"}\n' "$dst_ref"
    ;;
  *)
    echo "Usage: $0 {probe|zfs_clone|zfs_destroy|juicefs_clone|juicefs_destroy} ..." >&2
    exit 1
    ;;
esac
