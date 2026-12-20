# Changelog

## [0.170.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.169.1...management-api-v0.170.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-wave5:** storage security, notification batch, RRF fusion and OpenXML template kernels ([#3287](https://github.com/vibeunion/supacloud/issues/3287)) ([813d114](https://github.com/vibeunion/supacloud/commit/813d1145704825a5c4c83da5c499ba098879d828))
* **rust-wave6:** retire 100% Python and remaining host/delivery TS into platformd & opsd ([#3286](https://github.com/vibeunion/supacloud/issues/3286)) ([1c655f4](https://github.com/vibeunion/supacloud/commit/1c655f44c39210e815f655dc7dddb8ccda84e6c3))
* **rust-waves7-11:** complete host/attestation/upgrade/data-plane Rust migrations and retire 55 TS files ([#3291](https://github.com/vibeunion/supacloud/issues/3291)) ([6f28e62](https://github.com/vibeunion/supacloud/commit/6f28e62d5d4e9e20ec55d832cb68ae5ed46a5d91))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.169.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.169.0...management-api-v0.169.1) (2026-12-19)


### Miscellaneous Chores

* **runtime:** retire legacy Bun pgredis-runtime onto single-track Rust data-gateway ([#3276](https://github.com/vibeunion/supacloud/issues/3276)) ([3b708b9](https://github.com/vibeunion/supacloud/commit/3b708b9f81cb17f08b537451afde0a697d313b33))

## [0.169.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.168.1...management-api-v0.169.0) (2026-12-19)


### Features

* **rust:** land single-track Rust workspace, CRDT persistence, Pingap edge gateway, and legacy TS cleanup ([#3267](https://github.com/vibeunion/supacloud/issues/3267)) ([6e713b1](https://github.com/vibeunion/supacloud/commit/6e713b1d0f013f38efbbb5e861556c6fba0eb23d))


### Performance Improvements

* **management-api,supacloud-lite:** isolate tenant Bun.build env and precompile TypeBox checks ([#3269](https://github.com/vibeunion/supacloud/issues/3269)) ([f2d97d2](https://github.com/vibeunion/supacloud/commit/f2d97d20c54650f369491cdad209172f04b92837))

## [0.168.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.168.0...management-api-v0.168.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.168.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.167.0...management-api-v0.168.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.167.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.166.0...management-api-v0.167.0) (2026-12-19)


### Features

* **rust-ops,management-api:** unify single-track Rust data-gateway default, opsd hooks, and installer delivery ([#3258](https://github.com/vibeunion/supacloud/issues/3258)) ([73543cb](https://github.com/vibeunion/supacloud/commit/73543cbcce6671b63f168001c448d8513e34ed68))

## [0.166.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.165.2...management-api-v0.166.0) (2026-12-19)


### Features

* **management-api:** add Rust Release Saga control plane, data-gateway, and CI binary delivery ([#3257](https://github.com/vibeunion/supacloud/issues/3257)) ([ef6f306](https://github.com/vibeunion/supacloud/commit/ef6f3068508da35e77187b89da7e7b8dfd16e087))

## [0.165.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.165.1...management-api-v0.165.2) (2026-12-19)


### Bug Fixes

* **upgrade:** support Node admin local transport and safe success summary ([#3251](https://github.com/vibeunion/supacloud/issues/3251)) ([f5d7e80](https://github.com/vibeunion/supacloud/commit/f5d7e804b7b79eae8f29a37800a23c2f1049e56e))

## [0.165.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.165.0...management-api-v0.165.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.165.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.164.1...management-api-v0.165.0) (2026-12-18)


### Features

* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))

## [0.164.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.164.0...management-api-v0.164.1) (2026-12-18)


### Bug Fixes

* **realtime:** self-heal in-memory tenant registry and PG18 wal2json output_plugin_libraries ([#3212](https://github.com/vibeunion/supacloud/issues/3212)) ([dfb8147](https://github.com/vibeunion/supacloud/commit/dfb8147d49c00787b490b22627ed1f95ad5230a8))

## [0.164.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.163.0...management-api-v0.164.0) (2026-12-18)


### Features

* **postrust:** reconcile project runtime services and add runtime controls ([#3210](https://github.com/vibeunion/supacloud/issues/3210)) ([3b1ede1](https://github.com/vibeunion/supacloud/commit/3b1ede16683a10eeb455428d43cbd1ee6a6513cb))

## [0.163.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.162.0...management-api-v0.163.0) (2026-12-17)


### Features

* **image-gateway:** deepen imgproxy and Pro compatibility with gated ONNX ([#3203](https://github.com/vibeunion/supacloud/issues/3203)) ([fd6af83](https://github.com/vibeunion/supacloud/commit/fd6af83a9960eeb35360051bff0c4bca6050538f))

## [0.162.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.161.0...management-api-v0.162.0) (2026-12-17)


### Features

* **offline:** ship self-extracting .run bundles with embedded static unxz ([#3199](https://github.com/vibeunion/supacloud/issues/3199)) ([8fa8821](https://github.com/vibeunion/supacloud/commit/8fa88218e539b36c605bdd54bea9adca386850af))


### Bug Fixes

* **postrust,gateway:** preserve allocator tuning and return structured upstream errors ([#3195](https://github.com/vibeunion/supacloud/issues/3195)) ([8b1a3f8](https://github.com/vibeunion/supacloud/commit/8b1a3f85246269e0da21e7ee3398a9f854d877ad))

## [0.161.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.160.0...management-api-v0.161.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.160.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.159.0...management-api-v0.160.0) (2026-12-17)


### Features

* **frontend:** add explicit immutable release retention and prune ([#3185](https://github.com/vibeunion/supacloud/issues/3185)) ([caca46f](https://github.com/vibeunion/supacloud/commit/caca46fbcfffce7c0bae0879efd6e10a020cfe00))
* **offline:** support external PostgreSQL mode and update SVAdmin UI ([#3181](https://github.com/vibeunion/supacloud/issues/3181)) ([ebf8538](https://github.com/vibeunion/supacloud/commit/ebf85389891090ba4f02df41010131ef744bc7d4))
* **platform,delivery:** upgrade Pigsty baseline to v4.7.0 and add offline air-gap delivery ([#3177](https://github.com/vibeunion/supacloud/issues/3177)) ([3c2153b](https://github.com/vibeunion/supacloud/commit/3c2153b2fbdcbf6c42c447974e84993e22c6468a))


### Bug Fixes

* **frontend:** avoid full release verification during blob planning ([#3184](https://github.com/vibeunion/supacloud/issues/3184)) ([87bdd05](https://github.com/vibeunion/supacloud/commit/87bdd0500a4d0571eda7df278c0ca38b93cbd448))
* **offline:** close air-gap delivery review gaps ([#3182](https://github.com/vibeunion/supacloud/issues/3182)) ([8663b59](https://github.com/vibeunion/supacloud/commit/8663b59dd49e79324d4047b6444108e6901fd150))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.159.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.158.1...management-api-v0.159.0) (2026-12-16)


### Features

* add permission catalog manifest sync and soft validation ([#3167](https://github.com/vibeunion/supacloud/issues/3167)) ([ca7849c](https://github.com/vibeunion/supacloud/commit/ca7849ceff38827d5879fa225104149106290f38))
* **frontend:** support per-site response headers and cache rules for static hosting ([#3163](https://github.com/vibeunion/supacloud/issues/3163)) ([683f468](https://github.com/vibeunion/supacloud/commit/683f468922360033f98dcf64084012cfe6bbb4f9))

## [0.158.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.158.0...management-api-v0.158.1) (2026-12-14)


### Bug Fixes

* **ci:** align restore-drill fixture with PostgreSQL 19 ([#3133](https://github.com/vibeunion/supacloud/issues/3133)) ([0da3369](https://github.com/vibeunion/supacloud/commit/0da336985c4c9dc5a5af7a5ddea496cb2931ab49))
* **ci:** fix pgBackRest restore-drill EACCES on GHA inventory ([#3135](https://github.com/vibeunion/supacloud/issues/3135)) ([b194e7f](https://github.com/vibeunion/supacloud/commit/b194e7f27c66c7bbe456d9b4b3f01bc97e72fa83))

## [0.158.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.157.0...management-api-v0.158.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))

## [0.157.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.156.1...management-api-v0.157.0) (2026-12-13)


### Features

* **deploy,edge,postrust:** Slice 3 per-file asset upload, noisy-neighbor p95 SLO, and Postrust .2 sqlx 0.9.1 script ([#3118](https://github.com/vibeunion/supacloud/issues/3118)) ([54849fe](https://github.com/vibeunion/supacloud/commit/54849febbcda4fc94156265034d94f93e708b982))

## [0.156.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.156.0...management-api-v0.156.1) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.156.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.155.0...management-api-v0.156.0) (2026-12-11)


### Features

* **management-api:** classify scheduled run failures and alert on dead letters ([#3102](https://github.com/vibeunion/supacloud/issues/3102)) ([ad1eb01](https://github.com/vibeunion/supacloud/commit/ad1eb01cad511d498bf9b448896d0bae90016c1f))

## [0.155.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.154.1...management-api-v0.155.0) (2026-12-11)


### Features

* **scheduler:** align the schedule contract with mature job systems ([#3069](https://github.com/vibeunion/supacloud/issues/3069)) ([bb71d63](https://github.com/vibeunion/supacloud/commit/bb71d6341913aa0b12ccfd81c79155ae1bfdbc81))


### Bug Fixes

* **management-api:** decode legacy JSON-string egress policies and guard jsonb param bindings ([#3071](https://github.com/vibeunion/supacloud/issues/3071)) ([edd1ed5](https://github.com/vibeunion/supacloud/commit/edd1ed5b2c774b6851cb72707c5288c777af4ac6))
* **management-api:** redirect published frontend sites from HTTP to HTTPS ([#3065](https://github.com/vibeunion/supacloud/issues/3065)) ([89761dc](https://github.com/vibeunion/supacloud/commit/89761dcaff6981cf090942a5a555b06d8840b4c1))
* **management-api:** reject function releases that silently drop active members ([#3056](https://github.com/vibeunion/supacloud/issues/3056)) ([6c2d922](https://github.com/vibeunion/supacloud/commit/6c2d9220284bd59d1275151a1985bfd05c27f084))
* **scheduler:** give scheduled functions a real execution budget ([#3067](https://github.com/vibeunion/supacloud/issues/3067)) ([d3920a9](https://github.com/vibeunion/supacloud/commit/d3920a96b85ec3f912ef00b6ea0e41ccc8554037))

## [0.154.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.154.0...management-api-v0.154.1) (2026-12-10)


### Bug Fixes

* **management-api:** log application deployment task failures ([#3044](https://github.com/vibeunion/supacloud/issues/3044)) ([798481b](https://github.com/vibeunion/supacloud/commit/798481b597c146395d23c35b53e6eb79e1d48314))
* **postrust:** raise default POSTRUST_DB_POOL from 3 to 5 ([#3041](https://github.com/vibeunion/supacloud/issues/3041)) ([651976d](https://github.com/vibeunion/supacloud/commit/651976d7daf5098e61b6d60fd0f9b5f104ada711))

## [0.154.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.153.1...management-api-v0.154.0) (2026-12-10)


### Features

* **cli:** publish declared backend functions as one atomic release ([#3037](https://github.com/vibeunion/supacloud/issues/3037)) ([e569829](https://github.com/vibeunion/supacloud/commit/e5698291a9c988aa95c80d0d75685454871c34cb))

## [0.153.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.153.0...management-api-v0.153.1) (2026-12-10)


### Bug Fixes

* **management-api:** probe Postrust readiness, not just its root path ([#3030](https://github.com/vibeunion/supacloud/issues/3030)) ([68c2756](https://github.com/vibeunion/supacloud/commit/68c27560a0b09b579b67b27fae388f9c2e077269))

## [0.153.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.152.0...management-api-v0.153.0) (2026-12-10)


### Features

* **postrust:** move patch baseline to v3.5.0 ([#3028](https://github.com/vibeunion/supacloud/issues/3028)) ([172f843](https://github.com/vibeunion/supacloud/commit/172f843025ed6701dd728d1854e8e764542957fa))

## [0.152.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.151.1...management-api-v0.152.0) (2026-12-10)


### Features

* **storage:** add high-fidelity document preview ([#3021](https://github.com/vibeunion/supacloud/issues/3021)) ([d054061](https://github.com/vibeunion/supacloud/commit/d054061946fd3d784c65f85653c5182e4966dd75))

## [0.151.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.151.0...management-api-v0.151.1) (2026-12-09)


### Bug Fixes

* **sdk:** include bound transform params in scoped PDF/video meta signed URLs ([#3010](https://github.com/vibeunion/supacloud/issues/3010)) ([fc2780a](https://github.com/vibeunion/supacloud/commit/fc2780ad976c4e3bc5d9e22243fc812a7c760347))

## [0.151.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.150.1...management-api-v0.151.0) (2026-12-09)


### Features

* expand media transform suite, CLI/Admin auth UX, and npm publish error handling ([#3004](https://github.com/vibeunion/supacloud/issues/3004)) ([e88c0fb](https://github.com/vibeunion/supacloud/commit/e88c0fb4a7073b761f1c7f04a7c8f439f0458b42))

## [0.150.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.150.0...management-api-v0.150.1) (2026-12-09)


### Bug Fixes

* **ci:** avoid live DNS in AI unit test and wait for npm dependency tarballs ([#2998](https://github.com/vibeunion/supacloud/issues/2998)) ([fc1c7db](https://github.com/vibeunion/supacloud/commit/fc1c7dbf4895124dc2e0e116382f4e0e5b1a03ff))

## [0.150.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.149.0...management-api-v0.150.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))
* close the Realtime/PDF compatibility gaps and drop dead image surfaces ([#2993](https://github.com/vibeunion/supacloud/issues/2993)) ([e0ae6fa](https://github.com/vibeunion/supacloud/commit/e0ae6fa579613bdfe28d173f0b2fbfa6b7187a2d))
* **image:** implement hue rotation, modulate and PNG bit depth reduction ([#2994](https://github.com/vibeunion/supacloud/issues/2994)) ([d0ed47b](https://github.com/vibeunion/supacloud/commit/d0ed47b3bcf62754b4de362e10294a707e801dcc))
* **image:** S3 sources, video covers, golden pixel tests ([#2995](https://github.com/vibeunion/supacloud/issues/2995)) ([3cbeecb](https://github.com/vibeunion/supacloud/commit/3cbeecbf03acf0adada84106503484c7604a5977))
* **storage:** extend imgproxy compatibility across the transform surface ([#2991](https://github.com/vibeunion/supacloud/issues/2991)) ([ed6ae14](https://github.com/vibeunion/supacloud/commit/ed6ae1443cf18f2261d37f40065f6857dacac250))


### Bug Fixes

* bind agent sandbox workspaces and fail closed on upgrade restore ([#2987](https://github.com/vibeunion/supacloud/issues/2987)) ([d13ccee](https://github.com/vibeunion/supacloud/commit/d13ccee6646724bc7dd027b9b93914358391aeda))
* **image:** seek video sources and map media failures to 422 ([#2997](https://github.com/vibeunion/supacloud/issues/2997)) ([fccc030](https://github.com/vibeunion/supacloud/commit/fccc030980dbe8f6be94a6e2bfc27522dcfbcb14))
* **storage:** implement imgproxy-compatible image transform parameters ([#2990](https://github.com/vibeunion/supacloud/issues/2990)) ([5ae8fb4](https://github.com/vibeunion/supacloud/commit/5ae8fb435400b0efd0d3208fb568684eaba47380))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.149.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.148.0...management-api-v0.149.0) (2026-12-06)


### Features

* **postgres:** upgrade container images and Lite native engine to PostgreSQL 19 ([#2979](https://github.com/vibeunion/supacloud/issues/2979)) ([dbdf4ba](https://github.com/vibeunion/supacloud/commit/dbdf4ba176aae5c10fbd816ad290f2dc4dea70f8))

## [0.148.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.147.0...management-api-v0.148.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))


### Miscellaneous Chores

* **deps:** bump caddy from `f9beaa5` to `cda07fe` in /docker/dev ([#2967](https://github.com/vibeunion/supacloud/issues/2967)) ([c09cdd2](https://github.com/vibeunion/supacloud/commit/c09cdd2ed6516f9016c9c51f7d762eb1e4339a0b))

## [0.147.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.6...management-api-v0.147.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.146.6](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.5...management-api-v0.146.6) (2026-12-06)


### Miscellaneous Chores

* **deps:** pin GoTrue v2.199.0 across runtime surfaces ([#2957](https://github.com/vibeunion/supacloud/issues/2957)) ([9ba9b07](https://github.com/vibeunion/supacloud/commit/9ba9b07d1086a2c00d5cff9a4c9473e403e111b0))

## [0.146.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.4...management-api-v0.146.5) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.146.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.3...management-api-v0.146.4) (2026-12-04)


### Bug Fixes

* **management-api:** repair misplaced systemd start limits on upgrade ([#2927](https://github.com/vibeunion/supacloud/issues/2927)) ([7858799](https://github.com/vibeunion/supacloud/commit/785879993702e1a2eca448b8a395f0ac88209034))

## [0.146.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.2...management-api-v0.146.3) (2026-12-04)


### Bug Fixes

* **management-api:** surface GoTrue reconcile start failures ([#2923](https://github.com/vibeunion/supacloud/issues/2923)) ([b5ec0a7](https://github.com/vibeunion/supacloud/commit/b5ec0a7d7cfce3079135d5bdcc41c1aacb0f3ef4))

## [0.146.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.1...management-api-v0.146.2) (2026-12-03)


### Bug Fixes

* **management-api:** preserve legacy Postrust generation revisions ([#2920](https://github.com/vibeunion/supacloud/issues/2920)) ([ff0736b](https://github.com/vibeunion/supacloud/commit/ff0736b77bec40e03f6237245d8eee8cb3fd9255))

## [0.146.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.146.0...management-api-v0.146.1) (2026-12-03)


### Bug Fixes

* **management-api:** accept legacy postgrest port config ([#2918](https://github.com/vibeunion/supacloud/issues/2918)) ([dc7e257](https://github.com/vibeunion/supacloud/commit/dc7e25754e90fc7475b59cc78d29c01933c2fee2))

## [0.146.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.145.4...management-api-v0.146.0) (2026-12-03)


### Features

* **storage:** add authenticated PDF media transforms ([#2912](https://github.com/vibeunion/supacloud/issues/2912)) ([6dfbc4e](https://github.com/vibeunion/supacloud/commit/6dfbc4e603894109b49963e9e6ea591f56349e26))


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.145.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.145.3...management-api-v0.145.4) (2026-11-30)


### Bug Fixes

* **management-api:** reconcile complete Postrust generations ([#2899](https://github.com/vibeunion/supacloud/issues/2899)) ([7acc2b9](https://github.com/vibeunion/supacloud/commit/7acc2b9ea8867ca2c7151a10bfef73b66c90f953))

## [0.145.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.145.2...management-api-v0.145.3) (2026-11-29)


### Bug Fixes

* **release:** install the pinned-toolchain Rust targets for Management binaries ([#2894](https://github.com/vibeunion/supacloud/issues/2894)) ([8da6621](https://github.com/vibeunion/supacloud/commit/8da662193f9172808a41c454d2e91bf52c8e266f))

## [0.145.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.145.1...management-api-v0.145.2) (2026-11-29)


### Bug Fixes

* **release:** checksum the configured realtime gateway output ([#2892](https://github.com/vibeunion/supacloud/issues/2892)) ([5e140df](https://github.com/vibeunion/supacloud/commit/5e140df40b379d33c2c1ccce807d6b7d70dd33cc))

## [0.145.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.145.0...management-api-v0.145.1) (2026-11-29)


### Bug Fixes

* **image:** restore cross-target image service builds ([#2887](https://github.com/vibeunion/supacloud/issues/2887)) ([e62fdd5](https://github.com/vibeunion/supacloud/commit/e62fdd58a0d3dfa288d2578209f1bbde04396bf6))

## [0.145.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.144.0...management-api-v0.145.0) (2026-11-29)


### Features

* complete Postrust GraphQL cutover ([#2886](https://github.com/vibeunion/supacloud/issues/2886)) ([6e57421](https://github.com/vibeunion/supacloud/commit/6e5742141c432d43b776c34f2d75747801fe5dec))
* **management-api:** publish native runtime artifacts ([#2883](https://github.com/vibeunion/supacloud/issues/2883)) ([9061053](https://github.com/vibeunion/supacloud/commit/906105364f35e8e94436992dc297cb97dc58008f))
* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))


### Bug Fixes

* **runtime:** verify Postrust watchdog activation ([#2885](https://github.com/vibeunion/supacloud/issues/2885)) ([fd8c888](https://github.com/vibeunion/supacloud/commit/fd8c88897ac919a3d1bdfb02a9d82afcd5271541))

## [0.144.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.143.3...management-api-v0.144.0) (2026-11-29)


### Features

* **runtime:** replace legacy PostgREST with pinned Postrust ([#2880](https://github.com/vibeunion/supacloud/issues/2880)) ([d09d882](https://github.com/vibeunion/supacloud/commit/d09d8822de555bfa8ea154a0fad77ec470a66302))

## [0.143.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.143.2...management-api-v0.143.3) (2026-11-28)


### Bug Fixes

* **release:** include native image assets in manifest ([#2878](https://github.com/vibeunion/supacloud/issues/2878)) ([a9e82bd](https://github.com/vibeunion/supacloud/commit/a9e82bd929bec61edf6bce5547c9110228b30e04))

## [0.143.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.143.1...management-api-v0.143.2) (2026-11-28)


### Bug Fixes

* **release:** avoid extra image checksum assets ([#2876](https://github.com/vibeunion/supacloud/issues/2876)) ([0d937a2](https://github.com/vibeunion/supacloud/commit/0d937a2b20ea5533d20ce51db38f0301a3268880))

## [0.143.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.143.0...management-api-v0.143.1) (2026-11-28)


### Bug Fixes

* **image:** build native binaries for target platforms ([#2874](https://github.com/vibeunion/supacloud/issues/2874)) ([96bd310](https://github.com/vibeunion/supacloud/commit/96bd3106c5e256fef8d7032cae8f50202f5c5d1c))

## [0.143.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.142.0...management-api-v0.143.0) (2026-11-28)


### Features

* **image:** add PDF, video thumbnails, and optional ONNX ([#2869](https://github.com/vibeunion/supacloud/issues/2869)) ([0e72513](https://github.com/vibeunion/supacloud/commit/0e725130de20544d7039b6c47b727bdc61e347b9))

## [0.142.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.141.2...management-api-v0.142.0) (2026-11-27)


### Features

* **image:** add imgproxy-compatible native image service ([#2840](https://github.com/vibeunion/supacloud/issues/2840)) ([d977846](https://github.com/vibeunion/supacloud/commit/d977846f2f88bed9b769ada04e3c184bc7bbdebb))

## [0.141.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.141.1...management-api-v0.141.2) (2026-11-26)


### Bug Fixes

* **management-api:** self-heal stale systemd-unit helper and clear failed broker jobs ([#2834](https://github.com/vibeunion/supacloud/issues/2834)) ([b825023](https://github.com/vibeunion/supacloud/commit/b825023ea831d69a2afbd1d08a6d34d07771d9a7))

## [0.141.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.141.0...management-api-v0.141.1) (2026-11-26)


### Bug Fixes

* **ci:** run Integration & Compliance Tests on the Rust Realtime gateway ([#2831](https://github.com/vibeunion/supacloud/issues/2831)) ([9ac97e3](https://github.com/vibeunion/supacloud/commit/9ac97e3320a92c6270df2358089865aaf03bc8c0))
* **postrust:** attest the env-only Postrust launcher ([#2827](https://github.com/vibeunion/supacloud/issues/2827)) ([67bd06c](https://github.com/vibeunion/supacloud/commit/67bd06c30be54c4235c9a83cebac0c8831e1847f))
* **realtime:** reconcile sealed project credentials ([#2828](https://github.com/vibeunion/supacloud/issues/2828)) ([3b4f503](https://github.com/vibeunion/supacloud/commit/3b4f503b422699f8f03caa0d55ecc4a160926ac7))


### Elegance & Refactoring

* **postrust:** canonicalize runtime component naming ([#2832](https://github.com/vibeunion/supacloud/issues/2832)) ([6e5cb56](https://github.com/vibeunion/supacloud/commit/6e5cb5653b7f5d446012500ad13ede4e06ad36f5))

## [0.141.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.140.0...management-api-v0.141.0) (2026-11-25)


### Features

* **realtime:** default to the Rust gateway and filter CDC with apply_rls ([#2817](https://github.com/vibeunion/supacloud/issues/2817)) ([832c452](https://github.com/vibeunion/supacloud/commit/832c4526a420fc14761f410ff122ff03215006d6))


### Bug Fixes

* **realtime:** install the pinned tenant schema for the Rust gateway ([#2822](https://github.com/vibeunion/supacloud/issues/2822)) ([cb1c986](https://github.com/vibeunion/supacloud/commit/cb1c98629aa06a97efefe8b50fd0122cd9b0a1af))
* **realtime:** share the pinned 2.150.0 tenant schema artifact ([#2825](https://github.com/vibeunion/supacloud/issues/2825)) ([87fbe49](https://github.com/vibeunion/supacloud/commit/87fbe498a6f3d9718916d92ad922463cc2451f05))

## [0.140.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.139.1...management-api-v0.140.0) (2026-11-24)


### Features

* serve public /graphql/v1 with Postrust GraphQL ([ce7b167](https://github.com/vibeunion/supacloud/commit/ce7b167a57b4d22971865e8b07e7e55187be1033))

## [0.139.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.139.0...management-api-v0.139.1) (2026-11-24)


### Bug Fixes

* **management-api:** 重试一次瞬时激活竞态，避免 Function 列表整体 500 ([#2771](https://github.com/vibeunion/supacloud/issues/2771)) ([b699e37](https://github.com/vibeunion/supacloud/commit/b699e37cd9dec2a483a6f796f60c25e1094a9f5d))

## [0.139.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.5...management-api-v0.139.0) (2026-11-23)


### Features

* **dataplane:** unify the REST data plane and retire per-project Postrust ([#2766](https://github.com/vibeunion/supacloud/issues/2766)) ([e4217b6](https://github.com/vibeunion/supacloud/commit/e4217b6907b44d6edaee58f6fa1ec8daf3f4c5c0))
* **db:** add compile-time operation ownership governance ([#2763](https://github.com/vibeunion/supacloud/issues/2763)) ([d5f5b3e](https://github.com/vibeunion/supacloud/commit/d5f5b3eb7fc1ae5484a9f78f3ae08d3dd9ede04f))

## [0.138.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.4...management-api-v0.138.5) (2026-11-21)


### Bug Fixes

* **pigsty:** catch the PGDATA ownership trap before certifying a backup host ([#2759](https://github.com/vibeunion/supacloud/issues/2759)) ([a3fe95e](https://github.com/vibeunion/supacloud/commit/a3fe95ea2ce04bdde8576b137ad8463192212997))

## [0.138.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.3...management-api-v0.138.4) (2026-11-21)


### Bug Fixes

* **edge-runtime:** scope Function database bindings across activation paths ([#2754](https://github.com/vibeunion/supacloud/issues/2754)) ([c7c4c11](https://github.com/vibeunion/supacloud/commit/c7c4c11f88022eaed1b1840bd613c4127c5563cc))

## [0.138.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.2...management-api-v0.138.3) (2026-11-20)


### Bug Fixes

* **management-api:** preserve Postrust generation on auth env writes ([#2746](https://github.com/vibeunion/supacloud/issues/2746)) ([4fc3eea](https://github.com/vibeunion/supacloud/commit/4fc3eeac4c07c24329cdb439629fe5c5d864f092))

## [0.138.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.1...management-api-v0.138.2) (2026-11-20)


### Miscellaneous Chores

* **pigsty:** pin the v4.6.0 baseline ([#2741](https://github.com/vibeunion/supacloud/issues/2741)) ([bee4963](https://github.com/vibeunion/supacloud/commit/bee4963445631af862afed750d0c8e4a7413885d))

## [0.138.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.138.0...management-api-v0.138.1) (2026-11-20)


### Bug Fixes

* **storage:** bind resumable upload sessions to their owner ([#2728](https://github.com/vibeunion/supacloud/issues/2728)) ([bc260e8](https://github.com/vibeunion/supacloud/commit/bc260e85d936b8b53b705588daa5675115bae64b))

## [0.138.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.8...management-api-v0.138.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **edge-runtime:** Edge functions that rely on `Deno.serve()`, `Deno.env`, `Deno.readTextFile()` or `import "https://deno.land/std/..."` no longer run. Author them as a default-exported handler and use `ctx.env`/`process.env`, Bun/Node APIs and npm specifiers instead. Stored function configs and version metadata that still carry `import_map` keep loading; the key is ignored.

### Features

* **app:** configure activation startup readiness timeout ([#2698](https://github.com/vibeunion/supacloud/issues/2698)) ([d54aee8](https://github.com/vibeunion/supacloud/commit/d54aee8be108d5e9ad8324653e26bd6717dc70bc))
* **management-api:** reject Deno-era function sources at deploy time ([#2701](https://github.com/vibeunion/supacloud/issues/2701)) ([e0d83f6](https://github.com/vibeunion/supacloud/commit/e0d83f63d1d32a3a02c6387e388255acb56270ad))


### Bug Fixes

* **deps:** bump postrust/postrust from v16.5 to v16.6 in /docker/dev ([#2703](https://github.com/vibeunion/supacloud/issues/2703)) ([7e5efa9](https://github.com/vibeunion/supacloud/commit/7e5efa96f043bacc934540fda8aa9c0cbd0c20cf))
* **deps:** bump supabase/gotrue from v2.197.0 to v2.198.0 in /docker/dev ([#2706](https://github.com/vibeunion/supacloud/issues/2706)) ([271c120](https://github.com/vibeunion/supacloud/commit/271c1204479f5f020b65f05d5ad2aa762a0799cd))


### Elegance & Refactoring

* **edge-runtime:** remove the Deno compatibility layer ([#2699](https://github.com/vibeunion/supacloud/issues/2699)) ([7db92d5](https://github.com/vibeunion/supacloud/commit/7db92d5dd630b644f8480674f46098616ca93f89))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.137.8](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.7...management-api-v0.137.8) (2026-11-18)


### Bug Fixes

* **storage:** support external S3 environment configuration ([#2689](https://github.com/vibeunion/supacloud/issues/2689)) ([e194b44](https://github.com/vibeunion/supacloud/commit/e194b446824eff7e87bc580a33dd7646cd5a2159))

## [0.137.7](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.6...management-api-v0.137.7) (2026-11-17)


### Bug Fixes

* **management-api:** invalidate edge env after function secret changes ([#2677](https://github.com/vibeunion/supacloud/issues/2677)) ([f99c786](https://github.com/vibeunion/supacloud/commit/f99c786573928ae3e0586af3c5f95b62f67a844d))

## [0.137.6](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.5...management-api-v0.137.6) (2026-11-17)


### Bug Fixes

* **management-api:** repair tenant runtime migrations ([#2669](https://github.com/vibeunion/supacloud/issues/2669)) ([7f1cda7](https://github.com/vibeunion/supacloud/commit/7f1cda7f6dff18d1d078c02a1ef4b41f18e7c7c8))


### Documentation

* **management-api:** record SMS hook fix in 0.137.5 ([#2670](https://github.com/vibeunion/supacloud/issues/2670)) ([bc69f6f](https://github.com/vibeunion/supacloud/commit/bc69f6f45eebc86c4c09edca89d4f765b4e21e1b))

## [0.137.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.4...management-api-v0.137.5) (2026-11-16)


### Bug Fixes

* **management-api:** stop Send SMS Hook 502 on GoTrue phone OTPs ([#2666](https://github.com/vibeunion/supacloud/issues/2666)) ([2deee54](https://github.com/vibeunion/supacloud/commit/2deee543576c08257a808a11a9a0ee9fb51a90c5))
* **auth:** normalize GoTrue SMS phone numbers ([#2667](https://github.com/vibeunion/supacloud/issues/2667)) ([d325ed9](https://github.com/vibeunion/supacloud/commit/d325ed9cb629a5eca9b880fdf09b8653d7ee3af0))

## [0.137.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.3...management-api-v0.137.4) (2026-11-16)


### Bug Fixes

* **gateway:** isolate Caddy cache paths during validation ([#2664](https://github.com/vibeunion/supacloud/issues/2664)) ([aa025a8](https://github.com/vibeunion/supacloud/commit/aa025a838e0ead009d3b3942908bf30ae6ed6a45))

## [0.137.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.2...management-api-v0.137.3) (2026-11-16)


### Bug Fixes

* **webhooks:** allow provider callbacks through auth guard ([#2662](https://github.com/vibeunion/supacloud/issues/2662)) ([cc32dad](https://github.com/vibeunion/supacloud/commit/cc32dad02cfd2ff8be3bdfab69ba73189496e350))

## [0.137.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.1...management-api-v0.137.2) (2026-11-16)


### Bug Fixes

* **auth:** accept signed GoTrue SMS callbacks without bearer tokens ([#2655](https://github.com/vibeunion/supacloud/issues/2655)) ([08cd876](https://github.com/vibeunion/supacloud/commit/08cd876bafb796a86a5e251d500442e597a122a6))

## [0.137.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.137.0...management-api-v0.137.1) (2026-11-15)


### Bug Fixes

* **gateway:** allow IPv6 loopback CORS by default ([#2653](https://github.com/vibeunion/supacloud/issues/2653)) ([9954791](https://github.com/vibeunion/supacloud/commit/9954791cd753fb545fe45fbf82ea322964872dba))

## [0.137.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.136.0...management-api-v0.137.0) (2026-11-14)


### Features

* **delivery:** add Cloudflare-style optimization policy ([#2647](https://github.com/vibeunion/supacloud/issues/2647)) ([0c8b3e4](https://github.com/vibeunion/supacloud/commit/0c8b3e40514482bb59d4d6a94967dc46f96180db))
* **gateway:** enable safe default response optimization ([#2645](https://github.com/vibeunion/supacloud/issues/2645)) ([691e2f9](https://github.com/vibeunion/supacloud/commit/691e2f915d436984b4c0e928ce0cdbc2c3dd08f1))
* **storage:** optimize image delivery at the gateway ([#2646](https://github.com/vibeunion/supacloud/issues/2646)) ([6a3c9f9](https://github.com/vibeunion/supacloud/commit/6a3c9f9fa44dd23499fff6c0bbf8a4a3b390cfa9))


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))
* **management-api:** preserve schemas in model candidates ([#2623](https://github.com/vibeunion/supacloud/issues/2623)) ([026f142](https://github.com/vibeunion/supacloud/commit/026f14249db7d1fd1096393123a937b1a30f6071))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.136.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.135.0...management-api-v0.136.0) (2026-11-12)


### Features

* **cli:** keep model adoption behind Management API ([#2621](https://github.com/vibeunion/supacloud/issues/2621)) ([fd9c64f](https://github.com/vibeunion/supacloud/commit/fd9c64f222764790ed060da4d644cd276edc1c7c))

## [0.135.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.134.2...management-api-v0.135.0) (2026-11-12)


### Features

* support Tencent SMS validity minutes ([#2617](https://github.com/vibeunion/supacloud/issues/2617)) ([8c6f0bc](https://github.com/vibeunion/supacloud/commit/8c6f0bcbdd0ee8830eaae3514125a4ce95d38119))

## [0.134.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.134.1...management-api-v0.134.2) (2026-11-12)


### Bug Fixes

* **management-api:** invoke psql with -X -t -A so captured output cannot be polluted by ~/.psqlrc ([#2608](https://github.com/vibeunion/supacloud/issues/2608)) ([5a4eea7](https://github.com/vibeunion/supacloud/commit/5a4eea7c62b09bee78a0e1407ad6efad01497b8a))

## [0.134.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.134.0...management-api-v0.134.1) (2026-11-12)


### Bug Fixes

* **auth:** make SMS hook retries reliable ([#2610](https://github.com/vibeunion/supacloud/issues/2610)) ([9363c38](https://github.com/vibeunion/supacloud/commit/9363c388a23f605e27af9a4ac0370646e204c70c))

## [0.134.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.133.3...management-api-v0.134.0) (2026-11-11)


### Features

* **auth:** add Tencent Cloud SMS OTP provider ([#2601](https://github.com/vibeunion/supacloud/issues/2601)) ([11e5ef7](https://github.com/vibeunion/supacloud/commit/11e5ef7cfd00d0b9102892113d34f8af852b8f98))


### Bug Fixes

* **management-api:** preserve sealed migration checksums ([#2600](https://github.com/vibeunion/supacloud/issues/2600)) ([530ee07](https://github.com/vibeunion/supacloud/commit/530ee0747c42b1f38f850437f3abf9b9f78d9bd9))

## [0.133.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.133.2...management-api-v0.133.3) (2026-11-11)


### Bug Fixes

* **management-api:** reconcile drifted anon JWT keys ([#2593](https://github.com/vibeunion/supacloud/issues/2593)) ([3df6d17](https://github.com/vibeunion/supacloud/commit/3df6d1798ad425a3a421b5383c535aeb12115a26))
* **quality:** avoid BigInt capability arithmetic ([#2595](https://github.com/vibeunion/supacloud/issues/2595)) ([088e34c](https://github.com/vibeunion/supacloud/commit/088e34cb2b3a8bee872d48b98434c308f9d3e2fa))
* **quality:** remove redundant capability constant check ([#2597](https://github.com/vibeunion/supacloud/issues/2597)) ([b46e60e](https://github.com/vibeunion/supacloud/commit/b46e60e511aead2e68781aec72d1057e06247e33))

## [0.133.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.133.1...management-api-v0.133.2) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.133.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.133.0...management-api-v0.133.1) (2026-11-11)


### Bug Fixes

* **elysia:** align every pin on Elysia 2.0.0-rc.3 ([#2575](https://github.com/vibeunion/supacloud/issues/2575)) ([2f1e7d5](https://github.com/vibeunion/supacloud/commit/2f1e7d5f1714685a872d5eea3e445797c1171b84))

## [0.133.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.132.0...management-api-v0.133.0) (2026-11-10)


### Features

* add Podman single-node deployment ([#2539](https://github.com/vibeunion/supacloud/issues/2539)) ([c826ab3](https://github.com/vibeunion/supacloud/commit/c826ab37411217086be1ddc463699869902a6c48))

## [0.132.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.131.0...management-api-v0.132.0) (2026-11-07)


### Features

* complete Supabase ecosystem capability contracts ([#2486](https://github.com/vibeunion/supacloud/issues/2486)) ([aded7aa](https://github.com/vibeunion/supacloud/commit/aded7aa0eb7d0c8011a0ae31c149f35c3c47ca04))
* **worker:** support horizontal queue scaling ([#2488](https://github.com/vibeunion/supacloud/issues/2488)) ([4aaa04e](https://github.com/vibeunion/supacloud/commit/4aaa04e0f65ca586e6f7db673fc861366b382614))

## [0.131.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.130.0...management-api-v0.131.0) (2026-11-06)


### Features

* **api:** publish compatibility and business API surfaces ([#2456](https://github.com/vibeunion/supacloud/issues/2456)) ([9fd20d1](https://github.com/vibeunion/supacloud/commit/9fd20d1d82ce7bc1217046f270c146e94fcfb2d5))

## [0.130.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.129.0...management-api-v0.130.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.129.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.128.0...management-api-v0.129.0) (2026-11-03)


### Features

* **contracts:** establish strict database and task API boundaries ([#2414](https://github.com/vibeunion/supacloud/issues/2414)) ([391aba9](https://github.com/vibeunion/supacloud/commit/391aba9dd0ef70364c066714c2045f6dc5dcdbb3))
* **database:** add native Rust JIT database access gateway ([#2380](https://github.com/vibeunion/supacloud/issues/2380)) ([b6501d5](https://github.com/vibeunion/supacloud/commit/b6501d565a47baebabd2baa6ec10f19346460044))
* **management-api:** add isolated Reylo control-plane pilot ([#2388](https://github.com/vibeunion/supacloud/issues/2388)) ([0460335](https://github.com/vibeunion/supacloud/commit/0460335009aab2e8ec01537c748f0feb02975ff2))
* **management-api:** promote Reylo control-plane queries ([#2392](https://github.com/vibeunion/supacloud/issues/2392)) ([38796dc](https://github.com/vibeunion/supacloud/commit/38796dcc468a1e8c54989c85fb0a10a0b2ed0bee))
* **observability:** add Vector standalone log collector support ([#2377](https://github.com/vibeunion/supacloud/issues/2377)) ([c3a8d33](https://github.com/vibeunion/supacloud/commit/c3a8d332ff846abd7ac3cbca1a3cacc2523f2622))
* **realtime:** add native Rust Realtime push gateway ([#2384](https://github.com/vibeunion/supacloud/issues/2384)) ([0ab9c05](https://github.com/vibeunion/supacloud/commit/0ab9c05af765f39855a6394e42ad62663457f43d))
* **storage:** add native Rust image service with SIMD and imgproxy Pro features ([#2379](https://github.com/vibeunion/supacloud/issues/2379)) ([070c976](https://github.com/vibeunion/supacloud/commit/070c9763b2d07f8fed25964c1702eb518e9a8162))


### Elegance & Refactoring

* **commands:** name command and artifact row columns ([#2418](https://github.com/vibeunion/supacloud/issues/2418)) ([7da4967](https://github.com/vibeunion/supacloud/commit/7da496706a152a3c3cbe7529d46ab4ac6c6b2bf0))
* **db:** establish task row contract and explicit SQL boundaries ([#2387](https://github.com/vibeunion/supacloud/issues/2387)) ([1e93d52](https://github.com/vibeunion/supacloud/commit/1e93d5218c8f7aaa63559273ac7560bf2242d9fe))
* **docs:** name maker-checker row columns ([#2411](https://github.com/vibeunion/supacloud/issues/2411)) ([dc8eb22](https://github.com/vibeunion/supacloud/commit/dc8eb22537f09e7849d1473b67bd48e4edfc3f32))
* **management-api:** name task output stream columns ([#2408](https://github.com/vibeunion/supacloud/issues/2408)) ([f59b858](https://github.com/vibeunion/supacloud/commit/f59b85804cd95bd5a159498c905314c43b5548ba))
* **management-api:** name unified event columns ([#2403](https://github.com/vibeunion/supacloud/issues/2403)) ([9391dd8](https://github.com/vibeunion/supacloud/commit/9391dd82267cdbed9c963d221c87943f7c7e64e0))
* **management-api:** name usage receipt columns ([#2407](https://github.com/vibeunion/supacloud/issues/2407)) ([c2563b2](https://github.com/vibeunion/supacloud/commit/c2563b2f82cdc434a3a56381493877950e7c6364))
* **management-api:** use explicit application configuration columns ([#2399](https://github.com/vibeunion/supacloud/issues/2399)) ([cbe4375](https://github.com/vibeunion/supacloud/commit/cbe437538c1d949f49b955a06caf5cecb6fd5a14))
* **management-api:** use explicit audit log columns ([#2400](https://github.com/vibeunion/supacloud/issues/2400)) ([8416aa2](https://github.com/vibeunion/supacloud/commit/8416aa25c9491de76dae61dd98bb68b38abc3037))
* **management-api:** use explicit auth database columns ([#2401](https://github.com/vibeunion/supacloud/issues/2401)) ([1233aff](https://github.com/vibeunion/supacloud/commit/1233aff1a8708148f6ce29abf4e3405dcd09b854))
* **management-api:** use explicit business organization columns ([#2398](https://github.com/vibeunion/supacloud/issues/2398)) ([7587f2b](https://github.com/vibeunion/supacloud/commit/7587f2bf25bee8bc893ab2c32418c9bd4f6ab7dd))
* **management-api:** use explicit collaborator columns ([#2390](https://github.com/vibeunion/supacloud/issues/2390)) ([0692f5a](https://github.com/vibeunion/supacloud/commit/0692f5ae7bb35b345327eaea491355d3e199a639))
* **management-api:** use explicit organization columns ([#2395](https://github.com/vibeunion/supacloud/issues/2395)) ([1e00fb5](https://github.com/vibeunion/supacloud/commit/1e00fb52923f64eedbfdeff2cc9593c7d95ddb87))
* **management-api:** use explicit pgflow columns ([#2402](https://github.com/vibeunion/supacloud/issues/2402)) ([731a4f6](https://github.com/vibeunion/supacloud/commit/731a4f698759bdb0602cb46d219655214abb6dda))
* **management-api:** use explicit pipeline columns ([#2391](https://github.com/vibeunion/supacloud/issues/2391)) ([93a5c17](https://github.com/vibeunion/supacloud/commit/93a5c173f32360aa81505eb5bbe8fae071536c0d))
* **management-api:** use explicit postgres upgrade columns ([#2397](https://github.com/vibeunion/supacloud/issues/2397)) ([f46470a](https://github.com/vibeunion/supacloud/commit/f46470a13eb24e79f8d067386df27681b0a459ee))
* **management-api:** use explicit project columns ([#2396](https://github.com/vibeunion/supacloud/issues/2396)) ([bce87df](https://github.com/vibeunion/supacloud/commit/bce87dfd0d89b1f8dd32a155597c40658fe7af04))
* **management-api:** use explicit project mutation columns ([#2393](https://github.com/vibeunion/supacloud/issues/2393)) ([2d651ca](https://github.com/vibeunion/supacloud/commit/2d651cac83ef646a205f3f509ba945dd8aeaf26e))
* **management-api:** use explicit storage columns ([#2394](https://github.com/vibeunion/supacloud/issues/2394)) ([00715a1](https://github.com/vibeunion/supacloud/commit/00715a1108edb5c252c5f358f3f37d55b0e1b85a))
* **management-api:** use explicit webhook columns ([#2389](https://github.com/vibeunion/supacloud/issues/2389)) ([da4609c](https://github.com/vibeunion/supacloud/commit/da4609c34b64ac2b5217b333f6990b4c9117ee5f))
* **worker:** name admission row columns ([#2416](https://github.com/vibeunion/supacloud/issues/2416)) ([5382aad](https://github.com/vibeunion/supacloud/commit/5382aad4b1208c2405d709bea1d07da110485a3e))
* **workflows:** name workflow row columns ([#2417](https://github.com/vibeunion/supacloud/issues/2417)) ([5e3e9c2](https://github.com/vibeunion/supacloud/commit/5e3e9c20141e0e47ac939888b18cce7f938fabc1))


### Performance Improvements

* **storage:** enable zero-copy streaming for downloads and uploads ([#2383](https://github.com/vibeunion/supacloud/issues/2383)) ([e8f2199](https://github.com/vibeunion/supacloud/commit/e8f21997a15385b491573c7ab23d8a25117d1fa4))

## [0.128.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.127.0...management-api-v0.128.0) (2026-11-02)


### Features

* **database:** add managed remote module governance checks ([#2345](https://github.com/vibeunion/supacloud/issues/2345)) ([6a99987](https://github.com/vibeunion/supacloud/commit/6a999876d1f51ed883f60bc88b34b7580e4f73da))
* **database:** add managed remote role boundary checks ([#2350](https://github.com/vibeunion/supacloud/issues/2350)) ([450c306](https://github.com/vibeunion/supacloud/commit/450c306bd01d8867f91c0c44f861073bc41fc2b0))
* **mcp:** add non-production developer smoke invocation ([#2359](https://github.com/vibeunion/supacloud/issues/2359)) ([f80c9c2](https://github.com/vibeunion/supacloud/commit/f80c9c267e00f57068bfc5b77c40ae89cb07eefa))


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.127.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.126.2...management-api-v0.127.0) (2026-11-01)


### Features

* **management-api:** add an AWS PrivateLink adapter that does not call AWS ([#2331](https://github.com/vibeunion/supacloud/issues/2331)) ([b09375f](https://github.com/vibeunion/supacloud/commit/b09375f23ff4445ab32449a4779fdd2793f5397b))
* **management-api:** ship verified logical backups to a region directory ([#2332](https://github.com/vibeunion/supacloud/issues/2332)) ([4f7e73b](https://github.com/vibeunion/supacloud/commit/4f7e73b4bd2bde7c050a58d7335a65bf3b7b6bf8))
* **preview:** reclaim isolated pull request environments ([#2324](https://github.com/vibeunion/supacloud/issues/2324)) ([04f57d3](https://github.com/vibeunion/supacloud/commit/04f57d321def83e7cce60eb02657ae1751120f0a))
* **storage:** query vector buckets with pgvector ANN ([#2329](https://github.com/vibeunion/supacloud/issues/2329)) ([76888f5](https://github.com/vibeunion/supacloud/commit/76888f5220720fce4b1b044c2e2009a4a381150c))


### Bug Fixes

* **ci:** type the OpenAPI schema retry helper ([#2336](https://github.com/vibeunion/supacloud/issues/2336)) ([6190962](https://github.com/vibeunion/supacloud/commit/619096269f68976c73251a3531e424b736a8f4c8))
* **cli:** sync published compiler dependency ([#2323](https://github.com/vibeunion/supacloud/issues/2323)) ([c0477be](https://github.com/vibeunion/supacloud/commit/c0477be18685201d65fb0883f9980a68f9a9aaf9))

## [0.126.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.126.1...management-api-v0.126.2) (2026-10-31)


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.126.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.126.0...management-api-v0.126.1) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.126.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.125.0...management-api-v0.126.0) (2026-10-30)


### Features

* **storage:** implement object versioning and noncurrent lifecycle ([#2292](https://github.com/vibeunion/supacloud/issues/2292)) ([e8a7348](https://github.com/vibeunion/supacloud/commit/e8a7348b413e6e3b27e08393a6cbef0d7ac21d99))


### Miscellaneous Chores

* **upstream:** sync Supabase SDK, CLI, Realtime and Storage metadata ([#2290](https://github.com/vibeunion/supacloud/issues/2290)) ([fa15832](https://github.com/vibeunion/supacloud/commit/fa1583267a6535f7f45cb0c2a93c62a1c7643643))

## [0.125.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.124.1...management-api-v0.125.0) (2026-10-28)


### Features

* **release:** add application release contract plan ([#2285](https://github.com/vibeunion/supacloud/issues/2285)) ([3f339be](https://github.com/vibeunion/supacloud/commit/3f339be6b9d995235f0931c661b9851d052d33a7))

## [0.124.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.124.0...management-api-v0.124.1) (2026-10-28)


### Bug Fixes

* **edge-functions:** confirm deploys without config.version ([#2277](https://github.com/vibeunion/supacloud/issues/2277)) ([2a74a17](https://github.com/vibeunion/supacloud/commit/2a74a17c811998b6692c22454c5dee0f90a1c29a))

## [0.124.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.123.3...management-api-v0.124.0) (2026-10-27)


### Features

* **compiler:** build module-owned Function targets ([#2271](https://github.com/vibeunion/supacloud/issues/2271)) ([2baa6cd](https://github.com/vibeunion/supacloud/commit/2baa6cd3b900059ff5e4211abeee4be54b06eae1))
* **edge:** add per-Function heap budget limits ([#2270](https://github.com/vibeunion/supacloud/issues/2270)) ([f3a2fa8](https://github.com/vibeunion/supacloud/commit/f3a2fa8be3bb11d5983ae5b572d468a30b9b7260))
* **frontend:** expose immutable release pointer and browser watcher ([#2274](https://github.com/vibeunion/supacloud/issues/2274)) ([84a08ba](https://github.com/vibeunion/supacloud/commit/84a08ba42fdfa25e8f72fd93b8875918a50ca5f6))

## [0.123.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.123.2...management-api-v0.123.3) (2026-10-27)


### Bug Fixes

* **elysia:** finalize RC compatibility wording and websocket cleanup ([#2264](https://github.com/vibeunion/supacloud/issues/2264)) ([5734c64](https://github.com/vibeunion/supacloud/commit/5734c64183ac759dc2c4db43f74ee4e064552659))

## [0.123.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.123.1...management-api-v0.123.2) (2026-10-26)


### Bug Fixes

* **edge-runtime:** bound body buffers and preserve warm workers on cancellation ([#2260](https://github.com/vibeunion/supacloud/issues/2260)) ([59b8f36](https://github.com/vibeunion/supacloud/commit/59b8f3630352635afc2fe0a994360f7276f8c763))

## [0.123.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.123.0...management-api-v0.123.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.123.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.122.3...management-api-v0.123.0) (2026-10-21)


### Features

* **storage:** render PDF pages through Imagor ([#2219](https://github.com/vibeunion/supacloud/issues/2219)) ([7f4ee51](https://github.com/vibeunion/supacloud/commit/7f4ee51240b006549799c2b2c83fde7bb2f8efd8))

## [0.122.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.122.2...management-api-v0.122.3) (2026-10-19)


### Bug Fixes

* **management-api:** keep edge capacity drop-in authoritative ([#2162](https://github.com/vibeunion/supacloud/issues/2162)) ([984ce1d](https://github.com/vibeunion/supacloud/commit/984ce1d61444bf334e78bc455d821c52f28603b0))

## [0.122.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.122.1...management-api-v0.122.2) (2026-10-19)


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.122.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.122.0...management-api-v0.122.1) (2026-10-19)


### Bug Fixes

* **management-api:** preserve service-unavailable status for function deploy failures ([#2157](https://github.com/vibeunion/supacloud/issues/2157)) ([db99f5b](https://github.com/vibeunion/supacloud/commit/db99f5b92190d4b7ac8f4403e7f2e91c91c848f8))

## [0.122.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.121.0...management-api-v0.122.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.121.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.120.3...management-api-v0.121.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))


### Bug Fixes

* **delivery:** align release upload limits at 500 MiB ([#2075](https://github.com/vibeunion/supacloud/issues/2075)) ([14f25d4](https://github.com/vibeunion/supacloud/commit/14f25d4aee7cb41118f6849ca0a36373b3e14bcf))
* **storage:** align management image limit ([#2070](https://github.com/vibeunion/supacloud/issues/2070)) ([bb3cfa5](https://github.com/vibeunion/supacloud/commit/bb3cfa5540f277f32e093ffc04b93464a86abb10))
* **storage:** align standard upload limit ([#2072](https://github.com/vibeunion/supacloud/issues/2072)) ([5948ba3](https://github.com/vibeunion/supacloud/commit/5948ba3df9acfbf368012fc37ceffa53c7643fb0))

## [0.120.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.120.2...management-api-v0.120.3) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.120.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.120.1...management-api-v0.120.2) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.120.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.120.0...management-api-v0.120.1) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.120.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.119.0...management-api-v0.120.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870))
* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))
* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* **app:** add verified read-only environment promotion plans ([#1785](https://github.com/vibeunion/supacloud/issues/1785)) ([454b86f](https://github.com/vibeunion/supacloud/commit/454b86fc5f7d7f01b90c801c1f0f1eaa1a53fb03))
* **app:** execute and reconcile fenced application promotions ([#1788](https://github.com/vibeunion/supacloud/issues/1788)) ([ebf9f42](https://github.com/vibeunion/supacloud/commit/ebf9f423330d129c122f247b51a71c7553330f4a))
* **applications:** journal-selected application rollback ([#1776](https://github.com/vibeunion/supacloud/issues/1776)) ([68a191c](https://github.com/vibeunion/supacloud/commit/68a191c73d9f5437303885a2f95ba33109d12bc5))
* **applications:** verified read-only deploy plan and no-op observation ([#1778](https://github.com/vibeunion/supacloud/issues/1778)) ([8d8098d](https://github.com/vibeunion/supacloud/commit/8d8098d2ae809c53da1f937d6c10139cbb153ae4))
* **app:** make preview lifecycle resumable and verifiable ([#1786](https://github.com/vibeunion/supacloud/issues/1786)) ([cfd2782](https://github.com/vibeunion/supacloud/commit/cfd2782809fcc6055fe2f4a7c98857c3de204a12))
* **app:** orchestrate application releases on platform ([#1808](https://github.com/vibeunion/supacloud/issues/1808)) ([6488889](https://github.com/vibeunion/supacloud/commit/64888896e4a26ecffb5888c26ae18f47804e60e8))
* **app:** transfer verified releases across environment projects ([#1784](https://github.com/vibeunion/supacloud/issues/1784)) ([b45db88](https://github.com/vibeunion/supacloud/commit/b45db8810bf184d564b375b299d14407bc686e2a))
* batch server-owned release preparation and simplify deploy output ([#1856](https://github.com/vibeunion/supacloud/issues/1856)) ([599d274](https://github.com/vibeunion/supacloud/commit/599d274285accb04a7e9e04617d8c91d40fa2b2a))
* **cli:** add application delivery workflow ([#1490](https://github.com/vibeunion/supacloud/issues/1490)) ([da5b4e4](https://github.com/vibeunion/supacloud/commit/da5b4e4098b0478553cc09876217441e24aa8f04))
* **cli:** bind release scopes to environments ([#1832](https://github.com/vibeunion/supacloud/issues/1832)) ([f3930d1](https://github.com/vibeunion/supacloud/commit/f3930d1ca26af1362583d965287cdc8131fa38d9))
* **console:** safely inspect delivered application development context ([#1522](https://github.com/vibeunion/supacloud/issues/1522)) ([db25fc2](https://github.com/vibeunion/supacloud/commit/db25fc2844a18aea660e5fdd5249486f40ec1458))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))
* **delivery:** inspect verified application activation history ([#1781](https://github.com/vibeunion/supacloud/issues/1781)) ([46e1ba4](https://github.com/vibeunion/supacloud/commit/46e1ba437bd6a2821d35fb69b1bd945df45e5f26))
* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870)) ([ac3562d](https://github.com/vibeunion/supacloud/commit/ac3562dc65d5bd8de63d779f062d2f11c901af69))
* **deploy:** separate frontend releases from backend jobs ([#1939](https://github.com/vibeunion/supacloud/issues/1939)) ([2230abe](https://github.com/vibeunion/supacloud/commit/2230abea24fd0a9fe99cdea91ad72f35274f12d1))
* **deploy:** unify frontend upload with project deployment ([#1862](https://github.com/vibeunion/supacloud/issues/1862)) ([b022c72](https://github.com/vibeunion/supacloud/commit/b022c72331d47d2ab69ebc86fa6450fc9dcd1a37))
* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))
* establish single-node delivery baseline ([#1632](https://github.com/vibeunion/supacloud/issues/1632)) ([926de6c](https://github.com/vibeunion/supacloud/commit/926de6c6c72940f7c03e046908ef446c54d37621))
* **frontend:** avoid history scans during deploy and retain rollback authority ([#1763](https://github.com/vibeunion/supacloud/issues/1763)) ([772d687](https://github.com/vibeunion/supacloud/commit/772d687e885d912a37d3a03f67fd0b52cb306869))
* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))
* **frontend:** select journal verified rollback target ([#1768](https://github.com/vibeunion/supacloud/issues/1768)) ([28d8a08](https://github.com/vibeunion/supacloud/commit/28d8a08d0e235d4fda04489d7f1760778fc54a10))
* **gateway:** auto-configure Function CORS origins ([#1749](https://github.com/vibeunion/supacloud/issues/1749)) ([5b6853b](https://github.com/vibeunion/supacloud/commit/5b6853bd563297cb632aee3b9b7e6729de18d0f4))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))
* **management-api:** Developer MCP reads application development context (P1-4) ([#1519](https://github.com/vibeunion/supacloud/issues/1519)) ([7d7f0e9](https://github.com/vibeunion/supacloud/commit/7d7f0e9d1d3263614fb1104c3168521e21b69832))
* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))
* **preview:** expire and safely clean isolated previews ([#1774](https://github.com/vibeunion/supacloud/issues/1774)) ([05f0605](https://github.com/vibeunion/supacloud/commit/05f060552dc49464b791109d64662c4a4f73eecc))
* **release:** make logical backups resumable and directly observable ([#1787](https://github.com/vibeunion/supacloud/issues/1787)) ([5c8d6eb](https://github.com/vibeunion/supacloud/commit/5c8d6eb828e74c38ed0bbd257fdef8da2ee5d141))
* **storage:** migrate image transforms to imagor ([#1840](https://github.com/vibeunion/supacloud/issues/1840)) ([5b9b091](https://github.com/vibeunion/supacloud/commit/5b9b091d0f39b2f39ac7befdb051be5ad855c403))
* **storage:** support independent S3 backends per project ([#1470](https://github.com/vibeunion/supacloud/issues/1470)) ([9d1efa3](https://github.com/vibeunion/supacloud/commit/9d1efa338d71e06127d1d1656d54b771f78bce14))
* **storage:** support raw image byte transforms ([#1884](https://github.com/vibeunion/supacloud/issues/1884)) ([fc3fc20](https://github.com/vibeunion/supacloud/commit/fc3fc20429c7887e16cc4ef49d7357bab57d4a67))
* unify application backend and web deployment ([#1828](https://github.com/vibeunion/supacloud/issues/1828)) ([119fb30](https://github.com/vibeunion/supacloud/commit/119fb30381ee5636a936262319b1e50f19de994b))
* unify project deployment orchestration ([#1851](https://github.com/vibeunion/supacloud/issues/1851)) ([a69d183](https://github.com/vibeunion/supacloud/commit/a69d18384aa09194d0d4d1dc3e81d9211a679540))
* **web-console:** upgrade svadmin and type auth mutations ([#1662](https://github.com/vibeunion/supacloud/issues/1662)) ([b7bc46c](https://github.com/vibeunion/supacloud/commit/b7bc46cb3aeb57decd9265699cc66a6dd8c0d4ea))
* **worker:** add bounded runtime recipes and native adapter ([#1618](https://github.com/vibeunion/supacloud/issues/1618)) ([335354c](https://github.com/vibeunion/supacloud/commit/335354c988e63f7c58ff79d7210a9af20814e911))
* **worker:** bounded execution groups and admission controls ([#1616](https://github.com/vibeunion/supacloud/issues/1616)) ([8d870ea](https://github.com/vibeunion/supacloud/commit/8d870eabfce9bedce75d42151f5085bcef19b4c1))


### Bug Fixes

* **auth:** bind service JWT verification to project public signer ([#1958](https://github.com/vibeunion/supacloud/issues/1958)) ([21846c2](https://github.com/vibeunion/supacloud/commit/21846c2b8f7973739c848257a8a7c753b0b3fb4b))
* **auth:** preserve SupAuth JSONB contract shapes ([#1509](https://github.com/vibeunion/supacloud/issues/1509)) ([bb23592](https://github.com/vibeunion/supacloud/commit/bb235927f38f684503d4e172acee762439794afc))
* bound edge-function immutable version history ([#1563](https://github.com/vibeunion/supacloud/issues/1563)) ([793723c](https://github.com/vibeunion/supacloud/commit/793723cc55a5184e3b25ab401502e8a49f044eac))
* **ci:** avoid ECR data limit for Realtime fixture ([#1458](https://github.com/vibeunion/supacloud/issues/1458)) ([17cac42](https://github.com/vibeunion/supacloud/commit/17cac424cd521ccb1624e7bf4bb5caeb6708c59b))
* **ci:** recover empty management releases from exact tags ([#1459](https://github.com/vibeunion/supacloud/issues/1459)) ([9597609](https://github.com/vibeunion/supacloud/commit/9597609cb27b2a3279ece102b757637cc8fd993f))
* **edge-runtime:** bound background capacity and repair log ownership ([#1497](https://github.com/vibeunion/supacloud/issues/1497)) ([0370080](https://github.com/vibeunion/supacloud/commit/0370080a9a333542732e34ba3b11efea49c14fd8))
* **edge-runtime:** bound default worker memory ([#1896](https://github.com/vibeunion/supacloud/issues/1896)) ([8790b91](https://github.com/vibeunion/supacloud/commit/8790b9167543c36b6f39e9554f85f3bd01617c58))
* **edge-runtime:** separate parked retirement attestation from execution slots ([#1985](https://github.com/vibeunion/supacloud/issues/1985)) ([575c8bd](https://github.com/vibeunion/supacloud/commit/575c8bd376c6e2d547db2581f05756e8d832f8e2))
* **edge-runtime:** transfer binary payloads without extra copies ([#1928](https://github.com/vibeunion/supacloud/issues/1928)) ([022ec59](https://github.com/vibeunion/supacloud/commit/022ec59d0e1e11f74b7ce5c2f7cfeec9ac90a864))
* **gateway:** compress migration inventory responses ([#1535](https://github.com/vibeunion/supacloud/issues/1535)) ([431261f](https://github.com/vibeunion/supacloud/commit/431261fc850b993bff26b9d01843a6df524bd44b))
* **gateway:** use wildcard CORS for automatic Functions ([#1838](https://github.com/vibeunion/supacloud/issues/1838)) ([551f99f](https://github.com/vibeunion/supacloud/commit/551f99f92dd84806a098515279afe74dc59a3a2c))
* integrate reviewed customer, auth and release repairs ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))
* **management-api:** allow function tracing headers in CORS ([#1735](https://github.com/vibeunion/supacloud/issues/1735)) ([27e72fc](https://github.com/vibeunion/supacloud/commit/27e72fc47415d288907e066a7a0d4604e12ee261))
* **management-api:** bind application receipts to verified backend state ([#1874](https://github.com/vibeunion/supacloud/issues/1874)) ([5b1420d](https://github.com/vibeunion/supacloud/commit/5b1420dede87c57a87d1c824764110d6b5e08b62))
* **management-api:** diagnose rejected preheat attestations safely ([#1984](https://github.com/vibeunion/supacloud/issues/1984)) ([955f689](https://github.com/vibeunion/supacloud/commit/955f689dc2d55b397de2dc9be08591f525fb6c31))
* **management-api:** distinguish active readiness from candidate preheat ([#1966](https://github.com/vibeunion/supacloud/issues/1966)) ([06644d0](https://github.com/vibeunion/supacloud/commit/06644d0fc23f2bc61e67ff62d78024d22473f92c))
* **management-api:** harden watchdog and deduplicate immutable function artifacts ([#1549](https://github.com/vibeunion/supacloud/issues/1549)) ([f6821a8](https://github.com/vibeunion/supacloud/commit/f6821a81b7ea56f0a3ccdb20104b6114a0eadafd))
* **management-api:** preserve delegated auth for release transfers ([#1876](https://github.com/vibeunion/supacloud/issues/1876)) ([818985d](https://github.com/vibeunion/supacloud/commit/818985d10535ae8e16632ddbea36dfb568f7f0e2))
* **management-api:** resolve function preflight tenants from host ([4f47210](https://github.com/vibeunion/supacloud/commit/4f47210eb5dcf878ab3cc708cf67d5751a21614d))
* **management-api:** reuse delegated principal for promotion source checks ([#1879](https://github.com/vibeunion/supacloud/issues/1879)) ([f9ecba5](https://github.com/vibeunion/supacloud/commit/f9ecba5d348f4e7ff35ec2b0a189b540c58be249))
* **management-api:** stop emitting duplicate project-ref header ([#1829](https://github.com/vibeunion/supacloud/issues/1829)) ([b1b7def](https://github.com/vibeunion/supacloud/commit/b1b7def4310ed94e678a43273b70f8463b42fdcf))
* **management:** preserve mutation transactions during host operations ([#1508](https://github.com/vibeunion/supacloud/issues/1508)) ([ebf79ac](https://github.com/vibeunion/supacloud/commit/ebf79ac8b159007325c9837fb576d84db3f62fce))
* **platform:** close preview persistence races and GraphQL governance bypasses ([#1692](https://github.com/vibeunion/supacloud/issues/1692)) ([7f22cfb](https://github.com/vibeunion/supacloud/commit/7f22cfb86da31fcb2ba2594417e24ba3c12eb61c))
* preserve reviewed watchdog webhook deadlines and failure isolation ([#1567](https://github.com/vibeunion/supacloud/issues/1567)) ([001180c](https://github.com/vibeunion/supacloud/commit/001180cd2e010a2e481f378dac2dbf135b517e3c))
* **preview:** gate readiness on branch activation evidence ([#1772](https://github.com/vibeunion/supacloud/issues/1772)) ([19bd977](https://github.com/vibeunion/supacloud/commit/19bd977415fb887195c4f164a808adef269a4cf6))
* report edge-function artifacts that fall back to separate copies ([#1564](https://github.com/vibeunion/supacloud/issues/1564)) ([d6859e3](https://github.com/vibeunion/supacloud/commit/d6859e316aea1e682262ab99bb3958f15838dcc5))
* **runtime:** preserve durable project service credentials ([#1945](https://github.com/vibeunion/supacloud/issues/1945)) ([8ba63e1](https://github.com/vibeunion/supacloud/commit/8ba63e16769f23627ecdee8fff5e65756ea21b17))
* **storage:** allow project service role to transform metadata-free objects ([#1483](https://github.com/vibeunion/supacloud/issues/1483)) ([9bd5853](https://github.com/vibeunion/supacloud/commit/9bd585373d2c9dc5c2466cc44b470696fcac0536))
* **storage:** build one imagor request per transform ([#1842](https://github.com/vibeunion/supacloud/issues/1842)) ([b273c36](https://github.com/vibeunion/supacloud/commit/b273c365a04e12b57cfc02c85ce7698e13fe2cd4))
* **storage:** source image transforms via the storage driver ([#1479](https://github.com/vibeunion/supacloud/issues/1479)) ([1935b87](https://github.com/vibeunion/supacloud/commit/1935b87d82d673bf1e57167b33c4f9306bfc0d2d))
* **storage:** verify project service auth for image transforms ([#1498](https://github.com/vibeunion/supacloud/issues/1498)) ([d6402ab](https://github.com/vibeunion/supacloud/commit/d6402abcf5df75ab405f6db6708da17888e5a91f))
* **upgrade:** scale edge workers with cpu capacity ([#1644](https://github.com/vibeunion/supacloud/issues/1644)) ([8d97de6](https://github.com/vibeunion/supacloud/commit/8d97de61999a1cf54e844b32851838013c29e66a))
* validate deployment receipts and prevent silent Web-only fallback ([#1854](https://github.com/vibeunion/supacloud/issues/1854)) ([8138707](https://github.com/vibeunion/supacloud/commit/813870786a845cee9a726f9dda2b6c889c8e8cdd))
* **web-console:** enforce typed auth URL configuration contract ([#1663](https://github.com/vibeunion/supacloud/issues/1663)) ([958efa9](https://github.com/vibeunion/supacloud/commit/958efa9a87fdb143578343a8946b1e5e4d248d71))
* **worker:** enforce safe retirement and admission grants ([6ac69dc](https://github.com/vibeunion/supacloud/commit/6ac69dcb3381c47a5f91737b958f3a730f4304f9))
* **worker:** restore admission compatibility after runtime merge ([#1625](https://github.com/vibeunion/supacloud/issues/1625)) ([8e75778](https://github.com/vibeunion/supacloud/commit/8e75778e543279ceefa21d97a35105274d72e700))
* **worker:** ship reviewed PGMQ job controls and concurrency repairs ([#1689](https://github.com/vibeunion/supacloud/issues/1689)) ([e283915](https://github.com/vibeunion/supacloud/commit/e283915e66e119b75ad1b909e18816270b5d01e3))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))


### Performance Improvements

* parallelize deployment evidence reads ([#1860](https://github.com/vibeunion/supacloud/issues/1860)) ([fba922e](https://github.com/vibeunion/supacloud/commit/fba922e943b9021a4b09606891ecba74c47dd857))


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))
* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))
* **deps:** bump acorn in /packages/management-api ([#1715](https://github.com/vibeunion/supacloud/issues/1715)) ([f9cc4d6](https://github.com/vibeunion/supacloud/commit/f9cc4d6215ea5f7c51b5d90f139d9101c3487a18))
* **deps:** bump graphql to 17 and migrate input coercion ([dfe027f](https://github.com/vibeunion/supacloud/commit/dfe027fe507d88b1befacd8164c42588997a8342))
* **deps:** bump nanoid from 6.0.1 to 6.0.2 in /packages/management-api ([#1716](https://github.com/vibeunion/supacloud/issues/1716)) ([3ed7703](https://github.com/vibeunion/supacloud/commit/3ed770373786ae0cb4389cbbaffce8cf5804b7be))
* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))
* release main ([bf9496f](https://github.com/vibeunion/supacloud/commit/bf9496f3bf625efabd75c4da1d06c469adb9b912))
* release main ([#1457](https://github.com/vibeunion/supacloud/issues/1457)) ([6c87610](https://github.com/vibeunion/supacloud/commit/6c87610a6161feef2d8bebff93e1d8a6bc08a45e))
* release main ([#1461](https://github.com/vibeunion/supacloud/issues/1461)) ([17c4d2f](https://github.com/vibeunion/supacloud/commit/17c4d2f7aef6198655224710bef3337c97caaada))
* release main ([#1474](https://github.com/vibeunion/supacloud/issues/1474)) ([6255eb7](https://github.com/vibeunion/supacloud/commit/6255eb7e7eefc4ee5cd06bef05d4c81a29be706a))
* release main ([#1482](https://github.com/vibeunion/supacloud/issues/1482)) ([ef782af](https://github.com/vibeunion/supacloud/commit/ef782afd7e281601c1444573b161c210497492e5))
* release main ([#1484](https://github.com/vibeunion/supacloud/issues/1484)) ([41b3e72](https://github.com/vibeunion/supacloud/commit/41b3e72d25dd8b1ea1d3dea5b75c90bdea9be797))
* release main ([#1492](https://github.com/vibeunion/supacloud/issues/1492)) ([eb37eeb](https://github.com/vibeunion/supacloud/commit/eb37eeb972a299f54edb356b1959800c16e6d511))
* release main ([#1495](https://github.com/vibeunion/supacloud/issues/1495)) ([ced66da](https://github.com/vibeunion/supacloud/commit/ced66dab53493e875c58f904ef0b3c26a8810928))
* release main ([#1500](https://github.com/vibeunion/supacloud/issues/1500)) ([7d9368a](https://github.com/vibeunion/supacloud/commit/7d9368a946f1d400aca11c54c3081dc8e88d8e82))
* release main ([#1507](https://github.com/vibeunion/supacloud/issues/1507)) ([b7f3a59](https://github.com/vibeunion/supacloud/commit/b7f3a59885596742a8b11fc808d898165a8989ec))
* release main ([#1550](https://github.com/vibeunion/supacloud/issues/1550)) ([06b5266](https://github.com/vibeunion/supacloud/commit/06b52667d9c23ea92053a36b0251cf93624c1014))
* release main ([#1561](https://github.com/vibeunion/supacloud/issues/1561)) ([3ee71e3](https://github.com/vibeunion/supacloud/commit/3ee71e301e7a5499780b45ec6c64e53698000029))
* release main ([#1617](https://github.com/vibeunion/supacloud/issues/1617)) ([afad389](https://github.com/vibeunion/supacloud/commit/afad38960cf086afeddcdc4565daa7b8cb429c2e))
* release main ([#1623](https://github.com/vibeunion/supacloud/issues/1623)) ([f68e24d](https://github.com/vibeunion/supacloud/commit/f68e24d942ddb71342eb80bef1c78015b4c2b079))
* release main ([#1629](https://github.com/vibeunion/supacloud/issues/1629)) ([d71addd](https://github.com/vibeunion/supacloud/commit/d71addd0e974b70505be4702e9e6d02d90e9fabc))
* release main ([#1633](https://github.com/vibeunion/supacloud/issues/1633)) ([e9db823](https://github.com/vibeunion/supacloud/commit/e9db823b47db6b0d9ebe8057792e35e34c144420))
* release main ([#1647](https://github.com/vibeunion/supacloud/issues/1647)) ([9afdb5c](https://github.com/vibeunion/supacloud/commit/9afdb5c348a2e87169e8898b3842091bb8f1ddea))
* release main ([#1657](https://github.com/vibeunion/supacloud/issues/1657)) ([1a3f7ff](https://github.com/vibeunion/supacloud/commit/1a3f7ff901f05dda38ed4827d70a91a4acccd8b3))
* release main ([#1661](https://github.com/vibeunion/supacloud/issues/1661)) ([77ea3fa](https://github.com/vibeunion/supacloud/commit/77ea3fa73707222f21561005a6be3569dae606b4))
* release main ([#1664](https://github.com/vibeunion/supacloud/issues/1664)) ([9827aa5](https://github.com/vibeunion/supacloud/commit/9827aa53b418a91a41e81bc02c50f05d09e03d4c))
* release main ([#1691](https://github.com/vibeunion/supacloud/issues/1691)) ([2d47123](https://github.com/vibeunion/supacloud/commit/2d47123013522350129d49480ce6d132595976db))
* release main ([#1695](https://github.com/vibeunion/supacloud/issues/1695)) ([2b9da10](https://github.com/vibeunion/supacloud/commit/2b9da1004b8cc1fd78cfcad79110d5c5eba5349d))
* release main ([#1736](https://github.com/vibeunion/supacloud/issues/1736)) ([0916385](https://github.com/vibeunion/supacloud/commit/09163851882373d5cc1f647e9e8d94aa1d441187))
* release main ([#1752](https://github.com/vibeunion/supacloud/issues/1752)) ([c7e8496](https://github.com/vibeunion/supacloud/commit/c7e8496de45420ac6da2513bd8e97c90f668469d))
* release main ([#1765](https://github.com/vibeunion/supacloud/issues/1765)) ([30b5e70](https://github.com/vibeunion/supacloud/commit/30b5e700ed0b493ec8049c804914762658a37a94))
* release main ([#1767](https://github.com/vibeunion/supacloud/issues/1767)) ([d31bf06](https://github.com/vibeunion/supacloud/commit/d31bf06a2bfbdb353554a44576d0c54685f46193))
* release main ([#1782](https://github.com/vibeunion/supacloud/issues/1782)) ([e433bc9](https://github.com/vibeunion/supacloud/commit/e433bc99a7239b606083ebb7801b646c7dc80f35))
* release main ([#1790](https://github.com/vibeunion/supacloud/issues/1790)) ([5a79325](https://github.com/vibeunion/supacloud/commit/5a793255c9e38b359dbf8505304edafcbc7140e6))
* release main ([#1792](https://github.com/vibeunion/supacloud/issues/1792)) ([68cf37d](https://github.com/vibeunion/supacloud/commit/68cf37db6a59f5f217cde6fd71f4081661eb121a))
* release main ([#1797](https://github.com/vibeunion/supacloud/issues/1797)) ([8ef9a93](https://github.com/vibeunion/supacloud/commit/8ef9a93dba7f13cdd0919a75e2801b86679200cd))
* release main ([#1799](https://github.com/vibeunion/supacloud/issues/1799)) ([c5cc266](https://github.com/vibeunion/supacloud/commit/c5cc266297115923f6f959442c6c2bdf61c37838))
* release main ([#1801](https://github.com/vibeunion/supacloud/issues/1801)) ([e3ef908](https://github.com/vibeunion/supacloud/commit/e3ef90828bdde715ed48d475ad69bb7e078ec3c8))
* release main ([#1803](https://github.com/vibeunion/supacloud/issues/1803)) ([225f3e3](https://github.com/vibeunion/supacloud/commit/225f3e38d6d59f7e5bf26ea08fe511eeea845630))
* release main ([#1809](https://github.com/vibeunion/supacloud/issues/1809)) ([29edcea](https://github.com/vibeunion/supacloud/commit/29edceaf39f98d42d28327fcfb60bb46558e7113))
* release main ([#1825](https://github.com/vibeunion/supacloud/issues/1825)) ([4819f95](https://github.com/vibeunion/supacloud/commit/4819f95ae7ce722b58f4858261c100c448c9975e))
* release main ([#1830](https://github.com/vibeunion/supacloud/issues/1830)) ([011c3f4](https://github.com/vibeunion/supacloud/commit/011c3f45fdbc21acccbb99edfa9220ff434b7403))
* release main ([#1831](https://github.com/vibeunion/supacloud/issues/1831)) ([d1853be](https://github.com/vibeunion/supacloud/commit/d1853bea19e5fb0e98eb176d7891c66638538320))
* release main ([#1833](https://github.com/vibeunion/supacloud/issues/1833)) ([7324384](https://github.com/vibeunion/supacloud/commit/7324384b04d358a5a80a3beb1f6d904e4becc28a))
* release main ([#1839](https://github.com/vibeunion/supacloud/issues/1839)) ([1fb9925](https://github.com/vibeunion/supacloud/commit/1fb99259a1c9a2739bb15d730e004328477b0565))
* release main ([#1841](https://github.com/vibeunion/supacloud/issues/1841)) ([5870ac2](https://github.com/vibeunion/supacloud/commit/5870ac200eac3241ca1d882079b776ef322e9b1e))
* release main ([#1843](https://github.com/vibeunion/supacloud/issues/1843)) ([a3d1f2a](https://github.com/vibeunion/supacloud/commit/a3d1f2abc91cd52b3e5c7de1b6d19bf759808499))
* release main ([#1853](https://github.com/vibeunion/supacloud/issues/1853)) ([5b0dbf7](https://github.com/vibeunion/supacloud/commit/5b0dbf7c3ffbdedb3c14e1d8c65ca1c26e716ed7))
* release main ([#1857](https://github.com/vibeunion/supacloud/issues/1857)) ([6b98454](https://github.com/vibeunion/supacloud/commit/6b9845403733f7ffac7711587982979d928702b2))
* release main ([#1861](https://github.com/vibeunion/supacloud/issues/1861)) ([6740add](https://github.com/vibeunion/supacloud/commit/6740add814e9ac6463c4fd12f558a2586ce6e94d))
* release main ([#1871](https://github.com/vibeunion/supacloud/issues/1871)) ([3204690](https://github.com/vibeunion/supacloud/commit/3204690efa816ffaea246e4990b544a8795feebb))
* release main ([#1873](https://github.com/vibeunion/supacloud/issues/1873)) ([105aa74](https://github.com/vibeunion/supacloud/commit/105aa74268a67ea94d7095c2f742738dfaaea871))
* release main ([#1880](https://github.com/vibeunion/supacloud/issues/1880)) ([4af45f2](https://github.com/vibeunion/supacloud/commit/4af45f23e9559b5595c7606a6715a6e728e237d7))
* release main ([#1898](https://github.com/vibeunion/supacloud/issues/1898)) ([8c624dc](https://github.com/vibeunion/supacloud/commit/8c624dc4d8916700ec30401fe28864bf47789f7c))
* release main ([#1930](https://github.com/vibeunion/supacloud/issues/1930)) ([2a0a7fa](https://github.com/vibeunion/supacloud/commit/2a0a7fa8ad5c2d88bd8b9ce76b9a6a1744428eb4))
* release main ([#1937](https://github.com/vibeunion/supacloud/issues/1937)) ([c63b5dd](https://github.com/vibeunion/supacloud/commit/c63b5dd722571e884dbbca379781ecf44542d643))
* release main ([#1944](https://github.com/vibeunion/supacloud/issues/1944)) ([206d711](https://github.com/vibeunion/supacloud/commit/206d711a0012bad9465283f2f2bfc5f4eb80d269))
* release main ([#1960](https://github.com/vibeunion/supacloud/issues/1960)) ([1ea85ac](https://github.com/vibeunion/supacloud/commit/1ea85acbe15eed33570672f67f341a7612bf69ac))
* release main ([#1974](https://github.com/vibeunion/supacloud/issues/1974)) ([f0273f5](https://github.com/vibeunion/supacloud/commit/f0273f5a33843be18e01adbce7575209e3ce470e))
* release main ([#1982](https://github.com/vibeunion/supacloud/issues/1982)) ([02cb9a7](https://github.com/vibeunion/supacloud/commit/02cb9a7011588e7d02e22a84f972c324e4983de4))
* release main ([#1993](https://github.com/vibeunion/supacloud/issues/1993)) ([e9198c5](https://github.com/vibeunion/supacloud/commit/e9198c5adc2012517495b7da9dc0573a80e0bdfc))
* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))
* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))
* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.119.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.5...management-api-v0.119.0) (2026-10-17)


### Features

* add opt-in Elysia AOT A/B evaluation builds; default release builds remain unchanged ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Bug Fixes

* disable macros while bundling tenant Functions ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))

AOT remains experimental and opt-in. Database-backed business behavior, real authenticated/business WebSocket flows and full API parity remain unverified.

## [0.118.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.4...management-api-v0.118.5) (2026-10-16)


### Bug Fixes

* **management-api:** diagnose rejected preheat attestations safely ([#1984](https://github.com/vibeunion/supacloud/issues/1984)) ([955f689](https://github.com/vibeunion/supacloud/commit/955f689dc2d55b397de2dc9be08591f525fb6c31))

## [0.118.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.3...management-api-v0.118.4) (2026-10-16)


### Bug Fixes

* **edge-runtime:** separate parked retirement attestation from execution slots ([#1985](https://github.com/vibeunion/supacloud/issues/1985)) ([575c8bd](https://github.com/vibeunion/supacloud/commit/575c8bd376c6e2d547db2581f05756e8d832f8e2))

## [0.118.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.2...management-api-v0.118.3) (2026-10-16)


### Bug Fixes

* **management-api:** distinguish active readiness from candidate preheat ([#1966](https://github.com/vibeunion/supacloud/issues/1966)) ([06644d0](https://github.com/vibeunion/supacloud/commit/06644d0fc23f2bc61e67ff62d78024d22473f92c))

## [0.118.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.1...management-api-v0.118.2) (2026-10-15)


### Bug Fixes

* **auth:** bind service JWT verification to project public signer ([#1958](https://github.com/vibeunion/supacloud/issues/1958)) ([21846c2](https://github.com/vibeunion/supacloud/commit/21846c2b8f7973739c848257a8a7c753b0b3fb4b))

## [0.118.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.118.0...management-api-v0.118.1) (2026-10-15)


### Bug Fixes

* **runtime:** preserve durable project service credentials ([#1945](https://github.com/vibeunion/supacloud/issues/1945)) ([8ba63e1](https://github.com/vibeunion/supacloud/commit/8ba63e16769f23627ecdee8fff5e65756ea21b17))


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.118.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.117.2...management-api-v0.118.0) (2026-10-15)


### Features

* **deploy:** separate frontend releases from backend jobs ([#1939](https://github.com/vibeunion/supacloud/issues/1939)) ([2230abe](https://github.com/vibeunion/supacloud/commit/2230abea24fd0a9fe99cdea91ad72f35274f12d1))

## [0.117.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.117.1...management-api-v0.117.2) (2026-10-15)


### Bug Fixes

* **edge-runtime:** transfer binary payloads without extra copies ([#1928](https://github.com/vibeunion/supacloud/issues/1928)) ([022ec59](https://github.com/vibeunion/supacloud/commit/022ec59d0e1e11f74b7ce5c2f7cfeec9ac90a864))

## [0.117.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.117.0...management-api-v0.117.1) (2026-10-14)


### Bug Fixes

* **edge-runtime:** bound default worker memory ([#1896](https://github.com/vibeunion/supacloud/issues/1896)) ([8790b91](https://github.com/vibeunion/supacloud/commit/8790b9167543c36b6f39e9554f85f3bd01617c58))

## [0.117.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.116.1...management-api-v0.117.0) (2026-10-13)


### Features

* **storage:** support raw image byte transforms ([#1884](https://github.com/vibeunion/supacloud/issues/1884)) ([fc3fc20](https://github.com/vibeunion/supacloud/commit/fc3fc20429c7887e16cc4ef49d7357bab57d4a67))


### Bug Fixes

* **management-api:** reuse delegated principal for promotion source checks ([#1879](https://github.com/vibeunion/supacloud/issues/1879)) ([f9ecba5](https://github.com/vibeunion/supacloud/commit/f9ecba5d348f4e7ff35ec2b0a189b540c58be249))

## [0.116.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.116.0...management-api-v0.116.1) (2026-10-13)


### Bug Fixes

* **management-api:** bind application receipts to verified backend state ([#1874](https://github.com/vibeunion/supacloud/issues/1874)) ([5b1420d](https://github.com/vibeunion/supacloud/commit/5b1420dede87c57a87d1c824764110d6b5e08b62))
* **management-api:** preserve delegated auth for release transfers ([#1876](https://github.com/vibeunion/supacloud/issues/1876)) ([818985d](https://github.com/vibeunion/supacloud/commit/818985d10535ae8e16632ddbea36dfb568f7f0e2))

## [0.116.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.115.0...management-api-v0.116.0) (2026-10-13)


### ⚠ BREAKING CHANGES

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870))

### Features

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870)) ([ac3562d](https://github.com/vibeunion/supacloud/commit/ac3562dc65d5bd8de63d779f062d2f11c901af69))

## [0.115.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.114.0...management-api-v0.115.0) (2026-10-12)


### Features

* **deploy:** unify frontend upload with project deployment ([#1862](https://github.com/vibeunion/supacloud/issues/1862)) ([b022c72](https://github.com/vibeunion/supacloud/commit/b022c72331d47d2ab69ebc86fa6450fc9dcd1a37))


### Performance Improvements

* parallelize deployment evidence reads ([#1860](https://github.com/vibeunion/supacloud/issues/1860)) ([fba922e](https://github.com/vibeunion/supacloud/commit/fba922e943b9021a4b09606891ecba74c47dd857))

## [0.114.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.113.0...management-api-v0.114.0) (2026-10-12)


### Features

* batch server-owned release preparation and simplify deploy output ([#1856](https://github.com/vibeunion/supacloud/issues/1856)) ([599d274](https://github.com/vibeunion/supacloud/commit/599d274285accb04a7e9e04617d8c91d40fa2b2a))

## [0.113.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.112.1...management-api-v0.113.0) (2026-10-12)


### Features

* unify project deployment orchestration ([#1851](https://github.com/vibeunion/supacloud/issues/1851)) ([a69d183](https://github.com/vibeunion/supacloud/commit/a69d18384aa09194d0d4d1dc3e81d9211a679540))


### Bug Fixes

* validate deployment receipts and prevent silent Web-only fallback ([#1854](https://github.com/vibeunion/supacloud/issues/1854)) ([8138707](https://github.com/vibeunion/supacloud/commit/813870786a845cee9a726f9dda2b6c889c8e8cdd))

## [0.112.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.112.0...management-api-v0.112.1) (2026-10-12)


### Bug Fixes

* **storage:** build one imagor request per transform ([#1842](https://github.com/vibeunion/supacloud/issues/1842)) ([b273c36](https://github.com/vibeunion/supacloud/commit/b273c365a04e12b57cfc02c85ce7698e13fe2cd4))

## [0.112.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.111.1...management-api-v0.112.0) (2026-10-12)


### Features

* **storage:** migrate image transforms to imagor ([#1840](https://github.com/vibeunion/supacloud/issues/1840)) ([5b9b091](https://github.com/vibeunion/supacloud/commit/5b9b091d0f39b2f39ac7befdb051be5ad855c403))

## [0.111.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.111.0...management-api-v0.111.1) (2026-10-12)


### Bug Fixes

* **gateway:** use wildcard CORS for automatic Functions ([#1838](https://github.com/vibeunion/supacloud/issues/1838)) ([551f99f](https://github.com/vibeunion/supacloud/commit/551f99f92dd84806a098515279afe74dc59a3a2c))

## [0.111.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.110.0...management-api-v0.111.0) (2026-10-12)


### Features

* **cli:** bind release scopes to environments ([#1832](https://github.com/vibeunion/supacloud/issues/1832)) ([f3930d1](https://github.com/vibeunion/supacloud/commit/f3930d1ca26af1362583d965287cdc8131fa38d9))

## [0.110.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.109.3...management-api-v0.110.0) (2026-10-12)


### Features

* unify application backend and web deployment ([#1828](https://github.com/vibeunion/supacloud/issues/1828)) ([119fb30](https://github.com/vibeunion/supacloud/commit/119fb30381ee5636a936262319b1e50f19de994b))

## [0.109.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.109.2...management-api-v0.109.3) (2026-10-11)


### Bug Fixes

* **management-api:** stop emitting duplicate project-ref header ([#1829](https://github.com/vibeunion/supacloud/issues/1829)) ([b1b7def](https://github.com/vibeunion/supacloud/commit/b1b7def4310ed94e678a43273b70f8463b42fdcf))

## [0.109.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.109.1...management-api-v0.109.2) (2026-10-11)


### Bug Fixes

* **management-api:** resolve function preflight tenants from host ([4f47210](https://github.com/vibeunion/supacloud/commit/4f47210eb5dcf878ab3cc708cf67d5751a21614d))

## [0.109.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.109.0...management-api-v0.109.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.109.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.108.0...management-api-v0.109.0) (2026-10-11)


### Features

* **app:** orchestrate application releases on platform ([#1808](https://github.com/vibeunion/supacloud/issues/1808)) ([6488889](https://github.com/vibeunion/supacloud/commit/64888896e4a26ecffb5888c26ae18f47804e60e8))

## [0.108.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.107.0...management-api-v0.108.0) (2026-10-11)


### Features

* **app:** make preview lifecycle resumable and verifiable ([#1786](https://github.com/vibeunion/supacloud/issues/1786)) ([cfd2782](https://github.com/vibeunion/supacloud/commit/cfd2782809fcc6055fe2f4a7c98857c3de204a12))

## [0.107.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.106.0...management-api-v0.107.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))

### Features

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))

## [0.106.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.105.0...management-api-v0.106.0) (2026-10-11)


### Features

* **app:** execute and reconcile fenced application promotions ([#1788](https://github.com/vibeunion/supacloud/issues/1788)) ([ebf9f42](https://github.com/vibeunion/supacloud/commit/ebf9f423330d129c122f247b51a71c7553330f4a))

## [0.105.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.104.0...management-api-v0.105.0) (2026-10-11)


### Features

* **app:** add verified read-only environment promotion plans ([#1785](https://github.com/vibeunion/supacloud/issues/1785)) ([454b86f](https://github.com/vibeunion/supacloud/commit/454b86fc5f7d7f01b90c801c1f0f1eaa1a53fb03))
* **app:** transfer verified releases across environment projects ([#1784](https://github.com/vibeunion/supacloud/issues/1784)) ([b45db88](https://github.com/vibeunion/supacloud/commit/b45db8810bf184d564b375b299d14407bc686e2a))
* **release:** make logical backups resumable and directly observable ([#1787](https://github.com/vibeunion/supacloud/issues/1787)) ([5c8d6eb](https://github.com/vibeunion/supacloud/commit/5c8d6eb828e74c38ed0bbd257fdef8da2ee5d141))

## [0.104.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.103.0...management-api-v0.104.0) (2026-10-11)


### Features

* **applications:** verified read-only deploy plan and no-op observation ([#1778](https://github.com/vibeunion/supacloud/issues/1778)) ([8d8098d](https://github.com/vibeunion/supacloud/commit/8d8098d2ae809c53da1f937d6c10139cbb153ae4))
* **delivery:** inspect verified application activation history ([#1781](https://github.com/vibeunion/supacloud/issues/1781)) ([46e1ba4](https://github.com/vibeunion/supacloud/commit/46e1ba437bd6a2821d35fb69b1bd945df45e5f26))

## [0.103.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.102.0...management-api-v0.103.0) (2026-10-11)


### Features

* **applications:** journal-selected application rollback ([#1776](https://github.com/vibeunion/supacloud/issues/1776)) ([68a191c](https://github.com/vibeunion/supacloud/commit/68a191c73d9f5437303885a2f95ba33109d12bc5))

## [0.102.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.101.0...management-api-v0.102.0) (2026-10-10)


### Features

* **preview:** expire and safely clean isolated previews ([#1774](https://github.com/vibeunion/supacloud/issues/1774)) ([05f0605](https://github.com/vibeunion/supacloud/commit/05f060552dc49464b791109d64662c4a4f73eecc))


### Bug Fixes

* **preview:** gate readiness on branch activation evidence ([#1772](https://github.com/vibeunion/supacloud/issues/1772)) ([19bd977](https://github.com/vibeunion/supacloud/commit/19bd977415fb887195c4f164a808adef269a4cf6))

## [0.101.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.100.0...management-api-v0.101.0) (2026-10-10)


### Features

* **frontend:** select journal verified rollback target ([#1768](https://github.com/vibeunion/supacloud/issues/1768)) ([28d8a08](https://github.com/vibeunion/supacloud/commit/28d8a08d0e235d4fda04489d7f1760778fc54a10))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.100.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.99.0...management-api-v0.100.0) (2026-10-10)


### Features

* **frontend:** avoid history scans during deploy and retain rollback authority ([#1763](https://github.com/vibeunion/supacloud/issues/1763)) ([772d687](https://github.com/vibeunion/supacloud/commit/772d687e885d912a37d3a03f67fd0b52cb306869))

## [0.99.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.98.2...management-api-v0.99.0) (2026-10-10)


### Features

* **gateway:** auto-configure Function CORS origins ([#1749](https://github.com/vibeunion/supacloud/issues/1749)) ([5b6853b](https://github.com/vibeunion/supacloud/commit/5b6853bd563297cb632aee3b9b7e6729de18d0f4))

## [0.98.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.98.1...management-api-v0.98.2) (2026-10-09)


### Bug Fixes

* **management-api:** allow function tracing headers in CORS ([#1735](https://github.com/vibeunion/supacloud/issues/1735)) ([27e72fc](https://github.com/vibeunion/supacloud/commit/27e72fc47415d288907e066a7a0d4604e12ee261))


### Miscellaneous Chores

* **deps:** bump acorn in /packages/management-api ([#1715](https://github.com/vibeunion/supacloud/issues/1715)) ([f9cc4d6](https://github.com/vibeunion/supacloud/commit/f9cc4d6215ea5f7c51b5d90f139d9101c3487a18))
* **deps:** bump graphql to 17 and migrate input coercion ([dfe027f](https://github.com/vibeunion/supacloud/commit/dfe027fe507d88b1befacd8164c42588997a8342))
* **deps:** bump nanoid from 6.0.1 to 6.0.2 in /packages/management-api ([#1716](https://github.com/vibeunion/supacloud/issues/1716)) ([3ed7703](https://github.com/vibeunion/supacloud/commit/3ed770373786ae0cb4389cbbaffce8cf5804b7be))

## [0.98.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.98.0...management-api-v0.98.1) (2026-10-08)


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.98.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.97.1...management-api-v0.98.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))


### Bug Fixes

* **platform:** close preview persistence races and GraphQL governance bypasses ([#1692](https://github.com/vibeunion/supacloud/issues/1692)) ([7f22cfb](https://github.com/vibeunion/supacloud/commit/7f22cfb86da31fcb2ba2594417e24ba3c12eb61c))
* **worker:** ship reviewed PGMQ job controls and concurrency repairs ([#1689](https://github.com/vibeunion/supacloud/issues/1689)) ([e283915](https://github.com/vibeunion/supacloud/commit/e283915e66e119b75ad1b909e18816270b5d01e3))

## [0.97.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.97.0...management-api-v0.97.1) (2026-10-06)


### Bug Fixes

* **web-console:** enforce typed auth URL configuration contract ([#1663](https://github.com/vibeunion/supacloud/issues/1663)) ([958efa9](https://github.com/vibeunion/supacloud/commit/958efa9a87fdb143578343a8946b1e5e4d248d71))

## [0.97.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.96.0...management-api-v0.97.0) (2026-10-05)


### Features

* **web-console:** upgrade svadmin and type auth mutations ([#1662](https://github.com/vibeunion/supacloud/issues/1662)) ([b7bc46c](https://github.com/vibeunion/supacloud/commit/b7bc46cb3aeb57decd9265699cc66a6dd8c0d4ea))

## [0.96.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.95.0...management-api-v0.96.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.95.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.94.0...management-api-v0.95.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))


### Bug Fixes

* **upgrade:** scale edge workers with cpu capacity ([#1644](https://github.com/vibeunion/supacloud/issues/1644)) ([8d97de6](https://github.com/vibeunion/supacloud/commit/8d97de61999a1cf54e844b32851838013c29e66a))

## [0.94.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.93.1...management-api-v0.94.0) (2026-10-04)


### Features

* establish single-node delivery baseline ([#1632](https://github.com/vibeunion/supacloud/issues/1632)) ([926de6c](https://github.com/vibeunion/supacloud/commit/926de6c6c72940f7c03e046908ef446c54d37621))

## [0.93.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.93.0...management-api-v0.93.1) (2026-10-04)


### Bug Fixes

* **worker:** restore admission compatibility after runtime merge ([#1625](https://github.com/vibeunion/supacloud/issues/1625)) ([8e75778](https://github.com/vibeunion/supacloud/commit/8e75778e543279ceefa21d97a35105274d72e700))

## [0.93.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.92.0...management-api-v0.93.0) (2026-10-04)


### Features

* **worker:** add bounded runtime recipes and native adapter ([#1618](https://github.com/vibeunion/supacloud/issues/1618)) ([335354c](https://github.com/vibeunion/supacloud/commit/335354c988e63f7c58ff79d7210a9af20814e911))


### Bug Fixes

* **worker:** enforce safe retirement and admission grants ([6ac69dc](https://github.com/vibeunion/supacloud/commit/6ac69dcb3381c47a5f91737b958f3a730f4304f9))

## [0.92.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.91.0...management-api-v0.92.0) (2026-10-04)


### Features

* **worker:** bounded execution groups and admission controls ([#1616](https://github.com/vibeunion/supacloud/issues/1616)) ([8d870ea](https://github.com/vibeunion/supacloud/commit/8d870eabfce9bedce75d42151f5085bcef19b4c1))

## [0.91.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.90.1...management-api-v0.91.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))


### Bug Fixes

* bound edge-function immutable version history ([#1563](https://github.com/vibeunion/supacloud/issues/1563)) ([793723c](https://github.com/vibeunion/supacloud/commit/793723cc55a5184e3b25ab401502e8a49f044eac))
* preserve reviewed watchdog webhook deadlines and failure isolation ([#1567](https://github.com/vibeunion/supacloud/issues/1567)) ([001180c](https://github.com/vibeunion/supacloud/commit/001180cd2e010a2e481f378dac2dbf135b517e3c))
* report edge-function artifacts that fall back to separate copies ([#1564](https://github.com/vibeunion/supacloud/issues/1564)) ([d6859e3](https://github.com/vibeunion/supacloud/commit/d6859e316aea1e682262ab99bb3958f15838dcc5))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))

## [0.90.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.90.0...management-api-v0.90.1) (2026-10-01)


### Bug Fixes

* **management-api:** harden watchdog and deduplicate immutable function artifacts ([#1549](https://github.com/vibeunion/supacloud/issues/1549)) ([f6821a8](https://github.com/vibeunion/supacloud/commit/f6821a81b7ea56f0a3ccdb20104b6114a0eadafd))

## [0.90.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.89.2...management-api-v0.90.0) (2026-09-30)


### Features

* **console:** safely inspect delivered application development context ([#1522](https://github.com/vibeunion/supacloud/issues/1522)) ([db25fc2](https://github.com/vibeunion/supacloud/commit/db25fc2844a18aea660e5fdd5249486f40ec1458))
* **management-api:** Developer MCP reads application development context (P1-4) ([#1519](https://github.com/vibeunion/supacloud/issues/1519)) ([7d7f0e9](https://github.com/vibeunion/supacloud/commit/7d7f0e9d1d3263614fb1104c3168521e21b69832))


### Bug Fixes

* **auth:** preserve SupAuth JSONB contract shapes ([#1509](https://github.com/vibeunion/supacloud/issues/1509)) ([bb23592](https://github.com/vibeunion/supacloud/commit/bb235927f38f684503d4e172acee762439794afc))
* **gateway:** compress migration inventory responses ([#1535](https://github.com/vibeunion/supacloud/issues/1535)) ([431261f](https://github.com/vibeunion/supacloud/commit/431261fc850b993bff26b9d01843a6df524bd44b))
* **management:** preserve mutation transactions during host operations ([#1508](https://github.com/vibeunion/supacloud/issues/1508)) ([ebf79ac](https://github.com/vibeunion/supacloud/commit/ebf79ac8b159007325c9837fb576d84db3f62fce))

## [0.89.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.89.1...management-api-v0.89.2) (2026-09-28)


### Bug Fixes

* **edge-runtime:** bound background capacity and repair log ownership ([#1497](https://github.com/vibeunion/supacloud/issues/1497)) ([0370080](https://github.com/vibeunion/supacloud/commit/0370080a9a333542732e34ba3b11efea49c14fd8))

## [0.89.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.89.0...management-api-v0.89.1) (2026-09-28)


### Bug Fixes

* **storage:** verify project service auth for image transforms ([#1498](https://github.com/vibeunion/supacloud/issues/1498)) ([d6402ab](https://github.com/vibeunion/supacloud/commit/d6402abcf5df75ab405f6db6708da17888e5a91f))

## [0.89.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.88.2...management-api-v0.89.0) (2026-09-28)


### Features

* **cli:** add application delivery workflow ([#1490](https://github.com/vibeunion/supacloud/issues/1490)) ([da5b4e4](https://github.com/vibeunion/supacloud/commit/da5b4e4098b0478553cc09876217441e24aa8f04))

## [0.88.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.88.1...management-api-v0.88.2) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.88.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.88.0...management-api-v0.88.1) (2026-09-28)


### Bug Fixes

* **storage:** allow project service role to transform metadata-free objects ([#1483](https://github.com/vibeunion/supacloud/issues/1483)) ([9bd5853](https://github.com/vibeunion/supacloud/commit/9bd585373d2c9dc5c2466cc44b470696fcac0536))
* **storage:** source image transforms via the storage driver ([#1479](https://github.com/vibeunion/supacloud/issues/1479)) ([1935b87](https://github.com/vibeunion/supacloud/commit/1935b87d82d673bf1e57167b33c4f9306bfc0d2d))

## [0.88.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.87.2...management-api-v0.88.0) (2026-09-28)


### Features

* **storage:** support independent S3 backends per project ([#1470](https://github.com/vibeunion/supacloud/issues/1470)) ([9d1efa3](https://github.com/vibeunion/supacloud/commit/9d1efa338d71e06127d1d1656d54b771f78bce14))

## [0.87.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.87.1...management-api-v0.87.2) (2026-09-28)


### Bug Fixes

* **ci:** recover empty management releases from exact tags ([#1459](https://github.com/vibeunion/supacloud/issues/1459)) ([9597609](https://github.com/vibeunion/supacloud/commit/9597609cb27b2a3279ece102b757637cc8fd993f))

## [0.87.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.87.0...management-api-v0.87.1) (2026-09-28)


### Bug Fixes

* **ci:** avoid ECR data limit for Realtime fixture ([#1458](https://github.com/vibeunion/supacloud/issues/1458)) ([17cac42](https://github.com/vibeunion/supacloud/commit/17cac424cd521ccb1624e7bf4bb5caeb6708c59b))
* **ci:** bootstrap delivery dependencies for binary releases ([#1456](https://github.com/vibeunion/supacloud/issues/1456)) ([e5cdc86](https://github.com/vibeunion/supacloud/commit/e5cdc868c75e7e0884215127374442ca29d522ce))

## [0.87.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.86.2...management-api-v0.87.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))


### Bug Fixes

* **management-api:** restore platform bootstrap and schema-qualified audit markers ([#1454](https://github.com/vibeunion/supacloud/issues/1454)) ([6655e19](https://github.com/vibeunion/supacloud/commit/6655e19a348e1e5ce3006122de464a6aaf521c51))

## [0.86.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.86.1...management-api-v0.86.2) (2026-09-24)


### Bug Fixes

* **systemd:** make pgredis-runtime patroni dependency weak ([#1426](https://github.com/vibeunion/supacloud/issues/1426)) ([f87091e](https://github.com/vibeunion/supacloud/commit/f87091e133bd11a4718c0c93813f75d9710b8f8a))

## [0.86.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.86.0...management-api-v0.86.1) (2026-09-24)


### Bug Fixes

* pin npm registry for reproducible installs in remaining packages ([#1414](https://github.com/vibeunion/supacloud/issues/1414)) ([8110f3c](https://github.com/vibeunion/supacloud/commit/8110f3c889ac48bc8e4cee35eb37ce7406d35587))

## [0.86.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.85.0...management-api-v0.86.0) (2026-09-24)


### Features

* **tasks:** observe externally managed pgflow runs read-only ([#1411](https://github.com/vibeunion/supacloud/issues/1411)) ([3df9997](https://github.com/vibeunion/supacloud/commit/3df999711d452f9fab4647a131d506a1c61d2b0f))

## [0.85.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.84.0...management-api-v0.85.0) (2026-09-23)


### Features

* expose application task links for background execution ([#1406](https://github.com/vibeunion/supacloud/issues/1406)) ([24995b1](https://github.com/vibeunion/supacloud/commit/24995b169cfe81888bb187c8f2e6f0775e816d62))

## [0.84.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.83.0...management-api-v0.84.0) (2026-09-22)


### Features

* **management-api:** add project CLI client and proof-nonce repository ([#1375](https://github.com/vibeunion/supacloud/issues/1375)) ([5ca9522](https://github.com/vibeunion/supacloud/commit/5ca952239210a3fd67826f55e52c453df96888a8))
* **management-api:** add validated projection contract helpers ([#1374](https://github.com/vibeunion/supacloud/issues/1374)) ([a993957](https://github.com/vibeunion/supacloud/commit/a9939578f529cf9eb9e1b20844e509c8a023c579))
* **management-api:** bind realtime subscriptions to their session identity ([#1373](https://github.com/vibeunion/supacloud/issues/1373)) ([ff8f6d9](https://github.com/vibeunion/supacloud/commit/ff8f6d9939ff7e1dfea78728c7d50f37c5652f74))
* **management-api:** validate the project dashboard summary route ([f1e7bc1](https://github.com/vibeunion/supacloud/commit/f1e7bc14911d2a97dd9ac17414bc681e68bfa991))
* **web-console:** drive project pooling through the validated state API ([2316899](https://github.com/vibeunion/supacloud/commit/23168990d8a8c0820a84acdae83804449b2210d9))
* **web-console:** rebuild the project overview on validated contracts ([f28428a](https://github.com/vibeunion/supacloud/commit/f28428ad9d2ec55d0c742f2fe539f1bc769e2fab))
* **web-console:** wire dashboard and project routes to validated contracts ([#1384](https://github.com/vibeunion/supacloud/issues/1384)) ([15f5913](https://github.com/vibeunion/supacloud/commit/15f5913516ca128dac03177533072bd1b7f5eb3d))


### Bug Fixes

* **management-api:** release scheduled function response bodies ([#1364](https://github.com/vibeunion/supacloud/issues/1364)) ([5c532e0](https://github.com/vibeunion/supacloud/commit/5c532e09ec34cd11172f6180233ab94dd315efa5))

## [0.83.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.82.0...management-api-v0.83.0) (2026-09-19)


### Features

* **tasks:** durable output replay, attempt fencing and quotas without gRPC ([#1356](https://github.com/vibeunion/supacloud/issues/1356)) ([6866b80](https://github.com/vibeunion/supacloud/commit/6866b808e99910ffe145788eb22f43bcf21b008e))

## [0.82.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.81.0...management-api-v0.82.0) (2026-09-16)


### Features

* **extensions:** manage canonical pgflow installation and pause state ([#1331](https://github.com/vibeunion/supacloud/issues/1331)) ([aa666eb](https://github.com/vibeunion/supacloud/commit/aa666eb48130508f39a41523d8aeefdf25912e9a))
* **management:** integrate pgflow execution with project tasks ([#1325](https://github.com/vibeunion/supacloud/issues/1325)) ([10e977c](https://github.com/vibeunion/supacloud/commit/10e977c42da0e945c60e0b90412f37d0fcc5e9ed))
* **worker:** add tenant-scoped pgflow runtime and shared PG18 installation ([#1329](https://github.com/vibeunion/supacloud/issues/1329)) ([5149870](https://github.com/vibeunion/supacloud/commit/51498703d15b2f3a6e4ec72e01177013b31a3068))

## [0.81.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.80.0...management-api-v0.81.0) (2026-09-15)


### Features

* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))

## [0.80.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.79.0...management-api-v0.80.0) (2026-09-14)


### Features

* **auth:** add project OAuth Server console and GoTrue admin proxy ([#1293](https://github.com/vibeunion/supacloud/issues/1293)) ([2cbc565](https://github.com/vibeunion/supacloud/commit/2cbc5657ee59d173869cbf36d979b14babd81e56))
* **hosting:** add frontend hosting environments, versions, and console ([#1292](https://github.com/vibeunion/supacloud/issues/1292)) ([4a5dc78](https://github.com/vibeunion/supacloud/commit/4a5dc78cbb827ff22e5b714c3311c377db44ea67))
* **management-api:** add PGMQ queue settings, batch ingestion, and queue governance ([#1291](https://github.com/vibeunion/supacloud/issues/1291)) ([8362642](https://github.com/vibeunion/supacloud/commit/8362642267c18f92beee2e3f5833eef3945651a0))
* **supacloud-js:** add durable workflow, command, artifact, and queue RPC client ([#1290](https://github.com/vibeunion/supacloud/issues/1290)) ([0183c74](https://github.com/vibeunion/supacloud/commit/0183c7441988902fcad98b25bd80b8cb15d254de))

## [0.79.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.78.1...management-api-v0.79.0) (2026-09-12)


### Features

* adopt Pigsty Silo MinIO fork, expose environment/version APIs, and storage upload constraints ([#1279](https://github.com/vibeunion/supacloud/issues/1279)) ([e47b25b](https://github.com/vibeunion/supacloud/commit/e47b25bdc61935e901f0e98b7eb2a84dcf221e89))
* **cli:** support configurable upload body limits for edge functions and host install ([#1274](https://github.com/vibeunion/supacloud/issues/1274)) ([5f9e85a](https://github.com/vibeunion/supacloud/commit/5f9e85aa502e06e739fa9e6d43e2bcc1f94d721a))
* **sdk:** support capabilities probing and storage upload constraints in supacloud-js ([#1277](https://github.com/vibeunion/supacloud/issues/1277)) ([c4eda8a](https://github.com/vibeunion/supacloud/commit/c4eda8a105535c37da09bb03f19ddee616257c47))


### Bug Fixes

* **edge-functions:** recover unacknowledged activation begin ([#1278](https://github.com/vibeunion/supacloud/issues/1278)) ([fab21dd](https://github.com/vibeunion/supacloud/commit/fab21dda8cedb927145876d50f5ce18be79087d0))

## [0.78.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.78.0...management-api-v0.78.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.78.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.77.1...management-api-v0.78.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.77.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.77.0...management-api-v0.77.1) (2026-09-09)


### Bug Fixes

* **management-api:** reconcile pg_graphql project entrypoint atomically ([#1234](https://github.com/vibeunion/supacloud/issues/1234)) ([4b6ba7d](https://github.com/vibeunion/supacloud/commit/4b6ba7d1e1b6eb8d836d4ff3c95cb221f2d9db32))

## [0.77.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.76.0...management-api-v0.77.0) (2026-09-08)


### Features

* **backup:** add isolated project restore drills and signed evidence ([#1217](https://github.com/vibeunion/supacloud/issues/1217)) ([e74b007](https://github.com/vibeunion/supacloud/commit/e74b0076d811df5f3d74b20703a88b596ecb7407))
* **functions:** publish atomic project release manifests ([#1215](https://github.com/vibeunion/supacloud/issues/1215)) ([e4c582f](https://github.com/vibeunion/supacloud/commit/e4c582f55a88e47cf4795cfe8e42b8672791dce8))


### Bug Fixes

* **management-api:** preserve application ACLs during runtime maintenance ([#1218](https://github.com/vibeunion/supacloud/issues/1218)) ([c60eb45](https://github.com/vibeunion/supacloud/commit/c60eb452f0e9ad713a74f9f2f95ee88a5310ce22))

## [0.76.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.75.1...management-api-v0.76.0) (2026-09-08)


### Features

* **observability:** trace request and background function execution ([#1212](https://github.com/vibeunion/supacloud/issues/1212)) ([589b1e8](https://github.com/vibeunion/supacloud/commit/589b1e8ac07ea9e91f4a486221a90bf952b2d92d))


### Bug Fixes

* **gateway:** preserve custom route CORS during reconciliation ([#1213](https://github.com/vibeunion/supacloud/issues/1213)) ([9fbfdd9](https://github.com/vibeunion/supacloud/commit/9fbfdd9e82ec29ace7034d429453512ab7952978))

## [0.75.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.75.0...management-api-v0.75.1) (2026-09-08)


### Bug Fixes

* **management-api:** keep request latency histogram cumulative ([#1209](https://github.com/vibeunion/supacloud/issues/1209)) ([1c137db](https://github.com/vibeunion/supacloud/commit/1c137db3fd3c7c88e8d20e94e00327d29c7baf17))

## [0.75.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.74.0...management-api-v0.75.0) (2026-09-06)


### Features

* **management-api:** add stateless MCP AI operations ([bf007f1](https://github.com/vibeunion/supacloud/commit/bf007f14e47f9ac31a2bb99518281ee409d27a9d))

## [0.74.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.73.2...management-api-v0.74.0) (2026-09-06)


### Features

* **management-api:** add generic release control contract ([#1180](https://github.com/vibeunion/supacloud/issues/1180)) ([0759b6b](https://github.com/vibeunion/supacloud/commit/0759b6b7175b24f2a676c8a632f2f94704b828de))

## [0.73.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.73.1...management-api-v0.73.2) (2026-09-06)


### Bug Fixes

* **management-api:** degrade project detail status probe failures ([#1167](https://github.com/vibeunion/supacloud/issues/1167)) ([d1e9f50](https://github.com/vibeunion/supacloud/commit/d1e9f50aec32b2d8ceaf83ae1092ecf90e9fecbd))

## [0.73.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.73.0...management-api-v0.73.1) (2026-09-05)


### Bug Fixes

* **management-api:** migrate legacy task authorities safely ([#1164](https://github.com/vibeunion/supacloud/issues/1164)) ([b21ae05](https://github.com/vibeunion/supacloud/commit/b21ae05bee4a2df9990c3dbc012f77ffd0cbbd3f))

## [0.73.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.72.0...management-api-v0.73.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))


### Bug Fixes

* **diagnostics:** respect embedded edge runtime mode ([#1158](https://github.com/vibeunion/supacloud/issues/1158)) ([e04ed1a](https://github.com/vibeunion/supacloud/commit/e04ed1af98e89ae58c9d748230de2d473ef4b5fd))

## [0.72.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.71.0...management-api-v0.72.0) (2026-09-04)


### Features

* **pgredis:** add extension policy and expired row cleanup ([#1141](https://github.com/vibeunion/supacloud/issues/1141)) ([6d0ea1d](https://github.com/vibeunion/supacloud/commit/6d0ea1de317bf1fee3f57771bee338fb7cff475d))

## [0.71.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.70.0...management-api-v0.71.0) (2026-09-04)


### Features

* **storage:** support conditional writes in JuiceFS S3 gateway ([#1135](https://github.com/vibeunion/supacloud/issues/1135)) ([9a06eb1](https://github.com/vibeunion/supacloud/commit/9a06eb1c1a747c3c43ce018a18b95233d77b6b5d))


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.70.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.69.1...management-api-v0.70.0) (2026-09-04)


### Features

* **database:** support database execute action and query mutation modes ([#1131](https://github.com/vibeunion/supacloud/issues/1131)) ([7f979b5](https://github.com/vibeunion/supacloud/commit/7f979b5531eb3ed91858ddcb308225c78eb17217))


### Bug Fixes

* **gateway:** include dependent frontend origins for shared auth ([#1128](https://github.com/vibeunion/supacloud/issues/1128)) ([0386724](https://github.com/vibeunion/supacloud/commit/03867247f5958663168581f71e9da5bdfbbbf697))


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.69.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.69.0...management-api-v0.69.1) (2026-09-03)


### Bug Fixes

* **management-api:** forward OPTIONS preflight to upstreams and preserve function CORS ([#1116](https://github.com/vibeunion/supacloud/issues/1116)) ([9d6ebd9](https://github.com/vibeunion/supacloud/commit/9d6ebd9ef62361af7987c031d1cf8a67aab99a79))
* **management-api:** grant BYPASSRLS to the project migration role ([#1118](https://github.com/vibeunion/supacloud/issues/1118)) ([be8619b](https://github.com/vibeunion/supacloud/commit/be8619b16d63c31573b872fb6157fa1a63c9faa1))

## [0.69.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.68.2...management-api-v0.69.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))


### Bug Fixes

* **management-api,cli:** tolerate legacy migration wrappers in project SQL policy ([fe56e62](https://github.com/vibeunion/supacloud/commit/fe56e626c5b622dfd05868199db4536cd28c5a57))
* **upgrade:** harden embedded edge source recovery ([bddfd25](https://github.com/vibeunion/supacloud/commit/bddfd259a18ce945442b6e888acca7da85d07d70))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))

## [0.68.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.68.1...management-api-v0.68.2) (2026-09-02)


### Bug Fixes

* **supacloud:** sync published CLI dependencies ([#1089](https://github.com/vibeunion/supacloud/issues/1089)) ([adc1503](https://github.com/vibeunion/supacloud/commit/adc1503e90aa91f82116f389602142bc9f19757e))

## [0.68.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.68.0...management-api-v0.68.1) (2026-09-02)


### Bug Fixes

* harden GoTrue upgrade runtime and CLI compatibility ([#1084](https://github.com/vibeunion/supacloud/issues/1084)) ([3ad2bac](https://github.com/vibeunion/supacloud/commit/3ad2bacad53cdff314d7120c77c9bffff067b2fe))

## [0.68.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.67.1...management-api-v0.68.0) (2026-09-02)


### Features

* add first-class Function capability and limit profiles ([e7d19b3](https://github.com/vibeunion/supacloud/commit/e7d19b394f72136f16c1a4b68fa14b710ca46617))


### Bug Fixes

* include realtime jwks for owner tenants ([#1076](https://github.com/vibeunion/supacloud/issues/1076)) ([de30e70](https://github.com/vibeunion/supacloud/commit/de30e70cc0f4810d39eb59526db03b9f62ebc948))

## [0.67.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.67.0...management-api-v0.67.1) (2026-09-01)


### Bug Fixes

* **management-api:** skip migrated function history at startup ([#1074](https://github.com/vibeunion/supacloud/issues/1074)) ([15f25d1](https://github.com/vibeunion/supacloud/commit/15f25d1e0e1dcfd17101d7b0985e11dab1db82f9))

## [0.67.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.66.1...management-api-v0.67.0) (2026-09-01)


### Features

* add first-class edge function framework adapters ([#1072](https://github.com/vibeunion/supacloud/issues/1072)) ([d99f3ea](https://github.com/vibeunion/supacloud/commit/d99f3ea04b333913ad97d302cd722048ea091f44))


### Bug Fixes

* **management-api:** isolate immutable function version reads ([#1073](https://github.com/vibeunion/supacloud/issues/1073)) ([1b5cce0](https://github.com/vibeunion/supacloud/commit/1b5cce0f09f8de2de70181eb4fc500334339e9dd))

## [0.66.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.66.0...management-api-v0.66.1) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.66.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.65.3...management-api-v0.66.0) (2026-08-28)


### Features

* **database:** add governance linter and RPC catalog ([#1048](https://github.com/vibeunion/supacloud/issues/1048)) ([c0d1192](https://github.com/vibeunion/supacloud/commit/c0d1192296420fb997766af1a134a227f1d205ad))

## [0.65.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.65.2...management-api-v0.65.3) (2026-08-23)


### Miscellaneous Chores

* **runtime:** upgrade Bun to 1.4.0 ([a1e4178](https://github.com/vibeunion/supacloud/commit/a1e4178c6a02127e4b71b0976d0f34a5a7940061))

## [0.65.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.65.1...management-api-v0.65.2) (2026-08-20)


### Bug Fixes

* **management-api:** serialize Caddy vars matchers ([#1028](https://github.com/vibeunion/supacloud/issues/1028)) ([97340a3](https://github.com/vibeunion/supacloud/commit/97340a3df6699f09f176a8ea9b88c7111df6b9e7))

## [0.65.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.65.0...management-api-v0.65.1) (2026-08-20)


### Bug Fixes

* **management-api:** release snapshot inspection locks ([#1025](https://github.com/vibeunion/supacloud/issues/1025)) ([70ca938](https://github.com/vibeunion/supacloud/commit/70ca93862ff75bc0c5a30b4c9ade35e86649f183))

## [0.65.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.64.0...management-api-v0.65.0) (2026-08-20)


### Features

* complete Lite application primitives and PowerSync profile ([#1017](https://github.com/vibeunion/supacloud/issues/1017)) ([134444f](https://github.com/vibeunion/supacloud/commit/134444f98d310f65bf376be1ef7bb92445701b6b))

## [0.64.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.63.0...management-api-v0.64.0) (2026-08-20)


### Features

* add application state and PowerSync readiness references ([#1015](https://github.com/vibeunion/supacloud/issues/1015)) ([7f6e11c](https://github.com/vibeunion/supacloud/commit/7f6e11c3ba1d43b948609cf47d8db96c615136c4))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.62.0...management-api-v0.63.0) (2026-08-20)


### Features

* **gateway:** support SPA fallback mode for custom static routes ([#1011](https://github.com/vibeunion/supacloud/issues/1011)) ([455bf23](https://github.com/vibeunion/supacloud/commit/455bf2348442b8c7fa3d2b3c76653ed5cd1fbc83))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.10...management-api-v0.62.0) (2026-08-19)


### Features

* **database:** harden migration safety and schema reloads ([#1000](https://github.com/vibeunion/supacloud/issues/1000)) ([dabebf8](https://github.com/vibeunion/supacloud/commit/dabebf8fddeaebc4fa5422959f9e631df7019cc1))


### Bug Fixes

* **auth:** normalize nullable GoTrue token columns ([#1006](https://github.com/vibeunion/supacloud/issues/1006)) ([0b699bb](https://github.com/vibeunion/supacloud/commit/0b699bb35a64dba652cc3fcabfa12ebaa51b28f0))
* **console:** fix overview navigation, dashboard table counts, and function build diagnostics ([5a689a9](https://github.com/vibeunion/supacloud/commit/5a689a9838b3ab140e58e07cd31e7af367c7f471))
* **gateway:** use Caddy scheme vars matcher for protocol-scoped routes ([b4c858d](https://github.com/vibeunion/supacloud/commit/b4c858d3b3b62379674fe5234fc689eea88980c7))

## [0.61.10](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.9...management-api-v0.61.10) (2026-08-19)


### Bug Fixes

* **edge-functions:** strip Deno type directives from runtime bundles ([25da878](https://github.com/vibeunion/supacloud/commit/25da878f4b54880515797e578eaafbd5276102fb))

## [0.61.9](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.8...management-api-v0.61.9) (2026-08-19)


### Bug Fixes

* **upgrade:** materialize private pgpass credential ([#991](https://github.com/vibeunion/supacloud/issues/991)) ([f0765b7](https://github.com/vibeunion/supacloud/commit/f0765b72c55611bca86ae26f503a96e47362bcb9))

## [0.61.8](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.7...management-api-v0.61.8) (2026-08-18)


### Bug Fixes

* **upgrade:** isolate generic control-plane backup ([#988](https://github.com/vibeunion/supacloud/issues/988)) ([fe73425](https://github.com/vibeunion/supacloud/commit/fe73425c5c1527740b287b9d083146b2c44e9cb6))

## [0.61.7](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.6...management-api-v0.61.7) (2026-08-18)


### Bug Fixes

* **upgrade:** preflight control-plane backup ([#985](https://github.com/vibeunion/supacloud/issues/985)) ([811c908](https://github.com/vibeunion/supacloud/commit/811c908b680e3ef0549ec9ec6b578284d065cad8))

## [0.61.6](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.5...management-api-v0.61.6) (2026-08-18)


### Bug Fixes

* **upgrade:** verify backup from a fresh descriptor ([49eeb77](https://github.com/vibeunion/supacloud/commit/49eeb770057aafce066278cbe4f6063c979b6b43))

## [0.61.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.4...management-api-v0.61.5) (2026-08-18)


### Bug Fixes

* **upgrade:** trust pinned pre-transfer edge release ([#979](https://github.com/vibeunion/supacloud/issues/979)) ([8f2e4fa](https://github.com/vibeunion/supacloud/commit/8f2e4fa597f984abecb8da51c787f1ce650b083d))

## [0.61.4](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.3...management-api-v0.61.4) (2026-08-18)


### Bug Fixes

* **upgrade:** back up control plane before migrations ([#977](https://github.com/vibeunion/supacloud/issues/977)) ([608d722](https://github.com/vibeunion/supacloud/commit/608d7225cfcfa98a157731a77f4a3767c38471c1))

## [0.61.3](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.2...management-api-v0.61.3) (2026-08-18)


### Bug Fixes

* **gateway:** add differential security rate limits ([#971](https://github.com/vibeunion/supacloud/issues/971)) ([e10988b](https://github.com/vibeunion/supacloud/commit/e10988b83c573e9945fdb77f93394bc05f3bb2f2))


### Miscellaneous Chores

* upgrade Pigsty default to v4.5.0 ([#967](https://github.com/vibeunion/supacloud/issues/967)) ([278d44e](https://github.com/vibeunion/supacloud/commit/278d44e56f2f445b51d373bdbe53662733a79d06))

## [0.61.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.1...management-api-v0.61.2) (2026-08-18)


### Bug Fixes

* **management:** map bun unique violations ([#964](https://github.com/vibeunion/supacloud/issues/964)) ([b1e7db1](https://github.com/vibeunion/supacloud/commit/b1e7db197acea1b948db23d9d06d69ab6d448b7e))
* **management:** normalize webhook replay timestamps ([#969](https://github.com/vibeunion/supacloud/issues/969)) ([9dc0d04](https://github.com/vibeunion/supacloud/commit/9dc0d04cc957421ccdd9677c2f038136bb0a2b72))

## [0.61.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.61.0...management-api-v0.61.1) (2026-08-18)


### Bug Fixes

* remediate auth management boundaries ([#957](https://github.com/vibeunion/supacloud/issues/957)) ([5d3cb0c](https://github.com/vibeunion/supacloud/commit/5d3cb0c2196f53acf76df30a0cb8eb32f005f6aa))
* resolve all GitHub Code Quality findings ([#952](https://github.com/vibeunion/supacloud/issues/952)) ([df0fb0c](https://github.com/vibeunion/supacloud/commit/df0fb0c53eb9a6424565bf39f1ce2f00ace429f1))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.60.6...management-api-v0.61.0) (2026-08-18)


### Features

* **cli:** add authoritative project endpoint projection ([9fb670b](https://github.com/vibeunion/supacloud/commit/9fb670b0391149fe6da91a69f4132b40c75c0ef2))


### Bug Fixes

* repair Grafana subpath during upgrades ([bf45087](https://github.com/vibeunion/supacloud/commit/bf4508756256ed620fbc2cb1271e27e560c055ca))

## [0.60.6](https://github.com/vibeunion/supacloud/compare/management-api-v0.60.5...management-api-v0.60.6) (2026-08-18)


### Miscellaneous Chores

* **realtime:** upgrade image to v2.129.0 ([#949](https://github.com/vibeunion/supacloud/issues/949)) ([6aba050](https://github.com/vibeunion/supacloud/commit/6aba0503d19b77d2154eda831a0a60d44cc3eb05))

## [0.60.5](https://github.com/vibeunion/supacloud/compare/management-api-v0.60.4...management-api-v0.60.5) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.60.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.60.3...management-api-v0.60.4) (2026-08-16)


### Bug Fixes

* **upgrade:** enforce no-new-privileges for legacy Management units ([#927](https://github.com/zuohuadong/supacloud/issues/927)) ([4aab90d](https://github.com/zuohuadong/supacloud/commit/4aab90d2463f631d40dd7c1fea2e97bcbcdbc0f8))

## [0.60.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.60.2...management-api-v0.60.3) (2026-08-15)


### Bug Fixes

* **management-api:** harden Postrust process attestation ([#923](https://github.com/zuohuadong/supacloud/issues/923)) ([033e8d9](https://github.com/zuohuadong/supacloud/commit/033e8d91b5cb3099a4279c0c89603b6fe200b8ff))

## [0.60.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.60.1...management-api-v0.60.2) (2026-08-15)


### Bug Fixes

* **upgrade:** deliver Postrust launcher transactionally ([#919](https://github.com/zuohuadong/supacloud/issues/919)) ([d800655](https://github.com/zuohuadong/supacloud/commit/d800655d04fcb48f6bc19ddf827a13dc1d29adce))

## [0.60.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.60.0...management-api-v0.60.1) (2026-08-15)


### Bug Fixes

* harden target-bound upgrade delivery ([#914](https://github.com/zuohuadong/supacloud/issues/914)) ([9d823b3](https://github.com/zuohuadong/supacloud/commit/9d823b3515f732c4a87d240fbdf05c9e9cfd0367))

## [0.60.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.59.0...management-api-v0.60.0) (2026-08-15)


### Features

* add project-scoped durable workflows ([#901](https://github.com/zuohuadong/supacloud/issues/901)) ([af4fbc2](https://github.com/zuohuadong/supacloud/commit/af4fbc257f18431f1ba68854ac8bdde03ec3af96))


### Bug Fixes

* **management-api:** sync realtime config schema ([#908](https://github.com/zuohuadong/supacloud/issues/908)) ([1248996](https://github.com/zuohuadong/supacloud/commit/124899650f90091f128d279c3f44008814295ee1))

## [0.59.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.58.2...management-api-v0.59.0) (2026-08-13)


### Features

* **management-api:** immutable frontend releases with deployment locks and durable Caddy bootstrap ([#890](https://github.com/zuohuadong/supacloud/issues/890)) ([b1a75f6](https://github.com/zuohuadong/supacloud/commit/b1a75f66b46db5ee9f651692aa9ce4fe00f794ef))

## [0.58.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.58.1...management-api-v0.58.2) (2026-08-12)


### Bug Fixes

* **edge-runtime:** enforce activation artifact integrity ([#887](https://github.com/zuohuadong/supacloud/issues/887)) ([5a0375e](https://github.com/zuohuadong/supacloud/commit/5a0375ee348a954beb5100b05f6c5c89e43486ec))

## [0.58.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.58.0...management-api-v0.58.1) (2026-08-12)


### Bug Fixes

* **management:** disable idle timeout for logical backups ([#886](https://github.com/zuohuadong/supacloud/issues/886)) ([82e61a1](https://github.com/zuohuadong/supacloud/commit/82e61a1a49c5caa686efadbd48efd2f87faa743d))

## [0.58.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.57.0...management-api-v0.58.0) (2026-08-12)


### Features

* **management-api:** add verified logical backups ([#879](https://github.com/zuohuadong/supacloud/issues/879)) ([de7da15](https://github.com/zuohuadong/supacloud/commit/de7da1510b71a71af7ebf2d2402394717c49ff9c))

## [0.57.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.56.0...management-api-v0.57.0) (2026-08-12)


### Features

* **runtime:** attest canonical activations ([#868](https://github.com/zuohuadong/supacloud/issues/868)) ([636433e](https://github.com/zuohuadong/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))

## [0.56.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.55.1...management-api-v0.56.0) (2026-08-12)


### Features

* add PostgreSQL cache data plane runtime ([f0c19f4](https://github.com/zuohuadong/supacloud/commit/f0c19f4f870bd0b26d453a67b8af76d609c53d64))
* **admin:** add verified physical backup receipts ([#820](https://github.com/zuohuadong/supacloud/issues/820)) ([7c99ace](https://github.com/zuohuadong/supacloud/commit/7c99ace90446881cca1903f62c0efdbbf2fbd2d1))
* **admin:** deliver project credentials securely ([#819](https://github.com/zuohuadong/supacloud/issues/819)) ([3307874](https://github.com/zuohuadong/supacloud/commit/33078744a42f49bf7e412ad3145f5374331d8756))
* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))
* **auth:** complete GoTrue platform controls ([5e5483e](https://github.com/zuohuadong/supacloud/commit/5e5483e91420ba240814cf7c85787c1cdebd7453))
* **auth:** complete GoTrue platform controls ([bc71998](https://github.com/zuohuadong/supacloud/commit/bc719989a5e28381f73a069df3d9fc03ca124bd3))
* **cache:** add pgredis control plane and console ([76000b8](https://github.com/zuohuadong/supacloud/commit/76000b862f0dda088244012f4915da9f9a1bd57a))
* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))
* **platform:** add durable project mutation journal ([#854](https://github.com/zuohuadong/supacloud/issues/854)) ([4dc089c](https://github.com/zuohuadong/supacloud/commit/4dc089c82ac31e7c3e33953f24552b98e2470012))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* address reported Studio and platform defects ([19656bb](https://github.com/zuohuadong/supacloud/commit/19656bb19f73ec94581cf38370fffaae8321378d))
* **admin:** add verified local upgrade transport ([#775](https://github.com/zuohuadong/supacloud/issues/775)) ([b4bfa99](https://github.com/zuohuadong/supacloud/commit/b4bfa99fa3fca2b4cb75057148c5f867d46bef47))
* **admin:** harden local upgrade reconciliation ([#778](https://github.com/zuohuadong/supacloud/issues/778)) ([2404912](https://github.com/zuohuadong/supacloud/commit/240491228fb63de8a9544153d6f9d1ae0d18e3f0))
* **auth:** classify unavailable database webhooks ([039b30e](https://github.com/zuohuadong/supacloud/commit/039b30efd03045b87be4289b25a11bed57ae5c42))
* **auth:** install official GoTrue archives ([68101df](https://github.com/zuohuadong/supacloud/commit/68101df6d998fc232c890f34a4a5c6a31f6760ec))
* **auth:** install official GoTrue archives ([c36dcd8](https://github.com/zuohuadong/supacloud/commit/c36dcd8942033cc90edd19c1f02c0a5c102e1ea9))
* **auth:** persist safe oauth authorization path ([bff2259](https://github.com/zuohuadong/supacloud/commit/bff2259475cd8036f5f602b81677d493d429aff2))
* **auth:** preserve GoTrue SAML provider contract ([#714](https://github.com/zuohuadong/supacloud/issues/714)) ([f1b8336](https://github.com/zuohuadong/supacloud/commit/f1b83367b92d07f4dfc442e0a0a4ecc07574a315))
* **auth:** preserve OpenAPI passkey defaults ([98a3c6a](https://github.com/zuohuadong/supacloud/commit/98a3c6a395c2e01c0414b3d99c30f537ff98a7c5))
* **auth:** sign proxied service-role credentials ([ab4fc0b](https://github.com/zuohuadong/supacloud/commit/ab4fc0b91d132268d65680a343382eca00572380))
* **auth:** sign proxied service-role credentials ([96bb4bd](https://github.com/zuohuadong/supacloud/commit/96bb4bd8eaae6bc84d7c81a64fe4cc036b1f79bc))
* **auth:** support empty encrypted secrets ([e7425df](https://github.com/zuohuadong/supacloud/commit/e7425df553cccc395a5a9936c8263126256fea1e))
* **auth:** support empty encrypted secrets ([f75b2db](https://github.com/zuohuadong/supacloud/commit/f75b2db47ffff190e6f4b9cc5eee6cb643620004))
* **auth:** validate standalone service-role bearers ([6243cdc](https://github.com/zuohuadong/supacloud/commit/6243cdcca86674c6fb3769b8c4265a69b2c701a9))
* **backups:** harden physical backup and PITR safety ([033a448](https://github.com/zuohuadong/supacloud/commit/033a448fcd655c3d28cf741736bb62c6c493760c))
* **backups:** verify completed pgbackrest backups ([da0ac82](https://github.com/zuohuadong/supacloud/commit/da0ac821305c51e430706cb6da793aef1c25a720))
* **backups:** verify completed pgBackRest backups ([3cfd1a1](https://github.com/zuohuadong/supacloud/commit/3cfd1a1704df4a54eab01e13c88e502f12ed7aac))
* **backup:** use configured postgres target ([73173c1](https://github.com/zuohuadong/supacloud/commit/73173c1c85466c21d3e6393719cf56c55988c17d))
* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **cache:** return disabled status without data plane ([0332dfe](https://github.com/zuohuadong/supacloud/commit/0332dfe29f9a79fca9fc15018d53314e615d04d2))
* **ci:** align migration contract and patch fast-uri ([7765e7f](https://github.com/zuohuadong/supacloud/commit/7765e7fe844be2f5fcab28854f83b5628b7bc552))
* **ci:** isolate auth migration secrets ([ab78968](https://github.com/zuohuadong/supacloud/commit/ab789680ed41f972d5ba865e278cc4785395b384))
* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **console:** resolve CNB issues 47 through 49 ([db734f1](https://github.com/zuohuadong/supacloud/commit/db734f17c68334b28bf7246289e616420e55f291))
* **database:** add migration-backed table creation ([#590](https://github.com/zuohuadong/supacloud/issues/590)) ([c7945f5](https://github.com/zuohuadong/supacloud/commit/c7945f5a349fc23f816075f70ab11b26afd52882))
* **db:** bound project connection pools ([8014961](https://github.com/zuohuadong/supacloud/commit/8014961ea91f5a4a5e8cb1a3070d71f25957c5b2))
* **db:** retain project query headroom ([66a352a](https://github.com/zuohuadong/supacloud/commit/66a352ad21527e5623dbfc16e6cc7b60eca0ca9a))
* **deps:** remediate high severity audits ([23a0af2](https://github.com/zuohuadong/supacloud/commit/23a0af2dd53b225764da23d182e9c66a13437b5b))
* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))
* **edge-runtime:** execute multi-file bundles from source dir ([#543](https://github.com/zuohuadong/supacloud/issues/543)) ([bc7d427](https://github.com/zuohuadong/supacloud/commit/bc7d427885abf8ca867740828aa6e5f09e18259a))
* **edge-runtime:** preserve listener ownership ([71ce079](https://github.com/zuohuadong/supacloud/commit/71ce079729fc9141bdb783d22c6b9ff5e39db0fd))
* **edge-runtime:** preserve listener ownership ([478a068](https://github.com/zuohuadong/supacloud/commit/478a0687faefbea40b1facc4bb2fee84496529b3))
* **edge-runtime:** prove embedded child readiness ownership ([f7ff0d2](https://github.com/zuohuadong/supacloud/commit/f7ff0d2fc90a2ceb0b74b8008fa86a3323e857f7))
* **edge:** avoid native storage port collision ([#609](https://github.com/zuohuadong/supacloud/issues/609)) ([4336832](https://github.com/zuohuadong/supacloud/commit/4336832e8038d945addcae4d59d295959b8b3edd))
* **edge:** harden embedded runtime privilege drop ([#600](https://github.com/zuohuadong/supacloud/issues/600)) ([38f5ad5](https://github.com/zuohuadong/supacloud/commit/38f5ad560e5603eaf26577e279474534e0ac2faa))
* **edge:** preserve source access for embedded privilege drop ([52875ea](https://github.com/zuohuadong/supacloud/commit/52875ea4650e0b66a2fabf4099b41123482e66a9))
* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))
* **functions:** contain stored version artifact paths ([#839](https://github.com/zuohuadong/supacloud/issues/839)) ([518252d](https://github.com/zuohuadong/supacloud/commit/518252d790f7bd9a47889f4cfe8d982cc41a00e2))
* **functions:** fail closed on activation readiness ([78af76b](https://github.com/zuohuadong/supacloud/commit/78af76bb07887bc54f6d3a0ac09407d7e95b3bce))
* **functions:** fail closed on activation readiness ([72424ee](https://github.com/zuohuadong/supacloud/commit/72424ee716549fd8f12c5b3c45b6f76ad41b175e))
* **functions:** fail closed on invalid version readback ([#843](https://github.com/zuohuadong/supacloud/issues/843)) ([329daae](https://github.com/zuohuadong/supacloud/commit/329daae3b6da7771663b6fc1025405e732ed2496))
* **functions:** preserve versions after rollback ([afc3161](https://github.com/zuohuadong/supacloud/commit/afc31614e164339dd65402521fa85c36fdaeaa6e))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* **functions:** validate runtime control acknowledgements ([4c24e95](https://github.com/zuohuadong/supacloud/commit/4c24e955fffc7247dbfebae677ab2fe8545d1e4a))
* **gateway:** preserve internal TLS for empty LAN address ([#536](https://github.com/zuohuadong/supacloud/issues/536)) ([96830c3](https://github.com/zuohuadong/supacloud/commit/96830c3c9afc15fec336401ebffdd0b378652e69))
* **gateway:** protect project-bound request headers ([#623](https://github.com/zuohuadong/supacloud/issues/623)) ([9c2dcf7](https://github.com/zuohuadong/supacloud/commit/9c2dcf7991df4440bc6ca4997592506b7ef73d85))
* harden project secrets and studio sessions ([#550](https://github.com/zuohuadong/supacloud/issues/550)) ([bdb840b](https://github.com/zuohuadong/supacloud/commit/bdb840bb23974c1cf2a850bd4066294242ccfc75))
* harden RLS tester catalog inspection ([5ee1ff9](https://github.com/zuohuadong/supacloud/commit/5ee1ff9af894969435c6cfb7d560173fea4a09ca))
* **health:** read Patroni cluster config ([393cc18](https://github.com/zuohuadong/supacloud/commit/393cc1864931450f64efa3a396dc324088bd5f3e))
* **health:** read Patroni cluster config ([#656](https://github.com/zuohuadong/supacloud/issues/656)) ([f23dae6](https://github.com/zuohuadong/supacloud/commit/f23dae6f38e532573f6294809b9f37ea356953c1))
* **install:** detect podman before docker to avoid podman-docker misc… ([e94268d](https://github.com/zuohuadong/supacloud/commit/e94268d258c3413b74e769b2ad32d8390ba13be2))
* **management-api:** bind organization JIT domains as arrays ([#717](https://github.com/zuohuadong/supacloud/issues/717)) ([c7aa000](https://github.com/zuohuadong/supacloud/commit/c7aa000046fed2edc9a53811042d68985e7a8f83))
* **management-api:** bind webhook events as PostgreSQL arrays ([#719](https://github.com/zuohuadong/supacloud/issues/719)) ([85581ec](https://github.com/zuohuadong/supacloud/commit/85581ecd88c2def65249356c5e8e168d08f76974))
* **management-api:** harden logical backup recovery ([ae2362e](https://github.com/zuohuadong/supacloud/commit/ae2362ef716497c6c0f4d6f1c880ca58863fb9e3))
* **management-api:** isolate standalone version command ([315bd4d](https://github.com/zuohuadong/supacloud/commit/315bd4d4824463ac02366b5a75f31bb6153887a2))
* **management-api:** list role assignments ([#715](https://github.com/zuohuadong/supacloud/issues/715)) ([157a3af](https://github.com/zuohuadong/supacloud/commit/157a3afd951d250ea9dc28e321c1c43545876993))
* **management-api:** make bootstrap migrations reliable ([51dbecc](https://github.com/zuohuadong/supacloud/commit/51dbecc88286933049835e5d8c89ed9ab22881e1))
* **management-api:** make ledger reconcile type-agnostic for bigint version columns ([#725](https://github.com/zuohuadong/supacloud/issues/725)) ([9ec7ee3](https://github.com/zuohuadong/supacloud/commit/9ec7ee39ef0beb9503019751359939a0309f466d))
* **management-api:** move audit backfill out of startup ([0650894](https://github.com/zuohuadong/supacloud/commit/0650894cde8a8fbf83a0e2130cd4679dd54de88f))
* **management-api:** move audit backfill out of startup ([c9d163f](https://github.com/zuohuadong/supacloud/commit/c9d163f17c92068b21584e684d396f6e726fdf21))
* **management-api:** order migration-owned sequences after tables ([d424bd7](https://github.com/zuohuadong/supacloud/commit/d424bd7ec90c874cb8f5f21e22af0234b52da255))
* **management-api:** order migration-owned sequences after tables ([35a05dd](https://github.com/zuohuadong/supacloud/commit/35a05dd6a80f4fbf49cf56e28567590fde03e34f))
* **management-api:** preserve SAML provider fields ([#713](https://github.com/zuohuadong/supacloud/issues/713)) ([8ced193](https://github.com/zuohuadong/supacloud/commit/8ced19345cbaee593b0bb344b3b4b9313b6bc140))
* **management-api:** prevent false-active bootstrap hangs ([04b41df](https://github.com/zuohuadong/supacloud/commit/04b41df53639c9b15b43620652ad74cb16d4f7d8))
* **management-api:** represent external auth runtime status ([#763](https://github.com/zuohuadong/supacloud/issues/763)) ([d247feb](https://github.com/zuohuadong/supacloud/commit/d247febc54bc201a357d4aa2005014ca4a6b850e))
* **management-api:** restrict storage service control ([#812](https://github.com/zuohuadong/supacloud/issues/812)) ([1abc3a2](https://github.com/zuohuadong/supacloud/commit/1abc3a25eb90ba88df2f1cec923bc875d7fc5023))
* **management-api:** tolerate bigint version columns in migration ledger ([5ad73ad](https://github.com/zuohuadong/supacloud/commit/5ad73ad6a400534d400b98512d89f208b53ac96c))
* **management-api:** use setpriv for backup commands in sandbox ([b9b7d48](https://github.com/zuohuadong/supacloud/commit/b9b7d48181974dab020dc88ec2db960dcb7a92e2))
* **management-api:** validate organization slugs ([#718](https://github.com/zuohuadong/supacloud/issues/718)) ([91c0f87](https://github.com/zuohuadong/supacloud/commit/91c0f871479b3d0d13910f34f822663f81e5caee))
* **management-api:** validate project database settings ([8299020](https://github.com/zuohuadong/supacloud/commit/82990208d0c77127d79d4c16f1819dec993d7444))
* **management-api:** validate project database settings ([be0a6f9](https://github.com/zuohuadong/supacloud/commit/be0a6f93ea547325881954bca2a4fced3d52a366))
* **management-api:** verify GoTrue hook runtime safely ([2e207c8](https://github.com/zuohuadong/supacloud/commit/2e207c8a90df453a6762acbddd7c872762d37a0a))
* **management:** disable external mutation reconciliation ([#864](https://github.com/zuohuadong/supacloud/issues/864)) ([c8a2ad1](https://github.com/zuohuadong/supacloud/commit/c8a2ad1de949d7b8b9caf5074e42212a4942f866))
* **migrations:** accept exact legacy ledger contents ([#532](https://github.com/zuohuadong/supacloud/issues/532)) ([0a86d3e](https://github.com/zuohuadong/supacloud/commit/0a86d3e00de8c9d8ca351650b97956ca4ab53ae5))
* **migrations:** preserve pooled prepared statements ([#537](https://github.com/zuohuadong/supacloud/issues/537)) ([5c56b9f](https://github.com/zuohuadong/supacloud/commit/5c56b9f602a3506426646877aaf008855de0308f))
* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))
* **observability:** expand VictoriaLogs systemd env ([#636](https://github.com/zuohuadong/supacloud/issues/636)) ([4073510](https://github.com/zuohuadong/supacloud/commit/407351066206e9d17164a5a6a510d695f6613056))
* **pages:** enable zip uploads and managed domains ([#611](https://github.com/zuohuadong/supacloud/issues/611)) ([eec9656](https://github.com/zuohuadong/supacloud/commit/eec9656c96f029ff24a267da6c2133cf8b35b84d))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))
* **platform:** close tenant provisioning security gaps ([e70e7f8](https://github.com/zuohuadong/supacloud/commit/e70e7f87e0250c08dc79abc65a4332340e823e36))
* **platform:** harden durable project mutations ([#863](https://github.com/zuohuadong/supacloud/issues/863)) ([b59867c](https://github.com/zuohuadong/supacloud/commit/b59867c249fa8c25756149c7cb06c06f15217abf))
* **platform:** harden tenant provisioning and auth runtime config ([ef73fa7](https://github.com/zuohuadong/supacloud/commit/ef73fa7e0060cfe14330b98f318293d16808f533))
* **platform:** harden tenant provisioning and realtime secrets ([fef9840](https://github.com/zuohuadong/supacloud/commit/fef984065533291ac1a36c133c556b2258f63c0a))
* **realtime:** centralize tenant capacity payload ([#634](https://github.com/zuohuadong/supacloud/issues/634)) ([3f0c26f](https://github.com/zuohuadong/supacloud/commit/3f0c26f450d91bf3c3085a3f3e38972808c82a07))
* **realtime:** dedupe auto-attached triggers ([3dbafc8](https://github.com/zuohuadong/supacloud/commit/3dbafc897af3b01cc3da4990545627d5b113f9e4))
* **realtime:** dedupe auto-attached triggers ([c1803fd](https://github.com/zuohuadong/supacloud/commit/c1803fdadea0e923972269930b299237d23a2a31))
* **realtime:** delegate schema objects to upstream migrations ([4c64c6b](https://github.com/zuohuadong/supacloud/commit/4c64c6b62b0d8524ba428f31e1027032386d2db9))
* **realtime:** delegate schema objects to upstream migrations ([8ab9a80](https://github.com/zuohuadong/supacloud/commit/8ab9a8054f759f9ea0db78976b78499c97179874))
* **realtime:** preserve notify invoker permissions ([eab0184](https://github.com/zuohuadong/supacloud/commit/eab01841cf87be56d839874ed468a957d20eaf9b))
* **realtime:** prevent oversized notify rollback ([721f78e](https://github.com/zuohuadong/supacloud/commit/721f78efa0ac32d95b90c74f1148e6c758f366e3))
* **realtime:** prevent oversized NOTIFY rollback ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))
* **realtime:** prevent oversized NOTIFY rollback ([#504](https://github.com/zuohuadong/supacloud/issues/504)) ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))
* repair cache, backup, and table setup workflows ([#668](https://github.com/zuohuadong/supacloud/issues/668)) ([66df4a0](https://github.com/zuohuadong/supacloud/commit/66df4a029a4f4d553dddd3cd3b8c27af45eae387))
* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* resolve remaining Studio issue regressions ([#615](https://github.com/zuohuadong/supacloud/issues/615)) ([8ee3a9f](https://github.com/zuohuadong/supacloud/commit/8ee3a9f492fd32977496af5b94b4b93dddb4ba26))
* run scheduled functions from serialized project config ([bff3423](https://github.com/zuohuadong/supacloud/commit/bff3423a43c27792bd74a20dda97dafa8a0948f5))
* **runtime:** align GoTrue v2.195.0 across installers, CI, and Compose ([#742](https://github.com/zuohuadong/supacloud/issues/742)) ([de95062](https://github.com/zuohuadong/supacloud/commit/de9506219a6a308676a8cdba1e5372a2e2f3529a))
* **runtime:** bound gotrue database pool ([c651bc5](https://github.com/zuohuadong/supacloud/commit/c651bc5661976fa947906237e237e874cfe87005))
* **runtime:** bound gotrue database pool ([1413dcd](https://github.com/zuohuadong/supacloud/commit/1413dcd313dfcc8373bf44cc55d47b7d1d809c00))
* **runtime:** make pool reconciliation fail safe ([6489579](https://github.com/zuohuadong/supacloud/commit/6489579c2ad928cc269cb3de5df2589fda526b43))
* **runtime:** migrate canonical legacy postrust pools ([#646](https://github.com/zuohuadong/supacloud/issues/646)) ([52704f1](https://github.com/zuohuadong/supacloud/commit/52704f1801e827879b73e43f169de75c20863498))
* **runtime:** use capacity-safe database pools ([4cb533d](https://github.com/zuohuadong/supacloud/commit/4cb533d2b46754978fdb1abf1e9263b100b124be))
* **runtime:** use capacity-safe database pools ([deddf9f](https://github.com/zuohuadong/supacloud/commit/deddf9ff3fbf85678c422336f7ba85638125b016))
* **security:** harden tenant unit provisioning ([57e3c41](https://github.com/zuohuadong/supacloud/commit/57e3c417939837a3721caefd7161aec96bbc63ea))
* **security:** isolate frontend environment files ([cb44a69](https://github.com/zuohuadong/supacloud/commit/cb44a69b4ace2eea1d4489f73374ae470bfae5c3))
* **storage:** complete Studio file management ([#589](https://github.com/zuohuadong/supacloud/issues/589)) ([2ad0b88](https://github.com/zuohuadong/supacloud/commit/2ad0b8865f93aab2444011ebad7cc21f6c5bca28))
* **storage:** expose ETag through CORS ([f78ba5f](https://github.com/zuohuadong/supacloud/commit/f78ba5f197a17a6d1ecfbad7e84e0be17a75ebf3))
* **storage:** expose ETag through CORS ([0e02eff](https://github.com/zuohuadong/supacloud/commit/0e02eff6c66cb651064e3aed85a3add6ec79894e))
* **storage:** persist Studio bucket metadata ([d4ec9f0](https://github.com/zuohuadong/supacloud/commit/d4ec9f0e6d2b61eef817e79ee44094a5c23284b7))
* **storage:** persist Studio bucket metadata ([e4e3139](https://github.com/zuohuadong/supacloud/commit/e4e3139aa7bdf4642a50bd7f74cfcec01532a40d))
* **studio:** repair tenant database access and routes ([#548](https://github.com/zuohuadong/supacloud/issues/548)) ([ef6eada](https://github.com/zuohuadong/supacloud/commit/ef6eada525db800973510f9e93fac3ec47698585))
* **studio:** restore Auth user management ([#577](https://github.com/zuohuadong/supacloud/issues/577)) ([d51a321](https://github.com/zuohuadong/supacloud/commit/d51a32123b489f36f0b2ca703e13f41cc4851d0c))
* **systemd:** preserve PostgreSQL pid ownership ([49bbeac](https://github.com/zuohuadong/supacloud/commit/49bbeac5a4b031a52b4297ee9cdbdd170e845950))
* **systemd:** preserve PostgreSQL pid ownership ([cc7880e](https://github.com/zuohuadong/supacloud/commit/cc7880e1667d7b3c76f5136cd74256ff9fce07f0))
* **task-worker:** avoid transient FAILED state for retryable task failures ([#722](https://github.com/zuohuadong/supacloud/issues/722)) ([90ced9b](https://github.com/zuohuadong/supacloud/commit/90ced9b60dd380bb42c05557ecd8e88f42573322))
* **task-worker:** re-queue failed provisioning tasks and continue pipeline after realtime failure ([#720](https://github.com/zuohuadong/supacloud/issues/720)) ([d5e8145](https://github.com/zuohuadong/supacloud/commit/d5e814544c9470dcd153f2af4517d60101dc5e09))
* **upgrade:** add verified offline release bundles ([#773](https://github.com/zuohuadong/supacloud/issues/773)) ([e87331e](https://github.com/zuohuadong/supacloud/commit/e87331eab943f341edebc972c4d8c1f2b7294073))
* **upgrade:** bound stalled bootstrap transfers ([#770](https://github.com/zuohuadong/supacloud/issues/770)) ([e34a6e4](https://github.com/zuohuadong/supacloud/commit/e34a6e4a4f7762393de7f60a2f67da9984877a15))
* **upgrade:** harden offline verification lifecycle ([#785](https://github.com/zuohuadong/supacloud/issues/785)) ([6d52088](https://github.com/zuohuadong/supacloud/commit/6d5208803d1668d95747f0a4fb8efd9cd8e7f813))
* **upgrade:** pin checkpoint verification to metadata database ([e5574e9](https://github.com/zuohuadong/supacloud/commit/e5574e91cbd1a90fc86a6712cec46623db685f11))
* **upgrade:** pin Sigstore root for offline verification ([#789](https://github.com/zuohuadong/supacloud/issues/789)) ([4bb67ca](https://github.com/zuohuadong/supacloud/commit/4bb67caf318710d825ee7dd950bbd8a3be71db27))
* **upgrade:** provision Edge Runtime account ([2d6f1ba](https://github.com/zuohuadong/supacloud/commit/2d6f1ba68edec48c9e594e5da612c6a8fe23f8da))
* **upgrade:** use a JSONL attestation bundle ([#762](https://github.com/zuohuadong/supacloud/issues/762)) ([37c05f0](https://github.com/zuohuadong/supacloud/commit/37c05f0820f31722c0d7b19f4195df957ba03d85))
* **upgrade:** verify external runtime asset transactions ([#748](https://github.com/zuohuadong/supacloud/issues/748)) ([62156a9](https://github.com/zuohuadong/supacloud/commit/62156a90399094f4975d9ea5732a4d31209b9b6e))
* **upgrade:** verify public attestations offline ([#760](https://github.com/zuohuadong/supacloud/issues/760)) ([172476c](https://github.com/zuohuadong/supacloud/commit/172476cd91d38d6c55ba31daf06cc9bf112c63b8))
* **upgrade:** verify public attestations offline ([#765](https://github.com/zuohuadong/supacloud/issues/765)) ([60380af](https://github.com/zuohuadong/supacloud/commit/60380aff9ae7df1eaf3529a5b38d2c637c935fcf))
* **upgrade:** verify the active management binary ([#626](https://github.com/zuohuadong/supacloud/issues/626)) ([c1b6d27](https://github.com/zuohuadong/supacloud/commit/c1b6d27aa0b264a999cc005f8f0e647ec1063821))


### Elegance & Refactoring

* **admin:** adopt scoped svadmin providers ([#856](https://github.com/zuohuadong/supacloud/issues/856)) ([6b019d3](https://github.com/zuohuadong/supacloud/commit/6b019d3ac22d74ddbe75184a4b37257d25575a96))


### Documentation

* **upgrade:** refresh component compatibility notes ([#624](https://github.com/zuohuadong/supacloud/issues/624)) ([33c359b](https://github.com/zuohuadong/supacloud/commit/33c359b2094c6092c4e353db0b8aa80a76d69839))


### Miscellaneous Chores

* bump supabase/gotrue from v2.193.0 to v2.193.1 ([#575](https://github.com/zuohuadong/supacloud/issues/575)) ([9b49cbb](https://github.com/zuohuadong/supacloud/commit/9b49cbb4a73c5818b05b39113261c9c57a8bc07c))
* **deps:** bump @svadmin/core in /packages/management-api ([#568](https://github.com/zuohuadong/supacloud/issues/568)) ([ecd39c6](https://github.com/zuohuadong/supacloud/commit/ecd39c63c9e3c6792c7a6d760e459a70ff3d98ab))
* **deps:** bump nanoid from 6.0.0 to 6.0.1 in /packages/management-api ([181cfcd](https://github.com/zuohuadong/supacloud/commit/181cfcd289ad6d3f30563308b95506b0d935fcc1))
* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))
* **realtime:** bump image to v2.121.1 ([ac80a62](https://github.com/zuohuadong/supacloud/commit/ac80a62e6cbe7335635890d14b98a9bf0882b147))
* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([e55dbcb](https://github.com/zuohuadong/supacloud/commit/e55dbcb5df06cc3211b6ef89d153b0d10c591c1e))
* release main ([330eaf7](https://github.com/zuohuadong/supacloud/commit/330eaf73b97a2692e80202e9c6886a5d5cf3c1c4))
* release main ([16b475a](https://github.com/zuohuadong/supacloud/commit/16b475a725aa5a902c81c995a4bfccdfc345ea54))
* release main ([da1a54d](https://github.com/zuohuadong/supacloud/commit/da1a54d68151e6cdefb699c28fe2551f182e86ff))
* release main ([0ab3ca1](https://github.com/zuohuadong/supacloud/commit/0ab3ca11dba0316dd31ddc123ced497ca460795f))
* release main ([fac53ca](https://github.com/zuohuadong/supacloud/commit/fac53ca02906676502cded4620b47a05465a7c5d))
* release main ([00bf23d](https://github.com/zuohuadong/supacloud/commit/00bf23d2c371b4ba4ddb31f20bb289c769848e06))
* release main ([4781f6b](https://github.com/zuohuadong/supacloud/commit/4781f6b7dc53750c8285d60118789556d7aedc57))
* release main ([3dc2012](https://github.com/zuohuadong/supacloud/commit/3dc201268e59860c2020065fa8061f7c4a5d2e2e))
* release main ([16ae999](https://github.com/zuohuadong/supacloud/commit/16ae999d8590be7ed49978c59d113b96cbcdcd02))
* release main ([42814ec](https://github.com/zuohuadong/supacloud/commit/42814ec127a1f51c2f14865cbbff158d229bd8f5))
* release main ([cde3140](https://github.com/zuohuadong/supacloud/commit/cde314041a48213c4fb05c99851d7b27804e9b9b))
* release main ([30837f4](https://github.com/zuohuadong/supacloud/commit/30837f4fe460603d96e8a7fae206b932bc101a08))
* release main ([7bfc03d](https://github.com/zuohuadong/supacloud/commit/7bfc03d6d9f374f531c58e46fecd94744a4dea03))
* release main ([5af0b0e](https://github.com/zuohuadong/supacloud/commit/5af0b0ed1e2727f06589debfe0f447eb45bd90d7))
* release main ([30ecbcf](https://github.com/zuohuadong/supacloud/commit/30ecbcf713d675428b63965b4cbbedad03b96baa))
* release main ([4d565ce](https://github.com/zuohuadong/supacloud/commit/4d565ce50be832a0bf95ac3a2390db6b572dfb40))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([5e20533](https://github.com/zuohuadong/supacloud/commit/5e2053310cfb324629932caa8b246cb154159281))
* release main ([23d96d9](https://github.com/zuohuadong/supacloud/commit/23d96d96b1b6391faf61c010ae5543b8cde2623b))
* release main ([94ad9bf](https://github.com/zuohuadong/supacloud/commit/94ad9bf72b4442f37215b920a97c77dcce89dd07))
* release main ([f9f07c8](https://github.com/zuohuadong/supacloud/commit/f9f07c8d1a47a00e83f9f5ae397c7237ada26911))
* release main ([8c91221](https://github.com/zuohuadong/supacloud/commit/8c912216ace830aa7e2821c29e4147e6f3709ba5))
* release main ([309e3b1](https://github.com/zuohuadong/supacloud/commit/309e3b13f763bb95541247526c9a6b3bbd3a0862))
* release main ([304d80b](https://github.com/zuohuadong/supacloud/commit/304d80bff43718fa4f57afbc4865ed8698224c67))
* release main ([f51a898](https://github.com/zuohuadong/supacloud/commit/f51a8986709b66405c7aa723850e642baf431083))
* release main ([33146c1](https://github.com/zuohuadong/supacloud/commit/33146c1c1057c54ff6683723fc0379d36a1303a5))
* release main ([021a668](https://github.com/zuohuadong/supacloud/commit/021a66833a215a8838d9b71803da0f577f904b30))
* release main ([8826dc3](https://github.com/zuohuadong/supacloud/commit/8826dc3fa3cc0f72d883a76378e7ec39900fa05d))
* release main ([558c0f9](https://github.com/zuohuadong/supacloud/commit/558c0f915f652740c6a338fd8283d2c968937d26))
* release main ([2a5087f](https://github.com/zuohuadong/supacloud/commit/2a5087fa501bfe9625a48c44773ba9a4528155ef))
* release main ([d2c300a](https://github.com/zuohuadong/supacloud/commit/d2c300adf233e06df334b4cc1f8a1168518fc29b))
* release main ([8652b7f](https://github.com/zuohuadong/supacloud/commit/8652b7ff2ab32167eabf04e96d2ea1e0973be2c9))
* release main ([0a955fa](https://github.com/zuohuadong/supacloud/commit/0a955fa32f4e1e4b122de18ff1cbb47673dd364e))
* release main ([fb9b867](https://github.com/zuohuadong/supacloud/commit/fb9b867bafe6c3c0330c43b863dc508709bee667))
* release main ([1ade31d](https://github.com/zuohuadong/supacloud/commit/1ade31d9b40432c54f9e969d46da0deabe52c335))
* release main ([656b21f](https://github.com/zuohuadong/supacloud/commit/656b21f7a6769ad597082eac5900a5f3e874d3f7))
* release main ([5fbda7c](https://github.com/zuohuadong/supacloud/commit/5fbda7c3305a76f730b57641aa0b7ae6fb58ecd1))
* release main ([a75ab7f](https://github.com/zuohuadong/supacloud/commit/a75ab7f82da41d463bc48d86849dbb62ca5beba6))
* release main ([8ac9eff](https://github.com/zuohuadong/supacloud/commit/8ac9effcb0f19a04ee2e06b55351f85480fa665a))
* release main ([7574d4e](https://github.com/zuohuadong/supacloud/commit/7574d4e532426ced25f18b2607614c6000824ba3))
* release main ([3db7cdd](https://github.com/zuohuadong/supacloud/commit/3db7cdd53badd5c0c218117f445d3fb99e65eb50))
* release main ([a09362e](https://github.com/zuohuadong/supacloud/commit/a09362efad6b26b7c9d20c28373ea60953f9d5db))
* release main ([fd8f1e4](https://github.com/zuohuadong/supacloud/commit/fd8f1e4f77ff23c16a915d54c0e263fdd231b63f))
* release main ([c2a0911](https://github.com/zuohuadong/supacloud/commit/c2a091190ccd6865145fe1e9f12ab8a6dd3fc10c))
* release main ([b8227d8](https://github.com/zuohuadong/supacloud/commit/b8227d88e9566818d0990274760f3324dfe000ee))
* release main ([19a8650](https://github.com/zuohuadong/supacloud/commit/19a86509e03054161de9950cd303056b82c4aa42))
* release main ([653b3e1](https://github.com/zuohuadong/supacloud/commit/653b3e1ceb747d9d1f550ef7a14981a83457173e))
* release main ([c01074c](https://github.com/zuohuadong/supacloud/commit/c01074c88682dae0283de60b991a86d2a391c9eb))
* release main ([#494](https://github.com/zuohuadong/supacloud/issues/494)) ([4ee3d7a](https://github.com/zuohuadong/supacloud/commit/4ee3d7ac1a4fbb05ccfc1ff923f4447c4cd5f712))
* release main ([#505](https://github.com/zuohuadong/supacloud/issues/505)) ([8ac9eff](https://github.com/zuohuadong/supacloud/commit/8ac9effcb0f19a04ee2e06b55351f85480fa665a))
* release main ([#521](https://github.com/zuohuadong/supacloud/issues/521)) ([1230bf3](https://github.com/zuohuadong/supacloud/commit/1230bf3a6d1db6885c67da140d4ef318ec8cdec3))
* release main ([#549](https://github.com/zuohuadong/supacloud/issues/549)) ([e55ea10](https://github.com/zuohuadong/supacloud/commit/e55ea10a1a0ec8d6476632d89d8a3a2cd84c8a8f))
* release main ([#551](https://github.com/zuohuadong/supacloud/issues/551)) ([35deb25](https://github.com/zuohuadong/supacloud/commit/35deb256e11cd076954dc69693c5ae61c9a10cff))
* release main ([#556](https://github.com/zuohuadong/supacloud/issues/556)) ([f68f1f1](https://github.com/zuohuadong/supacloud/commit/f68f1f1b3bd676d5b70c85f3371bdb18bb4e0678))
* release main ([#578](https://github.com/zuohuadong/supacloud/issues/578)) ([c4f06a1](https://github.com/zuohuadong/supacloud/commit/c4f06a19ebf7f08b2a9517abaa35f0ccf19c4836))
* release main ([#592](https://github.com/zuohuadong/supacloud/issues/592)) ([6f468a6](https://github.com/zuohuadong/supacloud/commit/6f468a617fcb0b26f195018157b9c3a6b8069aec))
* release main ([#597](https://github.com/zuohuadong/supacloud/issues/597)) ([5b8575c](https://github.com/zuohuadong/supacloud/commit/5b8575ca084cc3b44ecfbe9d19e7a81c71efe31e))
* release main ([#606](https://github.com/zuohuadong/supacloud/issues/606)) ([321326a](https://github.com/zuohuadong/supacloud/commit/321326a24b0b293158beba790dfa1a5839648ee9))
* release main ([#616](https://github.com/zuohuadong/supacloud/issues/616)) ([887d17b](https://github.com/zuohuadong/supacloud/commit/887d17b2a4f19929d0f48e45c2dbd4e900154026))
* release main ([#617](https://github.com/zuohuadong/supacloud/issues/617)) ([45e6527](https://github.com/zuohuadong/supacloud/commit/45e6527d49329903237a6298bfefce27ed1466d4))
* release main ([#622](https://github.com/zuohuadong/supacloud/issues/622)) ([d81ed5b](https://github.com/zuohuadong/supacloud/commit/d81ed5b3459e115a5ba64aa48dbf74f9600eea19))
* release main ([#625](https://github.com/zuohuadong/supacloud/issues/625)) ([df3aa8e](https://github.com/zuohuadong/supacloud/commit/df3aa8e90b1c6c3393b0e09061b4d5dc1d32bb97))
* release main ([#628](https://github.com/zuohuadong/supacloud/issues/628)) ([9bc278f](https://github.com/zuohuadong/supacloud/commit/9bc278f19184debbd89d0b930d421a3f4d72e4f4))
* release main ([#641](https://github.com/zuohuadong/supacloud/issues/641)) ([80c6b6b](https://github.com/zuohuadong/supacloud/commit/80c6b6be2ac968869c52b180e6c9fdc8a8b816bf))
* release main ([#645](https://github.com/zuohuadong/supacloud/issues/645)) ([a148c4c](https://github.com/zuohuadong/supacloud/commit/a148c4cfac2bde8ec62913616fbb7841dc909caa))
* release main ([#653](https://github.com/zuohuadong/supacloud/issues/653)) ([029b22e](https://github.com/zuohuadong/supacloud/commit/029b22e053f12ad28a0a760518d19e96f1f7f395))
* release main ([#657](https://github.com/zuohuadong/supacloud/issues/657)) ([26270ff](https://github.com/zuohuadong/supacloud/commit/26270ffbf4da724ddc429e4fc32be05698eaf61f))
* release main ([#659](https://github.com/zuohuadong/supacloud/issues/659)) ([5903f87](https://github.com/zuohuadong/supacloud/commit/5903f878bf7efd24e41d266b63c73c7e3720eaa6))
* release main ([#689](https://github.com/zuohuadong/supacloud/issues/689)) ([0d82b3d](https://github.com/zuohuadong/supacloud/commit/0d82b3d1e7fd9cfe4a6142c97402dea6e5876cbb))
* release main ([#721](https://github.com/zuohuadong/supacloud/issues/721)) ([b4d4c78](https://github.com/zuohuadong/supacloud/commit/b4d4c78432300df5cad1ea1de446a092c941ad48))
* release main ([#724](https://github.com/zuohuadong/supacloud/issues/724)) ([dc546df](https://github.com/zuohuadong/supacloud/commit/dc546dfa75018408e938ff78c9f3b6024fad480d))
* release main ([#726](https://github.com/zuohuadong/supacloud/issues/726)) ([d328c76](https://github.com/zuohuadong/supacloud/commit/d328c766214e6d56a95cbe0097ec192f3a843611))
* release main ([#740](https://github.com/zuohuadong/supacloud/issues/740)) ([fd53276](https://github.com/zuohuadong/supacloud/commit/fd53276d5c4200a8c96da260935740c903f0638b))
* release main ([#743](https://github.com/zuohuadong/supacloud/issues/743)) ([b0f49ac](https://github.com/zuohuadong/supacloud/commit/b0f49acb432c271944d78ee908282b21554f80da))
* release main ([#746](https://github.com/zuohuadong/supacloud/issues/746)) ([216dd76](https://github.com/zuohuadong/supacloud/commit/216dd76ea36c521ebad31356ba0924be5626a924))
* release main ([#752](https://github.com/zuohuadong/supacloud/issues/752)) ([a08fb8b](https://github.com/zuohuadong/supacloud/commit/a08fb8bf52d2819a2e699b1c6da3fcb40f764864))
* release main ([#761](https://github.com/zuohuadong/supacloud/issues/761)) ([92b45ed](https://github.com/zuohuadong/supacloud/commit/92b45ed27a3e0af4a8dc35bf4dead9415fe1ef9f))
* release main ([#766](https://github.com/zuohuadong/supacloud/issues/766)) ([828a20b](https://github.com/zuohuadong/supacloud/commit/828a20b16ec8de8c1beecf620d96ace10914832d))
* release main ([#774](https://github.com/zuohuadong/supacloud/issues/774)) ([0d78f7f](https://github.com/zuohuadong/supacloud/commit/0d78f7ff02819f382c7b87c9bf3796fbff30c972))
* release main ([#777](https://github.com/zuohuadong/supacloud/issues/777)) ([c7f8599](https://github.com/zuohuadong/supacloud/commit/c7f859984f9982214058a1dbee3f025cd47cba49))
* release main ([#786](https://github.com/zuohuadong/supacloud/issues/786)) ([6ef3273](https://github.com/zuohuadong/supacloud/commit/6ef3273061655fa2ab1c39c6b44eac6b11bacf08))
* release main ([#791](https://github.com/zuohuadong/supacloud/issues/791)) ([f152d93](https://github.com/zuohuadong/supacloud/commit/f152d934a6285d3c255461d9d7cd2256d333c386))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#814](https://github.com/zuohuadong/supacloud/issues/814)) ([5e99377](https://github.com/zuohuadong/supacloud/commit/5e99377cc1cb8fa2e48565c2fc551d03131914b0))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* release main ([#841](https://github.com/zuohuadong/supacloud/issues/841)) ([83a0367](https://github.com/zuohuadong/supacloud/commit/83a03676f5d2334523c8c52d646e875467256b10))
* release main ([#858](https://github.com/zuohuadong/supacloud/issues/858)) ([7cd1d59](https://github.com/zuohuadong/supacloud/commit/7cd1d59a743a01d385020cdbec6b6af41534a276))
* release main ([#862](https://github.com/zuohuadong/supacloud/issues/862)) ([8b745af](https://github.com/zuohuadong/supacloud/commit/8b745af77c4d36d49bec57e4b13f57cf65e6a795))
* **release:** bump auth platform versions ([394b7e1](https://github.com/zuohuadong/supacloud/commit/394b7e119d2ab17e4221687824c73fb1a0bdf26a))

## [0.55.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.55.0...management-api-v0.55.1) (2026-08-12)


### Bug Fixes

* **platform:** harden durable project mutations ([#863](https://github.com/zuohuadong/supacloud/issues/863)) ([b59867c](https://github.com/zuohuadong/supacloud/commit/b59867c249fa8c25756149c7cb06c06f15217abf))

## [0.55.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.54.0...management-api-v0.55.0) (2026-08-11)


### Features

* **platform:** add durable project mutation journal ([#854](https://github.com/zuohuadong/supacloud/issues/854)) ([4dc089c](https://github.com/zuohuadong/supacloud/commit/4dc089c82ac31e7c3e33953f24552b98e2470012))


### Elegance & Refactoring

* **admin:** adopt scoped svadmin providers ([#856](https://github.com/zuohuadong/supacloud/issues/856)) ([6b019d3](https://github.com/zuohuadong/supacloud/commit/6b019d3ac22d74ddbe75184a4b37257d25575a96))

## [0.54.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.53.1...management-api-v0.54.0) (2026-08-11)


### Features

* add PostgreSQL cache data plane runtime ([f0c19f4](https://github.com/zuohuadong/supacloud/commit/f0c19f4f870bd0b26d453a67b8af76d609c53d64))
* **admin:** add verified physical backup receipts ([#820](https://github.com/zuohuadong/supacloud/issues/820)) ([7c99ace](https://github.com/zuohuadong/supacloud/commit/7c99ace90446881cca1903f62c0efdbbf2fbd2d1))
* **admin:** deliver project credentials securely ([#819](https://github.com/zuohuadong/supacloud/issues/819)) ([3307874](https://github.com/zuohuadong/supacloud/commit/33078744a42f49bf7e412ad3145f5374331d8756))
* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))
* **auth:** apply canonical session policies through managed runtimes ([#480](https://github.com/zuohuadong/supacloud/issues/480)) ([8982f47](https://github.com/zuohuadong/supacloud/commit/8982f47551b794569f61012758dddc362b317711))
* **auth:** complete GoTrue platform controls ([5e5483e](https://github.com/zuohuadong/supacloud/commit/5e5483e91420ba240814cf7c85787c1cdebd7453))
* **auth:** complete GoTrue platform controls ([bc71998](https://github.com/zuohuadong/supacloud/commit/bc719989a5e28381f73a069df3d9fc03ca124bd3))
* **cache:** add pgredis control plane and console ([76000b8](https://github.com/zuohuadong/supacloud/commit/76000b862f0dda088244012f4915da9f9a1bd57a))
* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))
* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* address reported Studio and platform defects ([19656bb](https://github.com/zuohuadong/supacloud/commit/19656bb19f73ec94581cf38370fffaae8321378d))
* **admin:** add verified local upgrade transport ([#775](https://github.com/zuohuadong/supacloud/issues/775)) ([b4bfa99](https://github.com/zuohuadong/supacloud/commit/b4bfa99fa3fca2b4cb75057148c5f867d46bef47))
* **admin:** harden local upgrade reconciliation ([#778](https://github.com/zuohuadong/supacloud/issues/778)) ([2404912](https://github.com/zuohuadong/supacloud/commit/240491228fb63de8a9544153d6f9d1ae0d18e3f0))
* **auth:** classify unavailable database webhooks ([039b30e](https://github.com/zuohuadong/supacloud/commit/039b30efd03045b87be4289b25a11bed57ae5c42))
* **auth:** install official GoTrue archives ([68101df](https://github.com/zuohuadong/supacloud/commit/68101df6d998fc232c890f34a4a5c6a31f6760ec))
* **auth:** install official GoTrue archives ([c36dcd8](https://github.com/zuohuadong/supacloud/commit/c36dcd8942033cc90edd19c1f02c0a5c102e1ea9))
* **auth:** persist safe oauth authorization path ([bff2259](https://github.com/zuohuadong/supacloud/commit/bff2259475cd8036f5f602b81677d493d429aff2))
* **auth:** preserve GoTrue SAML provider contract ([#714](https://github.com/zuohuadong/supacloud/issues/714)) ([f1b8336](https://github.com/zuohuadong/supacloud/commit/f1b83367b92d07f4dfc442e0a0a4ecc07574a315))
* **auth:** preserve OpenAPI passkey defaults ([98a3c6a](https://github.com/zuohuadong/supacloud/commit/98a3c6a395c2e01c0414b3d99c30f537ff98a7c5))
* **auth:** sign proxied service-role credentials ([ab4fc0b](https://github.com/zuohuadong/supacloud/commit/ab4fc0b91d132268d65680a343382eca00572380))
* **auth:** sign proxied service-role credentials ([96bb4bd](https://github.com/zuohuadong/supacloud/commit/96bb4bd8eaae6bc84d7c81a64fe4cc036b1f79bc))
* **auth:** support empty encrypted secrets ([e7425df](https://github.com/zuohuadong/supacloud/commit/e7425df553cccc395a5a9936c8263126256fea1e))
* **auth:** support empty encrypted secrets ([f75b2db](https://github.com/zuohuadong/supacloud/commit/f75b2db47ffff190e6f4b9cc5eee6cb643620004))
* **auth:** validate standalone service-role bearers ([6243cdc](https://github.com/zuohuadong/supacloud/commit/6243cdcca86674c6fb3769b8c4265a69b2c701a9))
* backfill migration ledger timestamps ([710f29a](https://github.com/zuohuadong/supacloud/commit/710f29a11a97b29ea731c57aa77bec5ad5f25249))
* **backups:** harden physical backup and PITR safety ([033a448](https://github.com/zuohuadong/supacloud/commit/033a448fcd655c3d28cf741736bb62c6c493760c))
* **backups:** verify completed pgbackrest backups ([da0ac82](https://github.com/zuohuadong/supacloud/commit/da0ac821305c51e430706cb6da793aef1c25a720))
* **backups:** verify completed pgBackRest backups ([3cfd1a1](https://github.com/zuohuadong/supacloud/commit/3cfd1a1704df4a54eab01e13c88e502f12ed7aac))
* **backup:** use configured postgres target ([73173c1](https://github.com/zuohuadong/supacloud/commit/73173c1c85466c21d3e6393719cf56c55988c17d))
* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **cache:** return disabled status without data plane ([0332dfe](https://github.com/zuohuadong/supacloud/commit/0332dfe29f9a79fca9fc15018d53314e615d04d2))
* **ci:** align migration contract and patch fast-uri ([7765e7f](https://github.com/zuohuadong/supacloud/commit/7765e7fe844be2f5fcab28854f83b5628b7bc552))
* **ci:** isolate auth migration secrets ([ab78968](https://github.com/zuohuadong/supacloud/commit/ab789680ed41f972d5ba865e278cc4785395b384))
* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **console:** resolve CNB issues 47 through 49 ([db734f1](https://github.com/zuohuadong/supacloud/commit/db734f17c68334b28bf7246289e616420e55f291))
* **database:** add migration-backed table creation ([#590](https://github.com/zuohuadong/supacloud/issues/590)) ([c7945f5](https://github.com/zuohuadong/supacloud/commit/c7945f5a349fc23f816075f70ab11b26afd52882))
* **db:** bound project connection pools ([8014961](https://github.com/zuohuadong/supacloud/commit/8014961ea91f5a4a5e8cb1a3070d71f25957c5b2))
* **db:** retain project query headroom ([66a352a](https://github.com/zuohuadong/supacloud/commit/66a352ad21527e5623dbfc16e6cc7b60eca0ca9a))
* **deps:** remediate high severity audits ([23a0af2](https://github.com/zuohuadong/supacloud/commit/23a0af2dd53b225764da23d182e9c66a13437b5b))
* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))
* **edge-runtime:** execute multi-file bundles from source dir ([#543](https://github.com/zuohuadong/supacloud/issues/543)) ([bc7d427](https://github.com/zuohuadong/supacloud/commit/bc7d427885abf8ca867740828aa6e5f09e18259a))
* **edge-runtime:** preserve listener ownership ([71ce079](https://github.com/zuohuadong/supacloud/commit/71ce079729fc9141bdb783d22c6b9ff5e39db0fd))
* **edge-runtime:** preserve listener ownership ([478a068](https://github.com/zuohuadong/supacloud/commit/478a0687faefbea40b1facc4bb2fee84496529b3))
* **edge-runtime:** prove embedded child readiness ownership ([f7ff0d2](https://github.com/zuohuadong/supacloud/commit/f7ff0d2fc90a2ceb0b74b8008fa86a3323e857f7))
* **edge:** avoid native storage port collision ([#609](https://github.com/zuohuadong/supacloud/issues/609)) ([4336832](https://github.com/zuohuadong/supacloud/commit/4336832e8038d945addcae4d59d295959b8b3edd))
* **edge:** harden embedded runtime privilege drop ([#600](https://github.com/zuohuadong/supacloud/issues/600)) ([38f5ad5](https://github.com/zuohuadong/supacloud/commit/38f5ad560e5603eaf26577e279474534e0ac2faa))
* **edge:** preserve source access for embedded privilege drop ([52875ea](https://github.com/zuohuadong/supacloud/commit/52875ea4650e0b66a2fabf4099b41123482e66a9))
* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))
* **functions:** contain stored version artifact paths ([#839](https://github.com/zuohuadong/supacloud/issues/839)) ([518252d](https://github.com/zuohuadong/supacloud/commit/518252d790f7bd9a47889f4cfe8d982cc41a00e2))
* **functions:** fail closed on activation readiness ([78af76b](https://github.com/zuohuadong/supacloud/commit/78af76bb07887bc54f6d3a0ac09407d7e95b3bce))
* **functions:** fail closed on activation readiness ([72424ee](https://github.com/zuohuadong/supacloud/commit/72424ee716549fd8f12c5b3c45b6f76ad41b175e))
* **functions:** fail closed on invalid version readback ([#843](https://github.com/zuohuadong/supacloud/issues/843)) ([329daae](https://github.com/zuohuadong/supacloud/commit/329daae3b6da7771663b6fc1025405e732ed2496))
* **functions:** preserve versions after rollback ([afc3161](https://github.com/zuohuadong/supacloud/commit/afc31614e164339dd65402521fa85c36fdaeaa6e))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* **functions:** validate runtime control acknowledgements ([4c24e95](https://github.com/zuohuadong/supacloud/commit/4c24e955fffc7247dbfebae677ab2fe8545d1e4a))
* **gateway:** preserve internal TLS for empty LAN address ([#536](https://github.com/zuohuadong/supacloud/issues/536)) ([96830c3](https://github.com/zuohuadong/supacloud/commit/96830c3c9afc15fec336401ebffdd0b378652e69))
* **gateway:** protect project-bound request headers ([#623](https://github.com/zuohuadong/supacloud/issues/623)) ([9c2dcf7](https://github.com/zuohuadong/supacloud/commit/9c2dcf7991df4440bc6ca4997592506b7ef73d85))
* harden Caddy config publishing ([d727840](https://github.com/zuohuadong/supacloud/commit/d727840c55cb8b51a17c0a8979e14d3080866ec3))
* harden project secrets and studio sessions ([#550](https://github.com/zuohuadong/supacloud/issues/550)) ([bdb840b](https://github.com/zuohuadong/supacloud/commit/bdb840bb23974c1cf2a850bd4066294242ccfc75))
* harden RLS tester catalog inspection ([5ee1ff9](https://github.com/zuohuadong/supacloud/commit/5ee1ff9af894969435c6cfb7d560173fea4a09ca))
* **health:** read Patroni cluster config ([393cc18](https://github.com/zuohuadong/supacloud/commit/393cc1864931450f64efa3a396dc324088bd5f3e))
* **health:** read Patroni cluster config ([#656](https://github.com/zuohuadong/supacloud/issues/656)) ([f23dae6](https://github.com/zuohuadong/supacloud/commit/f23dae6f38e532573f6294809b9f37ea356953c1))
* **install:** detect podman before docker to avoid podman-docker misc… ([e94268d](https://github.com/zuohuadong/supacloud/commit/e94268d258c3413b74e769b2ad32d8390ba13be2))
* **management-api:** bind organization JIT domains as arrays ([#717](https://github.com/zuohuadong/supacloud/issues/717)) ([c7aa000](https://github.com/zuohuadong/supacloud/commit/c7aa000046fed2edc9a53811042d68985e7a8f83))
* **management-api:** bind webhook events as PostgreSQL arrays ([#719](https://github.com/zuohuadong/supacloud/issues/719)) ([85581ec](https://github.com/zuohuadong/supacloud/commit/85581ecd88c2def65249356c5e8e168d08f76974))
* **management-api:** harden logical backup recovery ([ae2362e](https://github.com/zuohuadong/supacloud/commit/ae2362ef716497c6c0f4d6f1c880ca58863fb9e3))
* **management-api:** isolate standalone version command ([315bd4d](https://github.com/zuohuadong/supacloud/commit/315bd4d4824463ac02366b5a75f31bb6153887a2))
* **management-api:** list role assignments ([#715](https://github.com/zuohuadong/supacloud/issues/715)) ([157a3af](https://github.com/zuohuadong/supacloud/commit/157a3afd951d250ea9dc28e321c1c43545876993))
* **management-api:** make bootstrap migrations reliable ([51dbecc](https://github.com/zuohuadong/supacloud/commit/51dbecc88286933049835e5d8c89ed9ab22881e1))
* **management-api:** make ledger reconcile type-agnostic for bigint version columns ([#725](https://github.com/zuohuadong/supacloud/issues/725)) ([9ec7ee3](https://github.com/zuohuadong/supacloud/commit/9ec7ee39ef0beb9503019751359939a0309f466d))
* **management-api:** move audit backfill out of startup ([0650894](https://github.com/zuohuadong/supacloud/commit/0650894cde8a8fbf83a0e2130cd4679dd54de88f))
* **management-api:** move audit backfill out of startup ([c9d163f](https://github.com/zuohuadong/supacloud/commit/c9d163f17c92068b21584e684d396f6e726fdf21))
* **management-api:** order migration-owned sequences after tables ([d424bd7](https://github.com/zuohuadong/supacloud/commit/d424bd7ec90c874cb8f5f21e22af0234b52da255))
* **management-api:** order migration-owned sequences after tables ([35a05dd](https://github.com/zuohuadong/supacloud/commit/35a05dd6a80f4fbf49cf56e28567590fde03e34f))
* **management-api:** preserve SAML provider fields ([#713](https://github.com/zuohuadong/supacloud/issues/713)) ([8ced193](https://github.com/zuohuadong/supacloud/commit/8ced19345cbaee593b0bb344b3b4b9313b6bc140))
* **management-api:** prevent false-active bootstrap hangs ([04b41df](https://github.com/zuohuadong/supacloud/commit/04b41df53639c9b15b43620652ad74cb16d4f7d8))
* **management-api:** represent external auth runtime status ([#763](https://github.com/zuohuadong/supacloud/issues/763)) ([d247feb](https://github.com/zuohuadong/supacloud/commit/d247febc54bc201a357d4aa2005014ca4a6b850e))
* **management-api:** restrict storage service control ([#812](https://github.com/zuohuadong/supacloud/issues/812)) ([1abc3a2](https://github.com/zuohuadong/supacloud/commit/1abc3a25eb90ba88df2f1cec923bc875d7fc5023))
* **management-api:** tolerate bigint version columns in migration ledger ([5ad73ad](https://github.com/zuohuadong/supacloud/commit/5ad73ad6a400534d400b98512d89f208b53ac96c))
* **management-api:** use setpriv for backup commands in sandbox ([b9b7d48](https://github.com/zuohuadong/supacloud/commit/b9b7d48181974dab020dc88ec2db960dcb7a92e2))
* **management-api:** validate organization slugs ([#718](https://github.com/zuohuadong/supacloud/issues/718)) ([91c0f87](https://github.com/zuohuadong/supacloud/commit/91c0f871479b3d0d13910f34f822663f81e5caee))
* **management-api:** validate project database settings ([8299020](https://github.com/zuohuadong/supacloud/commit/82990208d0c77127d79d4c16f1819dec993d7444))
* **management-api:** validate project database settings ([be0a6f9](https://github.com/zuohuadong/supacloud/commit/be0a6f93ea547325881954bca2a4fced3d52a366))
* **management-api:** verify GoTrue hook runtime safely ([2e207c8](https://github.com/zuohuadong/supacloud/commit/2e207c8a90df453a6762acbddd7c872762d37a0a))
* **migrations:** accept exact legacy ledger contents ([#532](https://github.com/zuohuadong/supacloud/issues/532)) ([0a86d3e](https://github.com/zuohuadong/supacloud/commit/0a86d3e00de8c9d8ca351650b97956ca4ab53ae5))
* **migrations:** preserve pooled prepared statements ([#537](https://github.com/zuohuadong/supacloud/issues/537)) ([5c56b9f](https://github.com/zuohuadong/supacloud/commit/5c56b9f602a3506426646877aaf008855de0308f))
* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))
* **observability:** expand VictoriaLogs systemd env ([#636](https://github.com/zuohuadong/supacloud/issues/636)) ([4073510](https://github.com/zuohuadong/supacloud/commit/407351066206e9d17164a5a6a510d695f6613056))
* **pages:** enable zip uploads and managed domains ([#611](https://github.com/zuohuadong/supacloud/issues/611)) ([eec9656](https://github.com/zuohuadong/supacloud/commit/eec9656c96f029ff24a267da6c2133cf8b35b84d))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))
* **platform:** close tenant provisioning security gaps ([e70e7f8](https://github.com/zuohuadong/supacloud/commit/e70e7f87e0250c08dc79abc65a4332340e823e36))
* **platform:** harden tenant provisioning and auth runtime config ([ef73fa7](https://github.com/zuohuadong/supacloud/commit/ef73fa7e0060cfe14330b98f318293d16808f533))
* **platform:** harden tenant provisioning and realtime secrets ([fef9840](https://github.com/zuohuadong/supacloud/commit/fef984065533291ac1a36c133c556b2258f63c0a))
* **realtime:** centralize tenant capacity payload ([#634](https://github.com/zuohuadong/supacloud/issues/634)) ([3f0c26f](https://github.com/zuohuadong/supacloud/commit/3f0c26f450d91bf3c3085a3f3e38972808c82a07))
* **realtime:** dedupe auto-attached triggers ([3dbafc8](https://github.com/zuohuadong/supacloud/commit/3dbafc897af3b01cc3da4990545627d5b113f9e4))
* **realtime:** dedupe auto-attached triggers ([c1803fd](https://github.com/zuohuadong/supacloud/commit/c1803fdadea0e923972269930b299237d23a2a31))
* **realtime:** delegate schema objects to upstream migrations ([4c64c6b](https://github.com/zuohuadong/supacloud/commit/4c64c6b62b0d8524ba428f31e1027032386d2db9))
* **realtime:** delegate schema objects to upstream migrations ([8ab9a80](https://github.com/zuohuadong/supacloud/commit/8ab9a8054f759f9ea0db78976b78499c97179874))
* **realtime:** preserve notify invoker permissions ([eab0184](https://github.com/zuohuadong/supacloud/commit/eab01841cf87be56d839874ed468a957d20eaf9b))
* **realtime:** prevent oversized notify rollback ([721f78e](https://github.com/zuohuadong/supacloud/commit/721f78efa0ac32d95b90c74f1148e6c758f366e3))
* **realtime:** prevent oversized NOTIFY rollback ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))
* **realtime:** prevent oversized NOTIFY rollback ([#504](https://github.com/zuohuadong/supacloud/issues/504)) ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))
* repair cache, backup, and table setup workflows ([#668](https://github.com/zuohuadong/supacloud/issues/668)) ([66df4a0](https://github.com/zuohuadong/supacloud/commit/66df4a029a4f4d553dddd3cd3b8c27af45eae387))
* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* resolve remaining Studio issue regressions ([#615](https://github.com/zuohuadong/supacloud/issues/615)) ([8ee3a9f](https://github.com/zuohuadong/supacloud/commit/8ee3a9f492fd32977496af5b94b4b93dddb4ba26))
* run scheduled functions from serialized project config ([bff3423](https://github.com/zuohuadong/supacloud/commit/bff3423a43c27792bd74a20dda97dafa8a0948f5))
* **runtime:** align GoTrue v2.195.0 across installers, CI, and Compose ([#742](https://github.com/zuohuadong/supacloud/issues/742)) ([de95062](https://github.com/zuohuadong/supacloud/commit/de9506219a6a308676a8cdba1e5372a2e2f3529a))
* **runtime:** bound gotrue database pool ([c651bc5](https://github.com/zuohuadong/supacloud/commit/c651bc5661976fa947906237e237e874cfe87005))
* **runtime:** bound gotrue database pool ([1413dcd](https://github.com/zuohuadong/supacloud/commit/1413dcd313dfcc8373bf44cc55d47b7d1d809c00))
* **runtime:** make pool reconciliation fail safe ([6489579](https://github.com/zuohuadong/supacloud/commit/6489579c2ad928cc269cb3de5df2589fda526b43))
* **runtime:** migrate canonical legacy postrust pools ([#646](https://github.com/zuohuadong/supacloud/issues/646)) ([52704f1](https://github.com/zuohuadong/supacloud/commit/52704f1801e827879b73e43f169de75c20863498))
* **runtime:** use capacity-safe database pools ([4cb533d](https://github.com/zuohuadong/supacloud/commit/4cb533d2b46754978fdb1abf1e9263b100b124be))
* **runtime:** use capacity-safe database pools ([deddf9f](https://github.com/zuohuadong/supacloud/commit/deddf9ff3fbf85678c422336f7ba85638125b016))
* **security:** harden tenant unit provisioning ([57e3c41](https://github.com/zuohuadong/supacloud/commit/57e3c417939837a3721caefd7161aec96bbc63ea))
* **security:** isolate frontend environment files ([cb44a69](https://github.com/zuohuadong/supacloud/commit/cb44a69b4ace2eea1d4489f73374ae470bfae5c3))
* **storage:** complete Studio file management ([#589](https://github.com/zuohuadong/supacloud/issues/589)) ([2ad0b88](https://github.com/zuohuadong/supacloud/commit/2ad0b8865f93aab2444011ebad7cc21f6c5bca28))
* **storage:** expose ETag through CORS ([f78ba5f](https://github.com/zuohuadong/supacloud/commit/f78ba5f197a17a6d1ecfbad7e84e0be17a75ebf3))
* **storage:** expose ETag through CORS ([0e02eff](https://github.com/zuohuadong/supacloud/commit/0e02eff6c66cb651064e3aed85a3add6ec79894e))
* **storage:** persist Studio bucket metadata ([d4ec9f0](https://github.com/zuohuadong/supacloud/commit/d4ec9f0e6d2b61eef817e79ee44094a5c23284b7))
* **storage:** persist Studio bucket metadata ([e4e3139](https://github.com/zuohuadong/supacloud/commit/e4e3139aa7bdf4642a50bd7f74cfcec01532a40d))
* **studio:** repair tenant database access and routes ([#548](https://github.com/zuohuadong/supacloud/issues/548)) ([ef6eada](https://github.com/zuohuadong/supacloud/commit/ef6eada525db800973510f9e93fac3ec47698585))
* **studio:** restore Auth user management ([#577](https://github.com/zuohuadong/supacloud/issues/577)) ([d51a321](https://github.com/zuohuadong/supacloud/commit/d51a32123b489f36f0b2ca703e13f41cc4851d0c))
* support bigint migration ledgers ([6e63228](https://github.com/zuohuadong/supacloud/commit/6e63228e09541d73bedbf82fcff93f0152a68e62))
* **systemd:** preserve PostgreSQL pid ownership ([49bbeac](https://github.com/zuohuadong/supacloud/commit/49bbeac5a4b031a52b4297ee9cdbdd170e845950))
* **systemd:** preserve PostgreSQL pid ownership ([cc7880e](https://github.com/zuohuadong/supacloud/commit/cc7880e1667d7b3c76f5136cd74256ff9fce07f0))
* **task-worker:** avoid transient FAILED state for retryable task failures ([#722](https://github.com/zuohuadong/supacloud/issues/722)) ([90ced9b](https://github.com/zuohuadong/supacloud/commit/90ced9b60dd380bb42c05557ecd8e88f42573322))
* **task-worker:** re-queue failed provisioning tasks and continue pipeline after realtime failure ([#720](https://github.com/zuohuadong/supacloud/issues/720)) ([d5e8145](https://github.com/zuohuadong/supacloud/commit/d5e814544c9470dcd153f2af4517d60101dc5e09))
* **upgrade:** add verified offline release bundles ([#773](https://github.com/zuohuadong/supacloud/issues/773)) ([e87331e](https://github.com/zuohuadong/supacloud/commit/e87331eab943f341edebc972c4d8c1f2b7294073))
* **upgrade:** bound stalled bootstrap transfers ([#770](https://github.com/zuohuadong/supacloud/issues/770)) ([e34a6e4](https://github.com/zuohuadong/supacloud/commit/e34a6e4a4f7762393de7f60a2f67da9984877a15))
* **upgrade:** harden offline verification lifecycle ([#785](https://github.com/zuohuadong/supacloud/issues/785)) ([6d52088](https://github.com/zuohuadong/supacloud/commit/6d5208803d1668d95747f0a4fb8efd9cd8e7f813))
* **upgrade:** pin checkpoint verification to metadata database ([e5574e9](https://github.com/zuohuadong/supacloud/commit/e5574e91cbd1a90fc86a6712cec46623db685f11))
* **upgrade:** pin Sigstore root for offline verification ([#789](https://github.com/zuohuadong/supacloud/issues/789)) ([4bb67ca](https://github.com/zuohuadong/supacloud/commit/4bb67caf318710d825ee7dd950bbd8a3be71db27))
* **upgrade:** provision Edge Runtime account ([2d6f1ba](https://github.com/zuohuadong/supacloud/commit/2d6f1ba68edec48c9e594e5da612c6a8fe23f8da))
* **upgrade:** use a JSONL attestation bundle ([#762](https://github.com/zuohuadong/supacloud/issues/762)) ([37c05f0](https://github.com/zuohuadong/supacloud/commit/37c05f0820f31722c0d7b19f4195df957ba03d85))
* **upgrade:** verify external runtime asset transactions ([#748](https://github.com/zuohuadong/supacloud/issues/748)) ([62156a9](https://github.com/zuohuadong/supacloud/commit/62156a90399094f4975d9ea5732a4d31209b9b6e))
* **upgrade:** verify public attestations offline ([#760](https://github.com/zuohuadong/supacloud/issues/760)) ([172476c](https://github.com/zuohuadong/supacloud/commit/172476cd91d38d6c55ba31daf06cc9bf112c63b8))
* **upgrade:** verify public attestations offline ([#765](https://github.com/zuohuadong/supacloud/issues/765)) ([60380af](https://github.com/zuohuadong/supacloud/commit/60380aff9ae7df1eaf3529a5b38d2c637c935fcf))
* **upgrade:** verify the active management binary ([#626](https://github.com/zuohuadong/supacloud/issues/626)) ([c1b6d27](https://github.com/zuohuadong/supacloud/commit/c1b6d27aa0b264a999cc005f8f0e647ec1063821))
* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))


### Documentation

* **upgrade:** refresh component compatibility notes ([#624](https://github.com/zuohuadong/supacloud/issues/624)) ([33c359b](https://github.com/zuohuadong/supacloud/commit/33c359b2094c6092c4e353db0b8aa80a76d69839))


### Miscellaneous Chores

* bump supabase/gotrue from v2.193.0 to v2.193.1 ([#575](https://github.com/zuohuadong/supacloud/issues/575)) ([9b49cbb](https://github.com/zuohuadong/supacloud/commit/9b49cbb4a73c5818b05b39113261c9c57a8bc07c))
* **deps:** bump @svadmin/core in /packages/management-api ([#568](https://github.com/zuohuadong/supacloud/issues/568)) ([ecd39c6](https://github.com/zuohuadong/supacloud/commit/ecd39c63c9e3c6792c7a6d760e459a70ff3d98ab))
* **deps:** bump nanoid from 6.0.0 to 6.0.1 in /packages/management-api ([181cfcd](https://github.com/zuohuadong/supacloud/commit/181cfcd289ad6d3f30563308b95506b0d935fcc1))
* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))
* **realtime:** bump image to v2.121.1 ([ac80a62](https://github.com/zuohuadong/supacloud/commit/ac80a62e6cbe7335635890d14b98a9bf0882b147))
* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([e55dbcb](https://github.com/zuohuadong/supacloud/commit/e55dbcb5df06cc3211b6ef89d153b0d10c591c1e))
* release main ([330eaf7](https://github.com/zuohuadong/supacloud/commit/330eaf73b97a2692e80202e9c6886a5d5cf3c1c4))
* release main ([16b475a](https://github.com/zuohuadong/supacloud/commit/16b475a725aa5a902c81c995a4bfccdfc345ea54))
* release main ([da1a54d](https://github.com/zuohuadong/supacloud/commit/da1a54d68151e6cdefb699c28fe2551f182e86ff))
* release main ([0ab3ca1](https://github.com/zuohuadong/supacloud/commit/0ab3ca11dba0316dd31ddc123ced497ca460795f))
* release main ([fac53ca](https://github.com/zuohuadong/supacloud/commit/fac53ca02906676502cded4620b47a05465a7c5d))
* release main ([00bf23d](https://github.com/zuohuadong/supacloud/commit/00bf23d2c371b4ba4ddb31f20bb289c769848e06))
* release main ([4781f6b](https://github.com/zuohuadong/supacloud/commit/4781f6b7dc53750c8285d60118789556d7aedc57))
* release main ([3dc2012](https://github.com/zuohuadong/supacloud/commit/3dc201268e59860c2020065fa8061f7c4a5d2e2e))
* release main ([16ae999](https://github.com/zuohuadong/supacloud/commit/16ae999d8590be7ed49978c59d113b96cbcdcd02))
* release main ([42814ec](https://github.com/zuohuadong/supacloud/commit/42814ec127a1f51c2f14865cbbff158d229bd8f5))
* release main ([cde3140](https://github.com/zuohuadong/supacloud/commit/cde314041a48213c4fb05c99851d7b27804e9b9b))
* release main ([30837f4](https://github.com/zuohuadong/supacloud/commit/30837f4fe460603d96e8a7fae206b932bc101a08))
* release main ([7bfc03d](https://github.com/zuohuadong/supacloud/commit/7bfc03d6d9f374f531c58e46fecd94744a4dea03))
* release main ([5af0b0e](https://github.com/zuohuadong/supacloud/commit/5af0b0ed1e2727f06589debfe0f447eb45bd90d7))
* release main ([30ecbcf](https://github.com/zuohuadong/supacloud/commit/30ecbcf713d675428b63965b4cbbedad03b96baa))
* release main ([4d565ce](https://github.com/zuohuadong/supacloud/commit/4d565ce50be832a0bf95ac3a2390db6b572dfb40))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([5e20533](https://github.com/zuohuadong/supacloud/commit/5e2053310cfb324629932caa8b246cb154159281))
* release main ([23d96d9](https://github.com/zuohuadong/supacloud/commit/23d96d96b1b6391faf61c010ae5543b8cde2623b))
* release main ([94ad9bf](https://github.com/zuohuadong/supacloud/commit/94ad9bf72b4442f37215b920a97c77dcce89dd07))
* release main ([f9f07c8](https://github.com/zuohuadong/supacloud/commit/f9f07c8d1a47a00e83f9f5ae397c7237ada26911))
* release main ([8c91221](https://github.com/zuohuadong/supacloud/commit/8c912216ace830aa7e2821c29e4147e6f3709ba5))
* release main ([309e3b1](https://github.com/zuohuadong/supacloud/commit/309e3b13f763bb95541247526c9a6b3bbd3a0862))
* release main ([304d80b](https://github.com/zuohuadong/supacloud/commit/304d80bff43718fa4f57afbc4865ed8698224c67))
* release main ([f51a898](https://github.com/zuohuadong/supacloud/commit/f51a8986709b66405c7aa723850e642baf431083))
* release main ([33146c1](https://github.com/zuohuadong/supacloud/commit/33146c1c1057c54ff6683723fc0379d36a1303a5))
* release main ([021a668](https://github.com/zuohuadong/supacloud/commit/021a66833a215a8838d9b71803da0f577f904b30))
* release main ([8826dc3](https://github.com/zuohuadong/supacloud/commit/8826dc3fa3cc0f72d883a76378e7ec39900fa05d))
* release main ([558c0f9](https://github.com/zuohuadong/supacloud/commit/558c0f915f652740c6a338fd8283d2c968937d26))
* release main ([2a5087f](https://github.com/zuohuadong/supacloud/commit/2a5087fa501bfe9625a48c44773ba9a4528155ef))
* release main ([d2c300a](https://github.com/zuohuadong/supacloud/commit/d2c300adf233e06df334b4cc1f8a1168518fc29b))
* release main ([8652b7f](https://github.com/zuohuadong/supacloud/commit/8652b7ff2ab32167eabf04e96d2ea1e0973be2c9))
* release main ([0a955fa](https://github.com/zuohuadong/supacloud/commit/0a955fa32f4e1e4b122de18ff1cbb47673dd364e))
* release main ([fb9b867](https://github.com/zuohuadong/supacloud/commit/fb9b867bafe6c3c0330c43b863dc508709bee667))
* release main ([1ade31d](https://github.com/zuohuadong/supacloud/commit/1ade31d9b40432c54f9e969d46da0deabe52c335))
* release main ([656b21f](https://github.com/zuohuadong/supacloud/commit/656b21f7a6769ad597082eac5900a5f3e874d3f7))
* release main ([5fbda7c](https://github.com/zuohuadong/supacloud/commit/5fbda7c3305a76f730b57641aa0b7ae6fb58ecd1))
* release main ([a75ab7f](https://github.com/zuohuadong/supacloud/commit/a75ab7f82da41d463bc48d86849dbb62ca5beba6))
* release main ([8ac9eff](https://github.com/zuohuadong/supacloud/commit/8ac9effcb0f19a04ee2e06b55351f85480fa665a))
* release main ([7574d4e](https://github.com/zuohuadong/supacloud/commit/7574d4e532426ced25f18b2607614c6000824ba3))
* release main ([3db7cdd](https://github.com/zuohuadong/supacloud/commit/3db7cdd53badd5c0c218117f445d3fb99e65eb50))
* release main ([a09362e](https://github.com/zuohuadong/supacloud/commit/a09362efad6b26b7c9d20c28373ea60953f9d5db))
* release main ([fd8f1e4](https://github.com/zuohuadong/supacloud/commit/fd8f1e4f77ff23c16a915d54c0e263fdd231b63f))
* release main ([c2a0911](https://github.com/zuohuadong/supacloud/commit/c2a091190ccd6865145fe1e9f12ab8a6dd3fc10c))
* release main ([b8227d8](https://github.com/zuohuadong/supacloud/commit/b8227d88e9566818d0990274760f3324dfe000ee))
* release main ([19a8650](https://github.com/zuohuadong/supacloud/commit/19a86509e03054161de9950cd303056b82c4aa42))
* release main ([653b3e1](https://github.com/zuohuadong/supacloud/commit/653b3e1ceb747d9d1f550ef7a14981a83457173e))
* release main ([c01074c](https://github.com/zuohuadong/supacloud/commit/c01074c88682dae0283de60b991a86d2a391c9eb))
* release main ([77e93ee](https://github.com/zuohuadong/supacloud/commit/77e93eef13a85052561c1858322d8f5eb1365091))
* release main ([4cedd82](https://github.com/zuohuadong/supacloud/commit/4cedd827eeb6ad003875f6cfac786e727dde2003))
* release main ([0bd41fc](https://github.com/zuohuadong/supacloud/commit/0bd41fc27495e5e61f00bd1136c8f3a4176dfac2))
* release main ([#483](https://github.com/zuohuadong/supacloud/issues/483)) ([141bb8c](https://github.com/zuohuadong/supacloud/commit/141bb8cb610ed0bdd98a38e4e05131bd35feb600))
* release main ([#494](https://github.com/zuohuadong/supacloud/issues/494)) ([4ee3d7a](https://github.com/zuohuadong/supacloud/commit/4ee3d7ac1a4fbb05ccfc1ff923f4447c4cd5f712))
* release main ([#505](https://github.com/zuohuadong/supacloud/issues/505)) ([8ac9eff](https://github.com/zuohuadong/supacloud/commit/8ac9effcb0f19a04ee2e06b55351f85480fa665a))
* release main ([#521](https://github.com/zuohuadong/supacloud/issues/521)) ([1230bf3](https://github.com/zuohuadong/supacloud/commit/1230bf3a6d1db6885c67da140d4ef318ec8cdec3))
* release main ([#549](https://github.com/zuohuadong/supacloud/issues/549)) ([e55ea10](https://github.com/zuohuadong/supacloud/commit/e55ea10a1a0ec8d6476632d89d8a3a2cd84c8a8f))
* release main ([#551](https://github.com/zuohuadong/supacloud/issues/551)) ([35deb25](https://github.com/zuohuadong/supacloud/commit/35deb256e11cd076954dc69693c5ae61c9a10cff))
* release main ([#556](https://github.com/zuohuadong/supacloud/issues/556)) ([f68f1f1](https://github.com/zuohuadong/supacloud/commit/f68f1f1b3bd676d5b70c85f3371bdb18bb4e0678))
* release main ([#578](https://github.com/zuohuadong/supacloud/issues/578)) ([c4f06a1](https://github.com/zuohuadong/supacloud/commit/c4f06a19ebf7f08b2a9517abaa35f0ccf19c4836))
* release main ([#592](https://github.com/zuohuadong/supacloud/issues/592)) ([6f468a6](https://github.com/zuohuadong/supacloud/commit/6f468a617fcb0b26f195018157b9c3a6b8069aec))
* release main ([#597](https://github.com/zuohuadong/supacloud/issues/597)) ([5b8575c](https://github.com/zuohuadong/supacloud/commit/5b8575ca084cc3b44ecfbe9d19e7a81c71efe31e))
* release main ([#606](https://github.com/zuohuadong/supacloud/issues/606)) ([321326a](https://github.com/zuohuadong/supacloud/commit/321326a24b0b293158beba790dfa1a5839648ee9))
* release main ([#616](https://github.com/zuohuadong/supacloud/issues/616)) ([887d17b](https://github.com/zuohuadong/supacloud/commit/887d17b2a4f19929d0f48e45c2dbd4e900154026))
* release main ([#617](https://github.com/zuohuadong/supacloud/issues/617)) ([45e6527](https://github.com/zuohuadong/supacloud/commit/45e6527d49329903237a6298bfefce27ed1466d4))
* release main ([#622](https://github.com/zuohuadong/supacloud/issues/622)) ([d81ed5b](https://github.com/zuohuadong/supacloud/commit/d81ed5b3459e115a5ba64aa48dbf74f9600eea19))
* release main ([#625](https://github.com/zuohuadong/supacloud/issues/625)) ([df3aa8e](https://github.com/zuohuadong/supacloud/commit/df3aa8e90b1c6c3393b0e09061b4d5dc1d32bb97))
* release main ([#628](https://github.com/zuohuadong/supacloud/issues/628)) ([9bc278f](https://github.com/zuohuadong/supacloud/commit/9bc278f19184debbd89d0b930d421a3f4d72e4f4))
* release main ([#641](https://github.com/zuohuadong/supacloud/issues/641)) ([80c6b6b](https://github.com/zuohuadong/supacloud/commit/80c6b6be2ac968869c52b180e6c9fdc8a8b816bf))
* release main ([#645](https://github.com/zuohuadong/supacloud/issues/645)) ([a148c4c](https://github.com/zuohuadong/supacloud/commit/a148c4cfac2bde8ec62913616fbb7841dc909caa))
* release main ([#653](https://github.com/zuohuadong/supacloud/issues/653)) ([029b22e](https://github.com/zuohuadong/supacloud/commit/029b22e053f12ad28a0a760518d19e96f1f7f395))
* release main ([#657](https://github.com/zuohuadong/supacloud/issues/657)) ([26270ff](https://github.com/zuohuadong/supacloud/commit/26270ffbf4da724ddc429e4fc32be05698eaf61f))
* release main ([#659](https://github.com/zuohuadong/supacloud/issues/659)) ([5903f87](https://github.com/zuohuadong/supacloud/commit/5903f878bf7efd24e41d266b63c73c7e3720eaa6))
* release main ([#689](https://github.com/zuohuadong/supacloud/issues/689)) ([0d82b3d](https://github.com/zuohuadong/supacloud/commit/0d82b3d1e7fd9cfe4a6142c97402dea6e5876cbb))
* release main ([#721](https://github.com/zuohuadong/supacloud/issues/721)) ([b4d4c78](https://github.com/zuohuadong/supacloud/commit/b4d4c78432300df5cad1ea1de446a092c941ad48))
* release main ([#724](https://github.com/zuohuadong/supacloud/issues/724)) ([dc546df](https://github.com/zuohuadong/supacloud/commit/dc546dfa75018408e938ff78c9f3b6024fad480d))
* release main ([#726](https://github.com/zuohuadong/supacloud/issues/726)) ([d328c76](https://github.com/zuohuadong/supacloud/commit/d328c766214e6d56a95cbe0097ec192f3a843611))
* release main ([#740](https://github.com/zuohuadong/supacloud/issues/740)) ([fd53276](https://github.com/zuohuadong/supacloud/commit/fd53276d5c4200a8c96da260935740c903f0638b))
* release main ([#743](https://github.com/zuohuadong/supacloud/issues/743)) ([b0f49ac](https://github.com/zuohuadong/supacloud/commit/b0f49acb432c271944d78ee908282b21554f80da))
* release main ([#746](https://github.com/zuohuadong/supacloud/issues/746)) ([216dd76](https://github.com/zuohuadong/supacloud/commit/216dd76ea36c521ebad31356ba0924be5626a924))
* release main ([#752](https://github.com/zuohuadong/supacloud/issues/752)) ([a08fb8b](https://github.com/zuohuadong/supacloud/commit/a08fb8bf52d2819a2e699b1c6da3fcb40f764864))
* release main ([#761](https://github.com/zuohuadong/supacloud/issues/761)) ([92b45ed](https://github.com/zuohuadong/supacloud/commit/92b45ed27a3e0af4a8dc35bf4dead9415fe1ef9f))
* release main ([#766](https://github.com/zuohuadong/supacloud/issues/766)) ([828a20b](https://github.com/zuohuadong/supacloud/commit/828a20b16ec8de8c1beecf620d96ace10914832d))
* release main ([#774](https://github.com/zuohuadong/supacloud/issues/774)) ([0d78f7f](https://github.com/zuohuadong/supacloud/commit/0d78f7ff02819f382c7b87c9bf3796fbff30c972))
* release main ([#777](https://github.com/zuohuadong/supacloud/issues/777)) ([c7f8599](https://github.com/zuohuadong/supacloud/commit/c7f859984f9982214058a1dbee3f025cd47cba49))
* release main ([#786](https://github.com/zuohuadong/supacloud/issues/786)) ([6ef3273](https://github.com/zuohuadong/supacloud/commit/6ef3273061655fa2ab1c39c6b44eac6b11bacf08))
* release main ([#791](https://github.com/zuohuadong/supacloud/issues/791)) ([f152d93](https://github.com/zuohuadong/supacloud/commit/f152d934a6285d3c255461d9d7cd2256d333c386))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#814](https://github.com/zuohuadong/supacloud/issues/814)) ([5e99377](https://github.com/zuohuadong/supacloud/commit/5e99377cc1cb8fa2e48565c2fc551d03131914b0))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* **release:** bump auth platform versions ([394b7e1](https://github.com/zuohuadong/supacloud/commit/394b7e119d2ab17e4221687824c73fb1a0bdf26a))
* upgrade platform component baselines ([ef35d38](https://github.com/zuohuadong/supacloud/commit/ef35d38dc9975e5832c80ee477820351b6a40606))

## [0.53.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.53.0...management-api-v0.53.1) (2026-08-11)


### Bug Fixes

* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))

## [0.53.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.52.0...management-api-v0.53.0) (2026-08-11)


### Features

* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))

## [0.52.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.51.1...management-api-v0.52.0) (2026-08-11)


### Features

* **admin:** add verified physical backup receipts ([#820](https://github.com/zuohuadong/supacloud/issues/820)) ([7c99ace](https://github.com/zuohuadong/supacloud/commit/7c99ace90446881cca1903f62c0efdbbf2fbd2d1))
* **admin:** deliver project credentials securely ([#819](https://github.com/zuohuadong/supacloud/issues/819)) ([3307874](https://github.com/zuohuadong/supacloud/commit/33078744a42f49bf7e412ad3145f5374331d8756))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))

## [0.51.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.51.0...management-api-v0.51.1) (2026-08-11)


### Bug Fixes

* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **management-api:** restrict storage service control ([#812](https://github.com/zuohuadong/supacloud/issues/812)) ([1abc3a2](https://github.com/zuohuadong/supacloud/commit/1abc3a25eb90ba88df2f1cec923bc875d7fc5023))

## [0.51.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.34...management-api-v0.51.0) (2026-08-10)


### Features

* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))

## [0.50.34](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.33...management-api-v0.50.34) (2026-08-10)


### Bug Fixes

* **upgrade:** pin Sigstore root for offline verification ([#789](https://github.com/zuohuadong/supacloud/issues/789)) ([4bb67ca](https://github.com/zuohuadong/supacloud/commit/4bb67caf318710d825ee7dd950bbd8a3be71db27))

## [0.50.33](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.32...management-api-v0.50.33) (2026-08-10)


### Bug Fixes

* **upgrade:** harden offline verification lifecycle ([#785](https://github.com/zuohuadong/supacloud/issues/785)) ([6d52088](https://github.com/zuohuadong/supacloud/commit/6d5208803d1668d95747f0a4fb8efd9cd8e7f813))

## [0.50.32](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.31...management-api-v0.50.32) (2026-08-10)


### Bug Fixes

* **admin:** add verified local upgrade transport ([#775](https://github.com/zuohuadong/supacloud/issues/775)) ([b4bfa99](https://github.com/zuohuadong/supacloud/commit/b4bfa99fa3fca2b4cb75057148c5f867d46bef47))
* **admin:** harden local upgrade reconciliation ([#778](https://github.com/zuohuadong/supacloud/issues/778)) ([2404912](https://github.com/zuohuadong/supacloud/commit/240491228fb63de8a9544153d6f9d1ae0d18e3f0))

## [0.50.31](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.30...management-api-v0.50.31) (2026-08-10)


### Bug Fixes

* **upgrade:** add verified offline release bundles ([#773](https://github.com/zuohuadong/supacloud/issues/773)) ([e87331e](https://github.com/zuohuadong/supacloud/commit/e87331eab943f341edebc972c4d8c1f2b7294073))

## [0.50.30](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.29...management-api-v0.50.30) (2026-08-10)


### Bug Fixes

* **upgrade:** bound stalled bootstrap transfers ([#770](https://github.com/zuohuadong/supacloud/issues/770)) ([e34a6e4](https://github.com/zuohuadong/supacloud/commit/e34a6e4a4f7762393de7f60a2f67da9984877a15))

## [0.50.29](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.28...management-api-v0.50.29) (2026-08-10)


### Bug Fixes

* **upgrade:** verify public attestations offline ([#765](https://github.com/zuohuadong/supacloud/issues/765)) ([60380af](https://github.com/zuohuadong/supacloud/commit/60380aff9ae7df1eaf3529a5b38d2c637c935fcf))

## [0.50.28](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.27...management-api-v0.50.28) (2026-08-10)


### Bug Fixes

* **management-api:** represent external auth runtime status ([#763](https://github.com/zuohuadong/supacloud/issues/763)) ([d247feb](https://github.com/zuohuadong/supacloud/commit/d247febc54bc201a357d4aa2005014ca4a6b850e))
* **upgrade:** use a JSONL attestation bundle ([#762](https://github.com/zuohuadong/supacloud/issues/762)) ([37c05f0](https://github.com/zuohuadong/supacloud/commit/37c05f0820f31722c0d7b19f4195df957ba03d85))
* **upgrade:** verify public attestations offline ([#760](https://github.com/zuohuadong/supacloud/issues/760)) ([172476c](https://github.com/zuohuadong/supacloud/commit/172476cd91d38d6c55ba31daf06cc9bf112c63b8))

## [0.50.27](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.26...management-api-v0.50.27) (2026-08-10)


### Bug Fixes

* **upgrade:** verify external runtime asset transactions ([#748](https://github.com/zuohuadong/supacloud/issues/748)) ([62156a9](https://github.com/zuohuadong/supacloud/commit/62156a90399094f4975d9ea5732a4d31209b9b6e))

## [0.50.26](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.25...management-api-v0.50.26) (2026-08-10)


### Bug Fixes

* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))

## [0.50.25](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.24...management-api-v0.50.25) (2026-08-09)


### Bug Fixes

* **runtime:** align GoTrue v2.195.0 across installers, CI, and Compose ([#742](https://github.com/zuohuadong/supacloud/issues/742)) ([de95062](https://github.com/zuohuadong/supacloud/commit/de9506219a6a308676a8cdba1e5372a2e2f3529a))

## [0.50.24](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.23...management-api-v0.50.24) (2026-08-09)


### Miscellaneous Chores

* **deps:** bump nanoid from 6.0.0 to 6.0.1 in /packages/management-api ([181cfcd](https://github.com/zuohuadong/supacloud/commit/181cfcd289ad6d3f30563308b95506b0d935fcc1))
* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))

## [0.50.23](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.22...management-api-v0.50.23) (2026-08-06)


### Bug Fixes

* **management-api:** make ledger reconcile type-agnostic for bigint version columns ([#725](https://github.com/zuohuadong/supacloud/issues/725)) ([9ec7ee3](https://github.com/zuohuadong/supacloud/commit/9ec7ee39ef0beb9503019751359939a0309f466d))

## [0.50.22](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.21...management-api-v0.50.22) (2026-08-06)


### Bug Fixes

* **management-api:** tolerate bigint version columns in migration ledger ([5ad73ad](https://github.com/zuohuadong/supacloud/commit/5ad73ad6a400534d400b98512d89f208b53ac96c))

## [0.50.21](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.20...management-api-v0.50.21) (2026-08-06)


### Bug Fixes

* **task-worker:** avoid transient FAILED state for retryable task failures ([#722](https://github.com/zuohuadong/supacloud/issues/722)) ([90ced9b](https://github.com/zuohuadong/supacloud/commit/90ced9b60dd380bb42c05557ecd8e88f42573322))
* **task-worker:** re-queue failed provisioning tasks and continue pipeline after realtime failure ([#720](https://github.com/zuohuadong/supacloud/issues/720)) ([d5e8145](https://github.com/zuohuadong/supacloud/commit/d5e814544c9470dcd153f2af4517d60101dc5e09))

## [0.50.20](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.19...management-api-v0.50.20) (2026-08-05)


### Bug Fixes

* **auth:** preserve GoTrue SAML provider contract ([#714](https://github.com/zuohuadong/supacloud/issues/714)) ([f1b8336](https://github.com/zuohuadong/supacloud/commit/f1b83367b92d07f4dfc442e0a0a4ecc07574a315))
* **management-api:** bind organization JIT domains as arrays ([#717](https://github.com/zuohuadong/supacloud/issues/717)) ([c7aa000](https://github.com/zuohuadong/supacloud/commit/c7aa000046fed2edc9a53811042d68985e7a8f83))
* **management-api:** bind webhook events as PostgreSQL arrays ([#719](https://github.com/zuohuadong/supacloud/issues/719)) ([85581ec](https://github.com/zuohuadong/supacloud/commit/85581ecd88c2def65249356c5e8e168d08f76974))
* **management-api:** harden logical backup recovery ([ae2362e](https://github.com/zuohuadong/supacloud/commit/ae2362ef716497c6c0f4d6f1c880ca58863fb9e3))
* **management-api:** list role assignments ([#715](https://github.com/zuohuadong/supacloud/issues/715)) ([157a3af](https://github.com/zuohuadong/supacloud/commit/157a3afd951d250ea9dc28e321c1c43545876993))
* **management-api:** preserve SAML provider fields ([#713](https://github.com/zuohuadong/supacloud/issues/713)) ([8ced193](https://github.com/zuohuadong/supacloud/commit/8ced19345cbaee593b0bb344b3b4b9313b6bc140))
* **management-api:** validate organization slugs ([#718](https://github.com/zuohuadong/supacloud/issues/718)) ([91c0f87](https://github.com/zuohuadong/supacloud/commit/91c0f871479b3d0d13910f34f822663f81e5caee))
* **management-api:** verify GoTrue hook runtime safely ([2e207c8](https://github.com/zuohuadong/supacloud/commit/2e207c8a90df453a6762acbddd7c872762d37a0a))

## [0.50.19](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.18...management-api-v0.50.19) (2026-08-04)


### Bug Fixes

* **backup:** use configured postgres target ([73173c1](https://github.com/zuohuadong/supacloud/commit/73173c1c85466c21d3e6393719cf56c55988c17d))

## [0.50.18](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.17...management-api-v0.50.18) (2026-08-04)


### Bug Fixes

* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))

## [0.50.17](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.16...management-api-v0.50.17) (2026-08-03)


### Bug Fixes

* **deps:** remediate high severity audits ([23a0af2](https://github.com/zuohuadong/supacloud/commit/23a0af2dd53b225764da23d182e9c66a13437b5b))

## [0.50.16](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.15...management-api-v0.50.16) (2026-08-03)


### Bug Fixes

* **functions:** fail closed on activation readiness ([78af76b](https://github.com/zuohuadong/supacloud/commit/78af76bb07887bc54f6d3a0ac09407d7e95b3bce))
* **functions:** fail closed on activation readiness ([72424ee](https://github.com/zuohuadong/supacloud/commit/72424ee716549fd8f12c5b3c45b6f76ad41b175e))
* **functions:** validate runtime control acknowledgements ([4c24e95](https://github.com/zuohuadong/supacloud/commit/4c24e955fffc7247dbfebae677ab2fe8545d1e4a))

## [0.50.15](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.14...management-api-v0.50.15) (2026-08-03)


### Bug Fixes

* **functions:** preserve versions after rollback ([afc3161](https://github.com/zuohuadong/supacloud/commit/afc31614e164339dd65402521fa85c36fdaeaa6e))

## [0.50.14](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.13...management-api-v0.50.14) (2026-08-03)


### Bug Fixes

* **systemd:** preserve PostgreSQL pid ownership ([49bbeac](https://github.com/zuohuadong/supacloud/commit/49bbeac5a4b031a52b4297ee9cdbdd170e845950))
* **systemd:** preserve PostgreSQL pid ownership ([cc7880e](https://github.com/zuohuadong/supacloud/commit/cc7880e1667d7b3c76f5136cd74256ff9fce07f0))

## [0.50.13](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.12...management-api-v0.50.13) (2026-08-02)


### Bug Fixes

* **management-api:** isolate standalone version command ([315bd4d](https://github.com/zuohuadong/supacloud/commit/315bd4d4824463ac02366b5a75f31bb6153887a2))

## [0.50.12](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.11...management-api-v0.50.12) (2026-08-02)


### Bug Fixes

* **management-api:** use setpriv for backup commands in sandbox ([b9b7d48](https://github.com/zuohuadong/supacloud/commit/b9b7d48181974dab020dc88ec2db960dcb7a92e2))

## [0.50.11](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.10...management-api-v0.50.11) (2026-08-02)


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* repair cache, backup, and table setup workflows ([#668](https://github.com/zuohuadong/supacloud/issues/668)) ([66df4a0](https://github.com/zuohuadong/supacloud/commit/66df4a029a4f4d553dddd3cd3b8c27af45eae387))

## [0.50.10](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.9...management-api-v0.50.10) (2026-07-30)


### Bug Fixes

* **health:** read Patroni cluster config ([393cc18](https://github.com/zuohuadong/supacloud/commit/393cc1864931450f64efa3a396dc324088bd5f3e))

## [0.50.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.8...management-api-v0.50.9) (2026-07-30)


### Bug Fixes

* **health:** read Patroni cluster config ([#656](https://github.com/zuohuadong/supacloud/issues/656)) ([f23dae6](https://github.com/zuohuadong/supacloud/commit/f23dae6f38e532573f6294809b9f37ea356953c1))

## [0.50.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.7...management-api-v0.50.8) (2026-07-30)


### Bug Fixes

* address reported Studio and platform defects ([19656bb](https://github.com/zuohuadong/supacloud/commit/19656bb19f73ec94581cf38370fffaae8321378d))

## [0.50.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.6...management-api-v0.50.7) (2026-07-29)


### Bug Fixes

* **runtime:** migrate canonical legacy postrust pools ([#646](https://github.com/zuohuadong/supacloud/issues/646)) ([52704f1](https://github.com/zuohuadong/supacloud/commit/52704f1801e827879b73e43f169de75c20863498))

## [0.50.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.5...management-api-v0.50.6) (2026-07-29)


### Bug Fixes

* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))
* **runtime:** bound gotrue database pool ([c651bc5](https://github.com/zuohuadong/supacloud/commit/c651bc5661976fa947906237e237e874cfe87005))
* **runtime:** bound gotrue database pool ([1413dcd](https://github.com/zuohuadong/supacloud/commit/1413dcd313dfcc8373bf44cc55d47b7d1d809c00))


### Miscellaneous Chores

* release main ([5e20533](https://github.com/zuohuadong/supacloud/commit/5e2053310cfb324629932caa8b246cb154159281))
* release main ([23d96d9](https://github.com/zuohuadong/supacloud/commit/23d96d96b1b6391faf61c010ae5543b8cde2623b))

## [0.50.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.4...management-api-v0.50.5) (2026-07-29)


### Bug Fixes

* **db:** bound project connection pools ([8014961](https://github.com/zuohuadong/supacloud/commit/8014961ea91f5a4a5e8cb1a3070d71f25957c5b2))
* **db:** retain project query headroom ([66a352a](https://github.com/zuohuadong/supacloud/commit/66a352ad21527e5623dbfc16e6cc7b60eca0ca9a))
* **management-api:** validate project database settings ([8299020](https://github.com/zuohuadong/supacloud/commit/82990208d0c77127d79d4c16f1819dec993d7444))
* **management-api:** validate project database settings ([be0a6f9](https://github.com/zuohuadong/supacloud/commit/be0a6f93ea547325881954bca2a4fced3d52a366))
* **observability:** expand VictoriaLogs systemd env ([#636](https://github.com/zuohuadong/supacloud/issues/636)) ([4073510](https://github.com/zuohuadong/supacloud/commit/407351066206e9d17164a5a6a510d695f6613056))
* **realtime:** centralize tenant capacity payload ([#634](https://github.com/zuohuadong/supacloud/issues/634)) ([3f0c26f](https://github.com/zuohuadong/supacloud/commit/3f0c26f450d91bf3c3085a3f3e38972808c82a07))
* **realtime:** delegate schema objects to upstream migrations ([4c64c6b](https://github.com/zuohuadong/supacloud/commit/4c64c6b62b0d8524ba428f31e1027032386d2db9))
* **realtime:** delegate schema objects to upstream migrations ([8ab9a80](https://github.com/zuohuadong/supacloud/commit/8ab9a8054f759f9ea0db78976b78499c97179874))
* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* **runtime:** make pool reconciliation fail safe ([6489579](https://github.com/zuohuadong/supacloud/commit/6489579c2ad928cc269cb3de5df2589fda526b43))
* **runtime:** use capacity-safe database pools ([4cb533d](https://github.com/zuohuadong/supacloud/commit/4cb533d2b46754978fdb1abf1e9263b100b124be))
* **runtime:** use capacity-safe database pools ([deddf9f](https://github.com/zuohuadong/supacloud/commit/deddf9ff3fbf85678c422336f7ba85638125b016))


### Miscellaneous Chores

* **realtime:** bump image to v2.121.1 ([ac80a62](https://github.com/zuohuadong/supacloud/commit/ac80a62e6cbe7335635890d14b98a9bf0882b147))

## [0.50.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.3...management-api-v0.50.4) (2026-07-29)


### Bug Fixes

* **upgrade:** verify the active management binary ([#626](https://github.com/zuohuadong/supacloud/issues/626)) ([c1b6d27](https://github.com/zuohuadong/supacloud/commit/c1b6d27aa0b264a999cc005f8f0e647ec1063821))

## [0.50.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.2...management-api-v0.50.3) (2026-07-29)


### Bug Fixes

* **gateway:** protect project-bound request headers ([#623](https://github.com/zuohuadong/supacloud/issues/623)) ([9c2dcf7](https://github.com/zuohuadong/supacloud/commit/9c2dcf7991df4440bc6ca4997592506b7ef73d85))

## [0.50.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.1...management-api-v0.50.2) (2026-07-28)


### Bug Fixes

* **console:** resolve CNB issues 47 through 49 ([db734f1](https://github.com/zuohuadong/supacloud/commit/db734f17c68334b28bf7246289e616420e55f291))

## [0.50.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.50.0...management-api-v0.50.1) (2026-07-28)


### Bug Fixes

* **cache:** return disabled status without data plane ([0332dfe](https://github.com/zuohuadong/supacloud/commit/0332dfe29f9a79fca9fc15018d53314e615d04d2))
* **edge-runtime:** preserve listener ownership ([71ce079](https://github.com/zuohuadong/supacloud/commit/71ce079729fc9141bdb783d22c6b9ff5e39db0fd))

## [0.50.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.49.3...management-api-v0.50.0) (2026-07-28)


### Features

* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))


### Bug Fixes

* harden RLS tester catalog inspection ([5ee1ff9](https://github.com/zuohuadong/supacloud/commit/5ee1ff9af894969435c6cfb7d560173fea4a09ca))

## [0.49.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.49.2...management-api-v0.49.3) (2026-07-28)


### Bug Fixes

* resolve remaining Studio issue regressions ([#615](https://github.com/zuohuadong/supacloud/issues/615)) ([8ee3a9f](https://github.com/zuohuadong/supacloud/commit/8ee3a9f492fd32977496af5b94b4b93dddb4ba26))

## [0.49.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.49.1...management-api-v0.49.2) (2026-07-27)


### Bug Fixes

* **storage:** persist Studio bucket metadata ([d4ec9f0](https://github.com/zuohuadong/supacloud/commit/d4ec9f0e6d2b61eef817e79ee44094a5c23284b7))
* **storage:** persist Studio bucket metadata ([e4e3139](https://github.com/zuohuadong/supacloud/commit/e4e3139aa7bdf4642a50bd7f74cfcec01532a40d))

## [0.49.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.49.0...management-api-v0.49.1) (2026-07-27)


### Bug Fixes

* **edge:** avoid native storage port collision ([#609](https://github.com/zuohuadong/supacloud/issues/609)) ([4336832](https://github.com/zuohuadong/supacloud/commit/4336832e8038d945addcae4d59d295959b8b3edd))
* **edge:** preserve source access for embedded privilege drop ([52875ea](https://github.com/zuohuadong/supacloud/commit/52875ea4650e0b66a2fabf4099b41123482e66a9))
* **pages:** enable zip uploads and managed domains ([#611](https://github.com/zuohuadong/supacloud/issues/611)) ([eec9656](https://github.com/zuohuadong/supacloud/commit/eec9656c96f029ff24a267da6c2133cf8b35b84d))
* **upgrade:** pin checkpoint verification to metadata database ([e5574e9](https://github.com/zuohuadong/supacloud/commit/e5574e91cbd1a90fc86a6712cec46623db685f11))

## [0.49.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.48.0...management-api-v0.49.0) (2026-07-27)


### Features

* **cache:** add pgredis control plane and console ([76000b8](https://github.com/zuohuadong/supacloud/commit/76000b862f0dda088244012f4915da9f9a1bd57a))


### Bug Fixes

* **edge:** harden embedded runtime privilege drop ([#600](https://github.com/zuohuadong/supacloud/issues/600)) ([38f5ad5](https://github.com/zuohuadong/supacloud/commit/38f5ad560e5603eaf26577e279474534e0ac2faa))
* run scheduled functions from serialized project config ([bff3423](https://github.com/zuohuadong/supacloud/commit/bff3423a43c27792bd74a20dda97dafa8a0948f5))
* **upgrade:** provision Edge Runtime account ([2d6f1ba](https://github.com/zuohuadong/supacloud/commit/2d6f1ba68edec48c9e594e5da612c6a8fe23f8da))

## [0.48.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.17...management-api-v0.48.0) (2026-07-27)


### Features

* add PostgreSQL cache data plane runtime ([f0c19f4](https://github.com/zuohuadong/supacloud/commit/f0c19f4f870bd0b26d453a67b8af76d609c53d64))

## [0.47.17](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.16...management-api-v0.47.17) (2026-07-27)


### Bug Fixes

* **database:** add migration-backed table creation ([#590](https://github.com/zuohuadong/supacloud/issues/590)) ([c7945f5](https://github.com/zuohuadong/supacloud/commit/c7945f5a349fc23f816075f70ab11b26afd52882))
* **storage:** complete Studio file management ([#589](https://github.com/zuohuadong/supacloud/issues/589)) ([2ad0b88](https://github.com/zuohuadong/supacloud/commit/2ad0b8865f93aab2444011ebad7cc21f6c5bca28))

## [0.47.16](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.15...management-api-v0.47.16) (2026-07-26)


### Bug Fixes

* **studio:** restore Auth user management ([#577](https://github.com/zuohuadong/supacloud/issues/577)) ([d51a321](https://github.com/zuohuadong/supacloud/commit/d51a32123b489f36f0b2ca703e13f41cc4851d0c))

## [0.47.15](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.14...management-api-v0.47.15) (2026-07-24)


### Miscellaneous Chores

* bump supabase/gotrue from v2.193.0 to v2.193.1 ([#575](https://github.com/zuohuadong/supacloud/issues/575)) ([9b49cbb](https://github.com/zuohuadong/supacloud/commit/9b49cbb4a73c5818b05b39113261c9c57a8bc07c))
* **deps:** bump @svadmin/core in /packages/management-api ([#568](https://github.com/zuohuadong/supacloud/issues/568)) ([ecd39c6](https://github.com/zuohuadong/supacloud/commit/ecd39c63c9e3c6792c7a6d760e459a70ff3d98ab))

## [0.47.14](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.13...management-api-v0.47.14) (2026-07-24)


### Bug Fixes

* harden project secrets and studio sessions ([#550](https://github.com/zuohuadong/supacloud/issues/550)) ([bdb840b](https://github.com/zuohuadong/supacloud/commit/bdb840bb23974c1cf2a850bd4066294242ccfc75))

## [0.47.13](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.12...management-api-v0.47.13) (2026-07-23)


### Bug Fixes

* **studio:** repair tenant database access and routes ([#548](https://github.com/zuohuadong/supacloud/issues/548)) ([ef6eada](https://github.com/zuohuadong/supacloud/commit/ef6eada525db800973510f9e93fac3ec47698585))

## [0.47.12](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.11...management-api-v0.47.12) (2026-07-23)


### Bug Fixes

* **edge-runtime:** execute multi-file bundles from source dir ([#543](https://github.com/zuohuadong/supacloud/issues/543)) ([bc7d427](https://github.com/zuohuadong/supacloud/commit/bc7d427885abf8ca867740828aa6e5f09e18259a))

## [0.47.11](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.10...management-api-v0.47.11) (2026-07-22)


### Bug Fixes

* **auth:** persist safe oauth authorization path ([bff2259](https://github.com/zuohuadong/supacloud/commit/bff2259475cd8036f5f602b81677d493d429aff2))
* **platform:** close tenant provisioning security gaps ([e70e7f8](https://github.com/zuohuadong/supacloud/commit/e70e7f87e0250c08dc79abc65a4332340e823e36))
* **platform:** harden tenant provisioning and auth runtime config ([ef73fa7](https://github.com/zuohuadong/supacloud/commit/ef73fa7e0060cfe14330b98f318293d16808f533))
* **platform:** harden tenant provisioning and realtime secrets ([fef9840](https://github.com/zuohuadong/supacloud/commit/fef984065533291ac1a36c133c556b2258f63c0a))
* **security:** harden tenant unit provisioning ([57e3c41](https://github.com/zuohuadong/supacloud/commit/57e3c417939837a3721caefd7161aec96bbc63ea))
* **security:** isolate frontend environment files ([cb44a69](https://github.com/zuohuadong/supacloud/commit/cb44a69b4ace2eea1d4489f73374ae470bfae5c3))

## [0.47.10](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.9...management-api-v0.47.10) (2026-07-22)


### Bug Fixes

* **gateway:** preserve internal TLS for empty LAN address ([#536](https://github.com/zuohuadong/supacloud/issues/536)) ([96830c3](https://github.com/zuohuadong/supacloud/commit/96830c3c9afc15fec336401ebffdd0b378652e69))
* **migrations:** preserve pooled prepared statements ([#537](https://github.com/zuohuadong/supacloud/issues/537)) ([5c56b9f](https://github.com/zuohuadong/supacloud/commit/5c56b9f602a3506426646877aaf008855de0308f))

## [0.47.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.8...management-api-v0.47.9) (2026-07-22)


### Bug Fixes

* **migrations:** accept exact legacy ledger contents ([#532](https://github.com/zuohuadong/supacloud/issues/532)) ([0a86d3e](https://github.com/zuohuadong/supacloud/commit/0a86d3e00de8c9d8ca351650b97956ca4ab53ae5))

## [0.47.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.7...management-api-v0.47.8) (2026-07-22)


### Bug Fixes

* **management-api:** order migration-owned sequences after tables ([d424bd7](https://github.com/zuohuadong/supacloud/commit/d424bd7ec90c874cb8f5f21e22af0234b52da255))
* **management-api:** order migration-owned sequences after tables ([35a05dd](https://github.com/zuohuadong/supacloud/commit/35a05dd6a80f4fbf49cf56e28567590fde03e34f))

## [0.47.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.6...management-api-v0.47.7) (2026-07-22)


### Bug Fixes

* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))

## [0.47.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.5...management-api-v0.47.6) (2026-07-22)


### Bug Fixes

* **backups:** harden physical backup and PITR safety ([033a448](https://github.com/zuohuadong/supacloud/commit/033a448fcd655c3d28cf741736bb62c6c493760c))
* **backups:** verify completed pgbackrest backups ([da0ac82](https://github.com/zuohuadong/supacloud/commit/da0ac821305c51e430706cb6da793aef1c25a720))
* **backups:** verify completed pgBackRest backups ([3cfd1a1](https://github.com/zuohuadong/supacloud/commit/3cfd1a1704df4a54eab01e13c88e502f12ed7aac))
* **ci:** align migration contract and patch fast-uri ([7765e7f](https://github.com/zuohuadong/supacloud/commit/7765e7fe844be2f5fcab28854f83b5628b7bc552))
* **install:** detect podman before docker to avoid podman-docker misc… ([e94268d](https://github.com/zuohuadong/supacloud/commit/e94268d258c3413b74e769b2ad32d8390ba13be2))

## [0.47.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.4...management-api-v0.47.5) (2026-07-21)


### Bug Fixes

* **auth:** sign proxied service-role credentials ([ab4fc0b](https://github.com/zuohuadong/supacloud/commit/ab4fc0b91d132268d65680a343382eca00572380))
* **auth:** sign proxied service-role credentials ([96bb4bd](https://github.com/zuohuadong/supacloud/commit/96bb4bd8eaae6bc84d7c81a64fe4cc036b1f79bc))
* **auth:** validate standalone service-role bearers ([6243cdc](https://github.com/zuohuadong/supacloud/commit/6243cdcca86674c6fb3769b8c4265a69b2c701a9))

## [0.47.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.3...management-api-v0.47.4) (2026-07-21)


### Bug Fixes

* **realtime:** preserve notify invoker permissions ([eab0184](https://github.com/zuohuadong/supacloud/commit/eab01841cf87be56d839874ed468a957d20eaf9b))
* **realtime:** prevent oversized notify rollback ([721f78e](https://github.com/zuohuadong/supacloud/commit/721f78efa0ac32d95b90c74f1148e6c758f366e3))
* **realtime:** prevent oversized NOTIFY rollback ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))
* **realtime:** prevent oversized NOTIFY rollback ([#504](https://github.com/zuohuadong/supacloud/issues/504)) ([9b234bd](https://github.com/zuohuadong/supacloud/commit/9b234bd5ffd2fc1a7e5ef5e23cd4b2346c08ae99))

## [0.47.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.2...management-api-v0.47.3) (2026-07-20)


### Bug Fixes

* **storage:** expose ETag through CORS ([f78ba5f](https://github.com/zuohuadong/supacloud/commit/f78ba5f197a17a6d1ecfbad7e84e0be17a75ebf3))
* **storage:** expose ETag through CORS ([0e02eff](https://github.com/zuohuadong/supacloud/commit/0e02eff6c66cb651064e3aed85a3add6ec79894e))

## [0.47.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.1...management-api-v0.47.2) (2026-07-20)


### Bug Fixes

* **management-api:** move audit backfill out of startup ([0650894](https://github.com/zuohuadong/supacloud/commit/0650894cde8a8fbf83a0e2130cd4679dd54de88f))
* **management-api:** move audit backfill out of startup ([c9d163f](https://github.com/zuohuadong/supacloud/commit/c9d163f17c92068b21584e684d396f6e726fdf21))

## [0.47.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.47.0...management-api-v0.47.1) (2026-07-20)


### Bug Fixes

* **management-api:** make bootstrap migrations reliable ([51dbecc](https://github.com/zuohuadong/supacloud/commit/51dbecc88286933049835e5d8c89ed9ab22881e1))
* **management-api:** prevent false-active bootstrap hangs ([04b41df](https://github.com/zuohuadong/supacloud/commit/04b41df53639c9b15b43620652ad74cb16d4f7d8))

## [0.47.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.46.0...management-api-v0.47.0) (2026-07-20)


### Features

* add caddy frontend optimization pipeline ([608c164](https://github.com/zuohuadong/supacloud/commit/608c164658f78a95f77defc5a58ccb40016afddd))
* add caddy frontend optimization pipeline ([71c5f2f](https://github.com/zuohuadong/supacloud/commit/71c5f2f933acbbfa6347bfd815d6da280a57c5eb))
* add database scaling controls ([0ea03ae](https://github.com/zuohuadong/supacloud/commit/0ea03ae570461ddfb7f2c597ab94bb3db439895b))
* add LISTEN/NOTIFY wakeups to background worker and fix storage mimetype ([72f91c9](https://github.com/zuohuadong/supacloud/commit/72f91c9e778b0ea6c9d9161d282f6b71a018e45e))
* add pgmq queue compatibility ([09f15dc](https://github.com/zuohuadong/supacloud/commit/09f15dc28e96d6756476122658d99fc2ba02dff5))
* add Pigsty 4.4 compatibility ([809ef2e](https://github.com/zuohuadong/supacloud/commit/809ef2e50446d07793814b1e20eca012198fc4fd))
* **auth:** apply canonical session policies through managed runtimes ([#480](https://github.com/zuohuadong/supacloud/issues/480)) ([8982f47](https://github.com/zuohuadong/supacloud/commit/8982f47551b794569f61012758dddc362b317711))
* **auth:** complete GoTrue platform controls ([5e5483e](https://github.com/zuohuadong/supacloud/commit/5e5483e91420ba240814cf7c85787c1cdebd7453))
* **auth:** complete GoTrue platform controls ([bc71998](https://github.com/zuohuadong/supacloud/commit/bc719989a5e28381f73a069df3d9fc03ca124bd3))
* **auth:** enforce SupAuth shared runtime boundaries ([aca9d67](https://github.com/zuohuadong/supacloud/commit/aca9d6756a550d43b06b9c1c0b3ec9a3e1cdd324))
* **auth:** enforce SupAuth shared runtime boundaries ([285a9f5](https://github.com/zuohuadong/supacloud/commit/285a9f5053125e8ad774c12824c829863b450dc4))
* **auth:** orchestrate dedicated auth domains with Caddy ([d5357ff](https://github.com/zuohuadong/supacloud/commit/d5357ffbbfd4aa3d98d815e8ca1efcf3d87c6544))
* **auth:** orchestrate dedicated auth domains with Caddy ([8b38b29](https://github.com/zuohuadong/supacloud/commit/8b38b29ff76dbd5fecbe0a4e75d619919437e142))
* **auth:** support Supabase June auth updates ([7caa595](https://github.com/zuohuadong/supacloud/commit/7caa595b3b6c9920cf97eca98eeacf8c362fc959))
* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))
* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* **edge-runtime:** optimize function preheat and bundle metadata ([eb4f305](https://github.com/zuohuadong/supacloud/commit/eb4f305ce77041e21f4e71c1166b4ddd33f6d81b))
* **gateway:** add Caddy config notice log and DO-NOT-EDIT marker ([9613d43](https://github.com/zuohuadong/supacloud/commit/9613d43d386cdead400508b2442b19c305a13750))
* **gateway:** add controlled custom routes ([6732f0f](https://github.com/zuohuadong/supacloud/commit/6732f0f3069568b8eab0262ab122c64805448cda))
* **gateway:** add SupAuth hosted login page routes ([bcc1d9a](https://github.com/zuohuadong/supacloud/commit/bcc1d9a3d2d062039d0654440d367b8e3f383e49))
* **gateway:** replace kong default edge with caddy ([6bdcfaf](https://github.com/zuohuadong/supacloud/commit/6bdcfafc1d2784616be476c0d47d7030cc809ee7))
* **gateway:** support protocol-scoped redirects ([62d02b7](https://github.com/zuohuadong/supacloud/commit/62d02b7eea7eb182462db7a36a3424f379923d87))
* **gateway:** support protocol-scoped redirects ([8a81652](https://github.com/zuohuadong/supacloud/commit/8a81652d463fea3b5265b44de0e74970c4604e27))
* **gotrue:** enable tenant config hot reload ([#325](https://github.com/zuohuadong/supacloud/issues/325)) ([5c68823](https://github.com/zuohuadong/supacloud/commit/5c6882359b86937d78c9eb57e9baf9dc0b4507ba))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))
* **management-api:** add project rbac facade ([#316](https://github.com/zuohuadong/supacloud/issues/316)) ([787ba9d](https://github.com/zuohuadong/supacloud/commit/787ba9d0a0bf020837c26c7bdef2329cc208b7db))
* **management-api:** add static-serve subcommand for binary-versioned frontend hosting ([da162e8](https://github.com/zuohuadong/supacloud/commit/da162e8245e1ded15a566fdec8461b63e6bf294a))
* **management-api:** add SupAuth webhook audit facade ([#321](https://github.com/zuohuadong/supacloud/issues/321)) ([3526370](https://github.com/zuohuadong/supacloud/commit/35263708e5a6d0c4cf623f36c668fcae2b57688d))
* **management-api:** close Supabase parity gaps ([df085a9](https://github.com/zuohuadong/supacloud/commit/df085a997bfa6e78f8ec92da467b6855fc22795e))
* **management-api:** configure auth email templates ([#335](https://github.com/zuohuadong/supacloud/issues/335)) ([10bee5f](https://github.com/zuohuadong/supacloud/commit/10bee5f9a88082f64090f0879838708a5a674628))
* **management-api:** implement organization member management ([#328](https://github.com/zuohuadong/supacloud/issues/328)) ([76578d7](https://github.com/zuohuadong/supacloud/commit/76578d750f9d3d175cec32db7b12dc4e2caa1eb2))
* PGMQ queue compatibility and postgres CI trigger ([#213](https://github.com/zuohuadong/supacloud/issues/213)) ([08ddac4](https://github.com/zuohuadong/supacloud/commit/08ddac4e0af75460734706ab4047874321d24f00))
* PGMQ queue compatibility, postgres CI path trigger, and SDK migration ([#214](https://github.com/zuohuadong/supacloud/issues/214)) ([418ef8d](https://github.com/zuohuadong/supacloud/commit/418ef8dcd40a1aa11b312796fdc32f3219d916a8))
* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))
* support rewrite custom gateway routes ([4e257ed](https://github.com/zuohuadong/supacloud/commit/4e257ed7d19eb9a824f37c89c4cd716944ec75b3))
* **tasks:** add lifecycle event adapter ([1c1f25d](https://github.com/zuohuadong/supacloud/commit/1c1f25d585a7df40072b6ea4370dcaed2571e4b6))
* **tenant-runtime:** persist allocated ports to DB and reuse on restart ([e612962](https://github.com/zuohuadong/supacloud/commit/e6129620ec3bd906a2fc7f15daef0858e420f7f9))
* wrap queue APIs in supacloud js ([5b29872](https://github.com/zuohuadong/supacloud/commit/5b298726e9d4950b9a97fe76ddba77705bea5039))


### Bug Fixes

* add management-api.env to frontend systemd unit template ([93299eb](https://github.com/zuohuadong/supacloud/commit/93299eba1dbecd4c706054c29e2aa93015b5fba9))
* add management-api.env to frontend systemd unit template ([#184](https://github.com/zuohuadong/supacloud/issues/184)) ([12b9fd8](https://github.com/zuohuadong/supacloud/commit/12b9fd872afb8edfbd2fd319f1fcfa98d22537e9))
* align storage health checks with tenant runtime ([#201](https://github.com/zuohuadong/supacloud/issues/201)) ([457c90a](https://github.com/zuohuadong/supacloud/commit/457c90a4f354703f21c55156aba7f0da20234930))
* **auth-wechat:** align login response with supabase-mp-js ([d957a52](https://github.com/zuohuadong/supacloud/commit/d957a5287fa25425934e4e2d82fd77803c8542b2))
* **auth:** address auth domain review feedback ([0b71e4a](https://github.com/zuohuadong/supacloud/commit/0b71e4afa7ef6dec853d354cb8bb170f6b636294))
* **auth:** address auth domain review feedback ([3dab280](https://github.com/zuohuadong/supacloud/commit/3dab280a62cbbc5ac05e9096d0adf1f17e2eaaa3))
* **auth:** bind shared bearer keys to tenant ([79671dd](https://github.com/zuohuadong/supacloud/commit/79671dd8c95d247e656c890018d7598eb840c843))
* **auth:** bind shared bearer keys to tenant ([0387f9c](https://github.com/zuohuadong/supacloud/commit/0387f9c3fc8a1849e1bc17655b12cb4dc27e8082))
* **auth:** classify unavailable database webhooks ([039b30e](https://github.com/zuohuadong/supacloud/commit/039b30efd03045b87be4289b25a11bed57ae5c42))
* **auth:** close SupAuth shared runtime boundary gaps ([#477](https://github.com/zuohuadong/supacloud/issues/477)) ([14d1d64](https://github.com/zuohuadong/supacloud/commit/14d1d64b1ae05fd9c9c8390d318d9d3a97c6ced6))
* **auth:** install official GoTrue archives ([68101df](https://github.com/zuohuadong/supacloud/commit/68101df6d998fc232c890f34a4a5c6a31f6760ec))
* **auth:** install official GoTrue archives ([c36dcd8](https://github.com/zuohuadong/supacloud/commit/c36dcd8942033cc90edd19c1f02c0a5c102e1ea9))
* **auth:** isolate third-party JWT verification ([#467](https://github.com/zuohuadong/supacloud/issues/467)) ([c7dae36](https://github.com/zuohuadong/supacloud/commit/c7dae365b64bb6dd258c6a14eba3c936a636e6c0))
* **auth:** normalize public oauth client secrets ([#252](https://github.com/zuohuadong/supacloud/issues/252)) ([1f65f1f](https://github.com/zuohuadong/supacloud/commit/1f65f1f4d4ecf3f486f8367057bd5e3b14f3296e))
* **auth:** preserve OpenAPI passkey defaults ([98a3c6a](https://github.com/zuohuadong/supacloud/commit/98a3c6a395c2e01c0414b3d99c30f537ff98a7c5))
* **auth:** remove legacy HS256 from jwt_keys to fix GoTrue signing key selection ([eb6675d](https://github.com/zuohuadong/supacloud/commit/eb6675dba15c32bcc31ab0df4f6677b7c7930a2b))
* **auth:** repair tenant auth schema ownership ([e4e18c0](https://github.com/zuohuadong/supacloud/commit/e4e18c0fd4eb30b2a14e6a4a2c6b9bd86b5ec119))
* **auth:** sign GoTrue admin tokens with project JWKS ([1b4f7a4](https://github.com/zuohuadong/supacloud/commit/1b4f7a47907e3ff8740c629fd5f3616ae548618e))
* **auth:** support empty encrypted secrets ([e7425df](https://github.com/zuohuadong/supacloud/commit/e7425df553cccc395a5a9936c8263126256fea1e))
* **auth:** support empty encrypted secrets ([f75b2db](https://github.com/zuohuadong/supacloud/commit/f75b2db47ffff190e6f4b9cc5eee6cb643620004))
* **auth:** support shared GoTrue runtime owner ([93dd1be](https://github.com/zuohuadong/supacloud/commit/93dd1be9306d3e86ebdea024ab3ee5aa08a7c95f))
* **auth:** use ES256 for GoTrue admin proxy ([728eed2](https://github.com/zuohuadong/supacloud/commit/728eed28f242e4861138921a11b4f2702890434b))
* backfill migration ledger timestamps ([710f29a](https://github.com/zuohuadong/supacloud/commit/710f29a11a97b29ea731c57aa77bec5ad5f25249))
* cap background queue control-plane pressure ([ac1c62f](https://github.com/zuohuadong/supacloud/commit/ac1c62f3784af66bb8a1a69c4f7ddbb3c83a0097))
* **ci:** isolate auth migration secrets ([ab78968](https://github.com/zuohuadong/supacloud/commit/ab789680ed41f972d5ba865e278cc4785395b384))
* **ci:** isolate process-global Bun module mocks ([76eadac](https://github.com/zuohuadong/supacloud/commit/76eadac4a2f8b881930ddbda5d78cae9fd274e87))
* **ci:** pin Bun runtime to 1.3.14 ([03304e8](https://github.com/zuohuadong/supacloud/commit/03304e821eeab32849004c623af34b3c96bee0ce))
* **cli:** avoid gateway init for one-shot commands ([#281](https://github.com/zuohuadong/supacloud/issues/281)) ([69be7a8](https://github.com/zuohuadong/supacloud/commit/69be7a8d3bbcb046a7394a6110b0a10fe1775ef6))
* **config:** raise background task concurrency default to 20 ([1c3cf09](https://github.com/zuohuadong/supacloud/commit/1c3cf099e20b07f96684409451bdcadbfebacfc9))
* **edge-runtime:** inject tenant-local Postrust REST URL ([#397](https://github.com/zuohuadong/supacloud/issues/397)) ([e1ad57e](https://github.com/zuohuadong/supacloud/commit/e1ad57e78038a028c268f0a79d9784daac574b08))
* **edge-runtime:** tolerate missing functions directory ([ec3cbad](https://github.com/zuohuadong/supacloud/commit/ec3cbadf7080903d26c4e843f6d4f2da90ff3cd2))
* **gateway,storage:** inject Host/X-Forwarded-Proto headers and bootstrap storage RLS policies ([#275](https://github.com/zuohuadong/supacloud/issues/275)) ([b2c56a7](https://github.com/zuohuadong/supacloud/commit/b2c56a7160289845d654973dedc26ea625f96e96))
* **gateway:** allow forwarded CORS headers ([e86239b](https://github.com/zuohuadong/supacloud/commit/e86239b35e4721848504ec416ecf6683ae5daa69))
* **gateway:** allow forwarded CORS headers ([2912d50](https://github.com/zuohuadong/supacloud/commit/2912d50b68400d9b877a5d8402f0424986ca6284))
* **gateway:** allow tus preflight headers ([fbeac27](https://github.com/zuohuadong/supacloud/commit/fbeac27094e1f965eef2a72cfd0a9f7b59a0ffce))
* **gateway:** authorize Caddy route domains for TLS ask ([19439d0](https://github.com/zuohuadong/supacloud/commit/19439d0d835e86ad22e59bc75213709ec1b17a84))
* **gateway:** authorize on-demand TLS for frontend custom domains ([6c3a954](https://github.com/zuohuadong/supacloud/commit/6c3a954708e7a18f60c1126f13379295436871ec))
* **gateway:** authorize on-demand TLS for frontend custom domains ([#222](https://github.com/zuohuadong/supacloud/issues/222)) ([7bb18ae](https://github.com/zuohuadong/supacloud/commit/7bb18ae0b120f7e28fcd682924bc85c4d053692c))
* **gateway:** block configured Caddy TLS domains ([2ad13da](https://github.com/zuohuadong/supacloud/commit/2ad13daedd3aef4675fe5ea4ba0030db57655de7))
* **gateway:** bound rate-limit memory ([7fc8b26](https://github.com/zuohuadong/supacloud/commit/7fc8b265cd1a5f2a9b414ed3569c99cfd4f3c262))
* **gateway:** disable streaming on Caddy proxy for storage compat routes ([#264](https://github.com/zuohuadong/supacloud/issues/264)) ([ed67e4f](https://github.com/zuohuadong/supacloud/commit/ed67e4f73af7f607045021b99deb69a6ffb862bd))
* **gateway:** ensure Caddy JSON config self-heals on cold start and restart ([#319](https://github.com/zuohuadong/supacloud/issues/319)) ([8d30be3](https://github.com/zuohuadong/supacloud/commit/8d30be3f4899f0a9e1db466559571940cadc5371))
* **gateway:** harden redirect route updates ([278c177](https://github.com/zuohuadong/supacloud/commit/278c1776742ed4530bdab0c8c234b2e59cea34b6))
* **gateway:** migrate hydrated storage routes ([#283](https://github.com/zuohuadong/supacloud/issues/283)) ([8d4a7f1](https://github.com/zuohuadong/supacloud/commit/8d4a7f1cb478ecbe718ad91408bf9f529b0b593e))
* **gateway:** omit empty Caddy response headers ([aa58937](https://github.com/zuohuadong/supacloud/commit/aa58937c09fa2dece951df712dd63c06700eae4a))
* **gateway:** preserve external auth upstream on rebuild ([2a178d3](https://github.com/zuohuadong/supacloud/commit/2a178d34b68efeb06429a0c0f8bf0c70df11e7c9))
* **gateway:** preserve frontend origins in Caddy CORS ([#225](https://github.com/zuohuadong/supacloud/issues/225)) ([5fe9905](https://github.com/zuohuadong/supacloud/commit/5fe9905f2f978399b4cdc2a1985b72935051fc0f))
* **gateway:** preserve storage SDK route prefix ([fb80b09](https://github.com/zuohuadong/supacloud/commit/fb80b09c05a7885d3e53391c74dcb09de99d1b65))
* **gateway:** preserve TUS CORS and capabilities ([60e48c4](https://github.com/zuohuadong/supacloud/commit/60e48c4da58d878103a0fce1b7cbccc2d0343e0a))
* **gateway:** raise default API rate limits ([e01c5c1](https://github.com/zuohuadong/supacloud/commit/e01c5c18f2bcd6a09bf55efe8de51575650f39fc))
* **gateway:** raise default API rate limits ([49c09a4](https://github.com/zuohuadong/supacloud/commit/49c09a4e377f9c5e224d0ac115da2e5408bb7a5b))
* **gateway:** reconcile managed route drift ([ddaf522](https://github.com/zuohuadong/supacloud/commit/ddaf5229f3a65bbf0127eb344539b1347f617f8c))
* **gateway:** reconcile managed route drift ([32752f8](https://github.com/zuohuadong/supacloud/commit/32752f805687d6e9e037f393ff1996056b7a9038))
* **gateway:** stop static frontend fallback leaks ([48aaaa3](https://github.com/zuohuadong/supacloud/commit/48aaaa3c35d7cb4538d3f20a613579b480e23eba))
* **gateway:** strip storage prefix in Caddy routes ([29987fc](https://github.com/zuohuadong/supacloud/commit/29987fc8af61de250337b921ac9ea03f9f308c24))
* **gateway:** strip upstream CORS headers in Caddy routes ([#232](https://github.com/zuohuadong/supacloud/issues/232)) ([4670aca](https://github.com/zuohuadong/supacloud/commit/4670acaf08a0c843e9066242542eebf061a9fc6d))
* **gateway:** support 500MiB TUS uploads ([579b967](https://github.com/zuohuadong/supacloud/commit/579b967703e0bd06044ec25d7eee7150388d50fc))
* **gateway:** support additional api domains ([#286](https://github.com/zuohuadong/supacloud/issues/286)) ([5555e19](https://github.com/zuohuadong/supacloud/commit/5555e199ddc04aaa58ae6c3e4858a9d81931bb0a))
* **gateway:** support clean caddy reconcile ([a848dc6](https://github.com/zuohuadong/supacloud/commit/a848dc695e738e213cc6ecebe0b697c6f2bf9f7a))
* **gateway:** support mounted static custom routes ([#356](https://github.com/zuohuadong/supacloud/issues/356)) ([f6ced08](https://github.com/zuohuadong/supacloud/commit/f6ced083f2f94b041fc8168a4ac4eb14d21080dd))
* harden Caddy config publishing ([d727840](https://github.com/zuohuadong/supacloud/commit/d727840c55cb8b51a17c0a8979e14d3080866ec3))
* harden PostGREST tenant schema defaults and watchdog alerts ([9637aad](https://github.com/zuohuadong/supacloud/commit/9637aad2a168cb9043d2afdece050a912637e9e7))
* harden static serve edge cases ([121a2f5](https://github.com/zuohuadong/supacloud/commit/121a2f5558d721e0653d7acf9317d8befeea5fc7))
* **installer:** gate legacy supabase compose cleanup ([#347](https://github.com/zuohuadong/supacloud/issues/347)) ([d721e4d](https://github.com/zuohuadong/supacloud/commit/d721e4da9163c9e9d683f04ddf0087e9fc57789f))
* make generated WeChat functions self-contained ([#436](https://github.com/zuohuadong/supacloud/issues/436)) ([219a1df](https://github.com/zuohuadong/supacloud/commit/219a1df9aea1ae5238517f56e76e5d853a07221e))
* **management-api:** add GoTrue reconcile to RuntimeReconcile worker ([e721c4a](https://github.com/zuohuadong/supacloud/commit/e721c4aabf92f81e459e6b04c8b358c6ba409a16))
* **management-api:** allow new supacloud task headers ([c31eb75](https://github.com/zuohuadong/supacloud/commit/c31eb75d15a3ffcd2942e536ea1938c056b20ac8))
* **management-api:** allow standard idempotency header in CORS ([#435](https://github.com/zuohuadong/supacloud/issues/435)) ([a13614b](https://github.com/zuohuadong/supacloud/commit/a13614be173f1911a9e792eae4fa16c6fd3a9869))
* **management-api:** derive studio host from api domain ([e6935d7](https://github.com/zuohuadong/supacloud/commit/e6935d7e2cbf2991a652ec04cd0f350beafce242))
* **management-api:** disable frontend kong buffering ([2d0129d](https://github.com/zuohuadong/supacloud/commit/2d0129d6d15d3bedd186b626efb60f32efec0eb4))
* **management-api:** expose content disposition in gateway cors ([#351](https://github.com/zuohuadong/supacloud/issues/351)) ([638d2de](https://github.com/zuohuadong/supacloud/commit/638d2de455103d46da6358ce019d29493d96bf5a))
* **management-api:** expose platform capability status ([#332](https://github.com/zuohuadong/supacloud/issues/332)) ([28cb6fb](https://github.com/zuohuadong/supacloud/commit/28cb6fb222b17f9f662d16ebaa3c2c762b18f7e8))
* **management-api:** harden diagnostics health checks ([a69b21f](https://github.com/zuohuadong/supacloud/commit/a69b21fd4decaebe603d78eacec436226f5a5a40))
* **management-api:** harden runtime compatibility ([42c936c](https://github.com/zuohuadong/supacloud/commit/42c936cdebeff3e42260b44eea105d302159de7e))
* **management-api:** inject key_ops sign for legacy ES256 signing keys ([74dcc11](https://github.com/zuohuadong/supacloud/commit/74dcc112f9a210a7b50cf555c9f95f1f81fb9cce))
* **management-api:** isolate API test database mocks ([4efc282](https://github.com/zuohuadong/supacloud/commit/4efc2827edfff63d558d6274ae199f91f68f60ca))
* **management-api:** isolate static serve entrypoint ([#189](https://github.com/zuohuadong/supacloud/issues/189)) ([2e2cf3a](https://github.com/zuohuadong/supacloud/commit/2e2cf3a5f460d5f674bd995cb97e70da130043de))
* **management-api:** isolate storage auth tests ([a913cef](https://github.com/zuohuadong/supacloud/commit/a913ceffe42de2cc0871fb5b409b830feac8e1e6))
* **management-api:** mark storage enterprise capabilities unavailable ([#345](https://github.com/zuohuadong/supacloud/issues/345)) ([7b273b5](https://github.com/zuohuadong/supacloud/commit/7b273b5ad5f57badab204f10e3463145c0287d8b))
* **management-api:** prefer bun auth provider templates ([#343](https://github.com/zuohuadong/supacloud/issues/343)) ([6f7d858](https://github.com/zuohuadong/supacloud/commit/6f7d858291051f5205f9e2781ea004844d4ba23f))
* **management-api:** prevent empty_stream connection reset during frontend zip upload ([#298](https://github.com/zuohuadong/supacloud/issues/298)) ([3687228](https://github.com/zuohuadong/supacloud/commit/36872281590f66fd92ff6cd76891c2e1bfa085a9))
* **management-api:** quote JSON values correctly for systemd EnvironmentFile ([522240e](https://github.com/zuohuadong/supacloud/commit/522240ea766cc52a358f3098a11d12ab39bbf5af))
* **management-api:** redact sensitive Caddy request headers ([#440](https://github.com/zuohuadong/supacloud/issues/440)) ([e83e25d](https://github.com/zuohuadong/supacloud/commit/e83e25d8bc24135da9a33a66008591284c322c47))
* **management-api:** replace process-global mock.module with spyOn in auth-users test ([e7b5d61](https://github.com/zuohuadong/supacloud/commit/e7b5d61e675ea78fec67263bd75cc13d2dd1eb39))
* **management-api:** return 404 for unmatched gateway hosts ([#411](https://github.com/zuohuadong/supacloud/issues/411)) ([efb2590](https://github.com/zuohuadong/supacloud/commit/efb2590dfa973a0cc41f5d977801309884286f12))
* **management-api:** route project branches to real handlers ([#326](https://github.com/zuohuadong/supacloud/issues/326)) ([da14c88](https://github.com/zuohuadong/supacloud/commit/da14c88ed263b995b11af953430d9a630d2daf3e))
* **management-api:** serialize caddy config publishes ([#399](https://github.com/zuohuadong/supacloud/issues/399)) ([20eb4c9](https://github.com/zuohuadong/supacloud/commit/20eb4c990e59299e9dde04d5850482e7a220884e))
* **management-api:** stabilize auth user update proxy ([#410](https://github.com/zuohuadong/supacloud/issues/410)) ([b954e71](https://github.com/zuohuadong/supacloud/commit/b954e7165d146f57436cb7b371f34e0c2ebbd9e1))
* **management-api:** support generic postgres health ([51e23a1](https://github.com/zuohuadong/supacloud/commit/51e23a15c0e2291380cf5bbe19207787d3aa5092))
* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))
* **management-api:** sync project rbac metadata with gotrue put ([#318](https://github.com/zuohuadong/supacloud/issues/318)) ([771d172](https://github.com/zuohuadong/supacloud/commit/771d1722f06565b55be2de380b14a34adc00ab9b))
* **management-api:** use release binary for frontend static units ([#187](https://github.com/zuohuadong/supacloud/issues/187)) ([ce51480](https://github.com/zuohuadong/supacloud/commit/ce51480fedaf0a86ef62b0a55e4468ac1b1e165e))
* **management-api:** validate background invoker users ([63bb67f](https://github.com/zuohuadong/supacloud/commit/63bb67f11c85e6862cb76e909a9315815be9cd26))
* **management-api:** verify project secret upserts ([87c9260](https://github.com/zuohuadong/supacloud/commit/87c9260682f3031b85cb97a47fdc62c53f35a003))
* **management-api:** verify project secret upserts ([446dfca](https://github.com/zuohuadong/supacloud/commit/446dfca4eab79b084c8498224414762ae7d364c6))
* **postgres:** add Docker Pigsty 4.4 compatibility ([1a65158](https://github.com/zuohuadong/supacloud/commit/1a65158e0199c1a52aeed4614094d034a3d3341c))
* **rbac:** isolate user permissions by application ([31521a3](https://github.com/zuohuadong/supacloud/commit/31521a3a501075623baf3b61f894ae2d0f65ee75))
* **rbac:** isolate user permissions by application ([ac71467](https://github.com/zuohuadong/supacloud/commit/ac71467715b1bf485f8aa652e14080388f6204a3))
* **rbac:** preserve scoped permission boundaries ([04e0216](https://github.com/zuohuadong/supacloud/commit/04e0216eb41f659c7162f56683cbca311ef321e4))
* **realtime:** configure v2.109 internal credentials ([26a900f](https://github.com/zuohuadong/supacloud/commit/26a900fb6ab2d5a9af6b1279137f2bc60ff7f831))
* **realtime:** dedupe auto-attached triggers ([3dbafc8](https://github.com/zuohuadong/supacloud/commit/3dbafc897af3b01cc3da4990545627d5b113f9e4))
* **realtime:** dedupe auto-attached triggers ([c1803fd](https://github.com/zuohuadong/supacloud/commit/c1803fdadea0e923972269930b299237d23a2a31))
* **realtime:** harden global service startup ([9795274](https://github.com/zuohuadong/supacloud/commit/9795274550328645dd365977dea81c0623ba85e2))
* **realtime:** keep systemd unit upgrade-safe ([d63fa82](https://github.com/zuohuadong/supacloud/commit/d63fa829afdd473565dbf66e7b3391b69758ec28))
* **realtime:** retry tenant registration while container is starting ([d6b320a](https://github.com/zuohuadong/supacloud/commit/d6b320a6c72167fc4d6060f728ba07f770bb2386))
* **realtime:** support v2.109 service startup ([900ccf8](https://github.com/zuohuadong/supacloud/commit/900ccf83978d5c0a996aa009785a9ce5e2b1e5cf))
* resolve storage project refs from routing config ([#170](https://github.com/zuohuadong/supacloud/issues/170)) ([b15ff95](https://github.com/zuohuadong/supacloud/commit/b15ff9580825665fba3e68a13827d9fffcdfceaa))
* restore frontend caddy routes during reconcile ([#223](https://github.com/zuohuadong/supacloud/issues/223)) ([42e5aa1](https://github.com/zuohuadong/supacloud/commit/42e5aa1f42ab1cdb37a7f621dcc854efa2e28509))
* restore studio compatibility routes ([3aacf63](https://github.com/zuohuadong/supacloud/commit/3aacf63caf25da68e5ea791e3467943bdc7b343e))
* restore transitionTaskToRunning repository helper ([faccc56](https://github.com/zuohuadong/supacloud/commit/faccc56f642c1880c3702911b7b6713c0b1e14d8))
* **routing:** prefer HTTPS for public custom domains ([ea37d35](https://github.com/zuohuadong/supacloud/commit/ea37d359b79d10c0a3787ac2b93933680eb2ca00))
* **runtime:** propagate signup flags to gotrue env ([c79a15a](https://github.com/zuohuadong/supacloud/commit/c79a15aafba6f14263f281a43a28b99f987677b3))
* **runtime:** update companion binary download versions ([d88232f](https://github.com/zuohuadong/supacloud/commit/d88232f2fd244d510b20006f0094e5367d4c79b2))
* separate platform mirror table from business public.tasks, add invoker unknown circuit breaker, fix WorkerPool NaN metrics ([ce2b482](https://github.com/zuohuadong/supacloud/commit/ce2b48207205a7430a467d8dde83d8347005ca75))
* separate platform mirror table, invoker circuit breaker, WorkerPool NaN metrics ([#177](https://github.com/zuohuadong/supacloud/issues/177)) ([2b31821](https://github.com/zuohuadong/supacloud/commit/2b31821d83276f73af9b6267e32fcdef2c098784))
* spawn static workers from release binary path ([#191](https://github.com/zuohuadong/supacloud/issues/191)) ([88a79fc](https://github.com/zuohuadong/supacloud/commit/88a79fc4675f413af22d7d3aa37b3fd7ccddd3df))
* stop bootstrapping pgsodium in self-host postgres ([#226](https://github.com/zuohuadong/supacloud/issues/226)) ([3092e1e](https://github.com/zuohuadong/supacloud/commit/3092e1efec0897e1eb32c2a20a8fc9e4bcc00588))
* **storage:** accept configured api domains for sdk requests ([#277](https://github.com/zuohuadong/supacloud/issues/277)) ([3d23d1a](https://github.com/zuohuadong/supacloud/commit/3d23d1add7e8adb326f9691ecc12acebf77671e3))
* **storage:** add CORS headers to Storage API responses ([ca7b50b](https://github.com/zuohuadong/supacloud/commit/ca7b50b8e652892659e507957446825e911d3c68))
* **storage:** allow provisioning projects to bootstrap objects ([6275415](https://github.com/zuohuadong/supacloud/commit/62754158d6612e7ccd53f97faa253e88fcba7afb))
* **storage:** expose TUS capability headers ([bbffc44](https://github.com/zuohuadong/supacloud/commit/bbffc44c85effaa7006ed12d708e0a5379fc6a81))
* **storage:** let S3 SigV4 bypass API bearer guard ([f2a5c7c](https://github.com/zuohuadong/supacloud/commit/f2a5c7c1979d6c9ba668842cd0d7fbe2f555e59f))
* **storage:** preserve object mimetype on downloads ([e7142da](https://github.com/zuohuadong/supacloud/commit/e7142da0636bd0689c9dbb7d6dd6ad355679f969))
* **storage:** preserve TUS capability responses ([0339ed6](https://github.com/zuohuadong/supacloud/commit/0339ed63091a7ca19f2f8f51a38f9301ea13d002))
* **storage:** prioritize S3 compatibility routes ([e3b57d3](https://github.com/zuohuadong/supacloud/commit/e3b57d3d6a8576477e733ad979595d1feccac5d3))
* support bigint migration ledgers ([6e63228](https://github.com/zuohuadong/supacloud/commit/6e63228e09541d73bedbf82fcff93f0152a68e62))
* **upgrade:** tune edge runtime systemd capacity with daemon-reload ([a4fedf5](https://github.com/zuohuadong/supacloud/commit/a4fedf5d526314d5a94ed8feefa698d8bbea5fab))
* **web-console:** repair studio health surfaces ([0822a80](https://github.com/zuohuadong/supacloud/commit/0822a80678baf1053efedb400c73a2db9bcdf3d3))
* **web-console:** repair studio health surfaces ([27e3e41](https://github.com/zuohuadong/supacloud/commit/27e3e41226a9d8715cf553ea0a655bea14bea10c))
* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))


### Elegance & Refactoring

* **gateway:** generalize SupAuth hosted login to hosted auth page routes ([14a2b07](https://github.com/zuohuadong/supacloud/commit/14a2b07bf392f1af22fb435921ac817ea1f402f0))
* **gateway:** move CORS enforcement from application layer to Caddy ([8cd4c7a](https://github.com/zuohuadong/supacloud/commit/8cd4c7a2dad217e5e4530d44afb0627dd565f2cf))
* remove Kong gateway provider, hardcode Caddy as sole gateway ([90ae018](https://github.com/zuohuadong/supacloud/commit/90ae018316bbb80d5fdb1d89ccf672c6e4b1c16c))


### Performance Improvements

* raise background task concurrency cap ([dbbfb27](https://github.com/zuohuadong/supacloud/commit/dbbfb27cb6bb18b8b99ca4fca311dbe98289bc4e))


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/management-api ([d1693bf](https://github.com/zuohuadong/supacloud/commit/d1693bf96eba309eb8aba718163ec745e2bfcd5c))
* **deps-dev:** bump @supabase/supabase-js in /packages/management-api ([#422](https://github.com/zuohuadong/supacloud/issues/422)) ([d0f81d7](https://github.com/zuohuadong/supacloud/commit/d0f81d759b50564dda428408d8526ef7d627d9c7))
* **deps-dev:** bump typescript in /packages/management-api ([#413](https://github.com/zuohuadong/supacloud/issues/413)) ([834df74](https://github.com/zuohuadong/supacloud/commit/834df7462c5c3b2f03ada9cd43772b8c591f19c2))
* **deps:** bump @clack/prompts in /packages/management-api ([#425](https://github.com/zuohuadong/supacloud/issues/425)) ([a946a30](https://github.com/zuohuadong/supacloud/commit/a946a308e53218c65f6097ea836bd916a1ea0382))
* **deps:** bump @sinclair/typebox in /packages/management-api ([a97b9d4](https://github.com/zuohuadong/supacloud/commit/a97b9d4e57912148e313e5d71f291c3ab590d0f8))
* **deps:** bump @sinclair/typebox in /packages/management-api ([#424](https://github.com/zuohuadong/supacloud/issues/424)) ([4c585d9](https://github.com/zuohuadong/supacloud/commit/4c585d93d2dba825e6941abe3b5573e9832ed80f))
* **deps:** bump @svadmin/core from 0.30.0 to 0.31.0 in /packages/management-api ([ce0fb94](https://github.com/zuohuadong/supacloud/commit/ce0fb94ada57fda8b99b7baa131e0d3ac5d05227))
* **deps:** bump @svadmin/core in /packages/management-api ([#296](https://github.com/zuohuadong/supacloud/issues/296)) ([345aeb5](https://github.com/zuohuadong/supacloud/commit/345aeb508e206a8052bc6ec15c2eb602dce3b238))
* **deps:** bump @svadmin/core in /packages/management-api ([#310](https://github.com/zuohuadong/supacloud/issues/310)) ([68b6273](https://github.com/zuohuadong/supacloud/commit/68b6273f56b34815eaf3a3ed2fb01cddb5dc203b))
* **deps:** bump nanoid from 5.1.16 to 6.0.0 in /packages/management-api ([9a03ac7](https://github.com/zuohuadong/supacloud/commit/9a03ac780cf6a1b8d7a042d0bcfc9c6275ecbdd3))
* **deps:** bump nanoid in /packages/management-api ([78f88aa](https://github.com/zuohuadong/supacloud/commit/78f88aaf182e8c4ddf18a75aa0856d13cb35d04c))
* **deps:** bump nanoid in /packages/management-api ([#418](https://github.com/zuohuadong/supacloud/issues/418)) ([13b5890](https://github.com/zuohuadong/supacloud/commit/13b5890d5b49588aa2ae278c67cb613a88813d1e))
* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))
* **realtime:** bump image to v2.109.1 ([2764a13](https://github.com/zuohuadong/supacloud/commit/2764a130c76ccd0a40c6bf3fb0a9c6d5e906b801))
* release main ([653b3e1](https://github.com/zuohuadong/supacloud/commit/653b3e1ceb747d9d1f550ef7a14981a83457173e))
* release main ([c01074c](https://github.com/zuohuadong/supacloud/commit/c01074c88682dae0283de60b991a86d2a391c9eb))
* release main ([77e93ee](https://github.com/zuohuadong/supacloud/commit/77e93eef13a85052561c1858322d8f5eb1365091))
* release main ([4cedd82](https://github.com/zuohuadong/supacloud/commit/4cedd827eeb6ad003875f6cfac786e727dde2003))
* release main ([0bd41fc](https://github.com/zuohuadong/supacloud/commit/0bd41fc27495e5e61f00bd1136c8f3a4176dfac2))
* release main ([569d8b2](https://github.com/zuohuadong/supacloud/commit/569d8b298dfef8c1baf93d1a2342587c03538b17))
* release main ([8335db6](https://github.com/zuohuadong/supacloud/commit/8335db6d59eb47d21b6235c17b857b308f8c396b))
* release main ([b23caf2](https://github.com/zuohuadong/supacloud/commit/b23caf22d4bc9cde1d3fae9735edec0868604824))
* release main ([47cdcd0](https://github.com/zuohuadong/supacloud/commit/47cdcd0df81b607e9b1e2a123d9508d86e5d975a))
* release main ([f7d5388](https://github.com/zuohuadong/supacloud/commit/f7d53883c152fb4c3019c2ada53333421551ed47))
* release main ([21f7082](https://github.com/zuohuadong/supacloud/commit/21f7082027faac448ea0309f234302c6c493f7a2))
* release main ([48dde3e](https://github.com/zuohuadong/supacloud/commit/48dde3ed8788757b2a6835f02f1162139570572c))
* release main ([16f7505](https://github.com/zuohuadong/supacloud/commit/16f7505e8739d1fd5681e6613984c2be3e20743e))
* release main ([484a32a](https://github.com/zuohuadong/supacloud/commit/484a32ae8870f4c4bb6f81d40b429e265c97bb43))
* release main ([6499e78](https://github.com/zuohuadong/supacloud/commit/6499e78e21cd196a72995d6f62b66aba3a9dcbf7))
* release main ([865d4eb](https://github.com/zuohuadong/supacloud/commit/865d4eb4bbcd6116b9cb364c6a1def2e0d1c78c6))
* release main ([5fc267c](https://github.com/zuohuadong/supacloud/commit/5fc267c184196aa7ecf1296095e3d790cbc4c851))
* release main ([bd4f584](https://github.com/zuohuadong/supacloud/commit/bd4f5846751c9d633740ca35bcd97d7be401eeee))
* release main ([f6203a1](https://github.com/zuohuadong/supacloud/commit/f6203a18e7b25e008f55b89dd4abccf5a0dc4a3a))
* release main ([6d1b079](https://github.com/zuohuadong/supacloud/commit/6d1b07931ce67e86c0897ecb16c6d9701c2760fc))
* release main ([e3fce14](https://github.com/zuohuadong/supacloud/commit/e3fce141d731e79acbc7e720cb9b3b7d9673e1e4))
* release main ([d0f2abb](https://github.com/zuohuadong/supacloud/commit/d0f2abbe6a8cb37a314b020ea3c9cf8f4b204293))
* release main ([e7ff9f8](https://github.com/zuohuadong/supacloud/commit/e7ff9f89f96b488fbc4fed22375e7271595fa41c))
* release main ([fef772b](https://github.com/zuohuadong/supacloud/commit/fef772bd74e359b389bf800a99bcf9fc75d93d40))
* release main ([7b8ccce](https://github.com/zuohuadong/supacloud/commit/7b8ccce96d4afe0284a636a2c52491c934685f4b))
* release main ([ac2e013](https://github.com/zuohuadong/supacloud/commit/ac2e013fcf3d3d221e6fd432b2f2a7dfd8626bdd))
* release main ([0d86f9c](https://github.com/zuohuadong/supacloud/commit/0d86f9c37d946fd48389c063a7e495f80780205c))
* release main ([ddd0f0f](https://github.com/zuohuadong/supacloud/commit/ddd0f0f382368a33b6a9cf56f9055a3f112fc984))
* release main ([4cd316f](https://github.com/zuohuadong/supacloud/commit/4cd316fca513a1006f066fa9a1585f8b54fc5429))
* release main ([332779d](https://github.com/zuohuadong/supacloud/commit/332779d2443cebfcd10e9a6f342a89cff0ce2b8e))
* release main ([186d34c](https://github.com/zuohuadong/supacloud/commit/186d34c60a434af914739bbaaf011f6d919adb2e))
* release main ([98d6cf3](https://github.com/zuohuadong/supacloud/commit/98d6cf3b29735b5c273627eb18e2d05213e8acc2))
* release main ([a54272c](https://github.com/zuohuadong/supacloud/commit/a54272c3da74f280dafca77f353d9ecc17a85231))
* release main ([df897c8](https://github.com/zuohuadong/supacloud/commit/df897c8478c8b8585fcb22463bad8d77f9724811))
* release main ([f771a82](https://github.com/zuohuadong/supacloud/commit/f771a82b9b7781994bbbe41dc9cfc56a7b3f67d6))
* release main ([a0cf93b](https://github.com/zuohuadong/supacloud/commit/a0cf93bbbd9902d6644cca4d500ad894d7cbe9ee))
* release main ([b0cad20](https://github.com/zuohuadong/supacloud/commit/b0cad20e97ceb301a543e445de28e4fe463d51b5))
* release main ([962ed99](https://github.com/zuohuadong/supacloud/commit/962ed9968ffc836f08d9830abfb04291b74ad7a8))
* release main ([646910c](https://github.com/zuohuadong/supacloud/commit/646910c748c4696bad8c9ffae7b64d469b3f65dc))
* release main ([b4e3af6](https://github.com/zuohuadong/supacloud/commit/b4e3af6ffcd5709b64b3dc7cb9afbef52d6745c0))
* release main ([bd00921](https://github.com/zuohuadong/supacloud/commit/bd00921cc3bb3bdf41997b4fdca0c9245f56ccee))
* release main ([86c8e5f](https://github.com/zuohuadong/supacloud/commit/86c8e5faee027f6b74d31883aa72bbb8d0a5ccea))
* release main ([da19d76](https://github.com/zuohuadong/supacloud/commit/da19d76cf6893e0d6f0ea7f8e81fb137b70f93b9))
* release main ([3155dec](https://github.com/zuohuadong/supacloud/commit/3155dec72a0075c65c8f90c603fe5fbe64dc5d4f))
* release main ([0483243](https://github.com/zuohuadong/supacloud/commit/0483243b63800657088c3355f726fcbcd5c549b9))
* release main ([eb9a512](https://github.com/zuohuadong/supacloud/commit/eb9a5123659ea8add5c7f2c7b7b4763c8a4c5bf4))
* release main ([55fc8f1](https://github.com/zuohuadong/supacloud/commit/55fc8f1242a6c91877e27ae0c78a69bedd77c678))
* release main ([818629d](https://github.com/zuohuadong/supacloud/commit/818629d6a8d5155f5593e5d808ae4a29cabf68a0))
* release main ([9255f6b](https://github.com/zuohuadong/supacloud/commit/9255f6be7e10201ca74d606f8a83e1baad63e1a8))
* release main ([217a363](https://github.com/zuohuadong/supacloud/commit/217a3631ce32c591b1bfe45cb4c3d215c654d603))
* release main ([c9972f2](https://github.com/zuohuadong/supacloud/commit/c9972f2391d7af4f6d2528073d36b4b897e0b788))
* release main ([b9efb3c](https://github.com/zuohuadong/supacloud/commit/b9efb3c2e035e5757c5ed77c05a9f758934cbf19))
* release main ([ed601d6](https://github.com/zuohuadong/supacloud/commit/ed601d653d543f90944eed727b9dbba58181aca5))
* release main ([1d80732](https://github.com/zuohuadong/supacloud/commit/1d8073239bd1d61fd081d201e712a610c856e381))
* release main ([1e50314](https://github.com/zuohuadong/supacloud/commit/1e503149da21622486356b6c9e46e530cf8e0e6b))
* release main ([2e0cfd7](https://github.com/zuohuadong/supacloud/commit/2e0cfd7a44a53c8df3c88c905ee593ddaddd86b8))
* release main ([391dfa9](https://github.com/zuohuadong/supacloud/commit/391dfa944e425bea2b6f0a2895a6f578c8e5d8f2))
* release main ([cd8987b](https://github.com/zuohuadong/supacloud/commit/cd8987bcc79d680f9011ab930933a874aa591460))
* release main ([6900d86](https://github.com/zuohuadong/supacloud/commit/6900d867fc37d71a99b26249c230b12cc1e5424b))
* release main ([#165](https://github.com/zuohuadong/supacloud/issues/165)) ([a33c515](https://github.com/zuohuadong/supacloud/commit/a33c515b353cb667077b0dc0e70ba5bec35663d9))
* release main ([#169](https://github.com/zuohuadong/supacloud/issues/169)) ([d408960](https://github.com/zuohuadong/supacloud/commit/d408960943e557b5a8282355fac1125bd997442e))
* release main ([#171](https://github.com/zuohuadong/supacloud/issues/171)) ([704036c](https://github.com/zuohuadong/supacloud/commit/704036c698a8c1e51dfd4a7a846f1b8f7a7a46ca))
* release main ([#173](https://github.com/zuohuadong/supacloud/issues/173)) ([cd83f70](https://github.com/zuohuadong/supacloud/commit/cd83f70f2fca238bda93f8e75fdd6d813d47d2df))
* release main ([#176](https://github.com/zuohuadong/supacloud/issues/176)) ([92ab309](https://github.com/zuohuadong/supacloud/commit/92ab309f3b85bd9ee58e4ed2edb568a2cdca02d3))
* release main ([#178](https://github.com/zuohuadong/supacloud/issues/178)) ([2f0f2b9](https://github.com/zuohuadong/supacloud/commit/2f0f2b904949d06d944c6a6a25e956ddd387269c))
* release main ([#185](https://github.com/zuohuadong/supacloud/issues/185)) ([9f24df3](https://github.com/zuohuadong/supacloud/commit/9f24df3fe01e6724e945872fd1e1bffd2ef5b2c1))
* release main ([#186](https://github.com/zuohuadong/supacloud/issues/186)) ([f44d354](https://github.com/zuohuadong/supacloud/commit/f44d354965e49f009fcaa3d536601d31e5405aa7))
* release main ([#188](https://github.com/zuohuadong/supacloud/issues/188)) ([d83d318](https://github.com/zuohuadong/supacloud/commit/d83d3188daa0a9ffde5aaf7a00bdb2c71a32626a))
* release main ([#190](https://github.com/zuohuadong/supacloud/issues/190)) ([c1f4e01](https://github.com/zuohuadong/supacloud/commit/c1f4e0153b0189e24fbf5cbc862fcc06ea1c0dad))
* release main ([#192](https://github.com/zuohuadong/supacloud/issues/192)) ([f7e64b3](https://github.com/zuohuadong/supacloud/commit/f7e64b3901d953d08371863ba26c4122894710d5))
* release main ([#203](https://github.com/zuohuadong/supacloud/issues/203)) ([dff44ec](https://github.com/zuohuadong/supacloud/commit/dff44ec25cd89ac9ef3a8a1d8be052fae65926b3))
* release main ([#205](https://github.com/zuohuadong/supacloud/issues/205)) ([a7754bc](https://github.com/zuohuadong/supacloud/commit/a7754bc5b7c4f1cd6610dd1d1ad8a0ef58a18d14))
* release main ([#207](https://github.com/zuohuadong/supacloud/issues/207)) ([dad42e2](https://github.com/zuohuadong/supacloud/commit/dad42e2634122329053f749e29780973651f9c6a))
* release main ([#215](https://github.com/zuohuadong/supacloud/issues/215)) ([dad1884](https://github.com/zuohuadong/supacloud/commit/dad18846324d86485842ea4dac4f50799c30ebfe))
* release main ([#220](https://github.com/zuohuadong/supacloud/issues/220)) ([53e1e39](https://github.com/zuohuadong/supacloud/commit/53e1e39d353132a2213dd1df312556f8e077e9bf))
* release main ([#224](https://github.com/zuohuadong/supacloud/issues/224)) ([e90b2cb](https://github.com/zuohuadong/supacloud/commit/e90b2cbf93d629be5ddfc818a634201f2bf24bbf))
* release main ([#227](https://github.com/zuohuadong/supacloud/issues/227)) ([749b55d](https://github.com/zuohuadong/supacloud/commit/749b55ddd6da848489ab4599a1b2e4ee787112ba))
* release main ([#233](https://github.com/zuohuadong/supacloud/issues/233)) ([3bae9fd](https://github.com/zuohuadong/supacloud/commit/3bae9fd8e51d93304cc0b12f632b0ecd61db4580))
* release main ([#234](https://github.com/zuohuadong/supacloud/issues/234)) ([29cd36f](https://github.com/zuohuadong/supacloud/commit/29cd36f720b3bc176938b84aaa28107b2bc5941b))
* release main ([#245](https://github.com/zuohuadong/supacloud/issues/245)) ([4848366](https://github.com/zuohuadong/supacloud/commit/48483660aa2876d9119b6a42e44042a6327b6cca))
* release main ([#250](https://github.com/zuohuadong/supacloud/issues/250)) ([2546430](https://github.com/zuohuadong/supacloud/commit/2546430aec5628f83766de4f9bf7e9ae4750bc2e))
* release main ([#253](https://github.com/zuohuadong/supacloud/issues/253)) ([5f543bd](https://github.com/zuohuadong/supacloud/commit/5f543bd7c7bb5987aa79ed9a75317f4ba16c0070))
* release main ([#255](https://github.com/zuohuadong/supacloud/issues/255)) ([7ada25b](https://github.com/zuohuadong/supacloud/commit/7ada25b5304b0200f13ed955b0f302013479cf5e))
* release main ([#263](https://github.com/zuohuadong/supacloud/issues/263)) ([662fe05](https://github.com/zuohuadong/supacloud/commit/662fe05cdb817775061edb1eabea44f0f6ef8759))
* release main ([#266](https://github.com/zuohuadong/supacloud/issues/266)) ([2dbb73d](https://github.com/zuohuadong/supacloud/commit/2dbb73d863449a11d380897c22935f5181b643e0))
* release main ([#276](https://github.com/zuohuadong/supacloud/issues/276)) ([7e8a370](https://github.com/zuohuadong/supacloud/commit/7e8a37057d96e5ff89921be5b44153a9b1b956f0))
* release main ([#278](https://github.com/zuohuadong/supacloud/issues/278)) ([ea1c4a4](https://github.com/zuohuadong/supacloud/commit/ea1c4a4bc45e51b05bc9ea2a3abb2a12182317d5))
* release main ([#282](https://github.com/zuohuadong/supacloud/issues/282)) ([0393509](https://github.com/zuohuadong/supacloud/commit/03935092b86a6e8f14b32c8e668530043613fe1f))
* release main ([#287](https://github.com/zuohuadong/supacloud/issues/287)) ([8cf155e](https://github.com/zuohuadong/supacloud/commit/8cf155e39a11a09bc0d1c46066b5047b3bd5eb31))
* release main ([#297](https://github.com/zuohuadong/supacloud/issues/297)) ([a61e3ce](https://github.com/zuohuadong/supacloud/commit/a61e3ce4fdee76fba5d74a402534bfd573e71027))
* release main ([#299](https://github.com/zuohuadong/supacloud/issues/299)) ([1eb1534](https://github.com/zuohuadong/supacloud/commit/1eb15343be13d66b2fa084e91c830081732522da))
* release main ([#305](https://github.com/zuohuadong/supacloud/issues/305)) ([b11bc1f](https://github.com/zuohuadong/supacloud/commit/b11bc1fd3cf808001afb41693ecea752455a787d))
* release main ([#308](https://github.com/zuohuadong/supacloud/issues/308)) ([ff2e130](https://github.com/zuohuadong/supacloud/commit/ff2e130a673d27a07f46d97a2697edcc18c5e98d))
* release main ([#315](https://github.com/zuohuadong/supacloud/issues/315)) ([28ed817](https://github.com/zuohuadong/supacloud/commit/28ed817198dda6129f74225bda0d2b75f43cee45))
* release main ([#317](https://github.com/zuohuadong/supacloud/issues/317)) ([4bf8ded](https://github.com/zuohuadong/supacloud/commit/4bf8dedd9e37f360ef87835e740114a9915a0024))
* release main ([#320](https://github.com/zuohuadong/supacloud/issues/320)) ([4e05813](https://github.com/zuohuadong/supacloud/commit/4e05813bf409253ca1185e5896acac1a0db1b467))
* release main ([#324](https://github.com/zuohuadong/supacloud/issues/324)) ([283c2c7](https://github.com/zuohuadong/supacloud/commit/283c2c7b61aaceeecc6a5ebd6027f09fe83baa47))
* release main ([#327](https://github.com/zuohuadong/supacloud/issues/327)) ([7bc49a4](https://github.com/zuohuadong/supacloud/commit/7bc49a4c7b3e8ffd00e1619ea1676086ce509a21))
* release main ([#329](https://github.com/zuohuadong/supacloud/issues/329)) ([ae82b15](https://github.com/zuohuadong/supacloud/commit/ae82b15453debf895c9a8615586b84bddd8e5e4e))
* release main ([#333](https://github.com/zuohuadong/supacloud/issues/333)) ([19d05e8](https://github.com/zuohuadong/supacloud/commit/19d05e8a18179b68f3574787e3da7117ba749b2b))
* release main ([#336](https://github.com/zuohuadong/supacloud/issues/336)) ([384289f](https://github.com/zuohuadong/supacloud/commit/384289f4cb19669b263180b55891a51a13c48f44))
* release main ([#344](https://github.com/zuohuadong/supacloud/issues/344)) ([ee20603](https://github.com/zuohuadong/supacloud/commit/ee20603931beccc031ee6821ad8df1fdca5971a4))
* release main ([#346](https://github.com/zuohuadong/supacloud/issues/346)) ([dea1a49](https://github.com/zuohuadong/supacloud/commit/dea1a49810b0795b586d7eee6b1ba1a42d73be4d))
* release main ([#348](https://github.com/zuohuadong/supacloud/issues/348)) ([6e4d33c](https://github.com/zuohuadong/supacloud/commit/6e4d33cb46a97ab82bc8f6711f1f5a4a1bb9a019))
* release main ([#353](https://github.com/zuohuadong/supacloud/issues/353)) ([e05eb80](https://github.com/zuohuadong/supacloud/commit/e05eb80e4b331263601fdcf0ec1e433e7d259a4d))
* release main ([#357](https://github.com/zuohuadong/supacloud/issues/357)) ([ceb9bb0](https://github.com/zuohuadong/supacloud/commit/ceb9bb018bddeba83e3a93c8d2e3838d7b478991))
* release main ([#358](https://github.com/zuohuadong/supacloud/issues/358)) ([570baef](https://github.com/zuohuadong/supacloud/commit/570baef5760ebfd0314f20ba9ea7ff0d964a032b))
* release main ([#361](https://github.com/zuohuadong/supacloud/issues/361)) ([0f71088](https://github.com/zuohuadong/supacloud/commit/0f710885e344a51c12c69bebe53e30908aae88b1))
* release main ([#396](https://github.com/zuohuadong/supacloud/issues/396)) ([02710e1](https://github.com/zuohuadong/supacloud/commit/02710e12c10ebe26f65d1f02544e5d864b0e2468))
* release main ([#398](https://github.com/zuohuadong/supacloud/issues/398)) ([af4fb86](https://github.com/zuohuadong/supacloud/commit/af4fb8656fa0e694a397aee16e4faae472b6604b))
* release main ([#419](https://github.com/zuohuadong/supacloud/issues/419)) ([9ea5444](https://github.com/zuohuadong/supacloud/commit/9ea5444dff76ca23062c8614dc3ff06c660bfbb7))
* release main ([#428](https://github.com/zuohuadong/supacloud/issues/428)) ([210ceb1](https://github.com/zuohuadong/supacloud/commit/210ceb1786f9ffcb92f5468d1b9bf8e92123ee19))
* release main ([#431](https://github.com/zuohuadong/supacloud/issues/431)) ([72ed64c](https://github.com/zuohuadong/supacloud/commit/72ed64c96c6c818309da887b538e61af9f6eaba8))
* release main ([#437](https://github.com/zuohuadong/supacloud/issues/437)) ([5293978](https://github.com/zuohuadong/supacloud/commit/5293978923b46bdd96e184cda2bde7f402fdf7b3))
* release main ([#438](https://github.com/zuohuadong/supacloud/issues/438)) ([f933416](https://github.com/zuohuadong/supacloud/commit/f93341612f785088be30fb912db41387f98a2131))
* release main ([#441](https://github.com/zuohuadong/supacloud/issues/441)) ([0789a66](https://github.com/zuohuadong/supacloud/commit/0789a669823d8260924edd4023ca90bebe1d362b))
* release main ([#473](https://github.com/zuohuadong/supacloud/issues/473)) ([4dd407f](https://github.com/zuohuadong/supacloud/commit/4dd407fa25330e1bd0e0ff71cff9b6cb0505774f))
* release main ([#475](https://github.com/zuohuadong/supacloud/issues/475)) ([6523d03](https://github.com/zuohuadong/supacloud/commit/6523d03065a85758294ddbac805bbadf34c5b1ab))
* release main ([#478](https://github.com/zuohuadong/supacloud/issues/478)) ([8975c31](https://github.com/zuohuadong/supacloud/commit/8975c315e1a9af2aae854802b705c20d917bc025))
* release main ([#483](https://github.com/zuohuadong/supacloud/issues/483)) ([141bb8c](https://github.com/zuohuadong/supacloud/commit/141bb8cb610ed0bdd98a38e4e05131bd35feb600))
* **release:** bump auth platform versions ([394b7e1](https://github.com/zuohuadong/supacloud/commit/394b7e119d2ab17e4221687824c73fb1a0bdf26a))
* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))
* upgrade platform component baselines ([ef35d38](https://github.com/zuohuadong/supacloud/commit/ef35d38dc9975e5832c80ee477820351b6a40606))

## [0.45.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.45.0...management-api-v0.45.1) (2026-07-19)


### Bug Fixes

* harden Caddy config publishing ([d727840](https://github.com/zuohuadong/supacloud/commit/d727840c55cb8b51a17c0a8979e14d3080866ec3))

## [0.45.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.44.0...management-api-v0.45.0) (2026-07-19)


### Features

* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))


### Bug Fixes

* backfill migration ledger timestamps ([710f29a](https://github.com/zuohuadong/supacloud/commit/710f29a11a97b29ea731c57aa77bec5ad5f25249))
* support bigint migration ledgers ([6e63228](https://github.com/zuohuadong/supacloud/commit/6e63228e09541d73bedbf82fcff93f0152a68e62))


### Miscellaneous Chores

* upgrade platform component baselines ([ef35d38](https://github.com/zuohuadong/supacloud/commit/ef35d38dc9975e5832c80ee477820351b6a40606))

## [0.44.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.43.0...management-api-v0.44.0) (2026-07-18)


### Features

* **auth:** apply canonical session policies through managed runtimes ([#480](https://github.com/zuohuadong/supacloud/issues/480)) ([8982f47](https://github.com/zuohuadong/supacloud/commit/8982f47551b794569f61012758dddc362b317711))

## [0.43.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.42.1...management-api-v0.43.0) (2026-07-18)


### Features

* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))


### Bug Fixes

* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))

## [0.42.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.42.0...management-api-v0.42.1) (2026-07-17)


### Bug Fixes

* **auth:** close SupAuth shared runtime boundary gaps ([#477](https://github.com/zuohuadong/supacloud/issues/477)) ([14d1d64](https://github.com/zuohuadong/supacloud/commit/14d1d64b1ae05fd9c9c8390d318d9d3a97c6ced6))

## [0.42.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.5...management-api-v0.42.0) (2026-07-17)


### Features

* **auth:** enforce SupAuth shared runtime boundaries ([aca9d67](https://github.com/zuohuadong/supacloud/commit/aca9d6756a550d43b06b9c1c0b3ec9a3e1cdd324))
* **auth:** enforce SupAuth shared runtime boundaries ([285a9f5](https://github.com/zuohuadong/supacloud/commit/285a9f5053125e8ad774c12824c829863b450dc4))


### Bug Fixes

* **auth:** bind shared bearer keys to tenant ([79671dd](https://github.com/zuohuadong/supacloud/commit/79671dd8c95d247e656c890018d7598eb840c843))
* **auth:** bind shared bearer keys to tenant ([0387f9c](https://github.com/zuohuadong/supacloud/commit/0387f9c3fc8a1849e1bc17655b12cb4dc27e8082))
* **auth:** support shared GoTrue runtime owner ([93dd1be](https://github.com/zuohuadong/supacloud/commit/93dd1be9306d3e86ebdea024ab3ee5aa08a7c95f))

## [0.41.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.4...management-api-v0.41.5) (2026-07-17)


### Bug Fixes

* **auth:** isolate third-party JWT verification ([#467](https://github.com/zuohuadong/supacloud/issues/467)) ([c7dae36](https://github.com/zuohuadong/supacloud/commit/c7dae365b64bb6dd258c6a14eba3c936a636e6c0))

## [0.41.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.3...management-api-v0.41.4) (2026-07-17)


### Bug Fixes

* **gateway:** reconcile managed route drift ([ddaf522](https://github.com/zuohuadong/supacloud/commit/ddaf5229f3a65bbf0127eb344539b1347f617f8c))

## [0.41.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.2...management-api-v0.41.3) (2026-07-17)


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/management-api ([d1693bf](https://github.com/zuohuadong/supacloud/commit/d1693bf96eba309eb8aba718163ec745e2bfcd5c))
* **deps:** bump @sinclair/typebox in /packages/management-api ([a97b9d4](https://github.com/zuohuadong/supacloud/commit/a97b9d4e57912148e313e5d71f291c3ab590d0f8))
* **deps:** bump nanoid from 5.1.16 to 6.0.0 in /packages/management-api ([9a03ac7](https://github.com/zuohuadong/supacloud/commit/9a03ac780cf6a1b8d7a042d0bcfc9c6275ecbdd3))
* **deps:** bump nanoid in /packages/management-api ([78f88aa](https://github.com/zuohuadong/supacloud/commit/78f88aaf182e8c4ddf18a75aa0856d13cb35d04c))

## [0.41.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.1...management-api-v0.41.2) (2026-07-17)


### Bug Fixes

* **gateway:** allow tus preflight headers ([fbeac27](https://github.com/zuohuadong/supacloud/commit/fbeac27094e1f965eef2a72cfd0a9f7b59a0ffce))
* **gateway:** preserve TUS CORS and capabilities ([60e48c4](https://github.com/zuohuadong/supacloud/commit/60e48c4da58d878103a0fce1b7cbccc2d0343e0a))
* **storage:** expose TUS capability headers ([bbffc44](https://github.com/zuohuadong/supacloud/commit/bbffc44c85effaa7006ed12d708e0a5379fc6a81))
* **storage:** preserve TUS capability responses ([0339ed6](https://github.com/zuohuadong/supacloud/commit/0339ed63091a7ca19f2f8f51a38f9301ea13d002))

## [0.41.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.41.0...management-api-v0.41.1) (2026-07-17)


### Bug Fixes

* **gateway:** bound rate-limit memory ([7fc8b26](https://github.com/zuohuadong/supacloud/commit/7fc8b265cd1a5f2a9b414ed3569c99cfd4f3c262))
* **gateway:** raise default API rate limits ([e01c5c1](https://github.com/zuohuadong/supacloud/commit/e01c5c18f2bcd6a09bf55efe8de51575650f39fc))

## [0.41.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.6...management-api-v0.41.0) (2026-07-17)


### Features

* **gateway:** support protocol-scoped redirects ([62d02b7](https://github.com/zuohuadong/supacloud/commit/62d02b7eea7eb182462db7a36a3424f379923d87))


### Bug Fixes

* **gateway:** harden redirect route updates ([278c177](https://github.com/zuohuadong/supacloud/commit/278c1776742ed4530bdab0c8c234b2e59cea34b6))

## [0.40.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.5...management-api-v0.40.6) (2026-07-17)


### Bug Fixes

* **rbac:** isolate user permissions by application ([31521a3](https://github.com/zuohuadong/supacloud/commit/31521a3a501075623baf3b61f894ae2d0f65ee75))
* **rbac:** preserve scoped permission boundaries ([04e0216](https://github.com/zuohuadong/supacloud/commit/04e0216eb41f659c7162f56683cbca311ef321e4))

## [0.40.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.4...management-api-v0.40.5) (2026-07-17)


### Bug Fixes

* **management-api:** redact sensitive Caddy request headers ([#440](https://github.com/zuohuadong/supacloud/issues/440)) ([e83e25d](https://github.com/zuohuadong/supacloud/commit/e83e25d8bc24135da9a33a66008591284c322c47))

## [0.40.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.3...management-api-v0.40.4) (2026-07-16)


### Bug Fixes

* **management-api:** harden runtime compatibility ([42c936c](https://github.com/zuohuadong/supacloud/commit/42c936cdebeff3e42260b44eea105d302159de7e))

## [0.40.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.2...management-api-v0.40.3) (2026-07-16)


### Bug Fixes

* make generated WeChat functions self-contained ([#436](https://github.com/zuohuadong/supacloud/issues/436)) ([219a1df](https://github.com/zuohuadong/supacloud/commit/219a1df9aea1ae5238517f56e76e5d853a07221e))
* **management-api:** allow standard idempotency header in CORS ([#435](https://github.com/zuohuadong/supacloud/issues/435)) ([a13614b](https://github.com/zuohuadong/supacloud/commit/a13614be173f1911a9e792eae4fa16c6fd3a9869))

## [0.40.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.1...management-api-v0.40.2) (2026-07-15)


### Bug Fixes

* **postgres:** add Docker Pigsty 4.4 compatibility ([1a65158](https://github.com/zuohuadong/supacloud/commit/1a65158e0199c1a52aeed4614094d034a3d3341c))

## [0.40.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.40.0...management-api-v0.40.1) (2026-07-15)


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## [0.40.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.39.1...management-api-v0.40.0) (2026-07-14)


### Features

* add Pigsty 4.4 compatibility ([809ef2e](https://github.com/zuohuadong/supacloud/commit/809ef2e50446d07793814b1e20eca012198fc4fd))


### Bug Fixes

* **ci:** isolate process-global Bun module mocks ([76eadac](https://github.com/zuohuadong/supacloud/commit/76eadac4a2f8b881930ddbda5d78cae9fd274e87))
* **management-api:** isolate API test database mocks ([4efc282](https://github.com/zuohuadong/supacloud/commit/4efc2827edfff63d558d6274ae199f91f68f60ca))
* **management-api:** isolate storage auth tests ([a913cef](https://github.com/zuohuadong/supacloud/commit/a913ceffe42de2cc0871fb5b409b830feac8e1e6))

## [0.39.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.39.0...management-api-v0.39.1) (2026-07-11)


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/management-api ([#422](https://github.com/zuohuadong/supacloud/issues/422)) ([d0f81d7](https://github.com/zuohuadong/supacloud/commit/d0f81d759b50564dda428408d8526ef7d627d9c7))
* **deps-dev:** bump typescript in /packages/management-api ([#413](https://github.com/zuohuadong/supacloud/issues/413)) ([834df74](https://github.com/zuohuadong/supacloud/commit/834df7462c5c3b2f03ada9cd43772b8c591f19c2))
* **deps:** bump @clack/prompts in /packages/management-api ([#425](https://github.com/zuohuadong/supacloud/issues/425)) ([a946a30](https://github.com/zuohuadong/supacloud/commit/a946a308e53218c65f6097ea836bd916a1ea0382))
* **deps:** bump @sinclair/typebox in /packages/management-api ([#424](https://github.com/zuohuadong/supacloud/issues/424)) ([4c585d9](https://github.com/zuohuadong/supacloud/commit/4c585d93d2dba825e6941abe3b5573e9832ed80f))
* **deps:** bump nanoid in /packages/management-api ([#418](https://github.com/zuohuadong/supacloud/issues/418)) ([13b5890](https://github.com/zuohuadong/supacloud/commit/13b5890d5b49588aa2ae278c67cb613a88813d1e))

## [0.39.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.38.0...management-api-v0.39.0) (2026-07-11)


### Features

* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))


### Bug Fixes

* **management-api:** replace process-global mock.module with spyOn in auth-users test ([e7b5d61](https://github.com/zuohuadong/supacloud/commit/e7b5d61e675ea78fec67263bd75cc13d2dd1eb39))
* **management-api:** return 404 for unmatched gateway hosts ([#411](https://github.com/zuohuadong/supacloud/issues/411)) ([efb2590](https://github.com/zuohuadong/supacloud/commit/efb2590dfa973a0cc41f5d977801309884286f12))
* **management-api:** serialize caddy config publishes ([#399](https://github.com/zuohuadong/supacloud/issues/399)) ([20eb4c9](https://github.com/zuohuadong/supacloud/commit/20eb4c990e59299e9dde04d5850482e7a220884e))
* **management-api:** stabilize auth user update proxy ([#410](https://github.com/zuohuadong/supacloud/issues/410)) ([b954e71](https://github.com/zuohuadong/supacloud/commit/b954e7165d146f57436cb7b371f34e0c2ebbd9e1))

## [0.38.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.11...management-api-v0.38.0) (2026-07-02)


### Features

* **edge-runtime:** optimize function preheat and bundle metadata ([eb4f305](https://github.com/zuohuadong/supacloud/commit/eb4f305ce77041e21f4e71c1166b4ddd33f6d81b))

## [0.37.11](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.10...management-api-v0.37.11) (2026-06-30)


### Bug Fixes

* **edge-runtime:** inject tenant-local Postrust REST URL ([#397](https://github.com/zuohuadong/supacloud/issues/397)) ([e1ad57e](https://github.com/zuohuadong/supacloud/commit/e1ad57e78038a028c268f0a79d9784daac574b08))

## [0.37.10](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.9...management-api-v0.37.10) (2026-06-29)


### Bug Fixes

* **management-api:** harden diagnostics health checks ([a69b21f](https://github.com/zuohuadong/supacloud/commit/a69b21fd4decaebe603d78eacec436226f5a5a40))

## [0.37.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.8...management-api-v0.37.9) (2026-06-29)


### Bug Fixes

* **web-console:** repair studio health surfaces ([0822a80](https://github.com/zuohuadong/supacloud/commit/0822a80678baf1053efedb400c73a2db9bcdf3d3))

## [0.37.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.7...management-api-v0.37.8) (2026-06-29)


### Bug Fixes

* **runtime:** update companion binary download versions ([d88232f](https://github.com/zuohuadong/supacloud/commit/d88232f2fd244d510b20006f0094e5367d4c79b2))

## [0.37.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.6...management-api-v0.37.7) (2026-06-28)


### Miscellaneous Chores

* **deps:** bump @svadmin/core from 0.30.0 to 0.31.0 in /packages/management-api ([ce0fb94](https://github.com/zuohuadong/supacloud/commit/ce0fb94ada57fda8b99b7baa131e0d3ac5d05227))

## [0.37.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.5...management-api-v0.37.6) (2026-06-28)


### Bug Fixes

* **auth:** repair tenant auth schema ownership ([e4e18c0](https://github.com/zuohuadong/supacloud/commit/e4e18c0fd4eb30b2a14e6a4a2c6b9bd86b5ec119))

## [0.37.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.4...management-api-v0.37.5) (2026-06-28)


### Bug Fixes

* **storage:** let S3 SigV4 bypass API bearer guard ([f2a5c7c](https://github.com/zuohuadong/supacloud/commit/f2a5c7c1979d6c9ba668842cd0d7fbe2f555e59f))

## [0.37.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.3...management-api-v0.37.4) (2026-06-28)


### Bug Fixes

* **storage:** prioritize S3 compatibility routes ([e3b57d3](https://github.com/zuohuadong/supacloud/commit/e3b57d3d6a8576477e733ad979595d1feccac5d3))

## [0.37.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.2...management-api-v0.37.3) (2026-06-28)


### Bug Fixes

* **storage:** allow provisioning projects to bootstrap objects ([6275415](https://github.com/zuohuadong/supacloud/commit/62754158d6612e7ccd53f97faa253e88fcba7afb))

## [0.37.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.1...management-api-v0.37.2) (2026-06-25)


### Bug Fixes

* **management-api:** support generic postgres health ([51e23a1](https://github.com/zuohuadong/supacloud/commit/51e23a15c0e2291380cf5bbe19207787d3aa5092))

## [0.37.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.37.0...management-api-v0.37.1) (2026-06-24)


### Bug Fixes

* restore studio compatibility routes ([3aacf63](https://github.com/zuohuadong/supacloud/commit/3aacf63caf25da68e5ea791e3467943bdc7b343e))

## [0.37.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.7...management-api-v0.37.0) (2026-06-23)


### Features

* **auth:** support Supabase June auth updates ([7caa595](https://github.com/zuohuadong/supacloud/commit/7caa595b3b6c9920cf97eca98eeacf8c362fc959))

## [0.36.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.6...management-api-v0.36.7) (2026-06-23)


### Bug Fixes

* **gateway:** preserve external auth upstream on rebuild ([2a178d3](https://github.com/zuohuadong/supacloud/commit/2a178d34b68efeb06429a0c0f8bf0c70df11e7c9))

## [0.36.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.5...management-api-v0.36.6) (2026-06-23)


### Bug Fixes

* **gateway:** support clean caddy reconcile ([a848dc6](https://github.com/zuohuadong/supacloud/commit/a848dc695e738e213cc6ecebe0b697c6f2bf9f7a))

## [0.36.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.4...management-api-v0.36.5) (2026-06-23)


### Bug Fixes

* **gateway:** support mounted static custom routes ([#356](https://github.com/zuohuadong/supacloud/issues/356)) ([f6ced08](https://github.com/zuohuadong/supacloud/commit/f6ced083f2f94b041fc8168a4ac4eb14d21080dd))

## [0.36.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.3...management-api-v0.36.4) (2026-06-22)


### Bug Fixes

* **management-api:** expose content disposition in gateway cors ([#351](https://github.com/zuohuadong/supacloud/issues/351)) ([638d2de](https://github.com/zuohuadong/supacloud/commit/638d2de455103d46da6358ce019d29493d96bf5a))

## [0.36.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.2...management-api-v0.36.3) (2026-06-19)


### Bug Fixes

* **installer:** gate legacy supabase compose cleanup ([#347](https://github.com/zuohuadong/supacloud/issues/347)) ([d721e4d](https://github.com/zuohuadong/supacloud/commit/d721e4da9163c9e9d683f04ddf0087e9fc57789f))

## [0.36.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.1...management-api-v0.36.2) (2026-06-19)


### Bug Fixes

* **management-api:** mark storage enterprise capabilities unavailable ([#345](https://github.com/zuohuadong/supacloud/issues/345)) ([7b273b5](https://github.com/zuohuadong/supacloud/commit/7b273b5ad5f57badab204f10e3463145c0287d8b))

## [0.36.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.36.0...management-api-v0.36.1) (2026-06-19)


### Bug Fixes

* **management-api:** prefer bun auth provider templates ([#343](https://github.com/zuohuadong/supacloud/issues/343)) ([6f7d858](https://github.com/zuohuadong/supacloud/commit/6f7d858291051f5205f9e2781ea004844d4ba23f))

## [0.36.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.35.1...management-api-v0.36.0) (2026-06-19)


### Features

* **management-api:** configure auth email templates ([#335](https://github.com/zuohuadong/supacloud/issues/335)) ([10bee5f](https://github.com/zuohuadong/supacloud/commit/10bee5f9a88082f64090f0879838708a5a674628))

## [0.35.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.35.0...management-api-v0.35.1) (2026-06-19)


### Bug Fixes

* **management-api:** expose platform capability status ([#332](https://github.com/zuohuadong/supacloud/issues/332)) ([28cb6fb](https://github.com/zuohuadong/supacloud/commit/28cb6fb222b17f9f662d16ebaa3c2c762b18f7e8))

## [0.35.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.34.1...management-api-v0.35.0) (2026-06-19)


### Features

* **management-api:** implement organization member management ([#328](https://github.com/zuohuadong/supacloud/issues/328)) ([76578d7](https://github.com/zuohuadong/supacloud/commit/76578d750f9d3d175cec32db7b12dc4e2caa1eb2))

## [0.34.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.34.0...management-api-v0.34.1) (2026-06-19)


### Bug Fixes

* **management-api:** route project branches to real handlers ([#326](https://github.com/zuohuadong/supacloud/issues/326)) ([da14c88](https://github.com/zuohuadong/supacloud/commit/da14c88ed263b995b11af953430d9a630d2daf3e))

## [0.34.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.33.1...management-api-v0.34.0) (2026-06-19)


### Features

* **gotrue:** enable tenant config hot reload ([#325](https://github.com/zuohuadong/supacloud/issues/325)) ([5c68823](https://github.com/zuohuadong/supacloud/commit/5c6882359b86937d78c9eb57e9baf9dc0b4507ba))
* **management-api:** add SupAuth webhook audit facade ([#321](https://github.com/zuohuadong/supacloud/issues/321)) ([3526370](https://github.com/zuohuadong/supacloud/commit/35263708e5a6d0c4cf623f36c668fcae2b57688d))


### Bug Fixes

* **realtime:** configure v2.109 internal credentials ([26a900f](https://github.com/zuohuadong/supacloud/commit/26a900fb6ab2d5a9af6b1279137f2bc60ff7f831))
* **realtime:** retry tenant registration while container is starting ([d6b320a](https://github.com/zuohuadong/supacloud/commit/d6b320a6c72167fc4d6060f728ba07f770bb2386))
* **realtime:** support v2.109 service startup ([900ccf8](https://github.com/zuohuadong/supacloud/commit/900ccf83978d5c0a996aa009785a9ce5e2b1e5cf))


### Miscellaneous Chores

* **realtime:** bump image to v2.109.1 ([2764a13](https://github.com/zuohuadong/supacloud/commit/2764a130c76ccd0a40c6bf3fb0a9c6d5e906b801))

## [0.33.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.33.0...management-api-v0.33.1) (2026-06-18)


### Bug Fixes

* **gateway:** ensure Caddy JSON config self-heals on cold start and restart ([#319](https://github.com/zuohuadong/supacloud/issues/319)) ([8d30be3](https://github.com/zuohuadong/supacloud/commit/8d30be3f4899f0a9e1db466559571940cadc5371))
* **management-api:** sync project rbac metadata with gotrue put ([#318](https://github.com/zuohuadong/supacloud/issues/318)) ([771d172](https://github.com/zuohuadong/supacloud/commit/771d1722f06565b55be2de380b14a34adc00ab9b))

## [0.33.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.32.0...management-api-v0.33.0) (2026-06-17)


### Features

* **management-api:** add project rbac facade ([#316](https://github.com/zuohuadong/supacloud/issues/316)) ([787ba9d](https://github.com/zuohuadong/supacloud/commit/787ba9d0a0bf020837c26c7bdef2329cc208b7db))

## [0.32.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.31.2...management-api-v0.32.0) (2026-06-15)


### Features

* **management-api:** close Supabase parity gaps ([df085a9](https://github.com/zuohuadong/supacloud/commit/df085a997bfa6e78f8ec92da467b6855fc22795e))


### Miscellaneous Chores

* **deps:** bump @svadmin/core in /packages/management-api ([#310](https://github.com/zuohuadong/supacloud/issues/310)) ([68b6273](https://github.com/zuohuadong/supacloud/commit/68b6273f56b34815eaf3a3ed2fb01cddb5dc203b))

## [0.31.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.31.1...management-api-v0.31.2) (2026-06-13)


### Bug Fixes

* **auth-wechat:** align login response with supabase-mp-js ([d957a52](https://github.com/zuohuadong/supacloud/commit/d957a5287fa25425934e4e2d82fd77803c8542b2))

## [0.31.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.31.0...management-api-v0.31.1) (2026-06-11)


### Bug Fixes

* **auth:** sign GoTrue admin tokens with project JWKS ([1b4f7a4](https://github.com/zuohuadong/supacloud/commit/1b4f7a47907e3ff8740c629fd5f3616ae548618e))

## [0.31.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.30.4...management-api-v0.31.0) (2026-06-10)


### Features

* support rewrite custom gateway routes ([4e257ed](https://github.com/zuohuadong/supacloud/commit/4e257ed7d19eb9a824f37c89c4cd716944ec75b3))

## [0.30.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.30.3...management-api-v0.30.4) (2026-06-08)


### Bug Fixes

* **gateway:** stop static frontend fallback leaks ([48aaaa3](https://github.com/zuohuadong/supacloud/commit/48aaaa3c35d7cb4538d3f20a613579b480e23eba))

## [0.30.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.30.2...management-api-v0.30.3) (2026-06-06)


### Bug Fixes

* **management-api:** prevent empty_stream connection reset during frontend zip upload ([#298](https://github.com/zuohuadong/supacloud/issues/298)) ([3687228](https://github.com/zuohuadong/supacloud/commit/36872281590f66fd92ff6cd76891c2e1bfa085a9))

## [0.30.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.30.1...management-api-v0.30.2) (2026-06-06)


### Miscellaneous Chores

* **deps:** bump @svadmin/core in /packages/management-api ([#296](https://github.com/zuohuadong/supacloud/issues/296)) ([345aeb5](https://github.com/zuohuadong/supacloud/commit/345aeb508e206a8052bc6ec15c2eb602dce3b238))

## [0.30.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.30.0...management-api-v0.30.1) (2026-06-05)


### Bug Fixes

* **ci:** pin Bun runtime to 1.3.14 ([03304e8](https://github.com/zuohuadong/supacloud/commit/03304e821eeab32849004c623af34b3c96bee0ce))

## [0.30.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.9...management-api-v0.30.0) (2026-06-04)


### Features

* **gateway:** add controlled custom routes ([6732f0f](https://github.com/zuohuadong/supacloud/commit/6732f0f3069568b8eab0262ab122c64805448cda))


### Bug Fixes

* **gateway:** support 500MiB TUS uploads ([579b967](https://github.com/zuohuadong/supacloud/commit/579b967703e0bd06044ec25d7eee7150388d50fc))
* **routing:** prefer HTTPS for public custom domains ([ea37d35](https://github.com/zuohuadong/supacloud/commit/ea37d359b79d10c0a3787ac2b93933680eb2ca00))
* **runtime:** propagate signup flags to gotrue env ([c79a15a](https://github.com/zuohuadong/supacloud/commit/c79a15aafba6f14263f281a43a28b99f987677b3))

## [0.29.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.8...management-api-v0.29.9) (2026-06-04)


### Bug Fixes

* **gateway:** support additional api domains ([#286](https://github.com/zuohuadong/supacloud/issues/286)) ([5555e19](https://github.com/zuohuadong/supacloud/commit/5555e199ddc04aaa58ae6c3e4858a9d81931bb0a))

## [0.29.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.7...management-api-v0.29.8) (2026-06-04)


### Bug Fixes

* **gateway:** omit empty Caddy response headers ([aa58937](https://github.com/zuohuadong/supacloud/commit/aa58937c09fa2dece951df712dd63c06700eae4a))

## [0.29.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.6...management-api-v0.29.7) (2026-06-04)


### Bug Fixes

* **cli:** avoid gateway init for one-shot commands ([#281](https://github.com/zuohuadong/supacloud/issues/281)) ([69be7a8](https://github.com/zuohuadong/supacloud/commit/69be7a8d3bbcb046a7394a6110b0a10fe1775ef6))
* **gateway:** migrate hydrated storage routes ([#283](https://github.com/zuohuadong/supacloud/issues/283)) ([8d4a7f1](https://github.com/zuohuadong/supacloud/commit/8d4a7f1cb478ecbe718ad91408bf9f529b0b593e))

## [0.29.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.5...management-api-v0.29.6) (2026-06-04)


### Bug Fixes

* **gateway:** preserve storage SDK route prefix ([fb80b09](https://github.com/zuohuadong/supacloud/commit/fb80b09c05a7885d3e53391c74dcb09de99d1b65))

## [0.29.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.4...management-api-v0.29.5) (2026-06-04)


### Bug Fixes

* **storage:** accept configured api domains for sdk requests ([#277](https://github.com/zuohuadong/supacloud/issues/277)) ([3d23d1a](https://github.com/zuohuadong/supacloud/commit/3d23d1add7e8adb326f9691ecc12acebf77671e3))

## [0.29.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.3...management-api-v0.29.4) (2026-06-04)


### Bug Fixes

* **gateway,storage:** inject Host/X-Forwarded-Proto headers and bootstrap storage RLS policies ([#275](https://github.com/zuohuadong/supacloud/issues/275)) ([b2c56a7](https://github.com/zuohuadong/supacloud/commit/b2c56a7160289845d654973dedc26ea625f96e96))

## [0.29.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.2...management-api-v0.29.3) (2026-06-03)


### Bug Fixes

* harden PostGREST tenant schema defaults and watchdog alerts ([9637aad](https://github.com/zuohuadong/supacloud/commit/9637aad2a168cb9043d2afdece050a912637e9e7))

## [0.29.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.1...management-api-v0.29.2) (2026-06-03)


### Bug Fixes

* **gateway:** block configured Caddy TLS domains ([2ad13da](https://github.com/zuohuadong/supacloud/commit/2ad13daedd3aef4675fe5ea4ba0030db57655de7))
* **management-api:** inject key_ops sign for legacy ES256 signing keys ([74dcc11](https://github.com/zuohuadong/supacloud/commit/74dcc112f9a210a7b50cf555c9f95f1f81fb9cce))

## [0.29.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.29.0...management-api-v0.29.1) (2026-06-03)


### Bug Fixes

* **management-api:** quote JSON values correctly for systemd EnvironmentFile ([522240e](https://github.com/zuohuadong/supacloud/commit/522240ea766cc52a358f3098a11d12ab39bbf5af))


### Elegance & Refactoring

* **gateway:** generalize SupAuth hosted login to hosted auth page routes ([14a2b07](https://github.com/zuohuadong/supacloud/commit/14a2b07bf392f1af22fb435921ac817ea1f402f0))

## [0.29.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.28.2...management-api-v0.29.0) (2026-06-03)


### Features

* **gateway:** add SupAuth hosted login page routes ([bcc1d9a](https://github.com/zuohuadong/supacloud/commit/bcc1d9a3d2d062039d0654440d367b8e3f383e49))

## [0.28.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.28.1...management-api-v0.28.2) (2026-06-03)


### Bug Fixes

* **gateway:** disable streaming on Caddy proxy for storage compat routes ([#264](https://github.com/zuohuadong/supacloud/issues/264)) ([ed67e4f](https://github.com/zuohuadong/supacloud/commit/ed67e4f73af7f607045021b99deb69a6ffb862bd))

## [0.28.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.28.0...management-api-v0.28.1) (2026-06-03)


### Bug Fixes

* **management-api:** derive studio host from api domain ([e6935d7](https://github.com/zuohuadong/supacloud/commit/e6935d7e2cbf2991a652ec04cd0f350beafce242))


### Miscellaneous Chores

* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.28.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.8...management-api-v0.28.0) (2026-06-02)


### Features

* **gateway:** add Caddy config notice log and DO-NOT-EDIT marker ([9613d43](https://github.com/zuohuadong/supacloud/commit/9613d43d386cdead400508b2442b19c305a13750))

## [0.27.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.7...management-api-v0.27.8) (2026-06-02)


### Bug Fixes

* **gateway:** allow forwarded CORS headers ([e86239b](https://github.com/zuohuadong/supacloud/commit/e86239b35e4721848504ec416ecf6683ae5daa69))
* **gateway:** allow forwarded CORS headers ([2912d50](https://github.com/zuohuadong/supacloud/commit/2912d50b68400d9b877a5d8402f0424986ca6284))
* **management-api:** verify project secret upserts ([87c9260](https://github.com/zuohuadong/supacloud/commit/87c9260682f3031b85cb97a47fdc62c53f35a003))

## [0.27.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.6...management-api-v0.27.7) (2026-06-02)


### Bug Fixes

* **gateway:** authorize Caddy route domains for TLS ask ([19439d0](https://github.com/zuohuadong/supacloud/commit/19439d0d835e86ad22e59bc75213709ec1b17a84))

## [0.27.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.5...management-api-v0.27.6) (2026-06-02)


### Bug Fixes

* **gateway:** strip storage prefix in Caddy routes ([29987fc](https://github.com/zuohuadong/supacloud/commit/29987fc8af61de250337b921ac9ea03f9f308c24))

## [0.27.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.4...management-api-v0.27.5) (2026-06-01)


### Bug Fixes

* **auth:** normalize public oauth client secrets ([#252](https://github.com/zuohuadong/supacloud/issues/252)) ([1f65f1f](https://github.com/zuohuadong/supacloud/commit/1f65f1f4d4ecf3f486f8367057bd5e3b14f3296e))

## [0.27.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.3...management-api-v0.27.4) (2026-05-30)


### Bug Fixes

* **storage:** add CORS headers to Storage API responses ([ca7b50b](https://github.com/zuohuadong/supacloud/commit/ca7b50b8e652892659e507957446825e911d3c68))

## [0.27.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.2...management-api-v0.27.3) (2026-05-29)


### Miscellaneous Chores

* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))

## [0.27.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.1...management-api-v0.27.2) (2026-05-28)


### Bug Fixes

* **auth:** use ES256 for GoTrue admin proxy ([728eed2](https://github.com/zuohuadong/supacloud/commit/728eed28f242e4861138921a11b4f2702890434b))

## [0.27.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.27.0...management-api-v0.27.1) (2026-05-28)


### Bug Fixes

* **auth:** remove legacy HS256 from jwt_keys to fix GoTrue signing key selection ([eb6675d](https://github.com/zuohuadong/supacloud/commit/eb6675dba15c32bcc31ab0df4f6677b7c7930a2b))

## [0.27.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.26.4...management-api-v0.27.0) (2026-05-28)


### Features

* **auth:** orchestrate dedicated auth domains with Caddy ([d5357ff](https://github.com/zuohuadong/supacloud/commit/d5357ffbbfd4aa3d98d815e8ca1efcf3d87c6544))
* **auth:** orchestrate dedicated auth domains with Caddy ([8b38b29](https://github.com/zuohuadong/supacloud/commit/8b38b29ff76dbd5fecbe0a4e75d619919437e142))
* **tenant-runtime:** persist allocated ports to DB and reuse on restart ([e612962](https://github.com/zuohuadong/supacloud/commit/e6129620ec3bd906a2fc7f15daef0858e420f7f9))


### Bug Fixes

* **auth:** address auth domain review feedback ([0b71e4a](https://github.com/zuohuadong/supacloud/commit/0b71e4afa7ef6dec853d354cb8bb170f6b636294))
* **auth:** address auth domain review feedback ([3dab280](https://github.com/zuohuadong/supacloud/commit/3dab280a62cbbc5ac05e9096d0adf1f17e2eaaa3))

## [0.26.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.26.3...management-api-v0.26.4) (2026-05-27)


### Elegance & Refactoring

* remove Kong gateway provider, hardcode Caddy as sole gateway ([90ae018](https://github.com/zuohuadong/supacloud/commit/90ae018316bbb80d5fdb1d89ccf672c6e4b1c16c))

## [0.26.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.26.2...management-api-v0.26.3) (2026-05-27)


### Bug Fixes

* **gateway:** strip upstream CORS headers in Caddy routes ([#232](https://github.com/zuohuadong/supacloud/issues/232)) ([4670aca](https://github.com/zuohuadong/supacloud/commit/4670acaf08a0c843e9066242542eebf061a9fc6d))

## [0.26.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.26.1...management-api-v0.26.2) (2026-05-27)


### Bug Fixes

* **gateway:** preserve frontend origins in Caddy CORS ([#225](https://github.com/zuohuadong/supacloud/issues/225)) ([5fe9905](https://github.com/zuohuadong/supacloud/commit/5fe9905f2f978399b4cdc2a1985b72935051fc0f))
* stop bootstrapping pgsodium in self-host postgres ([#226](https://github.com/zuohuadong/supacloud/issues/226)) ([3092e1e](https://github.com/zuohuadong/supacloud/commit/3092e1efec0897e1eb32c2a20a8fc9e4bcc00588))

## [0.26.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.26.0...management-api-v0.26.1) (2026-05-27)


### Bug Fixes

* **gateway:** authorize on-demand TLS for frontend custom domains ([6c3a954](https://github.com/zuohuadong/supacloud/commit/6c3a954708e7a18f60c1126f13379295436871ec))
* **gateway:** authorize on-demand TLS for frontend custom domains ([#222](https://github.com/zuohuadong/supacloud/issues/222)) ([7bb18ae](https://github.com/zuohuadong/supacloud/commit/7bb18ae0b120f7e28fcd682924bc85c4d053692c))
* restore frontend caddy routes during reconcile ([#223](https://github.com/zuohuadong/supacloud/issues/223)) ([42e5aa1](https://github.com/zuohuadong/supacloud/commit/42e5aa1f42ab1cdb37a7f621dcc854efa2e28509))


### Elegance & Refactoring

* **gateway:** move CORS enforcement from application layer to Caddy ([8cd4c7a](https://github.com/zuohuadong/supacloud/commit/8cd4c7a2dad217e5e4530d44afb0627dd565f2cf))

## [0.26.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.25.1...management-api-v0.26.0) (2026-05-26)


### Features

* add caddy frontend optimization pipeline ([608c164](https://github.com/zuohuadong/supacloud/commit/608c164658f78a95f77defc5a58ccb40016afddd))
* add caddy frontend optimization pipeline ([71c5f2f](https://github.com/zuohuadong/supacloud/commit/71c5f2f933acbbfa6347bfd815d6da280a57c5eb))

## [0.25.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.25.0...management-api-v0.25.1) (2026-05-26)


### Bug Fixes

* **edge-runtime:** tolerate missing functions directory ([ec3cbad](https://github.com/zuohuadong/supacloud/commit/ec3cbadf7080903d26c4e843f6d4f2da90ff3cd2))

## [0.25.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.24.0...management-api-v0.25.0) (2026-05-26)


### Features

* **gateway:** replace kong default edge with caddy ([6bdcfaf](https://github.com/zuohuadong/supacloud/commit/6bdcfafc1d2784616be476c0d47d7030cc809ee7))

## [0.24.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.23.0...management-api-v0.24.0) (2026-05-26)


### Features

* PGMQ queue compatibility and postgres CI trigger ([#213](https://github.com/zuohuadong/supacloud/issues/213)) ([08ddac4](https://github.com/zuohuadong/supacloud/commit/08ddac4e0af75460734706ab4047874321d24f00))
* PGMQ queue compatibility, postgres CI path trigger, and SDK migration ([#214](https://github.com/zuohuadong/supacloud/issues/214)) ([418ef8d](https://github.com/zuohuadong/supacloud/commit/418ef8dcd40a1aa11b312796fdc32f3219d916a8))

## [0.23.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.22.3...management-api-v0.23.0) (2026-05-26)


### Features

* add database scaling controls ([0ea03ae](https://github.com/zuohuadong/supacloud/commit/0ea03ae570461ddfb7f2c597ab94bb3db439895b))

## [0.22.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.22.2...management-api-v0.22.3) (2026-05-26)


### Bug Fixes

* **realtime:** keep systemd unit upgrade-safe ([d63fa82](https://github.com/zuohuadong/supacloud/commit/d63fa829afdd473565dbf66e7b3391b69758ec28))

## [0.22.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.22.1...management-api-v0.22.2) (2026-05-26)


### Bug Fixes

* align storage health checks with tenant runtime ([#201](https://github.com/zuohuadong/supacloud/issues/201)) ([457c90a](https://github.com/zuohuadong/supacloud/commit/457c90a4f354703f21c55156aba7f0da20234930))
* cap background queue control-plane pressure ([ac1c62f](https://github.com/zuohuadong/supacloud/commit/ac1c62f3784af66bb8a1a69c4f7ddbb3c83a0097))
* **realtime:** harden global service startup ([9795274](https://github.com/zuohuadong/supacloud/commit/9795274550328645dd365977dea81c0623ba85e2))

## [0.22.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.22.0...management-api-v0.22.1) (2026-05-25)


### Bug Fixes

* **upgrade:** tune edge runtime systemd capacity with daemon-reload ([a4fedf5](https://github.com/zuohuadong/supacloud/commit/a4fedf5d526314d5a94ed8feefa698d8bbea5fab))

## [0.22.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.6...management-api-v0.22.0) (2026-05-25)


### Features

* add LISTEN/NOTIFY wakeups to background worker and fix storage mimetype ([72f91c9](https://github.com/zuohuadong/supacloud/commit/72f91c9e778b0ea6c9d9161d282f6b71a018e45e))


### Performance Improvements

* raise background task concurrency cap ([dbbfb27](https://github.com/zuohuadong/supacloud/commit/dbbfb27cb6bb18b8b99ca4fca311dbe98289bc4e))

## [0.21.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.5...management-api-v0.21.6) (2026-05-25)


### Bug Fixes

* **storage:** preserve object mimetype on downloads ([e7142da](https://github.com/zuohuadong/supacloud/commit/e7142da0636bd0689c9dbb7d6dd6ad355679f969))

## [0.21.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.4...management-api-v0.21.5) (2026-05-25)


### Bug Fixes

* spawn static workers from release binary path ([#191](https://github.com/zuohuadong/supacloud/issues/191)) ([88a79fc](https://github.com/zuohuadong/supacloud/commit/88a79fc4675f413af22d7d3aa37b3fd7ccddd3df))

## [0.21.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.3...management-api-v0.21.4) (2026-05-24)


### Bug Fixes

* **management-api:** isolate static serve entrypoint ([#189](https://github.com/zuohuadong/supacloud/issues/189)) ([2e2cf3a](https://github.com/zuohuadong/supacloud/commit/2e2cf3a5f460d5f674bd995cb97e70da130043de))

## [0.21.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.2...management-api-v0.21.3) (2026-05-24)


### Bug Fixes

* **management-api:** use release binary for frontend static units ([#187](https://github.com/zuohuadong/supacloud/issues/187)) ([ce51480](https://github.com/zuohuadong/supacloud/commit/ce51480fedaf0a86ef62b0a55e4468ac1b1e165e))

## [0.21.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.1...management-api-v0.21.2) (2026-05-24)


### Bug Fixes

* add management-api.env to frontend systemd unit template ([93299eb](https://github.com/zuohuadong/supacloud/commit/93299eba1dbecd4c706054c29e2aa93015b5fba9))
* **management-api:** allow new supacloud task headers ([c31eb75](https://github.com/zuohuadong/supacloud/commit/c31eb75d15a3ffcd2942e536ea1938c056b20ac8))

## [0.21.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.21.0...management-api-v0.21.1) (2026-05-24)


### Bug Fixes

* add management-api.env to frontend systemd unit template ([#184](https://github.com/zuohuadong/supacloud/issues/184)) ([12b9fd8](https://github.com/zuohuadong/supacloud/commit/12b9fd872afb8edfbd2fd319f1fcfa98d22537e9))
## [0.21.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.20.4...management-api-v0.21.0) (2026-05-24)


### Features

* wrap queue APIs in supacloud js ([5b29872](https://github.com/zuohuadong/supacloud/commit/5b298726e9d4950b9a97fe76ddba77705bea5039))

## [0.20.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.20.3...management-api-v0.20.4) (2026-05-24)


### Bug Fixes

* separate platform mirror table, invoker circuit breaker, WorkerPool NaN metrics ([#177](https://github.com/zuohuadong/supacloud/issues/177)) ([2b31821](https://github.com/zuohuadong/supacloud/commit/2b31821d83276f73af9b6267e32fcdef2c098784))

## [0.20.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.20.2...management-api-v0.20.3) (2026-05-24)


### Bug Fixes

* **management-api:** validate background invoker users ([63bb67f](https://github.com/zuohuadong/supacloud/commit/63bb67f11c85e6862cb76e909a9315815be9cd26))

## [0.20.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.20.1...management-api-v0.20.2) (2026-05-23)


### Bug Fixes

* harden static serve edge cases ([121a2f5](https://github.com/zuohuadong/supacloud/commit/121a2f5558d721e0653d7acf9317d8befeea5fc7))

## [0.20.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.20.0...management-api-v0.20.1) (2026-05-23)


### Bug Fixes

* resolve storage project refs from routing config ([#170](https://github.com/zuohuadong/supacloud/issues/170)) ([b15ff95](https://github.com/zuohuadong/supacloud/commit/b15ff9580825665fba3e68a13827d9fffcdfceaa))

## [0.20.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.5...management-api-v0.20.0) (2026-05-23)


### Features

* **management-api:** add static-serve subcommand for binary-versioned frontend hosting ([da162e8](https://github.com/zuohuadong/supacloud/commit/da162e8245e1ded15a566fdec8461b63e6bf294a))

## [0.19.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.4...management-api-v0.19.5) (2026-05-22)


### Bug Fixes

* **config:** raise background task concurrency default to 20 ([1c3cf09](https://github.com/zuohuadong/supacloud/commit/1c3cf099e20b07f96684409451bdcadbfebacfc9))

## [0.19.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.3...management-api-v0.19.4) (2026-05-22)


### Bug Fixes

* **db:** add migration for legacy deployment_history schema ([#163](https://github.com/zuohuadong/supacloud/issues/163)) ([dfdf811](https://github.com/zuohuadong/supacloud/commit/dfdf811a554c1713f95e74c3154b30244d310d25))
* **management-api:** run background function tasks concurrently ([fad97e5](https://github.com/zuohuadong/supacloud/commit/fad97e50ed043f3119defbd2b0f8b253274e70d0))

## [0.19.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.2...management-api-v0.19.3) (2026-05-22)


### Bug Fixes

* propagate background idempotency keys ([1365f13](https://github.com/zuohuadong/supacloud/commit/1365f13b7e6f6811bb3fec5ded1aaf2a63c161b1))

## [0.19.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.1...management-api-v0.19.2) (2026-05-21)


### Bug Fixes

* **schema:** fold task queue patch into baseline ([2fd702b](https://github.com/zuohuadong/supacloud/commit/2fd702bbdf7357b81cca000213386e3453995e25))

## [0.19.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.19.0...management-api-v0.19.1) (2026-05-20)


### Bug Fixes

* add body schema to /auth/login and /auth/verify routes ([#159](https://github.com/zuohuadong/supacloud/issues/159)) ([5ff346d](https://github.com/zuohuadong/supacloud/commit/5ff346d7167eb338d2531c672b4fa9b7b14b5de5))

## [0.19.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.11...management-api-v0.19.0) (2026-05-20)


### Features

* add diagnostics and oauth jwks support ([96e619a](https://github.com/zuohuadong/supacloud/commit/96e619a532f5f16b4b0d08ed9662bc6c6053dbb2))

## [0.18.11](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.10...management-api-v0.18.11) (2026-05-20)


### Bug Fixes

* harden backup timeout with system command and add WebSocket idle timeout ([#157](https://github.com/zuohuadong/supacloud/issues/157)) ([12543c2](https://github.com/zuohuadong/supacloud/commit/12543c2afb9ee0af4b4547a934f9f7502dd737a1))

## [0.18.10](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.9...management-api-v0.18.10) (2026-05-19)


### Bug Fixes

* **edge-runtime:** tolerate runtime env version skew ([6e19758](https://github.com/zuohuadong/supacloud/commit/6e19758f3370c683ed5d1e8a71f696c42555f150))
* harden backup timeout, shell abort, realtime trigger, and service health checks ([#154](https://github.com/zuohuadong/supacloud/issues/154)) ([e0e2d1e](https://github.com/zuohuadong/supacloud/commit/e0e2d1e947ca639213123faef012281ad7ee4600))

## [0.18.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.8...management-api-v0.18.9) (2026-05-18)


### Bug Fixes

* backup timeout and dashboard i18n hardcoded Chinese ([#142](https://github.com/zuohuadong/supacloud/issues/142)) ([05c4bc4](https://github.com/zuohuadong/supacloud/commit/05c4bc492eff9597f56ec60c288f33f460658efe))

## [0.18.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.7...management-api-v0.18.8) (2026-05-18)


### Bug Fixes

* resolve Studio Core infinite loop and multiple UI bugs ([#140](https://github.com/zuohuadong/supacloud/issues/140)) ([0bd82a1](https://github.com/zuohuadong/supacloud/commit/0bd82a1f45dca7503f5ba2a877aab750a5f70c76))

## [0.18.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.6...management-api-v0.18.7) (2026-05-18)


### Bug Fixes

* correct config routes and console init guard ([#138](https://github.com/zuohuadong/supacloud/issues/138)) ([1811293](https://github.com/zuohuadong/supacloud/commit/18112931562b3a5dba75b89ecf1e71c0f7262835))

## [0.18.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.5...management-api-v0.18.6) (2026-05-18)


### Bug Fixes

* harden web console API and stream handling ([#136](https://github.com/zuohuadong/supacloud/issues/136)) ([f208679](https://github.com/zuohuadong/supacloud/commit/f20867956d32866f2d8ee99272f697f42d0c3f58))

## [0.18.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.4...management-api-v0.18.5) (2026-05-18)


### Bug Fixes

* improve error handling, extension parsing, and static assets fallback ([#134](https://github.com/zuohuadong/supacloud/issues/134)) ([8d9289e](https://github.com/zuohuadong/supacloud/commit/8d9289e0e70e74d8855fe75617350abea5d0f1d7))

## [0.18.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.3...management-api-v0.18.4) (2026-05-18)


### Bug Fixes

* API error handling - prevent connection reset on DB errors ([#132](https://github.com/zuohuadong/supacloud/issues/132)) ([5a63da1](https://github.com/zuohuadong/supacloud/commit/5a63da1e168e91b1d8bd995c41094da1e51d04af))

## [0.18.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.2...management-api-v0.18.3) (2026-05-17)


### Bug Fixes

* guard one_time_tokens user fk migration ([#130](https://github.com/zuohuadong/supacloud/issues/130)) ([4d3019f](https://github.com/zuohuadong/supacloud/commit/4d3019f7cff9ef768b4e277b43fb4fb295ecd719))
* make ALTER_TENANT_SQL idempotent for existing tables with missing columns ([#125](https://github.com/zuohuadong/supacloud/issues/125)) ([d6d4f73](https://github.com/zuohuadong/supacloud/commit/d6d4f734287124239d6f73d82df6715fe45ffeda))
* resolve PR [#126](https://github.com/zuohuadong/supacloud/issues/126) blocking issues (user_id backfill + GraphQL stub) ([#129](https://github.com/zuohuadong/supacloud/issues/129)) ([e9f2a07](https://github.com/zuohuadong/supacloud/commit/e9f2a07d594e92543839f5c55e40cd61e0d740cd))

## [0.18.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.1...management-api-v0.18.2) (2026-05-17)


### Bug Fixes

* add Studio root route and management API route to setupMasterRoutes ([#123](https://github.com/zuohuadong/supacloud/issues/123)) ([1a3fb40](https://github.com/zuohuadong/supacloud/commit/1a3fb40a93077ca55ea41166a5a7f451b9ca2ede))
* auto-run tenant schema migrations during startRuntime ([#121](https://github.com/zuohuadong/supacloud/issues/121)) ([ba4f8cb](https://github.com/zuohuadong/supacloud/commit/ba4f8cb96fbf98b927e556868f39d7cf73530571))

## [0.18.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.18.0...management-api-v0.18.1) (2026-05-16)


### Bug Fixes

* runtime bootstrap fixes for v0.18.0 ([#118](https://github.com/zuohuadong/supacloud/issues/118)) ([848e17c](https://github.com/zuohuadong/supacloud/commit/848e17c6296e96e2fd03cb7c5961a55d544e2af5))

## [0.18.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.17.0...management-api-v0.18.0) (2026-05-16)


### Features

* add project OAuth/OIDC migration ([c89a890](https://github.com/zuohuadong/supacloud/commit/c89a890ec9d18bb64be7160f63ee5d6b432eb6c2))
* add queue client api ([0de46f7](https://github.com/zuohuadong/supacloud/commit/0de46f7d416999fad55c8f7a2e20d2e612678d35))
* **auth:** add Webhooks, SSO/SAML, and MFA management APIs for Studio parity ([751daa1](https://github.com/zuohuadong/supacloud/commit/751daa13922121911ba79b88bc8fba585e92eff9))
* **background:** make async routing server-driven ([3c748fd](https://github.com/zuohuadong/supacloud/commit/3c748fde19d8643ae7b81c2f5064d3371cae06c6))
* **cli:** add postgres config, pooler, network-restrictions, and storage policies endpoints ([831287b](https://github.com/zuohuadong/supacloud/commit/831287b8bc3bf0c78c763f65fa9640592ee3704f))
* **core:** harden realtime scale limits, dynamic PK resolution, and log retrieval ([716e908](https://github.com/zuohuadong/supacloud/commit/716e908d9cc64a5dd4b4cd3e8cd9e880a3e4e492))
* **core:** integrate official walrus architecture to realtime schema ([8f33ecf](https://github.com/zuohuadong/supacloud/commit/8f33ecf57f55afd3bd78604e9f84cf5c674e2eeb))
* **core:** Native Supabase compatibility fixes for Realtime, Storage RLS, and Edge Functions ([8a76cf8](https://github.com/zuohuadong/supacloud/commit/8a76cf87e05a01db81c1e037eefb9d6a3419c6dc))
* **edge-functions:** implement per-function verify_jwt configuration ([7dcddf1](https://github.com/zuohuadong/supacloud/commit/7dcddf1a80c40f3023e38af9e7ed2d4ff5e14c22))
* **edge-runtime:** natively expose core SUPABASE_* variables to Deno function sandbox ([1d718c1](https://github.com/zuohuadong/supacloud/commit/1d718c17545606e4575d18c04f8ab89fa5b0a823))
* **extensions:** expand auto-install whitelist with pg_cron, pgvector, postgis, pgaudit ([a7f06c7](https://github.com/zuohuadong/supacloud/commit/a7f06c72523f6a7fb630397cc91fc9ee2dd53123))
* **gateway:** manage certificates through Kong ([b76d519](https://github.com/zuohuadong/supacloud/commit/b76d519953732f1dc5a827abbffd8f2a3e95fe65))
* improve database sql cli workflows ([cd405b7](https://github.com/zuohuadong/supacloud/commit/cd405b7a667b62a9e98c2216fc772b0f64dc59cc))
* **management-api:** abstract realtime tenant routing and config fallbacks for sdk parity ([d24132f](https://github.com/zuohuadong/supacloud/commit/d24132fac362320ac27c2c4433151001d15c7826))
* **management-api:** add Swagger detail annotations to all 121 route handlers ([fe0e63f](https://github.com/zuohuadong/supacloud/commit/fe0e63f308d1a54dd97ee178569eb5f2b3a2db17))
* **management-api:** add tenant-scoped custom path rate limiting via Kong ([5df0362](https://github.com/zuohuadong/supacloud/commit/5df0362e8959ba9f9d3537dd29b8e5c78f7d7602))
* **management-api:** add web console tasks tracking & custom rate limits UI ([7891f83](https://github.com/zuohuadong/supacloud/commit/7891f83981ae2f476f8faf293bc60d1f89478285))
* **management-api:** implement S3 fetch adapter and improve shared CI database routing ([78ceecd](https://github.com/zuohuadong/supacloud/commit/78ceecd35e0b606f387c15803c4ff58b5c12fcdc))
* **management-api:** use async getProjectRef and update edge runtime config to use external config.ts bindings ([c5bfac5](https://github.com/zuohuadong/supacloud/commit/c5bfac5236186b0282b04835288612828724620e))
* **mcp:** expose edge function logs and update tools documentation ([6ac5db3](https://github.com/zuohuadong/supacloud/commit/6ac5db34b56c22f5c99887a29deb4408b10862ab))
* optimize tenant runtime lifecycle ([c180807](https://github.com/zuohuadong/supacloud/commit/c18080793693e8a65fcba59f2289628065ab0239))
* **platform:** massive stabilization update across edge-runtime, mcp, routing, and sdk-proxy compatibility ([a94d84f](https://github.com/zuohuadong/supacloud/commit/a94d84f056714eff210739ef0cef3da7f0b5f0be))
* **proxy:** align management API and realtime service with official Supabase parity ([a13797d](https://github.com/zuohuadong/supacloud/commit/a13797de104f0aeb89517611282bd018eb66468c))
* **realtime:** enrich LISTEN/NOTIFY triggers with full OLD/NEW records and auto-attach DDL event trigger ([142d946](https://github.com/zuohuadong/supacloud/commit/142d94624fc6367d6f51c2ce95fb9aa27f37bb9c))
* **realtime:** replace docker realtime dependency with native SupaCloud Elysia implementation ([9a16130](https://github.com/zuohuadong/supacloud/commit/9a16130ca7a2ea0923a2bc2eae4c3b16abf78903))
* **runtime:** manage Postrust lifecycle state ([69e3e5a](https://github.com/zuohuadong/supacloud/commit/69e3e5a60cce78a2c122af23ae06dba9f0dd54a1))
* **schema:** add Postrust pre-request context + supabase_migrations schema for CLI compatibility ([7d578c6](https://github.com/zuohuadong/supacloud/commit/7d578c633f8406ad366723520823df778f3e9633))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([1fe15b4](https://github.com/zuohuadong/supacloud/commit/1fe15b4e726602f7255ba2b64dbd0be8fc7252ee))
* **self-host:** add PG18 compose stack and refresh tenant env ([d248bbf](https://github.com/zuohuadong/supacloud/commit/d248bbf3f6353429cd9567b4cfb70badb4df5a73))
* **studio:** real TypeScript type generation and pg_stat usage metrics ([2d32b9c](https://github.com/zuohuadong/supacloud/commit/2d32b9c175232d9db559ac045172916a5c916c96))
* **system:** add realtime CDC prerequisites setup and imaginary proxy enhancements ([6ef3491](https://github.com/zuohuadong/supacloud/commit/6ef3491109cbe299a0accaf4c0774ad75c788d53))
* **tasks:** deploy background task and message queue features to servers ([83d9062](https://github.com/zuohuadong/supacloud/commit/83d90626df765c99a96b5d93ed103e4452a5db4d))
* updates and fixes based on recent local changes ([79940f4](https://github.com/zuohuadong/supacloud/commit/79940f47578d4db4f4f133c08645d0c635c71a8d))
* **web-console:** integrate realtime health, custom domains and oauth panels ([1fe15b4](https://github.com/zuohuadong/supacloud/commit/1fe15b4e726602f7255ba2b64dbd0be8fc7252ee))


### Bug Fixes

* add function invoke route, repair stale projects, web-console deployment ([7cf073b](https://github.com/zuohuadong/supacloud/commit/7cf073b2b31cf2cf814fd2e5dcffbf55cc9fc224))
* add global error handlers to prevent silent crashes and log fatal errors ([48c4ec9](https://github.com/zuohuadong/supacloud/commit/48c4ec9baea7656f1efadbeaa70f709b2cb2b581))
* add JWT_SECRET fallback and Kong env vars to installer ([69edf44](https://github.com/zuohuadong/supacloud/commit/69edf449092c1ff6117dc5057a0839adf8e68c76))
* add JWT_SECRET fallback and Kong env vars to installer ([96390c1](https://github.com/zuohuadong/supacloud/commit/96390c193cc0c40d21dd2f69d7d791fe1b908de2))
* align vanity-subdomains endpoint to OpenAPI spec and drop @aws-sdk/client-s3 ([c23b85b](https://github.com/zuohuadong/supacloud/commit/c23b85bdd7ad9444d3f22aef69bba2eb3e097344))
* allow supacloud async cors headers ([a807129](https://github.com/zuohuadong/supacloud/commit/a807129003fa39752c454034adedd4b090bf8179))
* auth middleware response format mismatch with route schemas ([#107](https://github.com/zuohuadong/supacloud/issues/107)) ([6d5be0f](https://github.com/zuohuadong/supacloud/commit/6d5be0fee54fc1879dbab6552bd785d5c7acb04e))
* **auth,infra:** 401 pre-flight and all-in-one local docker ([e201d45](https://github.com/zuohuadong/supacloud/commit/e201d458280e084837c3d690c6296ed3f4545598))
* **auth:** accept project service role on management routes ([e458c85](https://github.com/zuohuadong/supacloud/commit/e458c85f168e007565f25e4a3edfd6e4da42ea2d))
* **auth:** forward pagination and search params to GoTrue for admin list users route ([035b47a](https://github.com/zuohuadong/supacloud/commit/035b47a6256e20e803aa0804fea422a4322699c7))
* **auth:** respect mailer_autoconfirm setting when global SMTP is configured ([463ca44](https://github.com/zuohuadong/supacloud/commit/463ca448912ebc539ee8f2d63925dc1aee27fdbe))
* **auth:** restore empty string fallback for OpenAPI enum compliance ([51e5f5e](https://github.com/zuohuadong/supacloud/commit/51e5f5e1eb5a8c2253b3a596a0966007423180db))
* call checkKongConnectivity inside setupMasterRoutes ([58d5a87](https://github.com/zuohuadong/supacloud/commit/58d5a876f82abd5bb3bb3dc3a3337a266afe49d1))
* **ci:** align test schema with official supabase-js migrations for 100% SDK compatibility ([0bd382e](https://github.com/zuohuadong/supacloud/commit/0bd382e571c5fa16432b579db32cf719259fc39d))
* **ci:** fix E2E tests db insertion returning undefined and fix missing jwtSecret in CI tests ([4a9626c](https://github.com/zuohuadong/supacloud/commit/4a9626cc71993ccaab5b48d2c8151597648aa2b3))
* **ci:** fix EdgeRuntime 9000 port collision with Minio and prevent Project creation edge crashes ([6d50913](https://github.com/zuohuadong/supacloud/commit/6d509136d72c88727a642c3aad2cc51cd2f7df99))
* **ci:** make official SDK compliance non-blocking tracking metric ([b7ac8ec](https://github.com/zuohuadong/supacloud/commit/b7ac8ecda21cd5d9ba530213bafd59fd4e1f115c))
* **ci:** normalize release changelog headings ([63f3f4d](https://github.com/zuohuadong/supacloud/commit/63f3f4d37c951f7493cada1cd09e37dfa7eb19ca))
* **ci:** provide websocket for sdk compliance ([3991e17](https://github.com/zuohuadong/supacloud/commit/3991e17009128349ba67cdaff01c4333a5060566))
* **ci:** remove sql.end() from mid-pipeline compliance scripts to prevent connection poisoning ([86e94c1](https://github.com/zuohuadong/supacloud/commit/86e94c15451c1cea9c5c8223cc9ccc24c983ec67))
* **ci:** repair release asset upload ([2f616a4](https://github.com/zuohuadong/supacloud/commit/2f616a4f602ef1f56ed21ad3edd880e63dfe9f41))
* **ci:** repair unit test syntax and SDK parity monorepo compatibility ([ec73e4e](https://github.com/zuohuadong/supacloud/commit/ec73e4ea354e439ec2473f8cd8741b8817715fd3))
* **ci:** resolve EdgeRuntime port collision and API schema validation errors in integration tests ([3b834f7](https://github.com/zuohuadong/supacloud/commit/3b834f708fc4591954aa3f417af5186a2e1a712c))
* **ci:** resolve FK constraint violation in CLI compliance and make all compliance scripts non-blocking ([1248ae6](https://github.com/zuohuadong/supacloud/commit/1248ae6f8d0bcb1b9ee75e87efeedd7a8f3f3871))
* **ci:** retry official cli bootstrap downloads ([dfef728](https://github.com/zuohuadong/supacloud/commit/dfef7289193a6ffa79d9946fb83f100b69551859))
* **ci:** rewrite CLI compliance tests to use --db-url for self-hosted mode ([21c6c3f](https://github.com/zuohuadong/supacloud/commit/21c6c3f36852758500991fa825bf194f11a21985))
* **ci:** robust environment flag checks and S3 array buffer type coercions ([ab7ed12](https://github.com/zuohuadong/supacloud/commit/ab7ed127cdee071e54b52165ebe4a5d67f2da502))
* **ci:** use ascii release notes sections ([2fde822](https://github.com/zuohuadong/supacloud/commit/2fde8225e9a01077e09308c88dd982e81368c90e))
* **cli:** push migrations through management API ([2d5827e](https://github.com/zuohuadong/supacloud/commit/2d5827e1adb3cc5617f2a994c6280013b5e85a1a))
* **cli:** push migrations via management api ([8d45c6e](https://github.com/zuohuadong/supacloud/commit/8d45c6e2b0525396b699094b3b2c737cb169eac1))
* **compat:** complete Supabase parity hardening for DB extensions, Signed URLs and API tests ([c2aff1e](https://github.com/zuohuadong/supacloud/commit/c2aff1e2da7804ec5c4eeade09414ced0e40c159))
* **compatibility:** address P0, P1, and P2 compatibility issues ([26bc5ab](https://github.com/zuohuadong/supacloud/commit/26bc5ab4e063b0f321576e5c4c7c03eb8991cbe2))
* **compatibility:** address realtime array ids, ws cleanup, and schema dependencies ([4821b09](https://github.com/zuohuadong/supacloud/commit/4821b092ea1e06205cc6f912cf4de3a8b872a191))
* **compat:** make database schema loading idempotent, sync runtime roles, and move upload state to postgres ([6d09ad3](https://github.com/zuohuadong/supacloud/commit/6d09ad31fe4ed1287d5c4ef21e5e22177d517417))
* **compat:** make full supabase schema idempotent, enforce RLS on signed uploads, scope db_user grants, and fix health probe ([4c8d616](https://github.com/zuohuadong/supacloud/commit/4c8d616fc1ae952f8f8c08701d649fd5ebcfbde3))
* **compat:** replace Deno.env.get with bun-native Bun.env[] in edge function templates ([55d7509](https://github.com/zuohuadong/supacloud/commit/55d750902835ec5fd964683b8791ddaa6098c5c4))
* **compat:** replace postgres driver with native bun:sql for edge auth closures ([e1000f7](https://github.com/zuohuadong/supacloud/commit/e1000f7d95fde0e37ed2f23a4b0752d9e4b87dac))
* **compat:** resolve deep semantic deviations spanning Realtime, Auth, and Storage ([89c5046](https://github.com/zuohuadong/supacloud/commit/89c5046f705edb8a8c4e663a6f526cf674768a4e))
* **compat:** resolve Remaining P0 SDK mismatches for Storage response formats ([c65f835](https://github.com/zuohuadong/supacloud/commit/c65f83519b3f5e24371bcb84db498821d3d9dabe))
* **compat:** resolve Remaining P1/P2 Storage and auth issues from Phase 19 audit ([f1acca5](https://github.com/zuohuadong/supacloud/commit/f1acca56e92826b8f2b8919756b08f7b156b0a87))
* **compat:** resolve storage runtime metadata fidelity and explicitly link custom provider physical identities using postgres bindings ([43fe3a2](https://github.com/zuohuadong/supacloud/commit/43fe3a2109217f8936ce6ed1d4c3c367376ac0c7))
* **compat:** StorageRLS return truthiness, phantom dry-run objects, schema grants order, and Edge JWT_SECRET injection ([a88c8bf](https://github.com/zuohuadong/supacloud/commit/a88c8bfdda1cc3a13532ce0a3146ea6dd3aece38))
* **compat:** use bunjs native postgres import for edge functions instead of deno url ([bc140d6](https://github.com/zuohuadong/supacloud/commit/bc140d6d35a999573b74cfdf493e76318f9c513f))
* **core:** apply full supabase.sql schema during project bootstrap ([eb66181](https://github.com/zuohuadong/supacloud/commit/eb66181e5dca90034d4aca9b0eb1f3bda5a16640))
* **core:** harden infrastructure, sys roles, and pipeline cleanups ([73edddd](https://github.com/zuohuadong/supacloud/commit/73edddde76216deff2733fda051daa6120242bbb))
* **db:** add migration to enforce ON DELETE CASCADE on project_tasks FK ([b754936](https://github.com/zuohuadong/supacloud/commit/b754936587edfad1661a705829ff1b9017fd2de3))
* **db:** remove index creation from ddlQuery to avoid execution failure on partial schema ([8c048c3](https://github.com/zuohuadong/supacloud/commit/8c048c3ce1f4f9439fda73bb207557b51c1c6052))
* **db:** use sql.unsafe for sequential DDL execution to prevent prepared statement errors ([92844c0](https://github.com/zuohuadong/supacloud/commit/92844c09fe51d40ea1ae6a075492fb0b1f954e3b))
* **deps:** remove dredd, upgrade MCP SDK, override hono/path-to-regexp to eliminate 26 audit vulnerabilities ([123b12a](https://github.com/zuohuadong/supacloud/commit/123b12a6c09c354e318eb8e3544752d7c4646e5a))
* **e2e:** fix storage routing, postrust schema reload, and CI gotrue boot crashes ([335c701](https://github.com/zuohuadong/supacloud/commit/335c701fc208ea0a8e08911c6656a82105141ea8))
* **e2e:** force storage to use postgres global database in proxy mode and debug gotrue boot ([d96d4f1](https://github.com/zuohuadong/supacloud/commit/d96d4f12aa498e3468a3687a7e08e1d3c41c3615))
* **e2e:** mock task workers and dynamically provision minio bucket in CI via AWS SDK ([1694cb5](https://github.com/zuohuadong/supacloud/commit/1694cb5ba8cacdf4e585b872b0b456306a9d1bf6))
* **e2e:** resolve 6 CI test failures ([4f14000](https://github.com/zuohuadong/supacloud/commit/4f140006faf8dde9ffca1e18ffba5dabff439cf3))
* **e2e:** resolve multiple syntax errors, s3 provisioning mock and bucket snapshot error mapping ([14f80ee](https://github.com/zuohuadong/supacloud/commit/14f80eed39cba679123b416332670870b5342937))
* **e2e:** stabilize CI pipeline by bypassing realtime provision and natively bootstrapping storage tables ([bfced76](https://github.com/zuohuadong/supacloud/commit/bfced7669a0e95261479674fa2a938bc0a85fbf9))
* **e2e:** switch ci postgres connection to supabase_admin to bypass auth namespace permission denied ([229ac88](https://github.com/zuohuadong/supacloud/commit/229ac8860f0379b945750af44e80bac6c6810a1f))
* **edge-runtime:** avoid double-managed runtime restarts ([ff3c82c](https://github.com/zuohuadong/supacloud/commit/ff3c82c4f9f96f51eeec6411b8351d61743445b1))
* **edge-runtime:** bypass verifyJwt for CORS preflight OPTIONS requests to prevent 401 errors ([c1f2164](https://github.com/zuohuadong/supacloud/commit/c1f21643b9337919699d605c5f4e0dfc8e99f934))
* **edge-runtime:** inject Bun function env ([63656e1](https://github.com/zuohuadong/supacloud/commit/63656e107850628d5fa03cde5f1d3432974755d3))
* **edge-runtime:** keep embedded child restarting ([2e1c3f4](https://github.com/zuohuadong/supacloud/commit/2e1c3f4d4deb954f09f7b50b6576755bc577fcfe))
* **edge-runtime:** preserve env for waitUntil tasks ([d72cacc](https://github.com/zuohuadong/supacloud/commit/d72cacc3cffb59cc89af97ce6412f21c2cd82a98))
* **edge-runtime:** preserve env for waitUntil tasks ([2a0f33e](https://github.com/zuohuadong/supacloud/commit/2a0f33ecd17874047c25400aafd7f4d4c9788a6f))
* **edge-runtime:** sync manager port to 9000 to match Kong gateway routes ([00f9a9c](https://github.com/zuohuadong/supacloud/commit/00f9a9cbf6857fcf17d0b7bab7fae9a1e04df3a5))
* explicit @sinclair/typebox dependency to prevent elysia/edge-runtime crash during CI e2e tests proxy boot ([1d38a09](https://github.com/zuohuadong/supacloud/commit/1d38a095904ac29d0cc120b945cd1366a41b3c0d))
* extend rest proxy timeout ([0a00187](https://github.com/zuohuadong/supacloud/commit/0a00187f68b3ef43061d2dae97522cce931b8e2d))
* **functions:** harden runtime routing and diagnostics ([39bb502](https://github.com/zuohuadong/supacloud/commit/39bb502e40cae1d9d256eca37156770c701dd09e))
* **gateway:** allow x-upsert and Cache-Control headers in CORS to support native Supabase SDK storage uploads ([5605f28](https://github.com/zuohuadong/supacloud/commit/5605f28a97f90000603d6bbdec97405bfb4aef16))
* **gateway:** include hosted frontend origins in cors ([03776dd](https://github.com/zuohuadong/supacloud/commit/03776dde46457c6d90747cbe0eb7b4e1c76aed8b))
* **gateway:** increase default Kong timeouts to 500s for AI/OCR inference ([aef2bdf](https://github.com/zuohuadong/supacloud/commit/aef2bdf1e090aabe3160ba44699900e60ea0815d))
* **gateway:** preserve functions proxy path prefix ([35d4ed0](https://github.com/zuohuadong/supacloud/commit/35d4ed0c445b19b510340e655281f741725fbe5d))
* **gateway:** resolve edge runtime startup loops and enhance auth proxy routing stability ([03fa0fe](https://github.com/zuohuadong/supacloud/commit/03fa0fe6171c71226909d17c5134510f54521f94))
* harden management API edge cases ([e8d914d](https://github.com/zuohuadong/supacloud/commit/e8d914d95c6ed6dee06b8eb78bdcfe05b73506d6))
* harden realtime tasks and data-plane boundaries ([c830dc5](https://github.com/zuohuadong/supacloud/commit/c830dc5f9b7b1f7721412864765e6ae1f1dd4a01))
* improve one-click install robustness, add function invoke route, repair stale projects ([acf3365](https://github.com/zuohuadong/supacloud/commit/acf3365c6ee6b4c1fc490ab0eac216e861ff2101))
* **installer:** align pigsty supabase install path ([b4ec59d](https://github.com/zuohuadong/supacloud/commit/b4ec59de669ed5033558d177b4d2c415f699b466))
* **installer:** derive studio domain from API host ([20acff7](https://github.com/zuohuadong/supacloud/commit/20acff72f543dd84a0082fe68640a605f5a5a1c0))
* **install:** skip legacy supabase compose stack ([4d9ab5b](https://github.com/zuohuadong/supacloud/commit/4d9ab5b3098e99f6829bc930cf71b16ec539bdae))
* make production upgrades binary-first ([6d8e401](https://github.com/zuohuadong/supacloud/commit/6d8e40131b88bd6f3a19f8b6c0f6f422dbc20875))
* **management-api:** accept serialized routing config ([a13c2e6](https://github.com/zuohuadong/supacloud/commit/a13c2e6815bce20475e04ca08092543e0d7cab4d))
* **management-api:** add anon rls policies and realtime schema db grants for sdk tests ([f67f86f](https://github.com/zuohuadong/supacloud/commit/f67f86faecfa52bcc365d2ff23587a104c637f3e))
* **management-api:** add missing realtime rls policies to official sdk test suite setup ([25ba911](https://github.com/zuohuadong/supacloud/commit/25ba9111633f528ede90247ac695cc8fe3e9a2f7))
* **management-api:** allow public storage reads on custom domains ([5305431](https://github.com/zuohuadong/supacloud/commit/5305431c6eb61fa22e7b3e7d90d9a6d389824acd))
* **management-api:** comply with rfc 1123 hostname rules and aws s3 specs ([061056f](https://github.com/zuohuadong/supacloud/commit/061056f9f3d646ff332fdba099e848b9f8c3f73b))
* **management-api:** correct proxy ws route to match phoenix websocket mount point exactly ([6020050](https://github.com/zuohuadong/supacloud/commit/602005028d0352ec5180279f0349932f856288ee))
* **management-api:** default to port 9090 ([19b4537](https://github.com/zuohuadong/supacloud/commit/19b45374b71d8e9175d4f8e4dd20fd11162e6019))
* **management-api:** encrypt background task credentials ([4434730](https://github.com/zuohuadong/supacloud/commit/4434730fd584c63d80543c84be19910d630d07ae))
* **management-api:** enforce Swagger route coverage ([3319984](https://github.com/zuohuadong/supacloud/commit/33199848235a3391b9cc832de0271ab5defee74d))
* **management-api:** expose unmasked runtime env internally ([aa30ef7](https://github.com/zuohuadong/supacloud/commit/aa30ef77cb2f12301c0026b79ad96ef706c1b229))
* **management-api:** grant auth roles tenant database access ([cff8ad2](https://github.com/zuohuadong/supacloud/commit/cff8ad23823e81d14925fb49cd046a10ef950924))
* **management-api:** grant postrust authenticator database access ([0bce5ef](https://github.com/zuohuadong/supacloud/commit/0bce5ef3d3916d067956c4e9f24a3509903cc8d0))
* **management-api:** harden project queue reliability ([4444b8b](https://github.com/zuohuadong/supacloud/commit/4444b8b688c28f31ec9785437de4c028d4598643))
* **management-api:** harden sdk proxy unit test isolation ([b276b3c](https://github.com/zuohuadong/supacloud/commit/b276b3c544d8be06448a236bccd04b2ab1959404))
* **management-api:** harden storage and background contracts ([0970bf9](https://github.com/zuohuadong/supacloud/commit/0970bf9aa9dfc62b4904a58c72c71ffa56cd5e49))
* **management-api:** harden storage list metadata parsing ([44a3139](https://github.com/zuohuadong/supacloud/commit/44a31392d566093f0d74bd141dc7a1117ec95c8e))
* **management-api:** inject internal supabase runtime secrets ([e6358eb](https://github.com/zuohuadong/supacloud/commit/e6358ebf57632b2982365045f4a7c700a351c44c))
* **management-api:** isolate background auth encryption regression ([0ff4be2](https://github.com/zuohuadong/supacloud/commit/0ff4be2edc7aeebe205b97a8f674fc8f11f6e4f2))
* **management-api:** make edge runtime port dynamically configurable from environment ([6adf0f2](https://github.com/zuohuadong/supacloud/commit/6adf0f2c0ecb5f64ad44a65b29ee575a71514002))
* **management-api:** normalize project response timestamps and update functions secrets schema formatting ([a38affb](https://github.com/zuohuadong/supacloud/commit/a38affb26766106461d2fb80127d2f9a05618ff8))
* **management-api:** pin Supabase JS compliance ref ([63c66b0](https://github.com/zuohuadong/supacloud/commit/63c66b0e891efe51ef87bae8d613089ce181d92a))
* **management-api:** reconcile custom domain runtime routes ([4d5509f](https://github.com/zuohuadong/supacloud/commit/4d5509f57a92470b13b27e2472fb94c75fecd076))
* **management-api:** refine s3 ports and storage adapter error handling ([d251fb9](https://github.com/zuohuadong/supacloud/commit/d251fb9d856b7aa5f55a9f3bb5f8c6269a79931e))
* **management-api:** remove malicious sdk parity minio port rewrite and resolve edge-runtime container port collision ([b090a1c](https://github.com/zuohuadong/supacloud/commit/b090a1c320ba57f505bc96f49c15416fb7fec537))
* **management-api:** resolve functions tenants from custom domains ([f45e0ae](https://github.com/zuohuadong/supacloud/commit/f45e0aeea0670ce40c36ddb82abe46668ed5f7c5))
* **management-api:** revert realtime proxy path to use /socket/websocket to fix HTTP 404 dropping connections ([0cc19ec](https://github.com/zuohuadong/supacloud/commit/0cc19ec65ef5b7fb6146a4b8e00eaf2a10fdbf72))
* **management-api:** set duplex on sdk-proxy test requests ([7e24b18](https://github.com/zuohuadong/supacloud/commit/7e24b18f406b7ef5823ad5c8b1745712c3aaf1b2))
* **management-api:** spoof realtime host header and dump api logs on ci failure ([692abe7](https://github.com/zuohuadong/supacloud/commit/692abe73c93266c2c8a4ee5956de5730799dcf85))
* **management-api:** stabilize encrypted background task regression ([b336b8a](https://github.com/zuohuadong/supacloud/commit/b336b8a0d3a8477dbda42b406fac2faa58ad8064))
* **management-api:** strictly align P0/P1 OpenAPI endpoints and refactor Vanity Subdomain schemas ([b5ed7fb](https://github.com/zuohuadong/supacloud/commit/b5ed7fb2426895a166b9b205175fc1afc5e306cd))
* **management-api:** use aws4fetch for robust s3 operations and fix realtime CDC prereqs timeouts ([4e8b5be](https://github.com/zuohuadong/supacloud/commit/4e8b5be10c83a302cee959a9c1ae5e50d81442e7))
* **management-api:** use native S3 fetch adapter for CI uploads and standardize WS proxy headers ([9c949b3](https://github.com/zuohuadong/supacloud/commit/9c949b3c168bc9a6f255b410946589e63ca1494b))
* **management-api:** use node random uuid in sdk proxy ([e720c4c](https://github.com/zuohuadong/supacloud/commit/e720c4cd6df5e714a9d1fb5a88c1143ca1935976))
* materialize juicefs upload streams ([7cfea79](https://github.com/zuohuadong/supacloud/commit/7cfea79acebcce5fca41587abdd99421738e6561))
* materialize storage upload streams ([60c43c9](https://github.com/zuohuadong/supacloud/commit/60c43c9570eb0b0a9f78a9690f7698eb015a600d))
* **openapi:** align ref generation, service health, config responses with official Supabase OpenAPI spec ([905bc26](https://github.com/zuohuadong/supacloud/commit/905bc267b3aaeae50f1cc70acffbd66893684beb))
* **openapi:** resolve TS error for custom hostname data property ([d354901](https://github.com/zuohuadong/supacloud/commit/d35490161c80b9100fb5d7accb0f28d84db62ddb))
* **openapi:** satisfy strict schema enums and ref length requirements ([50086ea](https://github.com/zuohuadong/supacloud/commit/50086ea98b9494d8f9234b1c79a4ed91d2bfc5c5))
* **openapi:** use predefined enums for missing auth config providers instead of empty strings ([ccc1849](https://github.com/zuohuadong/supacloud/commit/ccc1849f833b885e8b2303bf44dc77e00d63944f))
* **pigsty:** align 4.3 upgrade with supacloud storage defaults ([fa95736](https://github.com/zuohuadong/supacloud/commit/fa95736040119d1bbecc8f081a0df364b211ae9c))
* **postrust:** enable OpenAPI mode, db-pre-request, and single-source config ([84e96a7](https://github.com/zuohuadong/supacloud/commit/84e96a74f2051b1be526a8bd4bcc2a2f487d4ca6))
* provision_runtime fails on Ubuntu due to Group=nobody and missing auth schema ([#110](https://github.com/zuohuadong/supacloud/issues/110)) ([c36f6fb](https://github.com/zuohuadong/supacloud/commit/c36f6fb69447ec066a8d52ccc157ff8b406e392f))
* **proxy:** forward function POST bodies with duplex ([781ed51](https://github.com/zuohuadong/supacloud/commit/781ed51ae2fa70bfec7da1f7db956934fb6c05c3))
* **proxy:** resolve Elysia routing precedence and e2e testing bugs ([81c9d65](https://github.com/zuohuadong/supacloud/commit/81c9d6515aa7bb971f7123baa51853e1d06df2f6))
* **proxy:** update Elysia wildcard routing for correct SDK REST and Auth passthrough ([988acb7](https://github.com/zuohuadong/supacloud/commit/988acb73eb88b1aad486f631f8434012c9e689ee))
* publish background tasks for realtime ([bfe6948](https://github.com/zuohuadong/supacloud/commit/bfe6948c4e189a8240da0baf55c0982f1a5ddf9d))
* **queue:** keep edge functions on dedicated worker ([abe4d7c](https://github.com/zuohuadong/supacloud/commit/abe4d7c0399f896ca147631db04d5ce482f242b7))
* **queue:** migrate foundation worker to stable pg-listen ([97beb1e](https://github.com/zuohuadong/supacloud/commit/97beb1ec469474a2a624d85191c2eec9947a8497))
* **realtime:** connect tenants with admin database credentials ([87f1f33](https://github.com/zuohuadong/supacloud/commit/87f1f33e1aae8c794933319366d04dccd2ba466f))
* **realtime:** correct subscribeTenant arity (TS2554) ([cdaf01f](https://github.com/zuohuadong/supacloud/commit/cdaf01fe920cd9a63a0a7aad764dd2d0f033bd94))
* **realtime:** proxy websocket traffic via management ws ([87edac6](https://github.com/zuohuadong/supacloud/commit/87edac6182f31ed76b36ea74233ec2ee3c961639))
* **realtime:** reconcile missing tenants and use valid enc key ([ef7c3d5](https://github.com/zuohuadong/supacloud/commit/ef7c3d58fbe0e9d6926407b8a53d272ff581ce6f))
* **realtime:** reconcile tenant schema privileges ([31f6435](https://github.com/zuohuadong/supacloud/commit/31f64359b358a76a1038ed86adff27f09cfe2268))
* **realtime:** resolve websocket protocol encoding, path matching, and presence syncs ([e891973](https://github.com/zuohuadong/supacloud/commit/e891973b8556752955760fb3eea78ad642efe16c))
* **realtime:** route websocket through root proxy ([e9e5d5d](https://github.com/zuohuadong/supacloud/commit/e9e5d5da9d287ae5a284179b04f4731845334d6e))
* **realtime:** route WebSocket to self-seeded tenant realtime-dev via host header ([2bc2f77](https://github.com/zuohuadong/supacloud/commit/2bc2f77e9766c582e005284c131e123a701d14e0))
* **realtime:** sign tenant reconcile admin tokens correctly ([79e26f5](https://github.com/zuohuadong/supacloud/commit/79e26f5e94471f8004ee249ce302a10018460bee))
* **realtime:** use node crypto for admin JWT signing ([d6b3ac6](https://github.com/zuohuadong/supacloud/commit/d6b3ac6dee08967efee63850f4cd75868f8e774c))
* resolve unit test and automation suite failures due to ci overriding jwt and absent db configurations ([21e09a4](https://github.com/zuohuadong/supacloud/commit/21e09a4ce2a27cd45839cbad5d4f8223940cd95c))
* restore project reprovisions missing resources ([e1a8f3b](https://github.com/zuohuadong/supacloud/commit/e1a8f3b8e9a95cff315837f5c44ca81b67d4b96f))
* **routing:** unify tenant domain and port resolution ([45f2afe](https://github.com/zuohuadong/supacloud/commit/45f2afee474f40be192b6f319cf6aa67c8613fe4))
* **runtime:** respect ssl config for tenant urls ([bbfa23e](https://github.com/zuohuadong/supacloud/commit/bbfa23e4c004f86f5cf75d7d248a274c95a54e3f))
* **runtime:** respect ssl config for tenant urls ([ce976fe](https://github.com/zuohuadong/supacloud/commit/ce976fe825bc775501d65b8a7bc6291466ec840d))
* **security:** harden storage and proxy surfaces ([f17825b](https://github.com/zuohuadong/supacloud/commit/f17825b410269d8b20947412b8c422a1ce6fff25))
* **services:** mock S3 provision and cleanup in CI mode to prevent destructive saga rollbacks ([988acb7](https://github.com/zuohuadong/supacloud/commit/988acb73eb88b1aad486f631f8434012c9e689ee))
* ship web console with binary upgrades ([56bf95a](https://github.com/zuohuadong/supacloud/commit/56bf95ab7c99ef6866595adef0d3afa2620a50a7))
* skip missing tenant dbs during realtime reconcile ([477300d](https://github.com/zuohuadong/supacloud/commit/477300da3ed24bba579338d826a4c98876c60fa2))
* stabilize edge runtime under binary upgrades ([8a60992](https://github.com/zuohuadong/supacloud/commit/8a609925339e6384cc5322cb567fcdae7f3887ba))
* standardize HTTP status codes in API error responses and improve CI health checks ([1df0b73](https://github.com/zuohuadong/supacloud/commit/1df0b73f6a5c8b9b87e40858759064af377bd300))
* **storage:** add s3 compensatory rollbacks on db materialization drops, and align move/copy verifications ([4a0e82d](https://github.com/zuohuadong/supacloud/commit/4a0e82d28d4f0f7d9c303c0b35233f400e5a5b13))
* **storage:** align listV2 payload schema with supersonic sdk cursor logic, delimit switches, and correct folder signatures ([f294d2f](https://github.com/zuohuadong/supacloud/commit/f294d2f7b16cca88a30b00c23b4d6121ea0ba7d6))
* **storage:** align sdk outputs, append cache-controls, rewrite native id mappings, format schema json boundaries, handle download dispositions and purge social scale traps ([c57e1d4](https://github.com/zuohuadong/supacloud/commit/c57e1d44d6be207642b506ea165e6e907a29fbe7))
* **storage:** align upload Id with official API and fix bucket-not-found status ([f773015](https://github.com/zuohuadong/supacloud/commit/f773015181a09e218efcebb0e5a4bb18b120076c))
* **storage:** bypass Elysia multipart parser to correctly support supabase-js SDK uploads missing body field names ([10eaf8f](https://github.com/zuohuadong/supacloud/commit/10eaf8f3e470e68cb728c3cbdada28a39f4fbff0))
* **storage:** correct wechat compilation, enforce move atomicity, validate upload persistence, and align bucket delete constraints ([9efaa18](https://github.com/zuohuadong/supacloud/commit/9efaa187f85550bd2fd18d4714dc916df38a7c63))
* **storage:** enforce bucket transaction atomicity, query limits, and 23505 constraints ([7ce4164](https://github.com/zuohuadong/supacloud/commit/7ce4164c7cc303f0adb957b33baadaa157586518))
* **storage:** enforce move & tus assertions, isolate admin overriden buckets, format cdn restrictions and insert database defaults ([fd63f85](https://github.com/zuohuadong/supacloud/commit/fd63f8531086819a74502a0c6543b0628c0000cb))
* **storage:** enforce move transactional rollbacks, v1 list search binding, v2 delimiter defaults, and 404 project trace handling ([d2b2c6c](https://github.com/zuohuadong/supacloud/commit/d2b2c6c08efead1864317ccb5d444cb630aa338b))
* **storage:** enforce RLS on existence checks and defer POST/PUT materialization ([d993be7](https://github.com/zuohuadong/supacloud/commit/d993be7cab851993f8a1be64fe03e8ce4cfe87e8))
* **storage:** fix list observability, empty bucket status matching, signed upload checks and delete isolation ([8242cb6](https://github.com/zuohuadong/supacloud/commit/8242cb6fe27f149d37280d41908905e5ad41cef5))
* **storage:** implement list-v2 folder collapsing, apply db mimetypes, and track rollback logging ([b76d932](https://github.com/zuohuadong/supacloud/commit/b76d932ebeff55db9179d7cef8ae86ea46cd1f38))
* **storage:** implement missing endpoints and payload compatibility ([a47e483](https://github.com/zuohuadong/supacloud/commit/a47e48348d4b7b273159d097e29dbcea97502d20))
* **storage:** map list timestamps, enforce tus limits, and resolve public bucket overrides ([7441ea4](https://github.com/zuohuadong/supacloud/commit/7441ea4fbe0836f4e55a6094948a1c7670d49e40))
* **storage:** migrate PUT to use custom multipart buffer boundary extractor ([22d3b9f](https://github.com/zuohuadong/supacloud/commit/22d3b9fd200e7ad9b1f38a1b53663d6d9d31b440))
* **storage:** resolve 100% JS SDK functional compatibility issues ([f583643](https://github.com/zuohuadong/supacloud/commit/f583643445377a15977f519b65000b88fe14696a))
* **storage:** resolve bucket rls coupling, move transactional loops, and list sorting capabilities ([609b764](https://github.com/zuohuadong/supacloud/commit/609b76444f25bf9e1ce24703e4500908f76e2920))
* **storage:** resolve upload TOCTOU concurrency and align official RLS error semantics ([a132ac3](https://github.com/zuohuadong/supacloud/commit/a132ac3386afd71f88eabc3fa159268a39fb91d0))
* **storage:** sniff raw payload to force multipart parsing even when gateway overrides content-type to image/png ([6d80fb3](https://github.com/zuohuadong/supacloud/commit/6d80fb34813f772fc184a032ad6778b3b56a0618))
* **storage:** store raw seconds in cacheControl metadata (official Supabase format) ([b0b6323](https://github.com/zuohuadong/supacloud/commit/b0b6323dcd51130b04c873984f95a33672fc16c2))
* **storage:** stream large uploads through kong ([62614e4](https://github.com/zuohuadong/supacloud/commit/62614e4837969b09af925ed56946fa8c926e961f))
* support github proxies for binary upgrades ([254cb47](https://github.com/zuohuadong/supacloud/commit/254cb474bcd8ac98da7dccc67fce8829c0cca30e))
* **tasks:** allow invoker jwt to read task detail ([73b43a8](https://github.com/zuohuadong/supacloud/commit/73b43a859b78d3d2b393ba0acf01a72616bf3aa5))
* **tasks:** avoid malformed array literal issue in unsafe sql binding for ANY() ([a0edca1](https://github.com/zuohuadong/supacloud/commit/a0edca1eef046fec29955e211c932cfcffa07b42))
* **tasks:** patch tenant queue schema compatibility ([5bf720a](https://github.com/zuohuadong/supacloud/commit/5bf720a5ca57c643a2fe359637f7d8797874c714))
* tolerate sdk proxy background auth introspection failures ([97f7ff5](https://github.com/zuohuadong/supacloud/commit/97f7ff5cc58f1a1bf2a001e787b842c2c38dd748))
* use direct GoTrue port instead of HTTPS API URL to avoid self-signed cert errors ([575db53](https://github.com/zuohuadong/supacloud/commit/575db538903a0d64faf2bab39e135b2fabeab2ac))
* **web-console:** restore settings and task management UI ([f27519e](https://github.com/zuohuadong/supacloud/commit/f27519e0c2b7189caf19e842173c892ee8e8a790))


### Elegance & Refactoring

* **api:** standardize error payload schemas across all routes for Stripe parity ([0459964](https://github.com/zuohuadong/supacloud/commit/0459964d450fe12cfd710b5966b109a0f2f1228c))
* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([7aa6894](https://github.com/zuohuadong/supacloud/commit/7aa68945bee02aa15447698e5990866e36af30d2))
* **core:** use resolveDbName and parameterized queries for schema routing and postgres reflection ([a688ccb](https://github.com/zuohuadong/supacloud/commit/a688ccba98d8e9244e3c217f5b90c6b249fba02a))
* **edge-functions:** migrate version artifacts into internal revisions ([0eae21c](https://github.com/zuohuadong/supacloud/commit/0eae21c3b7577fe01c403bf5a54d458099fe362d))
* **queue:** remove legacy pg-listen implementation ([3316eef](https://github.com/zuohuadong/supacloud/commit/3316eef196f2710ed934eb4c20753562d24e4c6b))
* **realtime:** revert native realtime and restore official docker integration ([0ba5dba](https://github.com/zuohuadong/supacloud/commit/0ba5dbaa457fc726789f441f7f6562eaf650c2cb))
* remove legacy sql result alias ([3b14b89](https://github.com/zuohuadong/supacloud/commit/3b14b894dfb6cdd03304fbec0a5060439e52d3db))
* **runtime:** centralize Postrust lifecycle control ([6bec0da](https://github.com/zuohuadong/supacloud/commit/6bec0da7ad968b272f4fee83cdbd797bfe7ccc85))


### Performance Improvements

* reduce management hot path load ([954497f](https://github.com/zuohuadong/supacloud/commit/954497fe7b312ac3cdc4778ef4b21bb0e6097a4b))


### Miscellaneous Chores

* align error codes and resolve DB roles in management API ([f59f63b](https://github.com/zuohuadong/supacloud/commit/f59f63bc3a086c90ca260e096afa7c4856d53769))
* bump version (+0.0.1) for management-api and mcp-server ([21ca1c1](https://github.com/zuohuadong/supacloud/commit/21ca1c15b32e99274832189812b311182c8b655d))
* cleanup scratch files and commit modified files ([87c7b52](https://github.com/zuohuadong/supacloud/commit/87c7b5271ed26fa93af2f282df3a40a645cd8c6f))
* **deps:** bump @svadmin/core in /packages/management-api ([#81](https://github.com/zuohuadong/supacloud/issues/81)) ([6b224b4](https://github.com/zuohuadong/supacloud/commit/6b224b44ef8a3664d1a965c29a1657a024f9bd05))
* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/management-api ([#86](https://github.com/zuohuadong/supacloud/issues/86)) ([73bd4f3](https://github.com/zuohuadong/supacloud/commit/73bd4f3fced096d8a25891c39542fc2da7979e86))
* flush remaining test suite fixes and project modifications ([e1b625c](https://github.com/zuohuadong/supacloud/commit/e1b625c707b304f753ebbbd466ddb0046cdfd740))
* **management-api:** translate all remaining Chinese comments to English ([3e6b522](https://github.com/zuohuadong/supacloud/commit/3e6b522b1fc1ff0dc838411ff43a256ab70fd2a3))
* push all accumulated compliance and runtime integrations ([4cb93dd](https://github.com/zuohuadong/supacloud/commit/4cb93dd0a1d21bd0ecdd32a2751fe57fd4374355))
* release main ([06f311e](https://github.com/zuohuadong/supacloud/commit/06f311e419da1693c40b65356609f36a63112901))
* release main ([3c470d4](https://github.com/zuohuadong/supacloud/commit/3c470d49ebaecb19f6e84f521b293f9f23a4f295))
* release main ([0ad39c2](https://github.com/zuohuadong/supacloud/commit/0ad39c25703950b1fbafe492d148dc10fd95cd8c))
* release main ([2a4e9fa](https://github.com/zuohuadong/supacloud/commit/2a4e9fa0c8dd368baf844420e5b216ebbdb87828))
* release main ([7abf76d](https://github.com/zuohuadong/supacloud/commit/7abf76db1f7d0214b96ecc486ab272dd37540f64))
* release main ([6f4c17f](https://github.com/zuohuadong/supacloud/commit/6f4c17ffaa68f5ddee7b2bc31513819c2e0770e8))
* release main ([fd3c559](https://github.com/zuohuadong/supacloud/commit/fd3c559ae272d672e8b3dca2835d76604307620e))
* release main ([6e07685](https://github.com/zuohuadong/supacloud/commit/6e076851178b577aea3651a1b0c78c19f1238a4b))
* release main ([e0317fa](https://github.com/zuohuadong/supacloud/commit/e0317fa71adab2925153c8b7a8460ccf3c21d126))
* release main ([f75e8cd](https://github.com/zuohuadong/supacloud/commit/f75e8cd02814d439a583ee30a5c64005b00eb04a))
* release main ([c36b94e](https://github.com/zuohuadong/supacloud/commit/c36b94e213199b32cfb1d1ce0bb97ad579512b81))
* release main ([e7e6560](https://github.com/zuohuadong/supacloud/commit/e7e6560517e13baf3f72f5553bdb784c1b561d2e))
* release main ([42ac39f](https://github.com/zuohuadong/supacloud/commit/42ac39f6d77a49f88755a3b7fe70f4dd236d5312))
* release main ([fa8b990](https://github.com/zuohuadong/supacloud/commit/fa8b990a9fb44ce6784c07f7d5ef4bccff103952))
* release main ([a0c1c3e](https://github.com/zuohuadong/supacloud/commit/a0c1c3e6d098ac1e789b5495faa1b91faae238c0))
* release main ([44cace4](https://github.com/zuohuadong/supacloud/commit/44cace4ff79f412dab23780e0d155a8ff46d2b3d))
* release main ([9c4b4ab](https://github.com/zuohuadong/supacloud/commit/9c4b4ab4e0776bc6f0929d2a2b1d008c7b3a4701))
* release main ([94f669a](https://github.com/zuohuadong/supacloud/commit/94f669a68c88b2ef6c09e53e5812a36e82ffdf20))
* release main ([414f002](https://github.com/zuohuadong/supacloud/commit/414f002e22078d49e1592f9fb44647de46ab089b))
* release main ([4e741f1](https://github.com/zuohuadong/supacloud/commit/4e741f121110071caa876b0c3e205315b423b590))
* release main ([b783711](https://github.com/zuohuadong/supacloud/commit/b783711ebf1aff4e3d244d5f67f126a461949db9))
* release main ([68c8362](https://github.com/zuohuadong/supacloud/commit/68c83624cba53efd1e2b1338304288336a86f98b))
* release main ([02bad3c](https://github.com/zuohuadong/supacloud/commit/02bad3cf78b8e763fff61e5ca9345c48d7d746ea))
* release main ([bd2f9f2](https://github.com/zuohuadong/supacloud/commit/bd2f9f23ad48ee91201f7224cab79c1a7d36e6ec))
* release main ([14a6849](https://github.com/zuohuadong/supacloud/commit/14a68493a489d60e9cab28c6e4210926ba6e8943))
* release main ([aa0230b](https://github.com/zuohuadong/supacloud/commit/aa0230b870da4e65e26a854e8be1afe4c17575d8))
* release main ([1fd53b8](https://github.com/zuohuadong/supacloud/commit/1fd53b807849285d80b0467ba7a1f9df14ad2c81))
* release main ([9c6863e](https://github.com/zuohuadong/supacloud/commit/9c6863ed9cd1ec9b09c959da28083808e200ddfa))
* release main ([d6657ff](https://github.com/zuohuadong/supacloud/commit/d6657ff2d0f34f7d80fc27a076b203b9d4a4e2bb))
* release main ([ccee104](https://github.com/zuohuadong/supacloud/commit/ccee1046abe95587000d3fb3d8a955acb143ee6d))
* release main ([510d73c](https://github.com/zuohuadong/supacloud/commit/510d73c6b77e815e1210a7a2bdcd999f5f80226e))
* release main ([5876a87](https://github.com/zuohuadong/supacloud/commit/5876a87aa04c79d8a23d73e39b9cec108963cae1))
* release main ([010fefe](https://github.com/zuohuadong/supacloud/commit/010fefe044a1165c16591e10e74613898c5a96de))
* release main ([cc6432a](https://github.com/zuohuadong/supacloud/commit/cc6432aa987f17b011e357584816945cf80ec533))
* release main ([fef7214](https://github.com/zuohuadong/supacloud/commit/fef7214018950c6294e9ede6bc03e9c1cb4494b1))
* release main ([d1cfc6f](https://github.com/zuohuadong/supacloud/commit/d1cfc6f16d702e9e906ccdc839566da2433fa0e6))
* release main ([0848af3](https://github.com/zuohuadong/supacloud/commit/0848af33b2bbc432058e4fc5711824c31bdb6de6))
* release main ([d179e78](https://github.com/zuohuadong/supacloud/commit/d179e786a33f011b3412191b6daadc33a1dc977f))
* release main ([b9cd6f1](https://github.com/zuohuadong/supacloud/commit/b9cd6f102248cd2f19887729f3008f9047b1e07a))
* release main ([dabed32](https://github.com/zuohuadong/supacloud/commit/dabed32838d354cc3f7372d3e09680f5eb21c4fa))
* release main ([e17f4ba](https://github.com/zuohuadong/supacloud/commit/e17f4bafbbe36ccfee36a1674b4cb604979753d9))
* release main ([79c3047](https://github.com/zuohuadong/supacloud/commit/79c304776239076e9506bd4212bdca0a14eaf023))
* release main ([92a9181](https://github.com/zuohuadong/supacloud/commit/92a9181ff9fdd1f8ba59d2712dac70843a6b04ef))
* release main ([b804fb4](https://github.com/zuohuadong/supacloud/commit/b804fb455a06c41f226134e00478cf4f476a35cf))
* release main ([dd285e7](https://github.com/zuohuadong/supacloud/commit/dd285e7de03ba5463c0a44d46435e17c2b47a47c))
* release main ([ba4aeb4](https://github.com/zuohuadong/supacloud/commit/ba4aeb4180cbcb14fd17fff46ff23f563f133c22))
* release main ([e6d169c](https://github.com/zuohuadong/supacloud/commit/e6d169c794c4332371fcf13b52af8cdeedb89d32))
* release main ([5143971](https://github.com/zuohuadong/supacloud/commit/5143971cdebf58c70a196d6f8a0ebb6d188a6b76))
* release main ([f1e303c](https://github.com/zuohuadong/supacloud/commit/f1e303ca003424f1e08fd96c7a5f498bb43d8b01))
* release main ([bebe2c4](https://github.com/zuohuadong/supacloud/commit/bebe2c436ea9935302b5f4fe5ddffc98b51c04d6))
* release main ([3d2dc9e](https://github.com/zuohuadong/supacloud/commit/3d2dc9e68388fc6255ecfa90af363f1a4feaa4d1))
* release main ([c597a22](https://github.com/zuohuadong/supacloud/commit/c597a22d2b36a0e0b327ab77456bde81dbb29525))
* release main ([4c02b71](https://github.com/zuohuadong/supacloud/commit/4c02b7122fc26d4a43cb45576621b94e9073addc))
* release main ([cf795eb](https://github.com/zuohuadong/supacloud/commit/cf795eb4acc0de5e947c23cafe22ab93fe06ed0d))
* release main ([bb8f23a](https://github.com/zuohuadong/supacloud/commit/bb8f23ac5782372a25b48be0c7fa2b7ca92f5f09))
* release main ([4cf3521](https://github.com/zuohuadong/supacloud/commit/4cf35216f83343ce03a46433e5c9894f685f7b53))
* release main ([52434f1](https://github.com/zuohuadong/supacloud/commit/52434f17867c510aed91e0d2e8dbada57a7243b7))
* release main ([368c5d4](https://github.com/zuohuadong/supacloud/commit/368c5d4475f0e3d333b453fead2f350effb10e34))
* release main ([d79a138](https://github.com/zuohuadong/supacloud/commit/d79a1381e52e8231f8b0eeec9efc403e7ade68ce))
* release main ([939c0a4](https://github.com/zuohuadong/supacloud/commit/939c0a44d8d828831cc3b9da26f0d4a538536b72))
* release main ([1433283](https://github.com/zuohuadong/supacloud/commit/143328300650aa4eb7036db536cffb6a8cdea675))
* release main ([e761103](https://github.com/zuohuadong/supacloud/commit/e761103b02817ba0f741bede271777b0a067bb2f))
* release main ([58b455a](https://github.com/zuohuadong/supacloud/commit/58b455a45ffa22c638ec2c1aa59292096b0014cb))
* release main ([7180516](https://github.com/zuohuadong/supacloud/commit/71805164f96869842f27919373521d88f5a4a341))
* release main ([e199522](https://github.com/zuohuadong/supacloud/commit/e1995227f2d8d1ce9c57cd708661f4001d303a4a))
* release main ([ef1acf8](https://github.com/zuohuadong/supacloud/commit/ef1acf81f8b7ad9f6d2119466f2a20c8d23683b9))
* release main ([6ffcc26](https://github.com/zuohuadong/supacloud/commit/6ffcc263227e7c4cb4ff6a7ce0d1812d0b45f053))
* release main ([4fc66bc](https://github.com/zuohuadong/supacloud/commit/4fc66bc3f66873411eb8f0cdea6d8e8fc3caccc3))
* release main ([80f9e49](https://github.com/zuohuadong/supacloud/commit/80f9e49271bf9a67d57f165baab37230a52c21dc))
* release main ([18b53e1](https://github.com/zuohuadong/supacloud/commit/18b53e191a034ed65ce0dda04e392a1906562818))
* release main ([4f6cbf8](https://github.com/zuohuadong/supacloud/commit/4f6cbf8fd0566ac4fb26e1b0c399985b629f8349))
* release main ([4f20220](https://github.com/zuohuadong/supacloud/commit/4f202208b8a85fea42d64da4e54ee52ae61d4aa3))
* release main ([77cbf82](https://github.com/zuohuadong/supacloud/commit/77cbf824d2120f59af592ce44300f587c2657913))
* release main ([03a4bfa](https://github.com/zuohuadong/supacloud/commit/03a4bfa21a066aa0ce52b1c14e4cf5daa7f3057d))
* release main ([d2757c8](https://github.com/zuohuadong/supacloud/commit/d2757c800d0f8116bd484e307adf8390e2aba9da))
* release main ([eb82b4d](https://github.com/zuohuadong/supacloud/commit/eb82b4dc38dc4e00401a259030b007ce3d986272))
* release main ([1fd1134](https://github.com/zuohuadong/supacloud/commit/1fd113415fee2641a5eb40a3474fede22fd4d950))
* release main ([d8f8a46](https://github.com/zuohuadong/supacloud/commit/d8f8a46f5b0dd90eeea7a6d593d1b106a71ed4a6))
* release main ([34e53e4](https://github.com/zuohuadong/supacloud/commit/34e53e408e15779759d33eaf8e91b9753eec5b1f))
* release main ([f533d2c](https://github.com/zuohuadong/supacloud/commit/f533d2cb3b93e5143c8066f671d7413ab97fedae))
* release main ([647e652](https://github.com/zuohuadong/supacloud/commit/647e6524e435d72c08f64723783da224498507b8))
* release main ([f5d59fe](https://github.com/zuohuadong/supacloud/commit/f5d59fe86049a71a7010627756ec41037ebeaca6))
* release main ([549c0fd](https://github.com/zuohuadong/supacloud/commit/549c0fd4df7bb2ed1d8aa4e25dfda17e3f093cf9))
* release main ([79c9288](https://github.com/zuohuadong/supacloud/commit/79c92889c99db9d8bcada29e8d521050a7dc4f93))
* release main ([2162160](https://github.com/zuohuadong/supacloud/commit/2162160dc41f8e1a4961ec44e1528ce52626dc74))
* release main ([09c74f1](https://github.com/zuohuadong/supacloud/commit/09c74f1f76e977664c3668d65b513a3d0088d15d))
* release main ([11c5eb1](https://github.com/zuohuadong/supacloud/commit/11c5eb1f6f488c3a3ef02ca531e3556ba635ed17))
* release main ([d0c6b59](https://github.com/zuohuadong/supacloud/commit/d0c6b59815aa11ae90b15ec79af3b3e3bfadbdd4))
* release main ([#106](https://github.com/zuohuadong/supacloud/issues/106)) ([3d3945a](https://github.com/zuohuadong/supacloud/commit/3d3945a651707663000bf743a06d214bc9547321))
* release main ([#109](https://github.com/zuohuadong/supacloud/issues/109)) ([07f65c2](https://github.com/zuohuadong/supacloud/commit/07f65c228db7d7fd755f190bbd514e7fb8db8498))
* release main ([#111](https://github.com/zuohuadong/supacloud/issues/111)) ([1d4e010](https://github.com/zuohuadong/supacloud/commit/1d4e010dc83a4fba32b07e9f4541f441f97e2df6))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([3c98a4c](https://github.com/zuohuadong/supacloud/commit/3c98a4c9353f5d53ad1517e4e56a779cece4aded))
* release main ([#114](https://github.com/zuohuadong/supacloud/issues/114)) ([02b89e6](https://github.com/zuohuadong/supacloud/commit/02b89e6d9d1ff7ac85148342415d3f6ae9277fd8))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([6e10ff2](https://github.com/zuohuadong/supacloud/commit/6e10ff2d2c15077b2cdf87c161f5285e4d1240c2))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([2e4376a](https://github.com/zuohuadong/supacloud/commit/2e4376a43affe224eb83c3d2c0f7761eb5fb204a))
* **release:** bump management-api to 0.8.0 ([2376ddf](https://github.com/zuohuadong/supacloud/commit/2376ddf04572719528d74bd9205679706ce25b5c))
* **release:** bump unified versions by 0.0.1 ([c3311e7](https://github.com/zuohuadong/supacloud/commit/c3311e7815127514b37da9006651580296f8b6b2))
* **release:** bump version to 0.7.5 ([e065e8e](https://github.com/zuohuadong/supacloud/commit/e065e8e1d7c25cf8e1ed2c55e38acf8d3eef9a9b))
* **release:** bump version to 0.7.6 ([ab32dc5](https://github.com/zuohuadong/supacloud/commit/ab32dc535d036d96a731a1c40211e95a5544f93d))
* **release:** bump version to 0.7.7 ([005911c](https://github.com/zuohuadong/supacloud/commit/005911c198f3c89f405ce608e30e7401510c74d5))
* **release:** bump version to 0.7.8 ([274bc43](https://github.com/zuohuadong/supacloud/commit/274bc438121d41125ee9f8a5679f041195830233))
* remove obsolete debug artifacts ([b090cf9](https://github.com/zuohuadong/supacloud/commit/b090cf9c5ee74d37c4221e8a9a019b86a88d4447))
* setup release-please for automated versioning and update svadmin dependencies ([ff8b5b3](https://github.com/zuohuadong/supacloud/commit/ff8b5b337c7aa6aece97c1ed626d692df91a1494))
* **ts:** finish TypeScript 6 typecheck migration ([1226a03](https://github.com/zuohuadong/supacloud/commit/1226a03dc40909a2e5dc7e2fb90a3aee4daad855))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([67b5bb8](https://github.com/zuohuadong/supacloud/commit/67b5bb87286c8f5ce97399f99db6d4fb174b44f0))

## [0.17.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.16.0...management-api-v0.17.0) (2026-05-15)


### Features

* add project OAuth/OIDC migration ([0315760](https://github.com/zuohuadong/supacloud/commit/0315760c7864b17dd0433a0f9b918be8a64931cd))
* add queue client api ([b07be9c](https://github.com/zuohuadong/supacloud/commit/b07be9cf0b8f74d8fa3291ee7b563da88a6f46f7))
* **auth:** add Webhooks, SSO/SAML, and MFA management APIs for Studio parity ([ab2f877](https://github.com/zuohuadong/supacloud/commit/ab2f8778800a93a4fef14dc00caace2370a09787))
* **background:** make async routing server-driven ([11851ad](https://github.com/zuohuadong/supacloud/commit/11851adb6682a2f86cbca7e6d506e059184c9b7b))
* **cli:** add postgres config, pooler, network-restrictions, and storage policies endpoints ([af93af2](https://github.com/zuohuadong/supacloud/commit/af93af226f204dfc30ac1aba2aba4cb755f07b1c))
* **core:** harden realtime scale limits, dynamic PK resolution, and log retrieval ([f3c17f5](https://github.com/zuohuadong/supacloud/commit/f3c17f5990d408f0ac90b91f401492e72e4f3ad8))
* **core:** integrate official walrus architecture to realtime schema ([8547f36](https://github.com/zuohuadong/supacloud/commit/8547f364fb565417d771c95cd980da28637282b2))
* **core:** Native Supabase compatibility fixes for Realtime, Storage RLS, and Edge Functions ([fd83e88](https://github.com/zuohuadong/supacloud/commit/fd83e88a67ec1736c1066707a7a2d3b9692a0f4b))
* **edge-functions:** implement per-function verify_jwt configuration ([adf6746](https://github.com/zuohuadong/supacloud/commit/adf67468b4ccb225aaf3dc50e0fd0bf2f10cb304))
* **edge-runtime:** natively expose core SUPABASE_* variables to Deno function sandbox ([d5fb3ee](https://github.com/zuohuadong/supacloud/commit/d5fb3eefcd3ca247bac00fa345432b5b4fa676b3))
* **extensions:** expand auto-install whitelist with pg_cron, pgvector, postgis, pgaudit ([6733932](https://github.com/zuohuadong/supacloud/commit/6733932985499d4b5b84edf6665e143ea18b1f21))
* **gateway:** manage certificates through Kong ([49c1426](https://github.com/zuohuadong/supacloud/commit/49c1426c576ad2364c965f9d81d54d586b556905))
* improve database sql cli workflows ([d2faf45](https://github.com/zuohuadong/supacloud/commit/d2faf45cf2f962169a28798fb8b626f0e68f6835))
* **management-api:** abstract realtime tenant routing and config fallbacks for sdk parity ([408ad4c](https://github.com/zuohuadong/supacloud/commit/408ad4cd5e5757e7d72c86e2a6bbc2fc2c2ac9d6))
* **management-api:** add Swagger detail annotations to all 121 route handlers ([5cb9d8f](https://github.com/zuohuadong/supacloud/commit/5cb9d8ff44992c1cc49be9df8cc4ac118556e7e5))
* **management-api:** add tenant-scoped custom path rate limiting via Kong ([1747c46](https://github.com/zuohuadong/supacloud/commit/1747c46bbb3b9efc949b6550ea67733a6b88acea))
* **management-api:** add web console tasks tracking & custom rate limits UI ([366416c](https://github.com/zuohuadong/supacloud/commit/366416c9ed370812a26af7a9b4fc1ccac65c38d1))
* **management-api:** implement Postgres LISTEN/NOTIFY queue worker for AI & MQTT events ([fbaca0e](https://github.com/zuohuadong/supacloud/commit/fbaca0e83d071ba6e5f08e4d063e295513a90531))
* **management-api:** implement S3 fetch adapter and improve shared CI database routing ([95bf226](https://github.com/zuohuadong/supacloud/commit/95bf2262e6324099cb8de2ebb0c0c9bb338b9de5))
* **management-api:** use async getProjectRef and update edge runtime config to use external config.ts bindings ([c563e4b](https://github.com/zuohuadong/supacloud/commit/c563e4bbe4aa18bd0ba4572ba2000df388b14f24))
* **mcp:** expose edge function logs and update tools documentation ([a2b6b0f](https://github.com/zuohuadong/supacloud/commit/a2b6b0fb9bb2703eefca94607cbf8e8e32ab34dd))
* optimize tenant runtime lifecycle ([76c26ef](https://github.com/zuohuadong/supacloud/commit/76c26efab0bc47a9509b46bc592b7f7be2b81c88))
* **platform:** massive stabilization update across edge-runtime, mcp, routing, and sdk-proxy compatibility ([bcb15e1](https://github.com/zuohuadong/supacloud/commit/bcb15e17cb0da13e1ba930999d777b2457e56d5d))
* **proxy:** align management API and realtime service with official Supabase parity ([17a2138](https://github.com/zuohuadong/supacloud/commit/17a213891aae4f8126fedbdff78549dbcbf473b0))
* **realtime:** enrich LISTEN/NOTIFY triggers with full OLD/NEW records and auto-attach DDL event trigger ([5286266](https://github.com/zuohuadong/supacloud/commit/52862667d20b77b4c2377c16e43a0247b373bc8f))
* **realtime:** replace docker realtime dependency with native SupaCloud Elysia implementation ([2e172e3](https://github.com/zuohuadong/supacloud/commit/2e172e33b77228f3a04da9d8d121fd66a37dc5ad))
* **schema:** add Postrust pre-request context + supabase_migrations schema for CLI compatibility ([87db63f](https://github.com/zuohuadong/supacloud/commit/87db63f346702cf50c1bf852fce897d6ac618c14))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))
* **self-host:** add PG18 compose stack and refresh tenant env ([bfe84bd](https://github.com/zuohuadong/supacloud/commit/bfe84bd12f689150f3978001c7cc8aafd24b51b1))
* **static:** add multi-core cluster mode via SO_REUSEPORT ([581e443](https://github.com/zuohuadong/supacloud/commit/581e443b30b9be69296b93fdd9cd78b45c328d56))
* **static:** implement HTTP 206 Range requests and graceful shutdown ([8febf67](https://github.com/zuohuadong/supacloud/commit/8febf67ebb60351af17ee2921661de7d1b5e3180))
* **studio:** real TypeScript type generation and pg_stat usage metrics ([01f3ab8](https://github.com/zuohuadong/supacloud/commit/01f3ab8e00a2164636f651e62dfea1e62c80dc97))
* **supacloud:** UI/UX optimization, CORS resolution, and AI agent breadcrumbs ([f780e45](https://github.com/zuohuadong/supacloud/commit/f780e454c735fa81be08c9d122cd69d2907b8338))
* **system:** add realtime CDC prerequisites setup and imaginary proxy enhancements ([0ba08ba](https://github.com/zuohuadong/supacloud/commit/0ba08ba5c0381bef0151871eabe6e2822e117909))
* **tasks:** deploy background task and message queue features to servers ([dc85b34](https://github.com/zuohuadong/supacloud/commit/dc85b340db81f0866195b51d1aaeb81731b0824a))
* updates and fixes based on recent local changes ([fe495ba](https://github.com/zuohuadong/supacloud/commit/fe495baf4c7be6b469eb245a8c2bc62503f09a8e))
* **web-console:** integrate realtime health, custom domains and oauth panels ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))


### Bug Fixes

* add function invoke route, repair stale projects, web-console deployment ([3ed37ee](https://github.com/zuohuadong/supacloud/commit/3ed37ee7825fa060ca9ac11dab9ada16b923ddb8))
* add global error handlers to prevent silent crashes and log fatal errors ([b008860](https://github.com/zuohuadong/supacloud/commit/b008860f1b4a52806edc85634ce7b0e113a4e207))
* align vanity-subdomains endpoint to OpenAPI spec and drop @aws-sdk/client-s3 ([cd80ff7](https://github.com/zuohuadong/supacloud/commit/cd80ff744b39b799c115e7b6ba4fb94a1efecc9f))
* allow supacloud async cors headers ([332c605](https://github.com/zuohuadong/supacloud/commit/332c605c41e77e4ca942a6f4ed63d428c6866a02))
* auth middleware response format mismatch with route schemas ([#107](https://github.com/zuohuadong/supacloud/issues/107)) ([a93ee54](https://github.com/zuohuadong/supacloud/commit/a93ee5419f82f29fbe33c30aa459aa90d11290f4))
* **auth,infra:** 401 pre-flight and all-in-one local docker ([bc0a047](https://github.com/zuohuadong/supacloud/commit/bc0a0473cc7c580750a0af717502f15a01039a8f))
* **auth:** accept project service role on management routes ([ea0af53](https://github.com/zuohuadong/supacloud/commit/ea0af53996947ca9656b215550899036f69f25ac))
* **auth:** forward pagination and search params to GoTrue for admin list users route ([fb9347f](https://github.com/zuohuadong/supacloud/commit/fb9347f831c408bcb4ad5a1fb805629e2c64a9fc))
* **auth:** respect mailer_autoconfirm setting when global SMTP is configured ([41e3746](https://github.com/zuohuadong/supacloud/commit/41e3746bf4458db28236143c850f935af993e4fe))
* **auth:** restore empty string fallback for OpenAPI enum compliance ([1186f17](https://github.com/zuohuadong/supacloud/commit/1186f176e815296148c51e341c5e0feffee0b0ee))
* **ci:** align test schema with official supabase-js migrations for 100% SDK compatibility ([d6e1307](https://github.com/zuohuadong/supacloud/commit/d6e1307dfa16056a51b768ea087adc3aa207e99e))
* **ci:** fix E2E tests db insertion returning undefined and fix missing jwtSecret in CI tests ([f4c3cc1](https://github.com/zuohuadong/supacloud/commit/f4c3cc1912946749da3b4f38a9107854f98d79d0))
* **ci:** fix EdgeRuntime 9000 port collision with Minio and prevent Project creation edge crashes ([51194e1](https://github.com/zuohuadong/supacloud/commit/51194e1a2f4aecda4b352bc34c1814ad60421a91))
* **ci:** make official SDK compliance non-blocking tracking metric ([0320660](https://github.com/zuohuadong/supacloud/commit/03206603cbbfb5127cf7fafb4604998e46976ee6))
* **ci:** normalize release changelog headings ([a446d69](https://github.com/zuohuadong/supacloud/commit/a446d692c12257753da8603617c3313982a56f87))
* **ci:** provide websocket for sdk compliance ([776686a](https://github.com/zuohuadong/supacloud/commit/776686ace6de9bcb86c874428010cefcc5811e58))
* **ci:** remove sql.end() from mid-pipeline compliance scripts to prevent connection poisoning ([966372d](https://github.com/zuohuadong/supacloud/commit/966372de5358c1e8ed3df1e3d91c11fa0eb07d25))
* **ci:** repair release asset upload ([b0e0025](https://github.com/zuohuadong/supacloud/commit/b0e00255b0936a44beede10e6f0defb972f5610d))
* **ci:** repair unit test syntax and SDK parity monorepo compatibility ([fa85911](https://github.com/zuohuadong/supacloud/commit/fa85911a018443eb9ed37678836147cc9737d90b))
* **ci:** resolve EdgeRuntime port collision and API schema validation errors in integration tests ([76e0844](https://github.com/zuohuadong/supacloud/commit/76e084432a2db3991baa27a67c042f87cfebcf86))
* **ci:** resolve FK constraint violation in CLI compliance and make all compliance scripts non-blocking ([c31a5bd](https://github.com/zuohuadong/supacloud/commit/c31a5bdafc6c403ed315b0f8f4f413de3ce820e7))
* **ci:** retry official cli bootstrap downloads ([245aa71](https://github.com/zuohuadong/supacloud/commit/245aa71bb58bd2669965373d06fd3a965eae4c27))
* **ci:** rewrite CLI compliance tests to use --db-url for self-hosted mode ([82ce0ff](https://github.com/zuohuadong/supacloud/commit/82ce0ff525c33893318f80a7efd50b509f5835db))
* **ci:** robust environment flag checks and S3 array buffer type coercions ([ba58e07](https://github.com/zuohuadong/supacloud/commit/ba58e077e598e2b3a570bf7c9774cca486afdbe5))
* **ci:** use ascii release notes sections ([fc1e24c](https://github.com/zuohuadong/supacloud/commit/fc1e24cc6e549da308a9d312b918eefbc1e9b418))
* **cli:** push migrations through management API ([300afb4](https://github.com/zuohuadong/supacloud/commit/300afb4a9e56eb15f68da6b1c3b85a0af321689a))
* **cli:** push migrations via management api ([46f6fbc](https://github.com/zuohuadong/supacloud/commit/46f6fbccea1e7188b0faa2dc6d1cb9c8af1f49d0))
* **compat:** complete Supabase parity hardening for DB extensions, Signed URLs and API tests ([6a75497](https://github.com/zuohuadong/supacloud/commit/6a7549705d1e187113edae1ec274666dac41df04))
* **compatibility:** address P0, P1, and P2 compatibility issues ([fd7133b](https://github.com/zuohuadong/supacloud/commit/fd7133bb1dae7e9edf156ddc8880e982bc2890c8))
* **compatibility:** address realtime array ids, ws cleanup, and schema dependencies ([8b31d1b](https://github.com/zuohuadong/supacloud/commit/8b31d1b596abdd910bb81853754ddd80f96e54d6))
* **compat:** make database schema loading idempotent, sync runtime roles, and move upload state to postgres ([08c792b](https://github.com/zuohuadong/supacloud/commit/08c792bd626d4468760419ce8734fabdc100a887))
* **compat:** make full supabase schema idempotent, enforce RLS on signed uploads, scope db_user grants, and fix health probe ([78309ba](https://github.com/zuohuadong/supacloud/commit/78309ba02cf8f6a59365e689745f1de82b73f24b))
* **compat:** replace Deno.env.get with bun-native Bun.env[] in edge function templates ([acc3f7f](https://github.com/zuohuadong/supacloud/commit/acc3f7f90dce5f475d6fb573d288c3f78abfbd8c))
* **compat:** replace postgres driver with native bun:sql for edge auth closures ([77c863d](https://github.com/zuohuadong/supacloud/commit/77c863df59e2824574addb25f6ac49470bcb5d2e))
* **compat:** resolve deep semantic deviations spanning Realtime, Auth, and Storage ([d4af677](https://github.com/zuohuadong/supacloud/commit/d4af677eae723cc56f68ed61523143113397993b))
* **compat:** resolve Remaining P0 SDK mismatches for Storage response formats ([37710c2](https://github.com/zuohuadong/supacloud/commit/37710c29b2c92ce1350cae679a576b8db195a079))
* **compat:** resolve Remaining P1/P2 Storage and auth issues from Phase 19 audit ([a27dc96](https://github.com/zuohuadong/supacloud/commit/a27dc963f7aa45c4dd835563880ca8b941f15c69))
* **compat:** resolve storage runtime metadata fidelity and explicitly link custom provider physical identities using postgres bindings ([e498ae3](https://github.com/zuohuadong/supacloud/commit/e498ae3746389475533caa7f247a24bcad1020f2))
* **compat:** StorageRLS return truthiness, phantom dry-run objects, schema grants order, and Edge JWT_SECRET injection ([1a0cac8](https://github.com/zuohuadong/supacloud/commit/1a0cac80aee8b8aa67c5b41b00bafadbbdccdfdf))
* **compat:** use bunjs native postgres import for edge functions instead of deno url ([6fc679b](https://github.com/zuohuadong/supacloud/commit/6fc679b75d7924bca9ad6e9bf6f6e61896d188cb))
* **core:** apply full supabase.sql schema during project bootstrap ([130f2f8](https://github.com/zuohuadong/supacloud/commit/130f2f8ce4a3ec020cdc0c09346aff6650675a09))
* **core:** harden infrastructure, sys roles, and pipeline cleanups ([833993e](https://github.com/zuohuadong/supacloud/commit/833993e02573a880e7224cda9a8ab2a6ce2e9754))
* **db:** add migration to enforce ON DELETE CASCADE on project_tasks FK ([6f10f2f](https://github.com/zuohuadong/supacloud/commit/6f10f2fe8cc99435905bd2abdbe8785729705e2d))
* **db:** remove index creation from ddlQuery to avoid execution failure on partial schema ([600b671](https://github.com/zuohuadong/supacloud/commit/600b6718fe4446f708748c1a5f99dff4a9d9694e))
* **db:** use sql.unsafe for sequential DDL execution to prevent prepared statement errors ([05d9304](https://github.com/zuohuadong/supacloud/commit/05d93045b032711f810b8d647ab12daf1d9919db))
* **deps:** remove dredd, upgrade MCP SDK, override hono/path-to-regexp to eliminate 26 audit vulnerabilities ([4ca828b](https://github.com/zuohuadong/supacloud/commit/4ca828b1450ae8d5326c90a1839d73c0b8a4e072))
* **e2e:** fix storage routing, postrust schema reload, and CI gotrue boot crashes ([a2f64b3](https://github.com/zuohuadong/supacloud/commit/a2f64b36ddcd5ce4d99dc4d92d8883f0fbee6b9b))
* **e2e:** force storage to use postgres global database in proxy mode and debug gotrue boot ([35996c6](https://github.com/zuohuadong/supacloud/commit/35996c603c01949fe7bb2890025931adc8b3523c))
* **e2e:** mock task workers and dynamically provision minio bucket in CI via AWS SDK ([97564de](https://github.com/zuohuadong/supacloud/commit/97564def72a65c9b900f43cae7bbff63d289099a))
* **e2e:** resolve 6 CI test failures ([3f42413](https://github.com/zuohuadong/supacloud/commit/3f424134dc3ad0255716501a0886b658c57f5b1e))
* **e2e:** resolve multiple syntax errors, s3 provisioning mock and bucket snapshot error mapping ([8530d3a](https://github.com/zuohuadong/supacloud/commit/8530d3a4c63b93481c95d2efa2cb5b5930a3cb21))
* **e2e:** stabilize CI pipeline by bypassing realtime provision and natively bootstrapping storage tables ([530cf98](https://github.com/zuohuadong/supacloud/commit/530cf9880ba8b2c9e1245924a8424eb19865c86f))
* **e2e:** switch ci postgres connection to supabase_admin to bypass auth namespace permission denied ([09d6049](https://github.com/zuohuadong/supacloud/commit/09d6049b638f48d2c336e0e6db9ebf74ae02250a))
* **edge-runtime:** avoid double-managed runtime restarts ([bc6b664](https://github.com/zuohuadong/supacloud/commit/bc6b6646903ef2bd48038b7a8a1a968ec4c3b503))
* **edge-runtime:** bypass verifyJwt for CORS preflight OPTIONS requests to prevent 401 errors ([ea26fe0](https://github.com/zuohuadong/supacloud/commit/ea26fe0344e083cac90b8c9c9354178537053552))
* **edge-runtime:** inject Bun function env ([66b7266](https://github.com/zuohuadong/supacloud/commit/66b7266344177b96abcd7452fe5fa31195a922d6))
* **edge-runtime:** keep embedded child restarting ([3fd8e72](https://github.com/zuohuadong/supacloud/commit/3fd8e7216b61a5dbbaf4ee61d537990d93e9ed94))
* **edge-runtime:** preserve env for waitUntil tasks ([f5ab3a4](https://github.com/zuohuadong/supacloud/commit/f5ab3a42a382ee77460fca569df9527b68da2b3e))
* **edge-runtime:** preserve env for waitUntil tasks ([cba4f62](https://github.com/zuohuadong/supacloud/commit/cba4f62a50cdda1b33e8a3cdc2bbab09889f7549))
* **edge-runtime:** sync manager port to 9000 to match Kong gateway routes ([ef1771f](https://github.com/zuohuadong/supacloud/commit/ef1771f275cf308503b5804c3a4c150a25413e89))
* explicit @sinclair/typebox dependency to prevent elysia/edge-runtime crash during CI e2e tests proxy boot ([a4e4833](https://github.com/zuohuadong/supacloud/commit/a4e48334eff5692af16e51b4554c4753dbd550ee))
* extend rest proxy timeout ([e723950](https://github.com/zuohuadong/supacloud/commit/e723950689579f4397729dc0f129d87798f7b69b))
* **functions:** harden runtime routing and diagnostics ([7184c84](https://github.com/zuohuadong/supacloud/commit/7184c84d3c1ada76184cec0873398cbff2d30344))
* **gateway:** allow x-upsert and Cache-Control headers in CORS to support native Supabase SDK storage uploads ([ee5d92d](https://github.com/zuohuadong/supacloud/commit/ee5d92db1aff6aeed65e7c43bcf5edb53b54d9d0))
* **gateway:** include hosted frontend origins in cors ([0e5febb](https://github.com/zuohuadong/supacloud/commit/0e5febb71a471e89a01eba5c2e9ead92f20ce034))
* **gateway:** increase default Kong timeouts to 500s for AI/OCR inference ([421bcb5](https://github.com/zuohuadong/supacloud/commit/421bcb5e238b8313d782b0cc6a84d5af7f241292))
* **gateway:** preserve functions proxy path prefix ([ea21232](https://github.com/zuohuadong/supacloud/commit/ea212329290c99678900c1ffcec05d856f92e4ac))
* **gateway:** resolve edge runtime startup loops and enhance auth proxy routing stability ([51e516d](https://github.com/zuohuadong/supacloud/commit/51e516d422dcf3c467630b99ef178f105398cd8c))
* harden management API edge cases ([416e210](https://github.com/zuohuadong/supacloud/commit/416e21083e39accd30c94f6c6a6ffdb743305cff))
* harden realtime tasks and data-plane boundaries ([f396257](https://github.com/zuohuadong/supacloud/commit/f396257e4c442d7cfb581824b15080bf6dfe64bf))
* improve one-click install robustness, add function invoke route, repair stale projects ([cabc22f](https://github.com/zuohuadong/supacloud/commit/cabc22fe416ccd2e7555cc7ef67aa25fd1248f87))
* **installer:** align pigsty supabase install path ([aa34fe3](https://github.com/zuohuadong/supacloud/commit/aa34fe364290383e77d0f62cf24a448514a7fc29))
* **installer:** derive studio domain from API host ([00a0008](https://github.com/zuohuadong/supacloud/commit/00a0008b4cd492afa27f92ec05dfb9977c92a57e))
* **install:** skip legacy supabase compose stack ([d09d0b0](https://github.com/zuohuadong/supacloud/commit/d09d0b0654e204c74418ae97a8f360aaedc912c6))
* make production upgrades binary-first ([7fd392b](https://github.com/zuohuadong/supacloud/commit/7fd392be1760b41ef7a103dd76c411032202e8d9))
* **management-api:** accept serialized routing config ([f891925](https://github.com/zuohuadong/supacloud/commit/f891925dbf1f42581d8e6e13bae6fc3bf936a467))
* **management-api:** add anon rls policies and realtime schema db grants for sdk tests ([4a872bb](https://github.com/zuohuadong/supacloud/commit/4a872bb8a3f306bd0b4d86c63ac1b80601eb7e1b))
* **management-api:** add missing realtime rls policies to official sdk test suite setup ([8f80aaa](https://github.com/zuohuadong/supacloud/commit/8f80aaa83db79b52759d539d138cfd9abd04efd1))
* **management-api:** allow public storage reads on custom domains ([2dba2db](https://github.com/zuohuadong/supacloud/commit/2dba2db3f7cbcffdf7e1b554fd598d702ae09dce))
* **management-api:** comply with rfc 1123 hostname rules and aws s3 specs ([6000406](https://github.com/zuohuadong/supacloud/commit/6000406a2094b0c3361e60999ee5aaa249a98c43))
* **management-api:** correct proxy ws route to match phoenix websocket mount point exactly ([4c64f27](https://github.com/zuohuadong/supacloud/commit/4c64f276ea3256cf5042679aa77450568286921e))
* **management-api:** default to port 9090 ([b0f5db7](https://github.com/zuohuadong/supacloud/commit/b0f5db7a508ae48f3231b69b93ac13b055ea1cc7))
* **management-api:** encrypt background task credentials ([478fc0e](https://github.com/zuohuadong/supacloud/commit/478fc0e79a19173b14c5f62c0497508f171ccc52))
* **management-api:** enforce Swagger route coverage ([44e7d4b](https://github.com/zuohuadong/supacloud/commit/44e7d4b369c78b82d65fdccc7e5e34c0deaa14a2))
* **management-api:** expose unmasked runtime env internally ([11f58e6](https://github.com/zuohuadong/supacloud/commit/11f58e6727b093d40bc36a000472fe3fb83439c0))
* **management-api:** grant auth roles tenant database access ([f748812](https://github.com/zuohuadong/supacloud/commit/f7488120403e2e33b48048cb00dd2c6b25453ce5))
* **management-api:** grant postrust authenticator database access ([23beb27](https://github.com/zuohuadong/supacloud/commit/23beb278832b298cae3872298f40d6f1a44b2d0d))
* **management-api:** harden project queue reliability ([d0816c9](https://github.com/zuohuadong/supacloud/commit/d0816c9ea5f9f5be6fa1db0154808548b802a3d9))
* **management-api:** harden sdk proxy unit test isolation ([688fb20](https://github.com/zuohuadong/supacloud/commit/688fb201767e2f1b540f99ad3855a525b9d77d16))
* **management-api:** harden storage and background contracts ([fe246b6](https://github.com/zuohuadong/supacloud/commit/fe246b6a1897166ac756275c164cf59f7474f5f5))
* **management-api:** harden storage list metadata parsing ([69ed6f2](https://github.com/zuohuadong/supacloud/commit/69ed6f2e42c37952615ebc8095e51871720888ee))
* **management-api:** inject internal supabase runtime secrets ([8b8b797](https://github.com/zuohuadong/supacloud/commit/8b8b79728977204bf8ee06e8967cfbf2057ff78c))
* **management-api:** isolate background auth encryption regression ([ca3371e](https://github.com/zuohuadong/supacloud/commit/ca3371e61e1295b4d5887229b3bef1c6a123770f))
* **management-api:** make edge runtime port dynamically configurable from environment ([aabb108](https://github.com/zuohuadong/supacloud/commit/aabb1087b1a27c5b4d863208287d130df5129a45))
* **management-api:** normalize project response timestamps and update functions secrets schema formatting ([fa0ec55](https://github.com/zuohuadong/supacloud/commit/fa0ec553430c684ec00af70b01e785527edbd5c5))
* **management-api:** pin Supabase JS compliance ref ([2c0fd2e](https://github.com/zuohuadong/supacloud/commit/2c0fd2efb8e96aed7cb41ea342f8d887ce7e7ba2))
* **management-api:** reconcile custom domain runtime routes ([2f2d9da](https://github.com/zuohuadong/supacloud/commit/2f2d9dad97479723c392e3b99f854c910e0ac722))
* **management-api:** refine s3 ports and storage adapter error handling ([516d0c8](https://github.com/zuohuadong/supacloud/commit/516d0c805892e5e14d22068093e81006ade95e5e))
* **management-api:** remove malicious sdk parity minio port rewrite and resolve edge-runtime container port collision ([e7b66f1](https://github.com/zuohuadong/supacloud/commit/e7b66f1e2f17d9ef8d88ea7ba76c9ed7e6e2772f))
* **management-api:** resolve functions tenants from custom domains ([9171fbd](https://github.com/zuohuadong/supacloud/commit/9171fbd201234f74c6c15d3547043ad8c5dcbb56))
* **management-api:** revert realtime proxy path to use /socket/websocket to fix HTTP 404 dropping connections ([131c2f2](https://github.com/zuohuadong/supacloud/commit/131c2f26e29733edfdef8904df5f07e117a888ca))
* **management-api:** set duplex on sdk-proxy test requests ([5a3fab4](https://github.com/zuohuadong/supacloud/commit/5a3fab47ec93a35bdf0ef5fcbe3fbb8c843a5dce))
* **management-api:** spoof realtime host header and dump api logs on ci failure ([ce696fc](https://github.com/zuohuadong/supacloud/commit/ce696fc697724d04c55928ebab6bfec3495bc83e))
* **management-api:** stabilize encrypted background task regression ([16be349](https://github.com/zuohuadong/supacloud/commit/16be34947c233b35a395db11bd991d541161f9be))
* **management-api:** strictly align P0/P1 OpenAPI endpoints and refactor Vanity Subdomain schemas ([512ee52](https://github.com/zuohuadong/supacloud/commit/512ee52b79f1c2503d788f787f21d43313e38ab0))
* **management-api:** use aws4fetch for robust s3 operations and fix realtime CDC prereqs timeouts ([9f893f2](https://github.com/zuohuadong/supacloud/commit/9f893f2296a7c69e73ab066ae8079a38c4fb3ed4))
* **management-api:** use native S3 fetch adapter for CI uploads and standardize WS proxy headers ([39a0bdb](https://github.com/zuohuadong/supacloud/commit/39a0bdb3995c8659dca09413f4b27a2a9b1e5a2f))
* **management-api:** use node random uuid in sdk proxy ([77aceea](https://github.com/zuohuadong/supacloud/commit/77aceea8f6fa109818093afe1693b14d3a1b417d))
* materialize juicefs upload streams ([2d3a253](https://github.com/zuohuadong/supacloud/commit/2d3a2538205d8daafeaa4818730e4c2142c9ccde))
* materialize storage upload streams ([49d6819](https://github.com/zuohuadong/supacloud/commit/49d681945882f441a7b65fdf5914ff23a55e003a))
* **openapi:** align ref generation, service health, config responses with official Supabase OpenAPI spec ([6d94ded](https://github.com/zuohuadong/supacloud/commit/6d94dedd37a5f1996983f6d6c60c2129104c3824))
* **openapi:** resolve TS error for custom hostname data property ([b7430fa](https://github.com/zuohuadong/supacloud/commit/b7430fa1a3da4f89b06ec4a76e45d0b2429967fb))
* **openapi:** satisfy strict schema enums and ref length requirements ([ddd6a54](https://github.com/zuohuadong/supacloud/commit/ddd6a54e1b53d33c9d9895b5e008d673639c706d))
* **openapi:** use predefined enums for missing auth config providers instead of empty strings ([eca51ff](https://github.com/zuohuadong/supacloud/commit/eca51ffd0a7dcb705d3a644fb37f24b624cfe688))
* **pigsty:** align 4.3 upgrade with supacloud storage defaults ([7f2a857](https://github.com/zuohuadong/supacloud/commit/7f2a85711292859c5bb1b1d709effbeaea1d781d))
* **postrust:** enable OpenAPI mode, db-pre-request, and single-source config ([9c172b5](https://github.com/zuohuadong/supacloud/commit/9c172b5efdcb6adc288bf7ab4095f1a06d16e482))
* provision_runtime fails on Ubuntu due to Group=nobody and missing auth schema ([#110](https://github.com/zuohuadong/supacloud/issues/110)) ([29faf4f](https://github.com/zuohuadong/supacloud/commit/29faf4fb42c1562ed30897ac9a935fccdb9844cd))
* **proxy:** forward function POST bodies with duplex ([d39d801](https://github.com/zuohuadong/supacloud/commit/d39d8018b6fc4024481d6facc28fdb55866c1166))
* **proxy:** resolve Elysia routing precedence and e2e testing bugs ([f39fdee](https://github.com/zuohuadong/supacloud/commit/f39fdee9cababa10ecc0a4e5375588d5aeed34ca))
* **proxy:** update Elysia wildcard routing for correct SDK REST and Auth passthrough ([0364f5f](https://github.com/zuohuadong/supacloud/commit/0364f5f3b9b628d533589e65f3d20a98ea3306ab))
* publish background tasks for realtime ([ef0a19e](https://github.com/zuohuadong/supacloud/commit/ef0a19e118a0202b598ac170f6e54971d6381519))
* **queue:** keep edge functions on dedicated worker ([63213c3](https://github.com/zuohuadong/supacloud/commit/63213c34a0b5c57761a99d865edf4f20783697d5))
* **queue:** migrate foundation worker to stable pg-listen ([20f5f07](https://github.com/zuohuadong/supacloud/commit/20f5f0703a0da4810248db97b62852f16ae087c2))
* **realtime:** connect tenants with admin database credentials ([2d46d30](https://github.com/zuohuadong/supacloud/commit/2d46d30d33a4ed864cbe6a3d0232447a46e58978))
* **realtime:** correct subscribeTenant arity (TS2554) ([df49c12](https://github.com/zuohuadong/supacloud/commit/df49c12009c10e0c5dbff75eee5d9c01b5332dac))
* **realtime:** proxy websocket traffic via management ws ([599041f](https://github.com/zuohuadong/supacloud/commit/599041fd028c33ba2fabb9734b18c7df887868df))
* **realtime:** reconcile missing tenants and use valid enc key ([7d133f9](https://github.com/zuohuadong/supacloud/commit/7d133f980a45cda46889a3a299248aab1fc1a06e))
* **realtime:** reconcile tenant schema privileges ([11984f4](https://github.com/zuohuadong/supacloud/commit/11984f4911ae95c76290944f1fd34feb900ab1e6))
* **realtime:** resolve websocket protocol encoding, path matching, and presence syncs ([5d3d86b](https://github.com/zuohuadong/supacloud/commit/5d3d86b560e2ca7f3e7ca36b6f8a63fd8d831b14))
* **realtime:** route websocket through root proxy ([9947074](https://github.com/zuohuadong/supacloud/commit/9947074ce2386721821721b221247cc435c370a3))
* **realtime:** route WebSocket to self-seeded tenant realtime-dev via host header ([3b94834](https://github.com/zuohuadong/supacloud/commit/3b94834277365ec8189b9d726e270849033c3b83))
* **realtime:** sign tenant reconcile admin tokens correctly ([9724f1c](https://github.com/zuohuadong/supacloud/commit/9724f1cc0d364984df6ca9ae2b9cdb5a9cc7a040))
* **realtime:** use node crypto for admin JWT signing ([a3da533](https://github.com/zuohuadong/supacloud/commit/a3da53369c4862c5be7b73864ef28a66bbcb9063))
* resolve unit test and automation suite failures due to ci overriding jwt and absent db configurations ([aa0cc9d](https://github.com/zuohuadong/supacloud/commit/aa0cc9d40ac1a78ab98a537dbc18007f7af58c47))
* restore project reprovisions missing resources ([e757d3a](https://github.com/zuohuadong/supacloud/commit/e757d3a18ab31fdb7dc3edaf8eb5ee63585db512))
* **routing:** unify tenant domain and port resolution ([f9da764](https://github.com/zuohuadong/supacloud/commit/f9da764cd348045d8a91df0ff932a34e7d289bdb))
* **runtime:** respect ssl config for tenant urls ([25a4f97](https://github.com/zuohuadong/supacloud/commit/25a4f97761813db374c93aed1c398413b0c6dce7))
* **runtime:** respect ssl config for tenant urls ([8520e5d](https://github.com/zuohuadong/supacloud/commit/8520e5d2661b043efcdd681a2f699c4c72bf5dfd))
* **security:** harden storage and proxy surfaces ([10044a5](https://github.com/zuohuadong/supacloud/commit/10044a5e5cadf023a8893ac07781ea926a97b56f))
* **services:** mock S3 provision and cleanup in CI mode to prevent destructive saga rollbacks ([0364f5f](https://github.com/zuohuadong/supacloud/commit/0364f5f3b9b628d533589e65f3d20a98ea3306ab))
* ship web console with binary upgrades ([373b712](https://github.com/zuohuadong/supacloud/commit/373b7122f3059faacc6fb7d0a93b4788fe83ab54))
* skip missing tenant dbs during realtime reconcile ([c7d9842](https://github.com/zuohuadong/supacloud/commit/c7d9842ab3ebf4e8cb7b37f848099e45f7fa4028))
* stabilize edge runtime under binary upgrades ([613a123](https://github.com/zuohuadong/supacloud/commit/613a1238ca8781871ab272d44eea361532e80175))
* standardize HTTP status codes in API error responses and improve CI health checks ([ffab9d4](https://github.com/zuohuadong/supacloud/commit/ffab9d4c99d58647eeb6366b07ea2fd032d20d3f))
* **static:** replace sirv-cli with Bun-native disk-read static server ([cb70cd8](https://github.com/zuohuadong/supacloud/commit/cb70cd8d1ad47193736b76e0aa931b23b3c4718f))
* **storage:** add s3 compensatory rollbacks on db materialization drops, and align move/copy verifications ([c31f571](https://github.com/zuohuadong/supacloud/commit/c31f571131adf2979611f72079d4f5c3a1c33345))
* **storage:** align listV2 payload schema with supersonic sdk cursor logic, delimit switches, and correct folder signatures ([e165dbd](https://github.com/zuohuadong/supacloud/commit/e165dbdacd83bf259e5c47f7498e859b3aedfdc0))
* **storage:** align sdk outputs, append cache-controls, rewrite native id mappings, format schema json boundaries, handle download dispositions and purge social scale traps ([47718f0](https://github.com/zuohuadong/supacloud/commit/47718f0d88f8c6b19793f90c59c72474b03f6fc4))
* **storage:** align upload Id with official API and fix bucket-not-found status ([9360ca7](https://github.com/zuohuadong/supacloud/commit/9360ca7fddc1a4c7e0883b37ba3656b98c1715e8))
* **storage:** bypass Elysia multipart parser to correctly support supabase-js SDK uploads missing body field names ([8fd351b](https://github.com/zuohuadong/supacloud/commit/8fd351b17dbbdcc64c5d9932975f1454cdae6f32))
* **storage:** correct wechat compilation, enforce move atomicity, validate upload persistence, and align bucket delete constraints ([5258a10](https://github.com/zuohuadong/supacloud/commit/5258a10532cd76abe3d4f6f07691835177ab9b05))
* **storage:** enforce bucket transaction atomicity, query limits, and 23505 constraints ([2a031d8](https://github.com/zuohuadong/supacloud/commit/2a031d868f01bbc6c0452b6a770d775a63d85192))
* **storage:** enforce move & tus assertions, isolate admin overriden buckets, format cdn restrictions and insert database defaults ([6e23522](https://github.com/zuohuadong/supacloud/commit/6e2352226748cf655fbc385228fec7e38c009b08))
* **storage:** enforce move transactional rollbacks, v1 list search binding, v2 delimiter defaults, and 404 project trace handling ([c54063c](https://github.com/zuohuadong/supacloud/commit/c54063c7b1a472e296d18271af5a7544d40a3342))
* **storage:** enforce RLS on existence checks and defer POST/PUT materialization ([0f62fc3](https://github.com/zuohuadong/supacloud/commit/0f62fc3cb57f7d4155856b050e5c43d9aa23b31e))
* **storage:** fix list observability, empty bucket status matching, signed upload checks and delete isolation ([b9f20e1](https://github.com/zuohuadong/supacloud/commit/b9f20e1cc632467286305ac8897ba09c597da873))
* **storage:** implement list-v2 folder collapsing, apply db mimetypes, and track rollback logging ([610c2a1](https://github.com/zuohuadong/supacloud/commit/610c2a1b5b61baacef831c373601215079780d63))
* **storage:** implement missing endpoints and payload compatibility ([2ceb0af](https://github.com/zuohuadong/supacloud/commit/2ceb0af52543cf3f7f9aebe59bb8b08e8a624c9e))
* **storage:** map list timestamps, enforce tus limits, and resolve public bucket overrides ([a74406a](https://github.com/zuohuadong/supacloud/commit/a74406a346db20f5299a7fbb15685e6596fd3be9))
* **storage:** migrate PUT to use custom multipart buffer boundary extractor ([3f2bf22](https://github.com/zuohuadong/supacloud/commit/3f2bf22d493a76b3b8cdf9077ff2fd416dc58421))
* **storage:** resolve 100% JS SDK functional compatibility issues ([c736c87](https://github.com/zuohuadong/supacloud/commit/c736c87736fe3f6ccbff565ccebc700a2b0ea780))
* **storage:** resolve bucket rls coupling, move transactional loops, and list sorting capabilities ([1296bd3](https://github.com/zuohuadong/supacloud/commit/1296bd30e4ba5498d0b9f8946d20265a4a706a44))
* **storage:** resolve upload TOCTOU concurrency and align official RLS error semantics ([a3c774c](https://github.com/zuohuadong/supacloud/commit/a3c774c4638b7acc3f057e760c12593b41e844ca))
* **storage:** sniff raw payload to force multipart parsing even when gateway overrides content-type to image/png ([2f5348e](https://github.com/zuohuadong/supacloud/commit/2f5348e540c04c343bcea54513fd090f15812c03))
* **storage:** store raw seconds in cacheControl metadata (official Supabase format) ([b5a55ee](https://github.com/zuohuadong/supacloud/commit/b5a55ee1c60a893e912d1bf65e73ec8231cc0b21))
* **storage:** stream large uploads through kong ([b06f669](https://github.com/zuohuadong/supacloud/commit/b06f669ed127b95bba7e8b20be27b2886b4f69f9))
* support github proxies for binary upgrades ([2a65cdf](https://github.com/zuohuadong/supacloud/commit/2a65cdf241c3e5389a13437fd280991f81e2ca39))
* **tasks:** allow invoker jwt to read task detail ([67c0cb2](https://github.com/zuohuadong/supacloud/commit/67c0cb29a4fd5688f6a22f447607cb6291f4ac1b))
* **tasks:** avoid malformed array literal issue in unsafe sql binding for ANY() ([a631807](https://github.com/zuohuadong/supacloud/commit/a631807e19b9bd17c3985e2552f0e78e569c9bba))
* **tasks:** patch tenant queue schema compatibility ([7d76a88](https://github.com/zuohuadong/supacloud/commit/7d76a883c278feef1184e6e8a8dc683aac68db56))
* tolerate sdk proxy background auth introspection failures ([b28564c](https://github.com/zuohuadong/supacloud/commit/b28564c92d9d0fca24eecfd920a198d9baa2776b))
* use direct GoTrue port instead of HTTPS API URL to avoid self-signed cert errors ([e531b7c](https://github.com/zuohuadong/supacloud/commit/e531b7ca510537b87b50da2fbcdf43247f44d06d))
* **web-console:** restore settings and task management UI ([c7c1e7d](https://github.com/zuohuadong/supacloud/commit/c7c1e7dacb82b427ec59d84aa5574ab30a524128))


### Elegance & Refactoring

* **api:** standardize error payload schemas across all routes for Stripe parity ([17a8164](https://github.com/zuohuadong/supacloud/commit/17a8164c0f39eaf318b4e8961ec67f0b26f9e32d))
* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([29a71da](https://github.com/zuohuadong/supacloud/commit/29a71da7ddbc326f0b16b7eeb4bb159784e347c7))
* **core:** use resolveDbName and parameterized queries for schema routing and postgres reflection ([177ef72](https://github.com/zuohuadong/supacloud/commit/177ef72275778d091a616f69a836efd87895053e))
* **edge-functions:** migrate version artifacts into internal revisions ([bd475aa](https://github.com/zuohuadong/supacloud/commit/bd475aa89989eea6a94668362b41b7fbee050765))
* **queue:** remove legacy pg-listen implementation ([ca186df](https://github.com/zuohuadong/supacloud/commit/ca186df82178acf6611226645b7d27d038ba6071))
* **realtime:** revert native realtime and restore official docker integration ([861377f](https://github.com/zuohuadong/supacloud/commit/861377f33569c28e637629d59234db22b2936560))
* remove legacy sql result alias ([d9c85e3](https://github.com/zuohuadong/supacloud/commit/d9c85e3916de88bb38b86e943a63a903789379bd))


### Performance Improvements

* reduce management hot path load ([2309d46](https://github.com/zuohuadong/supacloud/commit/2309d46b5f4ecfaad69742dcc7bfe80834615afe))


### Miscellaneous Chores

* align error codes and resolve DB roles in management API ([90cffb5](https://github.com/zuohuadong/supacloud/commit/90cffb50fbec47665c284b91407844322fe4f336))
* bump version (+0.0.1) for management-api and mcp-server ([c94f4af](https://github.com/zuohuadong/supacloud/commit/c94f4af59caf2423d422a99a99aa8fbc6dff7709))
* cleanup scratch files and commit modified files ([0598301](https://github.com/zuohuadong/supacloud/commit/0598301d11d550f677667bf14c470284cecd7b5d))
* **deps:** bump @svadmin/core in /packages/management-api ([#81](https://github.com/zuohuadong/supacloud/issues/81)) ([31a67a9](https://github.com/zuohuadong/supacloud/commit/31a67a91d39662a4bbe07d2413ec38c347e2f357))
* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/management-api ([#86](https://github.com/zuohuadong/supacloud/issues/86)) ([f3b2e58](https://github.com/zuohuadong/supacloud/commit/f3b2e58119e817e2a859d54aaf1c51cd41d7946e))
* flush remaining test suite fixes and project modifications ([686ad4b](https://github.com/zuohuadong/supacloud/commit/686ad4bb59b1e087c9bf621d9663b259f0f33d27))
* **management-api:** translate all queue worker comments to English ([406e693](https://github.com/zuohuadong/supacloud/commit/406e6937e014d751f99f67fa435000441a87f863))
* **management-api:** translate all remaining Chinese comments to English ([c1d5670](https://github.com/zuohuadong/supacloud/commit/c1d567063e99a47eefb38f8d00e89a6915e4a057))
* push all accumulated compliance and runtime integrations ([8a6fec0](https://github.com/zuohuadong/supacloud/commit/8a6fec02a010bc035670181c3394333325e891a3))
* release main ([4e7f2a6](https://github.com/zuohuadong/supacloud/commit/4e7f2a620baed1671e5d7005fc1d8b587982f208))
* release main ([3b1237f](https://github.com/zuohuadong/supacloud/commit/3b1237f22412a4485de2c4af21e6fd62babde48c))
* release main ([d6bd16a](https://github.com/zuohuadong/supacloud/commit/d6bd16a00f934b0c0c84110e7239abf942ab791e))
* release main ([dd7c341](https://github.com/zuohuadong/supacloud/commit/dd7c341b6b67b0b5c08140d67214a201cdc183d4))
* release main ([6688e2a](https://github.com/zuohuadong/supacloud/commit/6688e2ae64e6a80164a87f43cf0cdf85d862657f))
* release main ([f6bcb28](https://github.com/zuohuadong/supacloud/commit/f6bcb289706b6f06dbd914e3c9e0e34ea1b5cdbc))
* release main ([2133e72](https://github.com/zuohuadong/supacloud/commit/2133e7297156f2a16f155aaecaa04061acd8dbba))
* release main ([425f7da](https://github.com/zuohuadong/supacloud/commit/425f7da9d8816edab8a7a71d9ac95f1d6cf06e44))
* release main ([0355c8b](https://github.com/zuohuadong/supacloud/commit/0355c8befe2755b2a4e4d72c71a76123e1a7b6b8))
* release main ([14cc502](https://github.com/zuohuadong/supacloud/commit/14cc5024e876f5f7cb923d4306458acf3d004449))
* release main ([7537614](https://github.com/zuohuadong/supacloud/commit/7537614cbe0428dc53c44d4e47129938f99d55a2))
* release main ([bbc5871](https://github.com/zuohuadong/supacloud/commit/bbc58717a7377d6200b272cba70a402ae4971e2e))
* release main ([f0b4377](https://github.com/zuohuadong/supacloud/commit/f0b437729739e80d3acd7fb23c49624a2d96dcee))
* release main ([8b3d432](https://github.com/zuohuadong/supacloud/commit/8b3d4327ecf5e80ce091489a652108cbaa4b09b5))
* release main ([51e6d88](https://github.com/zuohuadong/supacloud/commit/51e6d882f5aaf4a20ddba2597df748647d898c6e))
* release main ([19b57d6](https://github.com/zuohuadong/supacloud/commit/19b57d655005f78d914f1b8ee61632067e87f8e7))
* release main ([7924b79](https://github.com/zuohuadong/supacloud/commit/7924b79abf2d1cab65026dbff344b7b6a20a8bfe))
* release main ([e229440](https://github.com/zuohuadong/supacloud/commit/e2294400adc88ad4ceebf5f5fdc67a57ed38334a))
* release main ([f86eac7](https://github.com/zuohuadong/supacloud/commit/f86eac758cc98a0a3fe8688f31ec34139be015a6))
* release main ([b6e4a0d](https://github.com/zuohuadong/supacloud/commit/b6e4a0d3f71b76248cfac5e9780984dd91ac39c6))
* release main ([9354c26](https://github.com/zuohuadong/supacloud/commit/9354c26bb259a9a1b89fdbdbf28a2b1b2c540af0))
* release main ([237cb3e](https://github.com/zuohuadong/supacloud/commit/237cb3ed1be202291f43653f533784a8c035e337))
* release main ([62a5a31](https://github.com/zuohuadong/supacloud/commit/62a5a315685c1bb3c308b45975f899cccd12b844))
* release main ([17f4b3a](https://github.com/zuohuadong/supacloud/commit/17f4b3a8883e241dd874836a004f2258efa490af))
* release main ([c572c9e](https://github.com/zuohuadong/supacloud/commit/c572c9ed5c2cab7b86a7f222f7b72912dc9f6e7e))
* release main ([bd45ae9](https://github.com/zuohuadong/supacloud/commit/bd45ae9daa1815d9c4b7a9c0888865d8e1bdb4b7))
* release main ([afb147c](https://github.com/zuohuadong/supacloud/commit/afb147c118cbe967ea8d60c826ae3553e0ea96e0))
* release main ([b6882d4](https://github.com/zuohuadong/supacloud/commit/b6882d4bce2b7add34022481a8ce09d02194ae42))
* release main ([ea97458](https://github.com/zuohuadong/supacloud/commit/ea97458072ef45486dd34948f61a03a404238e63))
* release main ([847e8f3](https://github.com/zuohuadong/supacloud/commit/847e8f3d26d570cdd36e2a87f25a63cf34fb5398))
* release main ([86f2d95](https://github.com/zuohuadong/supacloud/commit/86f2d95fe4dae6528eb1e4945846db413e0696c3))
* release main ([1bca726](https://github.com/zuohuadong/supacloud/commit/1bca72644a7d79dc91335c2146196fc109814877))
* release main ([87a7fc5](https://github.com/zuohuadong/supacloud/commit/87a7fc5fd94492fee00dc8639025548f3f51bef4))
* release main ([67cc94b](https://github.com/zuohuadong/supacloud/commit/67cc94b2722f4949577c9b6791c81df25632ecf5))
* release main ([cff457b](https://github.com/zuohuadong/supacloud/commit/cff457bdf2bc8584b154952162d0e5c621d13a87))
* release main ([608b396](https://github.com/zuohuadong/supacloud/commit/608b3963c1010c8cde63d42cd0f2a24d06a1e15e))
* release main ([65e28b5](https://github.com/zuohuadong/supacloud/commit/65e28b57270c313813cf5aea7f6385a7795623cf))
* release main ([a7d687f](https://github.com/zuohuadong/supacloud/commit/a7d687f39cea00f70dae78e10457d8708819e823))
* release main ([b4f8a93](https://github.com/zuohuadong/supacloud/commit/b4f8a935f2ea3353ca600667f3f429f003ffa208))
* release main ([3209d62](https://github.com/zuohuadong/supacloud/commit/3209d627dee3c616410c7d344a0214d1b1a8e628))
* release main ([5d65e29](https://github.com/zuohuadong/supacloud/commit/5d65e296f0ff5db2df3e72147ab67ad8df7554de))
* release main ([5482646](https://github.com/zuohuadong/supacloud/commit/5482646ff7e300d620811fdc0186a9821ebbdb28))
* release main ([c651ce5](https://github.com/zuohuadong/supacloud/commit/c651ce5093164409134d67ca264d71219c8c1f30))
* release main ([97e23fc](https://github.com/zuohuadong/supacloud/commit/97e23fcf4f87521e54e0ef84bb8d1466ce44c7ea))
* release main ([e8f9dc3](https://github.com/zuohuadong/supacloud/commit/e8f9dc37135e8e32da71d9ea51926f9ac9641c8a))
* release main ([6de326e](https://github.com/zuohuadong/supacloud/commit/6de326e3fa82d41b997f7004c46db1d5923381e4))
* release main ([02a4a21](https://github.com/zuohuadong/supacloud/commit/02a4a21936c2b536c57b207edd85f9c76c3cd7a7))
* release main ([e3ca779](https://github.com/zuohuadong/supacloud/commit/e3ca779c5b77188c009c92e619543e36b27d559b))
* release main ([fb5e6f7](https://github.com/zuohuadong/supacloud/commit/fb5e6f7ae0dc1f74802bbdbd97d66b6aa04d52ff))
* release main ([bbcd637](https://github.com/zuohuadong/supacloud/commit/bbcd6370f559448e5e8cfc4679b949e8e4a2fdeb))
* release main ([34a2d74](https://github.com/zuohuadong/supacloud/commit/34a2d74737f627dac011eb88872d9754fa5b6a1e))
* release main ([a8dd5ae](https://github.com/zuohuadong/supacloud/commit/a8dd5ae146b736029568ed47a82c16932304f47b))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([86f5978](https://github.com/zuohuadong/supacloud/commit/86f5978cf56826143493442305c49e1eeb4e4105))
* release main ([27ea761](https://github.com/zuohuadong/supacloud/commit/27ea761d62381ecf32fa0563b17c83b9e6943561))
* release main ([6575ad3](https://github.com/zuohuadong/supacloud/commit/6575ad378405d2435784556c113eff8583a9317f))
* release main ([18b513f](https://github.com/zuohuadong/supacloud/commit/18b513f47ccbfd3ed5c3279d751924b617f7e127))
* release main ([854f4ac](https://github.com/zuohuadong/supacloud/commit/854f4ac060bc11343bb45c52ad5ea4e6d3b4a11b))
* release main ([31b095c](https://github.com/zuohuadong/supacloud/commit/31b095c43748f28bc1422a077df320d95e543175))
* release main ([870112e](https://github.com/zuohuadong/supacloud/commit/870112e8b4314f334b5007a7d148f4fd965a242d))
* release main ([cb5a91c](https://github.com/zuohuadong/supacloud/commit/cb5a91c2fbb230e42a204d060bd5b3158654eb93))
* release main ([83229a7](https://github.com/zuohuadong/supacloud/commit/83229a71488b1de5f33105ab53f3be31bdefb4d9))
* release main ([e9101e0](https://github.com/zuohuadong/supacloud/commit/e9101e0120f7ccb84ac7584051c7f556bbdf84a6))
* release main ([3aad1b2](https://github.com/zuohuadong/supacloud/commit/3aad1b20a67ec2cb0c782f63fa7a95e01e6b8eaa))
* release main ([9d84e39](https://github.com/zuohuadong/supacloud/commit/9d84e39ea4fb5ffa9cfb90b9d5c917a65eca774d))
* release main ([ec63fb2](https://github.com/zuohuadong/supacloud/commit/ec63fb24cc1e5589d7a3db04340956b26feabe04))
* release main ([e014f72](https://github.com/zuohuadong/supacloud/commit/e014f7292b04f5b7490f0e13b2591009b9201d97))
* release main ([44d8344](https://github.com/zuohuadong/supacloud/commit/44d8344d36e813ac22c179ae5c4ed643b970bbb9))
* release main ([177be2a](https://github.com/zuohuadong/supacloud/commit/177be2a31983509e5262ca289136c4b078c8b8c3))
* release main ([5bffa54](https://github.com/zuohuadong/supacloud/commit/5bffa5453d2d9d8eeccd0f5a861ffc08ab0aa724))
* release main ([1175844](https://github.com/zuohuadong/supacloud/commit/1175844cbcbca91e9a5fbde14433ae016d756e41))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([91ab682](https://github.com/zuohuadong/supacloud/commit/91ab6821ccd527283000ad9d85c59ba4db6061a0))
* release main ([7bcb4fb](https://github.com/zuohuadong/supacloud/commit/7bcb4fb720707213d057ef743ba1b4fcf29f49a1))
* release main ([97d3e7b](https://github.com/zuohuadong/supacloud/commit/97d3e7b673c61a6925743754887581e1fb53bdac))
* release main ([c1fb3b8](https://github.com/zuohuadong/supacloud/commit/c1fb3b8757cb80d86b8bde559458f0f5693b0f19))
* release main ([1659cf1](https://github.com/zuohuadong/supacloud/commit/1659cf1de67ecb6cef082717df1769fc204b0942))
* release main ([a23a693](https://github.com/zuohuadong/supacloud/commit/a23a6939233998aa24449826bb001c1402d9ba37))
* release main ([fb49e13](https://github.com/zuohuadong/supacloud/commit/fb49e13f6d7bfe38bf45345840a3a72eb7a17594))
* release main ([95faa91](https://github.com/zuohuadong/supacloud/commit/95faa91498b3f4c8a169bf1f9fdd2d32fad365a2))
* release main ([3333fe8](https://github.com/zuohuadong/supacloud/commit/3333fe8485536a5eb89ff56ea2cea8d1d63024be))
* release main ([0ae1d8f](https://github.com/zuohuadong/supacloud/commit/0ae1d8fd69b730c04bbc5eca67cf3eb993c13285))
* release main ([916dc05](https://github.com/zuohuadong/supacloud/commit/916dc052673f991dc508f8125020b94f86ebc3c2))
* release main ([adc35d5](https://github.com/zuohuadong/supacloud/commit/adc35d57af65a5d0ebc04b144909dc81c3084220))
* release main ([#106](https://github.com/zuohuadong/supacloud/issues/106)) ([c057d26](https://github.com/zuohuadong/supacloud/commit/c057d269c1abb56c5c0df6b1209d8a16c9b5881f))
* release main ([#109](https://github.com/zuohuadong/supacloud/issues/109)) ([87897d6](https://github.com/zuohuadong/supacloud/commit/87897d61a305d4fe1350b74a60507a222492aab3))
* release main ([#111](https://github.com/zuohuadong/supacloud/issues/111)) ([e136d89](https://github.com/zuohuadong/supacloud/commit/e136d896020555aee7472f1d27b2d0215c98cd2e))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([157ecf4](https://github.com/zuohuadong/supacloud/commit/157ecf4c1475c23e46166ccd46b6df6b5b013e73))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([58492af](https://github.com/zuohuadong/supacloud/commit/58492afd48273e018bf0df202ab9d7e0a2ac4b79))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([11ff3e7](https://github.com/zuohuadong/supacloud/commit/11ff3e76eeb4f752e51ea3b0b8d6024196f6e99a))
* **release:** bump management-api to 0.8.0 ([4fac643](https://github.com/zuohuadong/supacloud/commit/4fac6430d1f9d395ed0530d784876a3bdf6da8d0))
* **release:** bump unified versions by 0.0.1 ([98dd8ee](https://github.com/zuohuadong/supacloud/commit/98dd8eeaed49ec51fe638a8a8fa72c5bad8c217f))
* **release:** bump version to 0.7.5 ([18c3b41](https://github.com/zuohuadong/supacloud/commit/18c3b4141233fdb47ebd33d78926b7db6cad75ca))
* **release:** bump version to 0.7.6 ([cad136f](https://github.com/zuohuadong/supacloud/commit/cad136f9b95ffe6da7a4b98b1b43bff749adcfc5))
* **release:** bump version to 0.7.7 ([ff94ae8](https://github.com/zuohuadong/supacloud/commit/ff94ae87e6af76b64b03ffb4aefdba0e71af5f6e))
* **release:** bump version to 0.7.8 ([7e15b76](https://github.com/zuohuadong/supacloud/commit/7e15b7671db74a1964e2f845612fc8eb84d06396))
* remove obsolete debug artifacts ([d5fcd34](https://github.com/zuohuadong/supacloud/commit/d5fcd3401eb7d4c71e29922a2ee523ba327d3870))
* setup release-please for automated versioning and update svadmin dependencies ([2f8cd9e](https://github.com/zuohuadong/supacloud/commit/2f8cd9e8c79fbdccc36bf6e37754af212c9d2589))
* **ts:** finish TypeScript 6 typecheck migration ([b34fa1a](https://github.com/zuohuadong/supacloud/commit/b34fa1aa93dff56a1a9347c33f9691098cb708f5))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([3f4df1e](https://github.com/zuohuadong/supacloud/commit/3f4df1e413fb3ee713681701232b15860fec8e0d))

## [0.16.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.15.0...management-api-v0.16.0) (2026-05-15)


### Features

* add project OAuth/OIDC migration ([0315760](https://github.com/zuohuadong/supacloud/commit/0315760c7864b17dd0433a0f9b918be8a64931cd))
* add queue client api ([b07be9c](https://github.com/zuohuadong/supacloud/commit/b07be9cf0b8f74d8fa3291ee7b563da88a6f46f7))
* **auth:** add Webhooks, SSO/SAML, and MFA management APIs for Studio parity ([ab2f877](https://github.com/zuohuadong/supacloud/commit/ab2f8778800a93a4fef14dc00caace2370a09787))
* **background:** make async routing server-driven ([11851ad](https://github.com/zuohuadong/supacloud/commit/11851adb6682a2f86cbca7e6d506e059184c9b7b))
* **cli:** add postgres config, pooler, network-restrictions, and storage policies endpoints ([af93af2](https://github.com/zuohuadong/supacloud/commit/af93af226f204dfc30ac1aba2aba4cb755f07b1c))
* **core:** harden realtime scale limits, dynamic PK resolution, and log retrieval ([f3c17f5](https://github.com/zuohuadong/supacloud/commit/f3c17f5990d408f0ac90b91f401492e72e4f3ad8))
* **core:** integrate official walrus architecture to realtime schema ([8547f36](https://github.com/zuohuadong/supacloud/commit/8547f364fb565417d771c95cd980da28637282b2))
* **core:** Native Supabase compatibility fixes for Realtime, Storage RLS, and Edge Functions ([fd83e88](https://github.com/zuohuadong/supacloud/commit/fd83e88a67ec1736c1066707a7a2d3b9692a0f4b))
* **edge-functions:** implement per-function verify_jwt configuration ([adf6746](https://github.com/zuohuadong/supacloud/commit/adf67468b4ccb225aaf3dc50e0fd0bf2f10cb304))
* **edge-runtime:** natively expose core SUPABASE_* variables to Deno function sandbox ([d5fb3ee](https://github.com/zuohuadong/supacloud/commit/d5fb3eefcd3ca247bac00fa345432b5b4fa676b3))
* **extensions:** expand auto-install whitelist with pg_cron, pgvector, postgis, pgaudit ([6733932](https://github.com/zuohuadong/supacloud/commit/6733932985499d4b5b84edf6665e143ea18b1f21))
* **gateway:** manage certificates through Kong ([49c1426](https://github.com/zuohuadong/supacloud/commit/49c1426c576ad2364c965f9d81d54d586b556905))
* improve database sql cli workflows ([d2faf45](https://github.com/zuohuadong/supacloud/commit/d2faf45cf2f962169a28798fb8b626f0e68f6835))
* **management-api:** abstract realtime tenant routing and config fallbacks for sdk parity ([408ad4c](https://github.com/zuohuadong/supacloud/commit/408ad4cd5e5757e7d72c86e2a6bbc2fc2c2ac9d6))
* **management-api:** add Swagger detail annotations to all 121 route handlers ([5cb9d8f](https://github.com/zuohuadong/supacloud/commit/5cb9d8ff44992c1cc49be9df8cc4ac118556e7e5))
* **management-api:** add tenant-scoped custom path rate limiting via Kong ([1747c46](https://github.com/zuohuadong/supacloud/commit/1747c46bbb3b9efc949b6550ea67733a6b88acea))
* **management-api:** add web console tasks tracking & custom rate limits UI ([366416c](https://github.com/zuohuadong/supacloud/commit/366416c9ed370812a26af7a9b4fc1ccac65c38d1))
* **management-api:** implement Postgres LISTEN/NOTIFY queue worker for AI & MQTT events ([fbaca0e](https://github.com/zuohuadong/supacloud/commit/fbaca0e83d071ba6e5f08e4d063e295513a90531))
* **management-api:** implement S3 fetch adapter and improve shared CI database routing ([95bf226](https://github.com/zuohuadong/supacloud/commit/95bf2262e6324099cb8de2ebb0c0c9bb338b9de5))
* **management-api:** use async getProjectRef and update edge runtime config to use external config.ts bindings ([c563e4b](https://github.com/zuohuadong/supacloud/commit/c563e4bbe4aa18bd0ba4572ba2000df388b14f24))
* **mcp:** expose edge function logs and update tools documentation ([a2b6b0f](https://github.com/zuohuadong/supacloud/commit/a2b6b0fb9bb2703eefca94607cbf8e8e32ab34dd))
* optimize tenant runtime lifecycle ([76c26ef](https://github.com/zuohuadong/supacloud/commit/76c26efab0bc47a9509b46bc592b7f7be2b81c88))
* **platform:** massive stabilization update across edge-runtime, mcp, routing, and sdk-proxy compatibility ([bcb15e1](https://github.com/zuohuadong/supacloud/commit/bcb15e17cb0da13e1ba930999d777b2457e56d5d))
* **proxy:** align management API and realtime service with official Supabase parity ([17a2138](https://github.com/zuohuadong/supacloud/commit/17a213891aae4f8126fedbdff78549dbcbf473b0))
* **realtime:** enrich LISTEN/NOTIFY triggers with full OLD/NEW records and auto-attach DDL event trigger ([5286266](https://github.com/zuohuadong/supacloud/commit/52862667d20b77b4c2377c16e43a0247b373bc8f))
* **realtime:** replace docker realtime dependency with native SupaCloud Elysia implementation ([2e172e3](https://github.com/zuohuadong/supacloud/commit/2e172e33b77228f3a04da9d8d121fd66a37dc5ad))
* **schema:** add Postrust pre-request context + supabase_migrations schema for CLI compatibility ([87db63f](https://github.com/zuohuadong/supacloud/commit/87db63f346702cf50c1bf852fce897d6ac618c14))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))
* **self-host:** add PG18 compose stack and refresh tenant env ([bfe84bd](https://github.com/zuohuadong/supacloud/commit/bfe84bd12f689150f3978001c7cc8aafd24b51b1))
* **static:** add multi-core cluster mode via SO_REUSEPORT ([581e443](https://github.com/zuohuadong/supacloud/commit/581e443b30b9be69296b93fdd9cd78b45c328d56))
* **static:** implement HTTP 206 Range requests and graceful shutdown ([8febf67](https://github.com/zuohuadong/supacloud/commit/8febf67ebb60351af17ee2921661de7d1b5e3180))
* **studio:** real TypeScript type generation and pg_stat usage metrics ([01f3ab8](https://github.com/zuohuadong/supacloud/commit/01f3ab8e00a2164636f651e62dfea1e62c80dc97))
* **supacloud:** UI/UX optimization, CORS resolution, and AI agent breadcrumbs ([f780e45](https://github.com/zuohuadong/supacloud/commit/f780e454c735fa81be08c9d122cd69d2907b8338))
* **system:** add realtime CDC prerequisites setup and imaginary proxy enhancements ([0ba08ba](https://github.com/zuohuadong/supacloud/commit/0ba08ba5c0381bef0151871eabe6e2822e117909))
* **tasks:** deploy background task and message queue features to servers ([dc85b34](https://github.com/zuohuadong/supacloud/commit/dc85b340db81f0866195b51d1aaeb81731b0824a))
* updates and fixes based on recent local changes ([fe495ba](https://github.com/zuohuadong/supacloud/commit/fe495baf4c7be6b469eb245a8c2bc62503f09a8e))
* **web-console:** integrate realtime health, custom domains and oauth panels ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))


### Bug Fixes

* add function invoke route, repair stale projects, web-console deployment ([3ed37ee](https://github.com/zuohuadong/supacloud/commit/3ed37ee7825fa060ca9ac11dab9ada16b923ddb8))
* add global error handlers to prevent silent crashes and log fatal errors ([b008860](https://github.com/zuohuadong/supacloud/commit/b008860f1b4a52806edc85634ce7b0e113a4e207))
* align vanity-subdomains endpoint to OpenAPI spec and drop @aws-sdk/client-s3 ([cd80ff7](https://github.com/zuohuadong/supacloud/commit/cd80ff744b39b799c115e7b6ba4fb94a1efecc9f))
* allow supacloud async cors headers ([332c605](https://github.com/zuohuadong/supacloud/commit/332c605c41e77e4ca942a6f4ed63d428c6866a02))
* auth middleware response format mismatch with route schemas ([#107](https://github.com/zuohuadong/supacloud/issues/107)) ([a93ee54](https://github.com/zuohuadong/supacloud/commit/a93ee5419f82f29fbe33c30aa459aa90d11290f4))
* **auth,infra:** 401 pre-flight and all-in-one local docker ([bc0a047](https://github.com/zuohuadong/supacloud/commit/bc0a0473cc7c580750a0af717502f15a01039a8f))
* **auth:** accept project service role on management routes ([ea0af53](https://github.com/zuohuadong/supacloud/commit/ea0af53996947ca9656b215550899036f69f25ac))
* **auth:** forward pagination and search params to GoTrue for admin list users route ([fb9347f](https://github.com/zuohuadong/supacloud/commit/fb9347f831c408bcb4ad5a1fb805629e2c64a9fc))
* **auth:** respect mailer_autoconfirm setting when global SMTP is configured ([41e3746](https://github.com/zuohuadong/supacloud/commit/41e3746bf4458db28236143c850f935af993e4fe))
* **auth:** restore empty string fallback for OpenAPI enum compliance ([1186f17](https://github.com/zuohuadong/supacloud/commit/1186f176e815296148c51e341c5e0feffee0b0ee))
* **ci:** align test schema with official supabase-js migrations for 100% SDK compatibility ([d6e1307](https://github.com/zuohuadong/supacloud/commit/d6e1307dfa16056a51b768ea087adc3aa207e99e))
* **ci:** fix E2E tests db insertion returning undefined and fix missing jwtSecret in CI tests ([f4c3cc1](https://github.com/zuohuadong/supacloud/commit/f4c3cc1912946749da3b4f38a9107854f98d79d0))
* **ci:** fix EdgeRuntime 9000 port collision with Minio and prevent Project creation edge crashes ([51194e1](https://github.com/zuohuadong/supacloud/commit/51194e1a2f4aecda4b352bc34c1814ad60421a91))
* **ci:** make official SDK compliance non-blocking tracking metric ([0320660](https://github.com/zuohuadong/supacloud/commit/03206603cbbfb5127cf7fafb4604998e46976ee6))
* **ci:** provide websocket for sdk compliance ([776686a](https://github.com/zuohuadong/supacloud/commit/776686ace6de9bcb86c874428010cefcc5811e58))
* **ci:** remove sql.end() from mid-pipeline compliance scripts to prevent connection poisoning ([966372d](https://github.com/zuohuadong/supacloud/commit/966372de5358c1e8ed3df1e3d91c11fa0eb07d25))
* **ci:** repair release asset upload ([b0e0025](https://github.com/zuohuadong/supacloud/commit/b0e00255b0936a44beede10e6f0defb972f5610d))
* **ci:** repair unit test syntax and SDK parity monorepo compatibility ([fa85911](https://github.com/zuohuadong/supacloud/commit/fa85911a018443eb9ed37678836147cc9737d90b))
* **ci:** resolve EdgeRuntime port collision and API schema validation errors in integration tests ([76e0844](https://github.com/zuohuadong/supacloud/commit/76e084432a2db3991baa27a67c042f87cfebcf86))
* **ci:** resolve FK constraint violation in CLI compliance and make all compliance scripts non-blocking ([c31a5bd](https://github.com/zuohuadong/supacloud/commit/c31a5bdafc6c403ed315b0f8f4f413de3ce820e7))
* **ci:** retry official cli bootstrap downloads ([245aa71](https://github.com/zuohuadong/supacloud/commit/245aa71bb58bd2669965373d06fd3a965eae4c27))
* **ci:** rewrite CLI compliance tests to use --db-url for self-hosted mode ([82ce0ff](https://github.com/zuohuadong/supacloud/commit/82ce0ff525c33893318f80a7efd50b509f5835db))
* **ci:** robust environment flag checks and S3 array buffer type coercions ([ba58e07](https://github.com/zuohuadong/supacloud/commit/ba58e077e598e2b3a570bf7c9774cca486afdbe5))
* **cli:** push migrations through management API ([300afb4](https://github.com/zuohuadong/supacloud/commit/300afb4a9e56eb15f68da6b1c3b85a0af321689a))
* **cli:** push migrations via management api ([46f6fbc](https://github.com/zuohuadong/supacloud/commit/46f6fbccea1e7188b0faa2dc6d1cb9c8af1f49d0))
* **compat:** complete Supabase parity hardening for DB extensions, Signed URLs and API tests ([6a75497](https://github.com/zuohuadong/supacloud/commit/6a7549705d1e187113edae1ec274666dac41df04))
* **compatibility:** address P0, P1, and P2 compatibility issues ([fd7133b](https://github.com/zuohuadong/supacloud/commit/fd7133bb1dae7e9edf156ddc8880e982bc2890c8))
* **compatibility:** address realtime array ids, ws cleanup, and schema dependencies ([8b31d1b](https://github.com/zuohuadong/supacloud/commit/8b31d1b596abdd910bb81853754ddd80f96e54d6))
* **compat:** make database schema loading idempotent, sync runtime roles, and move upload state to postgres ([08c792b](https://github.com/zuohuadong/supacloud/commit/08c792bd626d4468760419ce8734fabdc100a887))
* **compat:** make full supabase schema idempotent, enforce RLS on signed uploads, scope db_user grants, and fix health probe ([78309ba](https://github.com/zuohuadong/supacloud/commit/78309ba02cf8f6a59365e689745f1de82b73f24b))
* **compat:** replace Deno.env.get with bun-native Bun.env[] in edge function templates ([acc3f7f](https://github.com/zuohuadong/supacloud/commit/acc3f7f90dce5f475d6fb573d288c3f78abfbd8c))
* **compat:** replace postgres driver with native bun:sql for edge auth closures ([77c863d](https://github.com/zuohuadong/supacloud/commit/77c863df59e2824574addb25f6ac49470bcb5d2e))
* **compat:** resolve deep semantic deviations spanning Realtime, Auth, and Storage ([d4af677](https://github.com/zuohuadong/supacloud/commit/d4af677eae723cc56f68ed61523143113397993b))
* **compat:** resolve Remaining P0 SDK mismatches for Storage response formats ([37710c2](https://github.com/zuohuadong/supacloud/commit/37710c29b2c92ce1350cae679a576b8db195a079))
* **compat:** resolve Remaining P1/P2 Storage and auth issues from Phase 19 audit ([a27dc96](https://github.com/zuohuadong/supacloud/commit/a27dc963f7aa45c4dd835563880ca8b941f15c69))
* **compat:** resolve storage runtime metadata fidelity and explicitly link custom provider physical identities using postgres bindings ([e498ae3](https://github.com/zuohuadong/supacloud/commit/e498ae3746389475533caa7f247a24bcad1020f2))
* **compat:** StorageRLS return truthiness, phantom dry-run objects, schema grants order, and Edge JWT_SECRET injection ([1a0cac8](https://github.com/zuohuadong/supacloud/commit/1a0cac80aee8b8aa67c5b41b00bafadbbdccdfdf))
* **compat:** use bunjs native postgres import for edge functions instead of deno url ([6fc679b](https://github.com/zuohuadong/supacloud/commit/6fc679b75d7924bca9ad6e9bf6f6e61896d188cb))
* **core:** apply full supabase.sql schema during project bootstrap ([130f2f8](https://github.com/zuohuadong/supacloud/commit/130f2f8ce4a3ec020cdc0c09346aff6650675a09))
* **core:** harden infrastructure, sys roles, and pipeline cleanups ([833993e](https://github.com/zuohuadong/supacloud/commit/833993e02573a880e7224cda9a8ab2a6ce2e9754))
* **db:** add migration to enforce ON DELETE CASCADE on project_tasks FK ([6f10f2f](https://github.com/zuohuadong/supacloud/commit/6f10f2fe8cc99435905bd2abdbe8785729705e2d))
* **db:** remove index creation from ddlQuery to avoid execution failure on partial schema ([600b671](https://github.com/zuohuadong/supacloud/commit/600b6718fe4446f708748c1a5f99dff4a9d9694e))
* **db:** use sql.unsafe for sequential DDL execution to prevent prepared statement errors ([05d9304](https://github.com/zuohuadong/supacloud/commit/05d93045b032711f810b8d647ab12daf1d9919db))
* **deps:** remove dredd, upgrade MCP SDK, override hono/path-to-regexp to eliminate 26 audit vulnerabilities ([4ca828b](https://github.com/zuohuadong/supacloud/commit/4ca828b1450ae8d5326c90a1839d73c0b8a4e072))
* **e2e:** fix storage routing, postrust schema reload, and CI gotrue boot crashes ([a2f64b3](https://github.com/zuohuadong/supacloud/commit/a2f64b36ddcd5ce4d99dc4d92d8883f0fbee6b9b))
* **e2e:** force storage to use postgres global database in proxy mode and debug gotrue boot ([35996c6](https://github.com/zuohuadong/supacloud/commit/35996c603c01949fe7bb2890025931adc8b3523c))
* **e2e:** mock task workers and dynamically provision minio bucket in CI via AWS SDK ([97564de](https://github.com/zuohuadong/supacloud/commit/97564def72a65c9b900f43cae7bbff63d289099a))
* **e2e:** resolve 6 CI test failures ([3f42413](https://github.com/zuohuadong/supacloud/commit/3f424134dc3ad0255716501a0886b658c57f5b1e))
* **e2e:** resolve multiple syntax errors, s3 provisioning mock and bucket snapshot error mapping ([8530d3a](https://github.com/zuohuadong/supacloud/commit/8530d3a4c63b93481c95d2efa2cb5b5930a3cb21))
* **e2e:** stabilize CI pipeline by bypassing realtime provision and natively bootstrapping storage tables ([530cf98](https://github.com/zuohuadong/supacloud/commit/530cf9880ba8b2c9e1245924a8424eb19865c86f))
* **e2e:** switch ci postgres connection to supabase_admin to bypass auth namespace permission denied ([09d6049](https://github.com/zuohuadong/supacloud/commit/09d6049b638f48d2c336e0e6db9ebf74ae02250a))
* **edge-runtime:** avoid double-managed runtime restarts ([bc6b664](https://github.com/zuohuadong/supacloud/commit/bc6b6646903ef2bd48038b7a8a1a968ec4c3b503))
* **edge-runtime:** bypass verifyJwt for CORS preflight OPTIONS requests to prevent 401 errors ([ea26fe0](https://github.com/zuohuadong/supacloud/commit/ea26fe0344e083cac90b8c9c9354178537053552))
* **edge-runtime:** inject Bun function env ([66b7266](https://github.com/zuohuadong/supacloud/commit/66b7266344177b96abcd7452fe5fa31195a922d6))
* **edge-runtime:** keep embedded child restarting ([3fd8e72](https://github.com/zuohuadong/supacloud/commit/3fd8e7216b61a5dbbaf4ee61d537990d93e9ed94))
* **edge-runtime:** preserve env for waitUntil tasks ([f5ab3a4](https://github.com/zuohuadong/supacloud/commit/f5ab3a42a382ee77460fca569df9527b68da2b3e))
* **edge-runtime:** preserve env for waitUntil tasks ([cba4f62](https://github.com/zuohuadong/supacloud/commit/cba4f62a50cdda1b33e8a3cdc2bbab09889f7549))
* **edge-runtime:** sync manager port to 9000 to match Kong gateway routes ([ef1771f](https://github.com/zuohuadong/supacloud/commit/ef1771f275cf308503b5804c3a4c150a25413e89))
* explicit @sinclair/typebox dependency to prevent elysia/edge-runtime crash during CI e2e tests proxy boot ([a4e4833](https://github.com/zuohuadong/supacloud/commit/a4e48334eff5692af16e51b4554c4753dbd550ee))
* extend rest proxy timeout ([e723950](https://github.com/zuohuadong/supacloud/commit/e723950689579f4397729dc0f129d87798f7b69b))
* **functions:** harden runtime routing and diagnostics ([7184c84](https://github.com/zuohuadong/supacloud/commit/7184c84d3c1ada76184cec0873398cbff2d30344))
* **gateway:** allow x-upsert and Cache-Control headers in CORS to support native Supabase SDK storage uploads ([ee5d92d](https://github.com/zuohuadong/supacloud/commit/ee5d92db1aff6aeed65e7c43bcf5edb53b54d9d0))
* **gateway:** include hosted frontend origins in cors ([0e5febb](https://github.com/zuohuadong/supacloud/commit/0e5febb71a471e89a01eba5c2e9ead92f20ce034))
* **gateway:** increase default Kong timeouts to 500s for AI/OCR inference ([421bcb5](https://github.com/zuohuadong/supacloud/commit/421bcb5e238b8313d782b0cc6a84d5af7f241292))
* **gateway:** preserve functions proxy path prefix ([ea21232](https://github.com/zuohuadong/supacloud/commit/ea212329290c99678900c1ffcec05d856f92e4ac))
* **gateway:** resolve edge runtime startup loops and enhance auth proxy routing stability ([51e516d](https://github.com/zuohuadong/supacloud/commit/51e516d422dcf3c467630b99ef178f105398cd8c))
* harden management API edge cases ([416e210](https://github.com/zuohuadong/supacloud/commit/416e21083e39accd30c94f6c6a6ffdb743305cff))
* harden realtime tasks and data-plane boundaries ([f396257](https://github.com/zuohuadong/supacloud/commit/f396257e4c442d7cfb581824b15080bf6dfe64bf))
* improve one-click install robustness, add function invoke route, repair stale projects ([cabc22f](https://github.com/zuohuadong/supacloud/commit/cabc22fe416ccd2e7555cc7ef67aa25fd1248f87))
* **installer:** align pigsty supabase install path ([aa34fe3](https://github.com/zuohuadong/supacloud/commit/aa34fe364290383e77d0f62cf24a448514a7fc29))
* **installer:** derive studio domain from API host ([00a0008](https://github.com/zuohuadong/supacloud/commit/00a0008b4cd492afa27f92ec05dfb9977c92a57e))
* **install:** skip legacy supabase compose stack ([d09d0b0](https://github.com/zuohuadong/supacloud/commit/d09d0b0654e204c74418ae97a8f360aaedc912c6))
* make production upgrades binary-first ([7fd392b](https://github.com/zuohuadong/supacloud/commit/7fd392be1760b41ef7a103dd76c411032202e8d9))
* **management-api:** accept serialized routing config ([f891925](https://github.com/zuohuadong/supacloud/commit/f891925dbf1f42581d8e6e13bae6fc3bf936a467))
* **management-api:** add anon rls policies and realtime schema db grants for sdk tests ([4a872bb](https://github.com/zuohuadong/supacloud/commit/4a872bb8a3f306bd0b4d86c63ac1b80601eb7e1b))
* **management-api:** add missing realtime rls policies to official sdk test suite setup ([8f80aaa](https://github.com/zuohuadong/supacloud/commit/8f80aaa83db79b52759d539d138cfd9abd04efd1))
* **management-api:** allow public storage reads on custom domains ([2dba2db](https://github.com/zuohuadong/supacloud/commit/2dba2db3f7cbcffdf7e1b554fd598d702ae09dce))
* **management-api:** comply with rfc 1123 hostname rules and aws s3 specs ([6000406](https://github.com/zuohuadong/supacloud/commit/6000406a2094b0c3361e60999ee5aaa249a98c43))
* **management-api:** correct proxy ws route to match phoenix websocket mount point exactly ([4c64f27](https://github.com/zuohuadong/supacloud/commit/4c64f276ea3256cf5042679aa77450568286921e))
* **management-api:** default to port 9090 ([b0f5db7](https://github.com/zuohuadong/supacloud/commit/b0f5db7a508ae48f3231b69b93ac13b055ea1cc7))
* **management-api:** encrypt background task credentials ([478fc0e](https://github.com/zuohuadong/supacloud/commit/478fc0e79a19173b14c5f62c0497508f171ccc52))
* **management-api:** enforce Swagger route coverage ([44e7d4b](https://github.com/zuohuadong/supacloud/commit/44e7d4b369c78b82d65fdccc7e5e34c0deaa14a2))
* **management-api:** expose unmasked runtime env internally ([11f58e6](https://github.com/zuohuadong/supacloud/commit/11f58e6727b093d40bc36a000472fe3fb83439c0))
* **management-api:** grant auth roles tenant database access ([f748812](https://github.com/zuohuadong/supacloud/commit/f7488120403e2e33b48048cb00dd2c6b25453ce5))
* **management-api:** grant postrust authenticator database access ([23beb27](https://github.com/zuohuadong/supacloud/commit/23beb278832b298cae3872298f40d6f1a44b2d0d))
* **management-api:** harden project queue reliability ([d0816c9](https://github.com/zuohuadong/supacloud/commit/d0816c9ea5f9f5be6fa1db0154808548b802a3d9))
* **management-api:** harden sdk proxy unit test isolation ([688fb20](https://github.com/zuohuadong/supacloud/commit/688fb201767e2f1b540f99ad3855a525b9d77d16))
* **management-api:** harden storage and background contracts ([fe246b6](https://github.com/zuohuadong/supacloud/commit/fe246b6a1897166ac756275c164cf59f7474f5f5))
* **management-api:** harden storage list metadata parsing ([69ed6f2](https://github.com/zuohuadong/supacloud/commit/69ed6f2e42c37952615ebc8095e51871720888ee))
* **management-api:** inject internal supabase runtime secrets ([8b8b797](https://github.com/zuohuadong/supacloud/commit/8b8b79728977204bf8ee06e8967cfbf2057ff78c))
* **management-api:** isolate background auth encryption regression ([ca3371e](https://github.com/zuohuadong/supacloud/commit/ca3371e61e1295b4d5887229b3bef1c6a123770f))
* **management-api:** make edge runtime port dynamically configurable from environment ([aabb108](https://github.com/zuohuadong/supacloud/commit/aabb1087b1a27c5b4d863208287d130df5129a45))
* **management-api:** normalize project response timestamps and update functions secrets schema formatting ([fa0ec55](https://github.com/zuohuadong/supacloud/commit/fa0ec553430c684ec00af70b01e785527edbd5c5))
* **management-api:** pin Supabase JS compliance ref ([2c0fd2e](https://github.com/zuohuadong/supacloud/commit/2c0fd2efb8e96aed7cb41ea342f8d887ce7e7ba2))
* **management-api:** reconcile custom domain runtime routes ([2f2d9da](https://github.com/zuohuadong/supacloud/commit/2f2d9dad97479723c392e3b99f854c910e0ac722))
* **management-api:** refine s3 ports and storage adapter error handling ([516d0c8](https://github.com/zuohuadong/supacloud/commit/516d0c805892e5e14d22068093e81006ade95e5e))
* **management-api:** remove malicious sdk parity minio port rewrite and resolve edge-runtime container port collision ([e7b66f1](https://github.com/zuohuadong/supacloud/commit/e7b66f1e2f17d9ef8d88ea7ba76c9ed7e6e2772f))
* **management-api:** resolve functions tenants from custom domains ([9171fbd](https://github.com/zuohuadong/supacloud/commit/9171fbd201234f74c6c15d3547043ad8c5dcbb56))
* **management-api:** revert realtime proxy path to use /socket/websocket to fix HTTP 404 dropping connections ([131c2f2](https://github.com/zuohuadong/supacloud/commit/131c2f26e29733edfdef8904df5f07e117a888ca))
* **management-api:** set duplex on sdk-proxy test requests ([5a3fab4](https://github.com/zuohuadong/supacloud/commit/5a3fab47ec93a35bdf0ef5fcbe3fbb8c843a5dce))
* **management-api:** spoof realtime host header and dump api logs on ci failure ([ce696fc](https://github.com/zuohuadong/supacloud/commit/ce696fc697724d04c55928ebab6bfec3495bc83e))
* **management-api:** stabilize encrypted background task regression ([16be349](https://github.com/zuohuadong/supacloud/commit/16be34947c233b35a395db11bd991d541161f9be))
* **management-api:** strictly align P0/P1 OpenAPI endpoints and refactor Vanity Subdomain schemas ([512ee52](https://github.com/zuohuadong/supacloud/commit/512ee52b79f1c2503d788f787f21d43313e38ab0))
* **management-api:** use aws4fetch for robust s3 operations and fix realtime CDC prereqs timeouts ([9f893f2](https://github.com/zuohuadong/supacloud/commit/9f893f2296a7c69e73ab066ae8079a38c4fb3ed4))
* **management-api:** use native S3 fetch adapter for CI uploads and standardize WS proxy headers ([39a0bdb](https://github.com/zuohuadong/supacloud/commit/39a0bdb3995c8659dca09413f4b27a2a9b1e5a2f))
* **management-api:** use node random uuid in sdk proxy ([77aceea](https://github.com/zuohuadong/supacloud/commit/77aceea8f6fa109818093afe1693b14d3a1b417d))
* materialize juicefs upload streams ([2d3a253](https://github.com/zuohuadong/supacloud/commit/2d3a2538205d8daafeaa4818730e4c2142c9ccde))
* materialize storage upload streams ([49d6819](https://github.com/zuohuadong/supacloud/commit/49d681945882f441a7b65fdf5914ff23a55e003a))
* **openapi:** align ref generation, service health, config responses with official Supabase OpenAPI spec ([6d94ded](https://github.com/zuohuadong/supacloud/commit/6d94dedd37a5f1996983f6d6c60c2129104c3824))
* **openapi:** resolve TS error for custom hostname data property ([b7430fa](https://github.com/zuohuadong/supacloud/commit/b7430fa1a3da4f89b06ec4a76e45d0b2429967fb))
* **openapi:** satisfy strict schema enums and ref length requirements ([ddd6a54](https://github.com/zuohuadong/supacloud/commit/ddd6a54e1b53d33c9d9895b5e008d673639c706d))
* **openapi:** use predefined enums for missing auth config providers instead of empty strings ([eca51ff](https://github.com/zuohuadong/supacloud/commit/eca51ffd0a7dcb705d3a644fb37f24b624cfe688))
* **pigsty:** align 4.3 upgrade with supacloud storage defaults ([7f2a857](https://github.com/zuohuadong/supacloud/commit/7f2a85711292859c5bb1b1d709effbeaea1d781d))
* **postrust:** enable OpenAPI mode, db-pre-request, and single-source config ([9c172b5](https://github.com/zuohuadong/supacloud/commit/9c172b5efdcb6adc288bf7ab4095f1a06d16e482))
* provision_runtime fails on Ubuntu due to Group=nobody and missing auth schema ([#110](https://github.com/zuohuadong/supacloud/issues/110)) ([29faf4f](https://github.com/zuohuadong/supacloud/commit/29faf4fb42c1562ed30897ac9a935fccdb9844cd))
* **proxy:** forward function POST bodies with duplex ([d39d801](https://github.com/zuohuadong/supacloud/commit/d39d8018b6fc4024481d6facc28fdb55866c1166))
* **proxy:** resolve Elysia routing precedence and e2e testing bugs ([f39fdee](https://github.com/zuohuadong/supacloud/commit/f39fdee9cababa10ecc0a4e5375588d5aeed34ca))
* **proxy:** update Elysia wildcard routing for correct SDK REST and Auth passthrough ([0364f5f](https://github.com/zuohuadong/supacloud/commit/0364f5f3b9b628d533589e65f3d20a98ea3306ab))
* publish background tasks for realtime ([ef0a19e](https://github.com/zuohuadong/supacloud/commit/ef0a19e118a0202b598ac170f6e54971d6381519))
* **queue:** keep edge functions on dedicated worker ([63213c3](https://github.com/zuohuadong/supacloud/commit/63213c34a0b5c57761a99d865edf4f20783697d5))
* **queue:** migrate foundation worker to stable pg-listen ([20f5f07](https://github.com/zuohuadong/supacloud/commit/20f5f0703a0da4810248db97b62852f16ae087c2))
* **realtime:** connect tenants with admin database credentials ([2d46d30](https://github.com/zuohuadong/supacloud/commit/2d46d30d33a4ed864cbe6a3d0232447a46e58978))
* **realtime:** correct subscribeTenant arity (TS2554) ([df49c12](https://github.com/zuohuadong/supacloud/commit/df49c12009c10e0c5dbff75eee5d9c01b5332dac))
* **realtime:** proxy websocket traffic via management ws ([599041f](https://github.com/zuohuadong/supacloud/commit/599041fd028c33ba2fabb9734b18c7df887868df))
* **realtime:** reconcile missing tenants and use valid enc key ([7d133f9](https://github.com/zuohuadong/supacloud/commit/7d133f980a45cda46889a3a299248aab1fc1a06e))
* **realtime:** reconcile tenant schema privileges ([11984f4](https://github.com/zuohuadong/supacloud/commit/11984f4911ae95c76290944f1fd34feb900ab1e6))
* **realtime:** resolve websocket protocol encoding, path matching, and presence syncs ([5d3d86b](https://github.com/zuohuadong/supacloud/commit/5d3d86b560e2ca7f3e7ca36b6f8a63fd8d831b14))
* **realtime:** route websocket through root proxy ([9947074](https://github.com/zuohuadong/supacloud/commit/9947074ce2386721821721b221247cc435c370a3))
* **realtime:** route WebSocket to self-seeded tenant realtime-dev via host header ([3b94834](https://github.com/zuohuadong/supacloud/commit/3b94834277365ec8189b9d726e270849033c3b83))
* **realtime:** sign tenant reconcile admin tokens correctly ([9724f1c](https://github.com/zuohuadong/supacloud/commit/9724f1cc0d364984df6ca9ae2b9cdb5a9cc7a040))
* **realtime:** use node crypto for admin JWT signing ([a3da533](https://github.com/zuohuadong/supacloud/commit/a3da53369c4862c5be7b73864ef28a66bbcb9063))
* resolve unit test and automation suite failures due to ci overriding jwt and absent db configurations ([aa0cc9d](https://github.com/zuohuadong/supacloud/commit/aa0cc9d40ac1a78ab98a537dbc18007f7af58c47))
* restore project reprovisions missing resources ([e757d3a](https://github.com/zuohuadong/supacloud/commit/e757d3a18ab31fdb7dc3edaf8eb5ee63585db512))
* **routing:** unify tenant domain and port resolution ([f9da764](https://github.com/zuohuadong/supacloud/commit/f9da764cd348045d8a91df0ff932a34e7d289bdb))
* **runtime:** respect ssl config for tenant urls ([25a4f97](https://github.com/zuohuadong/supacloud/commit/25a4f97761813db374c93aed1c398413b0c6dce7))
* **runtime:** respect ssl config for tenant urls ([8520e5d](https://github.com/zuohuadong/supacloud/commit/8520e5d2661b043efcdd681a2f699c4c72bf5dfd))
* **security:** harden storage and proxy surfaces ([10044a5](https://github.com/zuohuadong/supacloud/commit/10044a5e5cadf023a8893ac07781ea926a97b56f))
* **services:** mock S3 provision and cleanup in CI mode to prevent destructive saga rollbacks ([0364f5f](https://github.com/zuohuadong/supacloud/commit/0364f5f3b9b628d533589e65f3d20a98ea3306ab))
* ship web console with binary upgrades ([373b712](https://github.com/zuohuadong/supacloud/commit/373b7122f3059faacc6fb7d0a93b4788fe83ab54))
* skip missing tenant dbs during realtime reconcile ([c7d9842](https://github.com/zuohuadong/supacloud/commit/c7d9842ab3ebf4e8cb7b37f848099e45f7fa4028))
* stabilize edge runtime under binary upgrades ([613a123](https://github.com/zuohuadong/supacloud/commit/613a1238ca8781871ab272d44eea361532e80175))
* standardize HTTP status codes in API error responses and improve CI health checks ([ffab9d4](https://github.com/zuohuadong/supacloud/commit/ffab9d4c99d58647eeb6366b07ea2fd032d20d3f))
* **static:** replace sirv-cli with Bun-native disk-read static server ([cb70cd8](https://github.com/zuohuadong/supacloud/commit/cb70cd8d1ad47193736b76e0aa931b23b3c4718f))
* **storage:** add s3 compensatory rollbacks on db materialization drops, and align move/copy verifications ([c31f571](https://github.com/zuohuadong/supacloud/commit/c31f571131adf2979611f72079d4f5c3a1c33345))
* **storage:** align listV2 payload schema with supersonic sdk cursor logic, delimit switches, and correct folder signatures ([e165dbd](https://github.com/zuohuadong/supacloud/commit/e165dbdacd83bf259e5c47f7498e859b3aedfdc0))
* **storage:** align sdk outputs, append cache-controls, rewrite native id mappings, format schema json boundaries, handle download dispositions and purge social scale traps ([47718f0](https://github.com/zuohuadong/supacloud/commit/47718f0d88f8c6b19793f90c59c72474b03f6fc4))
* **storage:** align upload Id with official API and fix bucket-not-found status ([9360ca7](https://github.com/zuohuadong/supacloud/commit/9360ca7fddc1a4c7e0883b37ba3656b98c1715e8))
* **storage:** bypass Elysia multipart parser to correctly support supabase-js SDK uploads missing body field names ([8fd351b](https://github.com/zuohuadong/supacloud/commit/8fd351b17dbbdcc64c5d9932975f1454cdae6f32))
* **storage:** correct wechat compilation, enforce move atomicity, validate upload persistence, and align bucket delete constraints ([5258a10](https://github.com/zuohuadong/supacloud/commit/5258a10532cd76abe3d4f6f07691835177ab9b05))
* **storage:** enforce bucket transaction atomicity, query limits, and 23505 constraints ([2a031d8](https://github.com/zuohuadong/supacloud/commit/2a031d868f01bbc6c0452b6a770d775a63d85192))
* **storage:** enforce move & tus assertions, isolate admin overriden buckets, format cdn restrictions and insert database defaults ([6e23522](https://github.com/zuohuadong/supacloud/commit/6e2352226748cf655fbc385228fec7e38c009b08))
* **storage:** enforce move transactional rollbacks, v1 list search binding, v2 delimiter defaults, and 404 project trace handling ([c54063c](https://github.com/zuohuadong/supacloud/commit/c54063c7b1a472e296d18271af5a7544d40a3342))
* **storage:** enforce RLS on existence checks and defer POST/PUT materialization ([0f62fc3](https://github.com/zuohuadong/supacloud/commit/0f62fc3cb57f7d4155856b050e5c43d9aa23b31e))
* **storage:** fix list observability, empty bucket status matching, signed upload checks and delete isolation ([b9f20e1](https://github.com/zuohuadong/supacloud/commit/b9f20e1cc632467286305ac8897ba09c597da873))
* **storage:** implement list-v2 folder collapsing, apply db mimetypes, and track rollback logging ([610c2a1](https://github.com/zuohuadong/supacloud/commit/610c2a1b5b61baacef831c373601215079780d63))
* **storage:** implement missing endpoints and payload compatibility ([2ceb0af](https://github.com/zuohuadong/supacloud/commit/2ceb0af52543cf3f7f9aebe59bb8b08e8a624c9e))
* **storage:** map list timestamps, enforce tus limits, and resolve public bucket overrides ([a74406a](https://github.com/zuohuadong/supacloud/commit/a74406a346db20f5299a7fbb15685e6596fd3be9))
* **storage:** migrate PUT to use custom multipart buffer boundary extractor ([3f2bf22](https://github.com/zuohuadong/supacloud/commit/3f2bf22d493a76b3b8cdf9077ff2fd416dc58421))
* **storage:** resolve 100% JS SDK functional compatibility issues ([c736c87](https://github.com/zuohuadong/supacloud/commit/c736c87736fe3f6ccbff565ccebc700a2b0ea780))
* **storage:** resolve bucket rls coupling, move transactional loops, and list sorting capabilities ([1296bd3](https://github.com/zuohuadong/supacloud/commit/1296bd30e4ba5498d0b9f8946d20265a4a706a44))
* **storage:** resolve upload TOCTOU concurrency and align official RLS error semantics ([a3c774c](https://github.com/zuohuadong/supacloud/commit/a3c774c4638b7acc3f057e760c12593b41e844ca))
* **storage:** sniff raw payload to force multipart parsing even when gateway overrides content-type to image/png ([2f5348e](https://github.com/zuohuadong/supacloud/commit/2f5348e540c04c343bcea54513fd090f15812c03))
* **storage:** store raw seconds in cacheControl metadata (official Supabase format) ([b5a55ee](https://github.com/zuohuadong/supacloud/commit/b5a55ee1c60a893e912d1bf65e73ec8231cc0b21))
* **storage:** stream large uploads through kong ([b06f669](https://github.com/zuohuadong/supacloud/commit/b06f669ed127b95bba7e8b20be27b2886b4f69f9))
* support github proxies for binary upgrades ([2a65cdf](https://github.com/zuohuadong/supacloud/commit/2a65cdf241c3e5389a13437fd280991f81e2ca39))
* **tasks:** allow invoker jwt to read task detail ([67c0cb2](https://github.com/zuohuadong/supacloud/commit/67c0cb29a4fd5688f6a22f447607cb6291f4ac1b))
* **tasks:** avoid malformed array literal issue in unsafe sql binding for ANY() ([a631807](https://github.com/zuohuadong/supacloud/commit/a631807e19b9bd17c3985e2552f0e78e569c9bba))
* **tasks:** patch tenant queue schema compatibility ([7d76a88](https://github.com/zuohuadong/supacloud/commit/7d76a883c278feef1184e6e8a8dc683aac68db56))
* tolerate sdk proxy background auth introspection failures ([b28564c](https://github.com/zuohuadong/supacloud/commit/b28564c92d9d0fca24eecfd920a198d9baa2776b))
* use direct GoTrue port instead of HTTPS API URL to avoid self-signed cert errors ([e531b7c](https://github.com/zuohuadong/supacloud/commit/e531b7ca510537b87b50da2fbcdf43247f44d06d))
* **web-console:** restore settings and task management UI ([c7c1e7d](https://github.com/zuohuadong/supacloud/commit/c7c1e7dacb82b427ec59d84aa5574ab30a524128))


### Elegance & Refactoring

* **api:** standardize error payload schemas across all routes for Stripe parity ([17a8164](https://github.com/zuohuadong/supacloud/commit/17a8164c0f39eaf318b4e8961ec67f0b26f9e32d))
* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([29a71da](https://github.com/zuohuadong/supacloud/commit/29a71da7ddbc326f0b16b7eeb4bb159784e347c7))
* **core:** use resolveDbName and parameterized queries for schema routing and postgres reflection ([177ef72](https://github.com/zuohuadong/supacloud/commit/177ef72275778d091a616f69a836efd87895053e))
* **edge-functions:** migrate version artifacts into internal revisions ([bd475aa](https://github.com/zuohuadong/supacloud/commit/bd475aa89989eea6a94668362b41b7fbee050765))
* **queue:** remove legacy pg-listen implementation ([ca186df](https://github.com/zuohuadong/supacloud/commit/ca186df82178acf6611226645b7d27d038ba6071))
* **realtime:** revert native realtime and restore official docker integration ([861377f](https://github.com/zuohuadong/supacloud/commit/861377f33569c28e637629d59234db22b2936560))
* remove legacy sql result alias ([d9c85e3](https://github.com/zuohuadong/supacloud/commit/d9c85e3916de88bb38b86e943a63a903789379bd))


### Performance Improvements

* reduce management hot path load ([2309d46](https://github.com/zuohuadong/supacloud/commit/2309d46b5f4ecfaad69742dcc7bfe80834615afe))


### Miscellaneous Chores

* align error codes and resolve DB roles in management API ([90cffb5](https://github.com/zuohuadong/supacloud/commit/90cffb50fbec47665c284b91407844322fe4f336))
* bump version (+0.0.1) for management-api and mcp-server ([c94f4af](https://github.com/zuohuadong/supacloud/commit/c94f4af59caf2423d422a99a99aa8fbc6dff7709))
* cleanup scratch files and commit modified files ([0598301](https://github.com/zuohuadong/supacloud/commit/0598301d11d550f677667bf14c470284cecd7b5d))
* **deps:** bump @svadmin/core in /packages/management-api ([#81](https://github.com/zuohuadong/supacloud/issues/81)) ([31a67a9](https://github.com/zuohuadong/supacloud/commit/31a67a91d39662a4bbe07d2413ec38c347e2f357))
* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/management-api ([#86](https://github.com/zuohuadong/supacloud/issues/86)) ([f3b2e58](https://github.com/zuohuadong/supacloud/commit/f3b2e58119e817e2a859d54aaf1c51cd41d7946e))
* flush remaining test suite fixes and project modifications ([686ad4b](https://github.com/zuohuadong/supacloud/commit/686ad4bb59b1e087c9bf621d9663b259f0f33d27))
* **management-api:** translate all queue worker comments to English ([406e693](https://github.com/zuohuadong/supacloud/commit/406e6937e014d751f99f67fa435000441a87f863))
* **management-api:** translate all remaining Chinese comments to English ([c1d5670](https://github.com/zuohuadong/supacloud/commit/c1d567063e99a47eefb38f8d00e89a6915e4a057))
* push all accumulated compliance and runtime integrations ([8a6fec0](https://github.com/zuohuadong/supacloud/commit/8a6fec02a010bc035670181c3394333325e891a3))
* release main ([4e7f2a6](https://github.com/zuohuadong/supacloud/commit/4e7f2a620baed1671e5d7005fc1d8b587982f208))
* release main ([3b1237f](https://github.com/zuohuadong/supacloud/commit/3b1237f22412a4485de2c4af21e6fd62babde48c))
* release main ([d6bd16a](https://github.com/zuohuadong/supacloud/commit/d6bd16a00f934b0c0c84110e7239abf942ab791e))
* release main ([dd7c341](https://github.com/zuohuadong/supacloud/commit/dd7c341b6b67b0b5c08140d67214a201cdc183d4))
* release main ([6688e2a](https://github.com/zuohuadong/supacloud/commit/6688e2ae64e6a80164a87f43cf0cdf85d862657f))
* release main ([f6bcb28](https://github.com/zuohuadong/supacloud/commit/f6bcb289706b6f06dbd914e3c9e0e34ea1b5cdbc))
* release main ([2133e72](https://github.com/zuohuadong/supacloud/commit/2133e7297156f2a16f155aaecaa04061acd8dbba))
* release main ([425f7da](https://github.com/zuohuadong/supacloud/commit/425f7da9d8816edab8a7a71d9ac95f1d6cf06e44))
* release main ([0355c8b](https://github.com/zuohuadong/supacloud/commit/0355c8befe2755b2a4e4d72c71a76123e1a7b6b8))
* release main ([14cc502](https://github.com/zuohuadong/supacloud/commit/14cc5024e876f5f7cb923d4306458acf3d004449))
* release main ([7537614](https://github.com/zuohuadong/supacloud/commit/7537614cbe0428dc53c44d4e47129938f99d55a2))
* release main ([bbc5871](https://github.com/zuohuadong/supacloud/commit/bbc58717a7377d6200b272cba70a402ae4971e2e))
* release main ([f0b4377](https://github.com/zuohuadong/supacloud/commit/f0b437729739e80d3acd7fb23c49624a2d96dcee))
* release main ([8b3d432](https://github.com/zuohuadong/supacloud/commit/8b3d4327ecf5e80ce091489a652108cbaa4b09b5))
* release main ([51e6d88](https://github.com/zuohuadong/supacloud/commit/51e6d882f5aaf4a20ddba2597df748647d898c6e))
* release main ([19b57d6](https://github.com/zuohuadong/supacloud/commit/19b57d655005f78d914f1b8ee61632067e87f8e7))
* release main ([7924b79](https://github.com/zuohuadong/supacloud/commit/7924b79abf2d1cab65026dbff344b7b6a20a8bfe))
* release main ([e229440](https://github.com/zuohuadong/supacloud/commit/e2294400adc88ad4ceebf5f5fdc67a57ed38334a))
* release main ([f86eac7](https://github.com/zuohuadong/supacloud/commit/f86eac758cc98a0a3fe8688f31ec34139be015a6))
* release main ([b6e4a0d](https://github.com/zuohuadong/supacloud/commit/b6e4a0d3f71b76248cfac5e9780984dd91ac39c6))
* release main ([9354c26](https://github.com/zuohuadong/supacloud/commit/9354c26bb259a9a1b89fdbdbf28a2b1b2c540af0))
* release main ([237cb3e](https://github.com/zuohuadong/supacloud/commit/237cb3ed1be202291f43653f533784a8c035e337))
* release main ([62a5a31](https://github.com/zuohuadong/supacloud/commit/62a5a315685c1bb3c308b45975f899cccd12b844))
* release main ([17f4b3a](https://github.com/zuohuadong/supacloud/commit/17f4b3a8883e241dd874836a004f2258efa490af))
* release main ([c572c9e](https://github.com/zuohuadong/supacloud/commit/c572c9ed5c2cab7b86a7f222f7b72912dc9f6e7e))
* release main ([bd45ae9](https://github.com/zuohuadong/supacloud/commit/bd45ae9daa1815d9c4b7a9c0888865d8e1bdb4b7))
* release main ([afb147c](https://github.com/zuohuadong/supacloud/commit/afb147c118cbe967ea8d60c826ae3553e0ea96e0))
* release main ([b6882d4](https://github.com/zuohuadong/supacloud/commit/b6882d4bce2b7add34022481a8ce09d02194ae42))
* release main ([ea97458](https://github.com/zuohuadong/supacloud/commit/ea97458072ef45486dd34948f61a03a404238e63))
* release main ([847e8f3](https://github.com/zuohuadong/supacloud/commit/847e8f3d26d570cdd36e2a87f25a63cf34fb5398))
* release main ([86f2d95](https://github.com/zuohuadong/supacloud/commit/86f2d95fe4dae6528eb1e4945846db413e0696c3))
* release main ([1bca726](https://github.com/zuohuadong/supacloud/commit/1bca72644a7d79dc91335c2146196fc109814877))
* release main ([87a7fc5](https://github.com/zuohuadong/supacloud/commit/87a7fc5fd94492fee00dc8639025548f3f51bef4))
* release main ([67cc94b](https://github.com/zuohuadong/supacloud/commit/67cc94b2722f4949577c9b6791c81df25632ecf5))
* release main ([cff457b](https://github.com/zuohuadong/supacloud/commit/cff457bdf2bc8584b154952162d0e5c621d13a87))
* release main ([608b396](https://github.com/zuohuadong/supacloud/commit/608b3963c1010c8cde63d42cd0f2a24d06a1e15e))
* release main ([65e28b5](https://github.com/zuohuadong/supacloud/commit/65e28b57270c313813cf5aea7f6385a7795623cf))
* release main ([a7d687f](https://github.com/zuohuadong/supacloud/commit/a7d687f39cea00f70dae78e10457d8708819e823))
* release main ([b4f8a93](https://github.com/zuohuadong/supacloud/commit/b4f8a935f2ea3353ca600667f3f429f003ffa208))
* release main ([3209d62](https://github.com/zuohuadong/supacloud/commit/3209d627dee3c616410c7d344a0214d1b1a8e628))
* release main ([5d65e29](https://github.com/zuohuadong/supacloud/commit/5d65e296f0ff5db2df3e72147ab67ad8df7554de))
* release main ([5482646](https://github.com/zuohuadong/supacloud/commit/5482646ff7e300d620811fdc0186a9821ebbdb28))
* release main ([c651ce5](https://github.com/zuohuadong/supacloud/commit/c651ce5093164409134d67ca264d71219c8c1f30))
* release main ([97e23fc](https://github.com/zuohuadong/supacloud/commit/97e23fcf4f87521e54e0ef84bb8d1466ce44c7ea))
* release main ([e8f9dc3](https://github.com/zuohuadong/supacloud/commit/e8f9dc37135e8e32da71d9ea51926f9ac9641c8a))
* release main ([6de326e](https://github.com/zuohuadong/supacloud/commit/6de326e3fa82d41b997f7004c46db1d5923381e4))
* release main ([02a4a21](https://github.com/zuohuadong/supacloud/commit/02a4a21936c2b536c57b207edd85f9c76c3cd7a7))
* release main ([e3ca779](https://github.com/zuohuadong/supacloud/commit/e3ca779c5b77188c009c92e619543e36b27d559b))
* release main ([fb5e6f7](https://github.com/zuohuadong/supacloud/commit/fb5e6f7ae0dc1f74802bbdbd97d66b6aa04d52ff))
* release main ([bbcd637](https://github.com/zuohuadong/supacloud/commit/bbcd6370f559448e5e8cfc4679b949e8e4a2fdeb))
* release main ([34a2d74](https://github.com/zuohuadong/supacloud/commit/34a2d74737f627dac011eb88872d9754fa5b6a1e))
* release main ([a8dd5ae](https://github.com/zuohuadong/supacloud/commit/a8dd5ae146b736029568ed47a82c16932304f47b))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([86f5978](https://github.com/zuohuadong/supacloud/commit/86f5978cf56826143493442305c49e1eeb4e4105))
* release main ([27ea761](https://github.com/zuohuadong/supacloud/commit/27ea761d62381ecf32fa0563b17c83b9e6943561))
* release main ([6575ad3](https://github.com/zuohuadong/supacloud/commit/6575ad378405d2435784556c113eff8583a9317f))
* release main ([18b513f](https://github.com/zuohuadong/supacloud/commit/18b513f47ccbfd3ed5c3279d751924b617f7e127))
* release main ([854f4ac](https://github.com/zuohuadong/supacloud/commit/854f4ac060bc11343bb45c52ad5ea4e6d3b4a11b))
* release main ([31b095c](https://github.com/zuohuadong/supacloud/commit/31b095c43748f28bc1422a077df320d95e543175))
* release main ([870112e](https://github.com/zuohuadong/supacloud/commit/870112e8b4314f334b5007a7d148f4fd965a242d))
* release main ([cb5a91c](https://github.com/zuohuadong/supacloud/commit/cb5a91c2fbb230e42a204d060bd5b3158654eb93))
* release main ([83229a7](https://github.com/zuohuadong/supacloud/commit/83229a71488b1de5f33105ab53f3be31bdefb4d9))
* release main ([e9101e0](https://github.com/zuohuadong/supacloud/commit/e9101e0120f7ccb84ac7584051c7f556bbdf84a6))
* release main ([3aad1b2](https://github.com/zuohuadong/supacloud/commit/3aad1b20a67ec2cb0c782f63fa7a95e01e6b8eaa))
* release main ([9d84e39](https://github.com/zuohuadong/supacloud/commit/9d84e39ea4fb5ffa9cfb90b9d5c917a65eca774d))
* release main ([ec63fb2](https://github.com/zuohuadong/supacloud/commit/ec63fb24cc1e5589d7a3db04340956b26feabe04))
* release main ([e014f72](https://github.com/zuohuadong/supacloud/commit/e014f7292b04f5b7490f0e13b2591009b9201d97))
* release main ([44d8344](https://github.com/zuohuadong/supacloud/commit/44d8344d36e813ac22c179ae5c4ed643b970bbb9))
* release main ([177be2a](https://github.com/zuohuadong/supacloud/commit/177be2a31983509e5262ca289136c4b078c8b8c3))
* release main ([5bffa54](https://github.com/zuohuadong/supacloud/commit/5bffa5453d2d9d8eeccd0f5a861ffc08ab0aa724))
* release main ([1175844](https://github.com/zuohuadong/supacloud/commit/1175844cbcbca91e9a5fbde14433ae016d756e41))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([91ab682](https://github.com/zuohuadong/supacloud/commit/91ab6821ccd527283000ad9d85c59ba4db6061a0))
* release main ([7bcb4fb](https://github.com/zuohuadong/supacloud/commit/7bcb4fb720707213d057ef743ba1b4fcf29f49a1))
* release main ([97d3e7b](https://github.com/zuohuadong/supacloud/commit/97d3e7b673c61a6925743754887581e1fb53bdac))
* release main ([c1fb3b8](https://github.com/zuohuadong/supacloud/commit/c1fb3b8757cb80d86b8bde559458f0f5693b0f19))
* release main ([1659cf1](https://github.com/zuohuadong/supacloud/commit/1659cf1de67ecb6cef082717df1769fc204b0942))
* release main ([a23a693](https://github.com/zuohuadong/supacloud/commit/a23a6939233998aa24449826bb001c1402d9ba37))
* release main ([fb49e13](https://github.com/zuohuadong/supacloud/commit/fb49e13f6d7bfe38bf45345840a3a72eb7a17594))
* release main ([95faa91](https://github.com/zuohuadong/supacloud/commit/95faa91498b3f4c8a169bf1f9fdd2d32fad365a2))
* release main ([3333fe8](https://github.com/zuohuadong/supacloud/commit/3333fe8485536a5eb89ff56ea2cea8d1d63024be))
* release main ([0ae1d8f](https://github.com/zuohuadong/supacloud/commit/0ae1d8fd69b730c04bbc5eca67cf3eb993c13285))
* release main ([916dc05](https://github.com/zuohuadong/supacloud/commit/916dc052673f991dc508f8125020b94f86ebc3c2))
* release main ([adc35d5](https://github.com/zuohuadong/supacloud/commit/adc35d57af65a5d0ebc04b144909dc81c3084220))
* release main ([#106](https://github.com/zuohuadong/supacloud/issues/106)) ([c057d26](https://github.com/zuohuadong/supacloud/commit/c057d269c1abb56c5c0df6b1209d8a16c9b5881f))
* release main ([#109](https://github.com/zuohuadong/supacloud/issues/109)) ([87897d6](https://github.com/zuohuadong/supacloud/commit/87897d61a305d4fe1350b74a60507a222492aab3))
* release main ([#111](https://github.com/zuohuadong/supacloud/issues/111)) ([e136d89](https://github.com/zuohuadong/supacloud/commit/e136d896020555aee7472f1d27b2d0215c98cd2e))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([58492af](https://github.com/zuohuadong/supacloud/commit/58492afd48273e018bf0df202ab9d7e0a2ac4b79))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([11ff3e7](https://github.com/zuohuadong/supacloud/commit/11ff3e76eeb4f752e51ea3b0b8d6024196f6e99a))
* **release:** bump management-api to 0.8.0 ([4fac643](https://github.com/zuohuadong/supacloud/commit/4fac6430d1f9d395ed0530d784876a3bdf6da8d0))
* **release:** bump unified versions by 0.0.1 ([98dd8ee](https://github.com/zuohuadong/supacloud/commit/98dd8eeaed49ec51fe638a8a8fa72c5bad8c217f))
* **release:** bump version to 0.7.5 ([18c3b41](https://github.com/zuohuadong/supacloud/commit/18c3b4141233fdb47ebd33d78926b7db6cad75ca))
* **release:** bump version to 0.7.6 ([cad136f](https://github.com/zuohuadong/supacloud/commit/cad136f9b95ffe6da7a4b98b1b43bff749adcfc5))
* **release:** bump version to 0.7.7 ([ff94ae8](https://github.com/zuohuadong/supacloud/commit/ff94ae87e6af76b64b03ffb4aefdba0e71af5f6e))
* **release:** bump version to 0.7.8 ([7e15b76](https://github.com/zuohuadong/supacloud/commit/7e15b7671db74a1964e2f845612fc8eb84d06396))
* remove obsolete debug artifacts ([d5fcd34](https://github.com/zuohuadong/supacloud/commit/d5fcd3401eb7d4c71e29922a2ee523ba327d3870))
* setup release-please for automated versioning and update svadmin dependencies ([2f8cd9e](https://github.com/zuohuadong/supacloud/commit/2f8cd9e8c79fbdccc36bf6e37754af212c9d2589))
* **ts:** finish TypeScript 6 typecheck migration ([b34fa1a](https://github.com/zuohuadong/supacloud/commit/b34fa1aa93dff56a1a9347c33f9691098cb708f5))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([3f4df1e](https://github.com/zuohuadong/supacloud/commit/3f4df1e413fb3ee713681701232b15860fec8e0d))

## [0.15.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.14.1...management-api-v0.15.0) (2026-05-15)


### Features

* optimize tenant runtime lifecycle ([c5fcf96](https://github.com/zuohuadong/supacloud/commit/c5fcf962f6f6689400ee920a44d22c35970bb268))


### Bug Fixes

* provision_runtime fails on Ubuntu due to Group=nobody and missing auth schema ([#110](https://github.com/zuohuadong/supacloud/issues/110)) ([0bef1c6](https://github.com/zuohuadong/supacloud/commit/0bef1c6e81578071c7a23cf621f17dc8594881c9))

## [0.14.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.14.0...management-api-v0.14.1) (2026-05-15)


### Bug Fixes

* restore project reprovisions missing resources ([a8b3ec3](https://github.com/zuohuadong/supacloud/commit/a8b3ec3eed145628f5551880f705b2b97b769d1b))

## [0.14.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.8...management-api-v0.14.0) (2026-05-15)


### Features

* **management-api:** add Swagger detail annotations to all 121 route handlers ([02f049c](https://github.com/zuohuadong/supacloud/commit/02f049c515d716edb2fe3ec6a914cfea78235689))


### Bug Fixes

* auth middleware response format mismatch with route schemas ([#107](https://github.com/zuohuadong/supacloud/issues/107)) ([c76a6f8](https://github.com/zuohuadong/supacloud/commit/c76a6f84f3788d754db7f94accf7c178cd6907cb))
* **management-api:** enforce Swagger route coverage ([4ec22db](https://github.com/zuohuadong/supacloud/commit/4ec22db97820ae8b75b73d10d9f659593c842482))
* **management-api:** pin Supabase JS compliance ref ([205e57d](https://github.com/zuohuadong/supacloud/commit/205e57d36409eb58c99db2804b162248d9dbb592))

## [0.13.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.7...management-api-v0.13.8) (2026-05-12)


### Bug Fixes

* **ci:** repair release asset upload ([98d5537](https://github.com/zuohuadong/supacloud/commit/98d5537ad77ab381e42d91ab011cedeea38498f9))

## [0.13.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.6...management-api-v0.13.7) (2026-05-12)


### Bug Fixes

* add function invoke route, repair stale projects, web-console deployment ([dedab66](https://github.com/zuohuadong/supacloud/commit/dedab667e4a200470a1d6c5d4dfada8df17e32ea))
* improve one-click install robustness, add function invoke route, repair stale projects ([5cdbe8a](https://github.com/zuohuadong/supacloud/commit/5cdbe8a0f7800e3b1b1e903976bcc8c33e61d1b1))
* use direct GoTrue port instead of HTTPS API URL to avoid self-signed cert errors ([73f1902](https://github.com/zuohuadong/supacloud/commit/73f19020218aa08e5fcfc430be039cc512833ef6))

## [0.13.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.5...management-api-v0.13.6) (2026-05-11)


### Bug Fixes

* **management-api:** harden storage list metadata parsing ([5b596ff](https://github.com/zuohuadong/supacloud/commit/5b596ff4436a666aec1d232c9858a4173785671e))

## [0.13.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.4...management-api-v0.13.5) (2026-05-10)


### Bug Fixes

* harden management API edge cases ([d938f51](https://github.com/zuohuadong/supacloud/commit/d938f51b52f4762a2c55068b59f23616b9d7df3e))

## [0.13.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.3...management-api-v0.13.4) (2026-05-10)


### Performance Improvements

* reduce management hot path load ([e5f4c82](https://github.com/zuohuadong/supacloud/commit/e5f4c82f58cb1d515c9c6f94d77fe8032ecdbe26))

## [0.13.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.2...management-api-v0.13.3) (2026-05-08)


### Miscellaneous Chores

* **deps:** bump @svadmin/core in /packages/management-api ([#81](https://github.com/zuohuadong/supacloud/issues/81)) ([dd6cba3](https://github.com/zuohuadong/supacloud/commit/dd6cba30a7882e35ec8114e90091f94ec05c47bc))
* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/management-api ([#86](https://github.com/zuohuadong/supacloud/issues/86)) ([49b03f5](https://github.com/zuohuadong/supacloud/commit/49b03f554cadd557595436e7112535f6250d3a2d))

## [0.13.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.1...management-api-v0.13.2) (2026-05-08)


### Bug Fixes

* **installer:** align pigsty supabase install path ([a14e33a](https://github.com/zuohuadong/supacloud/commit/a14e33a7a9b0b44f138c219fcf779a9a8d5cc242))
* **management-api:** reconcile custom domain runtime routes ([6a0b8de](https://github.com/zuohuadong/supacloud/commit/6a0b8def0215407f14508916866944ac54b6225a))

## [0.13.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.13.0...management-api-v0.13.1) (2026-05-08)


### Bug Fixes

* **installer:** derive studio domain from API host ([4d94d49](https://github.com/zuohuadong/supacloud/commit/4d94d49f0e3615e7dfe420dea7cc72ba91fc41d9))

## [0.13.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.19...management-api-v0.13.0) (2026-05-08)


### Features

* **gateway:** manage certificates through Kong ([3d5930f](https://github.com/zuohuadong/supacloud/commit/3d5930fb5eb78ed32fb96b06d0f824446504ae22))

## [0.12.19](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.18...management-api-v0.12.19) (2026-05-07)


### Bug Fixes

* **runtime:** respect ssl config for tenant urls ([d8ace81](https://github.com/zuohuadong/supacloud/commit/d8ace81412b4caa87fe00982539310452faeaaa1))
* **runtime:** respect ssl config for tenant urls ([d0852b2](https://github.com/zuohuadong/supacloud/commit/d0852b2e3d95a1c4ab33a30916df68aa15a41a64))

## [0.12.18](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.17...management-api-v0.12.18) (2026-05-07)


### Bug Fixes

* **edge-runtime:** preserve env for waitUntil tasks ([1e43fbf](https://github.com/zuohuadong/supacloud/commit/1e43fbf6eb22a8fff3218326dae4c6e0b8fb4176))
* **edge-runtime:** preserve env for waitUntil tasks ([424152c](https://github.com/zuohuadong/supacloud/commit/424152c21265e67ec5812453d3cfc2a5ed064b87))

## [0.12.17](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.16...management-api-v0.12.17) (2026-05-06)


### Bug Fixes

* **management-api:** accept serialized routing config ([edb5e4d](https://github.com/zuohuadong/supacloud/commit/edb5e4d329e255e22ee48c5c8bab7b6c833ad2ac))
* **tasks:** allow invoker jwt to read task detail ([e99cf7b](https://github.com/zuohuadong/supacloud/commit/e99cf7b1e7994f738a446410ca0f5f5ac98f5042))

## [0.12.16](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.15...management-api-v0.12.16) (2026-05-06)


### Bug Fixes

* **install:** skip legacy supabase compose stack ([4bcf1fa](https://github.com/zuohuadong/supacloud/commit/4bcf1faacc036ddf55aa17c5124ca87e2d8083fa))

## [0.12.15](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.14...management-api-v0.12.15) (2026-05-04)


### Bug Fixes

* **pigsty:** align 4.3 upgrade with supacloud storage defaults ([e3e6881](https://github.com/zuohuadong/supacloud/commit/e3e68818aad04c9d967d83d05a03cb58331bf453))

## [0.12.14](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.13...management-api-v0.12.14) (2026-05-04)


### Bug Fixes

* **security:** harden storage and proxy surfaces ([03e0efa](https://github.com/zuohuadong/supacloud/commit/03e0efad117902d014dc855732a0d337bce1c764))

## [0.12.13](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.12...management-api-v0.12.13) (2026-05-01)


### Bug Fixes

* **gateway:** include hosted frontend origins in cors ([672b764](https://github.com/zuohuadong/supacloud/commit/672b764ad066ad5751ec98210175fdd9053b9a5a))

## [0.12.12](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.11...management-api-v0.12.12) (2026-04-29)


### Bug Fixes

* **ci:** provide websocket for sdk compliance ([26ffa43](https://github.com/zuohuadong/supacloud/commit/26ffa437772b99d3fb02fc770c3097e24414d012))
* **ci:** retry official cli bootstrap downloads ([420f0ad](https://github.com/zuohuadong/supacloud/commit/420f0ada19af72b74b6b981979098603551cc6d2))

## [0.12.11](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.10...management-api-v0.12.11) (2026-04-29)


### Bug Fixes

* **edge-runtime:** inject Bun function env ([54aefe5](https://github.com/zuohuadong/supacloud/commit/54aefe576cb351fe2dd37c4a9b8e74ed4c34f517))

## [0.12.10](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.9...management-api-v0.12.10) (2026-04-29)


### Bug Fixes

* **management-api:** expose unmasked runtime env internally ([713702b](https://github.com/zuohuadong/supacloud/commit/713702bb3950e4df9cd5ed18850073e5710fd040))

## [0.12.9](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.8...management-api-v0.12.9) (2026-04-29)


### Bug Fixes

* **management-api:** inject internal supabase runtime secrets ([13c9f15](https://github.com/zuohuadong/supacloud/commit/13c9f15483083e8a14d6c708276f6a322a786992))

## [0.12.8](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.7...management-api-v0.12.8) (2026-04-29)


### Bug Fixes

* **management-api:** harden project queue reliability ([0f857e3](https://github.com/zuohuadong/supacloud/commit/0f857e3e2ec937eaff63d163017fdafb93135027))
* **management-api:** harden storage and background contracts ([d952a86](https://github.com/zuohuadong/supacloud/commit/d952a86fcc112fb8c44c105e82a41f9b5c56790b))

## [0.12.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.6...management-api-v0.12.7) (2026-04-29)


### Bug Fixes

* **management-api:** resolve functions tenants from custom domains ([5baf0d5](https://github.com/zuohuadong/supacloud/commit/5baf0d5ec4e75089228167963d3b96261f2ef75f))

## [0.12.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.5...management-api-v0.12.6) (2026-04-29)


### Bug Fixes

* **management-api:** allow public storage reads on custom domains ([db33913](https://github.com/zuohuadong/supacloud/commit/db33913ed919c63549732a0c4f6d3c98a50f4a45))

## [0.12.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.4...management-api-v0.12.5) (2026-04-28)


### Bug Fixes

* **management-api:** grant postrust authenticator database access ([f64e7d8](https://github.com/zuohuadong/supacloud/commit/f64e7d8988293dd8cec0626147e819532cc9c086))

## [0.12.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.3...management-api-v0.12.4) (2026-04-28)


### Bug Fixes

* **management-api:** grant auth roles tenant database access ([196ec92](https://github.com/zuohuadong/supacloud/commit/196ec922bd876bf42081e1fbfbb5ad28f84f710e))
* **management-api:** isolate background auth encryption regression ([d447a84](https://github.com/zuohuadong/supacloud/commit/d447a847177f23590c35fa721e002d24e893fe8d))
* **management-api:** stabilize encrypted background task regression ([70e4c44](https://github.com/zuohuadong/supacloud/commit/70e4c44c72fad7eb88c0662750b6d4ac56bfcdc8))
* **management-api:** use node random uuid in sdk proxy ([5ceb267](https://github.com/zuohuadong/supacloud/commit/5ceb2671020fea9413d99fca883b11d46271bb31))

## [0.12.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.2...management-api-v0.12.3) (2026-04-28)


### Bug Fixes

* **management-api:** encrypt background task credentials ([7f7b815](https://github.com/zuohuadong/supacloud/commit/7f7b815ceb2b7b5a5f7368772b6483882f0a7b36))

## [0.12.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.1...management-api-v0.12.2) (2026-04-27)


### Bug Fixes

* ship web console with binary upgrades ([c96e44a](https://github.com/zuohuadong/supacloud/commit/c96e44a17aa88948498cbdab7743c1d834a4ba8b))

## [0.12.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.12.0...management-api-v0.12.1) (2026-04-27)


### Bug Fixes

* stabilize edge runtime under binary upgrades ([428453a](https://github.com/zuohuadong/supacloud/commit/428453a0fa15a0cf77e3e7db3939f766ad94cbcb))

## [0.12.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.7...management-api-v0.12.0) (2026-04-27)


### Features

* add queue client api ([1463b8d](https://github.com/zuohuadong/supacloud/commit/1463b8db899c0762e680b3ed1894dfbd5e1463df))
* improve database sql cli workflows ([1d1ac83](https://github.com/zuohuadong/supacloud/commit/1d1ac83d7518f223e048b8caedd1420460b1e70e))


### Bug Fixes

* publish background tasks for realtime ([16582be](https://github.com/zuohuadong/supacloud/commit/16582be1fe7f0a74ea94a31af1d5d0ee526b991e))
* skip missing tenant dbs during realtime reconcile ([300ce92](https://github.com/zuohuadong/supacloud/commit/300ce923eea65e21a280e29954f58a3d4945aa98))


### Elegance & Refactoring

* remove legacy sql result alias ([3565c00](https://github.com/zuohuadong/supacloud/commit/3565c00f197a35e129785cce299ee48b9f91f7b8))

## [0.11.7](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.6...management-api-v0.11.7) (2026-04-27)


### Bug Fixes

* allow supacloud async cors headers ([b27af99](https://github.com/zuohuadong/supacloud/commit/b27af995e9e4ff209df63b72652ca18d25186217))
* materialize juicefs upload streams ([4378f9c](https://github.com/zuohuadong/supacloud/commit/4378f9cab99e9c11f8714a82232de71f7c82a8da))
* materialize storage upload streams ([a55ba02](https://github.com/zuohuadong/supacloud/commit/a55ba02b6735b3df92971d79ede6da01706a92a6))

## [0.11.6](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.5...management-api-v0.11.6) (2026-04-27)


### Bug Fixes

* extend rest proxy timeout ([716839d](https://github.com/zuohuadong/supacloud/commit/716839db4170023e7f4f2044fd9318ac4f84f7b7))

## [0.11.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.4...management-api-v0.11.5) (2026-04-27)


### Bug Fixes

* make production upgrades binary-first ([08e9046](https://github.com/zuohuadong/supacloud/commit/08e9046aa2f91def72b2a8796aa1aeb719240f66))
* support github proxies for binary upgrades ([598269c](https://github.com/zuohuadong/supacloud/commit/598269c26e9a04ea1c7c5dd543c13206c58e5f9d))

## [0.11.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.3...management-api-v0.11.4) (2026-04-25)


### Bug Fixes

* **cli:** push migrations through management API ([cee9927](https://github.com/zuohuadong/supacloud/commit/cee9927d29cb0ef514ae5a33080e6cf1c74bdecc))
* **cli:** push migrations via management api ([5b06fa2](https://github.com/zuohuadong/supacloud/commit/5b06fa249802335fbb3c4e77d3f5cefe8c4336b8))

## [0.11.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.2...management-api-v0.11.3) (2026-04-24)


### Bug Fixes

* harden realtime tasks and data-plane boundaries ([f6bdfd1](https://github.com/zuohuadong/supacloud/commit/f6bdfd1b92d501507e27ad6ed73ecd3b46cc3e97))
* **management-api:** default to port 9090 ([c842879](https://github.com/zuohuadong/supacloud/commit/c842879db34f256651c0845ce70b6f1c7640f329))

## [0.11.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.1...management-api-v0.11.2) (2026-04-23)


### Bug Fixes

* **auth:** accept project service role on management routes ([eac98e5](https://github.com/zuohuadong/supacloud/commit/eac98e557450e997bf2f4a41146f9deaf1230c90))

## [0.11.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.11.0...management-api-v0.11.1) (2026-04-23)


### Bug Fixes

* **functions:** harden runtime routing and diagnostics ([41bade2](https://github.com/zuohuadong/supacloud/commit/41bade2ccef44f581aa1a6c6d0678f912084b6c0))
* **queue:** keep edge functions on dedicated worker ([693b1e3](https://github.com/zuohuadong/supacloud/commit/693b1e30274f426cadb9638ff96b9dba87b98361))

## [0.11.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.5...management-api-v0.11.0) (2026-04-23)


### Features

* **self-host:** add PG18 compose stack and refresh tenant env ([d865bdb](https://github.com/zuohuadong/supacloud/commit/d865bdb96b29ec8abdea6a0e93190d0cbd7d8371))


### Bug Fixes

* **storage:** stream large uploads through kong ([5001aa0](https://github.com/zuohuadong/supacloud/commit/5001aa0ddfb3e8556d5d03d155d677986376a962))
* **web-console:** restore settings and task management UI ([3f7ef75](https://github.com/zuohuadong/supacloud/commit/3f7ef756f3e151a9678f998d8e638f324ab7f77a))

## [0.10.5](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.4...management-api-v0.10.5) (2026-04-20)


### Bug Fixes

* **queue:** migrate foundation worker to stable pg-listen ([fa90fe3](https://github.com/zuohuadong/supacloud/commit/fa90fe3e27238a0f9f79beaa8e881e78ea631c0e))


### Elegance & Refactoring

* **queue:** remove legacy pg-listen implementation ([9707808](https://github.com/zuohuadong/supacloud/commit/9707808c945d214f0f9477df2bfc31d4ce83840e))

## [0.10.4](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.3...management-api-v0.10.4) (2026-04-19)


### Bug Fixes

* **management-api:** set duplex on sdk-proxy test requests ([80f852d](https://github.com/zuohuadong/supacloud/commit/80f852d709294204bb502d537ceaf5ec5f86cf1c))


### Miscellaneous Chores

* release main ([239aea7](https://github.com/zuohuadong/supacloud/commit/239aea7e22bae05cc3c7840bc6c0fd7b322a8862))
* release main ([8d020be](https://github.com/zuohuadong/supacloud/commit/8d020be4e8d374f0cf0498a97e4beb6a88e57fb0))

## [0.10.3](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.2...management-api-v0.10.3) (2026-04-19)


### Bug Fixes

* **management-api:** harden sdk proxy unit test isolation ([4a5fd35](https://github.com/zuohuadong/supacloud/commit/4a5fd353ad8c25003c2f37d8c582c682c2acf81c))

## [0.10.2](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.1...management-api-v0.10.2) (2026-04-19)


### Bug Fixes

* **edge-runtime:** keep embedded child restarting ([7ca588a](https://github.com/zuohuadong/supacloud/commit/7ca588ad211c28c3f7ddff9b550d3fdb304d1feb))
* **realtime:** connect tenants with admin database credentials ([e1ae210](https://github.com/zuohuadong/supacloud/commit/e1ae210134942c04d4d5a4dbdc6d46e6f154d245))
* **realtime:** proxy websocket traffic via management ws ([de062c0](https://github.com/zuohuadong/supacloud/commit/de062c08bd543c5867f2fe592f815ea735c8bb95))
* **realtime:** reconcile missing tenants and use valid enc key ([5cc41df](https://github.com/zuohuadong/supacloud/commit/5cc41df549ca6a8ee18bd06a7d090d4ebaa41738))
* **realtime:** reconcile tenant schema privileges ([f2dc5b7](https://github.com/zuohuadong/supacloud/commit/f2dc5b703dd9c7b64041af07e419c8f42e5a2c24))
* **realtime:** route websocket through root proxy ([73f6501](https://github.com/zuohuadong/supacloud/commit/73f6501f2fd4b5653752767dcb57b14623e9ad51))
* **realtime:** sign tenant reconcile admin tokens correctly ([03c3207](https://github.com/zuohuadong/supacloud/commit/03c320787b1bdaef0ef05de81a5f350108d0fd7f))
* **realtime:** use node crypto for admin JWT signing ([601e951](https://github.com/zuohuadong/supacloud/commit/601e951d76548131b02404319c68d4224a627df8))


### Miscellaneous Chores

* **ts:** finish TypeScript 6 typecheck migration ([5e2ae90](https://github.com/zuohuadong/supacloud/commit/5e2ae9024cf356eb6892402a62bf4036b8ad00dc))

## [0.10.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.10.0...management-api-v0.10.1) (2026-04-18)


### Bug Fixes

* **edge-runtime:** avoid double-managed runtime restarts ([5a27175](https://github.com/zuohuadong/supacloud/commit/5a271758fff9bbe008f8d8aade559e4d8dffab3e))
* **gateway:** preserve functions proxy path prefix ([f51bb1f](https://github.com/zuohuadong/supacloud/commit/f51bb1fa76be90ead2b065802650a14121f79b36))
* **proxy:** forward function POST bodies with duplex ([7784522](https://github.com/zuohuadong/supacloud/commit/7784522331003fd97ab04b62ace90035eb79d385))
* **routing:** unify tenant domain and port resolution ([5911e97](https://github.com/zuohuadong/supacloud/commit/5911e97cc39007ceea95a79b3c4b6d4db7a2b344))
* **tasks:** patch tenant queue schema compatibility ([370adfa](https://github.com/zuohuadong/supacloud/commit/370adfa6009dc72d956a47e3c69e9cda99acd7f0))


### Elegance & Refactoring

* **edge-functions:** migrate version artifacts into internal revisions ([e9c0890](https://github.com/zuohuadong/supacloud/commit/e9c0890013bb23b0189dd089c3e7d79507ee37b2))

## [0.10.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.9.1...management-api-v0.10.0) (2026-04-17)


### Features

* **tasks:** deploy background task and message queue features to servers ([e66cdac](https://github.com/zuohuadong/supacloud/commit/e66cdac9c34f34990de5675ca75bfca9894cc3b4))
* updates and fixes based on recent local changes ([449c710](https://github.com/zuohuadong/supacloud/commit/449c71089721658d25737ac7df1c196b3bc9bb1d))


### Bug Fixes

* **db:** remove index creation from ddlQuery to avoid execution failure on partial schema ([23a4546](https://github.com/zuohuadong/supacloud/commit/23a45468d6316b0550683e046560a6768e770890))
* **db:** use sql.unsafe for sequential DDL execution to prevent prepared statement errors ([5e255c6](https://github.com/zuohuadong/supacloud/commit/5e255c690358e91f76507f522b8490b3cad02083))
* **deps:** remove dredd, upgrade MCP SDK, override hono/path-to-regexp to eliminate 26 audit vulnerabilities ([695ef77](https://github.com/zuohuadong/supacloud/commit/695ef770b48f50174546f683294841da90e63223))
* **tasks:** avoid malformed array literal issue in unsafe sql binding for ANY() ([cb2630a](https://github.com/zuohuadong/supacloud/commit/cb2630aa89ed8b2910965682d2724e971582fe7f))

## [0.9.1](https://github.com/zuohuadong/supacloud/compare/management-api-v0.9.0...management-api-v0.9.1) (2026-04-14)


### Bug Fixes

* **auth:** restore empty string fallback for OpenAPI enum compliance ([f62da87](https://github.com/zuohuadong/supacloud/commit/f62da87304c3526fe50cf1684ff115e2975fac11))
* **openapi:** satisfy strict schema enums and ref length requirements ([9f47811](https://github.com/zuohuadong/supacloud/commit/9f47811e8a834cced46e8946b620f233c41e2973))
* **openapi:** use predefined enums for missing auth config providers instead of empty strings ([b2ebf64](https://github.com/zuohuadong/supacloud/commit/b2ebf647f4bb69d90e9745e6a3c8435f52e3d310))


### Miscellaneous Chores

* cleanup scratch files and commit modified files ([328a728](https://github.com/zuohuadong/supacloud/commit/328a7285b5956693105c7d1086338e53194cf013))

## [0.9.0](https://github.com/zuohuadong/supacloud/compare/management-api-v0.8.0...management-api-v0.9.0) (2026-04-14)


### Features

* add /auth/session API for Studio auth support ([0235e89](https://github.com/zuohuadong/supacloud/commit/0235e89352b545c231ea62e71e698f7e90f519da))
* add ACME SSL support for Angie ([b6c94fa](https://github.com/zuohuadong/supacloud/commit/b6c94fa5b9dc061969dd0568f0e0df9cc0d70b5f))
* add CI/CD integration, Bun SSR support, and multi-project Kong routing ([fc88b53](https://github.com/zuohuadong/supacloud/commit/fc88b533dd75b40e035de6cf97837a088f507bd8))
* add CLI project management commands ([11110b3](https://github.com/zuohuadong/supacloud/commit/11110b3744d92947b4b1335c81ae581c64d1ac2d))
* add complete Studio Cloud API compatibility layer ([741e1ab](https://github.com/zuohuadong/supacloud/commit/741e1ab28046985d3ae610f0d2e67f2c54398d21))
* add connection_count to project database info ([bfa0da3](https://github.com/zuohuadong/supacloud/commit/bfa0da38ec0c6c2e6455384f7d51c3018f179aa0))
* add deploy API and remove sensitive info ([f41e56e](https://github.com/zuohuadong/supacloud/commit/f41e56e9c70b147063e006d7f3be4b60712ea19e))
* add MCP settings page in Web Console platform sidebar ([150a7b0](https://github.com/zuohuadong/supacloud/commit/150a7b051b026aa4ea85827cdb8790a7660ce619))
* add OAuth providers, frontend hosting service and ECC SSL support ([f9f5b40](https://github.com/zuohuadong/supacloud/commit/f9f5b4076fe55f36a30ad7f8e247f6065eb57886))
* add pg-listen LISTEN/NOTIFY for event-driven task processing, bump v0.5.3 ([35fb9cc](https://github.com/zuohuadong/supacloud/commit/35fb9cc8041387083eb7fdca90098812fc3be88f))
* add Realtime service with multi-tenant support, update Kong gateway with /realtime/v1 route ([28eed96](https://github.com/zuohuadong/supacloud/commit/28eed96d8da0c72563aa1283ee78036182fb641c))
* add Signed URLs, TUS resumable upload, and Edge Functions SDK compatibility ([cdaeca1](https://github.com/zuohuadong/supacloud/commit/cdaeca12094796ac92f38114cf23b6728e63a057))
* add Studio auth API routes (/platform/auth/user, /platform/subscription) ([5ce339e](https://github.com/zuohuadong/supacloud/commit/5ce339e2c33509ebae462c830c12bd3b63ad4624))
* add Studio compatibility routes (/platform/projects, /platform/profile) ([89f8f6b](https://github.com/zuohuadong/supacloud/commit/89f8f6b566b6955c24e679da3661f75520144aad))
* add supabase-js SDK compatible storage routes, update Kong gateway to route /storage/v1 to management API ([007928f](https://github.com/zuohuadong/supacloud/commit/007928f7f3410b7887a1e0b880762a6bd8f581ef))
* align studio api with official types and fix dockerfile build with bun ([cae9a5e](https://github.com/zuohuadong/supacloud/commit/cae9a5e93c0cd475476ac11cb7bc1cd009133cb4))
* **api:** complete architecture hardening and Elysia schema validation implementation ([5d93b9a](https://github.com/zuohuadong/supacloud/commit/5d93b9ad1303efda36a3069e208096c5187f70ed))
* **auth:** add platform login/signup/logout endpoints for Studio ([bbf356d](https://github.com/zuohuadong/supacloud/commit/bbf356d7a91bd8680bba21595f02bac69f90c1b5))
* **auth:** add Webhooks, SSO/SAML, and MFA management APIs for Studio parity ([8962502](https://github.com/zuohuadong/supacloud/commit/89625027ccd487e7b6e05edeaaeee597b8270898))
* **auth:** implement proper admin authentication ([7485e1a](https://github.com/zuohuadong/supacloud/commit/7485e1ace591ccbd6eb59e4317bd51375b1fe54e))
* **auth:** migrate edge function templates to Deno.serve() API ([35458c6](https://github.com/zuohuadong/supacloud/commit/35458c625ed4855b1575d1530b718fc3a4076123))
* **auth:** use environment variables for admin credentials ([4e4b499](https://github.com/zuohuadong/supacloud/commit/4e4b499731e409369ea9f7fab8ea79d137d1ee95))
* **cli:** add postgres config, pooler, network-restrictions, and storage policies endpoints ([83f5629](https://github.com/zuohuadong/supacloud/commit/83f5629333738661b791a1f32fa057cad601d0f7))
* complete v3-v9 comprehensive compliance audit and bump version 0.0.1 ([8e3ac9f](https://github.com/zuohuadong/supacloud/commit/8e3ac9f5285611d2366bc0f652827befce822cde))
* **core:** harden realtime scale limits, dynamic PK resolution, and log retrieval ([4c83505](https://github.com/zuohuadong/supacloud/commit/4c83505dac2636c14072de29188bab53c54ed321))
* **core:** integrate official walrus architecture to realtime schema ([824d88d](https://github.com/zuohuadong/supacloud/commit/824d88dcf5ecf093027d9509af12b47ea0c1a3d4))
* **core:** Native Supabase compatibility fixes for Realtime, Storage RLS, and Edge Functions ([44ba883](https://github.com/zuohuadong/supacloud/commit/44ba8836347e8c2d04911330cd4bb8546eed71e5))
* custom domain support, edge-runtime auto-deps, test fixes ([3fb55a9](https://github.com/zuohuadong/supacloud/commit/3fb55a950d262da432e5eaa29fd455135709491a))
* deploy imaginary, rewrite storage with Bun.S3 + image transform API ([532aa29](https://github.com/zuohuadong/supacloud/commit/532aa29d8296defe9e83cef39f17dfe50eaa12b4))
* **edge-functions:** implement per-function verify_jwt configuration ([d9e060b](https://github.com/zuohuadong/supacloud/commit/d9e060b68f89ddca5e87e59bfb4c34f9f4e49c4f))
* **edge-runtime:** merge Deno.serve() compatibility into WorkerPool sandbox ([25feca2](https://github.com/zuohuadong/supacloud/commit/25feca24a09287bcb34866b5923cc676a67ba60a))
* **edge-runtime:** natively expose core SUPABASE_* variables to Deno function sandbox ([0d3022d](https://github.com/zuohuadong/supacloud/commit/0d3022d7515129366fd06908ca39f255e1e81f79))
* **edge:** module cache invalidation on deploy + Angie CORS template ([456df57](https://github.com/zuohuadong/supacloud/commit/456df57c65876aa80adea84d545a9ae4a6d2d274))
* **edge:** server-side Bun.build() bundling pipeline + multi-file bundle deploy ([4010992](https://github.com/zuohuadong/supacloud/commit/401099230b49a9ba08f5ef4cee6beab143d02b37))
* embed Streamable HTTP MCP endpoint with JWT token system, v0.5.5 ([9e7bc7e](https://github.com/zuohuadong/supacloud/commit/9e7bc7e294e5829bb53e39840d1928143ee68276))
* expand MCP server with 17 new tools (auth/storage/org/tasks), bump v0.5.4 ([0aece2a](https://github.com/zuohuadong/supacloud/commit/0aece2a0ab18b796f86357046fa478f16b5e708e))
* **extensions:** expand auto-install whitelist with pg_cron, pgvector, postgis, pgaudit ([031edf1](https://github.com/zuohuadong/supacloud/commit/031edf19af077336a477050e3ad5bfa5e2903bf5))
* implement real service health checks using systemd ([6769e70](https://github.com/zuohuadong/supacloud/commit/6769e70ee70af7c0378dd52df77867266e256264))
* integrate web-console with Management API for /admin route ([12ab321](https://github.com/zuohuadong/supacloud/commit/12ab3212e33678f356c0327fd9eb9e859f9763a2))
* **management-api:** abstract realtime tenant routing and config fallbacks for sdk parity ([2bf0165](https://github.com/zuohuadong/supacloud/commit/2bf0165531d84dc831b615ccb5668d776b8b00de))
* **management-api:** add MCP project isolation, schema introspection, and AI SQL tools ([5c3f0ab](https://github.com/zuohuadong/supacloud/commit/5c3f0ab6357d64f0a72f660f8035bf6d4e8a1db8))
* **management-api:** add tenant-scoped custom path rate limiting via Kong ([511d702](https://github.com/zuohuadong/supacloud/commit/511d702361c00770efd43315b8b6756bf8392878))
* **management-api:** add web console tasks tracking & custom rate limits UI ([2f6baa1](https://github.com/zuohuadong/supacloud/commit/2f6baa120d9bf9c0ecbb6d20c7071eada5756595))
* **management-api:** implement Postgres LISTEN/NOTIFY queue worker for AI & MQTT events ([cca34a9](https://github.com/zuohuadong/supacloud/commit/cca34a955d33547292444e3fcf04b712f839f4f7))
* **management-api:** implement S3 fetch adapter and improve shared CI database routing ([3c4cd1b](https://github.com/zuohuadong/supacloud/commit/3c4cd1b71668507c0be60761ae2ae4c8277c208c))
* **management-api:** use async getProjectRef and update edge runtime config to use external config.ts bindings ([e38abdb](https://github.com/zuohuadong/supacloud/commit/e38abdb7290a4e9b635f79a3dc5a6acdd3cffc35))
* **mcp:** add supreme capability pack (mock data, security audit, slow queries, edge functions) ([00c5b7c](https://github.com/zuohuadong/supacloud/commit/00c5b7c883cfd6a734e9aa9e769a1398b7c94b68))
* **mcp:** expose edge function logs and update tools documentation ([046956f](https://github.com/zuohuadong/supacloud/commit/046956f6959b57610fc2e15115513c4bd405fe56))
* **platform:** massive stabilization update across edge-runtime, mcp, routing, and sdk-proxy compatibility ([38f010a](https://github.com/zuohuadong/supacloud/commit/38f010ac111ef2cd098f63c328d2d6e2cebafbe3))
* **proxy:** align management API and realtime service with official Supabase parity ([ca5bc8f](https://github.com/zuohuadong/supacloud/commit/ca5bc8f6fceb3d06e4fcf883b7f79a2e54c8ed17))
* **realtime:** enrich LISTEN/NOTIFY triggers with full OLD/NEW records and auto-attach DDL event trigger ([abf10ce](https://github.com/zuohuadong/supacloud/commit/abf10ce665a883302f97634a4c94e32fe9d08809))
* **realtime:** replace docker realtime dependency with native SupaCloud Elysia implementation ([c12f986](https://github.com/zuohuadong/supacloud/commit/c12f9864b0a8ede034f56d119c0145a325599a56))
* refactor core management scripts to native typescript services (v0.3.23) ([2b8ffd8](https://github.com/zuohuadong/supacloud/commit/2b8ffd88a091b9488d96c61a0d55bce0336bd3c0))
* refactor installation & management arch (Shell + Bun Binary) ([3737800](https://github.com/zuohuadong/supacloud/commit/3737800f70010e0fac377071f129a3e55f404daa))
* return real API keys in /v1/projects/:ref from database ([75c00d0](https://github.com/zuohuadong/supacloud/commit/75c00d05832406f286000c37f5639758cf1e5ba4))
* return real database version and size in /v1/projects/:ref ([37bb3ad](https://github.com/zuohuadong/supacloud/commit/37bb3ad07e64912640f83f6950325d8437b9ab9f))
* **schema:** add Postrust pre-request context + supabase_migrations schema for CLI compatibility ([0faf348](https://github.com/zuohuadong/supacloud/commit/0faf348072997a42f9d5ddb0506ce02a467e8c4e))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([b316f93](https://github.com/zuohuadong/supacloud/commit/b316f938906863fa7563e33ebe92d1ee656c006a))
* **secrets:** auto-inject standard secrets on project creation ([e2c96da](https://github.com/zuohuadong/supacloud/commit/e2c96da4af940cdad4d5e6ab697de44731d83c3e))
* **secrets:** DB-backed project secrets with dynamic runtime injection ([0b06bc6](https://github.com/zuohuadong/supacloud/commit/0b06bc6775adae14060fae7cffe8f2b7c5b14dea))
* **static:** add multi-core cluster mode via SO_REUSEPORT ([e3e1b6c](https://github.com/zuohuadong/supacloud/commit/e3e1b6c15bb4c9e9f8d7796c7730778b05de107f))
* **static:** implement HTTP 206 Range requests and graceful shutdown ([f30adc8](https://github.com/zuohuadong/supacloud/commit/f30adc8c4c8dd93fc91055d02aabf2a6b6b4b8e3))
* **storage:** implement multi-driver adapter and shadow RLS evaluator ([d183d1d](https://github.com/zuohuadong/supacloud/commit/d183d1d68c2ec2d5f053c1dcb136c36043484535))
* **studio:** add auth rewrites and patch auth-provider ([bfec167](https://github.com/zuohuadong/supacloud/commit/bfec16729bdc947a22d8398a689eeec855591376))
* **studio:** add missing API endpoints for Studio compatibility ([1fe6025](https://github.com/zuohuadong/supacloud/commit/1fe6025a3eec2036432f6a8b9eba2f73576f26ed))
* **studio:** implement fully functional pg_cron, table data browser, and live container logs ([6810655](https://github.com/zuohuadong/supacloud/commit/681065598cc5c0502edad7747a84f2dbfa0c45be))
* **studio:** real TypeScript type generation and pg_stat usage metrics ([d38b846](https://github.com/zuohuadong/supacloud/commit/d38b8462b2ce6f450408b58f947a87faab121f79))
* **supacloud:** UI/UX optimization, CORS resolution, and AI agent breadcrumbs ([def0c30](https://github.com/zuohuadong/supacloud/commit/def0c30fe63502a6717a760f19d98c0962ba76ab))
* support custom domain for projects ([1baf485](https://github.com/zuohuadong/supacloud/commit/1baf48540321f41abea30b1b574bb3bef4f7a6c6))
* **system:** add realtime CDC prerequisites setup and imaginary proxy enhancements ([f826345](https://github.com/zuohuadong/supacloud/commit/f8263452c955f50297b2ee1b0aec0732d1be09aa))
* v0.4.0 - SupaCloud Pages hosting, Platform Management, Studio login auth ([dc53e9d](https://github.com/zuohuadong/supacloud/commit/dc53e9df13006c01cc82d381da023e8e4c55325c))
* **v0.5.1:** add provider toggle switch, ignore .claude/.agents ([b89f4c9](https://github.com/zuohuadong/supacloud/commit/b89f4c976d6483ea32d6d6cadfdc82a8cbb60751))
* **web-console:** integrate realtime health, custom domains and oauth panels ([b316f93](https://github.com/zuohuadong/supacloud/commit/b316f938906863fa7563e33ebe92d1ee656c006a))


### Bug Fixes

* /platform/projects/default returns first project for Studio compatibility ([e8afdd3](https://github.com/zuohuadong/supacloud/commit/e8afdd3efefe7c095e5e5ea7b43a6d1a4562f445))
* add /api/auth/* route hijack to router.service.ts for Studio auth support ([b38d60a](https://github.com/zuohuadong/supacloud/commit/b38d60aa00c5df0374f1b6f044b3208667e9a232))
* add /platform/ prefix to all Studio routes ([afd7dd1](https://github.com/zuohuadong/supacloud/commit/afd7dd11ff21859a4e8d37eabb44f1719a3b5ae8))
* add /platform/ prefix to pg-meta routes and enhance v1 project details for Studio Settings menu ([7e3a3b9](https://github.com/zuohuadong/supacloud/commit/7e3a3b92441ae73a97dc3b88f6e6da8baa28c2fe))
* add global error handlers to prevent silent crashes and log fatal errors ([940e0eb](https://github.com/zuohuadong/supacloud/commit/940e0eb100c6c0dd9001898d497d50e546db444f))
* align API response format with Studio expectations ([b014b05](https://github.com/zuohuadong/supacloud/commit/b014b053be41c0c796ca4c7839f52318d93aa4b0))
* align vanity-subdomains endpoint to OpenAPI spec and drop @aws-sdk/client-s3 ([6e2c29f](https://github.com/zuohuadong/supacloud/commit/6e2c29f5ead53da0eac0381549df0192760b64b5))
* allow cleanup tasks to run without project existing ([3568c3e](https://github.com/zuohuadong/supacloud/commit/3568c3e01a4b9432c66defdf548dd9a9f60195a4))
* **api:** fix ReferenceError due to Temporal Dead Zone for staticAssetCache ([7203f84](https://github.com/zuohuadong/supacloud/commit/7203f84d1ee25ce783ae97101ef5886ee2ed27ce))
* **api:** natively support tenant JWTs (service_role_key) for authentication on backend ([b9a4910](https://github.com/zuohuadong/supacloud/commit/b9a49108d2c0b4e1131d878d283f685d1a49432b))
* **api:** tolerate empty password and hostname in DATABASE_URL parsing ([c2dffb1](https://github.com/zuohuadong/supacloud/commit/c2dffb13c661d9111ded0ee4b701061ed92348d1))
* **auth,infra:** 401 pre-flight and all-in-one local docker ([b7fb005](https://github.com/zuohuadong/supacloud/commit/b7fb00575e04cfec3a46df4209e214c6016f0bea))
* **auth:** forward pagination and search params to GoTrue for admin list users route ([c111988](https://github.com/zuohuadong/supacloud/commit/c1119884791b65b4918f66bdfb14294570eb468e))
* **auth:** make login/signup body optional for Studio compatibility ([de0b212](https://github.com/zuohuadong/supacloud/commit/de0b212457268523bebddb09af6d6505aee8de8a))
* **auth:** respect mailer_autoconfirm setting when global SMTP is configured ([7db6dbf](https://github.com/zuohuadong/supacloud/commit/7db6dbfb18b4c935c9507a0a324dc089e14a0514))
* **ci:** align test schema with official supabase-js migrations for 100% SDK compatibility ([2113066](https://github.com/zuohuadong/supacloud/commit/2113066d111de419f50b4ca243aaf1cdbce1c6a2))
* **ci:** fix E2E tests db insertion returning undefined and fix missing jwtSecret in CI tests ([a503a59](https://github.com/zuohuadong/supacloud/commit/a503a59cc88ffe6007d680459309cb7daf7880ed))
* **ci:** fix EdgeRuntime 9000 port collision with Minio and prevent Project creation edge crashes ([618fdb3](https://github.com/zuohuadong/supacloud/commit/618fdb30fbfe422754d2208bb080a3d70d8a3552))
* **ci:** make official SDK compliance non-blocking tracking metric ([a89f081](https://github.com/zuohuadong/supacloud/commit/a89f081cef506183dbef7b56097d0b54db53fa31))
* **ci:** remove sql.end() from mid-pipeline compliance scripts to prevent connection poisoning ([e742bb2](https://github.com/zuohuadong/supacloud/commit/e742bb2e508686e22a1de156de5875728d86c142))
* **ci:** repair unit test syntax and SDK parity monorepo compatibility ([423a576](https://github.com/zuohuadong/supacloud/commit/423a5761bb08b2c6abc659a60f810ec8eda4a789))
* **ci:** resolve EdgeRuntime port collision and API schema validation errors in integration tests ([f9c3932](https://github.com/zuohuadong/supacloud/commit/f9c39327898bceef1e5a39d6811adbc04b88dc53))
* **ci:** resolve FK constraint violation in CLI compliance and make all compliance scripts non-blocking ([2eb7671](https://github.com/zuohuadong/supacloud/commit/2eb76719c0b5857c3e2054a3b399df2bf15d1aea))
* **ci:** rewrite CLI compliance tests to use --db-url for self-hosted mode ([8511532](https://github.com/zuohuadong/supacloud/commit/8511532015e9df4c5b8c1e560c3f1fdb61932436))
* **ci:** robust environment flag checks and S3 array buffer type coercions ([6dfa66b](https://github.com/zuohuadong/supacloud/commit/6dfa66b14096a884ab60dce6ee7028e0c624c1ca))
* clean up mcp routes and release ([51fe8f9](https://github.com/zuohuadong/supacloud/commit/51fe8f9b00f8a5c7aa641e8d6b6022a6314e571c))
* **compat:** complete Supabase parity hardening for DB extensions, Signed URLs and API tests ([eec1199](https://github.com/zuohuadong/supacloud/commit/eec11993992c4b98766c4b190fa3286185656c06))
* **compatibility:** address P0, P1, and P2 compatibility issues ([c8b7655](https://github.com/zuohuadong/supacloud/commit/c8b7655ccca65f418877d09766566fc49c4a95c8))
* **compatibility:** address realtime array ids, ws cleanup, and schema dependencies ([973831c](https://github.com/zuohuadong/supacloud/commit/973831c4138e8a174a7d0a5eb443945a55e03336))
* **compat:** make database schema loading idempotent, sync runtime roles, and move upload state to postgres ([5c237a7](https://github.com/zuohuadong/supacloud/commit/5c237a7c8518cb1c41578910d8fc35264faf4baf))
* **compat:** make full supabase schema idempotent, enforce RLS on signed uploads, scope db_user grants, and fix health probe ([3184fa0](https://github.com/zuohuadong/supacloud/commit/3184fa088688971b1a1948831e93c9acb934e5e7))
* **compat:** replace Deno.env.get with bun-native Bun.env[] in edge function templates ([4dd1380](https://github.com/zuohuadong/supacloud/commit/4dd1380fff42d9097b4cce7e36c6b08f1aa9d3cf))
* **compat:** replace postgres driver with native bun:sql for edge auth closures ([411fa1c](https://github.com/zuohuadong/supacloud/commit/411fa1c027b7da86f4b84bec4a20ba03185758cd))
* **compat:** resolve deep semantic deviations spanning Realtime, Auth, and Storage ([6186cc1](https://github.com/zuohuadong/supacloud/commit/6186cc11fe100db23a9c01afabdf1707da307ccc))
* **compat:** resolve Remaining P0 SDK mismatches for Storage response formats ([bedd6e5](https://github.com/zuohuadong/supacloud/commit/bedd6e578895642c44974766d24c444901fc223f))
* **compat:** resolve Remaining P1/P2 Storage and auth issues from Phase 19 audit ([7636cf8](https://github.com/zuohuadong/supacloud/commit/7636cf81b6c465df380ebe2273a5e6e1dd6a261e))
* **compat:** resolve storage runtime metadata fidelity and explicitly link custom provider physical identities using postgres bindings ([60446ed](https://github.com/zuohuadong/supacloud/commit/60446ed22875bbb065735b7b0eb7635c858c315a))
* **compat:** StorageRLS return truthiness, phantom dry-run objects, schema grants order, and Edge JWT_SECRET injection ([11e1b5a](https://github.com/zuohuadong/supacloud/commit/11e1b5a963040e6f54eb617a371a2051b069e320))
* **compat:** use bunjs native postgres import for edge functions instead of deno url ([42265c5](https://github.com/zuohuadong/supacloud/commit/42265c57b4001cb0ce7d821dc88cec3859c07549))
* complete cleanup pipeline for project deletion (runtime → db → router) ([8fd43e1](https://github.com/zuohuadong/supacloud/commit/8fd43e1e2c556a08185612384d43f1375455effb))
* **config:** correct edgeRuntimeInternal default port 9001→9000 ([0ac61b9](https://github.com/zuohuadong/supacloud/commit/0ac61b96682a0d796418d25a8763547216bcc6eb))
* **config:** resolve env file quote-stripping bug that corrupted URLs ([d542b43](https://github.com/zuohuadong/supacloud/commit/d542b43514c9c5a4b7bd09def84a6db4741fad4b))
* **core:** apply full supabase.sql schema during project bootstrap ([928bbd0](https://github.com/zuohuadong/supacloud/commit/928bbd046fc4926ddd1b14cb8415bd6fe0f4e2b6))
* **core:** harden infrastructure, sys roles, and pipeline cleanups ([940c57f](https://github.com/zuohuadong/supacloud/commit/940c57ff48c151e7c1a449a7c61bcabea6c6ee81))
* **db:** add migration to enforce ON DELETE CASCADE on project_tasks FK ([96c7036](https://github.com/zuohuadong/supacloud/commit/96c7036b8e845223816a495c18c076854adc4941))
* **db:** correct missing table generation check for platform_settings in initialization scope ([a02621b](https://github.com/zuohuadong/supacloud/commit/a02621b48f0c99d86f4435c999e01773d7f893da))
* **e2e:** fix storage routing, postrust schema reload, and CI gotrue boot crashes ([7f5145b](https://github.com/zuohuadong/supacloud/commit/7f5145b84ce0d626ff01186ef858c7fd8041d6bb))
* **e2e:** force storage to use postgres global database in proxy mode and debug gotrue boot ([44ca8e5](https://github.com/zuohuadong/supacloud/commit/44ca8e5cecf5d8c15898c14dd300311a7c5eed5f))
* **e2e:** mock task workers and dynamically provision minio bucket in CI via AWS SDK ([be5dd1e](https://github.com/zuohuadong/supacloud/commit/be5dd1e03b1e8a014ecc90e013743a2ff2c938a6))
* **e2e:** resolve 6 CI test failures ([4680754](https://github.com/zuohuadong/supacloud/commit/468075469e5c521fd7781d5de746abd77ef34a93))
* **e2e:** resolve multiple syntax errors, s3 provisioning mock and bucket snapshot error mapping ([1f99f3c](https://github.com/zuohuadong/supacloud/commit/1f99f3c0852c08c82343adcc8fb2430d077c17a6))
* **e2e:** stabilize CI pipeline by bypassing realtime provision and natively bootstrapping storage tables ([86244ac](https://github.com/zuohuadong/supacloud/commit/86244ac048d1384d7b8c0c62f5b544d83d5cef83))
* **e2e:** switch ci postgres connection to supabase_admin to bypass auth namespace permission denied ([cf926bd](https://github.com/zuohuadong/supacloud/commit/cf926bdcf11cc2635c23a0a1f1a675271a0e5fb2))
* **edge-runtime:** bypass verifyJwt for CORS preflight OPTIONS requests to prevent 401 errors ([62c3918](https://github.com/zuohuadong/supacloud/commit/62c3918186beb78aac4d496ffee24f7d1c7c0798))
* **edge-runtime:** sync manager port to 9000 to match Kong gateway routes ([cbd57e2](https://github.com/zuohuadong/supacloud/commit/cbd57e24835f834d5ec947cf6a5043dfcedd56b1))
* **edge:** accept bun-bundled function formats and pass EDGE_FUNCTIONS_DIR to runtime ([e1caa1c](https://github.com/zuohuadong/supacloud/commit/e1caa1c61c2392cf9154836391d77b0ade62dcfc))
* **edge:** increase timeouts for AI streaming (20s→120s pool, 300s proxy) ([66a146f](https://github.com/zuohuadong/supacloud/commit/66a146f9188fb7ce0ec31a02f86b3687a28faf73))
* ensure API returns pure arrays instead of objects with .data property ([2d23a9b](https://github.com/zuohuadong/supacloud/commit/2d23a9b3a6102182728a972271bb314fc7e9b4c9))
* explicit @sinclair/typebox dependency to prevent elysia/edge-runtime crash during CI e2e tests proxy boot ([3a288e0](https://github.com/zuohuadong/supacloud/commit/3a288e0317bceba940145f9e2aa8e306ab17b10d))
* export handleMcp, use Bun.serve to bypass Elysia body parsing for MCP ([c7c8005](https://github.com/zuohuadong/supacloud/commit/c7c8005da7b28d5d5d76fe80c3153f8fac3f4497))
* fully fix project creation flow ([457f74c](https://github.com/zuohuadong/supacloud/commit/457f74c6c330d780b691bf3ce787b055606d2e3c))
* **gateway:** allow x-upsert and Cache-Control headers in CORS to support native Supabase SDK storage uploads ([cf30f82](https://github.com/zuohuadong/supacloud/commit/cf30f82d43a4462fd124e5874ad94c7e3847d033))
* **gateway:** append Supabase-specific explicit headers (accept-profile, Range, x-supabase-api-version) to Kong CORS plugin configuration ([668deb6](https://github.com/zuohuadong/supacloud/commit/668deb6525e5a6c4b06e47b32ae00b2790baa493))
* **gateway:** increase default Kong timeouts to 500s for AI/OCR inference ([0002963](https://github.com/zuohuadong/supacloud/commit/0002963fff5477c15d3d793e35320fe1c177dd11))
* **gateway:** resolve edge runtime startup loops and enhance auth proxy routing stability ([404f472](https://github.com/zuohuadong/supacloud/commit/404f472954e7730c9940cb0160fc28e650893d73))
* **gw:** import gatewayService in index ([d5bfae7](https://github.com/zuohuadong/supacloud/commit/d5bfae7e382ee1644417b8f4912fe257e4632246))
* **gw:** route mcp over native gateway internally, bump dep ([19084ea](https://github.com/zuohuadong/supacloud/commit/19084ea79c9e2a18f0548c2d9d45ffa7fcaa6af7))
* **gw:** use dynamic import for gatewayService to prevent bun initialization error ([4e36e09](https://github.com/zuohuadong/supacloud/commit/4e36e0968eaec14808d3a5441781b470bc1f7d98))
* **gw:** use explicit CORS origins instead of regex for Kong compatibility ([931257e](https://github.com/zuohuadong/supacloud/commit/931257e2b2a12dafd218327880970673e930f43e))
* import studioAuthRoutes and studioV1Routes in index.ts ([da9f284](https://github.com/zuohuadong/supacloud/commit/da9f284397dc0091a52218545bd7b03b217a776c))
* **install:** auto-configure pg_hba localhost auth and management-api env vars ([b949101](https://github.com/zuohuadong/supacloud/commit/b949101d79738b3bd9db7712033f57df4da8e7c8))
* **management-api:** adapt Elysia query schema for svadmin useList pagination compatibility ([1164982](https://github.com/zuohuadong/supacloud/commit/1164982049f0e58487e99fde358e8ec294f82e0b))
* **management-api:** add anon rls policies and realtime schema db grants for sdk tests ([0935df4](https://github.com/zuohuadong/supacloud/commit/0935df4e37a6679b7d95f72b0175aa5a0e4997d8))
* **management-api:** add missing GRANT ALL privileges for anon, authenticated and service_role to storage schema in supabase.sql ([86f8c05](https://github.com/zuohuadong/supacloud/commit/86f8c053cb6130b817bbb9942ea2200923286cfd))
* **management-api:** add missing realtime rls policies to official sdk test suite setup ([771eb2f](https://github.com/zuohuadong/supacloud/commit/771eb2f8e68cb7359f0a6d3f75e1a2d069572614))
* **management-api:** add rebuildAllTenantConfigs method to hotfix existing projects with missing Kong CORS headers ([2219e98](https://github.com/zuohuadong/supacloud/commit/2219e98315f4ab88cdb4d0c92ac7b8ab056d9552))
* **management-api:** add x-supabase-api-version to allowed CORS headers in Kong gateway generator ([47b1d21](https://github.com/zuohuadong/supacloud/commit/47b1d21145a2463b074416979977d0f3c2d3941b))
* **management-api:** comply with rfc 1123 hostname rules and aws s3 specs ([3c85991](https://github.com/zuohuadong/supacloud/commit/3c859914540da2863b36772f2f574f9fe2231782))
* **management-api:** correct proxy ws route to match phoenix websocket mount point exactly ([fee612e](https://github.com/zuohuadong/supacloud/commit/fee612e1aef3906e1e17259fe10b235dcd65da48))
* **management-api:** correctly report realtime, storage, and gateway health ([d7db021](https://github.com/zuohuadong/supacloud/commit/d7db0211479ad5b4ac095416c5c06084b4502c02))
* **management-api:** fix Bun SQL database connection issue ([b02a521](https://github.com/zuohuadong/supacloud/commit/b02a521f3934982df8ef32ce9e31c36fe6967e15))
* **management-api:** fix database initialization and table schema ([a724eb6](https://github.com/zuohuadong/supacloud/commit/a724eb669dbf97c3a7fde0c4dc02596ebb743c0b))
* **management-api:** fix storage path double-nesting, imaginary POST body, and bucket listing stubs ([ec73ccc](https://github.com/zuohuadong/supacloud/commit/ec73ccca02755f7f408da2ac33b285cc0b39e3ff))
* **management-api:** fix Studio Angie template missing /grafana/, /auth/, /api routes ([9bb5ffb](https://github.com/zuohuadong/supacloud/commit/9bb5ffbe032e4e1cffc88e2130e28a21692b13cc))
* **management-api:** fix typescript compilation error by exporting checkAuth instead of removed authMiddleware ([9793475](https://github.com/zuohuadong/supacloud/commit/9793475cd1ebb1ec22c0e7e4d35861b0fc537bd0))
* **management-api:** make edge runtime port dynamically configurable from environment ([687a46f](https://github.com/zuohuadong/supacloud/commit/687a46fb42ddb161600d1f4ed39aac6fe6d8d235))
* **management-api:** normalize project response timestamps and update functions secrets schema formatting ([d01830e](https://github.com/zuohuadong/supacloud/commit/d01830ec48af64d67815022c3d73b877a8e6adeb))
* **management-api:** refine s3 ports and storage adapter error handling ([e55295c](https://github.com/zuohuadong/supacloud/commit/e55295c2952a087d0a0f71c9293246507d230ad4))
* **management-api:** register dynamically created buckets in database to prevent downstream RLS foreign key violations ([a8a7e95](https://github.com/zuohuadong/supacloud/commit/a8a7e959c754546b1c691233d077e21bddf0f0a6))
* **management-api:** remove malicious sdk parity minio port rewrite and resolve edge-runtime container port collision ([85783ad](https://github.com/zuohuadong/supacloud/commit/85783adf5761005456cb38442700ffd02f70208c))
* **management-api:** revert realtime proxy path to use /socket/websocket to fix HTTP 404 dropping connections ([39ec00d](https://github.com/zuohuadong/supacloud/commit/39ec00d5296c6e7467bea4e21f6b525f7779dcf9))
* **management-api:** spoof realtime host header and dump api logs on ci failure ([666a088](https://github.com/zuohuadong/supacloud/commit/666a088d4052e95e2819969aa60b9ddb73bf5678))
* **management-api:** strictly align P0/P1 OpenAPI endpoints and refactor Vanity Subdomain schemas ([bda552b](https://github.com/zuohuadong/supacloud/commit/bda552b40e9587da43c958a3f248a5384161f14d))
* **management-api:** use aws4fetch for robust s3 operations and fix realtime CDC prereqs timeouts ([e1c4bbc](https://github.com/zuohuadong/supacloud/commit/e1c4bbcf47b7c44262726ff4c825e613510b0a75))
* **management-api:** use native S3 fetch adapter for CI uploads and standardize WS proxy headers ([7e1b47a](https://github.com/zuohuadong/supacloud/commit/7e1b47a04ddaf2c20f38005b633ee3e97c167c3e))
* **mcp:** allow X-Client-Info CORS header for supabase-js ([f98e915](https://github.com/zuohuadong/supacloud/commit/f98e915a9026ac9d32fcdc511cdb7e1d1bdcf6eb))
* **mcp:** complete CORS headers including apikey, Prefer, and Content-Profile ([03f6f2e](https://github.com/zuohuadong/supacloud/commit/03f6f2ebd80b5c635fd1c5240c82e6238e2581b3))
* **mcp:** fix execute_sql 404 and add /mcp/migrations endpoint ([77a4521](https://github.com/zuohuadong/supacloud/commit/77a4521410e5f9f3f47f50b22cabfd4759c2d30e))
* **mcp:** Query correct service_role_key column ([1d5206f](https://github.com/zuohuadong/supacloud/commit/1d5206fd8ff7270bb5f535b98a288b6d71714b00))
* mount Studio routes before main routes to ensure correct override ([4b4020e](https://github.com/zuohuadong/supacloud/commit/4b4020e29da28caeabad6db6a9dc6616ea83d1c9))
* **openapi:** align ref generation, service health, config responses with official Supabase OpenAPI spec ([f42fcbd](https://github.com/zuohuadong/supacloud/commit/f42fcbdedd1d05733a40e8ca9e0785a299137f9e))
* **openapi:** resolve TS error for custom hostname data property ([8007248](https://github.com/zuohuadong/supacloud/commit/8007248dd5274de0d41e8b86bc451f201a64ebb4))
* pass raw request to MCP transport handleRequest ([e97cd1d](https://github.com/zuohuadong/supacloud/commit/e97cd1da74c03fde3b178629401ef2fc6fa1906d))
* **postrust:** enable OpenAPI mode, db-pre-request, and single-source config ([8960ecc](https://github.com/zuohuadong/supacloud/commit/8960ecc2d18ec381740d06a18194e2993d2347a7))
* **project:** replace hardcoded localhost with config.baseDomain for database host response ([7a4996e](https://github.com/zuohuadong/supacloud/commit/7a4996ebb4b2d9a5559193a8b9637ed3ee0af4bd))
* **project:** return credentials in project creation API and support custom api/studio domains ([127553e](https://github.com/zuohuadong/supacloud/commit/127553e9a744c7446936d3c5e41aa9280c8b36e6))
* **proxy:** resolve Elysia routing precedence and e2e testing bugs ([24194b8](https://github.com/zuohuadong/supacloud/commit/24194b8b7510d082d88b8c33fae6f353caa7977c))
* **proxy:** update Elysia wildcard routing for correct SDK REST and Auth passthrough ([4191d47](https://github.com/zuohuadong/supacloud/commit/4191d471b443808ad8cac2d9657bb0f8abb02ea6))
* **realtime:** correct subscribeTenant arity (TS2554) ([c96216b](https://github.com/zuohuadong/supacloud/commit/c96216b00f6b339a5534f5825791598316ee3263))
* **realtime:** resolve websocket protocol encoding, path matching, and presence syncs ([343fb6d](https://github.com/zuohuadong/supacloud/commit/343fb6df7714a73e1f578e542b8c628bdab8b7dc))
* **realtime:** route WebSocket to self-seeded tenant realtime-dev via host header ([5c54191](https://github.com/zuohuadong/supacloud/commit/5c541914ce95821a2dda7a0e8879cbe54f09af97))
* remove SSL from Angie config ([2277dc2](https://github.com/zuohuadong/supacloud/commit/2277dc232c9c8b48e67a77d4b3f805bce9ddae34))
* repair 2 failing getProjectHealth tests, fix providers page undefined variable, bump v0.5.2 ([c3883a5](https://github.com/zuohuadong/supacloud/commit/c3883a5a67e85340de081b130d8dd9940fc9322f))
* resolve auth endpoints and pigsty infra config ([babda5b](https://github.com/zuohuadong/supacloud/commit/babda5bfdedbc308737a824407e1306849e47af4))
* resolve core bugs, secure webhooks, and separate platform UI ([d4a2832](https://github.com/zuohuadong/supacloud/commit/d4a28327a40392ad869cb1cdd2ec8f3f1958f9a9))
* resolve Kong connection issues ([72f889b](https://github.com/zuohuadong/supacloud/commit/72f889b8dcc8a16f51063fc5f86d89c9a7a9a04f))
* resolve TypeScript errors in CLI and task.worker ([b013254](https://github.com/zuohuadong/supacloud/commit/b0132540c9c68b3f28235db2c2caec8d30948d25))
* resolve unit test and automation suite failures due to ci overriding jwt and absent db configurations ([03308a4](https://github.com/zuohuadong/supacloud/commit/03308a451669a0e335407bdbbdb50671a247856e))
* return real projects in /platform/profile for Studio multi-project support ([0cae3a7](https://github.com/zuohuadong/supacloud/commit/0cae3a75e6c4781f41200627816035023c765f1f))
* return Studio-compatible format in /v1/projects/:ref route ([65b7e78](https://github.com/zuohuadong/supacloud/commit/65b7e78bf94cde5ff542388680e62817e3ecb6c1))
* rewrite MCP route with onRequest lifecycle to bypass Elysia body parsing ([38de0fc](https://github.com/zuohuadong/supacloud/commit/38de0fc4c2fb95a125cb3046f7b02a5b6de81621))
* **router:** change default angieSitesDir to /etc/angie/http.d ([e086ba0](https://github.com/zuohuadong/supacloud/commit/e086ba0ccc34f3cb4864071dfea2792b3eca1342))
* **router:** enforce HTTP/1.1 for Kong proxies to prevent 502 Bad Gateway due to upstream connection drops ([efc2437](https://github.com/zuohuadong/supacloud/commit/efc2437cf10c6c4b6397bdd7034e79e84f22658e))
* **security:** enforce API auth middleware and fix SPA routing ([7d1d288](https://github.com/zuohuadong/supacloud/commit/7d1d288428aa1a0e5e961ca791b63870e08f4f23))
* **services:** mock S3 provision and cleanup in CI mode to prevent destructive saga rollbacks ([4191d47](https://github.com/zuohuadong/supacloud/commit/4191d471b443808ad8cac2d9657bb0f8abb02ea6))
* standardize HTTP status codes in API error responses and improve CI health checks ([8bb3e73](https://github.com/zuohuadong/supacloud/commit/8bb3e7349870c38c05dfa7aadf9b7672704e28e5))
* **static:** replace sirv-cli with Bun-native disk-read static server ([17115cf](https://github.com/zuohuadong/supacloud/commit/17115cf77965cb659a7fbf669d1b4007c2509ab4))
* stop PgListener infinite reconnect on fatal auth errors (SCRAM-SHA-256) ([82e915d](https://github.com/zuohuadong/supacloud/commit/82e915d11529df175ceeb1cccb72655a39618e51))
* **storage:** add s3 compensatory rollbacks on db materialization drops, and align move/copy verifications ([9d7f68c](https://github.com/zuohuadong/supacloud/commit/9d7f68c40bc7907bad5202bb02c399a920cc7028))
* **storage:** align listV2 payload schema with supersonic sdk cursor logic, delimit switches, and correct folder signatures ([9d7a3e7](https://github.com/zuohuadong/supacloud/commit/9d7a3e70deba32cd179ca654309e6ae5ce1bfe24))
* **storage:** align sdk outputs, append cache-controls, rewrite native id mappings, format schema json boundaries, handle download dispositions and purge social scale traps ([7fec32b](https://github.com/zuohuadong/supacloud/commit/7fec32bf6f682bd7bdddd55c5b4ff23780e021e9))
* **storage:** align upload Id with official API and fix bucket-not-found status ([224f91d](https://github.com/zuohuadong/supacloud/commit/224f91dde0322200b3dfe838386925c204c25ced))
* **storage:** bypass Elysia multipart parser to correctly support supabase-js SDK uploads missing body field names ([da5b2d5](https://github.com/zuohuadong/supacloud/commit/da5b2d52dcea0ddd624f4fe1236582ab7d6cd5bf))
* **storage:** correct wechat compilation, enforce move atomicity, validate upload persistence, and align bucket delete constraints ([34d453c](https://github.com/zuohuadong/supacloud/commit/34d453c988d915f153fbd31a91ce49d6fe81372e))
* **storage:** enforce bucket transaction atomicity, query limits, and 23505 constraints ([dd8efea](https://github.com/zuohuadong/supacloud/commit/dd8efeaf5c5c05e687da6faa7964310292db1239))
* **storage:** enforce move & tus assertions, isolate admin overriden buckets, format cdn restrictions and insert database defaults ([223c8b0](https://github.com/zuohuadong/supacloud/commit/223c8b0c567f832f353a67e3ccc1b2cb562a765e))
* **storage:** enforce move transactional rollbacks, v1 list search binding, v2 delimiter defaults, and 404 project trace handling ([8cb79cc](https://github.com/zuohuadong/supacloud/commit/8cb79cc691dfc8847594310e906fe3742a9d6cf4))
* **storage:** enforce RLS on existence checks and defer POST/PUT materialization ([eeaf9dc](https://github.com/zuohuadong/supacloud/commit/eeaf9dc84f45b507cf218d14c852db964d80196e))
* **storage:** fix list observability, empty bucket status matching, signed upload checks and delete isolation ([c56e4c5](https://github.com/zuohuadong/supacloud/commit/c56e4c5fd60ee6c513ee0becace29be52d923bfe))
* **storage:** implement list-v2 folder collapsing, apply db mimetypes, and track rollback logging ([c5e8608](https://github.com/zuohuadong/supacloud/commit/c5e86084ed773e06c0e1778431feb3ca2d4738c3))
* **storage:** implement missing endpoints and payload compatibility ([38536e1](https://github.com/zuohuadong/supacloud/commit/38536e1b4127290be99a3fe725ced39b3ae04e82))
* **storage:** map list timestamps, enforce tus limits, and resolve public bucket overrides ([4ca7054](https://github.com/zuohuadong/supacloud/commit/4ca705471d2c89bd174d09d21782a4bd37fc8612))
* **storage:** migrate PUT to use custom multipart buffer boundary extractor ([6668cee](https://github.com/zuohuadong/supacloud/commit/6668cee8ee28195ea53a3dcf360cb36dac90e9df))
* **storage:** resolve 100% JS SDK functional compatibility issues ([d557c64](https://github.com/zuohuadong/supacloud/commit/d557c649a574d2d9b8fae9d6a54cbd3f22f249a1))
* **storage:** resolve bucket rls coupling, move transactional loops, and list sorting capabilities ([a66f8a6](https://github.com/zuohuadong/supacloud/commit/a66f8a60e4125e9fe89e26a6cb302ff485f91926))
* **storage:** resolve upload TOCTOU concurrency and align official RLS error semantics ([3d1ada3](https://github.com/zuohuadong/supacloud/commit/3d1ada31c0c7b7bdb7b4e50e9ce88b0c64dd0e88))
* **storage:** sniff raw payload to force multipart parsing even when gateway overrides content-type to image/png ([15c3a93](https://github.com/zuohuadong/supacloud/commit/15c3a931536d4868d9265ede6c27acd53eb303c9))
* **storage:** store raw seconds in cacheControl metadata (official Supabase format) ([2f273dd](https://github.com/zuohuadong/supacloud/commit/2f273dd9b133f67db8c5efb11993bff2912f67e7))
* Studio multi-project support - hijack /api/platform/* to Management API, use localhost:3000 for Studio ([3c3d642](https://github.com/zuohuadong/supacloud/commit/3c3d6420c4fd00d863d089175481d2a243f176fe))
* Studio should proxy directly to studio container, not through Kong ([e43352c](https://github.com/zuohuadong/supacloud/commit/e43352c6b219f019da36ccca5259e23f75d96d10))
* **studio:** enhance pg-meta proxy and resolve dynamic project ref 404s ([270281b](https://github.com/zuohuadong/supacloud/commit/270281b719f1698bea2ec6fa254432ecab676528))
* **studio:** fix project ref consistency and missing config endpoints to resolve frontend crashes ([db77d46](https://github.com/zuohuadong/supacloud/commit/db77d463152d72dd4c9d391df6dc4d82bd672e98))
* sync studio.ts with correct format ([149f270](https://github.com/zuohuadong/supacloud/commit/149f270d6471e60fc62e7bc7828148ca7694553f))
* **test:** finalize DatabaseService mocks and ensure all tests pass ([813873a](https://github.com/zuohuadong/supacloud/commit/813873a3c3aebcbaa697ca96bf95707305db886c))
* **test:** major testing mock improvements and ci workflow cleanup ([b94f361](https://github.com/zuohuadong/supacloud/commit/b94f361b7a5a9b6ac1b93bdf1d9e21c41d8e6c55))
* **test:** mock withRetry in integration tests to ensure 100% pass rate ([98df69c](https://github.com/zuohuadong/supacloud/commit/98df69c30c3408813d343f620da4a2996439e287))
* **tests:** fix test failures ([4c9d1d3](https://github.com/zuohuadong/supacloud/commit/4c9d1d33bed053e8ed1246bc654183157d4f70ea))
* TypeScript error in studio.ts logger.error call ([f583d98](https://github.com/zuohuadong/supacloud/commit/f583d987d2d5c66a1ceabfb97323899f95e85692))
* update RealtimeService to use JWT-signed auth for admin API, fix PG defaults ([49f99f2](https://github.com/zuohuadong/supacloud/commit/49f99f2db140e197a41a1d3803694a5a139c9959))
* update tests to match refactored code ([138c0d0](https://github.com/zuohuadong/supacloud/commit/138c0d0440791f6f7d6dfb9a511b445b69d534a4))
* use correct service names (patroni instead of postgresql) and handle optional services ([d8a0948](https://github.com/zuohuadong/supacloud/commit/d8a09487090f730e2f97267480777984600b7ec0))
* use Elysia body param for MCP request reconstruction ([c30bc32](https://github.com/zuohuadong/supacloud/commit/c30bc3242dc072e4545cc82bddf0d0eebc2fcaf8))
* use WebStandardStreamableHTTPServerTransport for Bun compatibility ([219a467](https://github.com/zuohuadong/supacloud/commit/219a46731c087238d3980baa44440a91021a9cb6))
* **workflow:** restore build-binaries triggers and fix tests mock isolation ([9b53c0a](https://github.com/zuohuadong/supacloud/commit/9b53c0af784f60b61446c4a68553dccd858ce6cf))


### Elegance & Refactoring

* **api:** standardize error payload schemas across all routes for Stripe parity ([dc0955c](https://github.com/zuohuadong/supacloud/commit/dc0955ced1ca18264ee748a2d30f6c2e78c95f39))
* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([75c7dfd](https://github.com/zuohuadong/supacloud/commit/75c7dfd272ee2c9ca4f638a8493596c20a4ae4bf))
* complete legacy Deno/Bun runtime cleanup and migration ([174a0b1](https://github.com/zuohuadong/supacloud/commit/174a0b130aabd67df0e0f8b712087af8367749cf))
* **core:** use resolveDbName and parameterized queries for schema routing and postgres reflection ([4e493e7](https://github.com/zuohuadong/supacloud/commit/4e493e7b6779bf130a9ab2bacdd3c0639efe8c8a))
* **cors:** move CORS from edge functions to Angie gateway layer ([2ce8c41](https://github.com/zuohuadong/supacloud/commit/2ce8c41b3aa28db8a72ed3eab473e9b4d42484fc))
* eliminate all [@ts-ignore](https://github.com/ts-ignore), implement all TODOs, centralize remaining env ([514f1f0](https://github.com/zuohuadong/supacloud/commit/514f1f027c3cd73795f8bbda2861c43c470ab12b))
* eliminate technical debt - split projects.ts, centralize env vars, remove all any types ([13500d1](https://github.com/zuohuadong/supacloud/commit/13500d172805cfe3af14dac3f250de3550a8b7b0))
* **gateway:** complete migration to native Kong Gateway and remove legacy Angie ([e966862](https://github.com/zuohuadong/supacloud/commit/e966862ddea6504a35be2e454375cd591895c7ba))
* **gateway:** unify edge proxy to native kong rest api ([eb1a97a](https://github.com/zuohuadong/supacloud/commit/eb1a97ab82b9a6deeb961e5a7c4ca4f87a79f192))
* **realtime:** revert native realtime and restore official docker integration ([42d7a78](https://github.com/zuohuadong/supacloud/commit/42d7a78d018f388098624b0d32cf9dd69483cdec))
* remove legacy Deno/Bun runtime switch, unify to Bun Edge Runtime ([393c688](https://github.com/zuohuadong/supacloud/commit/393c688cf7591fdab124e498d59af64e751ac37b))
* remove legacy supabase-vector/auth container deps, fix ASSETS null guard ([4bb0323](https://github.com/zuohuadong/supacloud/commit/4bb032334fea13bc09eb99042100c14d6bab1ba9))
* split frontend.service.ts + eliminate all process.env from services ([60d5dcd](https://github.com/zuohuadong/supacloud/commit/60d5dcd525877b2ab38a457563246eb277fb54a6))
* split OAuth service from tenant-runtime ([c46cf62](https://github.com/zuohuadong/supacloud/commit/c46cf6293a8bc41bbabe22379510830b81f935c2))
* split project.service.ts, implement cluster module, S3 ops ([767e221](https://github.com/zuohuadong/supacloud/commit/767e22198a64da17bb5a286da41f2fc10c79f262))
* **web-console:** finalize AutoTable hybrid migration for auth and tables pages ([209608b](https://github.com/zuohuadong/supacloud/commit/209608b1f53e2cefb3f1b39dd33614c70b83ab34))


### Performance Improvements

* **api:** implement O(1) memory caching and pre-compression for static assets ([a0bd52e](https://github.com/zuohuadong/supacloud/commit/a0bd52e426a619324c7aa6bb07cc7a18e20e8138))
* replace node:fs legacy I/O with fully-optimized Bun native APIs across the project ([4bc99c8](https://github.com/zuohuadong/supacloud/commit/4bc99c84173c1859cb3a095c2d007c343fdbc754))


### Miscellaneous Chores

* align error codes and resolve DB roles in management API ([7fbece6](https://github.com/zuohuadong/supacloud/commit/7fbece6c322c13820bde368b52ffc73fcb952ee5))
* bump version (+0.0.1) for management-api and mcp-server ([16a7624](https://github.com/zuohuadong/supacloud/commit/16a76241fb7d7416ab9c25d331e471d6221fb9bc))
* **deps:** update [@svadmin](https://github.com/svadmin) components to latest versions in console and api ([0d30e5b](https://github.com/zuohuadong/supacloud/commit/0d30e5b73b63875bd9f5763a2a17ff1c5487e774))
* flush remaining test suite fixes and project modifications ([b678a77](https://github.com/zuohuadong/supacloud/commit/b678a77bf72e4bcaf75f9963153f8802ec0d869e))
* **management-api:** bump version to 0.6.3 ([c0cd667](https://github.com/zuohuadong/supacloud/commit/c0cd66712f7a6db9b91e2ca6363cf8acd477eb11))
* **management-api:** translate all queue worker comments to English ([0cfcf66](https://github.com/zuohuadong/supacloud/commit/0cfcf66ff6367d43f5c2199aa63f5b656659f8c2))
* **management-api:** translate all remaining Chinese comments to English ([48658e5](https://github.com/zuohuadong/supacloud/commit/48658e55c3d2026c7649ddc0c5225a5e496b8073))
* push all accumulated compliance and runtime integrations ([adba09c](https://github.com/zuohuadong/supacloud/commit/adba09ca0752da3ad240f728873f460076246ab2))
* **release:** 0.3.21 ([c184eb0](https://github.com/zuohuadong/supacloud/commit/c184eb01ff8b33aea2f29c43fe26963247a98f0b))
* **release:** 0.3.22 ([295efa9](https://github.com/zuohuadong/supacloud/commit/295efa9bd52ed8a75f3a743416f07317d3670399))
* **release:** bump management-api to 0.8.0 ([d06c666](https://github.com/zuohuadong/supacloud/commit/d06c666627697d5e726482b8d59b8e8c96e23e6d))
* **release:** bump unified versions by 0.0.1 ([f077a45](https://github.com/zuohuadong/supacloud/commit/f077a45e572aca73e68885df2e454a09d8086894))
* **release:** bump version to 0.7.5 ([3ae01cd](https://github.com/zuohuadong/supacloud/commit/3ae01cdf471f1f9af6cde99b2c99d9de39a9ac6b))
* **release:** bump version to 0.7.6 ([e1a78f1](https://github.com/zuohuadong/supacloud/commit/e1a78f1ea8a2899419179f3411b7f3375b9f861f))
* **release:** bump version to 0.7.7 ([6fa9d4c](https://github.com/zuohuadong/supacloud/commit/6fa9d4c81a151f0e4916beba33c62fd53c2908f0))
* **release:** bump version to 0.7.8 ([98a2c5e](https://github.com/zuohuadong/supacloud/commit/98a2c5e07054a78930f1e15fb6f7c57b4a049154))
* remove redundant migration files, init.ts is the single source of truth ([1315a6d](https://github.com/zuohuadong/supacloud/commit/1315a6d1cca18a8fe4c21b4e3507545f4c13b698))
* save state before rewriting history ([1209d29](https://github.com/zuohuadong/supacloud/commit/1209d29b79c3471a9bddbade72b1a294035562a1))
* setup release-please for automated versioning and update svadmin dependencies ([3c62ac6](https://github.com/zuohuadong/supacloud/commit/3c62ac6f096850471bd55226a84d2605e293d751))
* update @modelcontextprotocol/sdk and @svadmin/ui versions and remove @svadmin/editor dependency ([37df3a7](https://github.com/zuohuadong/supacloud/commit/37df3a7601e64a7be15bbda1ec504be1864a808c))
* upgrade svadmin framework to core@0.19.2, ui@0.23.0, elysia@0.10.0 ([c6b1fdf](https://github.com/zuohuadong/supacloud/commit/c6b1fdf93a486116a64656baac563a7791a76be6))
* upgrade svadmin framework to core@0.19.3, ui@0.23.2, elysia@0.10.1 ([212387f](https://github.com/zuohuadong/supacloud/commit/212387fb11ab8031317b69c74c3389529a6fa547))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([58dd961](https://github.com/zuohuadong/supacloud/commit/58dd96111cbdfb481e89a68b4ea28c8a9d83cf93))
