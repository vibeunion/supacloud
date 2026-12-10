#!/usr/bin/env bash

# Pinned inputs for Postrust v3.5.0.
# The official image is not installed. The host installer and tenant runtime
# default to the published temporary layer below.
# POSTRUST_VERSION=v3.5.0 builds the source archive with the null-RPC,
# form-encoded query-string, and sqlx 0.9.1 compatibility patch using rustc 1.98.1.
# The previous v3.4.0 temporary layer is an explicit rollback artifact.
# Docs: docs/postrust-v3.5.0-adoption.md

SUPACLOUD_POSTRUST_UPSTREAM_VERSION="v3.5.0"
SUPACLOUD_POSTRUST_SOURCE_URL="https://github.com/postrust/postrust/archive/refs/tags/v3.5.0.tar.gz"
SUPACLOUD_POSTRUST_SOURCE_SHA256="0faba77399e71d9ca1861063d7872c970f2a0187165c8ea07e01d7dbb51057b9"
SUPACLOUD_POSTRUST_PATCH_ID="postrust-v3.5.0-null-rpc-plus-query"
SUPACLOUD_POSTRUST_PATCH_SHA256="ccc712814e32b7514e5fe3b31a7017c8bd294c8d7ef376b930712c31df4d6db1"
SUPACLOUD_POSTRUST_RUSTC_VERSION="1.98.1"
SUPACLOUD_POSTRUST_FEATURES="admin-ui,otel"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_X86_64="24ba1338a2d35c5a3247936546429e163fa674d726102af18bdf624582c57aea"
SUPACLOUD_POSTRUST_RUST_DIST_SHA256_AARCH64="f00ba576645cef658e1deed96fab8f707958e9d58808b16343448b5d1c4f7407"

# Published temporary layer. It carries the null-RPC, form-encoded query-string
# and GraphQL type-name fixes. scripts/build_postrust_temporary_fixes.sh
# reproduces these digests with Rust 1.94.1. That toolchain is not
# SUPACLOUD_POSTRUST_RUSTC_VERSION.
SUPACLOUD_POSTRUST_TEMPORARY_VERSION="v3.5.0+supacloud.1"
SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG="postrust-v3.5.0-supacloud.1"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_URL="https://github.com/vibeunion/supacloud/releases/download/postrust-v3.5.0-supacloud.1/postrust-v3.5.0-supacloud.1-linux-amd64.tar.gz"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256="6effe24d78562bac5642ac5cbde4bea0c654b3bad2a0e94acbe43d63395583ff"
SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256="917525d89f2fdd74ab2de9280c7066c07b6fe6216623a04f2e083ad62b144760"

# Official v3.5.0 image. SupaCloud does not install this unpatched member.
SUPACLOUD_POSTRUST_UNPATCHED_IMAGE="docker.io/postrust/postrust:v3.5.0"
SUPACLOUD_POSTRUST_UNPATCHED_INDEX_DIGEST="sha256:9a784c0345cbc4e7c6e129f4bc63b24347d82d9491afb9daef8c9fecc52fd7df"
SUPACLOUD_POSTRUST_UNPATCHED_MANIFEST_AMD64="sha256:29f786a16615b02a7763ec14898e1351fbaaca35c4f86d838eb2430596824abe"
SUPACLOUD_POSTRUST_UNPATCHED_LAYER_AMD64="sha256:8723c8da80d21fa3fa511b1f6d4b723d7f9434148da46f3ba14aef58a3c279ba"
SUPACLOUD_POSTRUST_LAYER_MEMBER="usr/local/bin/postrust"
SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256="286d7268b39bfed6542baf47222c395c2924e7aa903f536fd89fcb7781f5a1aa"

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
