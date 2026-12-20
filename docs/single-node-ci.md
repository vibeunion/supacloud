# Single-node CI acceptance

The repository uses `.github/workflows/single-node-platform.yml` for the
single-node delivery baseline.

## Automatic PR gate

The `contracts` job validates the deployment-evidence contract, Management API
routes, CLI readback, Developer MCP, Web Console, package type safety, delivery
build, SLO alert rules and the clean-diff boundary.

The delivery package also validates the single-node deployment state contract:
the supported host profile is explicit, observed component state must match the
desired release before confirmation, and an unknown mutation outcome requires
read-back of the same mutation identity.

## Synthetic restore gate

Run the workflow manually with `run_restore_drill=true` to build the pinned
restore-drill image and exercise logical-full and pgBackRest recovery in an
isolated Docker network. These fixtures prove recovery logic only; they are
not production RPO/RTO evidence.

## Test acceptance

Manual `test` acceptance uses the protected `test` environment and must provide
the test host identity and Management API credentials as GitHub Environment
secrets. The workflow reads `hostname` and `hostname -I` before acceptance,
then runs `bash scripts/lib/platformd_exec.sh single-node-acceptance --refresh-evidence`.

Production read-only acceptance is not part of this workflow. The previous
manual job used the GitHub `production` Environment without configured secrets
or protection rules, which surfaced in Deployments as a failed production
deployment even though it never deployed anything. Re-add it with dedicated
read-only credentials and an approval rule only when that gate is operated.

The acceptance script fails closed unless health, active runtime, deployment
evidence, backup freshness, recovery drill, authenticated smoke and rollback
readiness are all confirmed. `unknown` and `incomplete` never pass.
