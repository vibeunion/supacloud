#![forbid(unsafe_code)]

pub mod authority;
pub mod safe_fs;

pub use authority::{
    FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore, SnapshotFileStore,
    StoredFrontendActiveAuthority, StoredFunctionMemberEntry, StoredFunctionReleaseAuthority,
    DATA_PLANE_SNAPSHOT_FILE, FRONTEND_ACTIVE_RELEASE_FILE, FRONTEND_ACTIVE_RELEASE_SCHEMA,
    PROJECT_FUNCTION_RELEASE_FILE, PROJECT_FUNCTION_RELEASE_SCHEMA,
};
pub use safe_fs::{
    atomic_remove_confined, atomic_remove_if_exists, atomic_write_confined, atomic_write_durable,
    ensure_real_directory, open_confined_root, read_confined_regular, read_regular_no_follow,
    sync_directory, validate_safe_segment, FsAuthorityError, MAX_AUTHORITY_FILE_BYTES,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use supacloud_contracts::DataPlaneSnapshot;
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
}
