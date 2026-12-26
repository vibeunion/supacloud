# Tiered AOT Governance & Stage-2 Binary Derivation

SupaCloud enforces ahead-of-time (AOT) and JSC FTL JIT compatibility across three decoupled layers so application releases stay portable, immutable, and free of runtime dynamic code generation (`eval`, `new Function`, `node:vm`, dynamic `import()`, or method proxies).

## 1. Three-Layer Architecture

| Layer | Owner | Contract & Enforcement |
| --- | --- | --- |
| **Layer 1: Platform-Locked Stage-1 Bundle** | `@supacloud/compiler` (`build-delivery` / `bundle-edge`) | Stage-1 `DeliveryObject` (`bundle/index.js` + `objectId` + SHA-256 `inputDigest`) enforces `hostTarget: "bun-native"` (`@supacloud/host`), `disallowElysiaAdapter: true`, `disallowDynamicImport: true`, `disallowNativeAddons: true`, and `verifyZeroEval: true` (`packages/compiler/src/zero-eval-bundle.ts`). |
| **Layer 2: Project `aotProfile`** | Project `supacloud.config.ts` (`defineSupacloudConfig`) | **`balanced`** (L1 default): emits monomorphic AOT validators, decoders, and serializers (`omitRuntimeSchemas: true`, `warnOnAotFallback: true`), allowing warn-only per-route zero-eval `typebox/value` fallback (`SC4102`).<br>**`strict`** (L2 Pure-AOT): enforces `requireStaticAot: true`, `pureAot: true` (`--define __SUPACLOUD_PURE_AOT__=true` dead-branch pruning), and emits `bundle/index.aot.ts` inside the Stage-1 `DeliveryObject`. |
| **Layer 3: Platform Stage-2 Binary Derivation** | `supacloud-compiler derive-binary --tier` & `crates/opsd` (`delivery_tier`) | Derives node-local standalone executables from a SHA-256-attested Stage-1 `DeliveryObject` without re-reading project sources or environment files:<br>• **`js-bundle`** (default): runs Stage-1 `bundle/index.js` directly on Bun (`Bun.serve`).<br>• **`l1-balanced`**: `--compile --bytecode --trim --format=esm` (JSC bytecode cache + runtime FTL JIT).<br>• **`l2-strict`**: `--compile --bytecode --trim --format=esm --define __SUPACLOUD_PURE_AOT__=true` (zero TypeBox fallback runtime).<br>• **`l3-native-aot`**: `--compile --aot --trim --define __SUPACLOUD_PURE_AOT__=true` (same-ABI host only; prefers verified `bundle/index.aot.ts` with SHA-256 fallback to `bundle/index.js`). |

## 2. Project Configuration (`aotProfile`)

Configure `aotProfile` in `supacloud.config.ts`:

```ts
import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  // "balanced" (default L1) or "strict" (L2 Pure-AOT, zero fallback)
  aotProfile: "strict",
  governance: "standard",
});
```

- Under `aotProfile: "strict"`, weakening any static AOT invariant (`requireStaticAot: false`, `omitRuntimeSchemas: false`, `pureAot: false`, `generateRouteValidators: false`, `generateRouteDecoders: false`, `generateResponseSerializers: false`) fails configuration validation immediately.
- Routes using runtime TypeBox `Transform`/`Codec` (`SC4101`) or dynamic schema expressions (`SC4102`) must migrate to static TypeBox `Type.*` or `@supacloud/host` HTTP coercion primitives (`t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`) before enabling `strict`.

## 3. End-to-End `.aot.ts` Type Preservation (`bundle/index.aot.ts`)

Bun's `--compile --aot` compiler extracts stronger monomorphic layout specialization when fed preserved TypeScript declarations rather than type-erased JavaScript:

1. **Core Package `"aot"` Export Conditions**: Core runtime packages publish type-preserving `.aot.ts` entrypoints as the leading `"aot"` export condition—`@supacloud/contracts` (3 entrypoints), `@supacloud/commands` (2), `@supacloud/app` (13), and `@supacloud/host` (3), totaling **21 verified `.aot.ts` entrypoints** enforced by `.github/scripts/esm-package-sdk.mjs`.
2. **Stage-1 `tryEmitPureAotTsBundle`**: When `pureAot` is enabled (`aotProfile: "strict"`), `bundleDeliveryTargetInProcess` stages project sources and elided type-only `.ts`/`.d.ts` files into an isolated directory, deterministically lowers class and constructor-parameter decorators while preserving TypeScript evaluation order, invokes `bun --no-env-file build --target=bun --dts --define __SUPACLOUD_PURE_AOT__=true`, re-runs `verifySelfContainedZeroEvalBundle` on the resulting `.aot.ts` artifact, and records `bundle/index.aot.ts` in the `DeliveryObject` file inventory.

## 4. Stage-2 Node-Local Derivation Sandbox (`crates/opsd`)

Canonical release authority remains the Stage-1 `DeliveryObject`. Stage-2 binary derivation is an immutable, host-local acceleration step owned by `supacloud-opsd` (`crates/opsd/src/stage2_derivation.rs`) and `packages/compiler/src/standalone-binary.ts`:

```bash
supacloud-compiler derive-binary ./bundle/index.js \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier l2-strict \
  --json
```

- **Scrubbed Isolation**: Stage-2 verifies the exact SHA-256 digest of `bundle/index.aot.ts` (for `l3-native-aot` when present) or `bundle/index.js` before spawning the pinned host `bun` binary inside an isolated temporary directory with a scrubbed environment (`--no-env-file`, no tenant secrets, no network access, no project `node_modules`).
- **Content-Addressed Cache**: Derived executables on managed Linux hosts are cached under `/var/supacloud/application-derived-cache` keyed by `(source_sha256, tier, bun_version, bun_revision, host_os, host_arch)` and promoted atomically with `fsync` + `rename`.
- **Same-ABI Constraint for `l3-native-aot`**: Cross-compilation (`--target`) is forbidden for `--aot` (`l3-native-aot`); `opsd` derives `l3-native-aot` strictly on the destination host ABI.

Enforcing implementations: `packages/compiler/src/config.ts` (`resolveAotGovernanceProfile`), `packages/compiler/src/delivery-bundle.ts` (`tryEmitPureAotTsBundle`), `packages/compiler/src/standalone-binary.ts` (`compileDerivedDeliveryBinary`), and `crates/opsd/src/stage2_derivation.rs`.
