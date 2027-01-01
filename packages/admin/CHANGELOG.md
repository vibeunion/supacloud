# Changelog

## [0.48.0](https://github.com/vibeunion/supacloud/compare/admin-v0.47.0...admin-v0.48.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/admin-v0.46.1...admin-v0.47.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.46.1](https://github.com/vibeunion/supacloud/compare/admin-v0.46.0...admin-v0.46.1) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/admin-v0.45.1...admin-v0.46.0) (2026-12-28)


### Features

* **crates,packages,scripts:** converge Rust-TS boundaries, AST zero-eval scanner, and edge/CLI bridges ([#3614](https://github.com/vibeunion/supacloud/issues/3614)) ([6a62459](https://github.com/vibeunion/supacloud/commit/6a62459f3048d07afc43c6845871adc8b2645ab1))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/admin-v0.45.0...admin-v0.45.1) (2026-12-27)


### Elegance & Refactoring

* **control-bff,data-gateway,cli,web-console,js:** govern and retire legacy control-plane storage, sql, auth, config, and functions routes ([#3594](https://github.com/vibeunion/supacloud/issues/3594)) ([0a995b2](https://github.com/vibeunion/supacloud/commit/0a995b2b763b15a8cdabaaf0f0291003cea1d747))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/admin-v0.44.5...admin-v0.45.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **cli,admin:** converge CLIs on pure Rust by default with @supacloud/compiler bridge ([#3580](https://github.com/vibeunion/supacloud/issues/3580)) ([787c5dd](https://github.com/vibeunion/supacloud/commit/787c5dd2c0a61fe2f684b037fe7d8229d6443d23))


### Elegance & Refactoring

* **compiler,cli,admin,docs:** retire hostTarget, balanced aotProfile, queue delayMs, and bare .env fallback ([#3583](https://github.com/vibeunion/supacloud/issues/3583)) ([246818b](https://github.com/vibeunion/supacloud/commit/246818bc91a745d5da3bf085899c8d21d161a7c0))
* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))

## [0.44.5](https://github.com/vibeunion/supacloud/compare/admin-v0.44.4...admin-v0.44.5) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.44.4](https://github.com/vibeunion/supacloud/compare/admin-v0.44.3...admin-v0.44.4) (2026-12-25)


### Bug Fixes

* **release-upgrade:** unify CLI contract and restore direct downloads ([#3498](https://github.com/vibeunion/supacloud/issues/3498)) ([c49b794](https://github.com/vibeunion/supacloud/commit/c49b79473f618a2c20473990e583f844808c36bb))

## [0.44.3](https://github.com/vibeunion/supacloud/compare/admin-v0.44.2...admin-v0.44.3) (2026-12-25)


### Bug Fixes

* **delivery:** sort candle assets in release manifest allowlist ([#3492](https://github.com/vibeunion/supacloud/issues/3492)) ([0ab8967](https://github.com/vibeunion/supacloud/commit/0ab8967745a24f2c677c41510c2a24a335d7dfd7))

## [0.44.2](https://github.com/vibeunion/supacloud/compare/admin-v0.44.1...admin-v0.44.2) (2026-12-24)


### Bug Fixes

* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.44.1](https://github.com/vibeunion/supacloud/compare/admin-v0.44.0...admin-v0.44.1) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/admin-v0.43.0...admin-v0.44.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/admin-v0.42.0...admin-v0.43.0) (2026-12-21)


### Features

* **delivery,edge-runtime:** move release-manifest to @supacloud/delivery and add bundle-function CLI ([7ca02d5](https://github.com/vibeunion/supacloud/commit/7ca02d5ae139b9b8f899235490fd187cea3403b0))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 33-37 default-on cutover, edge container, pg-tune, control-bff model-candidate, repo-doctor gates & realtime switch ([5b1e0e7](https://github.com/vibeunion/supacloud/commit/5b1e0e74074e5c53a4f1914ebf0ce9b80d3df207))


### Bug Fixes

* **admin:** pass supacloud-source condition to Bun.build in local-upgrade-bundle test ([f137422](https://github.com/vibeunion/supacloud/commit/f1374222f31c4febcc2451ed8eabd6319810d285))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/admin-v0.41.1...admin-v0.42.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-waves7-11:** complete host/attestation/upgrade/data-plane Rust migrations and retire 55 TS files ([#3291](https://github.com/vibeunion/supacloud/issues/3291)) ([6f28e62](https://github.com/vibeunion/supacloud/commit/6f28e62d5d4e9e20ec55d832cb68ae5ed46a5d91))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.41.1](https://github.com/vibeunion/supacloud/compare/admin-v0.41.0...admin-v0.41.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/admin-v0.40.2...admin-v0.41.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.40.2](https://github.com/vibeunion/supacloud/compare/admin-v0.40.1...admin-v0.40.2) (2026-12-19)


### Bug Fixes

* **upgrade:** support Node admin local transport and safe success summary ([#3251](https://github.com/vibeunion/supacloud/issues/3251)) ([f5d7e80](https://github.com/vibeunion/supacloud/commit/f5d7e804b7b79eae8f29a37800a23c2f1049e56e))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/admin-v0.40.0...admin-v0.40.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/admin-v0.39.0...admin-v0.40.0) (2026-12-18)


### Features

* **postrust:** reconcile project runtime services and add runtime controls ([#3210](https://github.com/vibeunion/supacloud/issues/3210)) ([3b1ede1](https://github.com/vibeunion/supacloud/commit/3b1ede16683a10eeb455428d43cbd1ee6a6513cb))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/admin-v0.38.1...admin-v0.39.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/admin-v0.38.0...admin-v0.38.1) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/admin-v0.37.2...admin-v0.38.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))


### Bug Fixes

* **quality:** clear remaining Code Quality findings ([#3125](https://github.com/vibeunion/supacloud/issues/3125)) ([fb71dd3](https://github.com/vibeunion/supacloud/commit/fb71dd3cb76661a7b387bb7428d0666e7a7b3067))

## [0.37.2](https://github.com/vibeunion/supacloud/compare/admin-v0.37.1...admin-v0.37.2) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.37.1](https://github.com/vibeunion/supacloud/compare/admin-v0.37.0...admin-v0.37.1) (2026-12-10)


### Bug Fixes

* **admin:** use authenticated GitHub API for local upgrades ([#3033](https://github.com/vibeunion/supacloud/issues/3033)) ([320990e](https://github.com/vibeunion/supacloud/commit/320990e501dd3b4c69b300ec1d41f122e800fced))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/admin-v0.36.0...admin-v0.37.0) (2026-12-09)


### Features

* expand media transform suite, CLI/Admin auth UX, and npm publish error handling ([#3004](https://github.com/vibeunion/supacloud/issues/3004)) ([e88c0fb](https://github.com/vibeunion/supacloud/commit/e88c0fb4a7073b761f1c7f04a7c8f439f0458b42))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/admin-v0.35.2...admin-v0.36.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.35.2](https://github.com/vibeunion/supacloud/compare/admin-v0.35.1...admin-v0.35.2) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.35.1](https://github.com/vibeunion/supacloud/compare/admin-v0.35.0...admin-v0.35.1) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/admin-v0.34.1...admin-v0.35.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/admin-v0.34.0...admin-v0.34.1) (2026-11-26)


### Elegance & Refactoring

* **postrust:** canonicalize runtime component naming ([#2832](https://github.com/vibeunion/supacloud/issues/2832)) ([6e5cb56](https://github.com/vibeunion/supacloud/commit/6e5cb5653b7f5d446012500ad13ede4e06ad36f5))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/admin-v0.33.0...admin-v0.34.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **edge-runtime:** Edge functions that rely on `Deno.serve()`, `Deno.env`, `Deno.readTextFile()` or `import "https://deno.land/std/..."` no longer run. Author them as a default-exported handler and use `ctx.env`/`process.env`, Bun/Node APIs and npm specifiers instead. Stored function configs and version metadata that still carry `import_map` keep loading; the key is ignored.

### Elegance & Refactoring

* **edge-runtime:** remove the Deno compatibility layer ([#2699](https://github.com/vibeunion/supacloud/issues/2699)) ([7db92d5](https://github.com/vibeunion/supacloud/commit/7db92d5dd630b644f8480674f46098616ca93f89))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/admin-v0.32.0...admin-v0.33.0) (2026-11-14)


### Features

* automate onboarding and environment configuration ([#2648](https://github.com/vibeunion/supacloud/issues/2648)) ([67b8623](https://github.com/vibeunion/supacloud/commit/67b862328d40be421218026dffa88a2921456830))


### Bug Fixes

* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/admin-v0.31.0...admin-v0.32.0) (2026-11-10)


### Features

* add Podman single-node deployment ([#2539](https://github.com/vibeunion/supacloud/issues/2539)) ([c826ab3](https://github.com/vibeunion/supacloud/commit/c826ab37411217086be1ddc463699869902a6c48))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/admin-v0.30.5...admin-v0.31.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.30.5](https://github.com/vibeunion/supacloud/compare/admin-v0.30.4...admin-v0.30.5) (2026-11-02)


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.30.4](https://github.com/vibeunion/supacloud/compare/admin-v0.30.3...admin-v0.30.4) (2026-10-31)


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.30.3](https://github.com/vibeunion/supacloud/compare/admin-v0.30.2...admin-v0.30.3) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.30.2](https://github.com/vibeunion/supacloud/compare/admin-v0.30.1...admin-v0.30.2) (2026-10-26)


### Bug Fixes

* **admin:** read upgrade logs that contain terminal color ([#2254](https://github.com/vibeunion/supacloud/issues/2254)) ([a0147dc](https://github.com/vibeunion/supacloud/commit/a0147dc0141bc59f3bbfb6e46e23d6b398396d26))

## [0.30.1](https://github.com/vibeunion/supacloud/compare/admin-v0.30.0...admin-v0.30.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/admin-v0.29.0...admin-v0.30.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/admin-v0.28.4...admin-v0.29.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))


### Bug Fixes

* **edge:** align default request body limit ([#2054](https://github.com/vibeunion/supacloud/issues/2054)) ([a48b112](https://github.com/vibeunion/supacloud/commit/a48b112beaf5f2e848b7dc65617e131db576b27f))
* restore 500 MiB body limit defaults ([#2066](https://github.com/vibeunion/supacloud/issues/2066)) ([3290f26](https://github.com/vibeunion/supacloud/commit/3290f26cc70a090904d2b80042ca1d57da6319fe))
* **storage:** align standard upload limit ([#2072](https://github.com/vibeunion/supacloud/issues/2072)) ([5948ba3](https://github.com/vibeunion/supacloud/commit/5948ba3df9acfbf368012fc37ceffa53c7643fb0))

## [0.28.4](https://github.com/vibeunion/supacloud/compare/admin-v0.28.3...admin-v0.28.4) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.28.3](https://github.com/vibeunion/supacloud/compare/admin-v0.28.2...admin-v0.28.3) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.28.2](https://github.com/vibeunion/supacloud/compare/admin-v0.28.1...admin-v0.28.2) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.28.1](https://github.com/vibeunion/supacloud/compare/admin-v0.28.0...admin-v0.28.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/admin-v0.27.1...admin-v0.28.0) (2026-10-13)


### ⚠ BREAKING CHANGES

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870))

### Features

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870)) ([ac3562d](https://github.com/vibeunion/supacloud/commit/ac3562dc65d5bd8de63d779f062d2f11c901af69))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/admin-v0.27.0...admin-v0.27.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/admin-v0.26.0...admin-v0.27.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))

### Features

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/admin-v0.25.0...admin-v0.26.0) (2026-10-10)


### Features

* **frontend:** select journal verified rollback target ([#1768](https://github.com/vibeunion/supacloud/issues/1768)) ([28d8a08](https://github.com/vibeunion/supacloud/commit/28d8a08d0e235d4fda04489d7f1760778fc54a10))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/admin-v0.24.2...admin-v0.25.0) (2026-10-10)


### Features

* **frontend:** avoid history scans during deploy and retain rollback authority ([#1763](https://github.com/vibeunion/supacloud/issues/1763)) ([772d687](https://github.com/vibeunion/supacloud/commit/772d687e885d912a37d3a03f67fd0b52cb306869))

## [0.24.2](https://github.com/vibeunion/supacloud/compare/admin-v0.24.1...admin-v0.24.2) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.24.1](https://github.com/vibeunion/supacloud/compare/admin-v0.24.0...admin-v0.24.1) (2026-10-05)


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/admin-v0.23.1...admin-v0.24.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.23.1](https://github.com/vibeunion/supacloud/compare/admin-v0.23.0...admin-v0.23.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/admin-v0.22.3...admin-v0.23.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.22.3](https://github.com/vibeunion/supacloud/compare/admin-v0.22.2...admin-v0.22.3) (2026-09-22)


### Bug Fixes

* **admin:** republish package metadata ([#1398](https://github.com/vibeunion/supacloud/issues/1398)) ([b4e0357](https://github.com/vibeunion/supacloud/commit/b4e035768c4b56634af71b426bf458808cb650cd))

## [0.22.2](https://github.com/vibeunion/supacloud/compare/admin-v0.22.1...admin-v0.22.2) (2026-09-22)


### Elegance & Refactoring

* **admin:** import shared CLI tools through the package contract ([#1371](https://github.com/vibeunion/supacloud/issues/1371)) ([6a225e4](https://github.com/vibeunion/supacloud/commit/6a225e40ccacd5455542a843a82cf59d46e75e70))

## [0.22.1](https://github.com/vibeunion/supacloud/compare/admin-v0.22.0...admin-v0.22.1) (2026-09-12)


### Bug Fixes

* **admin:** allow local transport proxy for offline release downloads ([#1281](https://github.com/vibeunion/supacloud/issues/1281)) ([fa2137d](https://github.com/vibeunion/supacloud/commit/fa2137d200ad5a44bbd2e0da558ebe93369f167a))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/admin-v0.21.2...admin-v0.22.0) (2026-09-12)


### Features

* **cli:** support configurable upload body limits for edge functions and host install ([#1274](https://github.com/vibeunion/supacloud/issues/1274)) ([5f9e85a](https://github.com/vibeunion/supacloud/commit/5f9e85aa502e06e739fa9e6d43e2bcc1f94d721a))
* **cli:** support unrestricted manual file upload for storage ([#1276](https://github.com/vibeunion/supacloud/issues/1276)) ([53eae1f](https://github.com/vibeunion/supacloud/commit/53eae1f1af3014c014b5cb65127cb9fff2291696))

## [0.21.2](https://github.com/vibeunion/supacloud/compare/admin-v0.21.1...admin-v0.21.2) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/admin-v0.21.0...admin-v0.21.1) (2026-09-09)


### Bug Fixes

* **admin:** resolve upgrade release versions with valid jq patterns ([#1237](https://github.com/vibeunion/supacloud/issues/1237)) ([45a26d2](https://github.com/vibeunion/supacloud/commit/45a26d2bfb1709ed9acad2c9220e577ae4355fa5))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/admin-v0.20.1...admin-v0.21.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.20.1](https://github.com/vibeunion/supacloud/compare/admin-v0.20.0...admin-v0.20.1) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/admin-v0.19.0...admin-v0.20.0) (2026-09-04)


### Features

* **admin:** add managed rollback backup cleanup ([#1126](https://github.com/vibeunion/supacloud/issues/1126)) ([d05b268](https://github.com/vibeunion/supacloud/commit/d05b2686302686f0170a1a4c263c897150ac3dc8))


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/admin-v0.18.2...admin-v0.19.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))

## [0.18.2](https://github.com/vibeunion/supacloud/compare/admin-v0.18.1...admin-v0.18.2) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.18.1](https://github.com/vibeunion/supacloud/compare/admin-v0.18.0...admin-v0.18.1) (2026-08-23)


### Miscellaneous Chores

* **runtime:** upgrade Bun to 1.4.0 ([a1e4178](https://github.com/vibeunion/supacloud/commit/a1e4178c6a02127e4b71b0976d0f34a5a7940061))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/admin-v0.17.0...admin-v0.18.0) (2026-08-20)


### Features

* **cli:** add immutable frontend release control ([#1022](https://github.com/vibeunion/supacloud/issues/1022)) ([435ff43](https://github.com/vibeunion/supacloud/commit/435ff4316e5cd2e70f7851448c2863fad4527e66))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/admin-v0.16.1...admin-v0.17.0) (2026-08-20)


### Features

* **gateway:** support SPA fallback mode for custom static routes ([#1011](https://github.com/vibeunion/supacloud/issues/1011)) ([455bf23](https://github.com/vibeunion/supacloud/commit/455bf2348442b8c7fa3d2b3c76653ed5cd1fbc83))

## [0.16.1](https://github.com/vibeunion/supacloud/compare/admin-v0.16.0...admin-v0.16.1) (2026-08-19)


### Bug Fixes

* **admin:** emit wrapper upgrade failure receipts ([#998](https://github.com/vibeunion/supacloud/issues/998)) ([266dbd3](https://github.com/vibeunion/supacloud/commit/266dbd327f810b4e934ee11c6b21a748d0f91e20))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/admin-v0.15.5...admin-v0.16.0) (2026-08-19)


### Features

* **admin:** inspect retained upgrade status ([#995](https://github.com/vibeunion/supacloud/issues/995)) ([ed36b35](https://github.com/vibeunion/supacloud/commit/ed36b35508fbfc64e7886c21ab3a44a40b24f95d))

## [0.15.5](https://github.com/vibeunion/supacloud/compare/admin-v0.15.4...admin-v0.15.5) (2026-08-18)


### Bug Fixes

* **upgrade:** preflight control-plane backup ([#985](https://github.com/vibeunion/supacloud/issues/985)) ([811c908](https://github.com/vibeunion/supacloud/commit/811c908b680e3ef0549ec9ec6b578284d065cad8))

## [0.15.4](https://github.com/vibeunion/supacloud/compare/admin-v0.15.3...admin-v0.15.4) (2026-08-18)


### Bug Fixes

* **admin:** bound verified release downloads ([#981](https://github.com/vibeunion/supacloud/issues/981)) ([21f593a](https://github.com/vibeunion/supacloud/commit/21f593acb56b5e790f407e7a540dbbe29d16e5f2))

## [0.15.3](https://github.com/vibeunion/supacloud/compare/admin-v0.15.2...admin-v0.15.3) (2026-08-18)


### Bug Fixes

* **upgrade:** trust pinned pre-transfer edge release ([#979](https://github.com/vibeunion/supacloud/issues/979)) ([8f2e4fa](https://github.com/vibeunion/supacloud/commit/8f2e4fa597f984abecb8da51c787f1ce650b083d))

## [0.15.2](https://github.com/vibeunion/supacloud/compare/admin-v0.15.1...admin-v0.15.2) (2026-08-18)


### Bug Fixes

* **upgrade:** back up control plane before migrations ([#977](https://github.com/vibeunion/supacloud/issues/977)) ([608d722](https://github.com/vibeunion/supacloud/commit/608d7225cfcfa98a157731a77f4a3767c38471c1))

## [0.15.1](https://github.com/vibeunion/supacloud/compare/admin-v0.15.0...admin-v0.15.1) (2026-08-18)


### Bug Fixes

* resolve all GitHub Code Quality findings ([#952](https://github.com/vibeunion/supacloud/issues/952)) ([df0fb0c](https://github.com/vibeunion/supacloud/commit/df0fb0c53eb9a6424565bf39f1ce2f00ace429f1))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/admin-v0.14.3...admin-v0.15.0) (2026-08-18)


### Features

* **cli:** add authoritative project endpoint projection ([9fb670b](https://github.com/vibeunion/supacloud/commit/9fb670b0391149fe6da91a69f4132b40c75c0ef2))

## [0.14.3](https://github.com/vibeunion/supacloud/compare/admin-v0.14.2...admin-v0.14.3) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.14.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.14.1...admin-v0.14.2) (2026-08-15)


### Bug Fixes

* **upgrade:** deliver Postrust launcher transactionally ([#919](https://github.com/zuohuadong/supacloud/issues/919)) ([d800655](https://github.com/zuohuadong/supacloud/commit/d800655d04fcb48f6bc19ddf827a13dc1d29adce))

## [0.14.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.14.0...admin-v0.14.1) (2026-08-15)


### Bug Fixes

* harden target-bound upgrade delivery ([#914](https://github.com/zuohuadong/supacloud/issues/914)) ([9d823b3](https://github.com/zuohuadong/supacloud/commit/9d823b3515f732c4a87d240fbdf05c9e9cfd0367))

## [0.14.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.13.0...admin-v0.14.0) (2026-08-13)


### Features

* **management-api:** immutable frontend releases with deployment locks and durable Caddy bootstrap ([#890](https://github.com/zuohuadong/supacloud/issues/890)) ([b1a75f6](https://github.com/zuohuadong/supacloud/commit/b1a75f66b46db5ee9f651692aa9ce4fe00f794ef))

## [0.13.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.12.1...admin-v0.13.0) (2026-08-12)


### Features

* **admin:** add verified logical backup controls ([#885](https://github.com/zuohuadong/supacloud/issues/885)) ([14290c3](https://github.com/zuohuadong/supacloud/commit/14290c312250c4a6c58b6f7a36d5d43600beae6f))

## [0.12.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.12.0...admin-v0.12.1) (2026-08-12)


### Bug Fixes

* **admin:** fail closed on version probe errors ([#871](https://github.com/zuohuadong/supacloud/issues/871)) ([6f47f6e](https://github.com/zuohuadong/supacloud/commit/6f47f6eae1dc693fe9449b17c7def23993a4c534))

## [0.12.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.11.0...admin-v0.12.0) (2026-08-12)


### Features

* **runtime:** attest canonical activations ([#868](https://github.com/zuohuadong/supacloud/issues/868)) ([636433e](https://github.com/zuohuadong/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))

## [0.11.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.10.3...admin-v0.11.0) (2026-08-12)


### Features

* **admin:** add project service controls ([#804](https://github.com/zuohuadong/supacloud/issues/804)) ([913400b](https://github.com/zuohuadong/supacloud/commit/913400bb89fa72f937cc517f17d0b1f96403b4ef))
* **admin:** add verified physical backup receipts ([#820](https://github.com/zuohuadong/supacloud/issues/820)) ([7c99ace](https://github.com/zuohuadong/supacloud/commit/7c99ace90446881cca1903f62c0efdbbf2fbd2d1))
* **admin:** deliver project credentials securely ([#819](https://github.com/zuohuadong/supacloud/issues/819)) ([3307874](https://github.com/zuohuadong/supacloud/commit/33078744a42f49bf7e412ad3145f5374331d8756))
* **admin:** gate production writes by environment ([#825](https://github.com/zuohuadong/supacloud/issues/825)) ([49018d6](https://github.com/zuohuadong/supacloud/commit/49018d6e573984cc21251271a030bb23b6eddfd0))
* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* **admin:** add verified local upgrade transport ([#775](https://github.com/zuohuadong/supacloud/issues/775)) ([b4bfa99](https://github.com/zuohuadong/supacloud/commit/b4bfa99fa3fca2b4cb75057148c5f867d46bef47))
* **admin:** close SFTP channels after uploads ([#780](https://github.com/zuohuadong/supacloud/issues/780)) ([bf66e52](https://github.com/zuohuadong/supacloud/commit/bf66e52a2a2213b3225abcb5aa8f6d56e1d541cd))
* **admin:** execute verified upgrade shell safely ([#755](https://github.com/zuohuadong/supacloud/issues/755)) ([5986750](https://github.com/zuohuadong/supacloud/commit/5986750c1245da40d5c9324f942db3180e2871ad))
* **admin:** harden local upgrade reconciliation ([#778](https://github.com/zuohuadong/supacloud/issues/778)) ([2404912](https://github.com/zuohuadong/supacloud/commit/240491228fb63de8a9544153d6f9d1ae0d18e3f0))
* **admin:** harden local upgrade state checks ([#779](https://github.com/zuohuadong/supacloud/issues/779)) ([f57308d](https://github.com/zuohuadong/supacloud/commit/f57308d784a9c42731dce7167564b403068225e6))
* **admin:** make upgrade direct and signal safe ([#767](https://github.com/zuohuadong/supacloud/issues/767)) ([c1b6d87](https://github.com/zuohuadong/supacloud/commit/c1b6d871a8fbe73bdfc511341291f4bdd6506e6c))
* **admin:** make upgrade preflight awk portable ([#851](https://github.com/zuohuadong/supacloud/issues/851)) ([b7005f0](https://github.com/zuohuadong/supacloud/commit/b7005f0e0c7944ac6f98549251a305b537057c72))
* **admin:** preserve SSH diagnostic failures ([#757](https://github.com/zuohuadong/supacloud/issues/757)) ([6924913](https://github.com/zuohuadong/supacloud/commit/6924913ea9ae97f6b2f497a803ba27c953b605a5))
* **admin:** propagate CLI failure exit codes ([#802](https://github.com/zuohuadong/supacloud/issues/802)) ([43aae07](https://github.com/zuohuadong/supacloud/commit/43aae07058cdb3ff05447e89240bf0c0d43ab4a0))
* **admin:** reconcile remote upgrade timeout outcomes ([#857](https://github.com/zuohuadong/supacloud/issues/857)) ([fd0a203](https://github.com/zuohuadong/supacloud/commit/fd0a203bc5185ffb135e9bebfcb6d9ecd9b641f5))
* **admin:** support non-root local upgrade uploads ([#782](https://github.com/zuohuadong/supacloud/issues/782)) ([1445c87](https://github.com/zuohuadong/supacloud/commit/1445c87531d78d00b99ed4c0b70d4c44eaba9afd))
* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))
* **cli:** harden project read responses ([#861](https://github.com/zuohuadong/supacloud/issues/861)) ([923f145](https://github.com/zuohuadong/supacloud/commit/923f14587ed58b091704436abc66fc3197f5cf46))
* **upgrade:** bound stalled bootstrap transfers ([#770](https://github.com/zuohuadong/supacloud/issues/770)) ([e34a6e4](https://github.com/zuohuadong/supacloud/commit/e34a6e4a4f7762393de7f60a2f67da9984877a15))
* **upgrade:** harden offline verification lifecycle ([#785](https://github.com/zuohuadong/supacloud/issues/785)) ([6d52088](https://github.com/zuohuadong/supacloud/commit/6d5208803d1668d95747f0a4fb8efd9cd8e7f813))
* **upgrade:** pin Sigstore root for offline verification ([#789](https://github.com/zuohuadong/supacloud/issues/789)) ([4bb67ca](https://github.com/zuohuadong/supacloud/commit/4bb67caf318710d825ee7dd950bbd8a3be71db27))
* **upgrade:** use a JSONL attestation bundle ([#762](https://github.com/zuohuadong/supacloud/issues/762)) ([37c05f0](https://github.com/zuohuadong/supacloud/commit/37c05f0820f31722c0d7b19f4195df957ba03d85))
* **upgrade:** verify external runtime asset transactions ([#748](https://github.com/zuohuadong/supacloud/issues/748)) ([62156a9](https://github.com/zuohuadong/supacloud/commit/62156a90399094f4975d9ea5732a4d31209b9b6e))


### Miscellaneous Chores

* release main ([e55dbcb](https://github.com/zuohuadong/supacloud/commit/e55dbcb5df06cc3211b6ef89d153b0d10c591c1e))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([#629](https://github.com/zuohuadong/supacloud/issues/629)) ([c58c4a4](https://github.com/zuohuadong/supacloud/commit/c58c4a41a1c6719a5e17a0f2c8f7ce2cff9951af))
* release main ([#752](https://github.com/zuohuadong/supacloud/issues/752)) ([a08fb8b](https://github.com/zuohuadong/supacloud/commit/a08fb8bf52d2819a2e699b1c6da3fcb40f764864))
* release main ([#756](https://github.com/zuohuadong/supacloud/issues/756)) ([4e0294b](https://github.com/zuohuadong/supacloud/commit/4e0294bf9e0f2e5195302f6c09c74c43b3a2e69a))
* release main ([#759](https://github.com/zuohuadong/supacloud/issues/759)) ([2b25eb6](https://github.com/zuohuadong/supacloud/commit/2b25eb6193573bc5f4f79efff8cb2a735b531d01))
* release main ([#761](https://github.com/zuohuadong/supacloud/issues/761)) ([92b45ed](https://github.com/zuohuadong/supacloud/commit/92b45ed27a3e0af4a8dc35bf4dead9415fe1ef9f))
* release main ([#768](https://github.com/zuohuadong/supacloud/issues/768)) ([425a661](https://github.com/zuohuadong/supacloud/commit/425a661394e49f54efe5a02b0573a4f6c8d24bf9))
* release main ([#777](https://github.com/zuohuadong/supacloud/issues/777)) ([c7f8599](https://github.com/zuohuadong/supacloud/commit/c7f859984f9982214058a1dbee3f025cd47cba49))
* release main ([#781](https://github.com/zuohuadong/supacloud/issues/781)) ([5d22567](https://github.com/zuohuadong/supacloud/commit/5d22567ebcc2bebe7fa056238d637e0b01de0318))
* release main ([#783](https://github.com/zuohuadong/supacloud/issues/783)) ([f3c2cd4](https://github.com/zuohuadong/supacloud/commit/f3c2cd467f8d2e0a2715f02b7cf78355959188f5))
* release main ([#786](https://github.com/zuohuadong/supacloud/issues/786)) ([6ef3273](https://github.com/zuohuadong/supacloud/commit/6ef3273061655fa2ab1c39c6b44eac6b11bacf08))
* release main ([#791](https://github.com/zuohuadong/supacloud/issues/791)) ([f152d93](https://github.com/zuohuadong/supacloud/commit/f152d934a6285d3c255461d9d7cd2256d333c386))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#801](https://github.com/zuohuadong/supacloud/issues/801)) ([d88ef58](https://github.com/zuohuadong/supacloud/commit/d88ef587c283b40e7290fbbb47e3495fdd1c16c0))
* release main ([#805](https://github.com/zuohuadong/supacloud/issues/805)) ([f644737](https://github.com/zuohuadong/supacloud/commit/f6447373bc961c55599774dbbdf20a3765ec23fa))
* release main ([#810](https://github.com/zuohuadong/supacloud/issues/810)) ([1141c9f](https://github.com/zuohuadong/supacloud/commit/1141c9f2f280404750309e89eb921b81529a1047))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#852](https://github.com/zuohuadong/supacloud/issues/852)) ([4eb230c](https://github.com/zuohuadong/supacloud/commit/4eb230c079da83a936656ef068b29dfa8837eadd))
* release main ([#858](https://github.com/zuohuadong/supacloud/issues/858)) ([7cd1d59](https://github.com/zuohuadong/supacloud/commit/7cd1d59a743a01d385020cdbec6b6af41534a276))
* release main ([#862](https://github.com/zuohuadong/supacloud/issues/862)) ([8b745af](https://github.com/zuohuadong/supacloud/commit/8b745af77c4d36d49bec57e4b13f57cf65e6a795))

## [0.10.3](https://github.com/zuohuadong/supacloud/compare/admin-v0.10.2...admin-v0.10.3) (2026-08-12)


### Bug Fixes

* **cli:** harden project read responses ([#861](https://github.com/zuohuadong/supacloud/issues/861)) ([923f145](https://github.com/zuohuadong/supacloud/commit/923f14587ed58b091704436abc66fc3197f5cf46))

## [0.10.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.10.1...admin-v0.10.2) (2026-08-11)


### Bug Fixes

* **admin:** reconcile remote upgrade timeout outcomes ([#857](https://github.com/zuohuadong/supacloud/issues/857)) ([fd0a203](https://github.com/zuohuadong/supacloud/commit/fd0a203bc5185ffb135e9bebfcb6d9ecd9b641f5))

## [0.10.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.10.0...admin-v0.10.1) (2026-08-11)


### Bug Fixes

* **admin:** make upgrade preflight awk portable ([#851](https://github.com/zuohuadong/supacloud/issues/851)) ([b7005f0](https://github.com/zuohuadong/supacloud/commit/b7005f0e0c7944ac6f98549251a305b537057c72))

## [0.10.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.9.0...admin-v0.10.0) (2026-08-11)


### Features

* **admin:** add verified physical backup receipts ([#820](https://github.com/zuohuadong/supacloud/issues/820)) ([7c99ace](https://github.com/zuohuadong/supacloud/commit/7c99ace90446881cca1903f62c0efdbbf2fbd2d1))
* **admin:** deliver project credentials securely ([#819](https://github.com/zuohuadong/supacloud/issues/819)) ([3307874](https://github.com/zuohuadong/supacloud/commit/33078744a42f49bf7e412ad3145f5374331d8756))
* **admin:** gate production writes by environment ([#825](https://github.com/zuohuadong/supacloud/issues/825)) ([49018d6](https://github.com/zuohuadong/supacloud/commit/49018d6e573984cc21251271a030bb23b6eddfd0))

## [0.9.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.8.2...admin-v0.9.0) (2026-08-11)


### Features

* **admin:** add project service controls ([#804](https://github.com/zuohuadong/supacloud/issues/804)) ([913400b](https://github.com/zuohuadong/supacloud/commit/913400bb89fa72f937cc517f17d0b1f96403b4ef))

## [0.8.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.8.1...admin-v0.8.2) (2026-08-11)


### Bug Fixes

* **admin:** propagate CLI failure exit codes ([#802](https://github.com/zuohuadong/supacloud/issues/802)) ([43aae07](https://github.com/zuohuadong/supacloud/commit/43aae07058cdb3ff05447e89240bf0c0d43ab4a0))

## [0.8.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.8.0...admin-v0.8.1) (2026-08-10)


### Bug Fixes

* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))

## [0.8.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.12...admin-v0.8.0) (2026-08-10)


### Features

* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))

## [0.7.12](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.11...admin-v0.7.12) (2026-08-10)


### Bug Fixes

* **upgrade:** pin Sigstore root for offline verification ([#789](https://github.com/zuohuadong/supacloud/issues/789)) ([4bb67ca](https://github.com/zuohuadong/supacloud/commit/4bb67caf318710d825ee7dd950bbd8a3be71db27))

## [0.7.11](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.10...admin-v0.7.11) (2026-08-10)


### Bug Fixes

* **upgrade:** harden offline verification lifecycle ([#785](https://github.com/zuohuadong/supacloud/issues/785)) ([6d52088](https://github.com/zuohuadong/supacloud/commit/6d5208803d1668d95747f0a4fb8efd9cd8e7f813))

## [0.7.10](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.9...admin-v0.7.10) (2026-08-10)


### Bug Fixes

* **admin:** support non-root local upgrade uploads ([#782](https://github.com/zuohuadong/supacloud/issues/782)) ([1445c87](https://github.com/zuohuadong/supacloud/commit/1445c87531d78d00b99ed4c0b70d4c44eaba9afd))

## [0.7.9](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.8...admin-v0.7.9) (2026-08-10)


### Bug Fixes

* **admin:** close SFTP channels after uploads ([#780](https://github.com/zuohuadong/supacloud/issues/780)) ([bf66e52](https://github.com/zuohuadong/supacloud/commit/bf66e52a2a2213b3225abcb5aa8f6d56e1d541cd))
* **admin:** harden local upgrade state checks ([#779](https://github.com/zuohuadong/supacloud/issues/779)) ([f57308d](https://github.com/zuohuadong/supacloud/commit/f57308d784a9c42731dce7167564b403068225e6))

## [0.7.8](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.7...admin-v0.7.8) (2026-08-10)


### Bug Fixes

* **admin:** add verified local upgrade transport ([#775](https://github.com/zuohuadong/supacloud/issues/775)) ([b4bfa99](https://github.com/zuohuadong/supacloud/commit/b4bfa99fa3fca2b4cb75057148c5f867d46bef47))
* **admin:** harden local upgrade reconciliation ([#778](https://github.com/zuohuadong/supacloud/issues/778)) ([2404912](https://github.com/zuohuadong/supacloud/commit/240491228fb63de8a9544153d6f9d1ae0d18e3f0))

## [0.7.7](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.6...admin-v0.7.7) (2026-08-10)


### Bug Fixes

* **upgrade:** bound stalled bootstrap transfers ([#770](https://github.com/zuohuadong/supacloud/issues/770)) ([e34a6e4](https://github.com/zuohuadong/supacloud/commit/e34a6e4a4f7762393de7f60a2f67da9984877a15))

## [0.7.6](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.5...admin-v0.7.6) (2026-08-10)


### Bug Fixes

* **admin:** make upgrade direct and signal safe ([#767](https://github.com/zuohuadong/supacloud/issues/767)) ([c1b6d87](https://github.com/zuohuadong/supacloud/commit/c1b6d871a8fbe73bdfc511341291f4bdd6506e6c))

## [0.7.5](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.4...admin-v0.7.5) (2026-08-10)


### Bug Fixes

* **upgrade:** use a JSONL attestation bundle ([#762](https://github.com/zuohuadong/supacloud/issues/762)) ([37c05f0](https://github.com/zuohuadong/supacloud/commit/37c05f0820f31722c0d7b19f4195df957ba03d85))

## [0.7.4](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.3...admin-v0.7.4) (2026-08-10)


### Bug Fixes

* **admin:** preserve SSH diagnostic failures ([#757](https://github.com/zuohuadong/supacloud/issues/757)) ([6924913](https://github.com/zuohuadong/supacloud/commit/6924913ea9ae97f6b2f497a803ba27c953b605a5))

## [0.7.3](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.2...admin-v0.7.3) (2026-08-10)


### Bug Fixes

* **admin:** execute verified upgrade shell safely ([#755](https://github.com/zuohuadong/supacloud/issues/755)) ([5986750](https://github.com/zuohuadong/supacloud/commit/5986750c1245da40d5c9324f942db3180e2871ad))

## [0.7.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.1...admin-v0.7.2) (2026-08-10)


### Bug Fixes

* **upgrade:** verify external runtime asset transactions ([#748](https://github.com/zuohuadong/supacloud/issues/748)) ([62156a9](https://github.com/zuohuadong/supacloud/commit/62156a90399094f4975d9ea5732a4d31209b9b6e))

## [0.7.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.7.0...admin-v0.7.1) (2026-08-02)


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))

## [0.7.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.6.0...admin-v0.7.0) (2026-07-29)


### Features

* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))

## [0.6.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.5.0...admin-v0.6.0) (2026-07-19)


### Features

* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))

## [0.5.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.4.0...admin-v0.5.0) (2026-07-18)


### Features

* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))

## [0.4.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.3.2...admin-v0.4.0) (2026-07-17)


### Features

* **gateway:** support protocol-scoped redirects ([62d02b7](https://github.com/zuohuadong/supacloud/commit/62d02b7eea7eb182462db7a36a3424f379923d87))
* **gateway:** support protocol-scoped redirects ([8a81652](https://github.com/zuohuadong/supacloud/commit/8a81652d463fea3b5265b44de0e74970c4604e27))


### Bug Fixes

* **gateway:** harden redirect route updates ([278c177](https://github.com/zuohuadong/supacloud/commit/278c1776742ed4530bdab0c8c234b2e59cea34b6))

## [0.3.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.3.1...admin-v0.3.2) (2026-07-15)


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## [0.3.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.3.0...admin-v0.3.1) (2026-07-11)


### Miscellaneous Chores

* **deps-dev:** bump typescript from 6.0.3 to 7.0.2 in /packages/admin ([#414](https://github.com/zuohuadong/supacloud/issues/414)) ([3a235eb](https://github.com/zuohuadong/supacloud/commit/3a235eb8e04c8306719d24aec89d6c8eac69ce8f))

## [0.3.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.2.0...admin-v0.3.0) (2026-07-11)


### Features

* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))

## [0.2.0](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.12...admin-v0.2.0) (2026-06-23)


### Features

* **cli:** add gateway/caddy config tools to cli and admin ([4f5df4f](https://github.com/zuohuadong/supacloud/commit/4f5df4f2ea3f3aca94f95fe47ebc72bc9821e20f))

## [0.1.12](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.11...admin-v0.1.12) (2026-06-03)


### Miscellaneous Chores

* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.1.11](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.10...admin-v0.1.11) (2026-05-29)


### Miscellaneous Chores

* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))

## [0.1.10](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.9...admin-v0.1.10) (2026-05-16)


### Bug Fixes

* **ci:** normalize release changelog headings ([63f3f4d](https://github.com/zuohuadong/supacloud/commit/63f3f4d37c951f7493cada1cd09e37dfa7eb19ca))
* **ci:** use ascii release notes sections ([2fde822](https://github.com/zuohuadong/supacloud/commit/2fde8225e9a01077e09308c88dd982e81368c90e))
* **cli:** infer management URL from project API domains ([3ec0087](https://github.com/zuohuadong/supacloud/commit/3ec008799ecf259643141d8c24620b638d21be12))
* **installer:** derive studio domain from API host ([20acff7](https://github.com/zuohuadong/supacloud/commit/20acff72f543dd84a0082fe68640a605f5a5a1c0))
* **install:** skip legacy supabase compose stack ([4d9ab5b](https://github.com/zuohuadong/supacloud/commit/4d9ab5b3098e99f6829bc930cf71b16ec539bdae))
* make production upgrades binary-first ([6d8e401](https://github.com/zuohuadong/supacloud/commit/6d8e40131b88bd6f3a19f8b6c0f6f422dbc20875))
* support github proxies for binary upgrades ([254cb47](https://github.com/zuohuadong/supacloud/commit/254cb474bcd8ac98da7dccc67fce8829c0cca30e))


### Elegance & Refactoring

* remove legacy sql result alias ([3b14b89](https://github.com/zuohuadong/supacloud/commit/3b14b894dfb6cdd03304fbec0a5060439e52d3db))


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/admin ([#83](https://github.com/zuohuadong/supacloud/issues/83)) ([a20d827](https://github.com/zuohuadong/supacloud/commit/a20d8271ebca6b6e7d0bf3b973b09c6616eb6619))
* release main ([c36b94e](https://github.com/zuohuadong/supacloud/commit/c36b94e213199b32cfb1d1ce0bb97ad579512b81))
* release main ([e7e6560](https://github.com/zuohuadong/supacloud/commit/e7e6560517e13baf3f72f5553bdb784c1b561d2e))
* release main ([b783711](https://github.com/zuohuadong/supacloud/commit/b783711ebf1aff4e3d244d5f67f126a461949db9))
* release main ([68c8362](https://github.com/zuohuadong/supacloud/commit/68c83624cba53efd1e2b1338304288336a86f98b))
* release main ([4c02b71](https://github.com/zuohuadong/supacloud/commit/4c02b7122fc26d4a43cb45576621b94e9073addc))
* release main ([cf795eb](https://github.com/zuohuadong/supacloud/commit/cf795eb4acc0de5e947c23cafe22ab93fe06ed0d))
* release main ([d79a138](https://github.com/zuohuadong/supacloud/commit/d79a1381e52e8231f8b0eeec9efc403e7ade68ce))
* release main ([939c0a4](https://github.com/zuohuadong/supacloud/commit/939c0a44d8d828831cc3b9da26f0d4a538536b72))
* release main ([77cbf82](https://github.com/zuohuadong/supacloud/commit/77cbf824d2120f59af592ce44300f587c2657913))
* release main ([03a4bfa](https://github.com/zuohuadong/supacloud/commit/03a4bfa21a066aa0ce52b1c14e4cf5daa7f3057d))
* release main ([d2757c8](https://github.com/zuohuadong/supacloud/commit/d2757c800d0f8116bd484e307adf8390e2aba9da))
* release main ([eb82b4d](https://github.com/zuohuadong/supacloud/commit/eb82b4dc38dc4e00401a259030b007ce3d986272))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([3c98a4c](https://github.com/zuohuadong/supacloud/commit/3c98a4c9353f5d53ad1517e4e56a779cece4aded))
* release main ([#114](https://github.com/zuohuadong/supacloud/issues/114)) ([02b89e6](https://github.com/zuohuadong/supacloud/commit/02b89e6d9d1ff7ac85148342415d3f6ae9277fd8))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([6e10ff2](https://github.com/zuohuadong/supacloud/commit/6e10ff2d2c15077b2cdf87c161f5285e4d1240c2))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([2e4376a](https://github.com/zuohuadong/supacloud/commit/2e4376a43affe224eb83c3d2c0f7761eb5fb204a))

## [0.1.9](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.8...admin-v0.1.9) (2026-05-15)


### Bug Fixes

* **ci:** normalize release changelog headings ([a446d69](https://github.com/zuohuadong/supacloud/commit/a446d692c12257753da8603617c3313982a56f87))
* **ci:** use ascii release notes sections ([fc1e24c](https://github.com/zuohuadong/supacloud/commit/fc1e24cc6e549da308a9d312b918eefbc1e9b418))

## [0.1.8](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.7...admin-v0.1.8) (2026-05-15)


### Bug Fixes

* **cli:** infer management URL from project API domains ([c5eb874](https://github.com/zuohuadong/supacloud/commit/c5eb874ec4d108f9bb0a8bb530b35269de8cca41))
* **installer:** derive studio domain from API host ([00a0008](https://github.com/zuohuadong/supacloud/commit/00a0008b4cd492afa27f92ec05dfb9977c92a57e))
* **install:** skip legacy supabase compose stack ([d09d0b0](https://github.com/zuohuadong/supacloud/commit/d09d0b0654e204c74418ae97a8f360aaedc912c6))
* make production upgrades binary-first ([7fd392b](https://github.com/zuohuadong/supacloud/commit/7fd392be1760b41ef7a103dd76c411032202e8d9))
* support github proxies for binary upgrades ([2a65cdf](https://github.com/zuohuadong/supacloud/commit/2a65cdf241c3e5389a13437fd280991f81e2ca39))


### Elegance & Refactoring

* remove legacy sql result alias ([d9c85e3](https://github.com/zuohuadong/supacloud/commit/d9c85e3916de88bb38b86e943a63a903789379bd))


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/admin ([#83](https://github.com/zuohuadong/supacloud/issues/83)) ([ed0231e](https://github.com/zuohuadong/supacloud/commit/ed0231e9dc25b0b9fc61cfb627fd08741e8c8e42))
* release main ([7537614](https://github.com/zuohuadong/supacloud/commit/7537614cbe0428dc53c44d4e47129938f99d55a2))
* release main ([bbc5871](https://github.com/zuohuadong/supacloud/commit/bbc58717a7377d6200b272cba70a402ae4971e2e))
* release main ([9354c26](https://github.com/zuohuadong/supacloud/commit/9354c26bb259a9a1b89fdbdbf28a2b1b2c540af0))
* release main ([237cb3e](https://github.com/zuohuadong/supacloud/commit/237cb3ed1be202291f43653f533784a8c035e337))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([854f4ac](https://github.com/zuohuadong/supacloud/commit/854f4ac060bc11343bb45c52ad5ea4e6d3b4a11b))
* release main ([31b095c](https://github.com/zuohuadong/supacloud/commit/31b095c43748f28bc1422a077df320d95e543175))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([58492af](https://github.com/zuohuadong/supacloud/commit/58492afd48273e018bf0df202ab9d7e0a2ac4b79))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([11ff3e7](https://github.com/zuohuadong/supacloud/commit/11ff3e76eeb4f752e51ea3b0b8d6024196f6e99a))

## [0.1.7](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.6...admin-v0.1.7) (2026-05-08)


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/admin ([#83](https://github.com/zuohuadong/supacloud/issues/83)) ([5838201](https://github.com/zuohuadong/supacloud/commit/583820146b57be2cc1165a118b94f329c8a5aed3))

## [0.1.6](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.5...admin-v0.1.6) (2026-05-08)


### Bug Fixes

* **cli:** infer management URL from project API domains ([41de422](https://github.com/zuohuadong/supacloud/commit/41de422003627bedaae2056916dedad7d012ee54))

## [0.1.5](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.4...admin-v0.1.5) (2026-05-08)


### Bug Fixes

* **installer:** derive studio domain from API host ([4d94d49](https://github.com/zuohuadong/supacloud/commit/4d94d49f0e3615e7dfe420dea7cc72ba91fc41d9))

## [0.1.4](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.3...admin-v0.1.4) (2026-05-06)


### Bug Fixes

* **install:** skip legacy supabase compose stack ([4bcf1fa](https://github.com/zuohuadong/supacloud/commit/4bcf1faacc036ddf55aa17c5124ca87e2d8083fa))

## [0.1.3](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.2...admin-v0.1.3) (2026-04-27)


### Elegance & Refactoring

* remove legacy sql result alias ([3565c00](https://github.com/zuohuadong/supacloud/commit/3565c00f197a35e129785cce299ee48b9f91f7b8))

## [0.1.2](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.1...admin-v0.1.2) (2026-04-27)


### Bug Fixes

* make production upgrades binary-first ([08e9046](https://github.com/zuohuadong/supacloud/commit/08e9046aa2f91def72b2a8796aa1aeb719240f66))
* support github proxies for binary upgrades ([598269c](https://github.com/zuohuadong/supacloud/commit/598269c26e9a04ea1c7c5dd543c13206c58e5f9d))

## [0.1.1](https://github.com/zuohuadong/supacloud/compare/admin-v0.1.0...admin-v0.1.1) (2026-04-19)


### Miscellaneous Chores

* release main ([239aea7](https://github.com/zuohuadong/supacloud/commit/239aea7e22bae05cc3c7840bc6c0fd7b322a8862))
* release main ([8d020be](https://github.com/zuohuadong/supacloud/commit/8d020be4e8d374f0cf0498a97e4beb6a88e57fb0))
