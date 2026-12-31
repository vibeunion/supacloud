# Changelog

## [0.16.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.15.1...app-svelte-v0.16.0) (2026-12-31)


### Features

* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.15.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.15.0...app-svelte-v0.15.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.14.1...app-svelte-v0.15.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.14.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.14.0...app-svelte-v0.14.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.13.0...app-svelte-v0.14.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.12.0...app-svelte-v0.13.0) (2026-12-19)


### Features

* **app,query,app-svelte:** add read-cache singleflight SWR and zero-provider Svelte query primitives ([#3255](https://github.com/vibeunion/supacloud/issues/3255)) ([a571adc](https://github.com/vibeunion/supacloud/commit/a571adcb03da54f8af8de39cb0269e5a16e84714))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.11.0...app-svelte-v0.12.0) (2026-12-17)


### Features

* **authz:** add ReBAC v1.1 lifecycle triggers, group expansion, parent-domain RLS, and delegated access approval ([#3183](https://github.com/vibeunion/supacloud/issues/3183)) ([4ee511a](https://github.com/vibeunion/supacloud/commit/4ee511a96693cc1c40dcac9942e32dec3ac553b2))
* **authz:** add ReBAC v1.2 batch check, reverse subject lookup, direct TTL grants, and static invariant analysis ([#3186](https://github.com/vibeunion/supacloud/issues/3186)) ([e54a66b](https://github.com/vibeunion/supacloud/commit/e54a66b524710419995ce0308198b52fa59449a8))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.10.2...app-svelte-v0.11.0) (2026-12-16)


### Features

* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))


### Miscellaneous Chores

* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))

## [0.10.2](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.10.1...app-svelte-v0.10.2) (2026-12-09)


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.10.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.10.0...app-svelte-v0.10.1) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.9.0...app-svelte-v0.10.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))

### Features

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.8.2...app-svelte-v0.9.0) (2026-10-31)


### Features

* **web-console:** migrate applications page to svadmin ([#2320](https://github.com/vibeunion/supacloud/issues/2320)) ([b643a27](https://github.com/vibeunion/supacloud/commit/b643a279debe862c3feb71e4da10c7d65bdb8769))

## [0.8.2](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.8.1...app-svelte-v0.8.2) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.8.0...app-svelte-v0.8.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.7.0...app-svelte-v0.8.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.6.3...app-svelte-v0.7.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.6.3](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.6.2...app-svelte-v0.6.3) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.6.2](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.6.1...app-svelte-v0.6.2) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.6.0...app-svelte-v0.6.1) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.5.2...app-svelte-v0.6.0) (2026-10-17)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* **supacloud-js:** add framework-neutral TanStack Query adapter ([#1637](https://github.com/vibeunion/supacloud/issues/1637)) ([071b28c](https://github.com/vibeunion/supacloud/commit/071b28c5ce992834f46a0608d68475eb295c5c3e))


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))
* release main ([#1484](https://github.com/vibeunion/supacloud/issues/1484)) ([41b3e72](https://github.com/vibeunion/supacloud/commit/41b3e72d25dd8b1ea1d3dea5b75c90bdea9be797))
* release main ([#1561](https://github.com/vibeunion/supacloud/issues/1561)) ([3ee71e3](https://github.com/vibeunion/supacloud/commit/3ee71e301e7a5499780b45ec6c64e53698000029))
* release main ([#1638](https://github.com/vibeunion/supacloud/issues/1638)) ([1857d39](https://github.com/vibeunion/supacloud/commit/1857d39b2639e5ddf8f0a671b4167ba9c2f15c39))
* release main ([#1825](https://github.com/vibeunion/supacloud/issues/1825)) ([4819f95](https://github.com/vibeunion/supacloud/commit/4819f95ae7ce722b58f4858261c100c448c9975e))
* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))
* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.5.2](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.5.1...app-svelte-v0.5.2) (2026-10-17)


### Dependencies

* align the published @supacloud/contracts dependency to 0.11.2 for the shared command-error protocol.

## [0.5.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.5.0...app-svelte-v0.5.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.4.0...app-svelte-v0.5.0) (2026-10-04)


### Features

* **supacloud-js:** add framework-neutral TanStack Query adapter ([#1637](https://github.com/vibeunion/supacloud/issues/1637)) ([071b28c](https://github.com/vibeunion/supacloud/commit/071b28c5ce992834f46a0608d68475eb295c5c3e))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.3.2...app-svelte-v0.4.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.3.2](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.3.1...app-svelte-v0.3.2) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.3.0...app-svelte-v0.3.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.2.0...app-svelte-v0.3.0) (2026-09-11)


### Features

* freeze authored type-safety merge gate ([25e07ea](https://github.com/vibeunion/supacloud/commit/25e07ea1de16cc01a24ed6f001b9bdc729b5ee5e))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/app-svelte-v0.1.0...app-svelte-v0.2.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))
