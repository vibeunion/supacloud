# Changelog

## [0.61.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.60.0...supacloud-js-v0.61.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.59.0...supacloud-js-v0.60.0) (2027-01-01)


### Features

* **auth:** replace per-tenant GoTrue with Zero-Fork FerrisKey v0.10.x multi-realm OIDC architecture ([#3695](https://github.com/vibeunion/supacloud/issues/3695)) ([75a6232](https://github.com/vibeunion/supacloud/commit/75a6232499a2017a4d7c027f2f11ef5e4b8c2b42))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.58.1...supacloud-js-v0.59.0) (2026-12-31)


### Features

* **postrust,js:** enable pgvector by default and add typed vector codecs & typegen ([#3684](https://github.com/vibeunion/supacloud/issues/3684)) ([e272fbd](https://github.com/vibeunion/supacloud/commit/e272fbd772a7d97479cd9a5bfab8c3372108cb4f))
* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.58.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.58.0...supacloud-js-v0.58.1) (2026-12-27)


### Elegance & Refactoring

* **control-bff,data-gateway,cli,web-console,js:** govern and retire legacy control-plane storage, sql, auth, config, and functions routes ([#3594](https://github.com/vibeunion/supacloud/issues/3594)) ([0a995b2](https://github.com/vibeunion/supacloud/commit/0a995b2b763b15a8cdabaaf0f0291003cea1d747))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.57.1...supacloud-js-v0.58.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))

## [0.57.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.57.0...supacloud-js-v0.57.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.56.0...supacloud-js-v0.57.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.55.0...supacloud-js-v0.56.0) (2026-12-22)


### Features

* **auth:** support Tencent Cloud international SMS routing and multi-country trunk-zero normalization ([#3348](https://github.com/vibeunion/supacloud/issues/3348)) ([db30266](https://github.com/vibeunion/supacloud/commit/db30266e49147347af37f87599fca0023847ffc3))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.54.1...supacloud-js-v0.55.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.54.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.54.0...supacloud-js-v0.54.1) (2026-12-20)


### Miscellaneous Chores

* **deps:** merge dependabot dependency updates [#3293](https://github.com/vibeunion/supacloud/issues/3293)-[#3309](https://github.com/vibeunion/supacloud/issues/3309) ([#3310](https://github.com/vibeunion/supacloud/issues/3310)) ([89e341d](https://github.com/vibeunion/supacloud/commit/89e341daaf5a6fcba75c1f875ffb94f6c74b8a6d))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.53.0...supacloud-js-v0.54.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.52.2...supacloud-js-v0.53.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.52.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.52.1...supacloud-js-v0.52.2) (2026-12-19)


### Miscellaneous Chores

* **deps-dev:** bump @tanstack/query-core in /packages/supacloud-js ([#3229](https://github.com/vibeunion/supacloud/issues/3229)) ([431cf44](https://github.com/vibeunion/supacloud/commit/431cf44224dd8a6b2baf0222f1d76ad56934af87))
* **deps-dev:** bump @tanstack/svelte-query in /packages/supacloud-js ([#3218](https://github.com/vibeunion/supacloud/issues/3218)) ([05a7ac3](https://github.com/vibeunion/supacloud/commit/05a7ac37d0d328b457ae000d28cf6985d31b2b2b))
* **deps-dev:** bump svelte in /packages/supacloud-js ([#3222](https://github.com/vibeunion/supacloud/issues/3222)) ([178f089](https://github.com/vibeunion/supacloud/commit/178f0894b135264d99212e52e1c6f226cdeb8d1b))
* **deps-dev:** bump typebox in /packages/supacloud-js ([#3224](https://github.com/vibeunion/supacloud/issues/3224)) ([dd0091d](https://github.com/vibeunion/supacloud/commit/dd0091d5960836c860dd28ddca8eaabaa7563edf))

## [0.52.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.52.0...supacloud-js-v0.52.1) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.51.2...supacloud-js-v0.52.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))

## [0.51.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.51.1...supacloud-js-v0.51.2) (2026-12-11)


### Miscellaneous Chores

* **deps-dev:** bump @tanstack/svelte-query from 6.4.7 to 6.4.9 in /packages/supacloud-js ([#3082](https://github.com/vibeunion/supacloud/issues/3082)) ([df006f3](https://github.com/vibeunion/supacloud/commit/df006f33fe837ba2af6f591cc4e559199145dbc7))
* **deps-dev:** bump svelte in /packages/supacloud-js ([#3083](https://github.com/vibeunion/supacloud/issues/3083)) ([9d2587e](https://github.com/vibeunion/supacloud/commit/9d2587e21e25d0d2c5937d64761b826fb29cfe49))
* **deps-dev:** bump typebox from 1.4.7 to 1.4.8 in /packages/supacloud-js ([#3085](https://github.com/vibeunion/supacloud/issues/3085)) ([05f9b87](https://github.com/vibeunion/supacloud/commit/05f9b87f819228bc7d3e87ec63aeeef510b75473))

## [0.51.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.51.0...supacloud-js-v0.51.1) (2026-12-09)


### Bug Fixes

* **sdk:** include bound transform params in scoped PDF/video meta signed URLs ([#3010](https://github.com/vibeunion/supacloud/issues/3010)) ([fc2780a](https://github.com/vibeunion/supacloud/commit/fc2780ad976c4e3bc5d9e22243fc812a7c760347))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.50.1...supacloud-js-v0.51.0) (2026-12-09)


### Features

* expand media transform suite, CLI/Admin auth UX, and npm publish error handling ([#3004](https://github.com/vibeunion/supacloud/issues/3004)) ([e88c0fb](https://github.com/vibeunion/supacloud/commit/e88c0fb4a7073b761f1c7f04a7c8f439f0458b42))
* **office:** expose @supacloud/js/office, OpenXML images/docxCells/validate, and office-converter release ([#3007](https://github.com/vibeunion/supacloud/issues/3007)) ([d6eb0da](https://github.com/vibeunion/supacloud/commit/d6eb0da460a98f00fd1879c47c405319121a08d2))

## [0.50.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.50.0...supacloud-js-v0.50.1) (2026-12-09)


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.49.1...supacloud-js-v0.50.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))


### Miscellaneous Chores

* **deps-dev:** bump svelte in /packages/supacloud-js ([#2964](https://github.com/vibeunion/supacloud/issues/2964)) ([85bf5f4](https://github.com/vibeunion/supacloud/commit/85bf5f4cae6bb85c0057948c231f2eefb5a7bdf2))

## [0.49.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.49.0...supacloud-js-v0.49.1) (2026-12-05)


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-js ([#2938](https://github.com/vibeunion/supacloud/issues/2938)) ([bc9d78f](https://github.com/vibeunion/supacloud/commit/bc9d78fdc19117ff9ff96141361b518329923e60))
* **deps-dev:** bump svelte in /packages/supacloud-js ([#2934](https://github.com/vibeunion/supacloud/issues/2934)) ([778ba35](https://github.com/vibeunion/supacloud/commit/778ba354561b1302ea34bf2b0c395720124dbd6e))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.7...supacloud-js-v0.49.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.48.7](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.6...supacloud-js-v0.48.7) (2026-11-28)


### Bug Fixes

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-js ([#2848](https://github.com/vibeunion/supacloud/issues/2848)) ([32ba622](https://github.com/vibeunion/supacloud/commit/32ba6227bef7a5d55dba97865e5c56c0662a1897))
* **deps-dev:** bump @tanstack/svelte-query in /packages/supacloud-js ([#2842](https://github.com/vibeunion/supacloud/issues/2842)) ([cab5406](https://github.com/vibeunion/supacloud/commit/cab540623a7124a328d63787f5ea6767ed66aa9a))
* **deps-dev:** bump svelte in /packages/supacloud-js ([#2845](https://github.com/vibeunion/supacloud/issues/2845)) ([c823cbe](https://github.com/vibeunion/supacloud/commit/c823cbe5e52ec3f39c721367bda9569f5b98e795))
* **deps:** realign CI dependency pins after dependabot drift ([#2868](https://github.com/vibeunion/supacloud/issues/2868)) ([672fb3b](https://github.com/vibeunion/supacloud/commit/672fb3bd465f0644b9143d40eeef54940cc88c78))

## [0.48.6](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.5...supacloud-js-v0.48.6) (2026-11-20)


### Bug Fixes

* **deps-dev:** bump @tanstack/svelte-query from 6.4.1 to 6.4.2 in /packages/supacloud-js ([#2739](https://github.com/vibeunion/supacloud/issues/2739)) ([795e96e](https://github.com/vibeunion/supacloud/commit/795e96e96fef25277a5c7bf49c6a67b5d08c1e0e))

## [0.48.5](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.4...supacloud-js-v0.48.5) (2026-11-20)


### Bug Fixes

* **deps-dev:** bump typebox in /packages/supacloud-js ([#2710](https://github.com/vibeunion/supacloud/issues/2710)) ([db3b3f5](https://github.com/vibeunion/supacloud/commit/db3b3f580f6ea7c6a1ae8ecb9445d3d6cd505abf))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.48.4](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.3...supacloud-js-v0.48.4) (2026-11-15)


### Bug Fixes

* **deps:** adopt compatible Lite, SDK and console upgrades ([#2633](https://github.com/vibeunion/supacloud/issues/2633)) ([90cd99e](https://github.com/vibeunion/supacloud/commit/90cd99e1cbb3f9e9ca55aff56997982bdcbabb45))

## [0.48.3](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.2...supacloud-js-v0.48.3) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.48.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.1...supacloud-js-v0.48.2) (2026-11-11)


### Bug Fixes

* **ci:** restore main's Elysia pin and TanStack dedupe ([#2585](https://github.com/vibeunion/supacloud/issues/2585)) ([96c3130](https://github.com/vibeunion/supacloud/commit/96c31304224f8cd8ca03a8525850a4859472fd6d))
* publish the pending-work app subpath with the next elysia release ([#2553](https://github.com/vibeunion/supacloud/issues/2553)) ([94ccd82](https://github.com/vibeunion/supacloud/commit/94ccd82e3848c135e80f07e3c83e4b808c0ee062))


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-js ([#2563](https://github.com/vibeunion/supacloud/issues/2563)) ([08d3d31](https://github.com/vibeunion/supacloud/commit/08d3d31ed36f2c6d4b19c5b163291737d919a338))
* **deps-dev:** bump @tanstack/svelte-query in /packages/supacloud-js ([#2566](https://github.com/vibeunion/supacloud/issues/2566)) ([f8ee690](https://github.com/vibeunion/supacloud/commit/f8ee690099683eea4ec9dcbcddd54b5070158c95))
* **deps-dev:** bump typebox in /packages/supacloud-js ([#2564](https://github.com/vibeunion/supacloud/issues/2564)) ([5bf809d](https://github.com/vibeunion/supacloud/commit/5bf809dff2dbca32edbb09acfcf98399fe803d5d))

## [0.48.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.48.0...supacloud-js-v0.48.1) (2026-11-06)


### Miscellaneous Chores

* **deps-dev:** bump @tanstack/svelte-query from 6.3.6 to 6.3.9 in /packages/supacloud-js ([#2465](https://github.com/vibeunion/supacloud/issues/2465)) ([7d26630](https://github.com/vibeunion/supacloud/commit/7d266306670e597febc47fdf07fc42d2b12c4897))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.47.1...supacloud-js-v0.48.0) (2026-11-06)


### Features

* **api:** publish compatibility and business API surfaces ([#2456](https://github.com/vibeunion/supacloud/issues/2456)) ([9fd20d1](https://github.com/vibeunion/supacloud/commit/9fd20d1d82ce7bc1217046f270c146e94fcfb2d5))

## [0.47.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.47.0...supacloud-js-v0.47.1) (2026-11-05)


### Bug Fixes

* **js:** recover realtime subscriptions from polling ([#2450](https://github.com/vibeunion/supacloud/issues/2450)) ([30c05e3](https://github.com/vibeunion/supacloud/commit/30c05e3a0009fc658490d6a76724d9f25146e4d1))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.46.0...supacloud-js-v0.47.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.5...supacloud-js-v0.46.0) (2026-11-03)


### Features

* **sdk:** add pluggable Realtime Channel adapter to supacloud-js ([#2381](https://github.com/vibeunion/supacloud/issues/2381)) ([d243f6d](https://github.com/vibeunion/supacloud/commit/d243f6db98a555804db72d756d8f321e33c31222))


### Miscellaneous Chores

* **esm:** drop legacy node 22 compatibility and optimize acceptance timeouts ([#2419](https://github.com/vibeunion/supacloud/issues/2419)) ([f786c78](https://github.com/vibeunion/supacloud/commit/f786c7885e3801571b0bbc0c389c488773385545))

## [0.45.5](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.4...supacloud-js-v0.45.5) (2026-10-31)


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.45.4](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.3...supacloud-js-v0.45.4) (2026-10-31)


### Bug Fixes

* **sdk:** align Query core with Svelte Query 6.3.6 ([#2303](https://github.com/vibeunion/supacloud/issues/2303)) ([54c9261](https://github.com/vibeunion/supacloud/commit/54c92618260035e9dd6170621f9e0e01a3d76e6a))


### Documentation

* **sveltekit:** add request-scoped SupaCloud integration ([#2310](https://github.com/vibeunion/supacloud/issues/2310)) ([f647768](https://github.com/vibeunion/supacloud/commit/f6477684ca2509c4de86af35cd228485fe891166))


### Miscellaneous Chores

* **deps-dev:** bump svelte in /packages/supacloud-js ([#2300](https://github.com/vibeunion/supacloud/issues/2300)) ([4760ba2](https://github.com/vibeunion/supacloud/commit/4760ba2ae6c68dc87433fa9c05f7cebce8d353a8))
* **deps-dev:** bump typebox in /packages/supacloud-js ([#2295](https://github.com/vibeunion/supacloud/issues/2295)) ([1637fc8](https://github.com/vibeunion/supacloud/commit/1637fc8227b468136b3df3216dabcd7debf30539))
* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))

## [0.45.3](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.2...supacloud-js-v0.45.3) (2026-10-30)


### Miscellaneous Chores

* **upstream:** sync Supabase SDK, CLI, Realtime and Storage metadata ([#2290](https://github.com/vibeunion/supacloud/issues/2290)) ([fa15832](https://github.com/vibeunion/supacloud/commit/fa1583267a6535f7f45cb0c2a93c62a1c7643643))

## [0.45.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.1...supacloud-js-v0.45.2) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.45.0...supacloud-js-v0.45.1) (2026-10-19)


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.44.0...supacloud-js-v0.45.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.43.4...supacloud-js-v0.44.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.43.4](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.43.3...supacloud-js-v0.43.4) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.43.3](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.43.2...supacloud-js-v0.43.3) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.43.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.43.1...supacloud-js-v0.43.2) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.43.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.43.0...supacloud-js-v0.43.1) (2026-10-17)


### Bug Fixes

* validate starter query page envelopes ([#2009](https://github.com/vibeunion/supacloud/issues/2009)) ([e8d392b](https://github.com/vibeunion/supacloud/commit/e8d392bb8ad05ca164bbb3b5e383a95b09aba80a))


### Dependencies

* align the published @supacloud/contracts dependency to 0.11.2; retain @supacloud/query 0.3.1.

## [0.43.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.42.1...supacloud-js-v0.43.0) (2026-10-15)


### Features

* **cli:** generate typed paginated review queries ([#1951](https://github.com/vibeunion/supacloud/issues/1951)) ([50e841e](https://github.com/vibeunion/supacloud/commit/50e841ee06e0ea54a52632bd570c2c51fd5cb381))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.42.0...supacloud-js-v0.42.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.41.2...supacloud-js-v0.42.0) (2026-10-14)


### Features

* **workflows:** add host-neutral workflow dispatcher ([#1889](https://github.com/vibeunion/supacloud/issues/1889)) ([9fd3184](https://github.com/vibeunion/supacloud/commit/9fd31849cd3dceacb9a4cbc8fa82866512a12ccb))

## [0.41.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.41.1...supacloud-js-v0.41.2) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.41.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.41.0...supacloud-js-v0.41.1) (2026-10-08)


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.40.0...supacloud-js-v0.41.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))


### Bug Fixes

* **worker:** ship reviewed PGMQ job controls and concurrency repairs ([#1689](https://github.com/vibeunion/supacloud/issues/1689)) ([e283915](https://github.com/vibeunion/supacloud/commit/e283915e66e119b75ad1b909e18816270b5d01e3))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.39.1...supacloud-js-v0.40.0) (2026-10-05)


### Features

* **compiler,query,supacloud-js:** procedure façade, supabase-js compatibility, and @supacloud/query adapter ([#1653](https://github.com/vibeunion/supacloud/issues/1653)) ([8ed8d1a](https://github.com/vibeunion/supacloud/commit/8ed8d1ad594ab981e6d03333ad35248608467992))

## [0.39.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.39.0...supacloud-js-v0.39.1) (2026-10-05)


### Bug Fixes

* **supacloud-js:** harden procedure execution contracts ([#1643](https://github.com/vibeunion/supacloud/issues/1643)) ([cb20731](https://github.com/vibeunion/supacloud/commit/cb20731961525ee02e8d46467bf45e9b3dbd9147))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.38.0...supacloud-js-v0.39.0) (2026-10-05)


### Features

* **supacloud-js:** add typed procedure facade and unified errors ([#1639](https://github.com/vibeunion/supacloud/issues/1639)) ([fef05e9](https://github.com/vibeunion/supacloud/commit/fef05e98ee1044e1f449bad52d18104d28e17cb4))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.37.0...supacloud-js-v0.38.0) (2026-10-04)


### Features

* **supacloud-js:** add framework-neutral TanStack Query adapter ([#1637](https://github.com/vibeunion/supacloud/issues/1637)) ([071b28c](https://github.com/vibeunion/supacloud/commit/071b28c5ce992834f46a0608d68475eb295c5c3e))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.36.1...supacloud-js-v0.37.0) (2026-10-04)


### Features

* add Supabase-compatible procedure client transport ([#1634](https://github.com/vibeunion/supacloud/issues/1634)) ([661351a](https://github.com/vibeunion/supacloud/commit/661351ae507877a463a5aab1bd49a27c9bd77cfa))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.36.0...supacloud-js-v0.36.1) (2026-10-03)


### Bug Fixes

* **compiler:** compose generated clients with frontend SDK auth ([#1603](https://github.com/vibeunion/supacloud/issues/1603)) ([7b14968](https://github.com/vibeunion/supacloud/commit/7b1496828a9ade663f2a3d4572252af966296763))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.35.0...supacloud-js-v0.36.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* **js:** @supacloud/js explicitly declares Node >=22.12.0. Synchronous require compatibility uses Node's ESM loader and does not promise older Node, classic CJS-only tooling or React Native/Hermes compatibility. Existing ESM specifiers and synchronous factory/Promise-based network APIs are unchanged.

### Features

* **js:** publish SDK and Contracts as dual MJS and CJS ([#1585](https://github.com/vibeunion/supacloud/issues/1585)) ([6183f3e](https://github.com/vibeunion/supacloud/commit/6183f3e7e985f1fb06a6b31aaf2bab125bb1b34d))
* **js:** support modern CommonJS callers with a single ESM SDK ([#1584](https://github.com/vibeunion/supacloud/issues/1584)) ([cfb6f20](https://github.com/vibeunion/supacloud/commit/cfb6f20d77a1befa6e62ea90a591d373c1677307))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.34.1...supacloud-js-v0.35.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.34.0...supacloud-js-v0.34.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.33.0...supacloud-js-v0.34.0) (2026-09-24)


### Features

* **supacloud-js:** expose browser contracts for svadmin integration ([#1428](https://github.com/vibeunion/supacloud/issues/1428)) ([4e97880](https://github.com/vibeunion/supacloud/commit/4e97880f5a82164a26326f0c48701401c964a41e))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.32.0...supacloud-js-v0.33.0) (2026-09-23)


### Features

* expose application task links for background execution ([#1406](https://github.com/vibeunion/supacloud/issues/1406)) ([24995b1](https://github.com/vibeunion/supacloud/commit/24995b169cfe81888bb187c8f2e6f0775e816d62))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.31.0...supacloud-js-v0.32.0) (2026-09-19)


### Features

* **tasks:** durable output replay, attempt fencing and quotas without gRPC ([#1356](https://github.com/vibeunion/supacloud/issues/1356)) ([6866b80](https://github.com/vibeunion/supacloud/commit/6866b808e99910ffe145788eb22f43bcf21b008e))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.30.0...supacloud-js-v0.31.0) (2026-09-16)


### Features

* **worker:** add tenant-scoped pgflow runtime and shared PG18 installation ([#1329](https://github.com/vibeunion/supacloud/issues/1329)) ([5149870](https://github.com/vibeunion/supacloud/commit/51498703d15b2f3a6e4ec72e01177013b31a3068))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.29.0...supacloud-js-v0.30.0) (2026-09-14)


### Features

* **supacloud-js:** add durable workflow, command, artifact, and queue RPC client ([#1290](https://github.com/vibeunion/supacloud/issues/1290)) ([0183c74](https://github.com/vibeunion/supacloud/commit/0183c7441988902fcad98b25bd80b8cb15d254de))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.28.0...supacloud-js-v0.29.0) (2026-09-13)


### Features

* **framework:** add OpenAPI generation and typed worker execution ([#1286](https://github.com/vibeunion/supacloud/issues/1286)) ([25dcffb](https://github.com/vibeunion/supacloud/commit/25dcffb9a7a33ee7205868c860126d3d2ef50ff4))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.27.1...supacloud-js-v0.28.0) (2026-09-12)


### Features

* adopt Pigsty Silo MinIO fork, expose environment/version APIs, and storage upload constraints ([#1279](https://github.com/vibeunion/supacloud/issues/1279)) ([e47b25b](https://github.com/vibeunion/supacloud/commit/e47b25bdc61935e901f0e98b7eb2a84dcf221e89))
* **sdk:** support capabilities probing and storage upload constraints in supacloud-js ([#1277](https://github.com/vibeunion/supacloud/issues/1277)) ([c4eda8a](https://github.com/vibeunion/supacloud/commit/c4eda8a105535c37da09bb03f19ddee616257c47))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.27.0...supacloud-js-v0.27.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.26.0...supacloud-js-v0.27.0) (2026-09-11)


### Features

* freeze authored type-safety merge gate ([25e07ea](https://github.com/vibeunion/supacloud/commit/25e07ea1de16cc01a24ed6f001b9bdc729b5ee5e))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.25.0...supacloud-js-v0.26.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.24.1...supacloud-js-v0.25.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.24.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.24.0...supacloud-js-v0.24.1) (2026-09-04)


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.23.3...supacloud-js-v0.24.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))

## [0.23.3](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.23.2...supacloud-js-v0.23.3) (2026-09-01)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1071](https://github.com/vibeunion/supacloud/issues/1071)) ([2e14fad](https://github.com/vibeunion/supacloud/commit/2e14fadef89c59336d71e237b961176e3611c55b))

## [0.23.2](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.23.1...supacloud-js-v0.23.2) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.23.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.23.0...supacloud-js-v0.23.1) (2026-08-23)


### Miscellaneous Chores

* **runtime:** upgrade Bun to 1.4.0 ([a1e4178](https://github.com/vibeunion/supacloud/commit/a1e4178c6a02127e4b71b0976d0f34a5a7940061))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.22.1...supacloud-js-v0.23.0) (2026-08-20)


### Features

* complete Lite application primitives and PowerSync profile ([#1017](https://github.com/vibeunion/supacloud/issues/1017)) ([134444f](https://github.com/vibeunion/supacloud/commit/134444f98d310f65bf376be1ef7bb92445701b6b))

## [0.22.1](https://github.com/vibeunion/supacloud/compare/supacloud-js-v0.22.0...supacloud-js-v0.22.1) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.22.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.21.2...supacloud-js-v0.22.0) (2026-08-15)


### Features

* add project-scoped durable workflows ([#901](https://github.com/zuohuadong/supacloud/issues/901)) ([af4fbc2](https://github.com/zuohuadong/supacloud/commit/af4fbc257f18431f1ba68854ac8bdde03ec3af96))

## [0.21.2](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.21.1...supacloud-js-v0.21.2) (2026-08-09)


### Miscellaneous Chores

* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))

## [0.21.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.21.0...supacloud-js-v0.21.1) (2026-08-02)


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))

## [0.21.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.20.1...supacloud-js-v0.21.0) (2026-07-28)


### Features

* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))

## [0.20.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.20.0...supacloud-js-v0.20.1) (2026-07-22)


### Bug Fixes

* **auth:** persist safe oauth authorization path ([bff2259](https://github.com/zuohuadong/supacloud/commit/bff2259475cd8036f5f602b81677d493d429aff2))
* **platform:** harden tenant provisioning and auth runtime config ([ef73fa7](https://github.com/zuohuadong/supacloud/commit/ef73fa7e0060cfe14330b98f318293d16808f533))

## [0.20.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.5...supacloud-js-v0.20.0) (2026-07-19)


### Features

* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))

## [0.19.5](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.4...supacloud-js-v0.19.5) (2026-07-18)


### Bug Fixes

* **web:** restore session redirect and SDK alignment ([975694f](https://github.com/zuohuadong/supacloud/commit/975694f962e9cd96e60e99b1dae76f53b728cd5f))

## [0.19.4](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.3...supacloud-js-v0.19.4) (2026-07-17)


### Bug Fixes

* **supacloud-js:** support SupAuth OAuth refresh ([#474](https://github.com/zuohuadong/supacloud/issues/474)) ([15dc978](https://github.com/zuohuadong/supacloud/commit/15dc97824bdbde845b1f9a000858cebe7446fec9))

## [0.19.3](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.2...supacloud-js-v0.19.3) (2026-07-17)


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-js ([a8da9f6](https://github.com/zuohuadong/supacloud/commit/a8da9f6569005cc5aee114ce749b78ade63b8bff))

## [0.19.2](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.1...supacloud-js-v0.19.2) (2026-07-15)


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## [0.19.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.19.0...supacloud-js-v0.19.1) (2026-07-11)


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-js ([#421](https://github.com/zuohuadong/supacloud/issues/421)) ([29fe864](https://github.com/zuohuadong/supacloud/commit/29fe864a1d7ec462dc8347f7b99c1012d6c00968))
* **deps-dev:** bump typescript in /packages/supacloud-js ([#412](https://github.com/zuohuadong/supacloud/issues/412)) ([b36ec40](https://github.com/zuohuadong/supacloud/commit/b36ec401efc7d13808c5b7630ee5b490b04753e9))

## [0.19.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.18.3...supacloud-js-v0.19.0) (2026-07-11)


### Features

* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))

## [0.18.3](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.18.2...supacloud-js-v0.18.3) (2026-06-03)


### Miscellaneous Chores

* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.18.2](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.18.1...supacloud-js-v0.18.2) (2026-05-29)


### Miscellaneous Chores

* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))

## [0.18.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.18.0...supacloud-js-v0.18.1) (2026-05-28)


### Documentation

* align gateway docs with caddy runtime ([bf1c24f](https://github.com/zuohuadong/supacloud/commit/bf1c24fc7faa7992c83152bbdae2eaeff23c471b))
* align gateway docs with caddy runtime ([8588ba4](https://github.com/zuohuadong/supacloud/commit/8588ba4151e26e8816a8a42c89daaecfb6285289))

## [0.18.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.17.0...supacloud-js-v0.18.0) (2026-05-26)


### Features

* PGMQ queue compatibility and postgres CI trigger ([#213](https://github.com/zuohuadong/supacloud/issues/213)) ([08ddac4](https://github.com/zuohuadong/supacloud/commit/08ddac4e0af75460734706ab4047874321d24f00))
* PGMQ queue compatibility, postgres CI path trigger, and SDK migration ([#214](https://github.com/zuohuadong/supacloud/issues/214)) ([418ef8d](https://github.com/zuohuadong/supacloud/commit/418ef8dcd40a1aa11b312796fdc32f3219d916a8))

## [0.17.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.16.1...supacloud-js-v0.17.0) (2026-05-25)


### Features

* **supacloud-js:** add supauth management helpers ([0234e43](https://github.com/zuohuadong/supacloud/commit/0234e43c9d46b5496107838355460ac4df5e62d9))

## [0.16.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.16.0...supacloud-js-v0.16.1) (2026-05-24)


### Bug Fixes

* add management-api.env to frontend systemd unit template ([93299eb](https://github.com/zuohuadong/supacloud/commit/93299eba1dbecd4c706054c29e2aa93015b5fba9))

## [0.16.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.15.1...supacloud-js-v0.16.0) (2026-05-24)


### Features

* wrap queue APIs in supacloud js ([5b29872](https://github.com/zuohuadong/supacloud/commit/5b298726e9d4950b9a97fe76ddba77705bea5039))

## [0.15.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.15.0...supacloud-js-v0.15.1) (2026-05-22)


### Bug Fixes

* propagate background idempotency keys ([1365f13](https://github.com/zuohuadong/supacloud/commit/1365f13b7e6f6811bb3fec5ded1aaf2a63c161b1))

## [0.15.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.14.0...supacloud-js-v0.15.0) (2026-05-16)


### Features

* add project OAuth/OIDC migration ([c89a890](https://github.com/zuohuadong/supacloud/commit/c89a890ec9d18bb64be7160f63ee5d6b432eb6c2))
* add queue client api ([0de46f7](https://github.com/zuohuadong/supacloud/commit/0de46f7d416999fad55c8f7a2e20d2e612678d35))
* **sdk:** add @supacloud/js task client ([7655c7a](https://github.com/zuohuadong/supacloud/commit/7655c7a93ac3c6f1f0be50dc67c2ea537f7f3ced))


### Bug Fixes

* avoid unsupported test resolves matcher ([84c34d0](https://github.com/zuohuadong/supacloud/commit/84c34d04e51d9cd6f0635f554e7d0a1d98913d7f))
* **ci:** normalize release changelog headings ([63f3f4d](https://github.com/zuohuadong/supacloud/commit/63f3f4d37c951f7493cada1cd09e37dfa7eb19ca))
* **ci:** use ascii release notes sections ([2fde822](https://github.com/zuohuadong/supacloud/commit/2fde8225e9a01077e09308c88dd982e81368c90e))
* harden realtime tasks and data-plane boundaries ([c830dc5](https://github.com/zuohuadong/supacloud/commit/c830dc5f9b7b1f7721412864765e6ae1f1dd4a01))
* **supacloud-js:** publish built dist artifacts ([1217aa4](https://github.com/zuohuadong/supacloud/commit/1217aa4333160ac1bddced9922fa6e376cf763da))
* **supacloud-js:** stop injecting async headers for background routes ([f1cef9d](https://github.com/zuohuadong/supacloud/commit/f1cef9dd195cb96566dce7e869f4c56a7d1073d5))


### Documentation

* refresh hardening and runtime notes ([2c81d08](https://github.com/zuohuadong/supacloud/commit/2c81d0815bed50c06be3fb0ed311ce09bc8c4b01))


### Miscellaneous Chores

* release main ([02165d4](https://github.com/zuohuadong/supacloud/commit/02165d4da828b6af2d684c456040bf65341f8f1e))
* release main ([a939bbb](https://github.com/zuohuadong/supacloud/commit/a939bbb36a1c5ba6e59fe13ff1e1f5ec8b276edb))
* release main ([9463c46](https://github.com/zuohuadong/supacloud/commit/9463c462daefe012c73764040283cbe431a018c2))
* release main ([becab2d](https://github.com/zuohuadong/supacloud/commit/becab2da625f1145a66cdb6c6a318748d72a0c72))
* release main ([4c02b71](https://github.com/zuohuadong/supacloud/commit/4c02b7122fc26d4a43cb45576621b94e9073addc))
* release main ([cf795eb](https://github.com/zuohuadong/supacloud/commit/cf795eb4acc0de5e947c23cafe22ab93fe06ed0d))
* release main ([58b455a](https://github.com/zuohuadong/supacloud/commit/58b455a45ffa22c638ec2c1aa59292096b0014cb))
* release main ([7180516](https://github.com/zuohuadong/supacloud/commit/71805164f96869842f27919373521d88f5a4a341))
* release main ([77cbf82](https://github.com/zuohuadong/supacloud/commit/77cbf824d2120f59af592ce44300f587c2657913))
* release main ([03a4bfa](https://github.com/zuohuadong/supacloud/commit/03a4bfa21a066aa0ce52b1c14e4cf5daa7f3057d))
* release main ([d2757c8](https://github.com/zuohuadong/supacloud/commit/d2757c800d0f8116bd484e307adf8390e2aba9da))
* release main ([eb82b4d](https://github.com/zuohuadong/supacloud/commit/eb82b4dc38dc4e00401a259030b007ce3d986272))
* release main ([83f80ad](https://github.com/zuohuadong/supacloud/commit/83f80ada342856e224a240bdbdad586dd1d42245))
* release main ([4edd3c2](https://github.com/zuohuadong/supacloud/commit/4edd3c24e15e9082e7c96bbe4b11b9f1ab7ed724))
* release main ([c041099](https://github.com/zuohuadong/supacloud/commit/c0410992c9f7d42704b2af40bd151ef17c0c8c1d))
* release main ([6c16df3](https://github.com/zuohuadong/supacloud/commit/6c16df3b2b133564563a029352486e3436b7259b))
* release main ([34e53e4](https://github.com/zuohuadong/supacloud/commit/34e53e408e15779759d33eaf8e91b9753eec5b1f))
* release main ([f533d2c](https://github.com/zuohuadong/supacloud/commit/f533d2cb3b93e5143c8066f671d7413ab97fedae))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([3c98a4c](https://github.com/zuohuadong/supacloud/commit/3c98a4c9353f5d53ad1517e4e56a779cece4aded))
* release main ([#114](https://github.com/zuohuadong/supacloud/issues/114)) ([02b89e6](https://github.com/zuohuadong/supacloud/commit/02b89e6d9d1ff7ac85148342415d3f6ae9277fd8))
* **ts:** finish TypeScript 6 typecheck migration ([1226a03](https://github.com/zuohuadong/supacloud/commit/1226a03dc40909a2e5dc7e2fb90a3aee4daad855))

## [0.14.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.13.0...supacloud-js-v0.14.0) (2026-05-15)


### Features

* add project OAuth/OIDC migration ([0315760](https://github.com/zuohuadong/supacloud/commit/0315760c7864b17dd0433a0f9b918be8a64931cd))
* add queue client api ([b07be9c](https://github.com/zuohuadong/supacloud/commit/b07be9cf0b8f74d8fa3291ee7b563da88a6f46f7))
* **sdk:** add @supacloud/js task client ([9bce0a1](https://github.com/zuohuadong/supacloud/commit/9bce0a1b3ce2bcc6c6f5e9805096884088d9f799))


### Bug Fixes

* avoid unsupported test resolves matcher ([811a4ef](https://github.com/zuohuadong/supacloud/commit/811a4ef42323f364028aa19d1e9d9c06519d12e7))
* **ci:** normalize release changelog headings ([a446d69](https://github.com/zuohuadong/supacloud/commit/a446d692c12257753da8603617c3313982a56f87))
* **ci:** use ascii release notes sections ([fc1e24c](https://github.com/zuohuadong/supacloud/commit/fc1e24cc6e549da308a9d312b918eefbc1e9b418))
* harden realtime tasks and data-plane boundaries ([f396257](https://github.com/zuohuadong/supacloud/commit/f396257e4c442d7cfb581824b15080bf6dfe64bf))
* **supacloud-js:** publish built dist artifacts ([58cee43](https://github.com/zuohuadong/supacloud/commit/58cee434b0882a588a7b0462e76edcba37426d55))
* **supacloud-js:** stop injecting async headers for background routes ([258c760](https://github.com/zuohuadong/supacloud/commit/258c760723878f292f09686416289c057f50a766))


### Documentation

* refresh hardening and runtime notes ([5d4a995](https://github.com/zuohuadong/supacloud/commit/5d4a995fa196b706fbb7f09b154cd3026ee7357f))


### Miscellaneous Chores

* release main ([b5fb260](https://github.com/zuohuadong/supacloud/commit/b5fb2606814d00ea1f822a5f907dbd403d2a4185))
* release main ([9fbd756](https://github.com/zuohuadong/supacloud/commit/9fbd756acec93ead2fe6bddb274b3a1368f0a1a3))
* release main ([649c715](https://github.com/zuohuadong/supacloud/commit/649c715c223c57fb6b609c5300576bbc5eb7df45))
* release main ([82d0642](https://github.com/zuohuadong/supacloud/commit/82d0642f5f069d18677419459b0dae5d7a17c7f8))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([83229a7](https://github.com/zuohuadong/supacloud/commit/83229a71488b1de5f33105ab53f3be31bdefb4d9))
* release main ([e9101e0](https://github.com/zuohuadong/supacloud/commit/e9101e0120f7ccb84ac7584051c7f556bbdf84a6))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([d04482e](https://github.com/zuohuadong/supacloud/commit/d04482e175f5217f5463a6fad9c6b3a76eea4c8d))
* release main ([96de653](https://github.com/zuohuadong/supacloud/commit/96de653b31ee198f04943c7050b6083f8d64e7a8))
* release main ([16b3a45](https://github.com/zuohuadong/supacloud/commit/16b3a452b95c8d432cd05eb0e8ed0eea47583882))
* release main ([703cca4](https://github.com/zuohuadong/supacloud/commit/703cca486a15808b9c5666216d6ff41c4a4f0641))
* release main ([97d3e7b](https://github.com/zuohuadong/supacloud/commit/97d3e7b673c61a6925743754887581e1fb53bdac))
* release main ([c1fb3b8](https://github.com/zuohuadong/supacloud/commit/c1fb3b8757cb80d86b8bde559458f0f5693b0f19))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([157ecf4](https://github.com/zuohuadong/supacloud/commit/157ecf4c1475c23e46166ccd46b6df6b5b013e73))
* **ts:** finish TypeScript 6 typecheck migration ([b34fa1a](https://github.com/zuohuadong/supacloud/commit/b34fa1aa93dff56a1a9347c33f9691098cb708f5))

## [0.13.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.12.2...supacloud-js-v0.13.0) (2026-05-15)


### Features

* add project OAuth/OIDC migration ([0315760](https://github.com/zuohuadong/supacloud/commit/0315760c7864b17dd0433a0f9b918be8a64931cd))
* add queue client api ([b07be9c](https://github.com/zuohuadong/supacloud/commit/b07be9cf0b8f74d8fa3291ee7b563da88a6f46f7))
* **sdk:** add @supacloud/js task client ([9bce0a1](https://github.com/zuohuadong/supacloud/commit/9bce0a1b3ce2bcc6c6f5e9805096884088d9f799))


### Bug Fixes

* avoid unsupported test resolves matcher ([811a4ef](https://github.com/zuohuadong/supacloud/commit/811a4ef42323f364028aa19d1e9d9c06519d12e7))
* harden realtime tasks and data-plane boundaries ([f396257](https://github.com/zuohuadong/supacloud/commit/f396257e4c442d7cfb581824b15080bf6dfe64bf))
* **supacloud-js:** publish built dist artifacts ([58cee43](https://github.com/zuohuadong/supacloud/commit/58cee434b0882a588a7b0462e76edcba37426d55))
* **supacloud-js:** stop injecting async headers for background routes ([258c760](https://github.com/zuohuadong/supacloud/commit/258c760723878f292f09686416289c057f50a766))


### Documentation

* refresh hardening and runtime notes ([5d4a995](https://github.com/zuohuadong/supacloud/commit/5d4a995fa196b706fbb7f09b154cd3026ee7357f))


### Miscellaneous Chores

* release main ([b5fb260](https://github.com/zuohuadong/supacloud/commit/b5fb2606814d00ea1f822a5f907dbd403d2a4185))
* release main ([9fbd756](https://github.com/zuohuadong/supacloud/commit/9fbd756acec93ead2fe6bddb274b3a1368f0a1a3))
* release main ([649c715](https://github.com/zuohuadong/supacloud/commit/649c715c223c57fb6b609c5300576bbc5eb7df45))
* release main ([82d0642](https://github.com/zuohuadong/supacloud/commit/82d0642f5f069d18677419459b0dae5d7a17c7f8))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([83229a7](https://github.com/zuohuadong/supacloud/commit/83229a71488b1de5f33105ab53f3be31bdefb4d9))
* release main ([e9101e0](https://github.com/zuohuadong/supacloud/commit/e9101e0120f7ccb84ac7584051c7f556bbdf84a6))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([d04482e](https://github.com/zuohuadong/supacloud/commit/d04482e175f5217f5463a6fad9c6b3a76eea4c8d))
* release main ([96de653](https://github.com/zuohuadong/supacloud/commit/96de653b31ee198f04943c7050b6083f8d64e7a8))
* release main ([16b3a45](https://github.com/zuohuadong/supacloud/commit/16b3a452b95c8d432cd05eb0e8ed0eea47583882))
* release main ([703cca4](https://github.com/zuohuadong/supacloud/commit/703cca486a15808b9c5666216d6ff41c4a4f0641))
* release main ([97d3e7b](https://github.com/zuohuadong/supacloud/commit/97d3e7b673c61a6925743754887581e1fb53bdac))
* release main ([c1fb3b8](https://github.com/zuohuadong/supacloud/commit/c1fb3b8757cb80d86b8bde559458f0f5693b0f19))
* **ts:** finish TypeScript 6 typecheck migration ([b34fa1a](https://github.com/zuohuadong/supacloud/commit/b34fa1aa93dff56a1a9347c33f9691098cb708f5))

## [0.12.2](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.12.1...supacloud-js-v0.12.2) (2026-05-11)


### Documentation

* refresh hardening and runtime notes ([d5eba46](https://github.com/zuohuadong/supacloud/commit/d5eba460190d41ec1c938441fa28e62aac19be03))

## [0.12.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.12.0...supacloud-js-v0.12.1) (2026-04-27)


### Bug Fixes

* avoid unsupported test resolves matcher ([ddb21ca](https://github.com/zuohuadong/supacloud/commit/ddb21ca65ea1fc18a0ec198ae1eceb04812ae027))

## [0.12.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.11.4...supacloud-js-v0.12.0) (2026-04-27)


### Features

* add queue client api ([1463b8d](https://github.com/zuohuadong/supacloud/commit/1463b8db899c0762e680b3ed1894dfbd5e1463df))

## [0.11.4](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.11.3...supacloud-js-v0.11.4) (2026-04-24)


### Bug Fixes

* harden realtime tasks and data-plane boundaries ([f6bdfd1](https://github.com/zuohuadong/supacloud/commit/f6bdfd1b92d501507e27ad6ed73ecd3b46cc3e97))

## [0.11.3](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.11.2...supacloud-js-v0.11.3) (2026-04-19)


### Miscellaneous Chores

* release main ([239aea7](https://github.com/zuohuadong/supacloud/commit/239aea7e22bae05cc3c7840bc6c0fd7b322a8862))
* release main ([8d020be](https://github.com/zuohuadong/supacloud/commit/8d020be4e8d374f0cf0498a97e4beb6a88e57fb0))

## [0.11.2](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.11.1...supacloud-js-v0.11.2) (2026-04-19)


### Bug Fixes

* **supacloud-js:** publish built dist artifacts ([8f36534](https://github.com/zuohuadong/supacloud/commit/8f365342e7c8bffcf45f69445474a62bc81fb042))

## [0.11.1](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.11.0...supacloud-js-v0.11.1) (2026-04-19)


### Bug Fixes

* **supacloud-js:** stop injecting async headers for background routes ([00e5eb7](https://github.com/zuohuadong/supacloud/commit/00e5eb7a4d692e9a1d9e81d3f1451177242417f7))

## [0.11.0](https://github.com/zuohuadong/supacloud/compare/supacloud-js-v0.10.0...supacloud-js-v0.11.0) (2026-04-19)


### Features

* **sdk:** add @supacloud/js task client ([5851207](https://github.com/zuohuadong/supacloud/commit/58512079e50b540489931021c5d1f6012a0a58d9))


### Miscellaneous Chores

* **ts:** finish TypeScript 6 typecheck migration ([5e2ae90](https://github.com/zuohuadong/supacloud/commit/5e2ae9024cf356eb6892402a62bf4036b8ad00dc))

## Changelog

All notable changes to `@supacloud/js` will be documented in this file.
