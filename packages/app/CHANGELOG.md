# Changelog

## [0.70.0](https://github.com/vibeunion/supacloud/compare/app-v0.69.0...app-v0.70.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.69.0](https://github.com/vibeunion/supacloud/compare/app-v0.68.0...app-v0.69.0) (2027-01-01)


### Features

* **compiler,app,cli:** complete Metalama/Roslyn Waves 3-6, includeDerivedTypes, and offline MCP diagnostics ([#3723](https://github.com/vibeunion/supacloud/issues/3723)) ([e90ca76](https://github.com/vibeunion/supacloud/commit/e90ca761987ce508a21ac9436211d4c45464e144))

## [0.68.0](https://github.com/vibeunion/supacloud/compare/app-v0.67.0...app-v0.68.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.67.0](https://github.com/vibeunion/supacloud/compare/app-v0.66.0...app-v0.67.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.66.0](https://github.com/vibeunion/supacloud/compare/app-v0.65.0...app-v0.66.0) (2026-12-29)


### Features

* **compiler,app,host:** add mechanized falsification, semantic diff, and cancellation guards ([#3634](https://github.com/vibeunion/supacloud/issues/3634)) ([f1b5904](https://github.com/vibeunion/supacloud/commit/f1b5904aa9fff23771ad201a6ce0f105e43e4ba1))

## [0.65.0](https://github.com/vibeunion/supacloud/compare/app-v0.64.0...app-v0.65.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **compiler,app,docs:** backend AOT legacy package gate (SC4253), monomorphic shape governance (SC4254), ES3 shim zeroing, and AOT ratchets ([#3577](https://github.com/vibeunion/supacloud/issues/3577)) ([72088f1](https://github.com/vibeunion/supacloud/commit/72088f158fbf4da7f11ef7a0835861fd93b1396c))
* **compiler,opsd,control-bff,cli:** two-mode .NET PublishAot, closed zero-eval shims, and auto hosted promotion ([#3575](https://github.com/vibeunion/supacloud/issues/3575)) ([33f641b](https://github.com/vibeunion/supacloud/commit/33f641bdad11945db6f7680c975543c040c8ca33))
* **compiler,opsd,packages:** tiered Stage-2 AOT derivation and end-to-end .aot.ts type preservation ([#3571](https://github.com/vibeunion/supacloud/issues/3571)) ([e3b2fa7](https://github.com/vibeunion/supacloud/commit/e3b2fa7ca6dbbeee0d03adbb9a8ade61c03a536c))


### Bug Fixes

* **compiler,opsd,packages:** preserve .aot.ts types and resolve PR [#3571](https://github.com/vibeunion/supacloud/issues/3571) review findings ([#3572](https://github.com/vibeunion/supacloud/issues/3572)) ([fc1863a](https://github.com/vibeunion/supacloud/commit/fc1863ac3412e2ec541b3fa43b328d1bcc1c4edb))
* **platform,delivery:** close installer 0755 entrypoints, deployment-evidence refresh observer, Postgres tenant provisioning, and cloud e2e acceptance ([#3584](https://github.com/vibeunion/supacloud/issues/3584)) ([38d97e8](https://github.com/vibeunion/supacloud/commit/38d97e8ff06238a56611c6b1f0486c368960a393))


### Elegance & Refactoring

* **compiler,cli,admin,docs:** retire hostTarget, balanced aotProfile, queue delayMs, and bare .env fallback ([#3583](https://github.com/vibeunion/supacloud/issues/3583)) ([246818b](https://github.com/vibeunion/supacloud/commit/246818bc91a745d5da3bf085899c8d21d161a7c0))
* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.64.0](https://github.com/vibeunion/supacloud/compare/app-v0.63.0...app-v0.64.0) (2026-12-25)


### Features

* **compiler:** complete Metalama Wave 11 cross-package convergence and ceiling ([#3555](https://github.com/vibeunion/supacloud/issues/3555)) ([4dc4560](https://github.com/vibeunion/supacloud/commit/4dc456045bb2968187e3420f41b401ffc7945c5b))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/app-v0.62.0...app-v0.63.0) (2026-12-25)


### Features

* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/app-v0.61.1...app-v0.62.0) (2026-12-25)


### Features

* **app,compiler:** complete Metalama Wave 9 compile-time ceiling closure (auto-woven contracts, SC4053, SC4054, SC4250) ([#3538](https://github.com/vibeunion/supacloud/issues/3538)) ([d1b8283](https://github.com/vibeunion/supacloud/commit/d1b82837fb6c8fbf9c17769357571834c0c23cbb))

## [0.61.1](https://github.com/vibeunion/supacloud/compare/app-v0.61.0...app-v0.61.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/app-v0.60.0...app-v0.61.0) (2026-12-25)


### Features

* **app,compiler:** complete Metalama Wave-7 convergence and ceiling governance ([#3493](https://github.com/vibeunion/supacloud/issues/3493)) ([e295c1b](https://github.com/vibeunion/supacloud/commit/e295c1bd4ca2b9ee6cdd19c661a631043389ea59))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/app-v0.59.0...app-v0.60.0) (2026-12-25)


### Features

* **compiler,app:** compile-time cache, storage, outbox queue, and media static governance ([#3488](https://github.com/vibeunion/supacloud/issues/3488)) ([0f72a5b](https://github.com/vibeunion/supacloud/commit/0f72a5b9409f72975014e9b44fc173d568ba4cd1))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/app-v0.58.0...app-v0.59.0) (2026-12-24)


### Features

* **compiler,app:** align compile-time ReBAC v1.2 static governance with Metalama ([#3486](https://github.com/vibeunion/supacloud/issues/3486)) ([e88275a](https://github.com/vibeunion/supacloud/commit/e88275ae04e3209ec5dbbfc6fa2e1c7959b58628))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/app-v0.57.0...app-v0.58.0) (2026-12-24)


### Features

* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))
* **app,compiler:** add Metalama hierarchical options, inherited cascade, ifEligible selectors, and SC4039/SC4216/SC4217 governance ([#3465](https://github.com/vibeunion/supacloud/issues/3465)) ([423d6ff](https://github.com/vibeunion/supacloud/commit/423d6ffbd8ff0184fd55734197147d472780636c))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/app-v0.56.0...app-v0.57.0) (2026-12-24)


### Features

* **compiler,app,delivery:** complete Metalama Phase 4 compile-time AOP & fabric convergence ([#3457](https://github.com/vibeunion/supacloud/issues/3457)) ([c98b9f8](https://github.com/vibeunion/supacloud/commit/c98b9f80feda050e872f5c761479bc04099cdcd0))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/app-v0.55.0...app-v0.56.0) (2026-12-24)


### Features

* **app,compiler:** complete Metalama Phase 2-3 compile-time AOP & fabric alignment ([#3438](https://github.com/vibeunion/supacloud/issues/3438)) ([3da012c](https://github.com/vibeunion/supacloud/commit/3da012c22b72c170ae9b348cb43d14939c141e7d))
* **compiler,delivery:** version-gated deprecation auto-retirement (SC9001-SC9005) & migration codemods ([#3432](https://github.com/vibeunion/supacloud/issues/3432)) ([c02d350](https://github.com/vibeunion/supacloud/commit/c02d350ca9c4e7214b733d09317c643491924a79))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/app-v0.54.0...app-v0.55.0) (2026-12-22)


### Features

* **app,compiler,data-gateway:** add @Sse/@Ndjson catalog AOT promotion, P0-P3 projections, SC4234-SC4236 ratchet & zero-alloc data kernels ([#3355](https://github.com/vibeunion/supacloud/issues/3355)) ([6e57615](https://github.com/vibeunion/supacloud/commit/6e5761568dac853e7a8c83225273ff0e7ca25081))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/app-v0.53.0...app-v0.54.0) (2026-12-22)


### Features

* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/app-v0.52.0...app-v0.53.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/app-v0.51.0...app-v0.52.0) (2026-12-21)


### Features

* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/app-v0.50.1...app-v0.51.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))

## [0.50.1](https://github.com/vibeunion/supacloud/compare/app-v0.50.0...app-v0.50.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/app-v0.49.0...app-v0.50.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/app-v0.48.1...app-v0.49.0) (2026-12-19)


### Features

* **app,query,app-svelte:** add read-cache singleflight SWR and zero-provider Svelte query primitives ([#3255](https://github.com/vibeunion/supacloud/issues/3255)) ([a571adc](https://github.com/vibeunion/supacloud/commit/a571adcb03da54f8af8de39cb0269e5a16e84714))

## [0.48.1](https://github.com/vibeunion/supacloud/compare/app-v0.48.0...app-v0.48.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/app-v0.47.0...app-v0.48.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/app-v0.46.0...app-v0.47.0) (2026-12-17)


### Features

* **authz:** add ReBAC v1.1 lifecycle triggers, group expansion, parent-domain RLS, and delegated access approval ([#3183](https://github.com/vibeunion/supacloud/issues/3183)) ([4ee511a](https://github.com/vibeunion/supacloud/commit/4ee511a96693cc1c40dcac9942e32dec3ac553b2))
* **authz:** add ReBAC v1.2 batch check, reverse subject lookup, direct TTL grants, and static invariant analysis ([#3186](https://github.com/vibeunion/supacloud/issues/3186)) ([e54a66b](https://github.com/vibeunion/supacloud/commit/e54a66b524710419995ce0308198b52fa59449a8))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/app-v0.45.0...app-v0.46.0) (2026-12-16)


### Features

* **compiler:** emit route permission metadata and runtime guards ([#3164](https://github.com/vibeunion/supacloud/issues/3164)) ([703a183](https://github.com/vibeunion/supacloud/commit/703a183f2dbb80778124a13fc51bd08fd91415c2))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/app-v0.44.0...app-v0.45.0) (2026-12-16)


### Features

* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/app-v0.43.0...app-v0.44.0) (2026-12-15)


### Features

* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/app-v0.42.0...app-v0.43.0) (2026-12-09)


### Features

* **compiler,cli:** anti-spaghetti governance ratchet + vibecoding extended eval ([#3012](https://github.com/vibeunion/supacloud/issues/3012)) ([fb1e24c](https://github.com/vibeunion/supacloud/commit/fb1e24c1aec823d109e07067db62ece44a815794))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/app-v0.41.0...app-v0.42.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/app-v0.40.1...app-v0.41.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/app-v0.40.0...app-v0.40.1) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/app-v0.39.5...app-v0.40.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.39.5](https://github.com/vibeunion/supacloud/compare/app-v0.39.4...app-v0.39.5) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.39.4](https://github.com/vibeunion/supacloud/compare/app-v0.39.3...app-v0.39.4) (2026-11-14)


### Bug Fixes

* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))

## [0.39.3](https://github.com/vibeunion/supacloud/compare/app-v0.39.2...app-v0.39.3) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.39.2](https://github.com/vibeunion/supacloud/compare/app-v0.39.1...app-v0.39.2) (2026-11-11)


### Bug Fixes

* publish the pending-work app subpath with the next elysia release ([#2553](https://github.com/vibeunion/supacloud/issues/2553)) ([94ccd82](https://github.com/vibeunion/supacloud/commit/94ccd82e3848c135e80f07e3c83e4b808c0ee062))

## [0.39.1](https://github.com/vibeunion/supacloud/compare/app-v0.39.0...app-v0.39.1) (2026-11-07)


### Bug Fixes

* **platform:** align command and database contracts ([#2491](https://github.com/vibeunion/supacloud/issues/2491)) ([866f534](https://github.com/vibeunion/supacloud/commit/866f5343974c6fe197328eaac18bf423ed2852c2))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/app-v0.38.0...app-v0.39.0) (2026-11-06)


### Features

* make Effect optional for simple CRUD routes ([#2455](https://github.com/vibeunion/supacloud/issues/2455)) ([bbff2c9](https://github.com/vibeunion/supacloud/commit/bbff2c98f95793c0f051bbb995bddbba20ae5bbe))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/app-v0.37.0...app-v0.38.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/app-v0.36.1...app-v0.37.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427))

### Features

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427)) ([6458711](https://github.com/vibeunion/supacloud/commit/6458711e41fb54fda6ab147bf500185cb903a7e9))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/app-v0.36.0...app-v0.36.1) (2026-11-04)


### Performance Improvements

* **runtime:** standardize createApplication and add framework benchmark ([#2425](https://github.com/vibeunion/supacloud/issues/2425)) ([411f1c2](https://github.com/vibeunion/supacloud/commit/411f1c294f7e59a982e7cd26ff2c51c2110b5a40))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/app-v0.35.0...app-v0.36.0) (2026-11-02)


### Features

* **effect:** require an explicit retry policy ([#2374](https://github.com/vibeunion/supacloud/issues/2374)) ([132acb5](https://github.com/vibeunion/supacloud/commit/132acb5b5dcaf944713713bb0c75eb6d17267f84))


### Bug Fixes

* repair CLI JSON output, schema export, and effect mappings ([#2371](https://github.com/vibeunion/supacloud/issues/2371)) ([b5e2e2f](https://github.com/vibeunion/supacloud/commit/b5e2e2f46caded161054ff2ddfee828f0724a6dd))


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/app-v0.34.1...app-v0.35.0) (2026-10-31)


### Features

* **web-console:** migrate applications page to svadmin ([#2320](https://github.com/vibeunion/supacloud/issues/2320)) ([b643a27](https://github.com/vibeunion/supacloud/commit/b643a279debe862c3feb71e4da10c7d65bdb8769))


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/app-v0.34.0...app-v0.34.1) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/app-v0.33.0...app-v0.34.0) (2026-10-27)


### Features

* **frontend:** expose immutable release pointer and browser watcher ([#2274](https://github.com/vibeunion/supacloud/issues/2274)) ([84a08ba](https://github.com/vibeunion/supacloud/commit/84a08ba42fdfa25e8f72fd93b8875918a50ca5f6))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/app-v0.32.0...app-v0.33.0) (2026-10-25)


### Features

* **app:** add optional browser compatibility entrypoint ([#2223](https://github.com/vibeunion/supacloud/issues/2223)) ([201dc46](https://github.com/vibeunion/supacloud/commit/201dc461f88c9cc4eefae16c22f730ea47a29bc5))


### Elegance & Refactoring

* **app:** harden browser compatibility baseline ([#2225](https://github.com/vibeunion/supacloud/issues/2225)) ([16f4489](https://github.com/vibeunion/supacloud/commit/16f448903f98090e0b0d6225e6ca4f796bd27805))


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/app-v0.31.1...app-v0.32.0) (2026-10-20)


### Features

* **route:** publish feature read permissions ([#2203](https://github.com/vibeunion/supacloud/issues/2203)) ([65ee9bf](https://github.com/vibeunion/supacloud/commit/65ee9bf6948a63700c4966ac71f48d47551eb30b))

## [0.31.1](https://github.com/vibeunion/supacloud/compare/app-v0.31.0...app-v0.31.1) (2026-10-19)


### Bug Fixes

* **compiler:** govern external feature cache invalidation ([#2184](https://github.com/vibeunion/supacloud/issues/2184)) ([905ca9c](https://github.com/vibeunion/supacloud/commit/905ca9c123b0ce3451839fbf09fd5c66501d8e06))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/app-v0.30.0...app-v0.31.0) (2026-10-19)


### Features

* **cli:** require database provenance for feature generation ([#2167](https://github.com/vibeunion/supacloud/issues/2167)) ([8e1eb5d](https://github.com/vibeunion/supacloud/commit/8e1eb5d500898cf822b79884b4a3012b9f030d09))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/app-v0.29.0...app-v0.30.0) (2026-10-19)


### Features

* **compiler:** support route-level idempotency contracts ([#2145](https://github.com/vibeunion/supacloud/issues/2145)) ([dc8ffe0](https://github.com/vibeunion/supacloud/commit/dc8ffe0c888dcaaf4f98d90b084cfeea7311d944))
* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/app-v0.28.3...app-v0.29.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))
* **compiler:** enforce feature persistence boundaries ([#2062](https://github.com/vibeunion/supacloud/issues/2062)) ([aeaa158](https://github.com/vibeunion/supacloud/commit/aeaa158bb452cf44d0122b321e3fc12777c11543))
* govern conditional command adapters ([#2120](https://github.com/vibeunion/supacloud/issues/2120)) ([bf3258f](https://github.com/vibeunion/supacloud/commit/bf3258f050c79a9148e8be3872055ee0f7999f46))


### Bug Fixes

* **compiler:** export FeaturePersistenceNode ([#2063](https://github.com/vibeunion/supacloud/issues/2063)) ([20937d4](https://github.com/vibeunion/supacloud/commit/20937d4fc17df43d8df7b8c3e66d37b1b271e511))

## [0.28.3](https://github.com/vibeunion/supacloud/compare/app-v0.28.2...app-v0.28.3) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.28.2](https://github.com/vibeunion/supacloud/compare/app-v0.28.1...app-v0.28.2) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.28.1](https://github.com/vibeunion/supacloud/compare/app-v0.28.0...app-v0.28.1) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/app-v0.27.2...app-v0.28.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* **app:** add portable execution pipeline for Elysia 2 beta ([#1506](https://github.com/vibeunion/supacloud/issues/1506)) ([02486f4](https://github.com/vibeunion/supacloud/commit/02486f43a12d6260cbcabde305857fb92464529a))
* **cli:** make supacloud the one-command deploy entrypoint ([#1817](https://github.com/vibeunion/supacloud/issues/1817)) ([4be5da5](https://github.com/vibeunion/supacloud/commit/4be5da5a9284220610474ca290c708ce982d51bf))
* **compiler:** add validated application resource model ([#1512](https://github.com/vibeunion/supacloud/issues/1512)) ([c7ed93b](https://github.com/vibeunion/supacloud/commit/c7ed93b5cd50107ba0c61ac002e1c254907aa6a5))
* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))
* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))
* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))
* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))
* **stability:** add Example delivery and acceptance governance ([#1915](https://github.com/vibeunion/supacloud/issues/1915)) ([f70b607](https://github.com/vibeunion/supacloud/commit/f70b6079234d849d5059dd5a879d22b895022987))


### Bug Fixes

* **app:** harden lifecycle ordering and preserve cleanup failures ([#1555](https://github.com/vibeunion/supacloud/issues/1555)) ([8c96e0d](https://github.com/vibeunion/supacloud/commit/8c96e0d516bd655178ee26f05777787f4e511dab))
* **app:** remove untyped form control writes ([#1758](https://github.com/vibeunion/supacloud/issues/1758)) ([ff8a277](https://github.com/vibeunion/supacloud/commit/ff8a277574d6271e85f87c33699ff19c0f827456))
* **elysia:** return 503 when pending work admission is full ([#1594](https://github.com/vibeunion/supacloud/issues/1594)) ([a1e5d2e](https://github.com/vibeunion/supacloud/commit/a1e5d2e9e023a45f852ae7b278509913f0c50e1e))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))
* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))
* release main ([#1484](https://github.com/vibeunion/supacloud/issues/1484)) ([41b3e72](https://github.com/vibeunion/supacloud/commit/41b3e72d25dd8b1ea1d3dea5b75c90bdea9be797))
* release main ([#1507](https://github.com/vibeunion/supacloud/issues/1507)) ([b7f3a59](https://github.com/vibeunion/supacloud/commit/b7f3a59885596742a8b11fc808d898165a8989ec))
* release main ([#1561](https://github.com/vibeunion/supacloud/issues/1561)) ([3ee71e3](https://github.com/vibeunion/supacloud/commit/3ee71e301e7a5499780b45ec6c64e53698000029))
* release main ([#1586](https://github.com/vibeunion/supacloud/issues/1586)) ([21f22d8](https://github.com/vibeunion/supacloud/commit/21f22d8dba3a1e6e704865727ed5ff4095d28eac))
* release main ([#1592](https://github.com/vibeunion/supacloud/issues/1592)) ([224f76d](https://github.com/vibeunion/supacloud/commit/224f76dfff188cf943152c3ee23cff2269d4d2b9))
* release main ([#1609](https://github.com/vibeunion/supacloud/issues/1609)) ([b52c79c](https://github.com/vibeunion/supacloud/commit/b52c79ceda912786f1299ae2d618172f9252607a))
* release main ([#1657](https://github.com/vibeunion/supacloud/issues/1657)) ([1a3f7ff](https://github.com/vibeunion/supacloud/commit/1a3f7ff901f05dda38ed4827d70a91a4acccd8b3))
* release main ([#1743](https://github.com/vibeunion/supacloud/issues/1743)) ([dcbf82c](https://github.com/vibeunion/supacloud/commit/dcbf82c29fb6de94bd6be0c37df20662a6861b2e))
* release main ([#1757](https://github.com/vibeunion/supacloud/issues/1757)) ([e65dad9](https://github.com/vibeunion/supacloud/commit/e65dad945f8be7e84a7031b2ebf754cc48ad0f1c))
* release main ([#1767](https://github.com/vibeunion/supacloud/issues/1767)) ([d31bf06](https://github.com/vibeunion/supacloud/commit/d31bf06a2bfbdb353554a44576d0c54685f46193))
* release main ([#1815](https://github.com/vibeunion/supacloud/issues/1815)) ([d1acf62](https://github.com/vibeunion/supacloud/commit/d1acf62f306e2c77ac7bf681c675cb47537f28c3))
* release main ([#1825](https://github.com/vibeunion/supacloud/issues/1825)) ([4819f95](https://github.com/vibeunion/supacloud/commit/4819f95ae7ce722b58f4858261c100c448c9975e))
* release main ([#1916](https://github.com/vibeunion/supacloud/issues/1916)) ([64838ca](https://github.com/vibeunion/supacloud/commit/64838ca0d3a75e2e5bab11fbbb5f5cca3b5f830f))
* release main ([#1944](https://github.com/vibeunion/supacloud/issues/1944)) ([206d711](https://github.com/vibeunion/supacloud/commit/206d711a0012bad9465283f2f2bfc5f4eb80d269))
* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))
* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))
* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.27.2](https://github.com/vibeunion/supacloud/compare/app-v0.27.1...app-v0.27.2) (2026-10-17)


### Dependencies

* align the published @supacloud/contracts dependency to 0.11.2 for the shared command-error protocol.

## [0.27.1](https://github.com/vibeunion/supacloud/compare/app-v0.27.0...app-v0.27.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/app-v0.26.1...app-v0.27.0) (2026-10-14)


### Features

* **stability:** add Example delivery and acceptance governance ([#1915](https://github.com/vibeunion/supacloud/issues/1915)) ([f70b607](https://github.com/vibeunion/supacloud/commit/f70b6079234d849d5059dd5a879d22b895022987))

## [0.26.1](https://github.com/vibeunion/supacloud/compare/app-v0.26.0...app-v0.26.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/app-v0.25.0...app-v0.26.0) (2026-10-11)


### Features

* **cli:** make supacloud the one-command deploy entrypoint ([#1817](https://github.com/vibeunion/supacloud/issues/1817)) ([4be5da5](https://github.com/vibeunion/supacloud/commit/4be5da5a9284220610474ca290c708ce982d51bf))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/app-v0.24.1...app-v0.25.0) (2026-10-10)


### Features

* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.24.1](https://github.com/vibeunion/supacloud/compare/app-v0.24.0...app-v0.24.1) (2026-10-10)


### Bug Fixes

* **app:** remove untyped form control writes ([#1758](https://github.com/vibeunion/supacloud/issues/1758)) ([ff8a277](https://github.com/vibeunion/supacloud/commit/ff8a277574d6271e85f87c33699ff19c0f827456))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/app-v0.23.0...app-v0.24.0) (2026-10-09)


### Features

* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/app-v0.22.0...app-v0.23.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/app-v0.21.1...app-v0.22.0) (2026-10-03)


### Features

* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/app-v0.21.0...app-v0.21.1) (2026-10-02)


### Bug Fixes

* **elysia:** return 503 when pending work admission is full ([#1594](https://github.com/vibeunion/supacloud/issues/1594)) ([a1e5d2e](https://github.com/vibeunion/supacloud/commit/a1e5d2e9e023a45f852ae7b278509913f0c50e1e))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/app-v0.20.0...app-v0.21.0) (2026-10-02)


### Features

* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/app-v0.19.0...app-v0.20.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))


### Bug Fixes

* **app:** harden lifecycle ordering and preserve cleanup failures ([#1555](https://github.com/vibeunion/supacloud/issues/1555)) ([8c96e0d](https://github.com/vibeunion/supacloud/commit/8c96e0d516bd655178ee26f05777787f4e511dab))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/app-v0.18.1...app-v0.19.0) (2026-09-30)


### Features

* **app:** add portable execution pipeline for Elysia 2 beta ([#1506](https://github.com/vibeunion/supacloud/issues/1506)) ([02486f4](https://github.com/vibeunion/supacloud/commit/02486f43a12d6260cbcabde305857fb92464529a))
* **compiler:** add validated application resource model ([#1512](https://github.com/vibeunion/supacloud/issues/1512)) ([c7ed93b](https://github.com/vibeunion/supacloud/commit/c7ed93b5cd50107ba0c61ac002e1c254907aa6a5))

## [0.18.1](https://github.com/vibeunion/supacloud/compare/app-v0.18.0...app-v0.18.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/app-v0.17.0...app-v0.18.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/app-v0.16.0...app-v0.17.0) (2026-09-26)


### Features

* **compiler:** preserve raw body and wildcard transport contracts ([#1442](https://github.com/vibeunion/supacloud/issues/1442)) ([436146d](https://github.com/vibeunion/supacloud/commit/436146d0f7f74be1c53969a2fc4854b59976d01d))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/app-v0.15.0...app-v0.16.0) (2026-09-22)


### Features

* **app:** enforce typed reactive form writes ([#1372](https://github.com/vibeunion/supacloud/issues/1372)) ([5f76ea8](https://github.com/vibeunion/supacloud/commit/5f76ea818a94641c6cac7d55a3b46ce6a47dac7e))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/app-v0.14.0...app-v0.15.0) (2026-09-19)


### Features

* **framework:** centralize command runtime governance contract ([#1341](https://github.com/vibeunion/supacloud/issues/1341)) ([2d7e795](https://github.com/vibeunion/supacloud/commit/2d7e79595af64c8fbe95a5e754dedcd0a825a282))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/app-v0.13.0...app-v0.14.0) (2026-09-15)


### Features

* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/app-v0.12.2...app-v0.13.0) (2026-09-15)


### Features

* **app:** add browser-safe HTTP entrypoint ([#1299](https://github.com/vibeunion/supacloud/issues/1299)) ([dc5c380](https://github.com/vibeunion/supacloud/commit/dc5c38027141d0c4888ce7860d04efda79f19043))


### Bug Fixes

* **app:** isolate initialization and guarantee shutdown cleanup ([#1300](https://github.com/vibeunion/supacloud/issues/1300)) ([d16c179](https://github.com/vibeunion/supacloud/commit/d16c17990161c016b0072380e8888a57b1663986))

## [0.12.2](https://github.com/vibeunion/supacloud/compare/app-v0.12.1...app-v0.12.2) (2026-09-13)


### Performance Improvements

* optimize compiler and upgrade Bun runtime ([#1283](https://github.com/vibeunion/supacloud/issues/1283)) ([381c1b9](https://github.com/vibeunion/supacloud/commit/381c1b98264a563d22fc2f4af85f7f7117563481))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/app-v0.12.0...app-v0.12.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/app-v0.11.0...app-v0.12.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/app-v0.10.0...app-v0.11.0) (2026-09-08)


### Features

* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/app-v0.9.0...app-v0.10.0) (2026-09-07)


### Features

* **app:** validate HTTP contracts and require route declarations ([#1201](https://github.com/vibeunion/supacloud/issues/1201)) ([6fc047b](https://github.com/vibeunion/supacloud/commit/6fc047b2349bc04fbbe0ff134558d6e45dc275eb))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/app-v0.8.1...app-v0.9.0) (2026-09-07)


### Features

* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/app-v0.8.0...app-v0.8.1) (2026-09-06)


### Documentation

* add bilingual Chinese and English documentation for MCP AI operations, observability, and backup recovery ([#1187](https://github.com/vibeunion/supacloud/issues/1187)) ([d98b061](https://github.com/vibeunion/supacloud/commit/d98b0612ea6c16753251f3c45dbc86cd0968c42c))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/app-v0.7.0...app-v0.8.0) (2026-09-06)


### Features

* complete compiler runtime roadmap ([cb4618a](https://github.com/vibeunion/supacloud/commit/cb4618aef455853f7ad408f06d67004d49155ffb))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/app-v0.6.1...app-v0.7.0) (2026-09-06)


### Features

* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/app-v0.6.0...app-v0.6.1) (2026-09-05)


### Bug Fixes

* **compiler:** close job scope review gaps ([#1161](https://github.com/vibeunion/supacloud/issues/1161)) ([2784942](https://github.com/vibeunion/supacloud/commit/278494285d6225d98619e3df76071418539894e6))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/app-v0.5.0...app-v0.6.0) (2026-09-05)


### Features

* add statically compiled AOP boundaries and jobs ([#1160](https://github.com/vibeunion/supacloud/issues/1160)) ([66c962a](https://github.com/vibeunion/supacloud/commit/66c962a923ed6c4dbd3a354715346878793bb14c))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/app-v0.4.0...app-v0.5.0) (2026-09-04)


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

## [0.4.0](https://github.com/vibeunion/supacloud/compare/app-v0.3.0...app-v0.4.0) (2026-09-04)


### Features

* **compiler:** add checkProject drift detection, capabilities governance, and CLI ([#1134](https://github.com/vibeunion/supacloud/issues/1134)) ([831225a](https://github.com/vibeunion/supacloud/commit/831225a6d8d5c79392c4e261ddbffb092125c97f))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/app-v0.2.0...app-v0.3.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/app-v0.1.0...app-v0.2.0) (2026-09-02)


### Features

* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **app:** add DB_CLIENT token and composeCommandExecutors pipeline ([#1103](https://github.com/vibeunion/supacloud/issues/1103)) ([cbba56f](https://github.com/vibeunion/supacloud/commit/cbba56f400ecb0b6948969c1ab16a75eed82c6f4))
* **app:** enforce command governance at runtime ([#1096](https://github.com/vibeunion/supacloud/issues/1096)) ([63f59e0](https://github.com/vibeunion/supacloud/commit/63f59e09bb98835ba3dc414e9fcc3806295850e4))

## 0.1.0 (2026-09-02)


### Features

* add application framework packages (app, compiler, elysia) ([#1082](https://github.com/vibeunion/supacloud/issues/1082)) ([7e6ccca](https://github.com/vibeunion/supacloud/commit/7e6cccaef340ea18b10040b32871cded1206fe91))
