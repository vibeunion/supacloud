# Changelog

## [0.21.0](https://github.com/vibeunion/supacloud/compare/commands-v0.20.2...commands-v0.21.0) (2026-12-26)


### Features

* **compiler,host,sdk:** enforce 21 .aot.ts exports, host production startup gate, release-evidence zero-eval, and doctor --production ([#3582](https://github.com/vibeunion/supacloud/issues/3582)) ([b7213f6](https://github.com/vibeunion/supacloud/commit/b7213f671dec662e4cf13ee8531b0f6e63ea52ce))
* **compiler,opsd,packages:** tiered Stage-2 AOT derivation and end-to-end .aot.ts type preservation ([#3571](https://github.com/vibeunion/supacloud/issues/3571)) ([e3b2fa7](https://github.com/vibeunion/supacloud/commit/e3b2fa7ca6dbbeee0d03adbb9a8ade61c03a536c))


### Bug Fixes

* **compiler,opsd,packages:** preserve .aot.ts types and resolve PR [#3571](https://github.com/vibeunion/supacloud/issues/3571) review findings ([#3572](https://github.com/vibeunion/supacloud/issues/3572)) ([fc1863a](https://github.com/vibeunion/supacloud/commit/fc1863ac3412e2ec541b3fa43b328d1bcc1c4edb))

## [0.20.2](https://github.com/vibeunion/supacloud/compare/commands-v0.20.1...commands-v0.20.2) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.20.1](https://github.com/vibeunion/supacloud/compare/commands-v0.20.0...commands-v0.20.1) (2026-12-24)


### Bug Fixes

* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/commands-v0.19.2...commands-v0.20.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.19.2](https://github.com/vibeunion/supacloud/compare/commands-v0.19.1...commands-v0.19.2) (2026-12-21)


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.19.1](https://github.com/vibeunion/supacloud/compare/commands-v0.19.0...commands-v0.19.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/commands-v0.18.0...commands-v0.19.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/commands-v0.17.1...commands-v0.18.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252))

### Bug Fixes

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252)) ([c8e45b5](https://github.com/vibeunion/supacloud/commit/c8e45b5e68560b84da4d16bf6bf15327958685f3))

## [0.17.1](https://github.com/vibeunion/supacloud/compare/commands-v0.17.0...commands-v0.17.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/commands-v0.16.0...commands-v0.17.0) (2026-12-09)


### Features

* **compiler,cli:** anti-spaghetti governance ratchet + vibecoding extended eval ([#3012](https://github.com/vibeunion/supacloud/issues/3012)) ([fb1e24c](https://github.com/vibeunion/supacloud/commit/fb1e24c1aec823d109e07067db62ece44a815794))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/commands-v0.15.0...commands-v0.16.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/commands-v0.14.0...commands-v0.15.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/commands-v0.13.0...commands-v0.14.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/commands-v0.12.1...commands-v0.13.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/commands-v0.12.0...commands-v0.12.1) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/commands-v0.11.2...commands-v0.12.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.11.2](https://github.com/vibeunion/supacloud/compare/commands-v0.11.1...commands-v0.11.2) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/commands-v0.11.0...commands-v0.11.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/commands-v0.10.0...commands-v0.11.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/commands-v0.9.7...commands-v0.10.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.9.7](https://github.com/vibeunion/supacloud/compare/commands-v0.9.6...commands-v0.9.7) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.9.6](https://github.com/vibeunion/supacloud/compare/commands-v0.9.5...commands-v0.9.6) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.9.5](https://github.com/vibeunion/supacloud/compare/commands-v0.9.4...commands-v0.9.5) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.9.4](https://github.com/vibeunion/supacloud/compare/commands-v0.9.3...commands-v0.9.4) (2026-10-17)


### Bug Fixes

* preserve known command failures across duplicate contracts package copies ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Dependencies

* align the published @supacloud/contracts dependency to 0.11.2.

## [0.9.3](https://github.com/vibeunion/supacloud/compare/commands-v0.9.2...commands-v0.9.3) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.9.2](https://github.com/vibeunion/supacloud/compare/commands-v0.9.1...commands-v0.9.2) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.9.1](https://github.com/vibeunion/supacloud/compare/commands-v0.9.0...commands-v0.9.1) (2026-10-05)


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/commands-v0.8.0...commands-v0.9.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/commands-v0.7.1...commands-v0.8.0) (2026-09-28)


### Features

* **commands:** persist definitive external rejections ([#1496](https://github.com/vibeunion/supacloud/issues/1496)) ([5c1b816](https://github.com/vibeunion/supacloud/commit/5c1b816e138b7d0415224076621a937142965ea3))

## [0.7.1](https://github.com/vibeunion/supacloud/compare/commands-v0.7.0...commands-v0.7.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/commands-v0.6.0...commands-v0.7.0) (2026-09-26)


### Features

* **framework:** add command composition and recovery observability ([#1432](https://github.com/vibeunion/supacloud/issues/1432)) ([456efcd](https://github.com/vibeunion/supacloud/commit/456efcd807deabeb3f3df6d718c47c427673b1f5))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/commands-v0.5.0...commands-v0.6.0) (2026-09-22)


### Features

* **commands:** adopt validated command references ([#1367](https://github.com/vibeunion/supacloud/issues/1367)) ([929b3ff](https://github.com/vibeunion/supacloud/commit/929b3ff79066957a8c7a85e57367723360621441))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/commands-v0.4.0...commands-v0.5.0) (2026-09-16)


### Features

* complete compile-time database architecture ([#1332](https://github.com/vibeunion/supacloud/issues/1332)) ([4a82b4b](https://github.com/vibeunion/supacloud/commit/4a82b4b89078ef371029c6d18b7c674086627a88))


### Documentation

* complete compile-time architecture usage guides ([#1333](https://github.com/vibeunion/supacloud/issues/1333)) ([3190178](https://github.com/vibeunion/supacloud/commit/319017810deb4d7c9911f1bd001ca898f9ea9982))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/commands-v0.3.1...commands-v0.4.0) (2026-09-15)


### Features

* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/commands-v0.3.0...commands-v0.3.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/commands-v0.2.0...commands-v0.3.0) (2026-09-11)


### Features

* freeze authored type-safety merge gate ([25e07ea](https://github.com/vibeunion/supacloud/commit/25e07ea1de16cc01a24ed6f001b9bdc729b5ee5e))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/commands-v0.1.0...commands-v0.2.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))
