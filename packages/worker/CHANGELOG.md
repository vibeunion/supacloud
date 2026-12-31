# Changelog

## [0.9.0](https://github.com/vibeunion/supacloud/compare/worker-v0.8.0...worker-v0.9.0) (2026-12-31)


### Features

* **cluster:** implement Wave 15 region-aware PGMQ & Edge Worker affinity scheduling ([#3682](https://github.com/vibeunion/supacloud/issues/3682)) ([a06c458](https://github.com/vibeunion/supacloud/commit/a06c45873d3953645d49389e3d55e5622f6a1655))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/worker-v0.7.1...worker-v0.8.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))

## [0.7.1](https://github.com/vibeunion/supacloud/compare/worker-v0.7.0...worker-v0.7.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/worker-v0.6.0...worker-v0.7.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/worker-v0.5.0...worker-v0.6.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/worker-v0.4.0...worker-v0.5.0) (2026-12-21)


### Features

* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/worker-v0.3.0...worker-v0.4.0) (2026-12-20)


### Features

* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-wave5:** storage security, notification batch, RRF fusion and OpenXML template kernels ([#3287](https://github.com/vibeunion/supacloud/issues/3287)) ([813d114](https://github.com/vibeunion/supacloud/commit/813d1145704825a5c4c83da5c499ba098879d828))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/worker-v0.2.0...worker-v0.3.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/worker-v0.1.0...worker-v0.2.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **edge-runtime:** Edge functions that rely on `Deno.serve()`, `Deno.env`, `Deno.readTextFile()` or `import "https://deno.land/std/..."` no longer run. Author them as a default-exported handler and use `ctx.env`/`process.env`, Bun/Node APIs and npm specifiers instead. Stored function configs and version metadata that still carry `import_map` keep loading; the key is ignored.

### Features

* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* migrate image service to Rust gateway and add platform services suite ([#2996](https://github.com/vibeunion/supacloud/issues/2996)) ([8c20f7a](https://github.com/vibeunion/supacloud/commit/8c20f7afb3ea786ff081e094e9f02aa1c2a2522f))
* **office:** add Rust supacloud-pdf-helper and extend OpenXML sanitize/extract/export-xlsx ([#3008](https://github.com/vibeunion/supacloud/issues/3008)) ([2dff42c](https://github.com/vibeunion/supacloud/commit/2dff42c14e8d4b387b7b8d581f2a31a31c6ff563))
* **office:** expose @supacloud/js/office, OpenXML images/docxCells/validate, and office-converter release ([#3007](https://github.com/vibeunion/supacloud/issues/3007)) ([d6eb0da](https://github.com/vibeunion/supacloud/commit/d6eb0da460a98f00fd1879c47c405319121a08d2))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))
* **worker:** add optional legacy office conversion ([#2870](https://github.com/vibeunion/supacloud/issues/2870)) ([aaea257](https://github.com/vibeunion/supacloud/commit/aaea257ed03fdd028889073651c26a2241b992af))


### Bug Fixes

* **release:** publish approval and worker packages to npm ([#3188](https://github.com/vibeunion/supacloud/issues/3188)) ([5bc37fa](https://github.com/vibeunion/supacloud/commit/5bc37fa64d6f1080f40cddbdb5b2d584112ebb67))


### Elegance & Refactoring

* **edge-runtime:** remove the Deno compatibility layer ([#2699](https://github.com/vibeunion/supacloud/issues/2699)) ([7db92d5](https://github.com/vibeunion/supacloud/commit/7db92d5dd630b644f8480674f46098616ca93f89))
* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))
* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))
