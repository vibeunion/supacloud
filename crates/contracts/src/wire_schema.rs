use crate::migration_safety::MigrationSafetyClassification;
use crate::release_v2::{ReleaseReceiptV2, ReleaseScopeV2};
use crate::saga::{ReleaseSagaCheckpoint, RustCutoverReceipt, SubmitProjectReleaseInput};
use crate::snapshot::DataPlaneSnapshot;
use schemars::{schema_for, JsonSchema};
use serde_json::{Map, Value};

pub fn wire_schema_document() -> Value {
    let mut contracts = Map::new();
    insert::<ReleaseScopeV2>(&mut contracts, "ReleaseScopeV2");
    insert::<ReleaseReceiptV2>(&mut contracts, "ReleaseReceiptV2");
    insert::<SubmitProjectReleaseInput>(&mut contracts, "SubmitProjectReleaseInput");
    insert::<ReleaseSagaCheckpoint>(&mut contracts, "ReleaseSagaCheckpoint");
    insert::<MigrationSafetyClassification>(&mut contracts, "MigrationSafetyClassification");
    insert::<DataPlaneSnapshot>(&mut contracts, "DataPlaneSnapshot");
    insert::<RustCutoverReceipt>(&mut contracts, "RustCutoverReceipt");
    serde_json::json!({
        "generator": "schemars",
        "schemaVersion": 1,
        "contracts": Value::Object(contracts),
    })
}

fn insert<T: JsonSchema>(contracts: &mut Map<String, Value>, name: &str) {
    let schema = schema_for!(T);
    contracts.insert(
        name.to_owned(),
        serde_json::to_value(schema).expect("wire schema should serialize"),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn snapshot_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("contracts/wire.schema.json")
    }

    #[test]
    fn wire_schema_matches_snapshot() {
        let actual = wire_schema_document();
        let path = snapshot_path();
        if std::env::var("SUPACLOUD_UPDATE_RUST_CONTRACTS")
            .ok()
            .as_deref()
            == Some("1")
        {
            fs::create_dir_all(path.parent().expect("contracts dir")).expect("mkdir");
            let pretty = serde_json::to_string_pretty(&actual).expect("pretty json");
            fs::write(&path, format!("{pretty}\n")).expect("write schema");
            return;
        }
        let committed = fs::read_to_string(&path).unwrap_or_else(|err| {
            panic!(
                "missing {} ({err}); run SUPACLOUD_UPDATE_RUST_CONTRACTS=1 cargo test",
                path.display()
            )
        });
        let expected: Value = serde_json::from_str(&committed).expect("parse committed schema");
        assert_eq!(expected, actual, "wire.schema.json drifted");
    }
}
