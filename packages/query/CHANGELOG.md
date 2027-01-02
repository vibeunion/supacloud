# Changelog

## [0.14.0](https://github.com/vibeunion/supacloud/compare/query-v0.13.0...query-v0.14.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/query-v0.12.1...query-v0.13.0) (2026-12-31)


### Features

* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/query-v0.12.0...query-v0.12.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/query-v0.11.1...query-v0.12.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/query-v0.11.0...query-v0.11.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/query-v0.10.0...query-v0.11.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/query-v0.9.2...query-v0.10.0) (2026-12-19)


### Features

* **app,query,app-svelte:** add read-cache singleflight SWR and zero-provider Svelte query primitives ([#3255](https://github.com/vibeunion/supacloud/issues/3255)) ([a571adc](https://github.com/vibeunion/supacloud/commit/a571adcb03da54f8af8de39cb0269e5a16e84714))

## [0.9.2](https://github.com/vibeunion/supacloud/compare/query-v0.9.1...query-v0.9.2) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.9.1](https://github.com/vibeunion/supacloud/compare/query-v0.9.0...query-v0.9.1) (2026-12-16)


### Bug Fixes

* **cli:** make generated starters pass their own TypeScript 7 typecheck ([#3156](https://github.com/vibeunion/supacloud/issues/3156)) ([5bf3bd2](https://github.com/vibeunion/supacloud/commit/5bf3bd223ab1ca8a1422fb7d44674665014cf951))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/query-v0.8.1...query-v0.9.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/query-v0.8.0...query-v0.8.1) (2026-12-09)


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/query-v0.7.0...query-v0.8.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/query-v0.6.1...query-v0.7.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/query-v0.6.0...query-v0.6.1) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/query-v0.5.3...query-v0.6.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))

### Features

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.5.3](https://github.com/vibeunion/supacloud/compare/query-v0.5.2...query-v0.5.3) (2026-11-03)


### Miscellaneous Chores

* **esm:** drop legacy node 22 compatibility and optimize acceptance timeouts ([#2419](https://github.com/vibeunion/supacloud/issues/2419)) ([f786c78](https://github.com/vibeunion/supacloud/commit/f786c7885e3801571b0bbc0c389c488773385545))

## [0.5.2](https://github.com/vibeunion/supacloud/compare/query-v0.5.1...query-v0.5.2) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))

## [0.5.1](https://github.com/vibeunion/supacloud/compare/query-v0.5.0...query-v0.5.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/query-v0.4.0...query-v0.5.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/query-v0.3.4...query-v0.4.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.3.4](https://github.com/vibeunion/supacloud/compare/query-v0.3.3...query-v0.3.4) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.3.3](https://github.com/vibeunion/supacloud/compare/query-v0.3.2...query-v0.3.3) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.3.2](https://github.com/vibeunion/supacloud/compare/query-v0.3.1...query-v0.3.2) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/query-v0.3.0...query-v0.3.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/query-v0.2.1...query-v0.3.0) (2026-10-14)


### Features

* **query:** add contract-safe imperative reads ([#1905](https://github.com/vibeunion/supacloud/issues/1905)) ([de54ce3](https://github.com/vibeunion/supacloud/commit/de54ce3e419d28d5fdc4859ea4ab3ee9ae652f5f))

## [0.2.1](https://github.com/vibeunion/supacloud/compare/query-v0.2.0...query-v0.2.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/query-v0.1.0...query-v0.2.0) (2026-10-05)


### Features

* **compiler,query,supacloud-js:** procedure façade, supabase-js compatibility, and @supacloud/query adapter ([#1653](https://github.com/vibeunion/supacloud/issues/1653)) ([8ed8d1a](https://github.com/vibeunion/supacloud/commit/8ed8d1ad594ab981e6d03333ad35248608467992))

## 0.1.0

- Add typed TanStack Query adapters for generated SupaCloud procedure clients.
