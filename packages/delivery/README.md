# @supacloud/delivery

Shared delivery manifests, Release Saga v2 wire contracts (`supacloud.release-control.v2`), runtime compatibility epochs, immutable object inventories, verified artifact readers, and deployment evidence schemas shared across `@supacloud/compiler`, `@supacloud/cli`, and the pure-Rust control/data plane (`crates/contracts`, `crates/opsd`, `crates/data-gateway`).

## Key Modules & Subpaths

- **Release Saga & Snapshot Wire Contracts (`./release-saga-contract`, `./release-contract`, `./release-manifest`)**: Byte-identical TypeScript validators, dollar-quote-aware SQL rollback safety classifier (`Expand` vs. destructive DDL), and HMAC-SHA256 `supacloud.data-plane-snapshot.v1` signer cross-tested against `crates/contracts/contracts/wire.schema.json`.
- **Immutable Artifact Readers (`./artifact`, `./frontend-archive`, `./frontend-archive-reader`, `./offline-bundle`)**: `readDeliveryExecutableArchive(manifestPath)` and `readDeliveryMigrationArchive(manifestPath, target)` validate HTTP/Worker bundle digests and archived forward SQL bytes without importing application code or executing SQL.
- **Runtime Compatibility & Tenant Capacity (`./runtime-compat`, `./worker-execution`, `./tenant-capacity`)**: Enforces the 2-epoch Edge Runtime compatibility sliding window (`[N-1, N]`) and worker resource envelopes.
- **Deployment Evidence & Host State (`./deployment-evidence`, `./platform-deployment`)**: Fail-closed parsers for `supacloud.deployment-evidence.v1` and `supacloud.platform-deployment-state.v1` (`unknown` observations never coerce to `confirmed`, and interrupted mutations reconcile by original mutation identity rather than spawning duplicate mutations).

See [Rust Autonomous Operations & Release Saga](../../docs/rust-ops-cutover.md) and [Self-Hosted Stable Baseline](../../docs/self-hosted-stable-baseline.md) for operational boundaries.
