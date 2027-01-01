# @supacloud/delivery

Canonical TypeScript delivery manifests, Release Saga v2 wire contracts (`supacloud.release-control.v2`), runtime compatibility epochs, immutable object inventories, verified frontend/application archive readers, and deployment evidence schemas shared between `@supacloud/compiler`, `@supacloud/cli`, `@supacloud/admin`, and the pure-Rust control/data plane (`crates/contracts`, `crates/opsd`, `crates/fs-authority`).

See [Rust Autonomous Operations & Release Saga](../../docs/rust-ops-cutover.md), [Local Delivery Builds](../compiler/DELIVERY.md), and [Two-Mode PublishAot Governance](../../docs/architecture/tiered-aot-governance.md).

## Key Subpath Exports

| Subpath | Responsibility |
| --- | --- |
| `@supacloud/delivery` / `./schema` / `./build-schema` | Stage-1 `DeliveryOptions`, `DeliveryPlan`, `DeliveryBuildManifest`, immutable `DeliveryObject` (`bundle/index.js` + optional `bundle/index.aot.ts`), release target AOT capability contracts (`ReleaseTargetAotCapability`), and hosted `ApplicationConfigurationDeliveryTier` (`js-bundle`, `native-aot`, `auto`) |
| `./release-contract` & `./release-saga-contract` | Byte-identical TypeScript validators, dollar-quote-aware SQL rollback safety classifier, and HMAC-SHA256 data-plane snapshot signer verified against `crates/contracts/contracts/wire.schema.json` |
| `./release-manifest` & `./offline-bundle` | Platform component release manifest (`SUPACLOUD-RELEASE.json`) allowlists, SHA-256 asset verification, and Ed25519 air-gap bundle schemas |
| `./runtime-compat` & `./worker-execution` & `./tenant-capacity` | Edge Runtime 2-epoch sliding compatibility window (`supacloud.edge-runtime-compat.v1`), worker pool contracts, and per-tenant capacity bounds |
| `./frontend-archive` & `./frontend-archive-reader` | SupaCloud Pages immutable static release tar/zip archive verification and CAS activation metadata |
| `./deployment-evidence` & `./platform-deployment` | Structured Gate 1–4 release acceptance receipts and rollback lineage summaries |

## Verification

```bash
cd packages/delivery
bun test
```
