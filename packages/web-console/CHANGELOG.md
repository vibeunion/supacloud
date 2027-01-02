# Changelog

## [0.82.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.81.1...web-console-v0.82.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.81.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.81.0...web-console-v0.81.1) (2027-01-01)


### Bug Fixes

* **web-console:** align SVAdmin adapters with Core 0.96.0 ([#3729](https://github.com/vibeunion/supacloud/issues/3729)) ([ec5708c](https://github.com/vibeunion/supacloud/commit/ec5708c34430132a93c4494e9e9830338c9fb732))

## [0.81.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.80.0...web-console-v0.81.0) (2027-01-01)


### Features

* **auth:** replace per-tenant GoTrue with Zero-Fork FerrisKey v0.10.x multi-realm OIDC architecture ([#3695](https://github.com/vibeunion/supacloud/issues/3695)) ([75a6232](https://github.com/vibeunion/supacloud/commit/75a6232499a2017a4d7c027f2f11ef5e4b8c2b42))

## [0.80.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.79.0...web-console-v0.80.0) (2026-12-31)


### Features

* **cluster:** Wave 17 PG19 fenced singleton leases, Realtime/SSR multi-upstream & JIT singleflight wake ([#3687](https://github.com/vibeunion/supacloud/issues/3687)) ([42968a1](https://github.com/vibeunion/supacloud/commit/42968a1f5a73073881a1fe6fe3ae9afea7a7f1fe))

## [0.79.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.78.0...web-console-v0.79.0) (2026-12-31)


### Features

* **auth:** seamless Supabase JWT/key import, cross-ref alias & pure-Rust native WeChat auth closure ([#3681](https://github.com/vibeunion/supacloud/issues/3681)) ([7aff555](https://github.com/vibeunion/supacloud/commit/7aff55516d9baecb05329e0ab3a14ca71f0970f6))
* **cluster:** implement Wave 14 region-aware PeerMesh affinity & multi-region causal read-replica routing ([#3678](https://github.com/vibeunion/supacloud/issues/3678)) ([7442be9](https://github.com/vibeunion/supacloud/commit/7442be9503d53d07e6277a990c2ee360d2a11d0a))
* **cluster:** implement Wave 15 region-aware PGMQ & Edge Worker affinity scheduling ([#3682](https://github.com/vibeunion/supacloud/issues/3682)) ([a06c458](https://github.com/vibeunion/supacloud/commit/a06c45873d3953645d49389e3d55e5622f6a1655))
* **cluster:** implement Wave 16 distributed pingap-edge ACME/TLS/static sync & AI gateway CRDT gossip ([#3683](https://github.com/vibeunion/supacloud/issues/3683)) ([ff2a11c](https://github.com/vibeunion/supacloud/commit/ff2a11c40e3baa8c1ba40ca40363e06e6d5c8672))
* **cluster:** implement Waves 11-13 CAS GC, sub-100ms WAL slot handoff, cluster topology UI & causal LSN replica offload ([#3676](https://github.com/vibeunion/supacloud/issues/3676)) ([ea62271](https://github.com/vibeunion/supacloud/commit/ea62271f8432576ebd981c09fa50c4c8ef672363))
* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.78.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.77.3...web-console-v0.78.0) (2026-12-30)


### Features

* **web-console:** slim near-800L pages and wire cutover, legacy-key policy, and tar.zst promotion UI ([#3649](https://github.com/vibeunion/supacloud/issues/3649)) ([77a7a12](https://github.com/vibeunion/supacloud/commit/77a7a12e9c2d85c10e9f872080164995d5a0d9df))

## [0.77.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.77.2...web-console-v0.77.3) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.77.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.77.1...web-console-v0.77.2) (2026-12-27)


### Elegance & Refactoring

* **gateway,security,control-bff,ops:** retire x-project-ref, legacy /v1/storage & /database/sql, runtime enc:v1, and gate HS256 API keys ([#3602](https://github.com/vibeunion/supacloud/issues/3602)) ([a1eedb6](https://github.com/vibeunion/supacloud/commit/a1eedb61eb4466e4dfd15094cd1e5bb421657d63))

## [0.77.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.77.0...web-console-v0.77.1) (2026-12-27)


### Elegance & Refactoring

* **control-bff,data-gateway,cli,web-console,js:** govern and retire legacy control-plane storage, sql, auth, config, and functions routes ([#3594](https://github.com/vibeunion/supacloud/issues/3594)) ([0a995b2](https://github.com/vibeunion/supacloud/commit/0a995b2b763b15a8cdabaaf0f0291003cea1d747))

## [0.77.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.6...web-console-v0.77.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Bug Fixes

* **delivery,cli,web-console,docs:** align release AOT capability and delivery_tier schemas with two-mode PublishAot ([#3576](https://github.com/vibeunion/supacloud/issues/3576)) ([082877b](https://github.com/vibeunion/supacloud/commit/082877b89a66e4543594a04e62d110374f99e8ee))


### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Miscellaneous Chores

* release main ([#3567](https://github.com/vibeunion/supacloud/issues/3567)) ([212b728](https://github.com/vibeunion/supacloud/commit/212b728d4401f19af50dce2092b15ba36f0fc946))

## [0.76.6](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.5...web-console-v0.76.6) (2026-12-26)


### Elegance & Refactoring

* **web-console:** converge styling, high-frequency CRUD routes, and observability views onto SVAdmin 0.94/0.164 ([#3562](https://github.com/vibeunion/supacloud/issues/3562)) ([45779a1](https://github.com/vibeunion/supacloud/commit/45779a16f9677c603a5df137da41b78479990e5d))


### Miscellaneous Chores

* release main ([#3565](https://github.com/vibeunion/supacloud/issues/3565)) ([d55b7e4](https://github.com/vibeunion/supacloud/commit/d55b7e410eb032723e62b49d0ead03e134f093f7))

## [0.76.5](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.4...web-console-v0.76.5) (2026-12-25)


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#3521](https://github.com/vibeunion/supacloud/issues/3521)) ([325c2e7](https://github.com/vibeunion/supacloud/commit/325c2e7508764a64f245aee91efba4bf90ca1381))
* **deps-dev:** bump @sveltejs/vite-plugin-svelte ([#3519](https://github.com/vibeunion/supacloud/issues/3519)) ([eda0abf](https://github.com/vibeunion/supacloud/commit/eda0abf47069eaefabf7e7e859af7a79dc0fc6d1))
* **deps-dev:** bump @types/node in /packages/web-console ([#3520](https://github.com/vibeunion/supacloud/issues/3520)) ([825a0e9](https://github.com/vibeunion/supacloud/commit/825a0e9baa0c2793b59c470be2a9e9578071afd8))
* **deps-dev:** bump jsdom in /packages/web-console ([#3518](https://github.com/vibeunion/supacloud/issues/3518)) ([547d592](https://github.com/vibeunion/supacloud/commit/547d5929ccec695b5f0e69595dfae0495b41e30e))
* **deps-dev:** bump postcss in /packages/web-console ([#3522](https://github.com/vibeunion/supacloud/issues/3522)) ([4246599](https://github.com/vibeunion/supacloud/commit/42465993d352f5682c1c3879a77aaf713e3392c1))

## [0.76.4](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.3...web-console-v0.76.4) (2026-12-24)


### Bug Fixes

* **storage,tus,release:** close 8 production storage, TUS, glibc, and web-console release defects ([#3437](https://github.com/vibeunion/supacloud/issues/3437)) ([ccfca8d](https://github.com/vibeunion/supacloud/commit/ccfca8dddc7be1a6c4795f14426bb08119abd394))

## [0.76.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.2...web-console-v0.76.3) (2026-12-24)


### Miscellaneous Chores

* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.76.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.1...web-console-v0.76.2) (2026-12-22)


### Miscellaneous Chores

* **console:** upgrade SVAdmin to latest published line ([#3379](https://github.com/vibeunion/supacloud/issues/3379)) ([a074d82](https://github.com/vibeunion/supacloud/commit/a074d82c0d3ca1d17bd422ead557baa449eda1a5))

## [0.76.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.76.0...web-console-v0.76.1) (2026-12-22)


### Bug Fixes

* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))

## [0.76.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.75.0...web-console-v0.76.0) (2026-12-22)


### Features

* **auth:** support Tencent Cloud international SMS routing and multi-country trunk-zero normalization ([#3348](https://github.com/vibeunion/supacloud/issues/3348)) ([db30266](https://github.com/vibeunion/supacloud/commit/db30266e49147347af37f87599fca0023847ffc3))

## [0.75.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.74.0...web-console-v0.75.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.74.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.73.0...web-console-v0.74.0) (2026-12-21)


### Features

* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))

## [0.73.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.72.0...web-console-v0.73.0) (2026-12-20)


### Features

* **web-console:** upgrade @svadmin/core 0.92.0 & @svadmin/ui 0.150.0 Tailwind v4 single-entry ([#3311](https://github.com/vibeunion/supacloud/issues/3311)) ([c47e474](https://github.com/vibeunion/supacloud/commit/c47e4747438ebe777508fa3e5d8daa841f3e31f0))


### Miscellaneous Chores

* **deps:** merge dependabot dependency updates [#3293](https://github.com/vibeunion/supacloud/issues/3293)-[#3309](https://github.com/vibeunion/supacloud/issues/3309) ([#3310](https://github.com/vibeunion/supacloud/issues/3310)) ([89e341d](https://github.com/vibeunion/supacloud/commit/89e341daaf5a6fcba75c1f875ffb94f6c74b8a6d))

## [0.72.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.71.1...web-console-v0.72.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))

## [0.71.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.71.0...web-console-v0.71.1) (2026-12-19)


### Performance Improvements

* **management-api,supacloud-lite:** isolate tenant Bun.build env and precompile TypeBox checks ([#3269](https://github.com/vibeunion/supacloud/issues/3269)) ([f2d97d2](https://github.com/vibeunion/supacloud/commit/f2d97d20c54650f369491cdad209172f04b92837))

## [0.71.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.70.1...web-console-v0.71.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.70.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.70.0...web-console-v0.70.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#3232](https://github.com/vibeunion/supacloud/issues/3232)) ([8be9c41](https://github.com/vibeunion/supacloud/commit/8be9c4148b21b17f832888aea99d08d458d3b02a))
* **deps-dev:** bump bits-ui in /packages/web-console ([#3230](https://github.com/vibeunion/supacloud/issues/3230)) ([94f4943](https://github.com/vibeunion/supacloud/commit/94f4943ad43e10e1d447e03f925cb8231dcb9318))
* **deps-dev:** bump vite from 8.4.1 to 8.4.3 in /packages/web-console ([#3225](https://github.com/vibeunion/supacloud/issues/3225)) ([0118ab2](https://github.com/vibeunion/supacloud/commit/0118ab248d2a692820d16caa7b0b1ec8420ec07e))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#3233](https://github.com/vibeunion/supacloud/issues/3233)) ([fa3a24c](https://github.com/vibeunion/supacloud/commit/fa3a24c735e9b7f046a511bdf641f28a587e2737))
* **deps:** bump typebox from 1.4.7 to 1.4.9 in /packages/web-console ([#3228](https://github.com/vibeunion/supacloud/issues/3228)) ([ad39439](https://github.com/vibeunion/supacloud/commit/ad394392168250f4f9237e3650d72539c8c063a6))

## [0.70.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.69.0...web-console-v0.70.0) (2026-12-18)


### Features

* **postrust:** reconcile project runtime services and add runtime controls ([#3210](https://github.com/vibeunion/supacloud/issues/3210)) ([3b1ede1](https://github.com/vibeunion/supacloud/commit/3b1ede16683a10eeb455428d43cbd1ee6a6513cb))

## [0.69.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.68.0...web-console-v0.69.0) (2026-12-17)


### Features

* **offline:** ship self-extracting .run bundles with embedded static unxz ([#3199](https://github.com/vibeunion/supacloud/issues/3199)) ([8fa8821](https://github.com/vibeunion/supacloud/commit/8fa88218e539b36c605bdd54bea9adca386850af))

## [0.68.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.67.0...web-console-v0.68.0) (2026-12-17)


### Features

* **offline:** support external PostgreSQL mode and update SVAdmin UI ([#3181](https://github.com/vibeunion/supacloud/issues/3181)) ([ebf8538](https://github.com/vibeunion/supacloud/commit/ebf85389891090ba4f02df41010131ef744bc7d4))
* **platform,delivery:** upgrade Pigsty baseline to v4.7.0 and add offline air-gap delivery ([#3177](https://github.com/vibeunion/supacloud/issues/3177)) ([3c2153b](https://github.com/vibeunion/supacloud/commit/3c2153b2fbdcbf6c42c447974e84993e22c6468a))

## [0.67.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.66.1...web-console-v0.67.0) (2026-12-16)


### Features

* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))


### Miscellaneous Chores

* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))

## [0.66.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.66.0...web-console-v0.66.1) (2026-12-11)


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#3090](https://github.com/vibeunion/supacloud/issues/3090)) ([c3644ba](https://github.com/vibeunion/supacloud/commit/c3644ba49d4e688d48352aac1047fa61cb5b75de))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#3091](https://github.com/vibeunion/supacloud/issues/3091)) ([4d8e73f](https://github.com/vibeunion/supacloud/commit/4d8e73fd98d08dd23325660f4de381ec389e4a48))

## [0.66.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.65.0...web-console-v0.66.0) (2026-12-10)


### Features

* **storage:** add high-fidelity document preview ([#3021](https://github.com/vibeunion/supacloud/issues/3021)) ([d054061](https://github.com/vibeunion/supacloud/commit/d054061946fd3d784c65f85653c5182e4966dd75))


### Miscellaneous Chores

* **web-console:** upgrade and migrate SVAdmin packages to 0.143.0 / 0.86.0 ([#3018](https://github.com/vibeunion/supacloud/issues/3018)) ([0447190](https://github.com/vibeunion/supacloud/commit/04471905036d4548806856713394cb17dc441a67))

## [0.65.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.64.0...web-console-v0.65.0) (2026-12-09)


### Features

* **vibecoding:** Wave 7 + Vue 3 Chrome E2E, job-slice retries/DLQ, Slice UI UX, and pixel diff snapshots ([#2999](https://github.com/vibeunion/supacloud/issues/2999)) ([e2e6af6](https://github.com/vibeunion/supacloud/commit/e2e6af6431e028f264458ea9480c85a94f23460e))

## [0.64.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.63.0...web-console-v0.64.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))
* **web-console:** upgrade and migrate [@svadmin](https://github.com/svadmin) packages to 0.142.0 / 0.85.0 ([#2984](https://github.com/vibeunion/supacloud/issues/2984)) ([ffd207b](https://github.com/vibeunion/supacloud/commit/ffd207ba4d04ff4eee0136b99023e9c4c2cd83d1))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.62.0...web-console-v0.63.0) (2026-12-06)


### Features

* **postgres:** upgrade container images and Lite native engine to PostgreSQL 19 ([#2979](https://github.com/vibeunion/supacloud/issues/2979)) ([dbdf4ba](https://github.com/vibeunion/supacloud/commit/dbdf4ba176aae5c10fbd816ad290f2dc4dea70f8))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.61.0...web-console-v0.62.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))


### Miscellaneous Chores

* **deps-dev:** bump svelte-check in /packages/web-console ([#2963](https://github.com/vibeunion/supacloud/issues/2963)) ([525126b](https://github.com/vibeunion/supacloud/commit/525126b3c456148d638db8e55697ba10eb602a3f))
* **deps-dev:** bump vite from 8.4.0 to 8.4.1 in /packages/web-console ([#2962](https://github.com/vibeunion/supacloud/issues/2962)) ([e7bb55e](https://github.com/vibeunion/supacloud/commit/e7bb55e017fad77cc4b0a3af8482dc03713390ba))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.60.4...web-console-v0.61.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.60.4](https://github.com/vibeunion/supacloud/compare/web-console-v0.60.3...web-console-v0.60.4) (2026-12-05)


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#2946](https://github.com/vibeunion/supacloud/issues/2946)) ([2f75a30](https://github.com/vibeunion/supacloud/commit/2f75a3063f8749699fa3a32489337a3beeadbef4))
* **deps-dev:** bump @types/node in /packages/web-console ([#2942](https://github.com/vibeunion/supacloud/issues/2942)) ([3863d1f](https://github.com/vibeunion/supacloud/commit/3863d1f590cd1c2b0c5da43337cf0edfb287edb5))
* **deps-dev:** bump postcss in /packages/web-console ([#2944](https://github.com/vibeunion/supacloud/issues/2944)) ([b6c8b92](https://github.com/vibeunion/supacloud/commit/b6c8b92a45f8cc6a6546a40ac4732eeb94887370))
* **deps-dev:** bump vite from 8.3.8 to 8.4.0 in /packages/web-console ([#2941](https://github.com/vibeunion/supacloud/issues/2941)) ([443151b](https://github.com/vibeunion/supacloud/commit/443151b065bb180532ccc109f13f651406537959))
* **deps:** bump @svadmin/elysia from 0.14.39 to 0.14.42 in /packages/web-console ([#2948](https://github.com/vibeunion/supacloud/issues/2948)) ([3ecd7e0](https://github.com/vibeunion/supacloud/commit/3ecd7e084e1697960c23d6a23e37f7526702f13f))

## [0.60.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.60.2...web-console-v0.60.3) (2026-12-04)


### Bug Fixes

* **deps:** bump dompurify override to 3.5.1 ([#2925](https://github.com/vibeunion/supacloud/issues/2925)) ([308642f](https://github.com/vibeunion/supacloud/commit/308642ff908b6f5930ce5151efa52c7aa7dfc0e7))

## [0.60.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.60.1...web-console-v0.60.2) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.60.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.60.0...web-console-v0.60.1) (2026-11-30)


### Miscellaneous Chores

* merge local main compatibility fixes ([#2902](https://github.com/vibeunion/supacloud/issues/2902)) ([650d044](https://github.com/vibeunion/supacloud/commit/650d044555667639a63cae06fae4154608f1232f))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.7...web-console-v0.60.0) (2026-11-29)


### Features

* complete Postrust GraphQL cutover ([#2886](https://github.com/vibeunion/supacloud/issues/2886)) ([6e57421](https://github.com/vibeunion/supacloud/commit/6e5742141c432d43b776c34f2d75747801fe5dec))
* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.59.7](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.6...web-console-v0.59.7) (2026-11-28)


### Bug Fixes

* **deps-dev:** bump @sveltejs/vite-plugin-svelte ([#2847](https://github.com/vibeunion/supacloud/issues/2847)) ([b20cf45](https://github.com/vibeunion/supacloud/commit/b20cf452b49c89f0538ace097ad410ac614ad673))
* **deps:** bump @svadmin/core in /packages/web-console ([#2844](https://github.com/vibeunion/supacloud/issues/2844)) ([cde55bb](https://github.com/vibeunion/supacloud/commit/cde55bb42941891726fd1f608405469d744c6f1a))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#2850](https://github.com/vibeunion/supacloud/issues/2850)) ([cec149d](https://github.com/vibeunion/supacloud/commit/cec149dccfb2ad2ad865f7fb80681fb2d91c7967))
* **deps:** bump monaco-editor in /packages/web-console ([#2841](https://github.com/vibeunion/supacloud/issues/2841)) ([d6eaa85](https://github.com/vibeunion/supacloud/commit/d6eaa85d1825df2a0cd4fb8fa8bc7cea4eae5c16))


### Miscellaneous Chores

* **deps:** bump @svadmin/ai-elements to 0.15.7 ([#2852](https://github.com/vibeunion/supacloud/issues/2852)) ([96eaa2b](https://github.com/vibeunion/supacloud/commit/96eaa2b46d7f6a517886b207108cb9b858874d69))

## [0.59.6](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.5...web-console-v0.59.6) (2026-11-26)


### Elegance & Refactoring

* **postrust:** canonicalize runtime component naming ([#2832](https://github.com/vibeunion/supacloud/issues/2832)) ([6e5cb56](https://github.com/vibeunion/supacloud/commit/6e5cb5653b7f5d446012500ad13ede4e06ad36f5))

## [0.59.5](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.4...web-console-v0.59.5) (2026-11-20)


### Bug Fixes

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#2736](https://github.com/vibeunion/supacloud/issues/2736)) ([39180e6](https://github.com/vibeunion/supacloud/commit/39180e65aab4b933ec6d310b73bd9293d9cfce6d))
* **deps-dev:** bump @tailwindcss/vite in /packages/web-console ([#2734](https://github.com/vibeunion/supacloud/issues/2734)) ([608649b](https://github.com/vibeunion/supacloud/commit/608649bcc7b8186cfbe99d3488615d1b59990df1))
* **deps-dev:** bump bits-ui in /packages/web-console ([#2738](https://github.com/vibeunion/supacloud/issues/2738)) ([f825490](https://github.com/vibeunion/supacloud/commit/f825490c74ac90e948951cb7540eb4491d66f352))
* **deps:** bump @svadmin/elysia in /packages/web-console ([#2735](https://github.com/vibeunion/supacloud/issues/2735)) ([18a8842](https://github.com/vibeunion/supacloud/commit/18a8842a51f1212e61205b13c2edb610070bae8a))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#2737](https://github.com/vibeunion/supacloud/issues/2737)) ([123fb14](https://github.com/vibeunion/supacloud/commit/123fb14c0c162479d75041d53a05cfa05473edac))

## [0.59.4](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.3...web-console-v0.59.4) (2026-11-20)


### Bug Fixes

* **deps-dev:** bump jsdom from 31.0.0 to 31.0.1 in /packages/web-console ([#2715](https://github.com/vibeunion/supacloud/issues/2715)) ([3b9ffe4](https://github.com/vibeunion/supacloud/commit/3b9ffe4902c7896afab8557b706ed590d1e462fa))
* **deps-dev:** bump postcss in /packages/web-console ([#2713](https://github.com/vibeunion/supacloud/issues/2713)) ([d678e9f](https://github.com/vibeunion/supacloud/commit/d678e9f1b88e13dc5ba3b9ecfea718850e49e7e3))
* **deps-dev:** bump tailwind-variants in /packages/web-console ([#2714](https://github.com/vibeunion/supacloud/issues/2714)) ([783a14a](https://github.com/vibeunion/supacloud/commit/783a14abbabaa24514b4f3276f5be2a67cb3a858))
* **deps:** bump @svadmin/ai-elements from 0.15.3 to 0.15.5 in /packages/web-console ([#2711](https://github.com/vibeunion/supacloud/issues/2711)) ([7b97240](https://github.com/vibeunion/supacloud/commit/7b97240a0b3e26e2634b606d1d460e5910483c23))
* **deps:** bump @svadmin/sveltekit from 0.13.35 to 0.13.37 in /packages/web-console ([#2712](https://github.com/vibeunion/supacloud/issues/2712)) ([a5bbb87](https://github.com/vibeunion/supacloud/commit/a5bbb87a8189fbe7a19adec4b18cda5bc0303144))

## [0.59.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.2...web-console-v0.59.3) (2026-11-16)


### Miscellaneous Chores

* **web-console:** bump svadmin ui to 0.131.2 ([#2657](https://github.com/vibeunion/supacloud/issues/2657)) ([51c67e4](https://github.com/vibeunion/supacloud/commit/51c67e45303acae7d612be393e4f665deb2b1069))

## [0.59.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.1...web-console-v0.59.2) (2026-11-16)


### Miscellaneous Chores

* **web-console:** upgrade svadmin to latest compatible set ([#2656](https://github.com/vibeunion/supacloud/issues/2656)) ([70a42b4](https://github.com/vibeunion/supacloud/commit/70a42b4d48a02e52abaec52fd80825b1fdae6457))

## [0.59.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.59.0...web-console-v0.59.1) (2026-11-15)


### Bug Fixes

* **deps:** adopt compatible Lite, SDK and console upgrades ([#2633](https://github.com/vibeunion/supacloud/issues/2633)) ([90cd99e](https://github.com/vibeunion/supacloud/commit/90cd99e1cbb3f9e9ca55aff56997982bdcbabb45))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.58.0...web-console-v0.59.0) (2026-11-14)


### Features

* **delivery:** add Cloudflare-style optimization policy ([#2647](https://github.com/vibeunion/supacloud/issues/2647)) ([0c8b3e4](https://github.com/vibeunion/supacloud/commit/0c8b3e40514482bb59d4d6a94967dc46f96180db))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.57.0...web-console-v0.58.0) (2026-11-12)


### Features

* support Tencent SMS validity minutes ([#2617](https://github.com/vibeunion/supacloud/issues/2617)) ([8c6f0bc](https://github.com/vibeunion/supacloud/commit/8c6f0bcbdd0ee8830eaae3514125a4ce95d38119))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.56.3...web-console-v0.57.0) (2026-11-11)


### Features

* **auth:** add Tencent Cloud SMS OTP provider ([#2601](https://github.com/vibeunion/supacloud/issues/2601)) ([11e5ef7](https://github.com/vibeunion/supacloud/commit/11e5ef7cfd00d0b9102892113d34f8af852b8f98))


### Bug Fixes

* **management-api:** preserve sealed migration checksums ([#2600](https://github.com/vibeunion/supacloud/issues/2600)) ([530ee07](https://github.com/vibeunion/supacloud/commit/530ee0747c42b1f38f850437f3abf9b9f78d9bd9))

## [0.56.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.56.2...web-console-v0.56.3) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.56.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.56.1...web-console-v0.56.2) (2026-11-11)


### Bug Fixes

* **ci:** restore main's Elysia pin and TanStack dedupe ([#2585](https://github.com/vibeunion/supacloud/issues/2585)) ([96c3130](https://github.com/vibeunion/supacloud/commit/96c31304224f8cd8ca03a8525850a4859472fd6d))
* publish the pending-work app subpath with the next elysia release ([#2553](https://github.com/vibeunion/supacloud/issues/2553)) ([94ccd82](https://github.com/vibeunion/supacloud/commit/94ccd82e3848c135e80f07e3c83e4b808c0ee062))


### Miscellaneous Chores

* **deps-dev:** bump bits-ui in /packages/web-console ([#2578](https://github.com/vibeunion/supacloud/issues/2578)) ([c0485e4](https://github.com/vibeunion/supacloud/commit/c0485e42b5f46f0196d53a529b6c6bd8134bc960))
* **deps-dev:** bump jsdom in /packages/web-console ([#2555](https://github.com/vibeunion/supacloud/issues/2555)) ([db1b45f](https://github.com/vibeunion/supacloud/commit/db1b45f497ccac13839506f40ccd51fdabbe96ec))
* **deps-dev:** bump svelte-sonner in /packages/web-console ([#2580](https://github.com/vibeunion/supacloud/issues/2580)) ([47ad581](https://github.com/vibeunion/supacloud/commit/47ad5816d10d80830b8194bfd4762f75cc457d6f))
* **deps-dev:** bump tailwindcss in /packages/web-console ([#2581](https://github.com/vibeunion/supacloud/issues/2581)) ([b703f55](https://github.com/vibeunion/supacloud/commit/b703f559f849831d263a2c51d7c441fa5ce9379a))
* **deps-dev:** bump vite from 8.3.5 to 8.3.6 in /packages/web-console ([#2561](https://github.com/vibeunion/supacloud/issues/2561)) ([3c3f6af](https://github.com/vibeunion/supacloud/commit/3c3f6af7354d121d7fe03e6adefb179a3626df6b))
* **deps:** bump @svadmin/ai-elements in /packages/web-console ([#2579](https://github.com/vibeunion/supacloud/issues/2579)) ([512736f](https://github.com/vibeunion/supacloud/commit/512736f0105e8907fd0fe63a7fa5de7c0a7898ec))
* **deps:** bump @svadmin/core in /packages/web-console ([#2554](https://github.com/vibeunion/supacloud/issues/2554)) ([236080f](https://github.com/vibeunion/supacloud/commit/236080feb6924c084964c9b52e09523c099228b4))
* **deps:** bump @svadmin/elysia in /packages/web-console ([#2577](https://github.com/vibeunion/supacloud/issues/2577)) ([36adabb](https://github.com/vibeunion/supacloud/commit/36adabbafba4e8bc632dbf870ee7b05a37903b6e))
* **deps:** bump @svadmin/ui in /packages/web-console ([#2556](https://github.com/vibeunion/supacloud/issues/2556)) ([2832d85](https://github.com/vibeunion/supacloud/commit/2832d854ce1b4bc6b6c4be493e7e370dfe4ace0c))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#2558](https://github.com/vibeunion/supacloud/issues/2558)) ([beb6101](https://github.com/vibeunion/supacloud/commit/beb6101fa0bc3d07fba0f2fea615aac6e23f90d5))

## [0.56.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.56.0...web-console-v0.56.1) (2026-11-06)


### Miscellaneous Chores

* **deps-dev:** bump @tailwindcss/postcss in /packages/web-console ([#2472](https://github.com/vibeunion/supacloud/issues/2472)) ([60b5965](https://github.com/vibeunion/supacloud/commit/60b5965578990c5d8f30c8d90a3c0e1bf3d7b84f))
* **deps-dev:** bump @tailwindcss/vite in /packages/web-console ([#2476](https://github.com/vibeunion/supacloud/issues/2476)) ([6af82e8](https://github.com/vibeunion/supacloud/commit/6af82e8c690a85e11e618318bd1c78d0754fedd7))
* **deps-dev:** bump bits-ui in /packages/web-console ([#2474](https://github.com/vibeunion/supacloud/issues/2474)) ([dd6991f](https://github.com/vibeunion/supacloud/commit/dd6991f604461459464631830754903d199a56a5))
* **deps-dev:** bump tailwindcss in /packages/web-console ([#2470](https://github.com/vibeunion/supacloud/issues/2470)) ([7c24d72](https://github.com/vibeunion/supacloud/commit/7c24d722355a8dab1c4bb7ce7671cd6aaef50915))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#2475](https://github.com/vibeunion/supacloud/issues/2475)) ([baf236f](https://github.com/vibeunion/supacloud/commit/baf236ffcb24f5cf64798744e701e2b61f51ae8f))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.55.2...web-console-v0.56.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))


### Miscellaneous Chores

* **web-console:** upgrade compatible SVAdmin packages ([#2438](https://github.com/vibeunion/supacloud/issues/2438)) ([abae475](https://github.com/vibeunion/supacloud/commit/abae475497dd6947992e484386716c7471634070))
* **web-console:** upgrade SVAdmin packages to latest npm releases ([#2439](https://github.com/vibeunion/supacloud/issues/2439)) ([ec634b7](https://github.com/vibeunion/supacloud/commit/ec634b7392e5c526c2643c92509b04e6f3359f11))

## [0.55.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.55.1...web-console-v0.55.2) (2026-11-03)


### Elegance & Refactoring

* **web-console:** name pg_cron page columns ([#2410](https://github.com/vibeunion/supacloud/issues/2410)) ([18d36dc](https://github.com/vibeunion/supacloud/commit/18d36dc2d1626197dc0308e1d0805f3aa5e0ab75))

## [0.55.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.55.0...web-console-v0.55.1) (2026-11-02)


### Elegance & Refactoring

* **web-console:** reuse svadmin content primitives ([#2373](https://github.com/vibeunion/supacloud/issues/2373)) ([9471da1](https://github.com/vibeunion/supacloud/commit/9471da1b06bc1ac1d4ebe2f58ab612f0f4aa5b77))


### Miscellaneous Chores

* **web-console:** upgrade svadmin to latest release ([#2372](https://github.com/vibeunion/supacloud/issues/2372)) ([e8d49f3](https://github.com/vibeunion/supacloud/commit/e8d49f3dec6db981760b56622a40d8822519f4e2))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.54.3...web-console-v0.55.0) (2026-10-31)


### Features

* **web-console:** migrate applications page to svadmin ([#2320](https://github.com/vibeunion/supacloud/issues/2320)) ([b643a27](https://github.com/vibeunion/supacloud/commit/b643a279debe862c3feb71e4da10c7d65bdb8769))


### Miscellaneous Chores

* **web-console:** remove unused markdown and highlighting dependencies ([#2319](https://github.com/vibeunion/supacloud/issues/2319)) ([254067b](https://github.com/vibeunion/supacloud/commit/254067b21e9c7be88c910c75d1346943a008f900))
* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.54.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.54.2...web-console-v0.54.3) (2026-10-31)


### Miscellaneous Chores

* **deps-dev:** bump svelte in /packages/web-console ([#2296](https://github.com/vibeunion/supacloud/issues/2296)) ([2b6861b](https://github.com/vibeunion/supacloud/commit/2b6861b2210492c51a41c38b05a73dc9416ca5d3))
* **deps-dev:** bump svelte-sonner in /packages/web-console ([#2304](https://github.com/vibeunion/supacloud/issues/2304)) ([8a42bb6](https://github.com/vibeunion/supacloud/commit/8a42bb6ac44749bcf6208077fea0835c0caf9852))
* **deps-dev:** bump vite from 8.3.4 to 8.3.5 in /packages/web-console ([#2301](https://github.com/vibeunion/supacloud/issues/2301)) ([d084737](https://github.com/vibeunion/supacloud/commit/d084737ffbdb82350f75def3534f3f1ba396ff2a))
* **deps:** bump @tanstack/svelte-query in /packages/web-console ([#2305](https://github.com/vibeunion/supacloud/issues/2305)) ([d17519a](https://github.com/vibeunion/supacloud/commit/d17519a2bebff1e6846534f0c04664cb15b6ba86))
* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))
* **web-console:** update jsdom and stabilize worker stress reports ([#2302](https://github.com/vibeunion/supacloud/issues/2302)) ([76d5e35](https://github.com/vibeunion/supacloud/commit/76d5e355edcaf7a515dc09d5a687bd6878ee2418))
* **web-console:** upgrade svadmin and adopt product page primitives ([#2311](https://github.com/vibeunion/supacloud/issues/2311)) ([37c42e0](https://github.com/vibeunion/supacloud/commit/37c42e0beaa0a2f08298067bfa75ce724f636b2e))

## [0.54.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.54.1...web-console-v0.54.2) (2026-10-28)


### Miscellaneous Chores

* **web-console:** upgrade svadmin to the latest release ([#2279](https://github.com/vibeunion/supacloud/issues/2279)) ([8ba3869](https://github.com/vibeunion/supacloud/commit/8ba386910fb4ad47cb34f2a241d4e7dbb5dabf36))

## [0.54.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.54.0...web-console-v0.54.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.53.0...web-console-v0.54.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.5...web-console-v0.53.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.52.5](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.4...web-console-v0.52.5) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.52.4](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.3...web-console-v0.52.4) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.52.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.2...web-console-v0.52.3) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.52.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.1...web-console-v0.52.2) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.52.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.52.0...web-console-v0.52.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.51.0...web-console-v0.52.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))

### Features

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.50.1...web-console-v0.51.0) (2026-10-10)


### Features

* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.50.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.50.0...web-console-v0.50.1) (2026-10-09)


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit in /packages/web-console ([#1727](https://github.com/vibeunion/supacloud/issues/1727)) ([94fa750](https://github.com/vibeunion/supacloud/commit/94fa750fb992bbff8575da3a1270bcf146cfcb9e))
* **deps-dev:** bump @types/node in /packages/web-console ([#1729](https://github.com/vibeunion/supacloud/issues/1729)) ([ae0c6e0](https://github.com/vibeunion/supacloud/commit/ae0c6e0c2d2ea342b0625f27bc9cc36f35510d54))
* **deps-dev:** bump bits-ui in /packages/web-console ([#1714](https://github.com/vibeunion/supacloud/issues/1714)) ([eaf159e](https://github.com/vibeunion/supacloud/commit/eaf159eb0fc927159b8ed33be6954b5f5a44d628))
* **deps-dev:** bump vite from 8.3.0 to 8.3.3 in /packages/web-console ([#1726](https://github.com/vibeunion/supacloud/issues/1726)) ([4e84237](https://github.com/vibeunion/supacloud/commit/4e84237551236aee0a0f77561ec833c3f85bbf6f))
* **deps:** bump isomorphic-dompurify in /packages/web-console ([#1720](https://github.com/vibeunion/supacloud/issues/1720)) ([2ee4dad](https://github.com/vibeunion/supacloud/commit/2ee4dadd80028a29a7f992e310c5268258ca6dd7))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.49.2...web-console-v0.50.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))

## [0.49.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.49.1...web-console-v0.49.2) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.49.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.49.0...web-console-v0.49.1) (2026-10-06)


### Bug Fixes

* **web-console:** enforce typed auth URL configuration contract ([#1663](https://github.com/vibeunion/supacloud/issues/1663)) ([958efa9](https://github.com/vibeunion/supacloud/commit/958efa9a87fdb143578343a8946b1e5e4d248d71))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.48.0...web-console-v0.49.0) (2026-10-05)


### Features

* **web-console:** upgrade svadmin and type auth mutations ([#1662](https://github.com/vibeunion/supacloud/issues/1662)) ([b7bc46c](https://github.com/vibeunion/supacloud/commit/b7bc46cb3aeb57decd9265699cc66a6dd8c0d4ea))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.47.0...web-console-v0.48.0) (2026-10-05)


### Features

* **web-console:** preserve typed svadmin resource reads ([#1656](https://github.com/vibeunion/supacloud/issues/1656)) ([2d83827](https://github.com/vibeunion/supacloud/commit/2d8382736a4d877d52e0d03705819bc952bf3a0c))


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.46.0...web-console-v0.47.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.45.1...web-console-v0.46.0) (2026-10-04)


### Features

* establish single-node delivery baseline ([#1632](https://github.com/vibeunion/supacloud/issues/1632)) ([926de6c](https://github.com/vibeunion/supacloud/commit/926de6c6c72940f7c03e046908ef446c54d37621))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.45.0...web-console-v0.45.1) (2026-10-02)


### Miscellaneous Chores

* **web-console:** upgrade svadmin ui to 0.81.0 ([#1589](https://github.com/vibeunion/supacloud/issues/1589)) ([49498d3](https://github.com/vibeunion/supacloud/commit/49498d3c713b8ef83cbf8224706155e0ebbe208d))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.44.0...web-console-v0.45.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.43.0...web-console-v0.44.0) (2026-09-30)


### Features

* **console:** safely inspect delivered application development context ([#1522](https://github.com/vibeunion/supacloud/issues/1522)) ([db25fc2](https://github.com/vibeunion/supacloud/commit/db25fc2844a18aea660e5fdd5249486f40ec1458))


### Miscellaneous Chores

* **deps:** patch high-severity audit advisories in web-console ([#1521](https://github.com/vibeunion/supacloud/issues/1521)) ([1be1ece](https://github.com/vibeunion/supacloud/commit/1be1ece3f4fa150508e4f54c6dc9d84a7868057f))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.42.3...web-console-v0.43.0) (2026-09-28)


### Features

* **console:** add read-only application dashboard ([#1493](https://github.com/vibeunion/supacloud/issues/1493)) ([38bf51a](https://github.com/vibeunion/supacloud/commit/38bf51a6424ed5c5cc45361e4d89e77be31eb927))

## [0.42.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.42.2...web-console-v0.42.3) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.42.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.42.1...web-console-v0.42.2) (2026-09-26)


### Miscellaneous Chores

* **web-console:** upgrade svadmin packages ([#1449](https://github.com/vibeunion/supacloud/issues/1449)) ([cf6334c](https://github.com/vibeunion/supacloud/commit/cf6334cb4a913b60f8feae3eb726d033a8c67c1b))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.42.0...web-console-v0.42.1) (2026-09-23)


### Miscellaneous Chores

* **web-console:** upgrade SVAdmin packages to 0.75 ([2ef0f8d](https://github.com/vibeunion/supacloud/commit/2ef0f8db9005be2a140e9aa20750af53cab9bb2b))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.41.1...web-console-v0.42.0) (2026-09-22)


### Features

* **management-api:** validate the project dashboard summary route ([f1e7bc1](https://github.com/vibeunion/supacloud/commit/f1e7bc14911d2a97dd9ac17414bc681e68bfa991))
* **web-console:** add validated project data-layer contracts ([#1381](https://github.com/vibeunion/supacloud/issues/1381)) ([4da077e](https://github.com/vibeunion/supacloud/commit/4da077e0107101bc49b30304c3fe7e3b58c86ce4))
* **web-console:** drive JWT settings through a validated contract ([#1392](https://github.com/vibeunion/supacloud/issues/1392)) ([272d637](https://github.com/vibeunion/supacloud/commit/272d6372c3b8085846da2c4cbac2c97f798e24a3))
* **web-console:** drive project pooling through the validated state API ([2316899](https://github.com/vibeunion/supacloud/commit/23168990d8a8c0820a84acdae83804449b2210d9))
* **web-console:** drive service controls through the validated contract ([085efd8](https://github.com/vibeunion/supacloud/commit/085efd8780a44b0a14fc583ef013499a7ed66576))
* **web-console:** harden auth settings boundaries ([a2987bd](https://github.com/vibeunion/supacloud/commit/a2987bd50ef0885b4b034aeb4a57b0ce4a913817))
* **web-console:** rebuild the project overview on validated contracts ([f28428a](https://github.com/vibeunion/supacloud/commit/f28428ad9d2ec55d0c742f2fe539f1bc769e2fab))
* **web-console:** rebuild the task center on validated contracts ([#1391](https://github.com/vibeunion/supacloud/issues/1391)) ([c4d2b8f](https://github.com/vibeunion/supacloud/commit/c4d2b8f0f076ed8c1dc3d3ed6d22c1532c6ae66a))
* **web-console:** wire dashboard and project routes to validated contracts ([#1384](https://github.com/vibeunion/supacloud/issues/1384)) ([15f5913](https://github.com/vibeunion/supacloud/commit/15f5913516ca128dac03177533072bd1b7f5eb3d))


### Bug Fixes

* **web-console:** isolate table rows from the active project context ([f2ecdaf](https://github.com/vibeunion/supacloud/commit/f2ecdaf73086d4b4dba1f8e1a6bfaf7d6f220863))

## [0.41.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.41.0...web-console-v0.41.1) (2026-09-22)


### Miscellaneous Chores

* **web-console:** upgrade SVAdmin to latest and migrate contracts ([#1358](https://github.com/vibeunion/supacloud/issues/1358)) ([efbfb8a](https://github.com/vibeunion/supacloud/commit/efbfb8a5cd30dfa8f380be89132f7b623b1055f4))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.40.0...web-console-v0.41.0) (2026-09-16)


### Features

* **extensions:** manage canonical pgflow installation and pause state ([#1331](https://github.com/vibeunion/supacloud/issues/1331)) ([aa666eb](https://github.com/vibeunion/supacloud/commit/aa666eb48130508f39a41523d8aeefdf25912e9a))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.39.1...web-console-v0.40.0) (2026-09-16)


### Features

* **admin:** report deployed platform versions ([#794](https://github.com/vibeunion/supacloud/issues/794)) ([1ed128c](https://github.com/vibeunion/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))
* **auth:** add project OAuth Server console and GoTrue admin proxy ([#1293](https://github.com/vibeunion/supacloud/issues/1293)) ([2cbc565](https://github.com/vibeunion/supacloud/commit/2cbc5657ee59d173869cbf36d979b14babd81e56))
* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))
* **database:** add governance linter and RPC catalog ([#1048](https://github.com/vibeunion/supacloud/issues/1048)) ([c0d1192](https://github.com/vibeunion/supacloud/commit/c0d1192296420fb997766af1a134a227f1d205ad))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/vibeunion/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **hosting:** add frontend hosting environments, versions, and console ([#1292](https://github.com/vibeunion/supacloud/issues/1292)) ([4a5dc78](https://github.com/vibeunion/supacloud/commit/4a5dc78cbb827ff22e5b714c3311c377db44ea67))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))
* **runtime:** attest canonical activations ([#868](https://github.com/vibeunion/supacloud/issues/868)) ([636433e](https://github.com/vibeunion/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/vibeunion/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))
* **web-console:** normalize admin list envelopes ([#849](https://github.com/vibeunion/supacloud/issues/849)) ([1034792](https://github.com/vibeunion/supacloud/commit/103479292dd38f3c5adca38375f5192aaaec4a0f))
* **web-console:** persist SQL editor drafts and typed table forms ([#1294](https://github.com/vibeunion/supacloud/issues/1294)) ([1eadf8b](https://github.com/vibeunion/supacloud/commit/1eadf8b2001506d02d4d978ee223168705a60a90))
* **web-console:** upgrade SVAdmin dependencies and Tailwind v4 theme styles ([#1191](https://github.com/vibeunion/supacloud/issues/1191)) ([67fa640](https://github.com/vibeunion/supacloud/commit/67fa640ccc617c7131f49132a92b346151aeb711))
* **web-console:** upgrade svadmin UI integration ([#930](https://github.com/vibeunion/supacloud/issues/930)) ([a8a110b](https://github.com/vibeunion/supacloud/commit/a8a110be08b022212132274d171234dcdea4e7b4))


### Bug Fixes

* **compiler:** align migration dependency pin with released elysia 0.15.0 ([#1324](https://github.com/vibeunion/supacloud/issues/1324)) ([459ee84](https://github.com/vibeunion/supacloud/commit/459ee840ade78b7f5891a678ef8ccbdd29631a30))
* **console:** fix overview navigation, dashboard table counts, and function build diagnostics ([5a689a9](https://github.com/vibeunion/supacloud/commit/5a689a9838b3ab140e58e07cd31e7af367c7f471))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/vibeunion/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* harden GoTrue upgrade runtime and CLI compatibility ([#1084](https://github.com/vibeunion/supacloud/issues/1084)) ([3ad2bac](https://github.com/vibeunion/supacloud/commit/3ad2bacad53cdff314d7120c77c9bffff067b2fe))
* resolve all GitHub Code Quality findings ([#952](https://github.com/vibeunion/supacloud/issues/952)) ([df0fb0c](https://github.com/vibeunion/supacloud/commit/df0fb0c53eb9a6424565bf39f1ce2f00ace429f1))


### Elegance & Refactoring

* **admin:** adopt scoped svadmin providers ([#856](https://github.com/vibeunion/supacloud/issues/856)) ([6b019d3](https://github.com/vibeunion/supacloud/commit/6b019d3ac22d74ddbe75184a4b37257d25575a96))


### Performance Improvements

* **compiler,web-console:** optimize I/O with Bun APIs, Vite pre-bundling, and graph algorithms ([#1246](https://github.com/vibeunion/supacloud/issues/1246)) ([1db9458](https://github.com/vibeunion/supacloud/commit/1db9458bb620c32476597c5bf795d00e63700559))


### Documentation

* **web-console:** clarify svadmin package provenance ([#1319](https://github.com/vibeunion/supacloud/issues/1319)) ([d0e4379](https://github.com/vibeunion/supacloud/commit/d0e437960fef8021d967947290e59a392d42df68))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))
* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))
* **deps:** upgrade SVAdmin packages to npm latest ([#1295](https://github.com/vibeunion/supacloud/issues/1295)) ([6c9a406](https://github.com/vibeunion/supacloud/commit/6c9a4063d6d05b6bf57d63d5a03b134c95174ec0))
* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))
* **deps:** upgrade workspace dependencies and svadmin ([#1071](https://github.com/vibeunion/supacloud/issues/1071)) ([2e14fad](https://github.com/vibeunion/supacloud/commit/2e14fadef89c59336d71e237b961176e3611c55b))
* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))
* release main ([f8262b9](https://github.com/vibeunion/supacloud/commit/f8262b9b9ad50d05433e400c88eac4ae94bc8711))
* release main ([48db1e2](https://github.com/vibeunion/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([#1003](https://github.com/vibeunion/supacloud/issues/1003)) ([c966274](https://github.com/vibeunion/supacloud/commit/c9662744ca6f407ea0beff5f63487f6f8fd2ca8e))
* release main ([#1049](https://github.com/vibeunion/supacloud/issues/1049)) ([d5b4e14](https://github.com/vibeunion/supacloud/commit/d5b4e14a727b8319bf1b55d24fca4e6de21e164e))
* release main ([#1068](https://github.com/vibeunion/supacloud/issues/1068)) ([22f9b62](https://github.com/vibeunion/supacloud/commit/22f9b62d25dc059a734f3b168a7b8cd82cdd7a6e))
* release main ([#1070](https://github.com/vibeunion/supacloud/issues/1070)) ([9ac012c](https://github.com/vibeunion/supacloud/commit/9ac012cbc5ea610688631cdfb376bb851355c73a))
* release main ([#1088](https://github.com/vibeunion/supacloud/issues/1088)) ([aa3c605](https://github.com/vibeunion/supacloud/commit/aa3c6053f658d0af23f541d5d10f43e9a6e3c29e))
* release main ([#1130](https://github.com/vibeunion/supacloud/issues/1130)) ([250e7de](https://github.com/vibeunion/supacloud/commit/250e7de72d9b08968f6d346fce391d2fb444cb5b))
* release main ([#1137](https://github.com/vibeunion/supacloud/issues/1137)) ([a1f6219](https://github.com/vibeunion/supacloud/commit/a1f6219e19a897e9f1025bd10483ca453fd6c220))
* release main ([#1156](https://github.com/vibeunion/supacloud/issues/1156)) ([3827ba0](https://github.com/vibeunion/supacloud/commit/3827ba09bc1dd1c37e5075773900e2005aed3e0f))
* release main ([#1192](https://github.com/vibeunion/supacloud/issues/1192)) ([1e505e1](https://github.com/vibeunion/supacloud/commit/1e505e1713c918c07596110c2078cb88bdc5e9bd))
* release main ([#1247](https://github.com/vibeunion/supacloud/issues/1247)) ([b21ffe3](https://github.com/vibeunion/supacloud/commit/b21ffe3dfec4d8513dfcb1ff59092b4f89ff344f))
* release main ([#1296](https://github.com/vibeunion/supacloud/issues/1296)) ([1cb6cb3](https://github.com/vibeunion/supacloud/commit/1cb6cb302064ecedba544886314dbf31d4494d91))
* release main ([#796](https://github.com/vibeunion/supacloud/issues/796)) ([f336cc1](https://github.com/vibeunion/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#835](https://github.com/vibeunion/supacloud/issues/835)) ([4d8348a](https://github.com/vibeunion/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* release main ([#841](https://github.com/vibeunion/supacloud/issues/841)) ([83a0367](https://github.com/vibeunion/supacloud/commit/83a03676f5d2334523c8c52d646e875467256b10))
* release main ([#850](https://github.com/vibeunion/supacloud/issues/850)) ([058c22e](https://github.com/vibeunion/supacloud/commit/058c22e9e8b8867c424b57ea2e601fe6fe796eb7))
* release main ([#858](https://github.com/vibeunion/supacloud/issues/858)) ([7cd1d59](https://github.com/vibeunion/supacloud/commit/7cd1d59a743a01d385020cdbec6b6af41534a276))
* release main ([#867](https://github.com/vibeunion/supacloud/issues/867)) ([42ea8f3](https://github.com/vibeunion/supacloud/commit/42ea8f3d3ee33197abb5b2e931f0ea299006c7e6))
* release main ([#928](https://github.com/vibeunion/supacloud/issues/928)) ([46c12d7](https://github.com/vibeunion/supacloud/commit/46c12d7023efa643f17efdd18cbb0d315c8f3cd3))
* release main ([#934](https://github.com/vibeunion/supacloud/issues/934)) ([941efa5](https://github.com/vibeunion/supacloud/commit/941efa5a022612f6ad0e66ef23eea2101d6f8a29))
* release main ([#960](https://github.com/vibeunion/supacloud/issues/960)) ([e25ba9f](https://github.com/vibeunion/supacloud/commit/e25ba9fdc53aa7874b2eb230b9ed80a435e09a72))
* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.39.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.39.0...web-console-v0.39.1) (2026-09-16)


### Documentation

* **web-console:** clarify svadmin package provenance ([#1319](https://github.com/vibeunion/supacloud/issues/1319)) ([d0e4379](https://github.com/vibeunion/supacloud/commit/d0e437960fef8021d967947290e59a392d42df68))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.38.1...web-console-v0.39.0) (2026-09-14)


### Features

* **auth:** add project OAuth Server console and GoTrue admin proxy ([#1293](https://github.com/vibeunion/supacloud/issues/1293)) ([2cbc565](https://github.com/vibeunion/supacloud/commit/2cbc5657ee59d173869cbf36d979b14babd81e56))
* **hosting:** add frontend hosting environments, versions, and console ([#1292](https://github.com/vibeunion/supacloud/issues/1292)) ([4a5dc78](https://github.com/vibeunion/supacloud/commit/4a5dc78cbb827ff22e5b714c3311c377db44ea67))
* **web-console:** persist SQL editor drafts and typed table forms ([#1294](https://github.com/vibeunion/supacloud/issues/1294)) ([1eadf8b](https://github.com/vibeunion/supacloud/commit/1eadf8b2001506d02d4d978ee223168705a60a90))


### Miscellaneous Chores

* **deps:** upgrade SVAdmin packages to npm latest ([#1295](https://github.com/vibeunion/supacloud/issues/1295)) ([6c9a406](https://github.com/vibeunion/supacloud/commit/6c9a4063d6d05b6bf57d63d5a03b134c95174ec0))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.38.0...web-console-v0.38.1) (2026-09-09)


### Performance Improvements

* **compiler,web-console:** optimize I/O with Bun APIs, Vite pre-bundling, and graph algorithms ([#1246](https://github.com/vibeunion/supacloud/issues/1246)) ([1db9458](https://github.com/vibeunion/supacloud/commit/1db9458bb620c32476597c5bf795d00e63700559))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.37.0...web-console-v0.38.0) (2026-09-07)


### Features

* **web-console:** upgrade SVAdmin dependencies and Tailwind v4 theme styles ([#1191](https://github.com/vibeunion/supacloud/issues/1191)) ([67fa640](https://github.com/vibeunion/supacloud/commit/67fa640ccc617c7131f49132a92b346151aeb711))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.36.2...web-console-v0.37.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.36.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.36.1...web-console-v0.36.2) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.36.0...web-console-v0.36.1) (2026-09-04)


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.35.3...web-console-v0.36.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))

## [0.35.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.35.2...web-console-v0.35.3) (2026-09-02)


### Bug Fixes

* harden GoTrue upgrade runtime and CLI compatibility ([#1084](https://github.com/vibeunion/supacloud/issues/1084)) ([3ad2bac](https://github.com/vibeunion/supacloud/commit/3ad2bacad53cdff314d7120c77c9bffff067b2fe))

## [0.35.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.35.1...web-console-v0.35.2) (2026-09-01)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1071](https://github.com/vibeunion/supacloud/issues/1071)) ([2e14fad](https://github.com/vibeunion/supacloud/commit/2e14fadef89c59336d71e237b961176e3611c55b))

## [0.35.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.35.0...web-console-v0.35.1) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/web-console-v0.34.3...web-console-v0.35.0) (2026-08-28)


### Features

* **database:** add governance linter and RPC catalog ([#1048](https://github.com/vibeunion/supacloud/issues/1048)) ([c0d1192](https://github.com/vibeunion/supacloud/commit/c0d1192296420fb997766af1a134a227f1d205ad))

## [0.34.3](https://github.com/vibeunion/supacloud/compare/web-console-v0.34.2...web-console-v0.34.3) (2026-08-19)


### Bug Fixes

* **console:** fix overview navigation, dashboard table counts, and function build diagnostics ([5a689a9](https://github.com/vibeunion/supacloud/commit/5a689a9838b3ab140e58e07cd31e7af367c7f471))

## [0.34.2](https://github.com/vibeunion/supacloud/compare/web-console-v0.34.1...web-console-v0.34.2) (2026-08-18)


### Bug Fixes

* resolve all GitHub Code Quality findings ([#952](https://github.com/vibeunion/supacloud/issues/952)) ([df0fb0c](https://github.com/vibeunion/supacloud/commit/df0fb0c53eb9a6424565bf39f1ce2f00ace429f1))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/web-console-v0.34.0...web-console-v0.34.1) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.34.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.33.0...web-console-v0.34.0) (2026-08-16)


### Features

* **web-console:** upgrade svadmin UI integration ([#930](https://github.com/zuohuadong/supacloud/issues/930)) ([a8a110b](https://github.com/zuohuadong/supacloud/commit/a8a110be08b022212132274d171234dcdea4e7b4))

## [0.33.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.32.1...web-console-v0.33.0) (2026-08-12)


### Features

* **runtime:** attest canonical activations ([#868](https://github.com/zuohuadong/supacloud/issues/868)) ([636433e](https://github.com/zuohuadong/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))

## [0.32.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.32.0...web-console-v0.32.1) (2026-08-11)


### Elegance & Refactoring

* **admin:** adopt scoped svadmin providers ([#856](https://github.com/zuohuadong/supacloud/issues/856)) ([6b019d3](https://github.com/zuohuadong/supacloud/commit/6b019d3ac22d74ddbe75184a4b37257d25575a96))

## [0.32.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.31.0...web-console-v0.32.0) (2026-08-11)


### Features

* **web-console:** normalize admin list envelopes ([#849](https://github.com/zuohuadong/supacloud/issues/849)) ([1034792](https://github.com/zuohuadong/supacloud/commit/103479292dd38f3c5adca38375f5192aaaec4a0f))

## [0.31.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.30.1...web-console-v0.31.0) (2026-08-11)


### Features

* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))
* **auth:** complete GoTrue platform controls ([5e5483e](https://github.com/zuohuadong/supacloud/commit/5e5483e91420ba240814cf7c85787c1cdebd7453))
* **auth:** complete GoTrue platform controls ([bc71998](https://github.com/zuohuadong/supacloud/commit/bc719989a5e28381f73a069df3d9fc03ca124bd3))
* **cache:** add pgredis control plane and console ([76000b8](https://github.com/zuohuadong/supacloud/commit/76000b862f0dda088244012f4915da9f9a1bd57a))
* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* **console:** reorganize navigation hierarchy ([303326c](https://github.com/zuohuadong/supacloud/commit/303326cfa8ebb5df860c77f21fbad15bc799e0bb))
* **console:** surface canonical auth sessions and safe JWT truth ([#481](https://github.com/zuohuadong/supacloud/issues/481)) ([c6b7475](https://github.com/zuohuadong/supacloud/commit/c6b7475e7727088d7d149c05fd587222789fdddc))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))
* **web-console:** rebuild dashboard with search, status cards, and navigation ([1b7424a](https://github.com/zuohuadong/supacloud/commit/1b7424a9c123ea39b64df08d2af6628b16c4e636))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* address reported Studio and platform defects ([19656bb](https://github.com/zuohuadong/supacloud/commit/19656bb19f73ec94581cf38370fffaae8321378d))
* **backups:** harden physical backup and PITR safety ([033a448](https://github.com/zuohuadong/supacloud/commit/033a448fcd655c3d28cf741736bb62c6c493760c))
* **backups:** verify completed pgBackRest backups ([3cfd1a1](https://github.com/zuohuadong/supacloud/commit/3cfd1a1704df4a54eab01e13c88e502f12ed7aac))
* **ci:** align migration contract and patch fast-uri ([7765e7f](https://github.com/zuohuadong/supacloud/commit/7765e7fe844be2f5fcab28854f83b5628b7bc552))
* **console:** render duplicate query statistics safely ([069095d](https://github.com/zuohuadong/supacloud/commit/069095d9c36508d844f8c080985e94771b0a9a8b))
* **console:** resolve CNB issues 47 through 49 ([db734f1](https://github.com/zuohuadong/supacloud/commit/db734f17c68334b28bf7246289e616420e55f291))
* **database:** add migration-backed table creation ([#590](https://github.com/zuohuadong/supacloud/issues/590)) ([c7945f5](https://github.com/zuohuadong/supacloud/commit/c7945f5a349fc23f816075f70ab11b26afd52882))
* **deps:** align dompurify override ([9afe1ae](https://github.com/zuohuadong/supacloud/commit/9afe1ae41cf2eb1dd7885c452a4bd4e32bc8a96d))
* **deps:** remediate high severity audits ([23a0af2](https://github.com/zuohuadong/supacloud/commit/23a0af2dd53b225764da23d182e9c66a13437b5b))
* **edge-runtime:** bound memory across function activations ([#741](https://github.com/zuohuadong/supacloud/issues/741)) ([7711f66](https://github.com/zuohuadong/supacloud/commit/7711f66aa11f50997449931145819f592c118ee3))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* harden project secrets and studio sessions ([#550](https://github.com/zuohuadong/supacloud/issues/550)) ([bdb840b](https://github.com/zuohuadong/supacloud/commit/bdb840bb23974c1cf2a850bd4066294242ccfc75))
* **install:** detect podman before docker to avoid podman-docker misc… ([e94268d](https://github.com/zuohuadong/supacloud/commit/e94268d258c3413b74e769b2ad32d8390ba13be2))
* **pages:** enable zip uploads and managed domains ([#611](https://github.com/zuohuadong/supacloud/issues/611)) ([eec9656](https://github.com/zuohuadong/supacloud/commit/eec9656c96f029ff24a267da6c2133cf8b35b84d))
* **realtime:** add REGION=us-east-1 to systemd template for CDC poller ([aaa32a2](https://github.com/zuohuadong/supacloud/commit/aaa32a2da12d18af71e0834e00edff57ea94c86c))
* **release:** preserve conventional squash titles ([#596](https://github.com/zuohuadong/supacloud/issues/596)) ([76fd5d3](https://github.com/zuohuadong/supacloud/commit/76fd5d3348f58f32d9c16362a4e05417ed3d5b06))
* repair cache, backup, and table setup workflows ([#668](https://github.com/zuohuadong/supacloud/issues/668)) ([66df4a0](https://github.com/zuohuadong/supacloud/commit/66df4a029a4f4d553dddd3cd3b8c27af45eae387))
* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* resolve remaining Studio issue regressions ([#615](https://github.com/zuohuadong/supacloud/issues/615)) ([8ee3a9f](https://github.com/zuohuadong/supacloud/commit/8ee3a9f492fd32977496af5b94b4b93dddb4ba26))
* resolve reported console and Lite issues ([781fba4](https://github.com/zuohuadong/supacloud/commit/781fba47412ed44272dc355d484c9d2c283151c9))
* stabilize Lite shutdown and Studio interactions ([a4d6f19](https://github.com/zuohuadong/supacloud/commit/a4d6f19db6c4aa71702fccec83bfbdd2a0c8b2b1))
* **storage:** complete Studio file management ([#589](https://github.com/zuohuadong/supacloud/issues/589)) ([2ad0b88](https://github.com/zuohuadong/supacloud/commit/2ad0b8865f93aab2444011ebad7cc21f6c5bca28))
* **studio:** repair tenant database access and routes ([#548](https://github.com/zuohuadong/supacloud/issues/548)) ([ef6eada](https://github.com/zuohuadong/supacloud/commit/ef6eada525db800973510f9e93fac3ec47698585))
* **studio:** restore Auth user management ([#577](https://github.com/zuohuadong/supacloud/issues/577)) ([d51a321](https://github.com/zuohuadong/supacloud/commit/d51a32123b489f36f0b2ca703e13f41cc4851d0c))
* **supacloud:** add Idempotency-Key to CORS allowed headers ([aaa32a2](https://github.com/zuohuadong/supacloud/commit/aaa32a2da12d18af71e0834e00edff57ea94c86c))
* **web-console:** normalize migration counts safely ([b3abef5](https://github.com/zuohuadong/supacloud/commit/b3abef5a3a918a08649c3eb194628a8c754976de))
* **web-console:** restore platform dashboard ([#547](https://github.com/zuohuadong/supacloud/issues/547)) ([115ebfc](https://github.com/zuohuadong/supacloud/commit/115ebfc354096be08378e6317044aefd2318141d))
* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit from 2.70.1 to 2.70.2 in /packages/web-console ([bfd02bd](https://github.com/zuohuadong/supacloud/commit/bfd02bd99c1fd92ae06b42dfac68179a0817a70b))
* **deps-dev:** bump jsdom from 29.1.1 to 30.0.0 in /packages/web-console ([7a930e0](https://github.com/zuohuadong/supacloud/commit/7a930e0a663c360d3f2099ca67ebb9138f49c77c))
* **deps-dev:** bump postcss from 8.5.22 to 8.5.23 in /packages/web-console ([ab8c3d3](https://github.com/zuohuadong/supacloud/commit/ab8c3d3f4c1ed566b113baf0c1bfd18b37dcfcf9))
* **deps-dev:** bump postcss from 8.5.23 to 8.5.25 in /packages/web-console ([d6f3c8a](https://github.com/zuohuadong/supacloud/commit/d6f3c8ae5470dc5fcd797ea4a531140766b08276))
* **deps-dev:** bump svelte from 5.56.7 to 5.56.8 in /packages/web-console ([4d9975f](https://github.com/zuohuadong/supacloud/commit/4d9975f5f14c26b540c735569fd2d420643af2a7))
* **deps-dev:** bump svelte-check from 4.7.3 to 4.7.4 in /packages/web-console ([e87a6e9](https://github.com/zuohuadong/supacloud/commit/e87a6e9d237cc6fb9c509c0f8b13962258418082))
* **deps-dev:** bump tailwind-variants from 3.2.2 to 3.3.0 in /packages/web-console ([d3c7263](https://github.com/zuohuadong/supacloud/commit/d3c72631a280589b3d61beebd564b56ce8c4428d))
* **deps-dev:** bump tailwind-variants from 3.3.0 to 3.3.1 in /packages/web-console ([2faff3b](https://github.com/zuohuadong/supacloud/commit/2faff3bc57cf599577591aa06e8be53b427e494c))
* **deps-dev:** bump tailwind-variants in /packages/web-console ([04af188](https://github.com/zuohuadong/supacloud/commit/04af1887aa9b51cc7ac19289f15a0ae85c8fdeb2))
* **deps-dev:** bump vite from 8.1.5 to 8.2.0 in /packages/web-console ([a774f95](https://github.com/zuohuadong/supacloud/commit/a774f95e5a27a77a7610d0247ccb9c0332c04412))
* **deps:** bump marked from 18.0.6 to 18.0.7 in /packages/web-console ([#562](https://github.com/zuohuadong/supacloud/issues/562)) ([535f004](https://github.com/zuohuadong/supacloud/commit/535f004bc3633eef6aa46ba6bcacf09ec13bbfcd))
* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))
* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([4781f6b](https://github.com/zuohuadong/supacloud/commit/4781f6b7dc53750c8285d60118789556d7aedc57))
* release main ([3dc2012](https://github.com/zuohuadong/supacloud/commit/3dc201268e59860c2020065fa8061f7c4a5d2e2e))
* release main ([e7035b8](https://github.com/zuohuadong/supacloud/commit/e7035b8d48b07668aa1fc5677e69563075ce1c0d))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([40872ec](https://github.com/zuohuadong/supacloud/commit/40872ec43d9b6c28bf9c1dbfb0c8dd3769fcc379))
* release main ([962c6af](https://github.com/zuohuadong/supacloud/commit/962c6afb217116b3076c3f4707862e241a4fad6f))
* release main ([94ad9bf](https://github.com/zuohuadong/supacloud/commit/94ad9bf72b4442f37215b920a97c77dcce89dd07))
* release main ([f9f07c8](https://github.com/zuohuadong/supacloud/commit/f9f07c8d1a47a00e83f9f5ae397c7237ada26911))
* release main ([8c91221](https://github.com/zuohuadong/supacloud/commit/8c912216ace830aa7e2821c29e4147e6f3709ba5))
* release main ([f51a898](https://github.com/zuohuadong/supacloud/commit/f51a8986709b66405c7aa723850e642baf431083))
* release main ([33146c1](https://github.com/zuohuadong/supacloud/commit/33146c1c1057c54ff6683723fc0379d36a1303a5))
* release main ([1ade31d](https://github.com/zuohuadong/supacloud/commit/1ade31d9b40432c54f9e969d46da0deabe52c335))
* release main ([656b21f](https://github.com/zuohuadong/supacloud/commit/656b21f7a6769ad597082eac5900a5f3e874d3f7))
* release main ([77e93ee](https://github.com/zuohuadong/supacloud/commit/77e93eef13a85052561c1858322d8f5eb1365091))
* release main ([4cedd82](https://github.com/zuohuadong/supacloud/commit/4cedd827eeb6ad003875f6cfac786e727dde2003))
* release main ([0bd41fc](https://github.com/zuohuadong/supacloud/commit/0bd41fc27495e5e61f00bd1136c8f3a4176dfac2))
* release main ([#483](https://github.com/zuohuadong/supacloud/issues/483)) ([141bb8c](https://github.com/zuohuadong/supacloud/commit/141bb8cb610ed0bdd98a38e4e05131bd35feb600))
* release main ([#494](https://github.com/zuohuadong/supacloud/issues/494)) ([4ee3d7a](https://github.com/zuohuadong/supacloud/commit/4ee3d7ac1a4fbb05ccfc1ff923f4447c4cd5f712))
* release main ([#516](https://github.com/zuohuadong/supacloud/issues/516)) ([6fe73c6](https://github.com/zuohuadong/supacloud/commit/6fe73c6ca5647201040547f32e1ee2815d202a5f))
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
* release main ([#653](https://github.com/zuohuadong/supacloud/issues/653)) ([029b22e](https://github.com/zuohuadong/supacloud/commit/029b22e053f12ad28a0a760518d19e96f1f7f395))
* release main ([#740](https://github.com/zuohuadong/supacloud/issues/740)) ([fd53276](https://github.com/zuohuadong/supacloud/commit/fd53276d5c4200a8c96da260935740c903f0638b))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* **release:** bump auth platform versions ([394b7e1](https://github.com/zuohuadong/supacloud/commit/394b7e119d2ab17e4221687824c73fb1a0bdf26a))

## [0.30.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.30.0...web-console-v0.30.1) (2026-08-11)


### Bug Fixes

* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))

## [0.30.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.29.0...web-console-v0.30.0) (2026-08-11)


### Features

* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))

## [0.29.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.8...web-console-v0.29.0) (2026-08-10)


### Features

* **admin:** report deployed platform versions ([#794](https://github.com/zuohuadong/supacloud/issues/794)) ([1ed128c](https://github.com/zuohuadong/supacloud/commit/1ed128cb8100872a9fd4a93a373ac1df67d3baf4))

## [0.28.8](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.7...web-console-v0.28.8) (2026-08-09)


### Bug Fixes

* **edge-runtime:** bound memory across function activations ([#741](https://github.com/zuohuadong/supacloud/issues/741)) ([7711f66](https://github.com/zuohuadong/supacloud/commit/7711f66aa11f50997449931145819f592c118ee3))


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/kit from 2.70.1 to 2.70.2 in /packages/web-console ([bfd02bd](https://github.com/zuohuadong/supacloud/commit/bfd02bd99c1fd92ae06b42dfac68179a0817a70b))
* **deps-dev:** bump postcss from 8.5.23 to 8.5.25 in /packages/web-console ([d6f3c8a](https://github.com/zuohuadong/supacloud/commit/d6f3c8ae5470dc5fcd797ea4a531140766b08276))
* **deps-dev:** bump tailwind-variants from 3.3.0 to 3.3.1 in /packages/web-console ([2faff3b](https://github.com/zuohuadong/supacloud/commit/2faff3bc57cf599577591aa06e8be53b427e494c))
* **deps-dev:** bump vite from 8.1.5 to 8.2.0 in /packages/web-console ([a774f95](https://github.com/zuohuadong/supacloud/commit/a774f95e5a27a77a7610d0247ccb9c0332c04412))
* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))

## [0.28.7](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.6...web-console-v0.28.7) (2026-08-03)


### Bug Fixes

* **deps:** align dompurify override ([9afe1ae](https://github.com/zuohuadong/supacloud/commit/9afe1ae41cf2eb1dd7885c452a4bd4e32bc8a96d))
* **deps:** remediate high severity audits ([23a0af2](https://github.com/zuohuadong/supacloud/commit/23a0af2dd53b225764da23d182e9c66a13437b5b))

## [0.28.6](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.5...web-console-v0.28.6) (2026-08-02)


### Miscellaneous Chores

* **deps-dev:** bump tailwind-variants from 3.2.2 to 3.3.0 in /packages/web-console ([d3c7263](https://github.com/zuohuadong/supacloud/commit/d3c72631a280589b3d61beebd564b56ce8c4428d))
* **deps-dev:** bump tailwind-variants in /packages/web-console ([04af188](https://github.com/zuohuadong/supacloud/commit/04af1887aa9b51cc7ac19289f15a0ae85c8fdeb2))

## [0.28.5](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.4...web-console-v0.28.5) (2026-08-02)


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* repair cache, backup, and table setup workflows ([#668](https://github.com/zuohuadong/supacloud/issues/668)) ([66df4a0](https://github.com/zuohuadong/supacloud/commit/66df4a029a4f4d553dddd3cd3b8c27af45eae387))


### Miscellaneous Chores

* **deps-dev:** bump jsdom from 29.1.1 to 30.0.0 in /packages/web-console ([7a930e0](https://github.com/zuohuadong/supacloud/commit/7a930e0a663c360d3f2099ca67ebb9138f49c77c))
* **deps-dev:** bump postcss from 8.5.22 to 8.5.23 in /packages/web-console ([ab8c3d3](https://github.com/zuohuadong/supacloud/commit/ab8c3d3f4c1ed566b113baf0c1bfd18b37dcfcf9))
* **deps-dev:** bump svelte from 5.56.7 to 5.56.8 in /packages/web-console ([4d9975f](https://github.com/zuohuadong/supacloud/commit/4d9975f5f14c26b540c735569fd2d420643af2a7))
* **deps-dev:** bump svelte-check from 4.7.3 to 4.7.4 in /packages/web-console ([e87a6e9](https://github.com/zuohuadong/supacloud/commit/e87a6e9d237cc6fb9c509c0f8b13962258418082))

## [0.28.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.3...web-console-v0.28.4) (2026-07-30)


### Bug Fixes

* address reported Studio and platform defects ([19656bb](https://github.com/zuohuadong/supacloud/commit/19656bb19f73ec94581cf38370fffaae8321378d))

## [0.28.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.2...web-console-v0.28.3) (2026-07-30)


### Bug Fixes

* stabilize Lite shutdown and Studio interactions ([a4d6f19](https://github.com/zuohuadong/supacloud/commit/a4d6f19db6c4aa71702fccec83bfbdd2a0c8b2b1))

## [0.28.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.1...web-console-v0.28.2) (2026-07-29)


### Bug Fixes

* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* resolve reported console and Lite issues ([781fba4](https://github.com/zuohuadong/supacloud/commit/781fba47412ed44272dc355d484c9d2c283151c9))

## [0.28.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.28.0...web-console-v0.28.1) (2026-07-28)


### Bug Fixes

* **console:** resolve CNB issues 47 through 49 ([db734f1](https://github.com/zuohuadong/supacloud/commit/db734f17c68334b28bf7246289e616420e55f291))

## [0.28.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.27.0...web-console-v0.28.0) (2026-07-28)


### Features

* **console:** reorganize navigation hierarchy ([303326c](https://github.com/zuohuadong/supacloud/commit/303326cfa8ebb5df860c77f21fbad15bc799e0bb))

## [0.27.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.26.2...web-console-v0.27.0) (2026-07-28)


### Features

* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))

## [0.26.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.26.1...web-console-v0.26.2) (2026-07-28)


### Bug Fixes

* resolve remaining Studio issue regressions ([#615](https://github.com/zuohuadong/supacloud/issues/615)) ([8ee3a9f](https://github.com/zuohuadong/supacloud/commit/8ee3a9f492fd32977496af5b94b4b93dddb4ba26))

## [0.26.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.26.0...web-console-v0.26.1) (2026-07-27)


### Bug Fixes

* **console:** render duplicate query statistics safely ([069095d](https://github.com/zuohuadong/supacloud/commit/069095d9c36508d844f8c080985e94771b0a9a8b))
* **pages:** enable zip uploads and managed domains ([#611](https://github.com/zuohuadong/supacloud/issues/611)) ([eec9656](https://github.com/zuohuadong/supacloud/commit/eec9656c96f029ff24a267da6c2133cf8b35b84d))

## [0.26.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.25.3...web-console-v0.26.0) (2026-07-27)


### Features

* **cache:** add pgredis control plane and console ([76000b8](https://github.com/zuohuadong/supacloud/commit/76000b862f0dda088244012f4915da9f9a1bd57a))

## [0.25.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.25.2...web-console-v0.25.3) (2026-07-27)


### Bug Fixes

* **release:** preserve conventional squash titles ([#596](https://github.com/zuohuadong/supacloud/issues/596)) ([76fd5d3](https://github.com/zuohuadong/supacloud/commit/76fd5d3348f58f32d9c16362a4e05417ed3d5b06))

## [0.25.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.25.1...web-console-v0.25.2) (2026-07-27)


### Bug Fixes

* **database:** add migration-backed table creation ([#590](https://github.com/zuohuadong/supacloud/issues/590)) ([c7945f5](https://github.com/zuohuadong/supacloud/commit/c7945f5a349fc23f816075f70ab11b26afd52882))
* **storage:** complete Studio file management ([#589](https://github.com/zuohuadong/supacloud/issues/589)) ([2ad0b88](https://github.com/zuohuadong/supacloud/commit/2ad0b8865f93aab2444011ebad7cc21f6c5bca28))

## [0.25.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.25.0...web-console-v0.25.1) (2026-07-26)


### Bug Fixes

* **studio:** restore Auth user management ([#577](https://github.com/zuohuadong/supacloud/issues/577)) ([d51a321](https://github.com/zuohuadong/supacloud/commit/d51a32123b489f36f0b2ca703e13f41cc4851d0c))

## [0.25.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.5...web-console-v0.25.0) (2026-07-24)


### Features

* **web-console:** rebuild dashboard with search, status cards, and navigation ([1b7424a](https://github.com/zuohuadong/supacloud/commit/1b7424a9c123ea39b64df08d2af6628b16c4e636))


### Miscellaneous Chores

* **deps:** bump marked from 18.0.6 to 18.0.7 in /packages/web-console ([#562](https://github.com/zuohuadong/supacloud/issues/562)) ([535f004](https://github.com/zuohuadong/supacloud/commit/535f004bc3633eef6aa46ba6bcacf09ec13bbfcd))

## [0.24.5](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.4...web-console-v0.24.5) (2026-07-24)


### Bug Fixes

* harden project secrets and studio sessions ([#550](https://github.com/zuohuadong/supacloud/issues/550)) ([bdb840b](https://github.com/zuohuadong/supacloud/commit/bdb840bb23974c1cf2a850bd4066294242ccfc75))

## [0.24.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.3...web-console-v0.24.4) (2026-07-23)


### Bug Fixes

* **studio:** repair tenant database access and routes ([#548](https://github.com/zuohuadong/supacloud/issues/548)) ([ef6eada](https://github.com/zuohuadong/supacloud/commit/ef6eada525db800973510f9e93fac3ec47698585))

## [0.24.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.2...web-console-v0.24.3) (2026-07-23)


### Bug Fixes

* **web-console:** restore platform dashboard ([#547](https://github.com/zuohuadong/supacloud/issues/547)) ([115ebfc](https://github.com/zuohuadong/supacloud/commit/115ebfc354096be08378e6317044aefd2318141d))

## [0.24.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.1...web-console-v0.24.2) (2026-07-22)


### Bug Fixes

* **backups:** harden physical backup and PITR safety ([033a448](https://github.com/zuohuadong/supacloud/commit/033a448fcd655c3d28cf741736bb62c6c493760c))
* **backups:** verify completed pgBackRest backups ([3cfd1a1](https://github.com/zuohuadong/supacloud/commit/3cfd1a1704df4a54eab01e13c88e502f12ed7aac))
* **ci:** align migration contract and patch fast-uri ([7765e7f](https://github.com/zuohuadong/supacloud/commit/7765e7fe844be2f5fcab28854f83b5628b7bc552))
* **install:** detect podman before docker to avoid podman-docker misc… ([e94268d](https://github.com/zuohuadong/supacloud/commit/e94268d258c3413b74e769b2ad32d8390ba13be2))
* **web-console:** normalize migration counts safely ([b3abef5](https://github.com/zuohuadong/supacloud/commit/b3abef5a3a918a08649c3eb194628a8c754976de))

## [0.24.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.24.0...web-console-v0.24.1) (2026-07-21)


### Bug Fixes

* **realtime:** add REGION=us-east-1 to systemd template for CDC poller ([aaa32a2](https://github.com/zuohuadong/supacloud/commit/aaa32a2da12d18af71e0834e00edff57ea94c86c))
* **supacloud:** add Idempotency-Key to CORS allowed headers ([aaa32a2](https://github.com/zuohuadong/supacloud/commit/aaa32a2da12d18af71e0834e00edff57ea94c86c))

## [0.24.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.23.0...web-console-v0.24.0) (2026-07-20)


### Features

* add database scaling controls ([0ea03ae](https://github.com/zuohuadong/supacloud/commit/0ea03ae570461ddfb7f2c597ab94bb3db439895b))
* add Pigsty 4.4 compatibility ([809ef2e](https://github.com/zuohuadong/supacloud/commit/809ef2e50446d07793814b1e20eca012198fc4fd))
* **auth:** complete GoTrue platform controls ([5e5483e](https://github.com/zuohuadong/supacloud/commit/5e5483e91420ba240814cf7c85787c1cdebd7453))
* **auth:** complete GoTrue platform controls ([bc71998](https://github.com/zuohuadong/supacloud/commit/bc719989a5e28381f73a069df3d9fc03ca124bd3))
* **auth:** enforce SupAuth shared runtime boundaries ([aca9d67](https://github.com/zuohuadong/supacloud/commit/aca9d6756a550d43b06b9c1c0b3ec9a3e1cdd324))
* **auth:** enforce SupAuth shared runtime boundaries ([285a9f5](https://github.com/zuohuadong/supacloud/commit/285a9f5053125e8ad774c12824c829863b450dc4))
* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))
* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* **console:** surface canonical auth sessions and safe JWT truth ([#481](https://github.com/zuohuadong/supacloud/issues/481)) ([c6b7475](https://github.com/zuohuadong/supacloud/commit/c6b7475e7727088d7d149c05fd587222789fdddc))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))
* **management-api:** close Supabase parity gaps ([df085a9](https://github.com/zuohuadong/supacloud/commit/df085a997bfa6e78f8ec92da467b6855fc22795e))
* **management-api:** configure auth email templates ([#335](https://github.com/zuohuadong/supacloud/issues/335)) ([10bee5f](https://github.com/zuohuadong/supacloud/commit/10bee5f9a88082f64090f0879838708a5a674628))
* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))
* **web-console:** redesign login page style with Supabase aesthetics ([0822014](https://github.com/zuohuadong/supacloud/commit/0822014d56bbf80852ee06db8ee35362a413ffd0))


### Bug Fixes

* **auth:** use ES256 for GoTrue admin proxy ([728eed2](https://github.com/zuohuadong/supacloud/commit/728eed28f242e4861138921a11b4f2702890434b))
* **ci:** gate web console release build ([4b80c62](https://github.com/zuohuadong/supacloud/commit/4b80c62a64d8fae915162b717c906dfd6353961c))
* **config:** raise background task concurrency default to 20 ([1c3cf09](https://github.com/zuohuadong/supacloud/commit/1c3cf099e20b07f96684409451bdcadbfebacfc9))
* **gateway,storage:** inject Host/X-Forwarded-Proto headers and bootstrap storage RLS policies ([#275](https://github.com/zuohuadong/supacloud/issues/275)) ([b2c56a7](https://github.com/zuohuadong/supacloud/commit/b2c56a7160289845d654973dedc26ea625f96e96))
* **management-api:** harden diagnostics health checks ([a69b21f](https://github.com/zuohuadong/supacloud/commit/a69b21fd4decaebe603d78eacec436226f5a5a40))
* **management-api:** support generic postgres health ([51e23a1](https://github.com/zuohuadong/supacloud/commit/51e23a15c0e2291380cf5bbe19207787d3aa5092))
* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))
* restore studio compatibility routes ([3aacf63](https://github.com/zuohuadong/supacloud/commit/3aacf63caf25da68e5ea791e3467943bdc7b343e))
* **web-console:** call physical PITR restore endpoint ([#349](https://github.com/zuohuadong/supacloud/issues/349)) ([3db0075](https://github.com/zuohuadong/supacloud/commit/3db007552f467930e9d3fe7c723665a4ed952808))
* **web-console:** enforce SPA-only API access ([c2317a1](https://github.com/zuohuadong/supacloud/commit/c2317a18d5eb223637773a0d187c473f4184a3ed))
* **web-console:** prefer Bun function templates ([4725f61](https://github.com/zuohuadong/supacloud/commit/4725f61bf48173faea510df052bb870a52b9a3c6))
* **web-console:** repair studio health surfaces ([0822a80](https://github.com/zuohuadong/supacloud/commit/0822a80678baf1053efedb400c73a2db9bcdf3d3))
* **web-console:** repair studio health surfaces ([27e3e41](https://github.com/zuohuadong/supacloud/commit/27e3e41226a9d8715cf553ea0a655bea14bea10c))
* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))


### Elegance & Refactoring

* remove Kong gateway provider, hardcode Caddy as sole gateway ([90ae018](https://github.com/zuohuadong/supacloud/commit/90ae018316bbb80d5fdb1d89ccf672c6e4b1c16c))


### Performance Improvements

* raise background task concurrency cap ([dbbfb27](https://github.com/zuohuadong/supacloud/commit/dbbfb27cb6bb18b8b99ca4fca311dbe98289bc4e))


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/vite-plugin-svelte ([ff3e55a](https://github.com/zuohuadong/supacloud/commit/ff3e55a1fb332c5fd58290b82dc56ea6725c5020))
* **deps-dev:** bump @tailwindcss/vite in /packages/web-console ([4408090](https://github.com/zuohuadong/supacloud/commit/440809005fab57caeb73a50ce605fa9ddc80b1cb))
* **deps-dev:** bump autoprefixer in /packages/web-console ([#407](https://github.com/zuohuadong/supacloud/issues/407)) ([669988d](https://github.com/zuohuadong/supacloud/commit/669988df76b01e0c2a27665cba2a9176be910b94))
* **deps-dev:** bump svelte from 5.56.3 to 5.56.4 in /packages/web-console ([501751d](https://github.com/zuohuadong/supacloud/commit/501751d3b27c9ed25545710b11786f78136d568d))
* **deps-dev:** bump tailwindcss in /packages/web-console ([9fe2e7a](https://github.com/zuohuadong/supacloud/commit/9fe2e7a4221bd3d661526dd0ff1fba3af7c858dd))
* **deps-dev:** bump tailwindcss in /packages/web-console ([#408](https://github.com/zuohuadong/supacloud/issues/408)) ([796a363](https://github.com/zuohuadong/supacloud/commit/796a363bc41ade1cfaf8de8a8a2c4c3c589b6fdc))
* **deps-dev:** bump vite from 8.0.16 to 8.1.0 in /packages/web-console ([02daea6](https://github.com/zuohuadong/supacloud/commit/02daea61743d78cd0e129b7f3cbd8c1b528e597d))
* **deps-dev:** bump vite from 8.1.0 to 8.1.4 in /packages/web-console ([#427](https://github.com/zuohuadong/supacloud/issues/427)) ([cd0d242](https://github.com/zuohuadong/supacloud/commit/cd0d242d607962146bc74728f331b44988494d16))
* **deps-dev:** bump vite from 8.1.4 to 8.1.5 in /packages/web-console ([bca3bcc](https://github.com/zuohuadong/supacloud/commit/bca3bcc9124e4d7faba03c3303fc96b7069d2285))
* **deps-dev:** bump vite in /packages/web-console ([#166](https://github.com/zuohuadong/supacloud/issues/166)) ([a2e1e02](https://github.com/zuohuadong/supacloud/commit/a2e1e02984fd208aeef43f6ee988ec50c1f60ffe))
* **deps:** bump @supabase/supabase-js to 2.110.2 and @tanstack/svelte-query to 6.1.36 ([71c4509](https://github.com/zuohuadong/supacloud/commit/71c4509aaee739bf8a395ab1a9d71d477245f9ec))
* **deps:** bump @svadmin/core from 0.30.0 to 0.31.0 in /packages/web-console ([9dbaa89](https://github.com/zuohuadong/supacloud/commit/9dbaa897196a6bacace4b568394fd8e7bf86f5bb))
* **deps:** bump @svadmin/core in /packages/web-console ([#295](https://github.com/zuohuadong/supacloud/issues/295)) ([29f6385](https://github.com/zuohuadong/supacloud/commit/29f6385487693e5a719a11b7e2de06f46f37d9c0))
* **deps:** bump @svadmin/core in /packages/web-console ([#311](https://github.com/zuohuadong/supacloud/issues/311)) ([7ad63a1](https://github.com/zuohuadong/supacloud/commit/7ad63a138e8b1bf3b3e24e9710defb9032eda4c2))
* **deps:** bump @svadmin/ui from 0.37.0 to 0.38.1 in /packages/web-console ([5b946c8](https://github.com/zuohuadong/supacloud/commit/5b946c8f0ed0e1bb2adab308fb19f60b555911cb))
* **deps:** bump @svadmin/ui in /packages/web-console ([#312](https://github.com/zuohuadong/supacloud/issues/312)) ([1d8bd9e](https://github.com/zuohuadong/supacloud/commit/1d8bd9e4bc8f9625212953171e8ba2cc595fd523))
* **deps:** bump @svadmin/ui in /packages/web-console ([#409](https://github.com/zuohuadong/supacloud/issues/409)) ([be1fe8c](https://github.com/zuohuadong/supacloud/commit/be1fe8c19548808db425203a67ded7e76e48bb90))
* **deps:** bump isomorphic-dompurify from 3.17.0 to 3.18.0 in /packages/web-console ([1a1a796](https://github.com/zuohuadong/supacloud/commit/1a1a796a7d350c8acc70582fd1540658d80f521e))
* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))
* release main ([77e93ee](https://github.com/zuohuadong/supacloud/commit/77e93eef13a85052561c1858322d8f5eb1365091))
* release main ([4cedd82](https://github.com/zuohuadong/supacloud/commit/4cedd827eeb6ad003875f6cfac786e727dde2003))
* release main ([0bd41fc](https://github.com/zuohuadong/supacloud/commit/0bd41fc27495e5e61f00bd1136c8f3a4176dfac2))
* release main ([b23caf2](https://github.com/zuohuadong/supacloud/commit/b23caf22d4bc9cde1d3fae9735edec0868604824))
* release main ([47cdcd0](https://github.com/zuohuadong/supacloud/commit/47cdcd0df81b607e9b1e2a123d9508d86e5d975a))
* release main ([f6203a1](https://github.com/zuohuadong/supacloud/commit/f6203a18e7b25e008f55b89dd4abccf5a0dc4a3a))
* release main ([6d1b079](https://github.com/zuohuadong/supacloud/commit/6d1b07931ce67e86c0897ecb16c6d9701c2760fc))
* release main ([e3fce14](https://github.com/zuohuadong/supacloud/commit/e3fce141d731e79acbc7e720cb9b3b7d9673e1e4))
* release main ([d0f2abb](https://github.com/zuohuadong/supacloud/commit/d0f2abbe6a8cb37a314b020ea3c9cf8f4b204293))
* release main ([e7ff9f8](https://github.com/zuohuadong/supacloud/commit/e7ff9f89f96b488fbc4fed22375e7271595fa41c))
* release main ([7b8ccce](https://github.com/zuohuadong/supacloud/commit/7b8ccce96d4afe0284a636a2c52491c934685f4b))
* release main ([332779d](https://github.com/zuohuadong/supacloud/commit/332779d2443cebfcd10e9a6f342a89cff0ce2b8e))
* release main ([186d34c](https://github.com/zuohuadong/supacloud/commit/186d34c60a434af914739bbaaf011f6d919adb2e))
* release main ([a301afc](https://github.com/zuohuadong/supacloud/commit/a301afc58e5614510bc41cef012e1f4d22f774c6))
* release main ([b900c7b](https://github.com/zuohuadong/supacloud/commit/b900c7b64720b3d7a3e505cfe93673c9855b7ff9))
* release main ([599d6dc](https://github.com/zuohuadong/supacloud/commit/599d6dc7c514ba4714f01a668b37a6eb67378dee))
* release main ([ab7e224](https://github.com/zuohuadong/supacloud/commit/ab7e224a9edd048eb669534bda7bc988f5eb29b2))
* release main ([3fc439f](https://github.com/zuohuadong/supacloud/commit/3fc439fc905f1b766dcad745a200c8561cc3ed43))
* release main ([818629d](https://github.com/zuohuadong/supacloud/commit/818629d6a8d5155f5593e5d808ae4a29cabf68a0))
* release main ([2e0cfd7](https://github.com/zuohuadong/supacloud/commit/2e0cfd7a44a53c8df3c88c905ee593ddaddd86b8))
* release main ([391dfa9](https://github.com/zuohuadong/supacloud/commit/391dfa944e425bea2b6f0a2895a6f578c8e5d8f2))
* release main ([#165](https://github.com/zuohuadong/supacloud/issues/165)) ([a33c515](https://github.com/zuohuadong/supacloud/commit/a33c515b353cb667077b0dc0e70ba5bec35663d9))
* release main ([#168](https://github.com/zuohuadong/supacloud/issues/168)) ([6602fa0](https://github.com/zuohuadong/supacloud/commit/6602fa0edfb7bec497b7a88029c7c03994fdf704))
* release main ([#207](https://github.com/zuohuadong/supacloud/issues/207)) ([dad42e2](https://github.com/zuohuadong/supacloud/commit/dad42e2634122329053f749e29780973651f9c6a))
* release main ([#234](https://github.com/zuohuadong/supacloud/issues/234)) ([29cd36f](https://github.com/zuohuadong/supacloud/commit/29cd36f720b3bc176938b84aaa28107b2bc5941b))
* release main ([#245](https://github.com/zuohuadong/supacloud/issues/245)) ([4848366](https://github.com/zuohuadong/supacloud/commit/48483660aa2876d9119b6a42e44042a6327b6cca))
* release main ([#263](https://github.com/zuohuadong/supacloud/issues/263)) ([662fe05](https://github.com/zuohuadong/supacloud/commit/662fe05cdb817775061edb1eabea44f0f6ef8759))
* release main ([#276](https://github.com/zuohuadong/supacloud/issues/276)) ([7e8a370](https://github.com/zuohuadong/supacloud/commit/7e8a37057d96e5ff89921be5b44153a9b1b956f0))
* release main ([#297](https://github.com/zuohuadong/supacloud/issues/297)) ([a61e3ce](https://github.com/zuohuadong/supacloud/commit/a61e3ce4fdee76fba5d74a402534bfd573e71027))
* release main ([#315](https://github.com/zuohuadong/supacloud/issues/315)) ([28ed817](https://github.com/zuohuadong/supacloud/commit/28ed817198dda6129f74225bda0d2b75f43cee45))
* release main ([#336](https://github.com/zuohuadong/supacloud/issues/336)) ([384289f](https://github.com/zuohuadong/supacloud/commit/384289f4cb19669b263180b55891a51a13c48f44))
* release main ([#350](https://github.com/zuohuadong/supacloud/issues/350)) ([488e4c7](https://github.com/zuohuadong/supacloud/commit/488e4c7807693b14ef03f085268de314624fbeeb))
* release main ([#419](https://github.com/zuohuadong/supacloud/issues/419)) ([9ea5444](https://github.com/zuohuadong/supacloud/commit/9ea5444dff76ca23062c8614dc3ff06c660bfbb7))
* release main ([#428](https://github.com/zuohuadong/supacloud/issues/428)) ([210ceb1](https://github.com/zuohuadong/supacloud/commit/210ceb1786f9ffcb92f5468d1b9bf8e92123ee19))
* release main ([#431](https://github.com/zuohuadong/supacloud/issues/431)) ([72ed64c](https://github.com/zuohuadong/supacloud/commit/72ed64c96c6c818309da887b538e61af9f6eaba8))
* release main ([#475](https://github.com/zuohuadong/supacloud/issues/475)) ([6523d03](https://github.com/zuohuadong/supacloud/commit/6523d03065a85758294ddbac805bbadf34c5b1ab))
* release main ([#483](https://github.com/zuohuadong/supacloud/issues/483)) ([141bb8c](https://github.com/zuohuadong/supacloud/commit/141bb8cb610ed0bdd98a38e4e05131bd35feb600))
* **release:** bump auth platform versions ([394b7e1](https://github.com/zuohuadong/supacloud/commit/394b7e119d2ab17e4221687824c73fb1a0bdf26a))
* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.22.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.21.0...web-console-v0.22.0) (2026-07-19)


### Features

* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))

## [0.21.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.20.0...web-console-v0.21.0) (2026-07-18)


### Features

* **console:** surface canonical auth sessions and safe JWT truth ([#481](https://github.com/zuohuadong/supacloud/issues/481)) ([c6b7475](https://github.com/zuohuadong/supacloud/commit/c6b7475e7727088d7d149c05fd587222789fdddc))

## [0.20.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.19.0...web-console-v0.20.0) (2026-07-18)


### Features

* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))


### Bug Fixes

* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))

## [0.19.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.18.2...web-console-v0.19.0) (2026-07-17)


### Features

* **auth:** enforce SupAuth shared runtime boundaries ([aca9d67](https://github.com/zuohuadong/supacloud/commit/aca9d6756a550d43b06b9c1c0b3ec9a3e1cdd324))
* **auth:** enforce SupAuth shared runtime boundaries ([285a9f5](https://github.com/zuohuadong/supacloud/commit/285a9f5053125e8ad774c12824c829863b450dc4))

## [0.18.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.18.1...web-console-v0.18.2) (2026-07-17)


### Miscellaneous Chores

* **deps-dev:** bump @sveltejs/vite-plugin-svelte ([ff3e55a](https://github.com/zuohuadong/supacloud/commit/ff3e55a1fb332c5fd58290b82dc56ea6725c5020))
* **deps-dev:** bump @tailwindcss/vite in /packages/web-console ([4408090](https://github.com/zuohuadong/supacloud/commit/440809005fab57caeb73a50ce605fa9ddc80b1cb))
* **deps-dev:** bump tailwindcss in /packages/web-console ([9fe2e7a](https://github.com/zuohuadong/supacloud/commit/9fe2e7a4221bd3d661526dd0ff1fba3af7c858dd))
* **deps-dev:** bump vite from 8.1.4 to 8.1.5 in /packages/web-console ([bca3bcc](https://github.com/zuohuadong/supacloud/commit/bca3bcc9124e4d7faba03c3303fc96b7069d2285))

## [0.18.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.18.0...web-console-v0.18.1) (2026-07-15)


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## [0.18.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.17.1...web-console-v0.18.0) (2026-07-14)


### Features

* add Pigsty 4.4 compatibility ([809ef2e](https://github.com/zuohuadong/supacloud/commit/809ef2e50446d07793814b1e20eca012198fc4fd))

## [0.17.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.17.0...web-console-v0.17.1) (2026-07-11)


### Miscellaneous Chores

* **deps-dev:** bump autoprefixer in /packages/web-console ([#407](https://github.com/zuohuadong/supacloud/issues/407)) ([669988d](https://github.com/zuohuadong/supacloud/commit/669988df76b01e0c2a27665cba2a9176be910b94))
* **deps-dev:** bump tailwindcss in /packages/web-console ([#408](https://github.com/zuohuadong/supacloud/issues/408)) ([796a363](https://github.com/zuohuadong/supacloud/commit/796a363bc41ade1cfaf8de8a8a2c4c3c589b6fdc))
* **deps-dev:** bump vite from 8.1.0 to 8.1.4 in /packages/web-console ([#427](https://github.com/zuohuadong/supacloud/issues/427)) ([cd0d242](https://github.com/zuohuadong/supacloud/commit/cd0d242d607962146bc74728f331b44988494d16))
* **deps:** bump @supabase/supabase-js to 2.110.2 and @tanstack/svelte-query to 6.1.36 ([71c4509](https://github.com/zuohuadong/supacloud/commit/71c4509aaee739bf8a395ab1a9d71d477245f9ec))
* **deps:** bump @svadmin/ui in /packages/web-console ([#409](https://github.com/zuohuadong/supacloud/issues/409)) ([be1fe8c](https://github.com/zuohuadong/supacloud/commit/be1fe8c19548808db425203a67ded7e76e48bb90))

## [0.17.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.9...web-console-v0.17.0) (2026-07-11)


### Features

* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))

## [0.16.9](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.8...web-console-v0.16.9) (2026-06-29)


### Bug Fixes

* **management-api:** harden diagnostics health checks ([a69b21f](https://github.com/zuohuadong/supacloud/commit/a69b21fd4decaebe603d78eacec436226f5a5a40))

## [0.16.8](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.7...web-console-v0.16.8) (2026-06-29)


### Bug Fixes

* **web-console:** repair studio health surfaces ([0822a80](https://github.com/zuohuadong/supacloud/commit/0822a80678baf1053efedb400c73a2db9bcdf3d3))

## [0.16.7](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.6...web-console-v0.16.7) (2026-06-28)


### Miscellaneous Chores

* **deps-dev:** bump svelte from 5.56.3 to 5.56.4 in /packages/web-console ([501751d](https://github.com/zuohuadong/supacloud/commit/501751d3b27c9ed25545710b11786f78136d568d))
* **deps-dev:** bump vite from 8.0.16 to 8.1.0 in /packages/web-console ([02daea6](https://github.com/zuohuadong/supacloud/commit/02daea61743d78cd0e129b7f3cbd8c1b528e597d))
* **deps:** bump @svadmin/core from 0.30.0 to 0.31.0 in /packages/web-console ([9dbaa89](https://github.com/zuohuadong/supacloud/commit/9dbaa897196a6bacace4b568394fd8e7bf86f5bb))
* **deps:** bump @svadmin/ui from 0.37.0 to 0.38.1 in /packages/web-console ([5b946c8](https://github.com/zuohuadong/supacloud/commit/5b946c8f0ed0e1bb2adab308fb19f60b555911cb))
* **deps:** bump isomorphic-dompurify from 3.17.0 to 3.18.0 in /packages/web-console ([1a1a796](https://github.com/zuohuadong/supacloud/commit/1a1a796a7d350c8acc70582fd1540658d80f521e))

## [0.16.6](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.5...web-console-v0.16.6) (2026-06-25)


### Bug Fixes

* **management-api:** support generic postgres health ([51e23a1](https://github.com/zuohuadong/supacloud/commit/51e23a15c0e2291380cf5bbe19207787d3aa5092))

## [0.16.5](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.4...web-console-v0.16.5) (2026-06-24)


### Bug Fixes

* restore studio compatibility routes ([3aacf63](https://github.com/zuohuadong/supacloud/commit/3aacf63caf25da68e5ea791e3467943bdc7b343e))

## [0.16.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.3...web-console-v0.16.4) (2026-06-22)


### Bug Fixes

* **ci:** gate web console release build ([4b80c62](https://github.com/zuohuadong/supacloud/commit/4b80c62a64d8fae915162b717c906dfd6353961c))

## [0.16.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.2...web-console-v0.16.3) (2026-06-19)


### Bug Fixes

* **web-console:** call physical PITR restore endpoint ([#349](https://github.com/zuohuadong/supacloud/issues/349)) ([3db0075](https://github.com/zuohuadong/supacloud/commit/3db007552f467930e9d3fe7c723665a4ed952808))

## [0.16.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.1...web-console-v0.16.2) (2026-06-19)


### Bug Fixes

* **web-console:** prefer Bun function templates ([4725f61](https://github.com/zuohuadong/supacloud/commit/4725f61bf48173faea510df052bb870a52b9a3c6))

## [0.16.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.16.0...web-console-v0.16.1) (2026-06-19)


### Bug Fixes

* **web-console:** enforce SPA-only API access ([c2317a1](https://github.com/zuohuadong/supacloud/commit/c2317a18d5eb223637773a0d187c473f4184a3ed))

## [0.16.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.15.0...web-console-v0.16.0) (2026-06-19)


### Features

* **management-api:** configure auth email templates ([#335](https://github.com/zuohuadong/supacloud/issues/335)) ([10bee5f](https://github.com/zuohuadong/supacloud/commit/10bee5f9a88082f64090f0879838708a5a674628))

## [0.15.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.14.3...web-console-v0.15.0) (2026-06-15)


### Features

* **management-api:** close Supabase parity gaps ([df085a9](https://github.com/zuohuadong/supacloud/commit/df085a997bfa6e78f8ec92da467b6855fc22795e))

## [0.14.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.14.2...web-console-v0.14.3) (2026-06-06)


### Miscellaneous Chores

* **deps:** bump @svadmin/core in /packages/web-console ([#295](https://github.com/zuohuadong/supacloud/issues/295)) ([29f6385](https://github.com/zuohuadong/supacloud/commit/29f6385487693e5a719a11b7e2de06f46f37d9c0))

## [0.14.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.14.1...web-console-v0.14.2) (2026-06-04)


### Bug Fixes

* **gateway,storage:** inject Host/X-Forwarded-Proto headers and bootstrap storage RLS policies ([#275](https://github.com/zuohuadong/supacloud/issues/275)) ([b2c56a7](https://github.com/zuohuadong/supacloud/commit/b2c56a7160289845d654973dedc26ea625f96e96))

## [0.14.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.14.0...web-console-v0.14.1) (2026-06-03)


### Miscellaneous Chores

* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.14.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.13.3...web-console-v0.14.0) (2026-05-30)


### Features

* **web-console:** redesign login page style with Supabase aesthetics ([0822014](https://github.com/zuohuadong/supacloud/commit/0822014d56bbf80852ee06db8ee35362a413ffd0))

## [0.13.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.13.2...web-console-v0.13.3) (2026-05-29)


### Miscellaneous Chores

* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))

## [0.13.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.13.1...web-console-v0.13.2) (2026-05-28)


### Bug Fixes

* **auth:** use ES256 for GoTrue admin proxy ([728eed2](https://github.com/zuohuadong/supacloud/commit/728eed28f242e4861138921a11b4f2702890434b))

## [0.13.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.13.0...web-console-v0.13.1) (2026-05-27)


### Elegance & Refactoring

* remove Kong gateway provider, hardcode Caddy as sole gateway ([90ae018](https://github.com/zuohuadong/supacloud/commit/90ae018316bbb80d5fdb1d89ccf672c6e4b1c16c))

## [0.13.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.12.3...web-console-v0.13.0) (2026-05-26)


### Features

* add database scaling controls ([0ea03ae](https://github.com/zuohuadong/supacloud/commit/0ea03ae570461ddfb7f2c597ab94bb3db439895b))

## [0.12.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.12.2...web-console-v0.12.3) (2026-05-25)


### Performance Improvements

* raise background task concurrency cap ([dbbfb27](https://github.com/zuohuadong/supacloud/commit/dbbfb27cb6bb18b8b99ca4fca311dbe98289bc4e))

## [0.12.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.12.1...web-console-v0.12.2) (2026-05-23)


### Miscellaneous Chores

* **deps-dev:** bump vite in /packages/web-console ([#166](https://github.com/zuohuadong/supacloud/issues/166)) ([a2e1e02](https://github.com/zuohuadong/supacloud/commit/a2e1e02984fd208aeef43f6ee988ec50c1f60ffe))

## [0.12.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.12.0...web-console-v0.12.1) (2026-05-22)


### Bug Fixes

* **config:** raise background task concurrency default to 20 ([1c3cf09](https://github.com/zuohuadong/supacloud/commit/1c3cf099e20b07f96684409451bdcadbfebacfc9))

## [0.12.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.9...web-console-v0.12.0) (2026-05-20)


### Features

* add diagnostics and oauth jwks support ([96e619a](https://github.com/zuohuadong/supacloud/commit/96e619a532f5f16b4b0d08ed9662bc6c6053dbb2))

## [0.11.9](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.8...web-console-v0.11.9) (2026-05-19)


### Bug Fixes

* polish reports i18n and query performance errors ([#150](https://github.com/zuohuadong/supacloud/issues/150)) ([fa54130](https://github.com/zuohuadong/supacloud/commit/fa541307f963ed63584d836ba0d7e280f0a7f50e))

## [0.11.8](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.7...web-console-v0.11.8) (2026-05-18)


### Bug Fixes

* **web-console:** prevent i18n race after login ([#148](https://github.com/zuohuadong/supacloud/issues/148)) ([c38da4f](https://github.com/zuohuadong/supacloud/commit/c38da4fc639a3db2dbf8ac597e0176e1326cf8f0))

## [0.11.7](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.6...web-console-v0.11.7) (2026-05-18)


### Bug Fixes

* **web-console:** avoid invalid platform SQL calls ([#146](https://github.com/zuohuadong/supacloud/issues/146)) ([6e28949](https://github.com/zuohuadong/supacloud/commit/6e28949bdad2a916cddfd58341ca8d51242c5332))

## [0.11.6](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.5...web-console-v0.11.6) (2026-05-18)


### Bug Fixes

* **i18n:** add missing Dashboard.cache_hit_ratio translation ([#144](https://github.com/zuohuadong/supacloud/issues/144)) ([a3eceeb](https://github.com/zuohuadong/supacloud/commit/a3eceeb08808563ff8c19d487bb9b0b04eee0af0))

## [0.11.5](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.4...web-console-v0.11.5) (2026-05-18)


### Bug Fixes

* backup timeout and dashboard i18n hardcoded Chinese ([#142](https://github.com/zuohuadong/supacloud/issues/142)) ([05c4bc4](https://github.com/zuohuadong/supacloud/commit/05c4bc492eff9597f56ec60c288f33f460658efe))

## [0.11.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.3...web-console-v0.11.4) (2026-05-18)


### Bug Fixes

* resolve Studio Core infinite loop and multiple UI bugs ([#140](https://github.com/zuohuadong/supacloud/issues/140)) ([0bd82a1](https://github.com/zuohuadong/supacloud/commit/0bd82a1f45dca7503f5ba2a877aab750a5f70c76))

## [0.11.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.2...web-console-v0.11.3) (2026-05-18)


### Bug Fixes

* correct config routes and console init guard ([#138](https://github.com/zuohuadong/supacloud/issues/138)) ([1811293](https://github.com/zuohuadong/supacloud/commit/18112931562b3a5dba75b89ecf1e71c0f7262835))

## [0.11.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.1...web-console-v0.11.2) (2026-05-18)


### Bug Fixes

* harden web console API and stream handling ([#136](https://github.com/zuohuadong/supacloud/issues/136)) ([f208679](https://github.com/zuohuadong/supacloud/commit/f20867956d32866f2d8ee99272f697f42d0c3f58))

## [0.11.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.11.0...web-console-v0.11.1) (2026-05-16)


### Miscellaneous Chores

* **deps-dev:** bump vite in /packages/web-console ([#117](https://github.com/zuohuadong/supacloud/issues/117)) ([a257057](https://github.com/zuohuadong/supacloud/commit/a257057663345873c5f6ea9b498cf30a575d7e6e))

## [0.11.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.10.1...web-console-v0.11.0) (2026-05-16)


### Features

* **edge-functions:** implement per-function verify_jwt configuration ([7dcddf1](https://github.com/zuohuadong/supacloud/commit/7dcddf1a80c40f3023e38af9e7ed2d4ff5e14c22))
* **gateway:** manage certificates through Kong ([b76d519](https://github.com/zuohuadong/supacloud/commit/b76d519953732f1dc5a827abbffd8f2a3e95fe65))
* **management-api:** add web console tasks tracking & custom rate limits UI ([7891f83](https://github.com/zuohuadong/supacloud/commit/7891f83981ae2f476f8faf293bc60d1f89478285))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([1fe15b4](https://github.com/zuohuadong/supacloud/commit/1fe15b4e726602f7255ba2b64dbd0be8fc7252ee))
* **tasks:** deploy background task and message queue features to servers ([83d9062](https://github.com/zuohuadong/supacloud/commit/83d90626df765c99a96b5d93ed103e4452a5db4d))
* updates and fixes based on recent local changes ([79940f4](https://github.com/zuohuadong/supacloud/commit/79940f47578d4db4f4f133c08645d0c635c71a8d))
* **web-console:** integrate realtime health, custom domains and oauth panels ([1fe15b4](https://github.com/zuohuadong/supacloud/commit/1fe15b4e726602f7255ba2b64dbd0be8fc7252ee))


### Bug Fixes

* **auth,infra:** 401 pre-flight and all-in-one local docker ([e201d45](https://github.com/zuohuadong/supacloud/commit/e201d458280e084837c3d690c6296ed3f4545598))
* **ci:** normalize release changelog headings ([63f3f4d](https://github.com/zuohuadong/supacloud/commit/63f3f4d37c951f7493cada1cd09e37dfa7eb19ca))
* **ci:** use ascii release notes sections ([2fde822](https://github.com/zuohuadong/supacloud/commit/2fde8225e9a01077e09308c88dd982e81368c90e))
* **database:** consume sql rows response only ([98fede7](https://github.com/zuohuadong/supacloud/commit/98fede7ba3ed80a5d51f9bbb1f1e79eeab901eef))
* harden realtime tasks and data-plane boundaries ([c830dc5](https://github.com/zuohuadong/supacloud/commit/c830dc5f9b7b1f7721412864765e6ae1f1dd4a01))
* **web-console:** allow editing project routing domains ([1660361](https://github.com/zuohuadong/supacloud/commit/1660361efbfcc3fc9987d2a6cb62834a1c01dddd))
* **web-console:** correct Svelte 5 store syntax for svelte-query rune data access ([e55b2f7](https://github.com/zuohuadong/supacloud/commit/e55b2f74c02d49ec254df482071885d989a091a4))
* **web-console:** restore settings and task management UI ([f27519e](https://github.com/zuohuadong/supacloud/commit/f27519e0c2b7189caf19e842173c892ee8e8a790))


### Elegance & Refactoring

* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([7aa6894](https://github.com/zuohuadong/supacloud/commit/7aa68945bee02aa15447698e5990866e36af30d2))


### Performance Improvements

* reduce management hot path load ([954497f](https://github.com/zuohuadong/supacloud/commit/954497fe7b312ac3cdc4778ef4b21bb0e6097a4b))


### Documentation

* refresh hardening and runtime notes ([2c81d08](https://github.com/zuohuadong/supacloud/commit/2c81d0815bed50c06be3fb0ed311ce09bc8c4b01))
* **web-console:** add lucide dependency changelog entry ([12b0100](https://github.com/zuohuadong/supacloud/commit/12b0100f481cbe1234ff5a93a6eb32befb7d3da5))


### Miscellaneous Chores

* **deps-dev:** bump vite from 8.0.3 to 8.0.11 in /packages/web-console ([#87](https://github.com/zuohuadong/supacloud/issues/87)) ([b1d29a8](https://github.com/zuohuadong/supacloud/commit/b1d29a81f1db0d703cee9e9a6d9875174142ade5))
* **deps:** bump @svadmin/core in /packages/web-console ([#90](https://github.com/zuohuadong/supacloud/issues/90)) ([22663e4](https://github.com/zuohuadong/supacloud/commit/22663e44596778da2f3fec242fdc710ec89bd924))
* **deps:** bump @svadmin/ui in /packages/web-console ([#89](https://github.com/zuohuadong/supacloud/issues/89)) ([d43b235](https://github.com/zuohuadong/supacloud/commit/d43b2359afd4dc3dc9a994fcc210ff3d20ed0c9b))
* **deps:** bump lucide-svelte from 0.577.0 to 1.0.1 in /packages/web-console ([#88](https://github.com/zuohuadong/supacloud/issues/88)) ([e056f2b](https://github.com/zuohuadong/supacloud/commit/e056f2bfc6fefb860e2036ccc5d92385e0297ea6))
* **deps:** bump marked from 17.0.6 to 18.0.3 in /packages/web-console ([#85](https://github.com/zuohuadong/supacloud/issues/85)) ([247fb57](https://github.com/zuohuadong/supacloud/commit/247fb57ae16b519821adac2eccf36af0ff0d5346))
* flush remaining test suite fixes and project modifications ([e1b625c](https://github.com/zuohuadong/supacloud/commit/e1b625c707b304f753ebbbd466ddb0046cdfd740))
* release main ([02165d4](https://github.com/zuohuadong/supacloud/commit/02165d4da828b6af2d684c456040bf65341f8f1e))
* release main ([a939bbb](https://github.com/zuohuadong/supacloud/commit/a939bbb36a1c5ba6e59fe13ff1e1f5ec8b276edb))
* release main ([e0317fa](https://github.com/zuohuadong/supacloud/commit/e0317fa71adab2925153c8b7a8460ccf3c21d126))
* release main ([f75e8cd](https://github.com/zuohuadong/supacloud/commit/f75e8cd02814d439a583ee30a5c64005b00eb04a))
* release main ([42ac39f](https://github.com/zuohuadong/supacloud/commit/42ac39f6d77a49f88755a3b7fe70f4dd236d5312))
* release main ([fa8b990](https://github.com/zuohuadong/supacloud/commit/fa8b990a9fb44ce6784c07f7d5ef4bccff103952))
* release main ([9fddfb3](https://github.com/zuohuadong/supacloud/commit/9fddfb327fd5e62c20e620d0d9046a13722a94e2))
* release main ([1ecbc25](https://github.com/zuohuadong/supacloud/commit/1ecbc254d4f9cc95c56da279c50ac5e8186cba90))
* release main ([58b455a](https://github.com/zuohuadong/supacloud/commit/58b455a45ffa22c638ec2c1aa59292096b0014cb))
* release main ([7180516](https://github.com/zuohuadong/supacloud/commit/71805164f96869842f27919373521d88f5a4a341))
* release main ([80f9e49](https://github.com/zuohuadong/supacloud/commit/80f9e49271bf9a67d57f165baab37230a52c21dc))
* release main ([18b53e1](https://github.com/zuohuadong/supacloud/commit/18b53e191a034ed65ce0dda04e392a1906562818))
* release main ([77cbf82](https://github.com/zuohuadong/supacloud/commit/77cbf824d2120f59af592ce44300f587c2657913))
* release main ([03a4bfa](https://github.com/zuohuadong/supacloud/commit/03a4bfa21a066aa0ce52b1c14e4cf5daa7f3057d))
* release main ([d2757c8](https://github.com/zuohuadong/supacloud/commit/d2757c800d0f8116bd484e307adf8390e2aba9da))
* release main ([eb82b4d](https://github.com/zuohuadong/supacloud/commit/eb82b4dc38dc4e00401a259030b007ce3d986272))
* release main ([34e53e4](https://github.com/zuohuadong/supacloud/commit/34e53e408e15779759d33eaf8e91b9753eec5b1f))
* release main ([f533d2c](https://github.com/zuohuadong/supacloud/commit/f533d2cb3b93e5143c8066f671d7413ab97fedae))
* release main ([549c0fd](https://github.com/zuohuadong/supacloud/commit/549c0fd4df7bb2ed1d8aa4e25dfda17e3f093cf9))
* release main ([79c9288](https://github.com/zuohuadong/supacloud/commit/79c92889c99db9d8bcada29e8d521050a7dc4f93))
* release main ([11c5eb1](https://github.com/zuohuadong/supacloud/commit/11c5eb1f6f488c3a3ef02ca531e3556ba635ed17))
* release main ([d0c6b59](https://github.com/zuohuadong/supacloud/commit/d0c6b59815aa11ae90b15ec79af3b3e3bfadbdd4))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([3c98a4c](https://github.com/zuohuadong/supacloud/commit/3c98a4c9353f5d53ad1517e4e56a779cece4aded))
* release main ([#114](https://github.com/zuohuadong/supacloud/issues/114)) ([02b89e6](https://github.com/zuohuadong/supacloud/commit/02b89e6d9d1ff7ac85148342415d3f6ae9277fd8))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([2e4376a](https://github.com/zuohuadong/supacloud/commit/2e4376a43affe224eb83c3d2c0f7761eb5fb204a))
* release main ([#93](https://github.com/zuohuadong/supacloud/issues/93)) ([ad30dda](https://github.com/zuohuadong/supacloud/commit/ad30dda44e9ade3ce786032cfba1969629fa83f4))
* remove obsolete debug artifacts ([b090cf9](https://github.com/zuohuadong/supacloud/commit/b090cf9c5ee74d37c4221e8a9a019b86a88d4447))
* setup release-please for automated versioning and update svadmin dependencies ([ff8b5b3](https://github.com/zuohuadong/supacloud/commit/ff8b5b337c7aa6aece97c1ed626d692df91a1494))
* **ts:** finish TypeScript 6 typecheck migration ([1226a03](https://github.com/zuohuadong/supacloud/commit/1226a03dc40909a2e5dc7e2fb90a3aee4daad855))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([67b5bb8](https://github.com/zuohuadong/supacloud/commit/67b5bb87286c8f5ce97399f99db6d4fb174b44f0))

## [0.10.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.10.0...web-console-v0.10.1) (2026-05-15)


### Bug Fixes

* **ci:** normalize release changelog headings ([a446d69](https://github.com/zuohuadong/supacloud/commit/a446d692c12257753da8603617c3313982a56f87))
* **ci:** use ascii release notes sections ([fc1e24c](https://github.com/zuohuadong/supacloud/commit/fc1e24cc6e549da308a9d312b918eefbc1e9b418))

## [0.10.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.9.4...web-console-v0.10.0) (2026-05-15)


### Features

* **edge-functions:** implement per-function verify_jwt configuration ([adf6746](https://github.com/zuohuadong/supacloud/commit/adf67468b4ccb225aaf3dc50e0fd0bf2f10cb304))
* **gateway:** manage certificates through Kong ([49c1426](https://github.com/zuohuadong/supacloud/commit/49c1426c576ad2364c965f9d81d54d586b556905))
* **management-api:** add web console tasks tracking & custom rate limits UI ([366416c](https://github.com/zuohuadong/supacloud/commit/366416c9ed370812a26af7a9b4fc1ccac65c38d1))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))
* **supacloud:** UI/UX optimization, CORS resolution, and AI agent breadcrumbs ([f780e45](https://github.com/zuohuadong/supacloud/commit/f780e454c735fa81be08c9d122cd69d2907b8338))
* **tasks:** deploy background task and message queue features to servers ([dc85b34](https://github.com/zuohuadong/supacloud/commit/dc85b340db81f0866195b51d1aaeb81731b0824a))
* updates and fixes based on recent local changes ([fe495ba](https://github.com/zuohuadong/supacloud/commit/fe495baf4c7be6b469eb245a8c2bc62503f09a8e))
* **web-console:** integrate realtime health, custom domains and oauth panels ([f7d0e13](https://github.com/zuohuadong/supacloud/commit/f7d0e13f4b5b8e6938cccc988c828dd06c316a91))
* **web-console:** rewrite home page - real API data, solid icons, system status panel, quick actions ([1012eaf](https://github.com/zuohuadong/supacloud/commit/1012eafd4f62c514d06035d2083787f9621fa070))


### Bug Fixes

* **auth,infra:** 401 pre-flight and all-in-one local docker ([bc0a047](https://github.com/zuohuadong/supacloud/commit/bc0a0473cc7c580750a0af717502f15a01039a8f))
* **database:** consume sql rows response only ([3c829df](https://github.com/zuohuadong/supacloud/commit/3c829df24894cbbb184bfb4cb57da9d1506ff31c))
* harden realtime tasks and data-plane boundaries ([f396257](https://github.com/zuohuadong/supacloud/commit/f396257e4c442d7cfb581824b15080bf6dfe64bf))
* **web-console:** allow editing project routing domains ([13aa3d0](https://github.com/zuohuadong/supacloud/commit/13aa3d0e19f98289dad8e664a1d5605d6e725a57))
* **web-console:** correct Svelte 5 store syntax for svelte-query rune data access ([90b0a33](https://github.com/zuohuadong/supacloud/commit/90b0a33ea1bc465078e622a4a9de67902d072c28))
* **web-console:** restore settings and task management UI ([c7c1e7d](https://github.com/zuohuadong/supacloud/commit/c7c1e7dacb82b427ec59d84aa5574ab30a524128))


### Elegance & Refactoring

* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([29a71da](https://github.com/zuohuadong/supacloud/commit/29a71da7ddbc326f0b16b7eeb4bb159784e347c7))


### Performance Improvements

* reduce management hot path load ([2309d46](https://github.com/zuohuadong/supacloud/commit/2309d46b5f4ecfaad69742dcc7bfe80834615afe))


### Documentation

* refresh hardening and runtime notes ([5d4a995](https://github.com/zuohuadong/supacloud/commit/5d4a995fa196b706fbb7f09b154cd3026ee7357f))
* **web-console:** add lucide dependency changelog entry ([b1d4f95](https://github.com/zuohuadong/supacloud/commit/b1d4f95042bf3e9d82b705d3e83ae93ca5aa7e21))


### Miscellaneous Chores

* **deps-dev:** bump vite from 8.0.3 to 8.0.11 in /packages/web-console ([#87](https://github.com/zuohuadong/supacloud/issues/87)) ([3489923](https://github.com/zuohuadong/supacloud/commit/34899234e42dc5eaf53cc5311379f068ebe62ad5))
* **deps:** bump @svadmin/core in /packages/web-console ([#90](https://github.com/zuohuadong/supacloud/issues/90)) ([8590de8](https://github.com/zuohuadong/supacloud/commit/8590de859a08d59e6de1a2f6c484e99f93249138))
* **deps:** bump @svadmin/ui in /packages/web-console ([#89](https://github.com/zuohuadong/supacloud/issues/89)) ([364a176](https://github.com/zuohuadong/supacloud/commit/364a17692c14641db72286b6790a6804af6bf661))
* **deps:** bump lucide-svelte from 0.577.0 to 1.0.1 in /packages/web-console ([#88](https://github.com/zuohuadong/supacloud/issues/88)) ([dcfe926](https://github.com/zuohuadong/supacloud/commit/dcfe926aca7962debe7215bc7557f18cf7a25414))
* **deps:** bump marked from 17.0.6 to 18.0.3 in /packages/web-console ([#85](https://github.com/zuohuadong/supacloud/issues/85)) ([01edbed](https://github.com/zuohuadong/supacloud/commit/01edbeddfce9867f2d3be01153088b4381497677))
* flush remaining test suite fixes and project modifications ([686ad4b](https://github.com/zuohuadong/supacloud/commit/686ad4bb59b1e087c9bf621d9663b259f0f33d27))
* release main ([b5fb260](https://github.com/zuohuadong/supacloud/commit/b5fb2606814d00ea1f822a5f907dbd403d2a4185))
* release main ([9fbd756](https://github.com/zuohuadong/supacloud/commit/9fbd756acec93ead2fe6bddb274b3a1368f0a1a3))
* release main ([0355c8b](https://github.com/zuohuadong/supacloud/commit/0355c8befe2755b2a4e4d72c71a76123e1a7b6b8))
* release main ([14cc502](https://github.com/zuohuadong/supacloud/commit/14cc5024e876f5f7cb923d4306458acf3d004449))
* release main ([f0b4377](https://github.com/zuohuadong/supacloud/commit/f0b437729739e80d3acd7fb23c49624a2d96dcee))
* release main ([8b3d432](https://github.com/zuohuadong/supacloud/commit/8b3d4327ecf5e80ce091489a652108cbaa4b09b5))
* release main ([a922faf](https://github.com/zuohuadong/supacloud/commit/a922faf477bac633cb1852d780fedad772ad8161))
* release main ([c5d39ab](https://github.com/zuohuadong/supacloud/commit/c5d39abf5b1391210fbc39d90f15c2144ed979d3))
* release main ([83229a7](https://github.com/zuohuadong/supacloud/commit/83229a71488b1de5f33105ab53f3be31bdefb4d9))
* release main ([e9101e0](https://github.com/zuohuadong/supacloud/commit/e9101e0120f7ccb84ac7584051c7f556bbdf84a6))
* release main ([44d8344](https://github.com/zuohuadong/supacloud/commit/44d8344d36e813ac22c179ae5c4ed643b970bbb9))
* release main ([177be2a](https://github.com/zuohuadong/supacloud/commit/177be2a31983509e5262ca289136c4b078c8b8c3))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([97d3e7b](https://github.com/zuohuadong/supacloud/commit/97d3e7b673c61a6925743754887581e1fb53bdac))
* release main ([c1fb3b8](https://github.com/zuohuadong/supacloud/commit/c1fb3b8757cb80d86b8bde559458f0f5693b0f19))
* release main ([fb49e13](https://github.com/zuohuadong/supacloud/commit/fb49e13f6d7bfe38bf45345840a3a72eb7a17594))
* release main ([95faa91](https://github.com/zuohuadong/supacloud/commit/95faa91498b3f4c8a169bf1f9fdd2d32fad365a2))
* release main ([916dc05](https://github.com/zuohuadong/supacloud/commit/916dc052673f991dc508f8125020b94f86ebc3c2))
* release main ([adc35d5](https://github.com/zuohuadong/supacloud/commit/adc35d57af65a5d0ebc04b144909dc81c3084220))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([11ff3e7](https://github.com/zuohuadong/supacloud/commit/11ff3e76eeb4f752e51ea3b0b8d6024196f6e99a))
* release main ([#93](https://github.com/zuohuadong/supacloud/issues/93)) ([5e8bea4](https://github.com/zuohuadong/supacloud/commit/5e8bea459bc8c84ad4e1c86552b1f4b4fab14f5c))
* remove obsolete debug artifacts ([d5fcd34](https://github.com/zuohuadong/supacloud/commit/d5fcd3401eb7d4c71e29922a2ee523ba327d3870))
* setup release-please for automated versioning and update svadmin dependencies ([2f8cd9e](https://github.com/zuohuadong/supacloud/commit/2f8cd9e8c79fbdccc36bf6e37754af212c9d2589))
* **ts:** finish TypeScript 6 typecheck migration ([b34fa1a](https://github.com/zuohuadong/supacloud/commit/b34fa1aa93dff56a1a9347c33f9691098cb708f5))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([3f4df1e](https://github.com/zuohuadong/supacloud/commit/3f4df1e413fb3ee713681701232b15860fec8e0d))
* **web-console:** delete orphaned mock projects/sql page ([21bcde2](https://github.com/zuohuadong/supacloud/commit/21bcde204a5030302164ef0a5415c312262af05d))
* **web-console:** remove orphaned mock pages (/dashboard, /monitoring, /system) that duplicated API-driven routes ([fd04b2e](https://github.com/zuohuadong/supacloud/commit/fd04b2ecd7ea63c794b4701e8e209e44ee21ddbf))

## [0.9.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.9.3...web-console-v0.9.4) (2026-05-11)


### Documentation

* refresh hardening and runtime notes ([d5eba46](https://github.com/zuohuadong/supacloud/commit/d5eba460190d41ec1c938441fa28e62aac19be03))

## [0.9.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.9.2...web-console-v0.9.3) (2026-05-10)


### Performance Improvements

* reduce management hot path load ([e5f4c82](https://github.com/zuohuadong/supacloud/commit/e5f4c82f58cb1d515c9c6f94d77fe8032ecdbe26))

## [0.9.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.9.1...web-console-v0.9.2) (2026-05-08)


### Documentation

* **web-console:** add lucide dependency changelog entry ([d048be4](https://github.com/zuohuadong/supacloud/commit/d048be4194978b2511da5ffbd4725ed6b249a041))

## [0.9.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.9.0...web-console-v0.9.1) (2026-05-08)


### Miscellaneous Chores

* **deps-dev:** bump vite from 8.0.3 to 8.0.11 in /packages/web-console ([#87](https://github.com/zuohuadong/supacloud/issues/87)) ([86a3c6c](https://github.com/zuohuadong/supacloud/commit/86a3c6ce6ff0015a1c844cdcd2e1a71286c0f36a))
* **deps:** bump @svadmin/core in /packages/web-console ([#90](https://github.com/zuohuadong/supacloud/issues/90)) ([b216a3c](https://github.com/zuohuadong/supacloud/commit/b216a3c2cf01f98fdfe3b8c3da43d4b164ae0929))
* **deps:** bump @svadmin/ui in /packages/web-console ([#89](https://github.com/zuohuadong/supacloud/issues/89)) ([8ca36cd](https://github.com/zuohuadong/supacloud/commit/8ca36cdddc51108d531b69cf67772a65cfee4384))
* **deps:** bump lucide-svelte from 0.577.0 to 1.0.1 in /packages/web-console ([#88](https://github.com/zuohuadong/supacloud/issues/88)) ([155cd3d](https://github.com/zuohuadong/supacloud/commit/155cd3dc9484caef3267d963961585971130359d))
* **deps:** bump marked from 17.0.6 to 18.0.3 in /packages/web-console ([#85](https://github.com/zuohuadong/supacloud/issues/85)) ([0419294](https://github.com/zuohuadong/supacloud/commit/04192949a6eaeb6671f296cf8d169e4e5f508f34))

## [0.9.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.5...web-console-v0.9.0) (2026-05-08)


### Features

* **gateway:** manage certificates through Kong ([3d5930f](https://github.com/zuohuadong/supacloud/commit/3d5930fb5eb78ed32fb96b06d0f824446504ae22))

## [0.8.5](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.4...web-console-v0.8.5) (2026-04-27)


### Bug Fixes

* **database:** consume sql rows response only ([75c3f68](https://github.com/zuohuadong/supacloud/commit/75c3f6818211cf326954cb75c530ef25e48b901b))

## [0.8.4](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.3...web-console-v0.8.4) (2026-04-24)


### Bug Fixes

* harden realtime tasks and data-plane boundaries ([f6bdfd1](https://github.com/zuohuadong/supacloud/commit/f6bdfd1b92d501507e27ad6ed73ecd3b46cc3e97))

## [0.8.3](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.2...web-console-v0.8.3) (2026-04-23)


### Bug Fixes

* **web-console:** allow editing project routing domains ([7ea7eb7](https://github.com/zuohuadong/supacloud/commit/7ea7eb7b28168a329fdc2a9a936d06654579aa48))
* **web-console:** restore settings and task management UI ([3f7ef75](https://github.com/zuohuadong/supacloud/commit/3f7ef756f3e151a9678f998d8e638f324ab7f77a))

## [0.8.2](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.1...web-console-v0.8.2) (2026-04-19)


### Miscellaneous Chores

* release main ([239aea7](https://github.com/zuohuadong/supacloud/commit/239aea7e22bae05cc3c7840bc6c0fd7b322a8862))
* release main ([8d020be](https://github.com/zuohuadong/supacloud/commit/8d020be4e8d374f0cf0498a97e4beb6a88e57fb0))

## [0.8.1](https://github.com/zuohuadong/supacloud/compare/web-console-v0.8.0...web-console-v0.8.1) (2026-04-19)


### Miscellaneous Chores

* **ts:** finish TypeScript 6 typecheck migration ([5e2ae90](https://github.com/zuohuadong/supacloud/commit/5e2ae9024cf356eb6892402a62bf4036b8ad00dc))

## [0.8.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.7.0...web-console-v0.8.0) (2026-04-17)


### Features

* **tasks:** deploy background task and message queue features to servers ([e66cdac](https://github.com/zuohuadong/supacloud/commit/e66cdac9c34f34990de5675ca75bfca9894cc3b4))
* updates and fixes based on recent local changes ([449c710](https://github.com/zuohuadong/supacloud/commit/449c71089721658d25737ac7df1c196b3bc9bb1d))

## [0.7.0](https://github.com/zuohuadong/supacloud/compare/web-console-v0.6.2...web-console-v0.7.0) (2026-04-14)


### Features

* add MCP settings page in Web Console platform sidebar ([150a7b0](https://github.com/zuohuadong/supacloud/commit/150a7b051b026aa4ea85827cdb8790a7660ce619))
* **api:** complete architecture hardening and Elysia schema validation implementation ([5d93b9a](https://github.com/zuohuadong/supacloud/commit/5d93b9ad1303efda36a3069e208096c5187f70ed))
* complete v3-v9 comprehensive compliance audit and bump version 0.0.1 ([8e3ac9f](https://github.com/zuohuadong/supacloud/commit/8e3ac9f5285611d2366bc0f652827befce822cde))
* custom domain support, edge-runtime auto-deps, test fixes ([3fb55a9](https://github.com/zuohuadong/supacloud/commit/3fb55a950d262da432e5eaa29fd455135709491a))
* **edge-functions:** implement per-function verify_jwt configuration ([d9e060b](https://github.com/zuohuadong/supacloud/commit/d9e060b68f89ddca5e87e59bfb4c34f9f4e49c4f))
* integrate web-console with Management API for /admin route ([12ab321](https://github.com/zuohuadong/supacloud/commit/12ab3212e33678f356c0327fd9eb9e859f9763a2))
* **management-api:** add web console tasks tracking & custom rate limits UI ([2f6baa1](https://github.com/zuohuadong/supacloud/commit/2f6baa120d9bf9c0ecbb6d20c7071eada5756595))
* **sdk/e2e:** finalize sdk proxy passthrough and structural snapshot tests ([b316f93](https://github.com/zuohuadong/supacloud/commit/b316f938906863fa7563e33ebe92d1ee656c006a))
* simplify frontend deployment with docker and mcp integration ([e2baff2](https://github.com/zuohuadong/supacloud/commit/e2baff230fd4f116610c9084b4a23444aa8768bf))
* simplify frontend deployment with docker and mcp integration ([61ace10](https://github.com/zuohuadong/supacloud/commit/61ace1046ebf0300c234a92a3d837cba79f1eb7a))
* **studio:** implement fully functional pg_cron, table data browser, and live container logs ([6810655](https://github.com/zuohuadong/supacloud/commit/681065598cc5c0502edad7747a84f2dbfa0c45be))
* **supacloud:** UI/UX optimization, CORS resolution, and AI agent breadcrumbs ([def0c30](https://github.com/zuohuadong/supacloud/commit/def0c30fe63502a6717a760f19d98c0962ba76ab))
* v0.4.0 - SupaCloud Pages hosting, Platform Management, Studio login auth ([dc53e9d](https://github.com/zuohuadong/supacloud/commit/dc53e9df13006c01cc82d381da023e8e4c55325c))
* **v0.5.1:** add provider toggle switch, ignore .claude/.agents ([b89f4c9](https://github.com/zuohuadong/supacloud/commit/b89f4c976d6483ea32d6d6cadfdc82a8cbb60751))
* **web-console:** integrate ChatDialog AI assistant globally ([1d7abbf](https://github.com/zuohuadong/supacloud/commit/1d7abbf5b8c93c6bd429be3978927b681cd3bc8c))
* **web-console:** integrate realtime health, custom domains and oauth panels ([b316f93](https://github.com/zuohuadong/supacloud/commit/b316f938906863fa7563e33ebe92d1ee656c006a))
* **web-console:** rewrite home page - real API data, solid icons, system status panel, quick actions ([04fd67f](https://github.com/zuohuadong/supacloud/commit/04fd67fa7168afbc2ef258fa5cf9fa52405afc5a))


### Bug Fixes

* **auth,infra:** 401 pre-flight and all-in-one local docker ([b7fb005](https://github.com/zuohuadong/supacloud/commit/b7fb00575e04cfec3a46df4209e214c6016f0bea))
* repair 2 failing getProjectHealth tests, fix providers page undefined variable, bump v0.5.2 ([c3883a5](https://github.com/zuohuadong/supacloud/commit/c3883a5a67e85340de081b130d8dd9940fc9322f))
* resolve auth endpoints and pigsty infra config ([babda5b](https://github.com/zuohuadong/supacloud/commit/babda5bfdedbc308737a824407e1306849e47af4))
* resolve core bugs, secure webhooks, and separate platform UI ([d4a2832](https://github.com/zuohuadong/supacloud/commit/d4a28327a40392ad869cb1cdd2ec8f3f1958f9a9))
* **security:** enforce API auth middleware and fix SPA routing ([7d1d288](https://github.com/zuohuadong/supacloud/commit/7d1d288428aa1a0e5e961ca791b63870e08f4f23))
* **web-console:** await svelte-i18n init in root layout to prevent synchronous translation crash on page load ([765449d](https://github.com/zuohuadong/supacloud/commit/765449dec8d203280e4361ba66c7cd9cf1a863e9))
* **web-console:** complete i18n localization for ChatDialog and main layout ([4f8fa8a](https://github.com/zuohuadong/supacloud/commit/4f8fa8a26cffe5985d4403f4ae147ba3c2cf4ab6))
* **web-console:** correct Svelte 5 store syntax for svelte-query rune data access ([f5199d7](https://github.com/zuohuadong/supacloud/commit/f5199d763f21cd7763a7b9dec1dcc822efa262b0))
* **web-console:** fix issue where project switcher did not work and admin page did not enforce login ([a203c9d](https://github.com/zuohuadong/supacloud/commit/a203c9dd04904e8d846f4bbe32588b36b10e903a))
* **web-console:** force full remount on project switch to refresh content ([7cb839c](https://github.com/zuohuadong/supacloud/commit/7cb839cd368711c4954c01776be96738d8ad8ac4))
* **web-console:** include [@svadmin](https://github.com/svadmin) components in tailwind v4 class scanner via [@source](https://github.com/source) directives to restore dashboard styling ([617bf60](https://github.com/zuohuadong/supacloud/commit/617bf60b6676964de5116b2d4b64526c9a45af05))
* **web-console:** initialize SVAdmin UI component registry to fix undefined Breadcrumbs during Layout rendering ([d4491a0](https://github.com/zuohuadong/supacloud/commit/d4491a07df4f30f4cc97798c29308ba7c1692105))
* **web-console:** inject chat translations to svadmin core locales ([d38c083](https://github.com/zuohuadong/supacloud/commit/d38c083f7a4346d3ce26ccabd6a493357bbf5372))
* **web-console:** register full locale strings in svelte-i18n and import synchronously to prevent initialization race conditions ([fc5dc36](https://github.com/zuohuadong/supacloud/commit/fc5dc36988b0fcfb3f4d5a61a5f2289c6a3b030b))
* **web-console:** resolve Svelte 5 auth provider deadlock and add legacy hash redirect ([073fedf](https://github.com/zuohuadong/supacloud/commit/073fedf6fa2e5bd33605014b1f5244357fa9817d))
* **web-console:** restore original custom Sidebar and layout shell while retaining svadmin data provider pipelines ([2b1b1ea](https://github.com/zuohuadong/supacloud/commit/2b1b1eaa19bb6875c3d172dc8219e8e64b70dc76))


### Elegance & Refactoring

* **auth:** use GoTrue magic link verification for miniprogram and upgrade edge fn syntax ([75c7dfd](https://github.com/zuohuadong/supacloud/commit/75c7dfd272ee2c9ca4f638a8493596c20a4ae4bf))
* eliminate technical debt - split projects.ts, centralize env vars, remove all any types ([13500d1](https://github.com/zuohuadong/supacloud/commit/13500d172805cfe3af14dac3f250de3550a8b7b0))
* simplify AutoTable with columns map definition ([a6a40f8](https://github.com/zuohuadong/supacloud/commit/a6a40f8a2b2f26384f27a225886fe8939b340c2f))
* **web-console:** complete svadmin migration with functions, secrets, and hosting lists ([4e5ef12](https://github.com/zuohuadong/supacloud/commit/4e5ef12c921bc6ad2fad275e92dcc53c2af125de))
* **web-console:** finalize AutoTable hybrid migration for auth and tables pages ([209608b](https://github.com/zuohuadong/supacloud/commit/209608b1f53e2cefb3f1b39dd33614c70b83ab34))
* **web-console:** finalize svadmin migration for all previously modified and untracked components ([d9ff5ba](https://github.com/zuohuadong/supacloud/commit/d9ff5ba8585ce08e8a614c43c2ee36a806a6453e))


### Documentation

* document SVAdmin Hybrid Mount architecture and useList patterns ([ca5435d](https://github.com/zuohuadong/supacloud/commit/ca5435d7df15aa014f8df927c2ea1b62c701afca))
* **web-console:** add pure SPA architecture annotations and adapter-static compatibility instructions ([1d2fc73](https://github.com/zuohuadong/supacloud/commit/1d2fc73d2c0ea822dbbbbe6d2b2a9abb9d09c76c))


### Miscellaneous Chores

* **deps:** update [@svadmin](https://github.com/svadmin) components to latest versions in console and api ([0d30e5b](https://github.com/zuohuadong/supacloud/commit/0d30e5b73b63875bd9f5763a2a17ff1c5487e774))
* flush remaining test suite fixes and project modifications ([b678a77](https://github.com/zuohuadong/supacloud/commit/b678a77bf72e4bcaf75f9963153f8802ec0d869e))
* remove legacy studio configs ([65eab8f](https://github.com/zuohuadong/supacloud/commit/65eab8ffb08ec7fa2d9e9e37b5ede7bbbb4f80ab))
* setup release-please for automated versioning and update svadmin dependencies ([3c62ac6](https://github.com/zuohuadong/supacloud/commit/3c62ac6f096850471bd55226a84d2605e293d751))
* update @modelcontextprotocol/sdk and @svadmin/ui versions and remove @svadmin/editor dependency ([37df3a7](https://github.com/zuohuadong/supacloud/commit/37df3a7601e64a7be15bbda1ec504be1864a808c))
* update svadmin to latest version in web-console ([2e4e415](https://github.com/zuohuadong/supacloud/commit/2e4e415e229cd76c8752f5fbc837d16fc44e6422))
* upgrade svadmin framework to core@0.19.2, ui@0.23.0, elysia@0.10.0 ([c6b1fdf](https://github.com/zuohuadong/supacloud/commit/c6b1fdf93a486116a64656baac563a7791a76be6))
* upgrade svadmin framework to core@0.19.3, ui@0.23.2, elysia@0.10.1 ([212387f](https://github.com/zuohuadong/supacloud/commit/212387fb11ab8031317b69c74c3389529a6fa547))
* upgrade svadmin to latest version and fix breaking changes in query/mutation hooks ([58dd961](https://github.com/zuohuadong/supacloud/commit/58dd96111cbdfb481e89a68b4ea28c8a9d83cf93))
* **web-console:** delete orphaned mock projects/sql page ([5d24ba9](https://github.com/zuohuadong/supacloud/commit/5d24ba966783014a2ceb039ca8cd0d56849b7f22))
* **web-console:** fix vite 8 compile bug via rollup external config and fix missing markdown dependencies ([78df86c](https://github.com/zuohuadong/supacloud/commit/78df86ce60ab76ce402e2c1d344f561d38b2cc7d))
* **web-console:** remove orphaned mock pages (/dashboard, /monitoring, /system) that duplicated API-driven routes ([9abe8a9](https://github.com/zuohuadong/supacloud/commit/9abe8a9ef5e56a525e1be17329a21ee91fbba40d))
* **web-console:** update vite to 8.0.3 and fix prerender dynamic imports ([9ac9147](https://github.com/zuohuadong/supacloud/commit/9ac91476b02de4455db781e74d96bf9b136a2c7a))
* **web-console:** upgrade [@svadmin](https://github.com/svadmin) to latest and fix AutoTable cellRenderer breaking change ([e4a77ad](https://github.com/zuohuadong/supacloud/commit/e4a77ad86a95c65aacbddd3329a76cdb2e1e754d))
