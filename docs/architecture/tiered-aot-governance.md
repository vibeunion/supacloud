# Tiered AOT Governance & Stage-2 Binary Derivation

SupaCloud aligns AOT governance with the `.NET` `PublishAot` model: a single two-mode contract instead of a three-tier `L1 / L2 / L3` ladder. Stage-1 monomorphic codegen (`route-schema-aot`, `http-decoder-aot`, `response-serializer-aot`, static DI/AOP) runs in both modes; the toggle governs fallback strictness, build-time static analysis, Feature Switch trimming, and native AOT compilation while keeping application releases portable, immutable, and free of runtime dynamic code generation (`eval`, `new Function`, `node:vm`, dynamic `import()`, or method proxies).

## 1. Layered Architecture

| Layer | Owner | Contract & Enforcement |
| --- | --- | --- |
| **Platform baseline** | `@supacloud/compiler` (`build-delivery` / `bundle-edge`) | Locked Stage-1 `DeliveryObject` (`bundle/index.js` + `objectId` + SHA-256 `inputDigest`) enforces `hostTarget: "bun-native"` (`@supacloud/host`), `disallowElysiaAdapter: true`, `disallowDynamicImport: true`, `disallowNativeAddons: true`, and `verifyZeroEval: true` (`packages/compiler/src/zero-eval-bundle.ts`). |
| **Project contract** | Project `supacloud.config.ts` (`defineSupacloudConfig`) | **`publishAot: false`** / `aotProfile: "compatible"` (default; `"balanced"` retained as alias): emits monomorphic AOT validators, decoders, and serializers (`omitRuntimeSchemas: true`, `warnOnAotFallback: true`), allowing warn-only per-route zero-eval `typebox/value` fallback (`SC4102`) for JSC FTL JIT.<br>**`publishAot: true`** / `aotProfile: "strict"`: locks `requireStaticAot: true`, `omitRuntimeSchemas: true`, `pureAot: true` (`--define __SUPACLOUD_PURE_AOT__=true` dead-branch pruning + `bundle/index.aot.ts`), and forbids weakening overrides; local `dev` stays on Bun JIT while build/check runs `bun check --aot` (`checkBunAotCompatibility`). |
| **Hosted runtime (`opsd`)** | `ApplicationDeliveryTier` (`js-bundle` \| `native-aot`; config also accepts `auto`) | **`js-bundle`** (default): runs `bun --no-env-file bundle/index.js` directly on the shared host Bun runtime with JSC FTL JIT.<br>**`native-aot`**: compiles `bundle/index.aot.ts` (falling back to `bundle/index.js`) with `--compile --aot --no-compile-runtime --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true` (no `--trim`, optional `--aot-order=pgo.order`) and executes via `bun --aot-program-file <artifact>`, sharing the host Bun runtime across tenants with zero JIT overhead.<br>**`auto`** (control-plane config only, resolved before persisting checkpoints): promotes to `native-aot` only when `opsd` cross-verifies `bundle/aot.json` (`pureAotCompatible: true`) against the zero-eval/fallback scanner and Bun >= `1.5.0`; otherwise stays on `js-bundle`. |
| **Standalone CLI (`derive-binary`)** | `AotDeliveryTier` (`compatible` \| `native-aot`) | **`compatible`** (`publishAot: false`): `--compile --bytecode --trim --format=esm` (cross-platform `--target` supported, JSC FTL JIT).<br>**`native-aot`** (`publishAot: true`): `--compile --aot --trim --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true` (same-ABI only; optional `--invariant-globalization` / `--trim-locales`, `--external-sourcemap`, `--pgo-auto`, or `--no-compile-runtime`). |

Feature switches map directly to `.NET Native AOT` equivalents: `bun-native` (`CreateSlimBuilder`), `__SUPACLOUD_PURE_AOT__=true` (no reflection fallback), `--disallow-code-generation-from-strings=strict` (`IsDynamicCodeSupported=false`), `--trim-locales=en` (`InvariantGlobalization=true`), and `--no-compile-function-source --sourcemap=external` (`StripSymbols=true`).

## 2. Project Configuration (`publishAot` / `aotProfile`)

Configure `publishAot` (or `aotProfile`) in `supacloud.config.ts`:

```ts
import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  // false (default "compatible" JIT) or true ("strict" Native AOT, zero fallback)
  publishAot: true,
  governance: "standard",
});
```

- Under `publishAot: true` (`aotProfile: "strict"`), weakening any static AOT invariant (`requireStaticAot: false`, `omitRuntimeSchemas: false`, `pureAot: false`, `generateRouteValidators: false`, `generateRouteDecoders: false`, `generateResponseSerializers: false`) fails configuration validation immediately.
- Conflicting combinations (`publishAot: true` with `"compatible"`/`"balanced"`, or `publishAot: false` with `"strict"`) fail validation immediately.
- Routes using runtime TypeBox `Transform`/`Codec` (`SC4101`) or dynamic schema expressions (`SC4102`) must migrate to static TypeBox `Type.*` or `@supacloud/host` HTTP coercion primitives (`t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`) before enabling `publishAot: true`.

## 3. End-to-End `.aot.ts` Type Preservation & Third-Party Governance

Bun's `--compile --aot` compiler extracts stronger monomorphic layout specialization when fed preserved TypeScript declarations rather than type-erased JavaScript:

1. **Core Package `"aot"` Export Conditions**: Core runtime packages publish type-preserving `.aot.ts` entrypoints as the leading `"aot"` export condition—`@supacloud/contracts` (3 entrypoints), `@supacloud/commands` (2), `@supacloud/app` (13), and `@supacloud/host` (3), totaling **21 verified `.aot.ts` entrypoints** enforced by `.github/scripts/esm-package-sdk.mjs`.
2. **Stage-1 `tryEmitPureAotTsBundle`**: When `pureAot` is enabled (`publishAot: true` / `aotProfile: "strict"`), `bundleDeliveryTargetInProcess` stages project sources and elided type-only `.ts`/`.d.ts` files into an isolated directory, deterministically lowers class and constructor-parameter decorators while preserving TypeScript evaluation order, invokes `bun --no-env-file build --target=bun --dts --define __SUPACLOUD_PURE_AOT__=true`, re-runs `verifySelfContainedZeroEvalBundle` on the resulting `.aot.ts` artifact, and records `bundle/index.aot.ts` in the `DeliveryObject` file inventory.
3. **Closed Third-Party Dependency Policy**:
   - `KNOWN_ZERO_EVAL_PACKAGE_SHIMS` (`packages/compiler/src/zero-eval-package-shims.ts`) is strictly limited to mandatory platform-stack transitive dependencies (`function-bind` for `pg` and `zod` v4 jitless fallback for `@zenstackhq/orm`); bundled-output shims apply only when the matching package path is present in `metafile.inputs`, so user code is never silently rewritten.
   - `SC4108` (`packages/compiler/src/aot-compat-lint.ts`) gates incompatible third-party packages as `error` under `publishAot: true` (`"strict"`) and `warn` under `publishAot: false` (`"compatible"` / `"balanced"`).
   - `packages/compiler/src/aot-dts-helpers.ts` performs strictly zero-runtime type-boundary erasure and package deduplication for `index.aot.ts`; first-party packages ship exact monomorphic types via `"aot": "./dist/index.aot.ts"` exports.

## 4. Stage-2 Node-Local Derivation Sandbox (`crates/opsd`)

Canonical release authority remains the Stage-1 `DeliveryObject`. Stage-2 binary derivation is an immutable, host-local acceleration step owned by `supacloud-opsd` (`crates/opsd/src/stage2_derivation.rs`) and `packages/compiler/src/standalone-binary.ts`:

```bash
supacloud-compiler derive-binary ./bundle/index.aot.ts \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier native-aot \
  --json
```

- **Scrubbed Isolation**: Stage-2 verifies the exact SHA-256 digest of `bundle/index.aot.ts` (preferred for `native-aot` when present) or `bundle/index.js` before spawning the pinned host `bun` binary inside an isolated temporary directory with a scrubbed environment (`--no-env-file`, no tenant secrets, no network access, no project `node_modules`).
- **Content-Addressed Cache**: Derived artifacts on managed Linux hosts are cached under `/var/supacloud/application-derived-cache` (`STAGE2_CACHE_SCHEMA_V2`) keyed by `(source_sha256, tier, compileRuntime, pgoOrderSha256, bun_version, bun_revision, host_os, host_arch)` and promoted atomically with `fsync` + `rename`.
- **Same-ABI Constraint for `native-aot`**: Cross-compilation (`--target`) is forbidden for `--aot` (`native-aot`); `opsd` derives `native-aot` strictly on the destination host ABI.

## 5. Ecosystem Compatibility, Monomorphic Object Shapes & AOT Governance Ratchets

Alongside the closed zero-eval platform shim allowlist (`KNOWN_ZERO_EVAL_PACKAGE_SHIMS` in `packages/compiler/src/zero-eval-package-shims.ts`) and `SC4108` (`packages/compiler/src/aot-compat-lint.ts`), SupaCloud enforces four complementary backend AOT rules without silently rewriting user business method bodies:

1. **ESM-First Resolution & ES3/ES5 Virtual Shim Zeroing (`packages/compiler/src/aot-compat-registry.ts`)**:
   - `AOT_ESM_FIRST_CONDITIONS` (`["aot", "bun", "import", "module"]`) prioritizes `.aot.ts` and Pure-ESM entrypoints in Stage-1/standalone bundling (`delivery-bundle.ts`, `standalone-binary.ts`).
   - `AOT_ES3_NATIVE_SHIM_REGISTRY` redirects 17 legacy ES3/ES5 prototype polyfills (`function-bind`, `hasown`, `has`, `object-assign`, `isarray`, `object-keys`, `object.entries`, `object.values`, `object.fromentries`, `array-includes`, `string.prototype.trim`, `setprototypeof`, `xtend`, `inherits`, `util-deprecate`, `safe-buffer`, `globalthis`) to pure virtual native Bun/JSC built-ins.
   - `createAotCompatBundlerPlugin` strictly delegates any file-level zero-eval source patch to `applyKnownZeroEvalSourceShim` (`./zero-eval-package-shims.ts`); user code and arbitrary third-party packages are never silently rewritten.
2. **Legacy Backend Package & CJS Syntax Gate (`SC4253`, complementing `SC4108`)**:
   - Configured via `ArchitectureRule` `kind: "forbid-legacy-aot-packages"` or `fabric.verify.forbidLegacyAotPackages: true` on `@Module` / `@Controller` / project `fabrics`.
   - Rejects CommonJS syntax (`require()`, `module.exports`, `exports.*`) and 22 legacy backend packages in `BACKEND_LEGACY_AOT_PACKAGE_CATALOG` (`bcrypt`, `bcryptjs`, `argon2`, `jsonwebtoken`, `uuid`, `cuid`, `node-fetch`, `cross-fetch`, `isomorphic-fetch`, `axios`, `got`, `dotenv`, `ajv`, `joi`, `yup`, `lodash`, `moment`, `ioredis`, `bull`, `bullmq`, `depd`, etc.), with `allowModules` DI-Port isolation and pure-AST `replace_legacy_aot_import` quickfixes (`uuid` v4 -> `node:crypto` `randomUUID`, `dotenv/config` removal, `node-fetch` -> `globalThis.fetch`).
3. **JSC Hidden-Class / Structure-ID Monomorphic Shape Governance (`SC4254`)**:
   - Configured via `ArchitectureRule` `kind: "require-monomorphic-aot-shapes"` or `fabric.verify.requireMonomorphicAotShapes: true`.
   - Flags `delete obj.prop` dictionary-mode transitions and divergent `return { ... }` property key ordering within a function scope, offering side-effect-checked `canonicalize_object_shape` AST quickfixes plus `compileCanonicalObjectMaterializer` (`packages/compiler/src/typebox-aot.ts`) for I/O boundaries.
4. **Anti-Weakening Ratchets (`SC4230` & `SC4235`)**:
   - `SC4230` rejects disabling `publishAot: true`, downgrading `aotProfile: "strict"`, disabling `pureAot` / `requireStaticAot` / `warnOnAotFallback`, weakening `forbid-legacy-aot-packages` / `require-monomorphic-aot-shapes` rules (or widening `allowPackages` / `allowModules`), or dropping `forbidLegacyAotPackages` / `requireMonomorphicAotShapes` from project/`@Module`/`@Controller` fabrics.
   - `SC4235` rejects newly added non-waived routes/jobs that raise the net AOT fallback count against baseline.

Enforcing references: `packages/compiler/src/config.ts` (`resolveEffectiveAotGovernanceProfile`), `packages/compiler/src/delivery-bundle.ts` (`tryEmitPureAotTsBundle`), `packages/compiler/src/standalone-binary.ts` (`AOT_DELIVERY_TIERS`, `compileDerivedDeliveryBinary`, `checkBunAotCompatibility`), `packages/compiler/src/zero-eval-package-shims.ts` (`KNOWN_ZERO_EVAL_PACKAGE_SHIMS`), `packages/compiler/src/aot-compat-lint.ts` (`SC4108`), `packages/compiler/src/aot-compat-registry.ts` (`AOT_ESM_FIRST_CONDITIONS`, `AOT_ES3_NATIVE_SHIM_REGISTRY`, `BACKEND_LEGACY_AOT_PACKAGE_CATALOG`), `packages/compiler/src/typebox-aot.ts` (`compileCanonicalObjectMaterializer`), `packages/compiler/src/governance-ratchet.ts` (`SC4230`, `SC4235`), `crates/opsd/src/application_release.rs` (`ReleaseTargetAotCapability`), and `crates/opsd/src/stage2_derivation.rs` (`ApplicationDeliveryTier`).
