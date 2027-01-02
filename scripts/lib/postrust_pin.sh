#!/usr/bin/env bash

# Pinned inputs for Postrust v6.0.0.
# The official image is not installed. The host installer and tenant runtime
# default to the published temporary layer below.
# POSTRUST_VERSION=v6.0.0 builds the source archive with the SupaCloud patch
# (multi-schema GraphQL type-name sanitization + signal-only subscription
# notifications) using rustc 1.98.1 (upstream v6.0.0 already incorporates the
# retired null-RPC, '+' query decoding, sqlx 0.9.1, OpenAPI root, and
# PostgREST compatibility fixes from v4.0.0 through v6.0.0).
# Previous v6.0.0+supacloud.1 / v5.1.0 / v3.5.0 / v3.4.0 temporary layers remain explicit rollback artifacts.
# Docs: docs/postrust-v6.0.0-adoption.md

SUPACLOUD_POSTRUST_GITHUB_ORIGIN="https://github.com"
SUPACLOUD_POSTRUST_UPSTREAM_VERSION="v6.0.0"
SUPACLOUD_POSTRUST_SOURCE_URL="${SUPACLOUD_POSTRUST_GITHUB_ORIGIN}/postrust/postrust/archive/refs/tags/${SUPACLOUD_POSTRUST_UPSTREAM_VERSION}.tar.gz"
SUPACLOUD_POSTRUST_SOURCE_SHA256="0bb1f0a7578b2ba0c9767d57841c9b0e2453c03be86d3671802ea11f4de08510"
SUPACLOUD_POSTRUST_PATCH_ID="postrust-v6.0.0-graphql-type-names"
SUPACLOUD_POSTRUST_PATCH_SHA256="6b5f3a7cc17123ab5f107f7af01a2635b5c35342c2c3a9e9fbdca9a1e2442bde"
SUPACLOUD_POSTRUST_RUSTC_VERSION="1.98.1"
SUPACLOUD_POSTRUST_FEATURES="admin-ui,otel"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_X86_64="24ba1338a2d35c5a3247936546429e163fa674d726102af18bdf624582c57aea"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_AARCH64="f00ba576645cef658e1deed96fab8f707958e9d58808b16343448b5d1c4f7407"

# Published temporary layer. It carries the multi-schema GraphQL type-name
# sanitization fix and signal-only subscription NOTIFY payload atop upstream
# v6.0.0 (which ships the v4.0.0-v6.0.0 REST and GraphQL fixes plus null-RPC,
# form-encoded '+' query decoding, and sqlx 0.9.1).
# scripts/build_postrust_temporary_fixes.sh reproduces these digests inside
# rust:1.98.1-bookworm (matching SUPACLOUD_POSTRUST_RUSTC_VERSION).
SUPACLOUD_POSTRUST_TEMPORARY_VERSION="v6.0.0+supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG="postrust-v6.0.0-supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME="postrust-v6.0.0-supacloud.2-linux-amd64.tar.gz"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_URL="${SUPACLOUD_POSTRUST_GITHUB_ORIGIN}/vibeunion/supacloud/releases/download/${SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG}/${SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME}"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256="6d4aa82be751530d98f4b14f1f56f051d6453d8c9daf657a05d2614448b73c47"
SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256="080b4c9df39fa1f26f367d4fcb7cb528d4b534f07e3d2c56c3a6e703866a896d"

# Official v6.0.0 image. SupaCloud does not install this unpatched member.
SUPACLOUD_POSTRUST_UNPATCHED_IMAGE="docker.io/postrust/postrust:v6.0.0"
SUPACLOUD_POSTRUST_UNPATCHED_INDEX_DIGEST="sha256:1a49e6b10d2e87cd8329cc58f69dfcd3d8a8bd505c8a713f7a5470362d332fbc"
SUPACLOUD_POSTRUST_UNPATCHED_MANIFEST_AMD64="sha256:4d240cd45661ce2dbb9749f99609452f0e1dd7868c95d8af0551416cae4e349a"
SUPACLOUD_POSTRUST_UNPATCHED_LAYER_AMD64="sha256:9667812647193fcc11d5e0126fef9836e51ebf0d82045c1ab02e8659df4d491c"
SUPACLOUD_POSTRUST_LAYER_MEMBER="usr/local/bin/postrust"
SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256="4bb6634fd745a83bb2138699aef70d70e79f88d65919806f3bd2f50b39e262d9"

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
