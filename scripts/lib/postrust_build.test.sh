#!/usr/bin/env bash
# POSTRUST_VERSION=v6.0.0 applies the multi-schema GraphQL type-name
# sanitization patch to the pinned v6.0.0 archive and does not select the
# official image. The host installer default is the temporary layer; this file
# checks both the source-build and temporary-layer patch invariants.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=postrust_pin.sh
source "${SCRIPT_DIR}/postrust_pin.sh"

patch_file="${SCRIPT_DIR}/../../docs/patches/${SUPACLOUD_POSTRUST_PATCH_ID}.patch"
build_script="${SCRIPT_DIR}/../build_supacloud_postrust.sh"
temp_build_script="${SCRIPT_DIR}/../build_postrust_temporary_fixes.sh"
upgrade_script="${SCRIPT_DIR}/postrust_upgrade.sh"
launcher_script="${SCRIPT_DIR}/postrust_launcher.sh"
dockerfile="${SCRIPT_DIR}/../../docker/self-host/postrust/Dockerfile"
dev_dockerfile="${SCRIPT_DIR}/../../docker/dev/Dockerfile"

[[ -f "$patch_file" && -f "$build_script" && -f "$temp_build_script" && -f "$upgrade_script" && -f "$launcher_script" && -f "$dockerfile" && -f "$dev_dockerfile" ]]
actual_patch=$(sha256sum "$patch_file" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')
[[ "$actual_patch" == "$SUPACLOUD_POSTRUST_PATCH_SHA256" ]]

grep -Fq 'supacloud_build_patched_postrust' "$upgrade_script"
grep -Fq 'supacloud_cargo_build "$POSTRUST_TARGET" --release --locked -p postrust-server' "$build_script"
grep -Fq "$SUPACLOUD_POSTRUST_PATCH_ID" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq 'org.supacloud.postrust.version="v6.0.0"' "$dockerfile"
grep -Fq 'org.supacloud.postrust.patch="postrust-v6.0.0-graphql-type-names"' "$dockerfile"
grep -Fq 'SUPACLOUD_POSTRUST_SKIP_RUST_INSTALL=1' "$dockerfile"
grep -Fq 'FROM rust:1.98.1-bookworm AS postrust-builder' "$dev_dockerfile"
grep -Fq 'postrust-v6.0.0-graphql-type-names.patch' "$dev_dockerfile"
grep -Fq 'PGRST_OPENAPI_ROOT=true' "$launcher_script"
if grep -Fq 'registry-1.docker.io/v2/postrust/postrust/blobs/${SUPACLOUD_POSTRUST_LAYER_AMD64}' "$upgrade_script"; then
    echo "default Postrust upgrade still selects the official image layer" >&2
    exit 1
fi
if grep -Fq "SUPACLOUD_POSTRUST_BINARY_AMD64_SHA256=\"${SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256}\"" "$upgrade_script"; then
    echo "default Postrust upgrade still pins the unpatched official binary" >&2
    exit 1
fi
grep -Fq "$SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq "$SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq 'RUSTUP_TOOLCHAIN: "1.98.1"' "${SCRIPT_DIR}/../../.github/workflows/postrust-temporary-fixes.yml"
grep -Fq 'postrust-v6.0.0-supacloud.2' "${SCRIPT_DIR}/../../.github/workflows/postrust-temporary-fixes.yml"
grep -Fq '"scripts/lib/postrust_pin.sh"' "${SCRIPT_DIR}/../../.github/workflows/postrust-temporary-fixes.yml"
grep -Fq 'Verify built layer digests match scripts/lib/postrust_pin.sh' "${SCRIPT_DIR}/../../.github/workflows/postrust-temporary-fixes.yml"
grep -Fq 'install Rust 1.98.1' "$temp_build_script"
grep -Fq 'postrust-v6.0.0-graphql-type-names.patch' "$temp_build_script"
grep -Fq 'SUPACLOUD_POSTRUST_RUSTC_VERSION="1.98.1"' "${SCRIPT_DIR}/postrust_pin.sh"

cache_dir="${TMPDIR:-/tmp}/supacloud-postrust-patch-test"
mkdir -p "$cache_dir"
archive="${cache_dir}/postrust-${SUPACLOUD_POSTRUST_UPSTREAM_VERSION}.tar.gz"
if [[ ! -f "$archive" ]] || [[ "$(sha256sum "$archive" | awk '{print $1}')" != "$SUPACLOUD_POSTRUST_SOURCE_SHA256" ]]; then
    temporary=$(mktemp "${cache_dir}/postrust.partial.XXXXXX")
    curl -fL --proto '=https' --proto-redir '=https' \
        --retry 3 --retry-delay 2 --retry-max-time 180 \
        --connect-timeout 20 --max-time 180 \
        -o "$temporary" "$SUPACLOUD_POSTRUST_SOURCE_URL"
    actual_source=$(sha256sum "$temporary" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')
    [[ "$actual_source" == "$SUPACLOUD_POSTRUST_SOURCE_SHA256" ]]
    mv -f "$temporary" "$archive"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work"
src="${work}/postrust-${SUPACLOUD_POSTRUST_UPSTREAM_VERSION#v}"
patch -p1 --forward --dry-run -d "$src" -i "$patch_file" >/dev/null
patch -p1 --forward --batch -d "$src" -i "$patch_file" >/dev/null

# Verify upstreamed fixes remain present in v6.0.0 (null-RPC, '+' query decoding, sqlx 0.9.1)
grep -Fq 'if v.is_null()' "${src}/crates/postrust-core/src/plan/call_plan.rs"
grep -Fq 'SqlParam::Null' "${src}/crates/postrust-core/src/query/builder.rs"
grep -Fq "value.replace('+', \" \")" "${src}/crates/postrust-core/src/api_request/query_params.rs"
grep -Fq 'test_parse_select_decodes_plus_as_space' "${src}/crates/postrust-core/src/api_request/query_params.rs"
grep -Fq 'PGRST_ROLE_SETTINGS' "${src}/crates/postrust-core/src/config.rs"
awk '/^name = "sqlx"$/{getline; if ($0 == "version = \"0.9.1\"") found=1} END{exit !found}' "${src}/Cargo.lock"
if awk '/^name = "sqlx"$/{getline; if ($0 == "version = \"0.9.0\"") found=1} END{exit !found}' "${src}/Cargo.lock"; then
    echo "v6.0.0 Cargo.lock unexpectedly pins sqlx 0.9.0" >&2
    exit 1
fi
if grep -Fq 'serde_json::Value::Null => String::new()' "${src}/crates/postrust-core/src/plan/call_plan.rs"; then
    echo "v6.0.0 call_plan.rs unexpectedly maps JSON null to an empty string" >&2
    exit 1
fi

# Verify the upstreamed realtime notify payload fix is part of the unified patch
grep -Fq "jsonb_build_object(" "${src}/crates/postrust-graphql/src/subscription/broker.rs"
grep -Fq "'operation', TG_OP" "${src}/crates/postrust-graphql/src/subscription/broker.rs"
grep -Fq "wide row insert should not exceed pg_notify payload limit" "${src}/crates/postrust-graphql/tests/subscription_integration.rs"
if grep -Fq "'old', row_to_json(OLD)" "${src}/crates/postrust-graphql/src/subscription/broker.rs"; then
    echo "v6.0.0 patch still serializes row data into pg_notify payloads" >&2
    exit 1
fi

# Verify our retained multi-schema GraphQL type-name sanitization patch applied cleanly
grep -Fq 'GRAPHQL_TYPE_PREFIX' "${src}/crates/postrust-graphql/src/types.rs"
grep -Fq 'fn graphql_type_name(' "${src}/crates/postrust-graphql/src/types.rs"
grep -Fq 'fn sanitized_type_name(' "${src}/crates/postrust-graphql/src/types.rs"
grep -Fq 'sanitized_type_name' "${src}/crates/postrust-graphql/src/handler.rs"
grep -Fq 'The PostgreSQL `{}` type.' "${src}/crates/postrust-graphql/src/handler.rs"
grep -Fq 'a_sanitized_row_type_scalar_does_not_replace_its_table_object' "${src}/crates/postrust-graphql/src/handler.rs"
grep -Fq 'a_scalar_description_does_not_take_its_array_spelling' "${src}/crates/postrust-graphql/src/handler.rs"
if grep -Fq 'pub source_type: Option<String>' "${src}/crates/postrust-graphql/src/schema/object.rs"; then
    echo "v6.0.0 patch still contains the nondeterministic scalar source_type field" >&2
    exit 1
fi

echo "Postrust GraphQL type-name patch applies cleanly to pinned v6.0.0 source"
