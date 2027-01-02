# Changelog

## [0.115.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.114.0...compiler-v0.115.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.114.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.113.1...compiler-v0.114.0) (2027-01-01)


### Features

* **compiler,app,cli:** complete Metalama/Roslyn Waves 3-6, includeDerivedTypes, and offline MCP diagnostics ([#3723](https://github.com/vibeunion/supacloud/issues/3723)) ([e90ca76](https://github.com/vibeunion/supacloud/commit/e90ca761987ce508a21ac9436211d4c45464e144))

## [0.113.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.113.0...compiler-v0.113.1) (2027-01-01)


### Miscellaneous Chores

* release main ([#3697](https://github.com/vibeunion/supacloud/issues/3697)) ([d975b30](https://github.com/vibeunion/supacloud/commit/d975b30b4326ce375e28bd202a06a5b76e9d6922))

## [0.113.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.112.0...compiler-v0.113.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.112.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.111.1...compiler-v0.112.0) (2026-12-31)


### Features

* **postrust,js:** enable pgvector by default and add typed vector codecs & typegen ([#3684](https://github.com/vibeunion/supacloud/issues/3684)) ([e272fbd](https://github.com/vibeunion/supacloud/commit/e272fbd772a7d97479cd9a5bfab8c3372108cb4f))
* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.111.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.111.0...compiler-v0.111.1) (2026-12-30)


### Miscellaneous Chores

* release main ([#3658](https://github.com/vibeunion/supacloud/issues/3658)) ([b13d11e](https://github.com/vibeunion/supacloud/commit/b13d11eed4d3872e6197767ed7fd1fa8204adfed))

## [0.111.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.110.0...compiler-v0.111.0) (2026-12-30)


### Features

* **platform:** complete Waves 2-5 JIT credentials, host lockout, compiler LSP, CLI &lt;2kL split & VS Code quickfixes ([#3653](https://github.com/vibeunion/supacloud/issues/3653)) ([fc48915](https://github.com/vibeunion/supacloud/commit/fc48915df0620db2a0592d1f8fb29a1408ec5ecf))

## [0.110.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.109.0...compiler-v0.110.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.109.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.108.1...compiler-v0.109.0) (2026-12-29)


### Features

* **compiler,app,host:** add mechanized falsification, semantic diff, and cancellation guards ([#3634](https://github.com/vibeunion/supacloud/issues/3634)) ([f1b5904](https://github.com/vibeunion/supacloud/commit/f1b5904aa9fff23771ad201a6ce0f105e43e4ba1))

## [0.108.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.108.0...compiler-v0.108.1) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.108.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.107.2...compiler-v0.108.0) (2026-12-28)


### Features

* **crates,packages,scripts:** converge Rust-TS boundaries, AST zero-eval scanner, and edge/CLI bridges ([#3614](https://github.com/vibeunion/supacloud/issues/3614)) ([6a62459](https://github.com/vibeunion/supacloud/commit/6a62459f3048d07afc43c6845871adc8b2645ab1))

## [0.107.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.107.1...compiler-v0.107.2) (2026-12-27)


### Elegance & Refactoring

* **rust,cli,contracts,compiler,opsd:** converge Rust-TS boundaries, CLI routing, and golden contract vectors ([#3606](https://github.com/vibeunion/supacloud/issues/3606)) ([012e5dc](https://github.com/vibeunion/supacloud/commit/012e5dcb8e5d019ce4c4a35f1248ec31d4dd4f43))

## [0.107.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.107.0...compiler-v0.107.1) (2026-12-27)


### Elegance & Refactoring

* **db,compiler,scripts:** add zero-file-sink and canonical GUC ratchets and purge residual SC9009 JSDocs ([#3592](https://github.com/vibeunion/supacloud/issues/3592)) ([4b15de4](https://github.com/vibeunion/supacloud/commit/4b15de44a128ae2f2af148c4e6c8887ab59ce915))
* **worker-supervisor,edge-runtime,delivery,cli:** raise Edge min_compat_epoch to 2 and retire legacy-bun and epoch-1 compat_flags ([#3593](https://github.com/vibeunion/supacloud/issues/3593)) ([fbe5adc](https://github.com/vibeunion/supacloud/commit/fbe5adc90b4278ea65321dafe548976b7d9c37b2))

## [0.107.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.106.1...compiler-v0.107.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **compiler,app,docs:** backend AOT legacy package gate (SC4253), monomorphic shape governance (SC4254), ES3 shim zeroing, and AOT ratchets ([#3577](https://github.com/vibeunion/supacloud/issues/3577)) ([72088f1](https://github.com/vibeunion/supacloud/commit/72088f158fbf4da7f11ef7a0835861fd93b1396c))
* **compiler,delivery,opsd:** static SQL row mappers, SC4108 AOT compat gate, Stage-2 PGO loop, and dynamic benchmark SVG scaling ([#3574](https://github.com/vibeunion/supacloud/issues/3574)) ([736f2d8](https://github.com/vibeunion/supacloud/commit/736f2d8e3a79e07c1a588a7135bd4febbb12e17e))
* **compiler,host,sdk:** enforce 21 .aot.ts exports, host production startup gate, release-evidence zero-eval, and doctor --production ([#3582](https://github.com/vibeunion/supacloud/issues/3582)) ([b7213f6](https://github.com/vibeunion/supacloud/commit/b7213f671dec662e4cf13ee8531b0f6e63ea52ce))
* **compiler,opsd,control-bff,cli:** two-mode .NET PublishAot, closed zero-eval shims, and auto hosted promotion ([#3575](https://github.com/vibeunion/supacloud/issues/3575)) ([33f641b](https://github.com/vibeunion/supacloud/commit/33f641bdad11945db6f7680c975543c040c8ca33))
* **compiler,opsd,packages:** tiered Stage-2 AOT derivation and end-to-end .aot.ts type preservation ([#3571](https://github.com/vibeunion/supacloud/issues/3571)) ([e3b2fa7](https://github.com/vibeunion/supacloud/commit/e3b2fa7ca6dbbeee0d03adbb9a8ade61c03a536c))
* **compiler:** add hybrid aot-compatible profile, hard/soft SC4108 split, CJS virtual shim interop, and explain-aot analyzer ([#3579](https://github.com/vibeunion/supacloud/issues/3579)) ([59ce516](https://github.com/vibeunion/supacloud/commit/59ce516e4eb9e8328877092e344f382cc6d6f80d))


### Bug Fixes

* **compiler,opsd,packages:** preserve .aot.ts types and resolve PR [#3571](https://github.com/vibeunion/supacloud/issues/3571) review findings ([#3572](https://github.com/vibeunion/supacloud/issues/3572)) ([fc1863a](https://github.com/vibeunion/supacloud/commit/fc1863ac3412e2ec541b3fa43b328d1bcc1c4edb))
* **db,compiler,opsd,model-tooling:** pool tsgo syntax sessions, close global/indirect zero-eval gaps, and align db-zenstack range ([#3586](https://github.com/vibeunion/supacloud/issues/3586)) ([69d9295](https://github.com/vibeunion/supacloud/commit/69d9295028df89740b52cc79a1f4ead63d37a57b))
* **delivery,cli,web-console,docs:** align release AOT capability and delivery_tier schemas with two-mode PublishAot ([#3576](https://github.com/vibeunion/supacloud/issues/3576)) ([082877b](https://github.com/vibeunion/supacloud/commit/082877b89a66e4543594a04e62d110374f99e8ee))
* **platform,delivery:** close installer 0755 entrypoints, deployment-evidence refresh observer, Postgres tenant provisioning, and cloud e2e acceptance ([#3584](https://github.com/vibeunion/supacloud/issues/3584)) ([38d97e8](https://github.com/vibeunion/supacloud/commit/38d97e8ff06238a56611c6b1f0486c368960a393))
* preserve typed sidecars in compatible delivery ([#3578](https://github.com/vibeunion/supacloud/issues/3578)) ([a44cd19](https://github.com/vibeunion/supacloud/commit/a44cd1930a3341f99d2d66c7b72a5616dcab9160))


### Elegance & Refactoring

* **compiler,cli,admin,docs:** retire hostTarget, balanced aotProfile, queue delayMs, and bare .env fallback ([#3583](https://github.com/vibeunion/supacloud/issues/3583)) ([246818b](https://github.com/vibeunion/supacloud/commit/246818bc91a745d5da3bf085899c8d21d161a7c0))
* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.106.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.106.0...compiler-v0.106.1) (2026-12-26)


### Miscellaneous Chores

* release main ([#3565](https://github.com/vibeunion/supacloud/issues/3565)) ([d55b7e4](https://github.com/vibeunion/supacloud/commit/d55b7e410eb032723e62b49d0ead03e134f093f7))

## [0.106.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.105.0...compiler-v0.106.0) (2026-12-25)


### Features

* **compiler:** complete Metalama Wave 11 cross-package convergence and ceiling ([#3555](https://github.com/vibeunion/supacloud/issues/3555)) ([4dc4560](https://github.com/vibeunion/supacloud/commit/4dc456045bb2968187e3420f41b401ffc7945c5b))


### Performance Improvements

* **host,compiler:** optimize authenticated SupAuth routes & positional context dispatch ([#3556](https://github.com/vibeunion/supacloud/issues/3556)) ([ed48eea](https://github.com/vibeunion/supacloud/commit/ed48eea30117c8b4357660a44dacb21956700115))

## [0.105.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.104.0...compiler-v0.105.0) (2026-12-25)


### Features

* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))

## [0.104.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.103.0...compiler-v0.104.0) (2026-12-25)


### Features

* **app,compiler:** complete Metalama Wave 9 compile-time ceiling closure (auto-woven contracts, SC4053, SC4054, SC4250) ([#3538](https://github.com/vibeunion/supacloud/issues/3538)) ([d1b8283](https://github.com/vibeunion/supacloud/commit/d1b82837fb6c8fbf9c17769357571834c0c23cbb))
* **compiler,host:** preserve .aot.ts types, devirtualize controller invokers & add Stage-2 PGO derive-binary ([#3537](https://github.com/vibeunion/supacloud/issues/3537)) ([8c78e03](https://github.com/vibeunion/supacloud/commit/8c78e039730abfeb74e7f661fed8fa68f521a000))


### Bug Fixes

* **compiler,host:** preserve bytecode FTL JIT identifiers, isolate params mutability & seal Stage-1/2 .aot.ts bundling ([#3539](https://github.com/vibeunion/supacloud/issues/3539)) ([95b51ae](https://github.com/vibeunion/supacloud/commit/95b51aea3d35e004f15363dad041055790ae6470))


### Performance Improvements

* **compiler,host:** eliminate per-request decoder allocations and flatten bun-native hot paths ([#3532](https://github.com/vibeunion/supacloud/issues/3532)) ([6ac8088](https://github.com/vibeunion/supacloud/commit/6ac8088281642962b9d3de6b16b047634d09e485))

## [0.103.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.102.1...compiler-v0.103.0) (2026-12-25)


### Features

* **compiler,cli,standalone:** add client env governance, Vite preset, runtime config, and built OIDC smoke ([#3509](https://github.com/vibeunion/supacloud/issues/3509)) ([2b49925](https://github.com/vibeunion/supacloud/commit/2b499253738f019ddeb4e1c4de6268cec155c56b))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.102.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.102.0...compiler-v0.102.1) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.102.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.101.0...compiler-v0.102.0) (2026-12-25)


### Features

* **db,compiler:** split @supacloud/db runtime/governance exports and enforce portability across all bundlers ([#3502](https://github.com/vibeunion/supacloud/issues/3502)) ([96f43bb](https://github.com/vibeunion/supacloud/commit/96f43bb0bf36b4f6f30129255c3fbea2a610be03))

## [0.101.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.100.1...compiler-v0.101.0) (2026-12-25)


### Features

* **app,compiler:** complete Metalama Wave-7 convergence and ceiling governance ([#3493](https://github.com/vibeunion/supacloud/issues/3493)) ([e295c1b](https://github.com/vibeunion/supacloud/commit/e295c1bd4ca2b9ee6cdd19c661a631043389ea59))


### Bug Fixes

* **db:** lazy-load libpg-query so backend bundles stay portable ([#3500](https://github.com/vibeunion/supacloud/issues/3500)) ([1a14722](https://github.com/vibeunion/supacloud/commit/1a14722c13d5e8c530add70fc44ebd5408ea3972))

## [0.100.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.100.0...compiler-v0.100.1) (2026-12-25)


### Bug Fixes

* **compiler:** keep SC9001-SC9009 active during 0.100 release ([#3494](https://github.com/vibeunion/supacloud/issues/3494)) ([843ec02](https://github.com/vibeunion/supacloud/commit/843ec02aadc0bafa2e780ace3bc9ee03ae59dad8))

## [0.100.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.99.0...compiler-v0.100.0) (2026-12-25)


### Features

* **compiler,app:** compile-time cache, storage, outbox queue, and media static governance ([#3488](https://github.com/vibeunion/supacloud/issues/3488)) ([0f72a5b](https://github.com/vibeunion/supacloud/commit/0f72a5b9409f72975014e9b44fc173d568ba4cd1))

## [0.99.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.98.0...compiler-v0.99.0) (2026-12-24)


### Features

* **compiler,app:** align compile-time ReBAC v1.2 static governance with Metalama ([#3486](https://github.com/vibeunion/supacloud/issues/3486)) ([e88275a](https://github.com/vibeunion/supacloud/commit/e88275ae04e3209ec5dbbfc6fa2e1c7959b58628))


### Bug Fixes

* **db,compiler,opsd:** automate Bun SQL host pool lifecycle and URL boundary validation ([#3485](https://github.com/vibeunion/supacloud/issues/3485)) ([bba926b](https://github.com/vibeunion/supacloud/commit/bba926b455ca4b597d27a3b468004830c04f5efb))

## [0.98.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.97.0...compiler-v0.98.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))

## [0.97.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.96.0...compiler-v0.97.0) (2026-12-24)


### Features

* **compiler,delivery:** complete Phase-6 Metalama convergence (controller/inherited divorce, SC4039 quickfix, LSP hover, contracts ratchet) ([#3469](https://github.com/vibeunion/supacloud/issues/3469)) ([cabe374](https://github.com/vibeunion/supacloud/commit/cabe3747573c8ff2fcf73d178e6442238f34de14))

## [0.96.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.95.0...compiler-v0.96.0) (2026-12-24)


### Features

* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))
* **app,compiler:** add Metalama hierarchical options, inherited cascade, ifEligible selectors, and SC4039/SC4216/SC4217 governance ([#3465](https://github.com/vibeunion/supacloud/issues/3465)) ([423d6ff](https://github.com/vibeunion/supacloud/commit/423d6ffbd8ff0184fd55734197147d472780636c))

## [0.95.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.94.1...compiler-v0.95.0) (2026-12-24)


### Features

* **compiler,app,delivery:** complete Metalama Phase 4 compile-time AOP & fabric convergence ([#3457](https://github.com/vibeunion/supacloud/issues/3457)) ([c98b9f8](https://github.com/vibeunion/supacloud/commit/c98b9f80feda050e872f5c761479bc04099cdcd0))

## [0.94.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.94.0...compiler-v0.94.1) (2026-12-24)


### Miscellaneous Chores

* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))

## [0.94.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.93.0...compiler-v0.94.0) (2026-12-24)


### Features

* **app,compiler:** complete Metalama Phase 2-3 compile-time AOP & fabric alignment ([#3438](https://github.com/vibeunion/supacloud/issues/3438)) ([3da012c](https://github.com/vibeunion/supacloud/commit/3da012c22b72c170ae9b348cb43d14939c141e7d))
* **compiler,db:** add Metalama fabrics, aspect ordering/eligibility, and data-plane contracts ([#3427](https://github.com/vibeunion/supacloud/issues/3427)) ([0db5df0](https://github.com/vibeunion/supacloud/commit/0db5df0b3bc184d93dae1e032f5ffe02a73945a2))
* **compiler,delivery:** version-gated deprecation auto-retirement (SC9001-SC9005) & migration codemods ([#3432](https://github.com/vibeunion/supacloud/issues/3432)) ([c02d350](https://github.com/vibeunion/supacloud/commit/c02d350ca9c4e7214b733d09317c643491924a79))


### Bug Fixes

* **compiler:** extend SC9001-SC9005 auto-retirement window ([#3444](https://github.com/vibeunion/supacloud/issues/3444)) ([61c7cb3](https://github.com/vibeunion/supacloud/commit/61c7cb349a73793f60764c9d8073993682ec37bd))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.93.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.92.2...compiler-v0.93.0) (2026-12-24)


### Features

* **compiler:** add aspect policies, provenance, and conflict quickfix ([#3425](https://github.com/vibeunion/supacloud/issues/3425)) ([c81f5cf](https://github.com/vibeunion/supacloud/commit/c81f5cfa18323c5a7f490cf7602de71b3ed98bbb))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **compiler:** import ApplicationGraph in RLS lint test ([#3386](https://github.com/vibeunion/supacloud/issues/3386)) ([4a6dea6](https://github.com/vibeunion/supacloud/commit/4a6dea6be13df1a2364fab4bb3938d49d64f7501))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))


### Performance Improvements

* **host,compiler:** decouple pendingWork direct fast-path and optimize AOT response serializers ([#3390](https://github.com/vibeunion/supacloud/issues/3390)) ([48f93b4](https://github.com/vibeunion/supacloud/commit/48f93b4da1cfb492a70fc88443e8a859f027e8a6))


### Miscellaneous Chores

* **compiler:** migrate migration-policy, consumer verification, and model-tooling to @supacloud/host ([#3382](https://github.com/vibeunion/supacloud/issues/3382)) ([5db2008](https://github.com/vibeunion/supacloud/commit/5db200871766fc6b355e426759487c95b0a226c2))

## [0.92.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.92.1...compiler-v0.92.2) (2026-12-22)


### Bug Fixes

* **compiler:** eliminate false-positive RLS lint diagnostics on platform schemas, deferred policyRls, and internal roles ([#3380](https://github.com/vibeunion/supacloud/issues/3380)) ([fd28e96](https://github.com/vibeunion/supacloud/commit/fd28e96d376b17a68b1b136d36d8ae2081e976f4))

## [0.92.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.92.0...compiler-v0.92.1) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.92.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.91.0...compiler-v0.92.0) (2026-12-22)


### Features

* **app,compiler,data-gateway:** add @Sse/@Ndjson catalog AOT promotion, P0-P3 projections, SC4234-SC4236 ratchet & zero-alloc data kernels ([#3355](https://github.com/vibeunion/supacloud/issues/3355)) ([6e57615](https://github.com/vibeunion/supacloud/commit/6e5761568dac853e7a8c83225273ff0e7ca25081))


### Bug Fixes

* **compiler:** drop unused route-schema-aot imports from OpenAPI codegen ([dee3aef](https://github.com/vibeunion/supacloud/commit/dee3aef8649650e3fc746f172adc7fa1ee6db05b))
* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))

## [0.91.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.90.0...compiler-v0.91.0) (2026-12-22)


### Features

* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))

## [0.90.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.89.0...compiler-v0.90.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.89.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.88.0...compiler-v0.89.0) (2026-12-21)


### Features

* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.88.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.87.0...compiler-v0.88.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))

## [0.87.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.86.0...compiler-v0.87.0) (2026-12-21)


### Features

* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))


### Bug Fixes

* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))

## [0.86.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.85.0...compiler-v0.86.0) (2026-12-20)


### Features

* **compiler,elysia:** zero-Elysia bun-native host parity and 6-part Full AOT pipeline ([#3288](https://github.com/vibeunion/supacloud/issues/3288)) ([6107bb2](https://github.com/vibeunion/supacloud/commit/6107bb22ad77b97933b36066527c67e291a226d2))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.85.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.84.1...compiler-v0.85.0) (2026-12-19)


### Features

* **compiler,elysia:** auto-emit static TypeBox Code() route validators for zero-eval AOT builds ([#3271](https://github.com/vibeunion/supacloud/issues/3271)) ([e39699f](https://github.com/vibeunion/supacloud/commit/e39699fc06252efb5bb5abe729d2120196e07d48))


### Performance Improvements

* **management-api,supacloud-lite:** isolate tenant Bun.build env and precompile TypeBox checks ([#3269](https://github.com/vibeunion/supacloud/issues/3269)) ([f2d97d2](https://github.com/vibeunion/supacloud/commit/f2d97d20c54650f369491cdad209172f04b92837))

## [0.84.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.84.0...compiler-v0.84.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.84.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.83.2...compiler-v0.84.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))


### Bug Fixes

* **aot:** harden static validator codegen and Bun native policy guards ([#3264](https://github.com/vibeunion/supacloud/issues/3264)) ([f678036](https://github.com/vibeunion/supacloud/commit/f67803694daba770c4be363e7c486bc3e28c1a03))

## [0.83.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.83.1...compiler-v0.83.2) (2026-12-19)


### Miscellaneous Chores

* release main ([#3253](https://github.com/vibeunion/supacloud/issues/3253)) ([47df7d0](https://github.com/vibeunion/supacloud/commit/47df7d070b506167f1b8ee657dec7dfefb6c3bf1))

## [0.83.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.83.0...compiler-v0.83.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.83.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.82.0...compiler-v0.83.0) (2026-12-18)


### Features

* **compiler:** emit /llms.txt, /.well-known/model-context.json, and x-supacloud.agent OpenAPI metadata ([#3245](https://github.com/vibeunion/supacloud/issues/3245)) ([9336e74](https://github.com/vibeunion/supacloud/commit/9336e74b46011d8a4a302c8d68f0d4da656f8c6c))


### Bug Fixes

* **compiler:** emit agent surface artifacts and cover wildcard routes ([#3246](https://github.com/vibeunion/supacloud/issues/3246)) ([f6771ed](https://github.com/vibeunion/supacloud/commit/f6771ed38a5e50c602009ffd5e4d8c0559594061))

## [0.82.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.81.0...compiler-v0.82.0) (2026-12-18)


### Features

* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))

## [0.81.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.80.0...compiler-v0.81.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.80.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.79.0...compiler-v0.80.0) (2026-12-17)


### Features

* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.79.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.78.1...compiler-v0.79.0) (2026-12-16)


### Features

* add permission catalog manifest sync and soft validation ([#3167](https://github.com/vibeunion/supacloud/issues/3167)) ([ca7849c](https://github.com/vibeunion/supacloud/commit/ca7849ceff38827d5879fa225104149106290f38))
* **compiler:** add offline database governance checks ([#3165](https://github.com/vibeunion/supacloud/issues/3165)) ([a27a6fb](https://github.com/vibeunion/supacloud/commit/a27a6fb6ce468f2afd8339e8e29db09924b5a3fc))
* **compiler:** add permission syntax governance ([#3166](https://github.com/vibeunion/supacloud/issues/3166)) ([ccdfa38](https://github.com/vibeunion/supacloud/commit/ccdfa38ca01587cd661c7c8a45790f5438db1f95))
* **compiler:** emit route permission metadata and runtime guards ([#3164](https://github.com/vibeunion/supacloud/issues/3164)) ([703a183](https://github.com/vibeunion/supacloud/commit/703a183f2dbb80778124a13fc51bd08fd91415c2))

## [0.78.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.78.0...compiler-v0.78.1) (2026-12-16)


### Miscellaneous Chores

* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))

## [0.78.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.77.0...compiler-v0.78.0) (2026-12-15)


### Features

* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))

## [0.77.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.76.0...compiler-v0.77.0) (2026-12-15)


### Features

* add Round-2 Vibecoding 3-tier FSM, hybrid RRF search, [@pii](https://github.com/pii) auto-weaving, snapshot lock, @Job pgmq, and live MCP resources ([#3142](https://github.com/vibeunion/supacloud/issues/3142)) ([fb21042](https://github.com/vibeunion/supacloud/commit/fb21042db9434f3dffc49d6fef84fcd7b7e39ab3))

## [0.76.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.75.0...compiler-v0.76.0) (2026-12-15)


### Features

* expand ZModel RLS projection with InitPlan, multi-role, composite SQL, and AST diffing ([#3137](https://github.com/vibeunion/supacloud/issues/3137)) ([3db50a2](https://github.com/vibeunion/supacloud/commit/3db50a213c64101e7623bc666d8c448761be5fb4))

## [0.75.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.74.2...compiler-v0.75.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))

## [0.74.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.74.1...compiler-v0.74.2) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.74.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.74.0...compiler-v0.74.1) (2026-12-11)


### Miscellaneous Chores

* release main ([#3053](https://github.com/vibeunion/supacloud/issues/3053)) ([326ba47](https://github.com/vibeunion/supacloud/commit/326ba474a52cb425c8f2f5c238c5c02d287e0af2))

## [0.74.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.73.0...compiler-v0.74.0) (2026-12-10)


### Features

* **compiler:** accept readonly arrays in SupaCloudConfig and CompileOptions ([#3047](https://github.com/vibeunion/supacloud/issues/3047)) ([c59c45e](https://github.com/vibeunion/supacloud/commit/c59c45e95c1ea3b84c38d2e6e5387ef7a4991378))
* **compiler:** support rpcGoverned branched commands and databaseGovernance.catalogWarnings policy ([#3046](https://github.com/vibeunion/supacloud/issues/3046)) ([9d68bd9](https://github.com/vibeunion/supacloud/commit/9d68bd949813e621ebe5a8c4bf6e13aa49d46d7d))


### Bug Fixes

* **compiler:** stop type-safety scanner from stalling on hash tokens ([#3043](https://github.com/vibeunion/supacloud/issues/3043)) ([26c0adb](https://github.com/vibeunion/supacloud/commit/26c0adbc771b6e558dbc86ffc380298b99fb24b1))

## [0.73.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.72.0...compiler-v0.73.0) (2026-12-09)


### Features

* **compiler,cli:** anti-spaghetti governance ratchet + vibecoding extended eval ([#3012](https://github.com/vibeunion/supacloud/issues/3012)) ([fb1e24c](https://github.com/vibeunion/supacloud/commit/fb1e24c1aec823d109e07067db62ece44a815794))

## [0.72.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.71.0...compiler-v0.72.0) (2026-12-09)


### Features

* **vibecoding:** Wave 7 + Vue 3 Chrome E2E, job-slice retries/DLQ, Slice UI UX, and pixel diff snapshots ([#2999](https://github.com/vibeunion/supacloud/issues/2999)) ([e2e6af6](https://github.com/vibeunion/supacloud/commit/e2e6af6431e028f264458ea9480c85a94f23460e))

## [0.71.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.70.0...compiler-v0.71.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.70.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.69.0...compiler-v0.70.0) (2026-12-06)


### Features

* **cli:** simplify edge_functions deploy database secret binding ([#2972](https://github.com/vibeunion/supacloud/issues/2972)) ([2f9b78f](https://github.com/vibeunion/supacloud/commit/2f9b78f24eb423f8d437b31952fcd4ba5f3c682e))

## [0.69.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.68.0...compiler-v0.69.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.68.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.67.3...compiler-v0.68.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.67.3](https://github.com/vibeunion/supacloud/compare/compiler-v0.67.2...compiler-v0.67.3) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.67.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.67.1...compiler-v0.67.2) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.67.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.67.0...compiler-v0.67.1) (2026-11-30)


### Miscellaneous Chores

* release main ([#2904](https://github.com/vibeunion/supacloud/issues/2904)) ([04ff073](https://github.com/vibeunion/supacloud/commit/04ff07312547af9e8726a9af82d0aa2af0a57df1))

## [0.67.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.66.2...compiler-v0.67.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.66.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.66.1...compiler-v0.66.2) (2026-11-25)


### Bug Fixes

* **compiler:** stop repeated library loads from timing out route-contract checks ([#2804](https://github.com/vibeunion/supacloud/issues/2804)) ([25f181e](https://github.com/vibeunion/supacloud/commit/25f181ec8b6aa2d92b6d277d883701c04af3f6fe))

## [0.66.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.66.0...compiler-v0.66.1) (2026-11-24)


### Bug Fixes

* **db:** stop default library ASTs from stalling noImplicitThis ([#2799](https://github.com/vibeunion/supacloud/issues/2799)) ([12bdda1](https://github.com/vibeunion/supacloud/commit/12bdda13f08404626a6a881051dee2fc9b3e969b))

## [0.66.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.65.0...compiler-v0.66.0) (2026-11-24)


### Features

* serve public /graphql/v1 with Postrust GraphQL ([ce7b167](https://github.com/vibeunion/supacloud/commit/ce7b167a57b4d22971865e8b07e7e55187be1033))

## [0.65.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.64.0...compiler-v0.65.0) (2026-11-24)


### Features

* **app:** complete inference and ownership rollout ([#2776](https://github.com/vibeunion/supacloud/issues/2776)) ([4b48472](https://github.com/vibeunion/supacloud/commit/4b484728eecca66f3e2ae3c3c9949e8324900e16))

## [0.64.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.63.1...compiler-v0.64.0) (2026-11-23)


### Features

* **db:** add compile-time operation ownership governance ([#2763](https://github.com/vibeunion/supacloud/issues/2763)) ([d5f5b3e](https://github.com/vibeunion/supacloud/commit/d5f5b3eb7fc1ae5484a9f78f3ae08d3dd9ede04f))
* **db:** add operation ownership adoption workflow ([#2765](https://github.com/vibeunion/supacloud/issues/2765)) ([c3df7ad](https://github.com/vibeunion/supacloud/commit/c3df7ada5cd16672370ec45b968959eb78296ba4))

## [0.63.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.63.0...compiler-v0.63.1) (2026-11-21)


### Bug Fixes

* **edge-runtime:** scope Function database bindings across activation paths ([#2754](https://github.com/vibeunion/supacloud/issues/2754)) ([c7c4c11](https://github.com/vibeunion/supacloud/commit/c7c4c11f88022eaed1b1840bd613c4127c5563cc))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.9...compiler-v0.63.0) (2026-11-20)


### Features

* **compiler:** bind model commands directly to Functions ([#2748](https://github.com/vibeunion/supacloud/issues/2748)) ([b025da6](https://github.com/vibeunion/supacloud/commit/b025da66ce026b0baa85cb351ec8a1ddba3253a7))

## [0.62.9](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.8...compiler-v0.62.9) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.62.8](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.7...compiler-v0.62.8) (2026-11-19)


### Bug Fixes

* **delivery:** bundle model-command runtime dependencies ([#2693](https://github.com/vibeunion/supacloud/issues/2693)) ([66658c9](https://github.com/vibeunion/supacloud/commit/66658c9f1b61b1315dfa895133ca6493a2037989))

## [0.62.7](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.6...compiler-v0.62.7) (2026-11-14)


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **elysia:** accept compiler effect mode route metadata ([#2649](https://github.com/vibeunion/supacloud/issues/2649)) ([2642b20](https://github.com/vibeunion/supacloud/commit/2642b20d8aa2cff061f8a4edae0f0f94fec51066))
* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.62.6](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.5...compiler-v0.62.6) (2026-11-11)


### Bug Fixes

* **compiler:** name the real write lanes in the context pack ([#2599](https://github.com/vibeunion/supacloud/issues/2599)) ([af0ad4d](https://github.com/vibeunion/supacloud/commit/af0ad4ddc51ee79e7ab2f37f7f5709a55b60fc16))

## [0.62.5](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.4...compiler-v0.62.5) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.62.4](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.3...compiler-v0.62.4) (2026-11-11)


### Documentation

* **compiler:** clarify delivery database injection boundary ([#2587](https://github.com/vibeunion/supacloud/issues/2587)) ([0f1b358](https://github.com/vibeunion/supacloud/commit/0f1b358651a67c190ad9574cd1fd79e8724b880d))

## [0.62.3](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.2...compiler-v0.62.3) (2026-11-11)


### Bug Fixes

* **elysia:** align every pin on Elysia 2.0.0-rc.3 ([#2575](https://github.com/vibeunion/supacloud/issues/2575)) ([2f1e7d5](https://github.com/vibeunion/supacloud/commit/2f1e7d5f1714685a872d5eea3e445797c1171b84))

## [0.62.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.1...compiler-v0.62.2) (2026-11-10)


### Miscellaneous Chores

* release main ([#2544](https://github.com/vibeunion/supacloud/issues/2544)) ([f4b1663](https://github.com/vibeunion/supacloud/commit/f4b1663f70f0cf208a8207b9308a311c49fa37c5))

## [0.62.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.62.0...compiler-v0.62.1) (2026-11-10)


### Bug Fixes

* **compiler:** keep reconcile warn diagnostics non-blocking ([#2527](https://github.com/vibeunion/supacloud/issues/2527)) ([c03a662](https://github.com/vibeunion/supacloud/commit/c03a66228b0370949e990e4577682adc97c7c1c9))
* **compiler:** let database governance warnings keep compiling ([#2533](https://github.com/vibeunion/supacloud/issues/2533)) ([db0d37d](https://github.com/vibeunion/supacloud/commit/db0d37d900b2b19f1b6bde20f463127b55885308))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.61.0...compiler-v0.62.0) (2026-11-10)


### Features

* **compiler:** add semantic codebase identity lens ([#2512](https://github.com/vibeunion/supacloud/issues/2512)) ([c611783](https://github.com/vibeunion/supacloud/commit/c611783f9ffa060112a497e9daaea0e83857e2b2))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.60.0...compiler-v0.61.0) (2026-11-09)


### Features

* **compiler:** use platform-owned database governance ([#2511](https://github.com/vibeunion/supacloud/issues/2511)) ([da02972](https://github.com/vibeunion/supacloud/commit/da02972781b6b63a9846390de1ea3b580cc6ce19))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.59.0...compiler-v0.60.0) (2026-11-09)


### Features

* **db:** introduce backend-neutral database contract ([#2506](https://github.com/vibeunion/supacloud/issues/2506)) ([a48247b](https://github.com/vibeunion/supacloud/commit/a48247b2f2424ec0da1e3094d25cb5d299be3435))


### Bug Fixes

* **compiler:** preserve fallback command execution paths ([#2498](https://github.com/vibeunion/supacloud/issues/2498)) ([157223e](https://github.com/vibeunion/supacloud/commit/157223edb2490efe804f811ccd1f5585f201ed43))
* **db:** preserve JSON contracts and add governed function calls ([#2497](https://github.com/vibeunion/supacloud/issues/2497)) ([5800626](https://github.com/vibeunion/supacloud/commit/580062627732b81ab1f35d1faaefbc24eabda057))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.58.0...compiler-v0.59.0) (2026-11-07)


### Features

* **worker:** support horizontal queue scaling ([#2488](https://github.com/vibeunion/supacloud/issues/2488)) ([4aaa04e](https://github.com/vibeunion/supacloud/commit/4aaa04e0f65ca586e6f7db673fc861366b382614))


### Bug Fixes

* **platform:** align command and database contracts ([#2491](https://github.com/vibeunion/supacloud/issues/2491)) ([866f534](https://github.com/vibeunion/supacloud/commit/866f5343974c6fe197328eaac18bf423ed2852c2))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.57.2...compiler-v0.58.0) (2026-11-06)


### Features

* make Effect optional for simple CRUD routes ([#2455](https://github.com/vibeunion/supacloud/issues/2455)) ([bbff2c9](https://github.com/vibeunion/supacloud/commit/bbff2c98f95793c0f051bbb995bddbba20ae5bbe))

## [0.57.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.57.1...compiler-v0.57.2) (2026-11-05)


### Bug Fixes

* pin npmjs registry for ZenStack workspace checks ([#2451](https://github.com/vibeunion/supacloud/issues/2451)) ([07e74f9](https://github.com/vibeunion/supacloud/commit/07e74f97e92e436a7dbc509ad4a980be7762a84b))

## [0.57.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.57.0...compiler-v0.57.1) (2026-11-05)


### Bug Fixes

* **compiler:** treat RPC-declared commands as a governed boundary ([#2446](https://github.com/vibeunion/supacloud/issues/2446)) ([7319951](https://github.com/vibeunion/supacloud/commit/7319951f11f2ab1301278623b32eecd111f81d0b))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.56.0...compiler-v0.57.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.55.1...compiler-v0.56.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427))

### Features

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427)) ([6458711](https://github.com/vibeunion/supacloud/commit/6458711e41fb54fda6ab147bf500185cb903a7e9))

## [0.55.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.55.0...compiler-v0.55.1) (2026-11-04)


### Performance Improvements

* **runtime:** cache direct invokers and validate framework comparisons ([#2426](https://github.com/vibeunion/supacloud/issues/2426)) ([3b39f67](https://github.com/vibeunion/supacloud/commit/3b39f675ce99e81718c0f18bf352fdd74de9b146))
* **runtime:** standardize createApplication and add framework benchmark ([#2425](https://github.com/vibeunion/supacloud/issues/2425)) ([411f1c2](https://github.com/vibeunion/supacloud/commit/411f1c294f7e59a982e7cd26ff2c51c2110b5a40))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.54.0...compiler-v0.55.0) (2026-11-03)


### Features

* **contracts:** establish strict database and task API boundaries ([#2414](https://github.com/vibeunion/supacloud/issues/2414)) ([391aba9](https://github.com/vibeunion/supacloud/commit/391aba9dd0ef70364c066714c2045f6dc5dcdbb3))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.53.1...compiler-v0.54.0) (2026-11-02)


### Features

* **compiler:** resolve shared const Effect declarations ([#2343](https://github.com/vibeunion/supacloud/issues/2343)) ([354e188](https://github.com/vibeunion/supacloud/commit/354e188699772fbd78c2cb725e1d11adb7cf8192))
* **effect:** let declared error mappings opt into instance code/message/status ([#2348](https://github.com/vibeunion/supacloud/issues/2348)) ([994787a](https://github.com/vibeunion/supacloud/commit/994787a9345c41ca57672e7e1ec78c54c3386af8))
* **effect:** require an explicit retry policy ([#2374](https://github.com/vibeunion/supacloud/issues/2374)) ([132acb5](https://github.com/vibeunion/supacloud/commit/132acb5b5dcaf944713713bb0c75eb6d17267f84))


### Bug Fixes

* **compiler:** resolve only const Effect catalogs ([#2369](https://github.com/vibeunion/supacloud/issues/2369)) ([8ae2c83](https://github.com/vibeunion/supacloud/commit/8ae2c833a379e28b90ed6f5da640eeaa48948c55))


### Documentation

* **database-governance:** document compiler governance modes ([#2344](https://github.com/vibeunion/supacloud/issues/2344)) ([71ac583](https://github.com/vibeunion/supacloud/commit/71ac583b516d848f47ea051d89be8a4c21df3c93))


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.53.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.53.0...compiler-v0.53.1) (2026-11-02)


### Bug Fixes

* **compiler:** accept canonical macOS temporary roots ([#2339](https://github.com/vibeunion/supacloud/issues/2339)) ([c9f5074](https://github.com/vibeunion/supacloud/commit/c9f5074947dfe701583b6a2bb11a18633eb77db2))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.52.2...compiler-v0.53.0) (2026-11-01)


### Features

* **compiler:** run a fix loop inside an isolated preview ([#2328](https://github.com/vibeunion/supacloud/issues/2328)) ([dac2a75](https://github.com/vibeunion/supacloud/commit/dac2a75f77ed7bb12fe8cd8c1aec55ed988c828e))

## [0.52.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.52.1...compiler-v0.52.2) (2026-10-31)


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.52.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.52.0...compiler-v0.52.1) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.51.2...compiler-v0.52.0) (2026-10-27)


### Features

* **compiler:** build module-owned Function targets ([#2271](https://github.com/vibeunion/supacloud/issues/2271)) ([2baa6cd](https://github.com/vibeunion/supacloud/commit/2baa6cd3b900059ff5e4211abeee4be54b06eae1))
* **compiler:** support OpenAPI generation without eager snapshots ([#2272](https://github.com/vibeunion/supacloud/issues/2272)) ([b1ac067](https://github.com/vibeunion/supacloud/commit/b1ac06715c3d63828222d42d0232c3d208e1f025))

## [0.51.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.51.1...compiler-v0.51.2) (2026-10-27)


### Miscellaneous Chores

* release main ([#2265](https://github.com/vibeunion/supacloud/issues/2265)) ([a53fcdd](https://github.com/vibeunion/supacloud/commit/a53fcdd52feda11400a2129fc563abe8db61b63a))

## [0.51.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.51.0...compiler-v0.51.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.50.1...compiler-v0.51.0) (2026-10-20)


### Features

* **route:** publish feature read permissions ([#2203](https://github.com/vibeunion/supacloud/issues/2203)) ([65ee9bf](https://github.com/vibeunion/supacloud/commit/65ee9bf6948a63700c4966ac71f48d47551eb30b))

## [0.50.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.50.0...compiler-v0.50.1) (2026-10-19)


### Bug Fixes

* **compiler:** govern external feature cache invalidation ([#2184](https://github.com/vibeunion/supacloud/issues/2184)) ([905ca9c](https://github.com/vibeunion/supacloud/commit/905ca9c123b0ce3451839fbf09fd5c66501d8e06))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.49.0...compiler-v0.50.0) (2026-10-19)


### Features

* **cli:** require database provenance for feature generation ([#2167](https://github.com/vibeunion/supacloud/issues/2167)) ([8e1eb5d](https://github.com/vibeunion/supacloud/commit/8e1eb5d500898cf822b79884b4a3012b9f030d09))


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.48.0...compiler-v0.49.0) (2026-10-19)


### Features

* **compiler:** support route-level idempotency contracts ([#2145](https://github.com/vibeunion/supacloud/issues/2145)) ([dc8ffe0](https://github.com/vibeunion/supacloud/commit/dc8ffe0c888dcaaf4f98d90b084cfeea7311d944))
* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))
* **compiler:** verify feature route governance in migration assessment ([#2156](https://github.com/vibeunion/supacloud/issues/2156)) ([c5b162a](https://github.com/vibeunion/supacloud/commit/c5b162ae32839f576756144730c33da13dd2f1d0))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.47.3...compiler-v0.48.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))
* **compiler:** enforce feature persistence boundaries ([#2062](https://github.com/vibeunion/supacloud/issues/2062)) ([aeaa158](https://github.com/vibeunion/supacloud/commit/aeaa158bb452cf44d0122b321e3fc12777c11543))
* govern conditional command adapters ([#2120](https://github.com/vibeunion/supacloud/issues/2120)) ([bf3258f](https://github.com/vibeunion/supacloud/commit/bf3258f050c79a9148e8be3872055ee0f7999f46))


### Bug Fixes

* **compiler:** export FeaturePersistenceNode ([#2063](https://github.com/vibeunion/supacloud/issues/2063)) ([20937d4](https://github.com/vibeunion/supacloud/commit/20937d4fc17df43d8df7b8c3e66d37b1b271e511))
* **delivery:** align release upload limits at 500 MiB ([#2075](https://github.com/vibeunion/supacloud/issues/2075)) ([14f25d4](https://github.com/vibeunion/supacloud/commit/14f25d4aee7cb41118f6849ca0a36373b3e14bcf))

## [0.47.3](https://github.com/vibeunion/supacloud/compare/compiler-v0.47.2...compiler-v0.47.3) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))
* **compiler:** include feature specs in context files ([#2045](https://github.com/vibeunion/supacloud/issues/2045)) ([56d4db3](https://github.com/vibeunion/supacloud/commit/56d4db3fb87c13c0d0d4a1331c5dfc7ef0c697cf))

## [0.47.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.47.1...compiler-v0.47.2) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.47.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.47.0...compiler-v0.47.1) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.7...compiler-v0.47.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))
* add Supabase-compatible procedure client transport ([#1634](https://github.com/vibeunion/supacloud/issues/1634)) ([661351a](https://github.com/vibeunion/supacloud/commit/661351ae507877a463a5aab1bd49a27c9bd77cfa))
* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* **cli:** make supacloud the one-command deploy entrypoint ([#1817](https://github.com/vibeunion/supacloud/issues/1817)) ([4be5da5](https://github.com/vibeunion/supacloud/commit/4be5da5a9284220610474ca290c708ce982d51bf))
* **compiler,query,supacloud-js:** procedure façade, supabase-js compatibility, and @supacloud/query adapter ([#1653](https://github.com/vibeunion/supacloud/issues/1653)) ([8ed8d1a](https://github.com/vibeunion/supacloud/commit/8ed8d1ad594ab981e6d03333ad35248608467992))
* **compiler:** add application development context contract (P1-4) ([#1516](https://github.com/vibeunion/supacloud/issues/1516)) ([8bf40fc](https://github.com/vibeunion/supacloud/commit/8bf40fc5988aaf075c7c3d8a319798bb11e366fd))
* **compiler:** add business execution timeline to execution context (P0-3) ([#1515](https://github.com/vibeunion/supacloud/issues/1515)) ([0ec5ace](https://github.com/vibeunion/supacloud/commit/0ec5ace9c5be047a8b73b1da6ed58a5a55ab687b))
* **compiler:** add line-ending-normalized GraphQL schema diagnostics ([#1595](https://github.com/vibeunion/supacloud/issues/1595)) ([5aa4ec5](https://github.com/vibeunion/supacloud/commit/5aa4ec50a82fbf1b0a22b051039516ab5e46cf9c))
* **compiler:** add validated application resource model ([#1512](https://github.com/vibeunion/supacloud/issues/1512)) ([c7ed93b](https://github.com/vibeunion/supacloud/commit/c7ed93b5cd50107ba0c61ac002e1c254907aa6a5))
* **compiler:** diagnose browser-unsafe client schemas ([#1679](https://github.com/vibeunion/supacloud/issues/1679)) ([18582fc](https://github.com/vibeunion/supacloud/commit/18582fcc0384246d87660cb42b6b4acbdc475b5e))
* **compiler:** enforce database governance mode ([#1869](https://github.com/vibeunion/supacloud/issues/1869)) ([e5fc691](https://github.com/vibeunion/supacloud/commit/e5fc69198e6220ddf5ccbc58e1f5b31804f05273))
* **compiler:** enforce semantic Effect guardrails ([#1746](https://github.com/vibeunion/supacloud/issues/1746)) ([d1995ef](https://github.com/vibeunion/supacloud/commit/d1995ef1add86792946b5efa03e0dfb43386e3e6))
* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))
* **compiler:** make database source governance deterministic by default ([#1875](https://github.com/vibeunion/supacloud/issues/1875)) ([e340aed](https://github.com/vibeunion/supacloud/commit/e340aedca7c025462c23ad76a6ed0a553c061b5b))
* **compiler:** resolve bounded per-environment resource bindings ([#1523](https://github.com/vibeunion/supacloud/issues/1523)) ([3305d61](https://github.com/vibeunion/supacloud/commit/3305d618be63da23945a537715632760c67784df))
* **compiler:** ship validated development contexts in delivery builds ([#1518](https://github.com/vibeunion/supacloud/issues/1518)) ([70f944b](https://github.com/vibeunion/supacloud/commit/70f944b3b4f48b265158dfdaf9fbe91878445498))
* **compiler:** validate complete local runtime bindings before bounded projection ([#1526](https://github.com/vibeunion/supacloud/issues/1526)) ([9b085eb](https://github.com/vibeunion/supacloud/commit/9b085ebd67a79023d0d6f1a44508617fa86b1971))
* **compiler:** verify immutable release evidence without executing project configuration ([#1525](https://github.com/vibeunion/supacloud/issues/1525)) ([ab9ac43](https://github.com/vibeunion/supacloud/commit/ab9ac436a5cffe13ff46e8afe00d152ba17e2a54))
* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))
* **delivery:** declare Edge Function targets in the delivery plan ([#1893](https://github.com/vibeunion/supacloud/issues/1893)) ([1312281](https://github.com/vibeunion/supacloud/commit/131228138edd0d2a4484eea82a80257a88eaf795))
* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))
* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))
* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))
* **management-api:** Developer MCP reads application development context (P1-4) ([#1519](https://github.com/vibeunion/supacloud/issues/1519)) ([7d7f0e9](https://github.com/vibeunion/supacloud/commit/7d7f0e9d1d3263614fb1104c3168521e21b69832))
* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))
* **supacloud-js:** add framework-neutral TanStack Query adapter ([#1637](https://github.com/vibeunion/supacloud/issues/1637)) ([071b28c](https://github.com/vibeunion/supacloud/commit/071b28c5ce992834f46a0608d68475eb295c5c3e))
* **supacloud-js:** add typed procedure facade and unified errors ([#1639](https://github.com/vibeunion/supacloud/issues/1639)) ([fef05e9](https://github.com/vibeunion/supacloud/commit/fef05e98ee1044e1f449bad52d18104d28e17cb4))
* **worker:** bounded execution groups and admission controls ([#1616](https://github.com/vibeunion/supacloud/issues/1616)) ([8d870ea](https://github.com/vibeunion/supacloud/commit/8d870eabfce9bedce75d42151f5085bcef19b4c1))


### Bug Fixes

* **compiler:** classify TypeBox opacity at schema boundaries ([#1471](https://github.com/vibeunion/supacloud/issues/1471)) ([ca4ba73](https://github.com/vibeunion/supacloud/commit/ca4ba733c1ac885f6bd52fda8c68afe8c4df792a))
* **compiler:** compose generated clients with frontend SDK auth ([#1603](https://github.com/vibeunion/supacloud/issues/1603)) ([7b14968](https://github.com/vibeunion/supacloud/commit/7b1496828a9ade663f2a3d4572252af966296763))
* **compiler:** forward validation context into delivery plan revalidation ([2fbec0f](https://github.com/vibeunion/supacloud/commit/2fbec0f903c0ea748a6d797df2416e53aae4ce9d))
* **compiler:** harden execution and development context projections ([#1517](https://github.com/vibeunion/supacloud/issues/1517)) ([822e902](https://github.com/vibeunion/supacloud/commit/822e9026bead5cee9006c83a3f5bfa45cf59c3ed))
* **compiler:** keep generated runtime types strict ([#1682](https://github.com/vibeunion/supacloud/issues/1682)) ([ad319f9](https://github.com/vibeunion/supacloud/commit/ad319f9614c328a5d0f69d581dd55600fd8dfcf7))
* **compiler:** preserve TypeBox module refs and recursive client contracts ([#1464](https://github.com/vibeunion/supacloud/issues/1464)) ([459b9e6](https://github.com/vibeunion/supacloud/commit/459b9e6bf9c010c0bedc1ab9a5cd3b8bae62179f))
* **db:** align Drizzle dependencies with rc5 ([#1696](https://github.com/vibeunion/supacloud/issues/1696)) ([a95da17](https://github.com/vibeunion/supacloud/commit/a95da17b58cdadc8a8148a2002a39e33cee56f3c))
* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))
* **dev:** repair watch lifecycle and development reports ([#1524](https://github.com/vibeunion/supacloud/issues/1524)) ([69fd216](https://github.com/vibeunion/supacloud/commit/69fd216cbeb3bc68ca182d488bc86e8061283468))
* **release:** keep compiler migration tuple in sync with elysia/app releases ([#1674](https://github.com/vibeunion/supacloud/issues/1674)) ([a072c7d](https://github.com/vibeunion/supacloud/commit/a072c7dbf4a6a313f7fb092256b9c3baa3b00318))
* **supacloud-js:** harden procedure execution contracts ([#1643](https://github.com/vibeunion/supacloud/issues/1643)) ([cb20731](https://github.com/vibeunion/supacloud/commit/cb20731961525ee02e8d46467bf45e9b3dbd9147))


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))
* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))
* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))
* release main ([#1465](https://github.com/vibeunion/supacloud/issues/1465)) ([392b418](https://github.com/vibeunion/supacloud/commit/392b4189eb437b69d5670037e1cafbecb97d731a))
* release main ([#1472](https://github.com/vibeunion/supacloud/issues/1472)) ([bfe9ea6](https://github.com/vibeunion/supacloud/commit/bfe9ea6cd349c6039068daf414a33f7472e78a7d))
* release main ([#1474](https://github.com/vibeunion/supacloud/issues/1474)) ([6255eb7](https://github.com/vibeunion/supacloud/commit/6255eb7e7eefc4ee5cd06bef05d4c81a29be706a))
* release main ([#1475](https://github.com/vibeunion/supacloud/issues/1475)) ([125e4de](https://github.com/vibeunion/supacloud/commit/125e4de89a17bdd65e7e10b88c84c3f1af274804))
* release main ([#1484](https://github.com/vibeunion/supacloud/issues/1484)) ([41b3e72](https://github.com/vibeunion/supacloud/commit/41b3e72d25dd8b1ea1d3dea5b75c90bdea9be797))
* release main ([#1507](https://github.com/vibeunion/supacloud/issues/1507)) ([b7f3a59](https://github.com/vibeunion/supacloud/commit/b7f3a59885596742a8b11fc808d898165a8989ec))
* release main ([#1561](https://github.com/vibeunion/supacloud/issues/1561)) ([3ee71e3](https://github.com/vibeunion/supacloud/commit/3ee71e301e7a5499780b45ec6c64e53698000029))
* release main ([#1586](https://github.com/vibeunion/supacloud/issues/1586)) ([21f22d8](https://github.com/vibeunion/supacloud/commit/21f22d8dba3a1e6e704865727ed5ff4095d28eac))
* release main ([#1592](https://github.com/vibeunion/supacloud/issues/1592)) ([224f76d](https://github.com/vibeunion/supacloud/commit/224f76dfff188cf943152c3ee23cff2269d4d2b9))
* release main ([#1600](https://github.com/vibeunion/supacloud/issues/1600)) ([5209a75](https://github.com/vibeunion/supacloud/commit/5209a7589b785d8243be24ad3ec25a0ccdb7b42c))
* release main ([#1609](https://github.com/vibeunion/supacloud/issues/1609)) ([b52c79c](https://github.com/vibeunion/supacloud/commit/b52c79ceda912786f1299ae2d618172f9252607a))
* release main ([#1610](https://github.com/vibeunion/supacloud/issues/1610)) ([6517b06](https://github.com/vibeunion/supacloud/commit/6517b06bdb9cfb02062288c4bfd1d09fbab1663c))
* release main ([#1617](https://github.com/vibeunion/supacloud/issues/1617)) ([afad389](https://github.com/vibeunion/supacloud/commit/afad38960cf086afeddcdc4565daa7b8cb429c2e))
* release main ([#1633](https://github.com/vibeunion/supacloud/issues/1633)) ([e9db823](https://github.com/vibeunion/supacloud/commit/e9db823b47db6b0d9ebe8057792e35e34c144420))
* release main ([#1638](https://github.com/vibeunion/supacloud/issues/1638)) ([1857d39](https://github.com/vibeunion/supacloud/commit/1857d39b2639e5ddf8f0a671b4167ba9c2f15c39))
* release main ([#1642](https://github.com/vibeunion/supacloud/issues/1642)) ([2c2de43](https://github.com/vibeunion/supacloud/commit/2c2de431073a6097f7589bc8b2f413508aec82b4))
* release main ([#1647](https://github.com/vibeunion/supacloud/issues/1647)) ([9afdb5c](https://github.com/vibeunion/supacloud/commit/9afdb5c348a2e87169e8898b3842091bb8f1ddea))
* release main ([#1657](https://github.com/vibeunion/supacloud/issues/1657)) ([1a3f7ff](https://github.com/vibeunion/supacloud/commit/1a3f7ff901f05dda38ed4827d70a91a4acccd8b3))
* release main ([#1661](https://github.com/vibeunion/supacloud/issues/1661)) ([77ea3fa](https://github.com/vibeunion/supacloud/commit/77ea3fa73707222f21561005a6be3569dae606b4))
* release main ([#1668](https://github.com/vibeunion/supacloud/issues/1668)) ([a7ce18b](https://github.com/vibeunion/supacloud/commit/a7ce18b73e0a2e93df664fb8da08cd40f3bdae82))
* release main ([#1671](https://github.com/vibeunion/supacloud/issues/1671)) ([b413a37](https://github.com/vibeunion/supacloud/commit/b413a37ba0b1c8cf7a33649774c1935febd46f92))
* release main ([#1683](https://github.com/vibeunion/supacloud/issues/1683)) ([9393da6](https://github.com/vibeunion/supacloud/commit/9393da66289b8a341f4a3c7fe8553e53986c4bdc))
* release main ([#1691](https://github.com/vibeunion/supacloud/issues/1691)) ([2d47123](https://github.com/vibeunion/supacloud/commit/2d47123013522350129d49480ce6d132595976db))
* release main ([#1695](https://github.com/vibeunion/supacloud/issues/1695)) ([2b9da10](https://github.com/vibeunion/supacloud/commit/2b9da1004b8cc1fd78cfcad79110d5c5eba5349d))
* release main ([#1743](https://github.com/vibeunion/supacloud/issues/1743)) ([dcbf82c](https://github.com/vibeunion/supacloud/commit/dcbf82c29fb6de94bd6be0c37df20662a6861b2e))
* release main ([#1747](https://github.com/vibeunion/supacloud/issues/1747)) ([cbdf2a4](https://github.com/vibeunion/supacloud/commit/cbdf2a426aeb5a405a4d27820fdfb51dd489b93a))
* release main ([#1757](https://github.com/vibeunion/supacloud/issues/1757)) ([e65dad9](https://github.com/vibeunion/supacloud/commit/e65dad945f8be7e84a7031b2ebf754cc48ad0f1c))
* release main ([#1759](https://github.com/vibeunion/supacloud/issues/1759)) ([981e1f0](https://github.com/vibeunion/supacloud/commit/981e1f07b39a99bf012abb01a815a4bb07e01b27))
* release main ([#1767](https://github.com/vibeunion/supacloud/issues/1767)) ([d31bf06](https://github.com/vibeunion/supacloud/commit/d31bf06a2bfbdb353554a44576d0c54685f46193))
* release main ([#1809](https://github.com/vibeunion/supacloud/issues/1809)) ([29edcea](https://github.com/vibeunion/supacloud/commit/29edceaf39f98d42d28327fcfb60bb46558e7113))
* release main ([#1813](https://github.com/vibeunion/supacloud/issues/1813)) ([66c3c7b](https://github.com/vibeunion/supacloud/commit/66c3c7bf10f6991936e6983088028659ed51cab2))
* release main ([#1815](https://github.com/vibeunion/supacloud/issues/1815)) ([d1acf62](https://github.com/vibeunion/supacloud/commit/d1acf62f306e2c77ac7bf681c675cb47537f28c3))
* release main ([#1825](https://github.com/vibeunion/supacloud/issues/1825)) ([4819f95](https://github.com/vibeunion/supacloud/commit/4819f95ae7ce722b58f4858261c100c448c9975e))
* release main ([#1873](https://github.com/vibeunion/supacloud/issues/1873)) ([105aa74](https://github.com/vibeunion/supacloud/commit/105aa74268a67ea94d7095c2f742738dfaaea871))
* release main ([#1887](https://github.com/vibeunion/supacloud/issues/1887)) ([52d64a9](https://github.com/vibeunion/supacloud/commit/52d64a95d4e02401436e9ab25cb03d1bb25e64d0))
* release main ([#1890](https://github.com/vibeunion/supacloud/issues/1890)) ([8b88c00](https://github.com/vibeunion/supacloud/commit/8b88c00e4eb523203520757219be1bc42e45e44d))
* release main ([#1916](https://github.com/vibeunion/supacloud/issues/1916)) ([64838ca](https://github.com/vibeunion/supacloud/commit/64838ca0d3a75e2e5bab11fbbb5f5cca3b5f830f))
* release main ([#1918](https://github.com/vibeunion/supacloud/issues/1918)) ([1a0ecab](https://github.com/vibeunion/supacloud/commit/1a0ecab574adb8a211882f8e5604135445ab99cb))
* release main ([#1944](https://github.com/vibeunion/supacloud/issues/1944)) ([206d711](https://github.com/vibeunion/supacloud/commit/206d711a0012bad9465283f2f2bfc5f4eb80d269))
* release main ([#1952](https://github.com/vibeunion/supacloud/issues/1952)) ([1693369](https://github.com/vibeunion/supacloud/commit/1693369010c63e77de8012d0a8acd7b116def94c))
* release main ([#1954](https://github.com/vibeunion/supacloud/issues/1954)) ([3c70f03](https://github.com/vibeunion/supacloud/commit/3c70f03b5b4517c98c38bff54c46add159e3ce37))
* release main ([#1960](https://github.com/vibeunion/supacloud/issues/1960)) ([1ea85ac](https://github.com/vibeunion/supacloud/commit/1ea85acbe15eed33570672f67f341a7612bf69ac))
* release main ([#1961](https://github.com/vibeunion/supacloud/issues/1961)) ([428e1a9](https://github.com/vibeunion/supacloud/commit/428e1a91405f52b0273e51aec561c93afd39763b))
* release main ([#1982](https://github.com/vibeunion/supacloud/issues/1982)) ([02cb9a7](https://github.com/vibeunion/supacloud/commit/02cb9a7011588e7d02e22a84f972c324e4983de4))
* release main ([#1988](https://github.com/vibeunion/supacloud/issues/1988)) ([e1b912d](https://github.com/vibeunion/supacloud/commit/e1b912df24c27cf822d1f82df6561248783abbb5))
* release main ([#1999](https://github.com/vibeunion/supacloud/issues/1999)) ([af2a885](https://github.com/vibeunion/supacloud/commit/af2a885e70d8baf3bad4cc3c8264efe62b87d8e9))
* release main ([#2002](https://github.com/vibeunion/supacloud/issues/2002)) ([074028c](https://github.com/vibeunion/supacloud/commit/074028cc770ec140a66b4f7259a9f47f046de7c5))
* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))
* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))
* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.46.7](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.6...compiler-v0.46.7) (2026-10-17)


### Dependencies

* align the published @supacloud/db and @supacloud/delivery dependencies to 0.18.1 and 0.19.1.
* update migration package pins to @supacloud/app 0.27.2 and @supacloud/elysia 0.33.2.

## [0.46.6](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.5...compiler-v0.46.6) (2026-10-16)


### Miscellaneous Chores

* release main ([#1999](https://github.com/vibeunion/supacloud/issues/1999)) ([af2a885](https://github.com/vibeunion/supacloud/commit/af2a885e70d8baf3bad4cc3c8264efe62b87d8e9))

## [0.46.5](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.4...compiler-v0.46.5) (2026-10-16)


### Miscellaneous Chores

* release main ([#1982](https://github.com/vibeunion/supacloud/issues/1982)) ([02cb9a7](https://github.com/vibeunion/supacloud/commit/02cb9a7011588e7d02e22a84f972c324e4983de4))

## [0.46.4](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.3...compiler-v0.46.4) (2026-10-15)


### Miscellaneous Chores

* release main ([#1960](https://github.com/vibeunion/supacloud/issues/1960)) ([1ea85ac](https://github.com/vibeunion/supacloud/commit/1ea85acbe15eed33570672f67f341a7612bf69ac))

## [0.46.3](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.2...compiler-v0.46.3) (2026-10-15)


### Miscellaneous Chores

* release main ([#1952](https://github.com/vibeunion/supacloud/issues/1952)) ([1693369](https://github.com/vibeunion/supacloud/commit/1693369010c63e77de8012d0a8acd7b116def94c))

## [0.46.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.1...compiler-v0.46.2) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.46.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.46.0...compiler-v0.46.1) (2026-10-14)


### Miscellaneous Chores

* release main ([#1916](https://github.com/vibeunion/supacloud/issues/1916)) ([64838ca](https://github.com/vibeunion/supacloud/commit/64838ca0d3a75e2e5bab11fbbb5f5cca3b5f830f))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.45.1...compiler-v0.46.0) (2026-10-14)


### Features

* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))
* **delivery:** declare Edge Function targets in the delivery plan ([#1893](https://github.com/vibeunion/supacloud/issues/1893)) ([1312281](https://github.com/vibeunion/supacloud/commit/131228138edd0d2a4484eea82a80257a88eaf795))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.45.0...compiler-v0.45.1) (2026-10-13)


### Bug Fixes

* **compiler:** forward validation context into delivery plan revalidation ([2fbec0f](https://github.com/vibeunion/supacloud/commit/2fbec0f903c0ea748a6d797df2416e53aae4ce9d))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.44.1...compiler-v0.45.0) (2026-10-13)


### Features

* **compiler:** enforce database governance mode ([#1869](https://github.com/vibeunion/supacloud/issues/1869)) ([e5fc691](https://github.com/vibeunion/supacloud/commit/e5fc69198e6220ddf5ccbc58e1f5b31804f05273))
* **compiler:** make database source governance deterministic by default ([#1875](https://github.com/vibeunion/supacloud/issues/1875)) ([e340aed](https://github.com/vibeunion/supacloud/commit/e340aedca7c025462c23ad76a6ed0a553c061b5b))

## [0.44.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.44.0...compiler-v0.44.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.43.1...compiler-v0.44.0) (2026-10-11)


### Features

* **cli:** make supacloud the one-command deploy entrypoint ([#1817](https://github.com/vibeunion/supacloud/issues/1817)) ([4be5da5](https://github.com/vibeunion/supacloud/commit/4be5da5a9284220610474ca290c708ce982d51bf))

## [0.43.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.43.0...compiler-v0.43.1) (2026-10-11)


### Miscellaneous Chores

* release main ([#1809](https://github.com/vibeunion/supacloud/issues/1809)) ([29edcea](https://github.com/vibeunion/supacloud/commit/29edceaf39f98d42d28327fcfb60bb46558e7113))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.42.1...compiler-v0.43.0) (2026-10-10)


### Features

* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.42.0...compiler-v0.42.1) (2026-10-10)


### Miscellaneous Chores

* release main ([#1757](https://github.com/vibeunion/supacloud/issues/1757)) ([e65dad9](https://github.com/vibeunion/supacloud/commit/e65dad945f8be7e84a7031b2ebf754cc48ad0f1c))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.41.0...compiler-v0.42.0) (2026-10-10)


### Features

* **compiler:** enforce semantic Effect guardrails ([#1746](https://github.com/vibeunion/supacloud/issues/1746)) ([d1995ef](https://github.com/vibeunion/supacloud/commit/d1995ef1add86792946b5efa03e0dfb43386e3e6))
* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.40.1...compiler-v0.41.0) (2026-10-09)


### Features

* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.40.0...compiler-v0.40.1) (2026-10-08)


### Bug Fixes

* **db:** align Drizzle dependencies with rc5 ([#1696](https://github.com/vibeunion/supacloud/issues/1696)) ([a95da17](https://github.com/vibeunion/supacloud/commit/a95da17b58cdadc8a8148a2002a39e33cee56f3c))


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.39.0...compiler-v0.40.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.38.2...compiler-v0.39.0) (2026-10-07)


### Features

* **compiler:** diagnose browser-unsafe client schemas ([#1679](https://github.com/vibeunion/supacloud/issues/1679)) ([18582fc](https://github.com/vibeunion/supacloud/commit/18582fcc0384246d87660cb42b6b4acbdc475b5e))


### Bug Fixes

* **compiler:** keep generated runtime types strict ([#1682](https://github.com/vibeunion/supacloud/issues/1682)) ([ad319f9](https://github.com/vibeunion/supacloud/commit/ad319f9614c328a5d0f69d581dd55600fd8dfcf7))

## [0.38.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.38.1...compiler-v0.38.2) (2026-10-06)


### Bug Fixes

* **release:** keep compiler migration tuple in sync with elysia/app releases ([#1674](https://github.com/vibeunion/supacloud/issues/1674)) ([a072c7d](https://github.com/vibeunion/supacloud/commit/a072c7dbf4a6a313f7fb092256b9c3baa3b00318))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.38.0...compiler-v0.38.1) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.37.0...compiler-v0.38.0) (2026-10-05)


### Features

* **compiler,query,supacloud-js:** procedure façade, supabase-js compatibility, and @supacloud/query adapter ([#1653](https://github.com/vibeunion/supacloud/issues/1653)) ([8ed8d1a](https://github.com/vibeunion/supacloud/commit/8ed8d1ad594ab981e6d03333ad35248608467992))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.36.0...compiler-v0.37.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.35.0...compiler-v0.36.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))


### Bug Fixes

* **supacloud-js:** harden procedure execution contracts ([#1643](https://github.com/vibeunion/supacloud/issues/1643)) ([cb20731](https://github.com/vibeunion/supacloud/commit/cb20731961525ee02e8d46467bf45e9b3dbd9147))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.34.0...compiler-v0.35.0) (2026-10-05)


### Features

* **supacloud-js:** add typed procedure facade and unified errors ([#1639](https://github.com/vibeunion/supacloud/issues/1639)) ([fef05e9](https://github.com/vibeunion/supacloud/commit/fef05e98ee1044e1f449bad52d18104d28e17cb4))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.33.0...compiler-v0.34.0) (2026-10-04)


### Features

* **supacloud-js:** add framework-neutral TanStack Query adapter ([#1637](https://github.com/vibeunion/supacloud/issues/1637)) ([071b28c](https://github.com/vibeunion/supacloud/commit/071b28c5ce992834f46a0608d68475eb295c5c3e))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.32.0...compiler-v0.33.0) (2026-10-04)


### Features

* add Supabase-compatible procedure client transport ([#1634](https://github.com/vibeunion/supacloud/issues/1634)) ([661351a](https://github.com/vibeunion/supacloud/commit/661351ae507877a463a5aab1bd49a27c9bd77cfa))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.31.2...compiler-v0.32.0) (2026-10-04)


### Features

* **worker:** bounded execution groups and admission controls ([#1616](https://github.com/vibeunion/supacloud/issues/1616)) ([8d870ea](https://github.com/vibeunion/supacloud/commit/8d870eabfce9bedce75d42151f5085bcef19b4c1))

## [0.31.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.31.1...compiler-v0.31.2) (2026-10-03)


### Miscellaneous Chores

* release main ([#1609](https://github.com/vibeunion/supacloud/issues/1609)) ([b52c79c](https://github.com/vibeunion/supacloud/commit/b52c79ceda912786f1299ae2d618172f9252607a))

## [0.31.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.31.0...compiler-v0.31.1) (2026-10-03)


### Bug Fixes

* **compiler:** compose generated clients with frontend SDK auth ([#1603](https://github.com/vibeunion/supacloud/issues/1603)) ([7b14968](https://github.com/vibeunion/supacloud/commit/7b1496828a9ade663f2a3d4572252af966296763))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.30.0...compiler-v0.31.0) (2026-10-02)


### Features

* **compiler:** add line-ending-normalized GraphQL schema diagnostics ([#1595](https://github.com/vibeunion/supacloud/issues/1595)) ([5aa4ec5](https://github.com/vibeunion/supacloud/commit/5aa4ec50a82fbf1b0a22b051039516ab5e46cf9c))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.29.0...compiler-v0.30.0) (2026-10-02)


### Features

* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.28.0...compiler-v0.29.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.27.4...compiler-v0.28.0) (2026-09-30)


### Features

* **compiler:** add application development context contract (P1-4) ([#1516](https://github.com/vibeunion/supacloud/issues/1516)) ([8bf40fc](https://github.com/vibeunion/supacloud/commit/8bf40fc5988aaf075c7c3d8a319798bb11e366fd))
* **compiler:** add business execution timeline to execution context (P0-3) ([#1515](https://github.com/vibeunion/supacloud/issues/1515)) ([0ec5ace](https://github.com/vibeunion/supacloud/commit/0ec5ace9c5be047a8b73b1da6ed58a5a55ab687b))
* **compiler:** add validated application resource model ([#1512](https://github.com/vibeunion/supacloud/issues/1512)) ([c7ed93b](https://github.com/vibeunion/supacloud/commit/c7ed93b5cd50107ba0c61ac002e1c254907aa6a5))
* **compiler:** resolve bounded per-environment resource bindings ([#1523](https://github.com/vibeunion/supacloud/issues/1523)) ([3305d61](https://github.com/vibeunion/supacloud/commit/3305d618be63da23945a537715632760c67784df))
* **compiler:** ship validated development contexts in delivery builds ([#1518](https://github.com/vibeunion/supacloud/issues/1518)) ([70f944b](https://github.com/vibeunion/supacloud/commit/70f944b3b4f48b265158dfdaf9fbe91878445498))
* **compiler:** validate complete local runtime bindings before bounded projection ([#1526](https://github.com/vibeunion/supacloud/issues/1526)) ([9b085eb](https://github.com/vibeunion/supacloud/commit/9b085ebd67a79023d0d6f1a44508617fa86b1971))
* **compiler:** verify immutable release evidence without executing project configuration ([#1525](https://github.com/vibeunion/supacloud/issues/1525)) ([ab9ac43](https://github.com/vibeunion/supacloud/commit/ab9ac436a5cffe13ff46e8afe00d152ba17e2a54))
* **management-api:** Developer MCP reads application development context (P1-4) ([#1519](https://github.com/vibeunion/supacloud/issues/1519)) ([7d7f0e9](https://github.com/vibeunion/supacloud/commit/7d7f0e9d1d3263614fb1104c3168521e21b69832))


### Bug Fixes

* **compiler:** harden execution and development context projections ([#1517](https://github.com/vibeunion/supacloud/issues/1517)) ([822e902](https://github.com/vibeunion/supacloud/commit/822e9026bead5cee9006c83a3f5bfa45cf59c3ed))
* **dev:** repair watch lifecycle and development reports ([#1524](https://github.com/vibeunion/supacloud/issues/1524)) ([69fd216](https://github.com/vibeunion/supacloud/commit/69fd216cbeb3bc68ca182d488bc86e8061283468))

## [0.27.4](https://github.com/vibeunion/supacloud/compare/compiler-v0.27.3...compiler-v0.27.4) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.27.3](https://github.com/vibeunion/supacloud/compare/compiler-v0.27.2...compiler-v0.27.3) (2026-09-28)


### Miscellaneous Chores

* release main ([#1474](https://github.com/vibeunion/supacloud/issues/1474)) ([6255eb7](https://github.com/vibeunion/supacloud/commit/6255eb7e7eefc4ee5cd06bef05d4c81a29be706a))

## [0.27.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.27.1...compiler-v0.27.2) (2026-09-28)


### Bug Fixes

* **compiler:** classify TypeBox opacity at schema boundaries ([#1471](https://github.com/vibeunion/supacloud/issues/1471)) ([ca4ba73](https://github.com/vibeunion/supacloud/commit/ca4ba733c1ac885f6bd52fda8c68afe8c4df792a))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.27.0...compiler-v0.27.1) (2026-09-28)


### Bug Fixes

* **compiler:** preserve TypeBox module refs and recursive client contracts ([#1464](https://github.com/vibeunion/supacloud/issues/1464)) ([459b9e6](https://github.com/vibeunion/supacloud/commit/459b9e6bf9c010c0bedc1ab9a5cd3b8bae62179f))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.26.0...compiler-v0.27.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.25.0...compiler-v0.26.0) (2026-09-26)


### Features

* **compiler:** preserve raw body and wildcard transport contracts ([#1442](https://github.com/vibeunion/supacloud/issues/1442)) ([436146d](https://github.com/vibeunion/supacloud/commit/436146d0f7f74be1c53969a2fc4854b59976d01d))
* **elysia:** preserve static DI and add native HTTP policy suite ([#1441](https://github.com/vibeunion/supacloud/issues/1441)) ([6a34a55](https://github.com/vibeunion/supacloud/commit/6a34a551aa42c18ffbeda8f57b791373c67b83d2))
* **framework:** add command composition and recovery observability ([#1432](https://github.com/vibeunion/supacloud/issues/1432)) ([456efcd](https://github.com/vibeunion/supacloud/commit/456efcd807deabeb3f3df6d718c47c427673b1f5))
* **framework:** improve vibecoding development workflow ([#1430](https://github.com/vibeunion/supacloud/issues/1430)) ([7bd35ff](https://github.com/vibeunion/supacloud/commit/7bd35ff216fd276f10643f0f13ae217375badc76))


### Bug Fixes

* **compiler:** preserve controller prefix params and route titles ([#1439](https://github.com/vibeunion/supacloud/issues/1439)) ([0c62a1f](https://github.com/vibeunion/supacloud/commit/0c62a1fcb784aa4ee43a952323d3126bde7c0e0b))
* **compiler:** preserve platform dependencies across scoped factories ([#1440](https://github.com/vibeunion/supacloud/issues/1440)) ([6786563](https://github.com/vibeunion/supacloud/commit/67865631fe4dc8d78a2d5fda5d15c0271e07120d))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.24.0...compiler-v0.25.0) (2026-09-23)


### Features

* **compiler:** add migration guardrails without SSR requirement ([07e4e29](https://github.com/vibeunion/supacloud/commit/07e4e2949eebad87c2dcc7f94b34a132a46993f3))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.23.0...compiler-v0.24.0) (2026-09-22)


### Features

* **compiler:** emit a unified contract manifest ([#1369](https://github.com/vibeunion/supacloud/issues/1369)) ([db56a95](https://github.com/vibeunion/supacloud/commit/db56a95691a898afa7a948533edea5095c1d3820))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.22.0...compiler-v0.23.0) (2026-09-19)


### Upgrade requirements

Omitting `commandCapabilities` now selects strict persistent Command governance in both `compileProject` and `checkProject`. Incomplete metadata is rejected; normal compilation preserves the previous executable factory and manifest. An explicit capability object remains a complete override, not a partial merge. Inspect error diagnostics as well as `checkProject.upToDate`.

Upgrade the compiler and host adapter together, regenerate application artifacts, and run startup, authorization, replay and rollback tests before deployment. See [the default Command governance migration guide](../../docs/approval-durable.md). Do not use no-op adapters or deploy artifacts produced with `writeOnError: true` to bypass these checks.

### Features

* **framework:** make command governance default ([#1342](https://github.com/vibeunion/supacloud/issues/1342)) ([5ef7362](https://github.com/vibeunion/supacloud/commit/5ef7362ea0bd9f260576b7ecc4c7eef71aa752b4))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.21.1...compiler-v0.22.0) (2026-09-16)


### Features

* complete compile-time database architecture ([#1332](https://github.com/vibeunion/supacloud/issues/1332)) ([4a82b4b](https://github.com/vibeunion/supacloud/commit/4a82b4b89078ef371029c6d18b7c674086627a88))


### Documentation

* complete compile-time architecture usage guides ([#1333](https://github.com/vibeunion/supacloud/issues/1333)) ([3190178](https://github.com/vibeunion/supacloud/commit/319017810deb4d7c9911f1bd001ca898f9ea9982))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.21.0...compiler-v0.21.1) (2026-09-16)


### Bug Fixes

* **compiler:** resolve migration dependency pin lazily ([#1327](https://github.com/vibeunion/supacloud/issues/1327)) ([e36a094](https://github.com/vibeunion/supacloud/commit/e36a094051107948a60cabe582f7a3662143d98c))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.20.0...compiler-v0.21.0) (2026-09-16)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* add application framework packages (app, compiler, elysia) ([#1082](https://github.com/vibeunion/supacloud/issues/1082)) ([7e6ccca](https://github.com/vibeunion/supacloud/commit/7e6cccaef340ea18b10040b32871cded1206fe91))
* add statically compiled AOP boundaries and jobs ([#1160](https://github.com/vibeunion/supacloud/issues/1160)) ([66c962a](https://github.com/vibeunion/supacloud/commit/66c962a923ed6c4dbd3a354715346878793bb14c))
* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))
* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **app:** enforce command governance at runtime ([#1096](https://github.com/vibeunion/supacloud/issues/1096)) ([63f59e0](https://github.com/vibeunion/supacloud/commit/63f59e09bb98835ba3dc414e9fcc3806295850e4))
* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))
* **app:** validate HTTP contracts and require route declarations ([#1201](https://github.com/vibeunion/supacloud/issues/1201)) ([6fc047b](https://github.com/vibeunion/supacloud/commit/6fc047b2349bc04fbbe0ff134558d6e45dc275eb))
* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))
* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))
* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))
* **compiler:** add built-in module boundary governance presets and profiles ([#1132](https://github.com/vibeunion/supacloud/issues/1132)) ([ff75de8](https://github.com/vibeunion/supacloud/commit/ff75de882969f2b67cbbcebe8e72fe8df84489ad))
* **compiler:** add CanDeactivate guards, tree-shakable token codegen, matchRoute helper, and redirect target validation ([#1147](https://github.com/vibeunion/supacloud/issues/1147)) ([ef0f551](https://github.com/vibeunion/supacloud/commit/ef0f551d1b93121b2cf607635170ade6407c11c8))
* **compiler:** add checkProject drift detection, capabilities governance, and CLI ([#1134](https://github.com/vibeunion/supacloud/issues/1134)) ([831225a](https://github.com/vibeunion/supacloud/commit/831225a6d8d5c79392c4e261ddbffb092125c97f))
* **compiler:** add database-first GraphQL query contracts ([#1224](https://github.com/vibeunion/supacloud/issues/1224)) ([a10e0d5](https://github.com/vibeunion/supacloud/commit/a10e0d54f87bee79c0a3a34f9b8685a994eb444b))
* **compiler:** add DestroyRef teardown lifecycle, CanMatch guards, and parameter transforms ([#1145](https://github.com/vibeunion/supacloud/issues/1145)) ([bd6b4ab](https://github.com/vibeunion/supacloud/commit/bd6b4abae8e3cc37a3fc654f810d42a46deca88d))
* **compiler:** add forwardRef, DestroyRef AbortSignal, Route title/data, and shadowed route detection ([#1146](https://github.com/vibeunion/supacloud/issues/1146)) ([2d9e488](https://github.com/vibeunion/supacloud/commit/2d9e48802683a349b00eb996a951f637cdeafa47))
* **compiler:** add local delivery planning and independent builds ([#1245](https://github.com/vibeunion/supacloud/issues/1245)) ([fd860ac](https://github.com/vibeunion/supacloud/commit/fd860ac82834f28df733ca5c91f3a3314a8ca748))
* **compiler:** configure command capabilities ([#1178](https://github.com/vibeunion/supacloud/issues/1178)) ([ccac0b6](https://github.com/vibeunion/supacloud/commit/ccac0b6b4fb709eca57de4fbcdc5b76109226976))
* **compiler:** culminate Angular architectural DX with TestBed, route pipeline, resource, and schema diagnostics ([#1149](https://github.com/vibeunion/supacloud/issues/1149)) ([c224d1f](https://github.com/vibeunion/supacloud/commit/c224d1fda08eaf221ca873d0ad94cf94f084e4ba))
* **compiler:** culminate Angular DX with DOCUMENT, APP_BASE_HREF, TitleStrategy, Location, and SC2007/SC3012 diagnostics ([#1152](https://github.com/vibeunion/supacloud/issues/1152)) ([d561d9f](https://github.com/vibeunion/supacloud/commit/d561d9f0a322ed533a02cd2d0a6dd91b5b690232))
* **compiler:** default compiled modules dependency injection to empty map ([#1102](https://github.com/vibeunion/supacloud/issues/1102)) ([9e6f911](https://github.com/vibeunion/supacloud/commit/9e6f911456ef33156fe138a07681b8c5dca0828d))
* **compiler:** enforce generated type safety ([#1157](https://github.com/vibeunion/supacloud/issues/1157)) ([1c79d4a](https://github.com/vibeunion/supacloud/commit/1c79d4af99cd144c63787a7c69a60f142bcef94a))
* **compiler:** finalize Angular DX with linkedSignal, EnvironmentInjector, TransferState, and route input binding ([#1150](https://github.com/vibeunion/supacloud/issues/1150)) ([a93f906](https://github.com/vibeunion/supacloud/commit/a93f9064f9b5a68f7f09f259bbabede90e67a504))
* **compiler:** heavy-compilation architecture with incremental cache and Angular-inspired DX ([#1144](https://github.com/vibeunion/supacloud/issues/1144)) ([ce3dc59](https://github.com/vibeunion/supacloud/commit/ce3dc59fbe42e3614ae156794951416eef5ab73e))
* **compiler:** heavy-compilation DX with INJECTOR, PLATFORM_ID, router events, and Ivy diagnostics SC2006/SC3011 ([#1151](https://github.com/vibeunion/supacloud/issues/1151)) ([be7f607](https://github.com/vibeunion/supacloud/commit/be7f6072a1fda33524187a9b8b353e1e6e42139a))
* **compiler:** heavy-compilation DX with provideHttpClient, UrlTree, ModuleDependencyGraph, and SC2008/SC3013 diagnostics ([#1153](https://github.com/vibeunion/supacloud/issues/1153)) ([68e9a8d](https://github.com/vibeunion/supacloud/commit/68e9a8d46d91a659ff225dbf4361849c784f3906))
* **compiler:** heavy-compilation DX with typed invoker, forms, RedirectCommand, Pipes, and Ivy diagnostics SC3014-SC3019 ([#1154](https://github.com/vibeunion/supacloud/issues/1154)) ([cd06d4e](https://github.com/vibeunion/supacloud/commit/cd06d4ed962b92f95cf5ffed668948e7a8505c58))
* **compiler:** heavy-compilation DX with typed routes, resolvers, Ivy diagnostics, and reactive signals ([#1148](https://github.com/vibeunion/supacloud/issues/1148)) ([4d5eb0b](https://github.com/vibeunion/supacloud/commit/4d5eb0bf34a73d44ddf6b694b708dfc57b6123a7))
* **compiler:** validate GraphQL results and expose governance config ([#1232](https://github.com/vibeunion/supacloud/issues/1232)) ([a238d56](https://github.com/vibeunion/supacloud/commit/a238d564050ba2927da426781377ce7d5bb30ab3))
* complete compiler runtime roadmap ([cb4618a](https://github.com/vibeunion/supacloud/commit/cb4618aef455853f7ad408f06d67004d49155ffb))
* **framework:** add OpenAPI generation and typed worker execution ([#1286](https://github.com/vibeunion/supacloud/issues/1286)) ([25dcffb](https://github.com/vibeunion/supacloud/commit/25dcffb9a7a33ee7205868c860126d3d2ef50ff4))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))
* **framework:** runtime acceptance and versioned upgrade gates ([#1318](https://github.com/vibeunion/supacloud/issues/1318)) ([69dfba4](https://github.com/vibeunion/supacloud/commit/69dfba4f44ca3bd9a35b8a5f6fca91d61c9c2f0b))
* **lite:** align runtime contracts and support real pg_graphql ([#1231](https://github.com/vibeunion/supacloud/issues/1231)) ([9dec0ce](https://github.com/vibeunion/supacloud/commit/9dec0ceca8f0457cd8f514506c4660b5148226b3))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))


### Bug Fixes

* **compiler:** align migration dependency pin with released elysia 0.15.0 ([#1324](https://github.com/vibeunion/supacloud/issues/1324)) ([459ee84](https://github.com/vibeunion/supacloud/commit/459ee840ade78b7f5891a678ef8ccbdd29631a30))
* **compiler:** avoid duplicate GraphQL enum and input types ([#1228](https://github.com/vibeunion/supacloud/issues/1228)) ([9054c41](https://github.com/vibeunion/supacloud/commit/9054c417b3e16c2d265ea2839f4aa72f9a64f513))
* **compiler:** close job scope review gaps ([#1161](https://github.com/vibeunion/supacloud/issues/1161)) ([2784942](https://github.com/vibeunion/supacloud/commit/278494285d6225d98619e3df76071418539894e6))
* **compiler:** validate generated client responses ([#1171](https://github.com/vibeunion/supacloud/issues/1171)) ([6a4f673](https://github.com/vibeunion/supacloud/commit/6a4f6730ab9a255c8b82ca2babdbdd8941fe370c))
* **elysia:** recognize only Elysia status() responses ([#1307](https://github.com/vibeunion/supacloud/issues/1307)) ([b3fa60c](https://github.com/vibeunion/supacloud/commit/b3fa60c41ec71ef703c939f9d7bd5c38791750e1))


### Performance Improvements

* **compiler,web-console:** optimize I/O with Bun APIs, Vite pre-bundling, and graph algorithms ([#1246](https://github.com/vibeunion/supacloud/issues/1246)) ([1db9458](https://github.com/vibeunion/supacloud/commit/1db9458bb620c32476597c5bf795d00e63700559))


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))
* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))
* release main ([3d041a4](https://github.com/vibeunion/supacloud/commit/3d041a4f2d7d6f29a9160f2c32bea959df72f5d4))
* release main ([f8262b9](https://github.com/vibeunion/supacloud/commit/f8262b9b9ad50d05433e400c88eac4ae94bc8711))
* release main ([#1086](https://github.com/vibeunion/supacloud/issues/1086)) ([1a1deea](https://github.com/vibeunion/supacloud/commit/1a1deea43217a0f831fca875e57f28b885e46511))
* release main ([#1098](https://github.com/vibeunion/supacloud/issues/1098)) ([c79ea95](https://github.com/vibeunion/supacloud/commit/c79ea95807bb09532de8b1e033c97c479b3572ba))
* release main ([#1130](https://github.com/vibeunion/supacloud/issues/1130)) ([250e7de](https://github.com/vibeunion/supacloud/commit/250e7de72d9b08968f6d346fce391d2fb444cb5b))
* release main ([#1133](https://github.com/vibeunion/supacloud/issues/1133)) ([34b54cf](https://github.com/vibeunion/supacloud/commit/34b54cf66636b3005b8a75de74e24533c9da7fe6))
* release main ([#1137](https://github.com/vibeunion/supacloud/issues/1137)) ([a1f6219](https://github.com/vibeunion/supacloud/commit/a1f6219e19a897e9f1025bd10483ca453fd6c220))
* release main ([#1142](https://github.com/vibeunion/supacloud/issues/1142)) ([2e2cce6](https://github.com/vibeunion/supacloud/commit/2e2cce60ad6265c1f2c2003fd792701bade71491))
* release main ([#1156](https://github.com/vibeunion/supacloud/issues/1156)) ([3827ba0](https://github.com/vibeunion/supacloud/commit/3827ba09bc1dd1c37e5075773900e2005aed3e0f))
* release main ([#1162](https://github.com/vibeunion/supacloud/issues/1162)) ([df72d07](https://github.com/vibeunion/supacloud/commit/df72d07f6fc025c759145d5fef8d0189e8a801f4))
* release main ([#1172](https://github.com/vibeunion/supacloud/issues/1172)) ([b542d86](https://github.com/vibeunion/supacloud/commit/b542d86f31bc2c390751924706b3cd3bd8a2c8b9))
* release main ([#1176](https://github.com/vibeunion/supacloud/issues/1176)) ([c04a50d](https://github.com/vibeunion/supacloud/commit/c04a50df7df76408208429587970fd1e66ffc789))
* release main ([#1179](https://github.com/vibeunion/supacloud/issues/1179)) ([8f186bc](https://github.com/vibeunion/supacloud/commit/8f186bc368e6ef17ed7d3e58d9429845af1bd110))
* release main ([#1183](https://github.com/vibeunion/supacloud/issues/1183)) ([07ca38e](https://github.com/vibeunion/supacloud/commit/07ca38e6db6c66a2b60f601a6561f65b2a99e65f))
* release main ([#1194](https://github.com/vibeunion/supacloud/issues/1194)) ([7d0eb27](https://github.com/vibeunion/supacloud/commit/7d0eb27ec8b118321e9085aff6cd9f77a2eec642))
* release main ([#1203](https://github.com/vibeunion/supacloud/issues/1203)) ([be4261f](https://github.com/vibeunion/supacloud/commit/be4261f41e902323f61780fdbfea732e72493934))
* release main ([#1221](https://github.com/vibeunion/supacloud/issues/1221)) ([254364e](https://github.com/vibeunion/supacloud/commit/254364e9b29bcf873773ef0e54017422e7889a0c))
* release main ([#1225](https://github.com/vibeunion/supacloud/issues/1225)) ([d6f6c78](https://github.com/vibeunion/supacloud/commit/d6f6c786ef436d24ab0ab6caaabeb7a4738af552))
* release main ([#1229](https://github.com/vibeunion/supacloud/issues/1229)) ([fef9f3a](https://github.com/vibeunion/supacloud/commit/fef9f3aa7ee93628e2e7a56e4dc57a476bbc203d))
* release main ([#1233](https://github.com/vibeunion/supacloud/issues/1233)) ([1eb95cc](https://github.com/vibeunion/supacloud/commit/1eb95cc698fb59975030ab21a567bc462527a2a9))
* release main ([#1239](https://github.com/vibeunion/supacloud/issues/1239)) ([edd8bc5](https://github.com/vibeunion/supacloud/commit/edd8bc55ed26bb0dbf94b5cef9c88bdf26eb8216))
* release main ([#1244](https://github.com/vibeunion/supacloud/issues/1244)) ([7abc6de](https://github.com/vibeunion/supacloud/commit/7abc6ded6e70fd45cd3da14960a8e4e72933e069))
* release main ([#1247](https://github.com/vibeunion/supacloud/issues/1247)) ([b21ffe3](https://github.com/vibeunion/supacloud/commit/b21ffe3dfec4d8513dfcb1ff59092b4f89ff344f))
* release main ([#1272](https://github.com/vibeunion/supacloud/issues/1272)) ([8b5c40d](https://github.com/vibeunion/supacloud/commit/8b5c40d442a3c2b7981b084d31da6c60f2d8db1c))
* release main ([#1287](https://github.com/vibeunion/supacloud/issues/1287)) ([99688d6](https://github.com/vibeunion/supacloud/commit/99688d69245cb881d14e98d0cb38037b45c3a343))
* release main ([#1303](https://github.com/vibeunion/supacloud/issues/1303)) ([7cf5889](https://github.com/vibeunion/supacloud/commit/7cf588922e5081926e34ae8b2438634e0ea16c2a))
* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.19.1...compiler-v0.20.0) (2026-09-16)


### Features

* **framework:** runtime acceptance and versioned upgrade gates ([#1318](https://github.com/vibeunion/supacloud/issues/1318)) ([69dfba4](https://github.com/vibeunion/supacloud/commit/69dfba4f44ca3bd9a35b8a5f6fca91d61c9c2f0b))

## [0.19.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.19.0...compiler-v0.19.1) (2026-09-15)


### Bug Fixes

* **elysia:** recognize only Elysia status() responses ([#1307](https://github.com/vibeunion/supacloud/issues/1307)) ([b3fa60c](https://github.com/vibeunion/supacloud/commit/b3fa60c41ec71ef703c939f9d7bd5c38791750e1))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.18.0...compiler-v0.19.0) (2026-09-15)


### Features

* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.17.1...compiler-v0.18.0) (2026-09-13)


### Features

* **framework:** add OpenAPI generation and typed worker execution ([#1286](https://github.com/vibeunion/supacloud/issues/1286)) ([25dcffb](https://github.com/vibeunion/supacloud/commit/25dcffb9a7a33ee7205868c860126d3d2ef50ff4))

## [0.17.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.17.0...compiler-v0.17.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.16.0...compiler-v0.17.0) (2026-09-09)


### Features

* **compiler:** add local delivery planning and independent builds ([#1245](https://github.com/vibeunion/supacloud/issues/1245)) ([fd860ac](https://github.com/vibeunion/supacloud/commit/fd860ac82834f28df733ca5c91f3a3314a8ca748))


### Performance Improvements

* **compiler,web-console:** optimize I/O with Bun APIs, Vite pre-bundling, and graph algorithms ([#1246](https://github.com/vibeunion/supacloud/issues/1246)) ([1db9458](https://github.com/vibeunion/supacloud/commit/1db9458bb620c32476597c5bf795d00e63700559))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.15.0...compiler-v0.16.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.14.0...compiler-v0.15.0) (2026-09-09)


### Features

* **lite:** align runtime contracts and support real pg_graphql ([#1231](https://github.com/vibeunion/supacloud/issues/1231)) ([9dec0ce](https://github.com/vibeunion/supacloud/commit/9dec0ceca8f0457cd8f514506c4660b5148226b3))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.13.1...compiler-v0.14.0) (2026-09-09)


### Features

* **compiler:** validate GraphQL results and expose governance config ([#1232](https://github.com/vibeunion/supacloud/issues/1232)) ([a238d56](https://github.com/vibeunion/supacloud/commit/a238d564050ba2927da426781377ce7d5bb30ab3))

## [0.13.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.13.0...compiler-v0.13.1) (2026-09-08)


### Bug Fixes

* **compiler:** avoid duplicate GraphQL enum and input types ([#1228](https://github.com/vibeunion/supacloud/issues/1228)) ([9054c41](https://github.com/vibeunion/supacloud/commit/9054c417b3e16c2d265ea2839f4aa72f9a64f513))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.12.0...compiler-v0.13.0) (2026-09-08)


### Features

* **compiler:** add database-first GraphQL query contracts ([#1224](https://github.com/vibeunion/supacloud/issues/1224)) ([a10e0d5](https://github.com/vibeunion/supacloud/commit/a10e0d54f87bee79c0a3a34f9b8685a994eb444b))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.11.0...compiler-v0.12.0) (2026-09-08)


### Features

* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.10.0...compiler-v0.11.0) (2026-09-07)


### Features

* **app:** validate HTTP contracts and require route declarations ([#1201](https://github.com/vibeunion/supacloud/issues/1201)) ([6fc047b](https://github.com/vibeunion/supacloud/commit/6fc047b2349bc04fbbe0ff134558d6e45dc275eb))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.9.0...compiler-v0.10.0) (2026-09-07)


### Features

* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.8.0...compiler-v0.9.0) (2026-09-06)


### Features

* complete compiler runtime roadmap ([cb4618a](https://github.com/vibeunion/supacloud/commit/cb4618aef455853f7ad408f06d67004d49155ffb))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.7.0...compiler-v0.8.0) (2026-09-06)


### Features

* **compiler:** configure command capabilities ([#1178](https://github.com/vibeunion/supacloud/issues/1178)) ([ccac0b6](https://github.com/vibeunion/supacloud/commit/ccac0b6b4fb709eca57de4fbcdc5b76109226976))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.6.2...compiler-v0.7.0) (2026-09-06)


### Features

* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))

## [0.6.2](https://github.com/vibeunion/supacloud/compare/compiler-v0.6.1...compiler-v0.6.2) (2026-09-06)


### Bug Fixes

* **compiler:** validate generated client responses ([#1171](https://github.com/vibeunion/supacloud/issues/1171)) ([6a4f673](https://github.com/vibeunion/supacloud/commit/6a4f6730ab9a255c8b82ca2babdbdd8941fe370c))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.6.0...compiler-v0.6.1) (2026-09-05)


### Bug Fixes

* **compiler:** close job scope review gaps ([#1161](https://github.com/vibeunion/supacloud/issues/1161)) ([2784942](https://github.com/vibeunion/supacloud/commit/278494285d6225d98619e3df76071418539894e6))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.5.0...compiler-v0.6.0) (2026-09-05)


### Features

* add statically compiled AOP boundaries and jobs ([#1160](https://github.com/vibeunion/supacloud/issues/1160)) ([66c962a](https://github.com/vibeunion/supacloud/commit/66c962a923ed6c4dbd3a354715346878793bb14c))
* **compiler:** enforce generated type safety ([#1157](https://github.com/vibeunion/supacloud/issues/1157)) ([1c79d4a](https://github.com/vibeunion/supacloud/commit/1c79d4af99cd144c63787a7c69a60f142bcef94a))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.4.1...compiler-v0.5.0) (2026-09-04)


### Features

* **compiler:** add CanDeactivate guards, tree-shakable token codegen, matchRoute helper, and redirect target validation ([#1147](https://github.com/vibeunion/supacloud/issues/1147)) ([ef0f551](https://github.com/vibeunion/supacloud/commit/ef0f551d1b93121b2cf607635170ade6407c11c8))
* **compiler:** add DestroyRef teardown lifecycle, CanMatch guards, and parameter transforms ([#1145](https://github.com/vibeunion/supacloud/issues/1145)) ([bd6b4ab](https://github.com/vibeunion/supacloud/commit/bd6b4abae8e3cc37a3fc654f810d42a46deca88d))
* **compiler:** add forwardRef, DestroyRef AbortSignal, Route title/data, and shadowed route detection ([#1146](https://github.com/vibeunion/supacloud/issues/1146)) ([2d9e488](https://github.com/vibeunion/supacloud/commit/2d9e48802683a349b00eb996a951f637cdeafa47))
* **compiler:** culminate Angular architectural DX with TestBed, route pipeline, resource, and schema diagnostics ([#1149](https://github.com/vibeunion/supacloud/issues/1149)) ([c224d1f](https://github.com/vibeunion/supacloud/commit/c224d1fda08eaf221ca873d0ad94cf94f084e4ba))
* **compiler:** culminate Angular DX with DOCUMENT, APP_BASE_HREF, TitleStrategy, Location, and SC2007/SC3012 diagnostics ([#1152](https://github.com/vibeunion/supacloud/issues/1152)) ([d561d9f](https://github.com/vibeunion/supacloud/commit/d561d9f0a322ed533a02cd2d0a6dd91b5b690232))
* **compiler:** finalize Angular DX with linkedSignal, EnvironmentInjector, TransferState, and route input binding ([#1150](https://github.com/vibeunion/supacloud/issues/1150)) ([a93f906](https://github.com/vibeunion/supacloud/commit/a93f9064f9b5a68f7f09f259bbabede90e67a504))
* **compiler:** heavy-compilation architecture with incremental cache and Angular-inspired DX ([#1144](https://github.com/vibeunion/supacloud/issues/1144)) ([ce3dc59](https://github.com/vibeunion/supacloud/commit/ce3dc59fbe42e3614ae156794951416eef5ab73e))
* **compiler:** heavy-compilation DX with INJECTOR, PLATFORM_ID, router events, and Ivy diagnostics SC2006/SC3011 ([#1151](https://github.com/vibeunion/supacloud/issues/1151)) ([be7f607](https://github.com/vibeunion/supacloud/commit/be7f6072a1fda33524187a9b8b353e1e6e42139a))
* **compiler:** heavy-compilation DX with provideHttpClient, UrlTree, ModuleDependencyGraph, and SC2008/SC3013 diagnostics ([#1153](https://github.com/vibeunion/supacloud/issues/1153)) ([68e9a8d](https://github.com/vibeunion/supacloud/commit/68e9a8d46d91a659ff225dbf4361849c784f3906))
* **compiler:** heavy-compilation DX with typed invoker, forms, RedirectCommand, Pipes, and Ivy diagnostics SC3014-SC3019 ([#1154](https://github.com/vibeunion/supacloud/issues/1154)) ([cd06d4e](https://github.com/vibeunion/supacloud/commit/cd06d4ed962b92f95cf5ffed668948e7a8505c58))
* **compiler:** heavy-compilation DX with typed routes, resolvers, Ivy diagnostics, and reactive signals ([#1148](https://github.com/vibeunion/supacloud/issues/1148)) ([4d5eb0b](https://github.com/vibeunion/supacloud/commit/4d5eb0bf34a73d44ddf6b694b708dfc57b6123a7))

## [0.4.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.4.0...compiler-v0.4.1) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.3.1...compiler-v0.4.0) (2026-09-04)


### Features

* **compiler:** add built-in module boundary governance presets and profiles ([#1132](https://github.com/vibeunion/supacloud/issues/1132)) ([ff75de8](https://github.com/vibeunion/supacloud/commit/ff75de882969f2b67cbbcebe8e72fe8df84489ad))
* **compiler:** add checkProject drift detection, capabilities governance, and CLI ([#1134](https://github.com/vibeunion/supacloud/issues/1134)) ([831225a](https://github.com/vibeunion/supacloud/commit/831225a6d8d5c79392c4e261ddbffb092125c97f))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/compiler-v0.3.0...compiler-v0.3.1) (2026-09-04)


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.2.0...compiler-v0.3.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.1.0...compiler-v0.2.0) (2026-09-02)


### Features

* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **app:** enforce command governance at runtime ([#1096](https://github.com/vibeunion/supacloud/issues/1096)) ([63f59e0](https://github.com/vibeunion/supacloud/commit/63f59e09bb98835ba3dc414e9fcc3806295850e4))
* **compiler:** default compiled modules dependency injection to empty map ([#1102](https://github.com/vibeunion/supacloud/issues/1102)) ([9e6f911](https://github.com/vibeunion/supacloud/commit/9e6f911456ef33156fe138a07681b8c5dca0828d))

## 0.1.0 (2026-09-02)


### Features

* add application framework packages (app, compiler, elysia) ([#1082](https://github.com/vibeunion/supacloud/issues/1082)) ([7e6ccca](https://github.com/vibeunion/supacloud/commit/7e6cccaef340ea18b10040b32871cded1206fe91))
