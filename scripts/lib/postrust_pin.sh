#!/usr/bin/env bash

# Pinned inputs for Postrust v5.1.0.
# The official image is not installed. The host installer and tenant runtime
# default to the published temporary layer below.
# POSTRUST_VERSION=v5.1.0 builds the source archive with the multi-schema
# GraphQL type-name sanitization patch using rustc 1.98.1 (upstream v5.1.0
# already incorporates null-RPC arguments, '+' URL query decoding, and sqlx 0.9.1).
# Previous v3.5.0 / v3.4.0 temporary layers remain explicit rollback artifacts.
# Docs: docs/postrust-v5.1.0-adoption.md

SUPACLOUD_POSTRUST_GITHUB_ORIGIN="https://github.com"
SUPACLOUD_POSTRUST_UPSTREAM_VERSION="v5.1.0"
SUPACLOUD_POSTRUST_SOURCE_URL="${SUPACLOUD_POSTRUST_GITHUB_ORIGIN}/postrust/postrust/archive/refs/tags/${SUPACLOUD_POSTRUST_UPSTREAM_VERSION}.tar.gz"
SUPACLOUD_POSTRUST_SOURCE_SHA256="32ee492e470842b861aeaf2991ea848c7843cc1994d5dd5e220cded005b7517e"
SUPACLOUD_POSTRUST_PATCH_ID="postrust-v5.1.0-graphql-type-names"
SUPACLOUD_POSTRUST_PATCH_SHA256="8c893f1882fdc5d679afd5b89aec645f0bee5e9476bcbca9fb9bd36954e6fc8e"
SUPACLOUD_POSTRUST_RUSTC_VERSION="1.98.1"
SUPACLOUD_POSTRUST_FEATURES="admin-ui,otel"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_X86_64="24ba1338a2d35c5a3247936546429e163fa674d726102af18bdf624582c57aea"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_AARCH64="f00ba576645cef658e1deed96fab8f707958e9d58808b16343448b5d1c4f7407"

# Published temporary layer. It carries the multi-schema GraphQL type-name
# sanitization fix atop upstream v5.1.0 (which already ships null-RPC,
# form-encoded '+' query decoding, and sqlx 0.9.1).
# scripts/build_postrust_temporary_fixes.sh reproduces these digests inside
# rust:1.98.1-bookworm (matching SUPACLOUD_POSTRUST_RUSTC_VERSION).
SUPACLOUD_POSTRUST_TEMPORARY_VERSION="v5.1.0+supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG="postrust-v5.1.0-supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME="postrust-v5.1.0-supacloud.2-linux-amd64.tar.gz"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_URL="${SUPACLOUD_POSTRUST_GITHUB_ORIGIN}/vibeunion/supacloud/releases/download/${SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG}/${SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME}"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256="c3c2239d4b25756eff5731d543bbeb61c095591ff650826291126d3e719a611e"
SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256="197f034ef74b341f5ed0c8e807328026355df2bde5676b5accac16884985390a"

# Official v5.1.0 image. SupaCloud does not install this unpatched member.
SUPACLOUD_POSTRUST_UNPATCHED_IMAGE="docker.io/postrust/postrust:v5.1.0"
SUPACLOUD_POSTRUST_UNPATCHED_INDEX_DIGEST="sha256:880ce2fe57129b9f844f5b9cc991d33ac917023197f5855632379fa80c4d3967"
SUPACLOUD_POSTRUST_UNPATCHED_MANIFEST_AMD64="sha256:55d22a0ddecf247e4422236e2e3b82befcb7a2dc97442f79fafdac189558d75f"
SUPACLOUD_POSTRUST_UNPATCHED_LAYER_AMD64="sha256:d3fc998f71f7c0f030e27472f8424fd01cf973a1f908d1de63f45c068715b46f"
SUPACLOUD_POSTRUST_LAYER_MEMBER="usr/local/bin/postrust"
SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256="f5eca8796aff0ac937449154170eaf699592803552e9844a78af2b40f79b533c"

# True when the binary beside this stamp is the patched default build.
supacloud_postrust_patch_stamp_matches() {
    local binary_path="$1"
    local stamp="${binary_path}.postrust-patch"
    local patch_id="" patch_sha="" source_sha="" rustc="" features="" actual=""
    [[ -f "$binary_path" && ! -L "$binary_path" && -f "$stamp" && ! -L "$stamp" ]] || return 1
    {
        IFS= read -r patch_id || return 1
        IFS= read -r patch_sha || return 1
        IFS= read -r source_sha || return 1
        IFS= read -r rustc || return 1
        IFS= read -r features || return 1
    } < "$stamp"
    [[ "$patch_id" == "$SUPACLOUD_POSTRUST_PATCH_ID" \
        && "$patch_sha" == "$SUPACLOUD_POSTRUST_PATCH_SHA256" \
        && "$source_sha" == "$SUPACLOUD_POSTRUST_SOURCE_SHA256" \
        && "$rustc" == "$SUPACLOUD_POSTRUST_RUSTC_VERSION" \
        && "$features" == "$SUPACLOUD_POSTRUST_FEATURES" ]] || return 1
    actual=$(sha256sum "$binary_path" | awk '{print $1}' | tr '[:upper:]' '[:lower:]') || return 1
    [[ "$actual" != "$SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256" ]]
}
