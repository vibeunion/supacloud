#![forbid(unsafe_code)]

pub mod authority;
pub mod function_retention;
pub mod safe_fs;
pub mod tenant_env;

pub use authority::{
    FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore, SnapshotFileStore,
    StoredFrontendActiveAuthority, StoredFunctionMemberEntry, StoredFunctionReleaseAuthority,
    DATA_PLANE_SNAPSHOT_FILE, FRONTEND_ACTIVE_RELEASE_FILE, FRONTEND_ACTIVE_RELEASE_SCHEMA,
    PROJECT_FUNCTION_RELEASE_FILE, PROJECT_FUNCTION_RELEASE_SCHEMA,
};
pub use function_retention::{
    prune_function_slug, prune_function_versions, prune_function_versions_at,
    FunctionRetentionPolicy, FunctionRetentionReport, RemovedFunctionVersion,
    DEFAULT_FUNCTION_PENDING_MAX_AGE_SECS, DEFAULT_FUNCTION_VERSION_RETENTION,
    FUNCTION_PENDING_MAX_AGE_ENV, FUNCTION_VERSION_RETENTION_ENV,
};
pub use safe_fs::{
    atomic_remove_confined, atomic_remove_if_exists, atomic_write_confined, atomic_write_durable,
    ensure_real_directory, open_confined_root, read_confined_regular, read_regular_no_follow,
    sync_directory, validate_safe_segment, FsAuthorityError, MAX_AUTHORITY_FILE_BYTES,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::collections::BTreeMap;
    use supacloud_contracts::{stable_sha256, DataPlaneSnapshot};
    use tempfile::tempdir;

    #[test]
    fn function_and_frontend_cas_enforce_authority_and_idempotent_replay() {
        let root = tempdir().expect("tempdir");
        let fn_store = FunctionAuthorityStore::new(root.path().join("functions"));
        let project_ref = "vxmnblbzsxzutzrjntyu";
        let mut1 = "11111111-1111-4111-8111-111111111111";
        let mut2 = "22222222-2222-4222-8222-222222222222";
        let fp1 = "a".repeat(64);
        let fp2 = "b".repeat(64);

        let mut members = BTreeMap::new();
        members.insert(
            "api".to_owned(),
            StoredFunctionMemberEntry {
                slug: "api".to_owned(),
                version: "1".to_owned(),
                activation_id: mut1.to_owned(),
                artifact_sha256: "c".repeat(64),
            },
        );
        let rel1 =
            StoredFunctionReleaseAuthority::build(project_ref, mut1, None, &fp1, members.clone())
                .expect("build rel1");

        fn_store
            .compare_and_swap_active(None, &rel1)
            .expect("first CAS should succeed");
        // Idempotent replay with identical mutation_id & fingerprint succeeds
        fn_store
            .compare_and_swap_active(None, &rel1)
            .expect("idempotent replay must succeed");

        // Stale expected_release_id must fail with CasConflict
        let rel2 =
            StoredFunctionReleaseAuthority::build(project_ref, mut2, Some(&rel1), &fp2, members)
                .expect("build rel2");
        let err = fn_store
            .compare_and_swap_active(None, &rel2)
            .expect_err("stale CAS must fail");
        assert!(matches!(err, FsAuthorityError::CasConflict { .. }));

        // Exact expected_release_id succeeds
        fn_store
            .compare_and_swap_active(Some(mut1), &rel2)
            .expect("valid CAS upgrade must succeed");
        assert_eq!(
            fn_store
                .read_active(project_ref)
                .unwrap()
                .unwrap()
                .activation_generation,
            2
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_authority_is_rejected_with_o_nofollow() {
        use std::os::unix::fs::symlink;

        let root = tempdir().expect("tempdir");
        let real_file = root.path().join("outside.json");
        std::fs::write(&real_file, b"{}").expect("write outside");
        let link_file = root.path().join("linked.json");
        symlink(&real_file, &link_file).expect("symlink");

        let err = read_regular_no_follow(&link_file).expect_err("symlink must be rejected");
        assert!(matches!(err, FsAuthorityError::SymlinkOrSpecialRejected(_)));

        // Middle-directory symlink escape must ALSO be rejected by cap-std dirfd traversal!
        let outside_dir = tempdir().expect("outside dir");
        std::fs::write(outside_dir.path().join(".project-release.json"), b"{}").unwrap();
        let functions_root = root.path().join("functions");
        std::fs::create_dir_all(&functions_root).unwrap();
        symlink(
            outside_dir.path(),
            functions_root.join("vxmnblbzsxzutzrjntyu"),
        )
        .unwrap();
        let store = FunctionAuthorityStore::new(&functions_root);
        let mid_err = store
            .read_active("vxmnblbzsxzutzrjntyu")
            .expect_err("middle-directory symlink escape must be rejected");
        assert!(matches!(
            mid_err,
            FsAuthorityError::SymlinkOrSpecialRejected(_)
        ));
    }

    #[test]
    fn postrust_pointer_and_signed_snapshot_roundtrip_cleanly() {
        let root = tempdir().expect("tempdir");
        let pr_store = PostrustPointerStore::new(root.path().join("tenants"));
        let target1 = pr_store
            .activate_generation(
                "vxmnblbzsxzutzrjntyu",
                "# Managed by SupaCloud Management API.\ndb-schemas = \"public\"\n",
                None,
            )
            .expect("activate generation 1");
        assert_eq!(
            pr_store
                .read_pointer_target("vxmnblbzsxzutzrjntyu")
                .unwrap(),
            Some(target1.clone())
        );

        let snap_store = SnapshotFileStore::new(root.path().join("state"));
        let key = b"supacloud-snapshot-hmac-key-2026-test";
        let mut snap =
            DataPlaneSnapshot::unsigned(7, "2026-12-19T03:30:00.000Z", false, BTreeMap::new());
        snap_store
            .publish_signed(&mut snap, key)
            .expect("publish signed snapshot");
        let loaded = snap_store
            .load_verified(key)
            .expect("load verified")
            .expect("snapshot exists");
        assert_eq!(loaded.generation, 7);
        assert!(snap_store
            .load_verified(b"wrong-key-with-16-bytes!!")
            .is_err());
    }

    #[test]
    fn project_release_reads_legacy_edge_format_and_writes_dual_format() {
        let root = tempdir().expect("tempdir");
        let functions_root = root.path().join("functions");
        let store = FunctionAuthorityStore::new(&functions_root);
        let project_ref = "vxmnblbzsxzutzrjntyu";
        let mut1 = "11111111-1111-4111-8111-111111111111";
        let mut2 = "22222222-2222-4222-8222-222222222222";
        let artifact1 = "c".repeat(64);
        let release = json!({
            "schema": PROJECT_FUNCTION_RELEASE_SCHEMA,
            "project_ref": project_ref,
            "mutation_id": mut1,
            "request_fingerprint": "a".repeat(64),
            "members": {
                "api": {
                    "config": {
                        "verify_jwt": false,
                        "version": "7",
                        "framework": "fetch",
                        "bytecode": "off"
                    },
                    "authority": {
                        "schema": "supacloud.edge-function-activation.v1",
                        "activation_id": mut1,
                        "activation_generation": 3,
                        "previous_activation_id": null,
                        "target_state": "active",
                        "artifact_sha256": artifact1
                    }
                }
            }
        });
        let release_hash = stable_sha256(&release).unwrap();
        let mut legacy = release.clone();
        legacy.as_object_mut().unwrap().insert(
            "_supacloud_activation".to_owned(),
            json!({
                "schema": "supacloud.edge-function-activation.v1",
                "activation_id": mut1,
                "activation_generation": 3,
                "previous_activation_id": null,
                "target_state": "active",
                "artifact_sha256": release_hash
            }),
        );
        let project_dir = functions_root.join(project_ref);
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(
            project_dir.join(PROJECT_FUNCTION_RELEASE_FILE),
            serde_json::to_vec_pretty(&legacy).unwrap(),
        )
        .unwrap();

        let loaded = store
            .read_active(project_ref)
            .unwrap()
            .expect("legacy release");
        assert_eq!(loaded.mutation_id, mut1);
        assert_eq!(loaded.activation_generation, 3);
        assert_eq!(loaded.previous_release_id, None);
        assert_eq!(loaded.members["api"].version, "7");
        assert_eq!(loaded.members["api"].activation_id, mut1);
        assert_eq!(loaded.members["api"].artifact_sha256, artifact1);

        let web_metadata_dir = project_dir.join(".versions/web/8");
        std::fs::create_dir_all(&web_metadata_dir).unwrap();
        std::fs::write(
            web_metadata_dir.join(".supacloud-version.json"),
            serde_json::to_vec(&json!({
                "version": "8",
                "verify_jwt": true,
                "framework": "elysia",
                "bytecode": "off"
            }))
            .unwrap(),
        )
        .unwrap();
        let mut members = BTreeMap::new();
        members.insert(
            "api".to_owned(),
            StoredFunctionMemberEntry {
                slug: "api".to_owned(),
                version: "7".to_owned(),
                activation_id: mut1.to_owned(),
                artifact_sha256: artifact1.clone(),
            },
        );
        members.insert(
            "web".to_owned(),
            StoredFunctionMemberEntry {
                slug: "web".to_owned(),
                version: "8".to_owned(),
                activation_id: mut2.to_owned(),
                artifact_sha256: "d".repeat(64),
            },
        );
        let next = StoredFunctionReleaseAuthority::build(
            project_ref,
            mut2,
            Some(&loaded),
            &"b".repeat(64),
            members,
        )
        .unwrap();
        store
            .compare_and_swap_active(Some(mut1), &next)
            .expect("dual-format CAS write");

        let written: Value = serde_json::from_slice(
            &std::fs::read(project_dir.join(PROJECT_FUNCTION_RELEASE_FILE)).unwrap(),
        )
        .unwrap();
        let authority = written["_supacloud_activation"].as_object().unwrap();
        assert_eq!(authority["activation_id"], json!(mut2));
        assert_eq!(authority["activation_generation"], json!(4));
        assert_eq!(authority["previous_activation_id"], json!(mut1));
        assert_eq!(
            written["members"]["api"]["config"]["verify_jwt"],
            json!(false)
        );
        assert_eq!(
            written["members"]["web"]["config"]["framework"],
            json!("elysia")
        );
        assert_eq!(written["members"]["web"]["config"]["version"], json!("8"));
        assert_eq!(
            written["members"]["api"]["authority"]["activation_generation"],
            json!(3)
        );
        assert_eq!(
            written["members"]["api"]["authority"]["previous_activation_id"],
            Value::Null
        );
        assert_eq!(
            written["members"]["web"]["authority"]["activation_generation"],
            json!(4)
        );
        let mut release_only = written.clone();
        release_only
            .as_object_mut()
            .unwrap()
            .remove("_supacloud_activation");
        assert_eq!(
            stable_sha256(&release_only).unwrap(),
            authority["artifact_sha256"].as_str().unwrap()
        );
        let restored = store.read_active(project_ref).unwrap().unwrap();
        assert_eq!(restored.members["api"].version, "7");
        assert_eq!(restored.members["web"].version, "8");
        assert_eq!(restored.previous_release_id.as_deref(), Some(mut1));
    }

    #[test]
    fn project_release_still_reads_legacy_flat_rust_format() {
        let root = tempdir().expect("tempdir");
        let functions_root = root.path().join("functions");
        let store = FunctionAuthorityStore::new(&functions_root);
        let project_ref = "vxmnblbzsxzutzrjntyu";
        let mutation_id = "11111111-1111-4111-8111-111111111111";
        let flat = json!({
            "schema": PROJECT_FUNCTION_RELEASE_SCHEMA,
            "project_ref": project_ref,
            "mutation_id": mutation_id,
            "previous_release_id": null,
            "activation_generation": 1,
            "request_fingerprint": "a".repeat(64),
            "manifest_sha256": "b".repeat(64),
            "members": {
                "api": {
                    "slug": "api",
                    "version": "7",
                    "activation_id": mutation_id,
                    "artifact_sha256": "c".repeat(64)
                }
            }
        });
        let project_dir = functions_root.join(project_ref);
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(
            project_dir.join(PROJECT_FUNCTION_RELEASE_FILE),
            serde_json::to_vec_pretty(&flat).unwrap(),
        )
        .unwrap();
        let loaded = store.read_active(project_ref).unwrap().unwrap();
        assert_eq!(loaded.manifest_sha256, "b".repeat(64));
        assert_eq!(loaded.members["api"].version, "7");
        assert_eq!(loaded.members["api"].artifact_sha256, "c".repeat(64));
    }

    #[test]
    fn project_release_rejects_version_bump_without_version_metadata() {
        let root = tempdir().expect("tempdir");
        let functions_root = root.path().join("functions");
        let store = FunctionAuthorityStore::new(&functions_root);
        let project_ref = "vxmnblbzsxzutzrjntyu";
        let mut1 = "11111111-1111-4111-8111-111111111111";
        let mut2 = "22222222-2222-4222-8222-222222222222";
        let artifact1 = "c".repeat(64);
        let release = json!({
            "schema": PROJECT_FUNCTION_RELEASE_SCHEMA,
            "project_ref": project_ref,
            "mutation_id": mut1,
            "request_fingerprint": "a".repeat(64),
            "members": {
                "api": {
                    "config": {"verify_jwt": false, "version": "7"},
                    "authority": {
                        "schema": "supacloud.edge-function-activation.v1",
                        "activation_id": mut1,
                        "activation_generation": 1,
                        "previous_activation_id": null,
                        "target_state": "active",
                        "artifact_sha256": artifact1
                    }
                }
            }
        });
        let release_hash = stable_sha256(&release).unwrap();
        let mut legacy = release.clone();
        legacy.as_object_mut().unwrap().insert(
            "_supacloud_activation".to_owned(),
            json!({
                "schema": "supacloud.edge-function-activation.v1",
                "activation_id": mut1,
                "activation_generation": 1,
                "previous_activation_id": null,
                "target_state": "active",
                "artifact_sha256": release_hash
            }),
        );
        let project_dir = functions_root.join(project_ref);
        std::fs::create_dir_all(&project_dir).unwrap();
        let active_path = project_dir.join(PROJECT_FUNCTION_RELEASE_FILE);
        std::fs::write(&active_path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();
        let loaded = store.read_active(project_ref).unwrap().unwrap();
        let mut members = BTreeMap::new();
        members.insert(
            "api".to_owned(),
            StoredFunctionMemberEntry {
                slug: "api".to_owned(),
                version: "8".to_owned(),
                activation_id: mut2.to_owned(),
                artifact_sha256: "d".repeat(64),
            },
        );
        let next = StoredFunctionReleaseAuthority::build(
            project_ref,
            mut2,
            Some(&loaded),
            &"b".repeat(64),
            members,
        )
        .unwrap();
        let err = store
            .compare_and_swap_active(Some(mut1), &next)
            .expect_err("missing version metadata must fail closed");
        assert!(
            matches!(err, FsAuthorityError::DigestMismatch(ref message) if message.contains("missing .supacloud-version.json metadata")),
            "unexpected error: {err}"
        );
        assert_eq!(
            store.read_active(project_ref).unwrap().unwrap().mutation_id,
            mut1
        );
        assert!(!project_dir
            .join(".generations")
            .join(format!("{mut2}.json"))
            .exists());
    }

    #[test]
    fn project_release_clamps_zero_activation_generation_consistently() {
        let root = tempdir().expect("tempdir");
        let functions_root = root.path().join("functions");
        let store = FunctionAuthorityStore::new(&functions_root);
        let project_ref = "vxmnblbzsxzutzrjntyu";
        let mutation_id = "11111111-1111-4111-8111-111111111111";
        let mut snapshot = StoredFunctionReleaseAuthority::build(
            project_ref,
            mutation_id,
            None,
            &"a".repeat(64),
            BTreeMap::new(),
        )
        .unwrap();
        snapshot.activation_generation = 0;
        store
            .compare_and_swap_active(None, &snapshot)
            .expect("zero generation write");
        let loaded = store.read_active(project_ref).unwrap().unwrap();
        assert_eq!(loaded.activation_generation, 1);
    }
}
