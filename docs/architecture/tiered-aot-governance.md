# Tiered AOT governance profiles

SupaCloud exposes AOT governance in three layers:

| Layer | Owner | Contract |
| --- | --- | --- |
| Layer 1 | Platform-locked delivery | Stage-1 `bundle/index.js` artifacts enforce `hostTarget: "bun-native"`, `disallowElysiaAdapter: true`, and `verifyZeroEval: true`. |
| Layer 2 | Project `supacloud.config.ts` `aotProfile` | `balanced` (default): static AOT fast path with warn-only per-route zero-eval `typebox/value` fallback. `strict`: `requireStaticAot: true`, `omitRuntimeSchemas: true`, and `__SUPACLOUD_PURE_AOT__=true` tree-shaking. |
| Layer 3 | Platform `derive-binary --tier` | `l1-balanced` (`--bytecode` + FTL JIT), `l2-strict` (`--bytecode` + `--pure-aot` + FTL JIT), or `l3-native-aot` (`--aot` + `--pure-aot`, same-ABI only). |

Stage-2 `l3-native-aot` prefers the `bundle/index.aot.ts` sandbox bundle.

Enforcing references: `packages/compiler/src/config.ts` (`resolveAotGovernanceProfile`) and `packages/compiler/src/standalone-binary.ts` (`AotDeliveryTier`).
