# Changelog

## [0.21.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.20.0...contracts-v0.21.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.19.1...contracts-v0.20.0) (2026-12-26)


### Features

* **compiler,host,sdk:** enforce 21 .aot.ts exports, host production startup gate, release-evidence zero-eval, and doctor --production ([#3582](https://github.com/vibeunion/supacloud/issues/3582)) ([b7213f6](https://github.com/vibeunion/supacloud/commit/b7213f671dec662e4cf13ee8531b0f6e63ea52ce))
* **compiler,opsd,packages:** tiered Stage-2 AOT derivation and end-to-end .aot.ts type preservation ([#3571](https://github.com/vibeunion/supacloud/issues/3571)) ([e3b2fa7](https://github.com/vibeunion/supacloud/commit/e3b2fa7ca6dbbeee0d03adbb9a8ade61c03a536c))


### Bug Fixes

* **compiler,opsd,packages:** preserve .aot.ts types and resolve PR [#3571](https://github.com/vibeunion/supacloud/issues/3571) review findings ([#3572](https://github.com/vibeunion/supacloud/issues/3572)) ([fc1863a](https://github.com/vibeunion/supacloud/commit/fc1863ac3412e2ec541b3fa43b328d1bcc1c4edb))

## [0.19.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.19.0...contracts-v0.19.1) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.18.2...contracts-v0.19.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.18.2](https://github.com/vibeunion/supacloud/compare/contracts-v0.18.1...contracts-v0.18.2) (2026-12-21)


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.18.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.18.0...contracts-v0.18.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.17.2...contracts-v0.18.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.17.2](https://github.com/vibeunion/supacloud/compare/contracts-v0.17.1...contracts-v0.17.2) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.17.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.17.0...contracts-v0.17.1) (2026-12-09)


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.16.3...contracts-v0.17.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.16.3](https://github.com/vibeunion/supacloud/compare/contracts-v0.16.2...contracts-v0.16.3) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.16.2](https://github.com/vibeunion/supacloud/compare/contracts-v0.16.1...contracts-v0.16.2) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.16.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.16.0...contracts-v0.16.1) (2026-11-09)


### Bug Fixes

* **db:** preserve JSON contracts and add governed function calls ([#2497](https://github.com/vibeunion/supacloud/issues/2497)) ([5800626](https://github.com/vibeunion/supacloud/commit/580062627732b81ab1f35d1faaefbc24eabda057))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.15.2...contracts-v0.16.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))

### Features

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.15.2](https://github.com/vibeunion/supacloud/compare/contracts-v0.15.1...contracts-v0.15.2) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))

## [0.15.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.15.0...contracts-v0.15.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.14.0...contracts-v0.15.0) (2026-10-21)


### Features

* **contracts:** bind receipt decoding to request identity ([#2214](https://github.com/vibeunion/supacloud/issues/2214)) ([dbd8313](https://github.com/vibeunion/supacloud/commit/dbd83132eda46ea1cc8d05424409fb17a56e43d0))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.13.0...contracts-v0.14.0) (2026-10-20)


### Features

* **cli:** generate feature slice client adapter ([b7ae753](https://github.com/vibeunion/supacloud/commit/b7ae753e7b9e6053cec5d2a8057c7b64754dfa01))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.12.0...contracts-v0.13.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.5...contracts-v0.12.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.11.5](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.4...contracts-v0.11.5) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.11.4](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.3...contracts-v0.11.4) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.11.3](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.2...contracts-v0.11.3) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.11.2](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.1...contracts-v0.11.2) (2026-10-17)


### Bug Fixes

* preserve branded CommandError identity across package copies while rejecting lookalikes and hostile proxies ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.11.0...contracts-v0.11.1) (2026-10-16)


### Bug Fixes

* **contracts:** isolate persisted command identity from callbacks ([#1978](https://github.com/vibeunion/supacloud/issues/1978)) ([8b408fd](https://github.com/vibeunion/supacloud/commit/8b408fdb79e2c77c3e8c618e5d5d00fe12623285))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.10.0...contracts-v0.11.0) (2026-10-15)


### Features

* **contracts:** add read-only pending command recovery ([#1968](https://github.com/vibeunion/supacloud/issues/1968)) ([f2e244c](https://github.com/vibeunion/supacloud/commit/f2e244cef6e4218827a92877732179ffbc23f3a6))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.9.0...contracts-v0.10.0) (2026-10-15)


### Features

* **contracts:** compose persisted pending command recovery ([#1957](https://github.com/vibeunion/supacloud/issues/1957)) ([0947e2f](https://github.com/vibeunion/supacloud/commit/0947e2f2650d96e452d3fa2cd5ab5ff619b88778))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.8.1...contracts-v0.9.0) (2026-10-14)


### Features

* **stability:** add Example delivery and acceptance governance ([#1915](https://github.com/vibeunion/supacloud/issues/1915)) ([f70b607](https://github.com/vibeunion/supacloud/commit/f70b6079234d849d5059dd5a879d22b895022987))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.8.0...contracts-v0.8.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.7.0...contracts-v0.8.0) (2026-10-02)


### Features

* **js:** publish SDK and Contracts as dual MJS and CJS ([#1585](https://github.com/vibeunion/supacloud/issues/1585)) ([6183f3e](https://github.com/vibeunion/supacloud/commit/6183f3e7e985f1fb06a6b31aaf2bab125bb1b34d))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.6.0...contracts-v0.7.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.5.1...contracts-v0.6.0) (2026-09-28)


### Features

* **commands:** persist definitive external rejections ([#1496](https://github.com/vibeunion/supacloud/issues/1496)) ([5c1b816](https://github.com/vibeunion/supacloud/commit/5c1b816e138b7d0415224076621a937142965ea3))

## [0.5.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.5.0...contracts-v0.5.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.4.0...contracts-v0.5.0) (2026-09-22)


### Features

* **contracts:** add validated identity, app error and recovery contracts ([#1366](https://github.com/vibeunion/supacloud/issues/1366)) ([2811d97](https://github.com/vibeunion/supacloud/commit/2811d9711431fd5e9b495c67728441883908af4f))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.3.1...contracts-v0.4.0) (2026-09-15)


### Features

* **elysia:** add read-only command preview ([#1302](https://github.com/vibeunion/supacloud/issues/1302)) ([995bcd4](https://github.com/vibeunion/supacloud/commit/995bcd43ac3639465eab476deefadd0f37867427))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/contracts-v0.3.0...contracts-v0.3.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.2.0...contracts-v0.3.0) (2026-09-11)


### Features

* freeze authored type-safety merge gate ([25e07ea](https://github.com/vibeunion/supacloud/commit/25e07ea1de16cc01a24ed6f001b9bdc729b5ee5e))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/contracts-v0.1.0...contracts-v0.2.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))
