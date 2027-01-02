# Changelog

## [0.53.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.53.0...delivery-v0.53.1) (2027-01-02)


### Bug Fixes

* **postrust:** direct PostgreSQL URI and realtime notify patch for subscriptions ([#3746](https://github.com/vibeunion/supacloud/issues/3746)) ([e5522e7](https://github.com/vibeunion/supacloud/commit/e5522e79dcaa71f495264ffb6bf13457ad75383b))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.52.0...delivery-v0.53.0) (2027-01-01)


### Features

* **auth,ops:** Zero-Fork FerrisKey v0.10.2 production closure, JWKS/Abyss sync & dual-DB DR / FerrisKey 多 Realm 生产就绪与双库灾备闭环 ([#3722](https://github.com/vibeunion/supacloud/issues/3722)) ([a19d8f3](https://github.com/vibeunion/supacloud/commit/a19d8f3e7d2e13f9cd29b0c1d6fca78492e03dbf))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.51.0...delivery-v0.52.0) (2027-01-01)


### Features

* **compiler,app,cli:** complete Metalama/Roslyn Waves 3-6, includeDerivedTypes, and offline MCP diagnostics ([#3723](https://github.com/vibeunion/supacloud/issues/3723)) ([e90ca76](https://github.com/vibeunion/supacloud/commit/e90ca761987ce508a21ac9436211d4c45464e144))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.50.0...delivery-v0.51.0) (2026-12-31)


### Features

* **postrust:** upgrade runtime pin to v6.0.0 ([#3674](https://github.com/vibeunion/supacloud/issues/3674)) ([392f65a](https://github.com/vibeunion/supacloud/commit/392f65a53d5d112e398768c62b10299e2452dce2))


### Bug Fixes

* **gateway:** resolve custom domains across edge, data, auth, and realtime without project-ref header ([#3680](https://github.com/vibeunion/supacloud/issues/3680)) ([52e9c7c](https://github.com/vibeunion/supacloud/commit/52e9c7c77ca6606640e88a7e8f38928296267c80))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.49.0...delivery-v0.50.0) (2026-12-30)


### Features

* **postrust:** upgrade runtime pin to v5.1.0, retire upstreamed patches, and enable PGRST_OPENAPI_ROOT ([#3663](https://github.com/vibeunion/supacloud/issues/3663)) ([5aa0099](https://github.com/vibeunion/supacloud/commit/5aa009920e6677dd29983fdfb14fde6f9cc991ce))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.48.1...delivery-v0.49.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.48.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.48.0...delivery-v0.48.1) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.47.2...delivery-v0.48.0) (2026-12-28)


### Features

* **crates,packages,scripts:** converge Rust-TS boundaries, AST zero-eval scanner, and edge/CLI bridges ([#3614](https://github.com/vibeunion/supacloud/issues/3614)) ([6a62459](https://github.com/vibeunion/supacloud/commit/6a62459f3048d07afc43c6845871adc8b2645ab1))

## [0.47.2](https://github.com/vibeunion/supacloud/compare/delivery-v0.47.1...delivery-v0.47.2) (2026-12-27)


### Elegance & Refactoring

* **rust,cli,contracts,compiler,opsd:** converge Rust-TS boundaries, CLI routing, and golden contract vectors ([#3606](https://github.com/vibeunion/supacloud/issues/3606)) ([012e5dc](https://github.com/vibeunion/supacloud/commit/012e5dcb8e5d019ce4c4a35f1248ec31d4dd4f43))

## [0.47.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.47.0...delivery-v0.47.1) (2026-12-27)


### Elegance & Refactoring

* **worker-supervisor,edge-runtime,delivery,cli:** raise Edge min_compat_epoch to 2 and retire legacy-bun and epoch-1 compat_flags ([#3593](https://github.com/vibeunion/supacloud/issues/3593)) ([fbe5adc](https://github.com/vibeunion/supacloud/commit/fbe5adc90b4278ea65321dafe548976b7d9c37b2))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.46.3...delivery-v0.47.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **compiler,delivery,opsd:** static SQL row mappers, SC4108 AOT compat gate, Stage-2 PGO loop, and dynamic benchmark SVG scaling ([#3574](https://github.com/vibeunion/supacloud/issues/3574)) ([736f2d8](https://github.com/vibeunion/supacloud/commit/736f2d8e3a79e07c1a588a7135bd4febbb12e17e))


### Bug Fixes

* **delivery,cli,web-console,docs:** align release AOT capability and delivery_tier schemas with two-mode PublishAot ([#3576](https://github.com/vibeunion/supacloud/issues/3576)) ([082877b](https://github.com/vibeunion/supacloud/commit/082877b89a66e4543594a04e62d110374f99e8ee))
* preserve typed sidecars in compatible delivery ([#3578](https://github.com/vibeunion/supacloud/issues/3578)) ([a44cd19](https://github.com/vibeunion/supacloud/commit/a44cd1930a3341f99d2d66c7b72a5616dcab9160))


### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.46.3](https://github.com/vibeunion/supacloud/compare/delivery-v0.46.2...delivery-v0.46.3) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.46.2](https://github.com/vibeunion/supacloud/compare/delivery-v0.46.1...delivery-v0.46.2) (2026-12-25)


### Bug Fixes

* **compiler:** keep SC9001-SC9009 active during 0.100 release ([#3494](https://github.com/vibeunion/supacloud/issues/3494)) ([843ec02](https://github.com/vibeunion/supacloud/commit/843ec02aadc0bafa2e780ace3bc9ee03ae59dad8))

## [0.46.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.46.0...delivery-v0.46.1) (2026-12-25)


### Bug Fixes

* **delivery:** sort candle assets in release manifest allowlist ([#3492](https://github.com/vibeunion/supacloud/issues/3492)) ([0ab8967](https://github.com/vibeunion/supacloud/commit/0ab8967745a24f2c677c41510c2a24a335d7dfd7))


### Miscellaneous Chores

* release main ([#3487](https://github.com/vibeunion/supacloud/issues/3487)) ([cd31ea3](https://github.com/vibeunion/supacloud/commit/cd31ea3b47b30e1ba1719558d77e7e990f88e600))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.45.0...delivery-v0.46.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))
* **image:** replace ONNX with pure-Rust candle safetensors, static musl release, and split optional pdfium ([#3478](https://github.com/vibeunion/supacloud/issues/3478)) ([191a9de](https://github.com/vibeunion/supacloud/commit/191a9deb19fbcea2faaf6e349b7d8e15d4ac08c8))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.44.0...delivery-v0.45.0) (2026-12-24)


### Features

* **compiler,delivery:** complete Phase-6 Metalama convergence (controller/inherited divorce, SC4039 quickfix, LSP hover, contracts ratchet) ([#3469](https://github.com/vibeunion/supacloud/issues/3469)) ([cabe374](https://github.com/vibeunion/supacloud/commit/cabe3747573c8ff2fcf73d178e6442238f34de14))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.43.0...delivery-v0.44.0) (2026-12-24)


### Features

* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.42.0...delivery-v0.43.0) (2026-12-24)


### Features

* **compiler,app,delivery:** complete Metalama Phase 4 compile-time AOP & fabric convergence ([#3457](https://github.com/vibeunion/supacloud/issues/3457)) ([c98b9f8](https://github.com/vibeunion/supacloud/commit/c98b9f80feda050e872f5c761479bc04099cdcd0))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.41.0...delivery-v0.42.0) (2026-12-24)


### Features

* **compiler,delivery:** version-gated deprecation auto-retirement (SC9001-SC9005) & migration codemods ([#3432](https://github.com/vibeunion/supacloud/issues/3432)) ([c02d350](https://github.com/vibeunion/supacloud/commit/c02d350ca9c4e7214b733d09317c643491924a79))


### Bug Fixes

* **storage,tus,release:** close 8 production storage, TUS, glibc, and web-console release defects ([#3437](https://github.com/vibeunion/supacloud/issues/3437)) ([ccfca8d](https://github.com/vibeunion/supacloud/commit/ccfca8dddc7be1a6c4795f14426bb08119abd394))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.40.1...delivery-v0.41.0) (2026-12-24)


### Features

* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **compiler:** add aspect policies, provenance, and conflict quickfix ([#3425](https://github.com/vibeunion/supacloud/issues/3425)) ([c81f5cf](https://github.com/vibeunion/supacloud/commit/c81f5cfa18323c5a7f490cf7602de71b3ed98bbb))
* **control-bff,opsd,pingap-edge:** support native application runtime deployment and cutover ([#3414](https://github.com/vibeunion/supacloud/issues/3414)) ([0c01df7](https://github.com/vibeunion/supacloud/commit/0c01df742c55125e29641739e2cce4a1e8614b76))


### Bug Fixes

* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.40.0...delivery-v0.40.1) (2026-12-22)


### Bug Fixes

* **postrust:** default host installs to v3.5.0+supacloud.2 ([#3375](https://github.com/vibeunion/supacloud/issues/3375)) ([9799ece](https://github.com/vibeunion/supacloud/commit/9799ecee7bdbd2484999f0868f841c2e17d74c2a))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.39.0...delivery-v0.40.0) (2026-12-22)


### Features

* **app,compiler,data-gateway:** add @Sse/@Ndjson catalog AOT promotion, P0-P3 projections, SC4234-SC4236 ratchet & zero-alloc data kernels ([#3355](https://github.com/vibeunion/supacloud/issues/3355)) ([6e57615](https://github.com/vibeunion/supacloud/commit/6e5761568dac853e7a8c83225273ff0e7ca25081))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.38.0...delivery-v0.39.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.37.0...delivery-v0.38.0) (2026-12-21)


### Features

* **delivery,edge-runtime:** move release-manifest to @supacloud/delivery and add bundle-function CLI ([7ca02d5](https://github.com/vibeunion/supacloud/commit/7ca02d5ae139b9b8f899235490fd187cea3403b0))


### Bug Fixes

* **ci:** repair Rust control-plane workflows after management-api removal ([056ac00](https://github.com/vibeunion/supacloud/commit/056ac001557595d719d587cebb26760bf527abbe))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.36.1...delivery-v0.37.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-wave6:** retire 100% Python and remaining host/delivery TS into platformd & opsd ([#3286](https://github.com/vibeunion/supacloud/issues/3286)) ([1c655f4](https://github.com/vibeunion/supacloud/commit/1c655f44c39210e815f655dc7dddb8ccda84e6c3))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.36.0...delivery-v0.36.1) (2026-12-19)


### Miscellaneous Chores

* **runtime:** retire legacy Bun pgredis-runtime onto single-track Rust data-gateway ([#3276](https://github.com/vibeunion/supacloud/issues/3276)) ([3b708b9](https://github.com/vibeunion/supacloud/commit/3b708b9f81cb17f08b537451afde0a697d313b33))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.35.0...delivery-v0.36.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.34.1...delivery-v0.35.0) (2026-12-19)


### Features

* **management-api:** add Rust Release Saga control plane, data-gateway, and CI binary delivery ([#3257](https://github.com/vibeunion/supacloud/issues/3257)) ([ef6f306](https://github.com/vibeunion/supacloud/commit/ef6f3068508da35e77187b89da7e7b8dfd16e087))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.34.0...delivery-v0.34.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.33.1...delivery-v0.34.0) (2026-12-18)


### Features

* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))

## [0.33.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.33.0...delivery-v0.33.1) (2026-12-17)


### Bug Fixes

* **release:** publish offline bundles and document downloads ([#3190](https://github.com/vibeunion/supacloud/issues/3190)) ([f9751ac](https://github.com/vibeunion/supacloud/commit/f9751ac6c1bcbee6abafa692bf7d6c4dd68005a0))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.32.0...delivery-v0.33.0) (2026-12-17)


### Features

* **frontend:** add explicit immutable release retention and prune ([#3185](https://github.com/vibeunion/supacloud/issues/3185)) ([caca46f](https://github.com/vibeunion/supacloud/commit/caca46fbcfffce7c0bae0879efd6e10a020cfe00))
* **offline:** support external PostgreSQL mode and update SVAdmin UI ([#3181](https://github.com/vibeunion/supacloud/issues/3181)) ([ebf8538](https://github.com/vibeunion/supacloud/commit/ebf85389891090ba4f02df41010131ef744bc7d4))
* **platform,delivery:** upgrade Pigsty baseline to v4.7.0 and add offline air-gap delivery ([#3177](https://github.com/vibeunion/supacloud/issues/3177)) ([3c2153b](https://github.com/vibeunion/supacloud/commit/3c2153b2fbdcbf6c42c447974e84993e22c6468a))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))


### Bug Fixes

* **offline:** close air-gap delivery review gaps ([#3182](https://github.com/vibeunion/supacloud/issues/3182)) ([8663b59](https://github.com/vibeunion/supacloud/commit/8663b59dd49e79324d4047b6444108e6901fd150))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.31.0...delivery-v0.32.0) (2026-12-13)


### Features

* **deploy,edge,postrust:** Slice 3 per-file asset upload, noisy-neighbor p95 SLO, and Postrust .2 sqlx 0.9.1 script ([#3118](https://github.com/vibeunion/supacloud/issues/3118)) ([54849fe](https://github.com/vibeunion/supacloud/commit/54849febbcda4fc94156265034d94f93e708b982))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.30.1...delivery-v0.31.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.30.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.30.0...delivery-v0.30.1) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.29.0...delivery-v0.30.0) (2026-11-20)


### Features

* **compiler:** bind model commands directly to Functions ([#2748](https://github.com/vibeunion/supacloud/issues/2748)) ([b025da6](https://github.com/vibeunion/supacloud/commit/b025da66ce026b0baa85cb351ec8a1ddba3253a7))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.28.0...delivery-v0.29.0) (2026-11-20)


### Features

* **app:** configure activation startup readiness timeout ([#2698](https://github.com/vibeunion/supacloud/issues/2698)) ([d54aee8](https://github.com/vibeunion/supacloud/commit/d54aee8be108d5e9ad8324653e26bd6717dc70bc))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.27.0...delivery-v0.28.0) (2026-11-11)


### Features

* **compiler:** automate delivery database injection ([#2589](https://github.com/vibeunion/supacloud/issues/2589)) ([1fd1a25](https://github.com/vibeunion/supacloud/commit/1fd1a250ff96d115b7d83864dd602fc379c6da6d))


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.26.0...delivery-v0.27.0) (2026-11-10)


### Features

* **delivery:** add single-node deployment state contract ([#2536](https://github.com/vibeunion/supacloud/issues/2536)) ([e56656a](https://github.com/vibeunion/supacloud/commit/e56656a1e02b12c8b096966f6ff4342e46a56d90))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.25.0...delivery-v0.26.0) (2026-11-07)


### Features

* **worker:** support horizontal queue scaling ([#2488](https://github.com/vibeunion/supacloud/issues/2488)) ([4aaa04e](https://github.com/vibeunion/supacloud/commit/4aaa04e0f65ca586e6f7db673fc861366b382614))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.24.0...delivery-v0.25.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))

### Features

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.23.1...delivery-v0.24.0) (2026-11-01)


### Features

* **preview:** reclaim isolated pull request environments ([#2324](https://github.com/vibeunion/supacloud/issues/2324)) ([04f57d3](https://github.com/vibeunion/supacloud/commit/04f57d321def83e7cce60eb02657ae1751120f0a))

## [0.23.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.23.0...delivery-v0.23.1) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.22.0...delivery-v0.23.0) (2026-10-28)


### Features

* **release:** add application release contract plan ([#2285](https://github.com/vibeunion/supacloud/issues/2285)) ([3f339be](https://github.com/vibeunion/supacloud/commit/3f339be6b9d995235f0931c661b9851d052d33a7))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.21.1...delivery-v0.22.0) (2026-10-27)


### Features

* **compiler:** build module-owned Function targets ([#2271](https://github.com/vibeunion/supacloud/issues/2271)) ([2baa6cd](https://github.com/vibeunion/supacloud/commit/2baa6cd3b900059ff5e4211abeee4be54b06eae1))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.21.0...delivery-v0.21.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.20.0...delivery-v0.21.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.19.4...delivery-v0.20.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))


### Bug Fixes

* **delivery:** align release upload limits at 500 MiB ([#2075](https://github.com/vibeunion/supacloud/issues/2075)) ([14f25d4](https://github.com/vibeunion/supacloud/commit/14f25d4aee7cb41118f6849ca0a36373b3e14bcf))

## [0.19.4](https://github.com/vibeunion/supacloud/compare/delivery-v0.19.3...delivery-v0.19.4) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.19.3](https://github.com/vibeunion/supacloud/compare/delivery-v0.19.2...delivery-v0.19.3) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.19.2](https://github.com/vibeunion/supacloud/compare/delivery-v0.19.1...delivery-v0.19.2) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.19.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.19.0...delivery-v0.19.1) (2026-10-17)


### Bug Fixes

* preserve failure severity in customer summaries ([#2016](https://github.com/vibeunion/supacloud/issues/2016)) ([acfe760](https://github.com/vibeunion/supacloud/commit/acfe760d04173e95c0f24d056e464334b59e942a))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.18.1...delivery-v0.19.0) (2026-10-16)


### Features

* connect scoped AI workflows, reference clients and deployment evidence ([#1950](https://github.com/vibeunion/supacloud/issues/1950)) ([aa1737a](https://github.com/vibeunion/supacloud/commit/aa1737a68ce7c4429e432c9526be579f6888a9dd))

## [0.18.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.18.0...delivery-v0.18.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.17.0...delivery-v0.18.0) (2026-10-14)


### Features

* **stability:** add Example delivery and acceptance governance ([#1915](https://github.com/vibeunion/supacloud/issues/1915)) ([f70b607](https://github.com/vibeunion/supacloud/commit/f70b6079234d849d5059dd5a879d22b895022987))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.16.0...delivery-v0.17.0) (2026-10-14)


### Features

* **delivery:** declare Edge Function targets in the delivery plan ([#1893](https://github.com/vibeunion/supacloud/issues/1893)) ([1312281](https://github.com/vibeunion/supacloud/commit/131228138edd0d2a4484eea82a80257a88eaf795))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.15.1...delivery-v0.16.0) (2026-10-12)


### Features

* **deploy:** unify frontend upload with project deployment ([#1862](https://github.com/vibeunion/supacloud/issues/1862)) ([b022c72](https://github.com/vibeunion/supacloud/commit/b022c72331d47d2ab69ebc86fa6450fc9dcd1a37))

## [0.15.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.15.0...delivery-v0.15.1) (2026-10-12)


### Bug Fixes

* validate deployment receipts and prevent silent Web-only fallback ([#1854](https://github.com/vibeunion/supacloud/issues/1854)) ([8138707](https://github.com/vibeunion/supacloud/commit/813870786a845cee9a726f9dda2b6c889c8e8cdd))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.14.1...delivery-v0.15.0) (2026-10-12)


### Features

* unify application backend and web deployment ([#1828](https://github.com/vibeunion/supacloud/issues/1828)) ([119fb30](https://github.com/vibeunion/supacloud/commit/119fb30381ee5636a936262319b1e50f19de994b))

## [0.14.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.14.0...delivery-v0.14.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.13.0...delivery-v0.14.0) (2026-10-11)


### Features

* **app:** orchestrate application releases on platform ([#1808](https://github.com/vibeunion/supacloud/issues/1808)) ([6488889](https://github.com/vibeunion/supacloud/commit/64888896e4a26ecffb5888c26ae18f47804e60e8))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.12.0...delivery-v0.13.0) (2026-10-11)


### Features

* **app:** make preview lifecycle resumable and verifiable ([#1786](https://github.com/vibeunion/supacloud/issues/1786)) ([cfd2782](https://github.com/vibeunion/supacloud/commit/cfd2782809fcc6055fe2f4a7c98857c3de204a12))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.11.0...delivery-v0.12.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))

### Features

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.10.0...delivery-v0.11.0) (2026-10-11)


### Features

* **app:** add verified read-only environment promotion plans ([#1785](https://github.com/vibeunion/supacloud/issues/1785)) ([454b86f](https://github.com/vibeunion/supacloud/commit/454b86fc5f7d7f01b90c801c1f0f1eaa1a53fb03))
* **app:** transfer verified releases across environment projects ([#1784](https://github.com/vibeunion/supacloud/issues/1784)) ([b45db88](https://github.com/vibeunion/supacloud/commit/b45db8810bf184d564b375b299d14407bc686e2a))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.9.0...delivery-v0.10.0) (2026-10-11)


### Features

* **applications:** verified read-only deploy plan and no-op observation ([#1778](https://github.com/vibeunion/supacloud/issues/1778)) ([8d8098d](https://github.com/vibeunion/supacloud/commit/8d8098d2ae809c53da1f937d6c10139cbb153ae4))
* **delivery:** inspect verified application activation history ([#1781](https://github.com/vibeunion/supacloud/issues/1781)) ([46e1ba4](https://github.com/vibeunion/supacloud/commit/46e1ba437bd6a2821d35fb69b1bd945df45e5f26))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.8.0...delivery-v0.9.0) (2026-10-11)


### Features

* **applications:** journal-selected application rollback ([#1776](https://github.com/vibeunion/supacloud/issues/1776)) ([68a191c](https://github.com/vibeunion/supacloud/commit/68a191c73d9f5437303885a2f95ba33109d12bc5))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.7.0...delivery-v0.8.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.6.0...delivery-v0.7.0) (2026-10-04)


### Features

* establish single-node delivery baseline ([#1632](https://github.com/vibeunion/supacloud/issues/1632)) ([926de6c](https://github.com/vibeunion/supacloud/commit/926de6c6c72940f7c03e046908ef446c54d37621))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.5.0...delivery-v0.6.0) (2026-10-04)


### Features

* **worker:** add bounded runtime recipes and native adapter ([#1618](https://github.com/vibeunion/supacloud/issues/1618)) ([335354c](https://github.com/vibeunion/supacloud/commit/335354c988e63f7c58ff79d7210a9af20814e911))


### Bug Fixes

* **worker:** enforce safe retirement and admission grants ([6ac69dc](https://github.com/vibeunion/supacloud/commit/6ac69dcb3381c47a5f91737b958f3a730f4304f9))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.4.0...delivery-v0.5.0) (2026-10-04)


### Features

* **worker:** bounded execution groups and admission controls ([#1616](https://github.com/vibeunion/supacloud/issues/1616)) ([8d870ea](https://github.com/vibeunion/supacloud/commit/8d870eabfce9bedce75d42151f5085bcef19b4c1))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.3.0...delivery-v0.4.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.2.1...delivery-v0.3.0) (2026-09-30)


### Features

* **management-api:** Developer MCP reads application development context (P1-4) ([#1519](https://github.com/vibeunion/supacloud/issues/1519)) ([7d7f0e9](https://github.com/vibeunion/supacloud/commit/7d7f0e9d1d3263614fb1104c3168521e21b69832))

## [0.2.1](https://github.com/vibeunion/supacloud/compare/delivery-v0.2.0...delivery-v0.2.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/delivery-v0.1.0...delivery-v0.2.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))
