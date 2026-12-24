use super::*;

#[test]
fn signed_url_tokens_are_bound_to_path_and_expiry() {
    let state = StorageCompatState::new(b"test-secret".to_vec(), 1024);
    let token = state.sign("download:p:bucket:path:123:object");
    assert!(state.verify_signature("download:p:bucket:path:123:object", &token));
    assert!(!state.verify_signature("download:p:bucket:other:123:object", &token));
    assert!(!state.verify_signature("download:p:bucket:path:123:object", "tampered"));
}

#[test]
fn stateless_signed_tokens_survive_restart_without_dashmap() {
    let state1 = StorageCompatState::new(b"restart-secret".to_vec(), 1024);
    let claims = StatelessSignedClaims {
        kind: "download".to_owned(),
        project_ref: "proj1234567890abcdef".to_owned(),
        bucket: "avatars".to_owned(),
        object_name: "u1/pic.png".to_owned(),
        expires_at: now_epoch_secs() + 600,
        scope: "object".to_owned(),
        upsert: false,
    };
    let token = state1.mint_stateless_token(&claims);
    // Simulate process restart with fresh empty DashMap
    let state2 = StorageCompatState::new(b"restart-secret".to_vec(), 1024);
    let verified = state2
        .verify_stateless_token(&token)
        .expect("stateless token verifies across restart");
    assert_eq!(verified.project_ref, "proj1234567890abcdef");
    assert_eq!(verified.bucket, "avatars");
    assert_eq!(verified.object_name, "u1/pic.png");
}

fn test_tus_upload(id: &str, spool_path: PathBuf, updated_at: u64) -> TusUpload {
    TusUpload {
        id: id.to_owned(),
        project_ref: "proj1234567890abcdef".to_owned(),
        role: ApiPrincipalRole::Anon,
        bucket: "avatars".to_owned(),
        object_name: "file.txt".to_owned(),
        content_type: "text/plain".to_owned(),
        cache_control: "3600".to_owned(),
        upsert: false,
        total_size: 10,
        offset: 0,
        spool_path,
        authorization: None,
        apikey: None,
        state: "pending".to_owned(),
        created_at: updated_at,
        updated_at,
    }
}

#[tokio::test]
async fn cleanup_reclaims_expired_tus_spools_and_signed_records() {
    let tmp = tempfile::TempDir::new().unwrap();
    let spool_dir = tmp.path().join("spool");
    tokio::fs::create_dir_all(&spool_dir).await.unwrap();
    let mut state = StorageCompatState::new(b"cleanup-secret".to_vec(), 1024);
    state.tus_spool_dir = spool_dir.clone();
    state.tus_upload_ttl_secs = 60;

    let now = now_epoch_secs();
    let stale_path = spool_dir.join("stale.part");
    let fresh_path = spool_dir.join("fresh.part");
    tokio::fs::write(&stale_path, b"old").await.unwrap();
    tokio::fs::write(&fresh_path, b"new").await.unwrap();
    state.tus_uploads.insert(
        "stale".to_owned(),
        test_tus_upload("stale", stale_path.clone(), now.saturating_sub(120)),
    );
    state.tus_uploads.insert(
        "fresh".to_owned(),
        test_tus_upload("fresh", fresh_path.clone(), now),
    );
    state.signed_urls.insert(
        "old-url".to_owned(),
        SignedTokenRecord {
            token: "old-url".to_owned(),
            project_ref: "proj1234567890abcdef".to_owned(),
            bucket: "avatars".to_owned(),
            object_name: "file.txt".to_owned(),
            expires_at: now.saturating_sub(1),
            scope: "object".to_owned(),
        },
    );
    state.signed_uploads.insert(
        "live-upload".to_owned(),
        SignedUploadRecord {
            token: "live-upload".to_owned(),
            project_ref: "proj1234567890abcdef".to_owned(),
            bucket: "avatars".to_owned(),
            object_name: "file.txt".to_owned(),
            upsert: false,
            expires_at: now + 60,
        },
    );

    let report = state.cleanup_expired_storage_state(now).await;
    assert_eq!(report.expired_uploads, 1);
    assert_eq!(report.expired_signed_records, 1);
    assert_eq!(report.removed_spool_files, 1);
    assert!(!state.tus_uploads.contains_key("stale"));
    assert!(state.tus_uploads.contains_key("fresh"));
    assert!(!state.signed_urls.contains_key("old-url"));
    assert!(state.signed_uploads.contains_key("live-upload"));
    assert!(!stale_path.exists());
    assert!(fresh_path.exists());
}

#[tokio::test]
async fn cleanup_removes_orphan_spool_files_but_keeps_non_part_files() {
    let tmp = tempfile::TempDir::new().unwrap();
    let spool_dir = tmp.path().join("spool");
    tokio::fs::create_dir_all(&spool_dir).await.unwrap();
    let orphan = spool_dir.join("orphan.part");
    let keep = spool_dir.join("keep.txt");
    tokio::fs::write(&orphan, b"orphan").await.unwrap();
    tokio::fs::write(&keep, b"keep").await.unwrap();
    let mut state = StorageCompatState::new(b"cleanup-secret".to_vec(), 1024);
    state.tus_spool_dir = spool_dir;
    state.tus_upload_ttl_secs = 0;
    let report = state.cleanup_expired_storage_state(now_epoch_secs()).await;
    assert_eq!(report.expired_uploads, 0);
    assert_eq!(report.removed_spool_files, 1);
    assert!(!orphan.exists());
    assert!(keep.exists());
}

#[test]
fn parses_tus_metadata_header() {
    let meta = parse_tus_metadata(
        "bucketName YXZhdGFycw==,objectName ZGlyL2ZpbGUudHh0,contentType dGV4dC9wbGFpbg==",
    );
    assert_eq!(meta.get("bucketName").map(String::as_str), Some("avatars"));
    assert_eq!(
        meta.get("objectName").map(String::as_str),
        Some("dir/file.txt")
    );
    assert_eq!(
        meta.get("contentType").map(String::as_str),
        Some("text/plain")
    );
}

#[test]
fn tus_write_lease_guard_resets_stuck_writing_state_on_drop() {
    let state = StorageCompatState::new(b"lease-secret".to_vec(), 1024);
    let mut upload = test_tus_upload("u1", PathBuf::from("/tmp/u1.part"), now_epoch_secs());
    upload.state = "writing".to_owned();
    state.tus_uploads.insert("u1".to_owned(), upload);
    {
        let _guard = TusWriteLeaseGuard::new(&state, "u1".to_owned());
        // Simulate client disconnect dropping the async future without defusing
    }
    assert_eq!(state.tus_uploads.get("u1").unwrap().state, "pending");
}

#[test]
fn signed_transform_url_rejects_parameter_tampering_and_raw_object_downgrade() {
    let state = StorageCompatState::new(b"transform-secret".to_vec(), 1024);
    let mut tf = serde_json::Map::new();
    tf.insert("width".to_owned(), json!(120));
    tf.insert("quality".to_owned(), json!(80));
    let url = mint_relative_signed_download_url(
        &state,
        "proj1234567890abcdef",
        "avatars",
        "u1/pic.png",
        now_epoch_secs() + 300,
        "object",
        Some(&tf),
    );
    assert!(url.starts_with("/render/image/sign/avatars/u1/pic.png?"));
    let qs = url.split_once('?').unwrap().1;
    let headers = HeaderMap::new();

    // Exact signed transform verifies
    assert!(verify_signed_render_query(
        &state,
        &headers,
        "avatars",
        "u1/pic.png",
        Some(qs),
        "render_image",
    )
    .is_ok());

    // Tampering width=120 -> width=9999 fails verification
    let tampered = qs.replace("width=120", "width=9999");
    assert!(verify_signed_render_query(
        &state,
        &headers,
        "avatars",
        "u1/pic.png",
        Some(&tampered),
        "render_image",
    )
    .is_err());

    // Replaying render_image token against raw object scope fails verification
    let mut tok = None;
    let mut exp = None;
    for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
        if k == "token" {
            tok = Some(v.into_owned());
        } else if k == "expiresAt" {
            exp = v.parse::<u64>().ok();
        }
    }
    let parsed_q = SignedUrlQuery {
        token: tok,
        expires_at: exp,
        expires_at_camel: None,
    };
    assert!(verify_signed_download_sync(
        &state,
        &headers,
        "avatars",
        "u1/pic.png",
        &parsed_q,
        Some("object"),
    )
    .is_err());
}

#[tokio::test]
async fn persisted_tus_upload_survives_restart_reconciles_offset_and_omits_plaintext_secrets() {
    let tmp = tempfile::TempDir::new().unwrap();
    let spool_dir = tmp.path().join("tus-spool");
    tokio::fs::create_dir_all(&spool_dir).await.unwrap();

    let upload_id = "proj1234567890abcdef_550e8400-e29b-41d4-a716-446655440000";
    let spool_path = spool_dir.join(format!("{upload_id}.part"));
    // Write 6 bytes to disk while metadata crashed at offset=4 in "writing" state.
    tokio::fs::write(&spool_path, b"hello ").await.unwrap();

    let now = now_epoch_secs();
    let mut upload = test_tus_upload(upload_id, spool_path.clone(), now);
    upload.total_size = 11;
    upload.offset = 4;
    upload.state = "writing".to_owned();
    upload.authorization = Some("Bearer top-secret-user-jwt".to_owned());
    upload.apikey = Some("sb_secret_do_not_persist".to_owned());

    persist_tus_upload_meta(&upload).await.unwrap();
    let meta_path = meta_path_for_spool_path(&spool_path);
    let raw_meta = tokio::fs::read_to_string(&meta_path).await.unwrap();
    assert!(!raw_meta.contains("top-secret-user-jwt"));
    assert!(!raw_meta.contains("sb_secret_do_not_persist"));

    // Simulate process restart with a fresh empty DashMap pointing to the durable spool dir.
    let mut restarted = StorageCompatState::new(b"restart-tus-secret".to_vec(), 1024);
    restarted.tus_spool_dir = spool_dir;
    let count = restarted.hydrate_persisted_uploads_sync(false, now + 5);
    assert_eq!(count, 1);

    let recovered = restarted
        .tus_uploads
        .get(upload_id)
        .expect("persisted TUS session must hydrate across restart");
    assert_eq!(
        recovered.offset, 6,
        "offset must reconcile to actual .part byte length"
    );
    assert_eq!(recovered.total_size, 11);
    assert_eq!(
        recovered.state, "pending",
        "crashed writing state must reset to pending"
    );
    assert!(recovered.authorization.is_none());
    assert!(recovered.apikey.is_none());
}

#[tokio::test]
async fn cleanup_reclaims_persisted_expired_tus_meta_and_part_after_restart() {
    let tmp = tempfile::TempDir::new().unwrap();
    let spool_dir = tmp.path().join("tus-spool");
    tokio::fs::create_dir_all(&spool_dir).await.unwrap();

    let now = now_epoch_secs();
    let stale_id = "proj1234567890abcdef_11111111-2222-3333-4444-555555555555";
    let stale_part = spool_dir.join(format!("{stale_id}.part"));
    tokio::fs::write(&stale_part, b"partial").await.unwrap();
    let stale_upload = test_tus_upload(stale_id, stale_part.clone(), now.saturating_sub(300));
    persist_tus_upload_meta(&stale_upload).await.unwrap();
    let stale_meta = meta_path_for_spool_path(&stale_part);
    assert!(stale_meta.exists());

    // Restart with empty DashMap; cleanup must hydrate .meta.json and remove both .part and .meta.json.
    let mut restarted = StorageCompatState::new(b"cleanup-restart-secret".to_vec(), 1024);
    restarted.tus_spool_dir = spool_dir;
    restarted.tus_upload_ttl_secs = 60;

    let report = restarted.cleanup_expired_storage_state(now).await;
    assert_eq!(report.expired_uploads, 1);
    assert_eq!(report.removed_spool_files, 1);
    assert!(!stale_part.exists());
    assert!(!stale_meta.exists());
}
