# Changelog

## [0.6.0](https://github.com/vibeunion/supacloud/compare/approval-v0.5.1...approval-v0.6.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))

## [0.5.1](https://github.com/vibeunion/supacloud/compare/approval-v0.5.0...approval-v0.5.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/approval-v0.4.0...approval-v0.5.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/approval-v0.3.1...approval-v0.4.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/approval-v0.3.0...approval-v0.3.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/approval-v0.2.1...approval-v0.3.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.2.1](https://github.com/vibeunion/supacloud/compare/approval-v0.2.0...approval-v0.2.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/approval-v0.1.0...approval-v0.2.0) (2026-12-17)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))
* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))
* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))


### Bug Fixes

* **management-api:** decode legacy JSON-string egress policies and guard jsonb param bindings ([#3071](https://github.com/vibeunion/supacloud/issues/3071)) ([edd1ed5](https://github.com/vibeunion/supacloud/commit/edd1ed5b2c774b6851cb72707c5288c777af4ac6))
* **release:** publish approval and worker packages to npm ([#3188](https://github.com/vibeunion/supacloud/issues/3188)) ([5bc37fa](https://github.com/vibeunion/supacloud/commit/5bc37fa64d6f1080f40cddbdb5b2d584112ebb67))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))
* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))
* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))
