# 双模式 PublishAot 治理与 Stage-2 二进制派生规范

[English](tiered-aot-governance.md) | [简体中文](tiered-aot-governance.zh-CN.md)

SupaCloud 对齐 `.NET <PublishAot>` 工程模型并将其落到 Bun 1.5 JSC 嵌入式运行时，确立**双模式主干交付契约**（默认 `publishAot: false` -> 托管 `js-bundle` FTL JIT，对比 `publishAot: true` -> 托管 100% 静态 `native-aot`，历史三档 `l1-balanced` / `l2-strict` / `l3-native-aot` 已物理退役），同时保留可选的本地 CLI 混合诊断桥接（`publishAot: "compatible"` + `explain-aot`）用于切换 `publishAot: true` 前拆分第三方阻断项。Stage-1 单态代码生成（`route-schema-aot`、`http-decoder-aot`、`response-serializer-aot`、静态 SQL Row Mapper 与静态 DI/AOP）在所有模式下始终开启，确保应用发布包可移植、不可变且彻底零运行时动态代码生成（无 `eval`、`new Function`、`node:vm`、动态 `import()` 或方法代理）。

## 1. 四层职责契约

| 层级 | 归属组件 | 契约与强校验机制 |
| --- | --- | --- |
| **平台基础层** | `@supacloud/compiler`（`build-delivery` / `bundle-edge`） | 锁定的 Stage-1 `DeliveryObject`（`bundle/index.js` + `objectId` + SHA-256 `inputDigest`）强制运行纯 `bun-native`（`@supacloud/host`，历史 `hostTarget` 已退役）、`disallowElysiaAdapter: true`、`disallowDynamicImport: true`、`disallowNativeAddons: true` 与 `verifyZeroEval: true`（`packages/compiler/src/zero-eval-bundle.ts`）。 |
| **项目契约层** | 项目 `supacloud.config.ts`（`defineSupacloudConfig`） | **`publishAot: false`** / `aotProfile: "compatible"`（默认；历史 `"balanced"` 别名已退役）：生成单态 AOT 校验器、解码器与序列化器（`omitRuntimeSchemas: true`、`warnOnAotFallback: true`），允许按路由回退到零 `eval` 的 `typebox/value`（`SC4102` 告警）并在 JSC FTL JIT 上运行，同时在静态类型构建通过时保留 `bundle/index.aot.ts` sidecar。<br>**`publishAot: "compatible"`** / `aotProfile: "aot-compatible"`（混合 Native AOT）：保持 `pureAot: false`（保留零 `eval` `Value.Check` 回退），同时机会性产出 Stage-1 `bundle/index.aot.ts`，将 `SC4108` 中的**硬运行时阻断项**升级为 `error`、将**软 JSC 慢路径**保留为 `warn`，并支持通过 `supacloud-compiler explain-aot` 诊断慢路径。<br>**`publishAot: true`** / `aotProfile: "strict"`（纯 Native AOT）：锁定 `requireStaticAot: true`、`omitRuntimeSchemas: true`、`pureAot: true`（`--define __SUPACLOUD_PURE_AOT__=true` 裁剪回退死分支 + 产出 `bundle/index.aot.ts`），将全部 `SC4108` 升级为 `error` 并禁止任何弱化覆盖；本地 `dev` 保持 Bun JIT 秒级迭代，构建/检查执行 `bun check --aot`（`checkBunAotCompatibility`）。 |
| **托管运行时（`opsd`）** | `ApplicationDeliveryTier`（`js-bundle` \| `native-aot`；配置态支持 `auto`） | **`js-bundle`**（默认）：在宿主机共享 Bun 运行时直接执行 `bun --no-env-file bundle/index.js`（JSC FTL JIT）。<br>**`native-aot`**：强制要求并编译已核验的 `bundle/index.aot.ts`（缺失或非法直接失败关闭），参数为 `--compile --aot --no-compile-runtime --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true`（不加 `--trim`，可选 `--aot-order=pgo.order`），通过 `bun --aot-program-file <artifact>` 启动。<br>**`auto`**（仅控制面配置态，持久化检查点前解析）：仅当 `opsd` 交叉核验 `bundle/aot.json`（`pureAotCompatible: true`）、存在已核验 `bundle/index.aot.ts` 且宿主机 Bun >= `1.5.0` 时晋升为 `native-aot`，否则保持 `js-bundle`。 |
| **独立二进制 CLI（`derive-binary`）** | `AotDeliveryTier`（`compatible` \| `aot-compatible` \| `native-aot`） | **`compatible`**（`publishAot: false`）：`--compile --bytecode --trim --format=esm`（支持跨平台 `--target`，走 JSC FTL JIT）。<br>**`aot-compatible`**（`publishAot: "compatible"`）：`--compile --aot --trim --disallow-code-generation-from-strings=strict`（`pureAot: false`、`stripFunctionSource: false`、`verifyZeroEval: true`，仅限同 ABI 主机，保留 JSC 慢路径但严禁字符串动态生成代码）。<br>**`native-aot`**（`publishAot: true`）：`--compile --aot --trim --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true`（仅限同 ABI 主机，强制要求 `bundle/index.aot.ts`；支持 `--invariant-globalization` / `--trim-locales`、`--external-sourcemap`、`--pgo-auto` 或 `--no-compile-runtime`）。 |

各编译开关与 `.NET Native AOT` 一一对应：`bun-native`（`CreateSlimBuilder`）、`__SUPACLOUD_PURE_AOT__=true`（裁剪反射/动态回退）、`--disallow-code-generation-from-strings=strict`（`IsDynamicCodeSupported=false`）、`--trim-locales=en`（`InvariantGlobalization=true`）以及 `--no-compile-function-source --sourcemap=external`（`StripSymbols=true`）。

## 2. 项目双模式 `publishAot` 配置与可选本地诊断桥接

在 `supacloud.config.ts` 中配置 `publishAot`（布尔值对齐 `.NET <PublishAot>`）：

```ts
import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  // 双模式主契约: false (默认 js-bundle JIT) | true (100% 静态 native-aot)
  // 可选本地 CLI 迁移诊断桥接: "compatible" (将 SC4108 硬阻断项升为 error、软慢路径保留为 warn)
  publishAot: false,
  governance: "standard",
});
```

- **双模式主契约 + 可选本地迁移诊断桥接**：生产托管运行时仅包含 `js-bundle`（对应 `publishAot: false`）与 `native-aot`（对应 `publishAot: true`，以及控制面配置态自动核验晋升的 `"auto"`）两种形态；存量引入未核验第三方依赖的工程在切入 `publishAot: true` 前，可在本地临时设置 `publishAot: "compatible"` 配合 `explain-aot` 逐步清零阻断项（历史 `aotProfile: "balanced"` 可通过 `supacloud-compiler migrate --write` 自动重写为 `"compatible"`）。
- 在 `publishAot: "compatible"`（`aotProfile: "aot-compatible"`）下，任何试图关闭 `warnOnAotFallback`、`omitRuntimeSchemas`、`generateRouteValidators`、`generateRouteDecoders` 或 `generateResponseSerializers` 的弱化覆盖均直接报错；若显式开启 `pureAot: true` 则必须同步开启 `requireStaticAot: true`。
- 在 `publishAot: true`（`aotProfile: "strict"`）下，任何试图关闭静态 AOT 不变量（`requireStaticAot: false`、`omitRuntimeSchemas: false`、`pureAot: false` 等）的配置均立即失败。
- 使用运行期 TypeBox `Transform`/`Codec`（`SC4101`）或动态 Schema 表达式（`SC4102`）的路由，在切入 `publishAot: true` 前须迁移至静态 TypeBox `Type.*` 或 `@supacloud/host` 提供的 HTTP 强转原语（`t.Numeric`、`t.IntegerString`、`t.BooleanString`、`t.ArrayString`、`t.ObjectString`、`t.NumericEnum`）。

## 3. 端到端 `.aot.ts` 类型保留与第三方依赖分级治理

向 Bun `--compile --aot` 输入保留完整 TypeScript 类型声明的 `.aot.ts`（而非擦除类型后的 JS）能获得更强的单态内存布局特化：

1. **核心包 `"aot"` 导出条件**：核心运行期包以首位的 `"aot"` 导出条件发布类型保留的 `.aot.ts` 入口——`@supacloud/contracts`（3 个）、`@supacloud/commands`（2 个）、`@supacloud/app`（13 个）与 `@supacloud/host`（3 个），合计 **21 个受 `.github/scripts/esm-package-sdk.mjs` 门禁保护的 `.aot.ts` 入口**。
2. **Stage-1 `tryEmitPureAotTsBundle`**：`bundleDeliveryTargetInProcess` 在隔离临时目录中暂存项目源码与类型声明文件，按 TypeScript 标准求值顺序确定性降级类与构造参数装饰器，调用 `bun --no-env-file build --target=bun --dts`（`pureAot: true` 时附加 `--define __SUPACLOUD_PURE_AOT__=true`），对生成的 `.aot.ts` 再次执行 `verifySelfContainedZeroEvalBundle` 校验，并将 `bundle/index.aot.ts` 登记入 `DeliveryObject` 不可变文件清册。
3. **封闭第三方 Shim 白名单与 `SC4108` 硬/软阻断拆分**：
   - `KNOWN_ZERO_EVAL_PACKAGE_SHIMS`（`packages/compiler/src/zero-eval-package-shims.ts`）严格收敛至平台栈必选传递依赖（`pg` 依赖的 `function-bind` 与 `@zenstackhq/orm` 依赖的 `zod` v4 jitless 回退）；仅当 `metafile.inputs` 命中对应包路径时才替换产物 shim，绝不静默改写用户业务代码。
   - `SC4108`（`packages/compiler/src/aot-compat-lint.ts`）按 `AotDependencyBlockerKind`（`"hard-runtime-blocker"` 与 `"soft-slow-path"`）分级判定：
     - **硬运行时阻断项**（`ajv`、`ajv-formats`、`depd`、`bcrypt`、`argon2`、`sharp`、`canvas`、`better-sqlite3`、`sqlite3`、`elysia`、`@supacloud/elysia`、`vm`/`node:vm`、`vm2`、`isolated-vm`、`bun:ffi`、`repl`/`node:repl` 及 `forbidden-by-policy`）在 `"aot-compatible"` 与 `"strict"` 下均以 `error` 阻断。
     - **软 JSC 慢路径项**（`reflect-metadata`、`tsyringe`、`inversify`、`typedi`、`awilix`、`routing-controllers`、`@nestjs/core`、`@nestjs/common`、`class-validator`、`class-transformer`、`typeorm`、`sequelize`、`declared-incompatible`、`unverified-third-party`）在 `"compatible"` 与 `"aot-compatible"` 下报 `warn`，在 `"strict"` 下升级为 `error`。

## 4. Stage-2 节点沙箱派生（`crates/opsd`）、PGO 循环与 `explain-aot`

发布真值始终是 Stage-1 `DeliveryObject`；Stage-2 二进制派生是由 `supacloud-opsd`（`crates/opsd/src/stage2_derivation.rs`）与 `packages/compiler/src/standalone-binary.ts` 托管的不可变本机加速步骤：

```bash
supacloud-compiler derive-binary ./bundle/index.aot.ts \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier native-aot \
  --pgo-auto \
  --json

# 在晋升至 strict 前检查具体的 Bun 1.5 --compile --aot 慢路径成因
supacloud-compiler explain-aot ./src/index.ts --app-only --limit 20 --json
```

- **清空环境沙箱隔离**：Stage-2 先校验 `bundle/index.aot.ts`（`native-aot` 必选）或 `bundle/index.js` 的精确 SHA-256，再在 `env_clear()` 隔离临时目录中启动锁定的宿主机 `bun` 二进制（`--no-env-file`，无租户密钥、无网络访问、无项目 `node_modules`）。
- **内容寻址缓存与 PGO 符号序**：受管 Linux 宿主机将派生结果缓存于 `/var/supacloud/application-derived-cache`（`STAGE2_CACHE_SCHEMA_V2`），缓存键包含 `(source_sha256, tier, compileRuntime, pgoOrderSha256, bun_version, bun_revision, host_os, host_arch)`，通过 `fsync` + `rename` 原子提交。
- **同 ABI 约束**：`--aot`（`aot-compatible` / `native-aot`）禁止跨架构交叉编译（`--target`）；`opsd` 严格在目标宿主机本机 ABI 上派生。
- **慢路径量化诊断（`explain-aot`）**：`explainBunAotSlowPaths` 在临时目录执行 `bun --no-env-file build <entry> --compile --aot --trim --disallow-code-generation-from-strings=strict --explain=json`，输出按命中频次排序的慢路径成因（区分 `appCausesCount` 与 `dependencyCausesCount`）。

## 5. 生态兼容虚拟 Shim、单态对象形状与防回退棘轮

在不改写用户业务方法体 AST 的前提下，编译器执行四项后端 AOT 治理机制：

1. **ESM 优先解析与 ES3/ES5 虚拟原生 Shim（`packages/compiler/src/aot-compat-registry.ts`）**：
   - `AOT_ESM_FIRST_CONDITIONS`（`["aot", "bun", "import", "module"]`）优先命中 `.aot.ts` 与纯 ESM 入口。
   - `AOT_ES3_NATIVE_SHIM_REGISTRY` 将 17 个历史 ES3/ES5 原型补丁包（`function-bind`、`hasown`、`has`、`object-assign`、`isarray`、`object-keys`、`object.entries`、`object.values`、`object.fromentries`、`array-includes`、`string.prototype.trim`、`setprototypeof`、`xtend`、`inherits`、`util-deprecate`、`safe-buffer`、`globalthis`）重定向至零开销 Bun/JSC 原生内建虚拟模块（同时支持 ESM 导入与 `:cjs` `require()` / `require.resolve()` 互操作）。
2. **后端遗留包与 CJS 语法门禁（`SC4253`，与 `SC4108` 互补）**：通过 `forbid-legacy-aot-packages` / `forbidLegacyAotPackages: true` 拦截 CommonJS 语法及 22 个遗留后端包，支持 `allowModules` DI 端口隔离与纯 AST `replace_legacy_aot_import` 自动修复。
3. **JSC 隐藏类 / Structure-ID 单态对象形状治理（`SC4254`）**：通过 `require-monomorphic-aot-shapes` / `requireMonomorphicAotShapes: true` 拦截 `delete obj.prop` 与不一致的 `return { ... }` 属性顺序，提供 `canonicalize_object_shape` AST 自动修复与 I/O 边界 `compileCanonicalObjectMaterializer`（`packages/compiler/src/typebox-aot.ts`）。
4. **防降级治理棘轮（`SC4230` & `SC4235`）**：`SC4230` 守护 `publishAot` 严格度单调递增（`false` [1] -> 可选诊断桥 `"compatible"` [2] -> `true` [3]），拒绝从已启用档位回退；`SC4235` 拒绝新增未豁免路由或任务导致净 AOT 回退数超过基线。
