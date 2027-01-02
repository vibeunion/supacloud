# Changelog

## [0.14.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.13.0...db-zenstack-v0.14.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.12.2...db-zenstack-v0.13.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.12.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.12.1...db-zenstack-v0.12.2) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.12.0...db-zenstack-v0.12.1) (2026-12-27)


### Elegance & Refactoring

* **db,compiler,scripts:** add zero-file-sink and canonical GUC ratchets and purge residual SC9009 JSDocs ([#3592](https://github.com/vibeunion/supacloud/issues/3592)) ([4b15de4](https://github.com/vibeunion/supacloud/commit/4b15de44a128ae2f2af148c4e6c8887ab59ce915))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.11.2...db-zenstack-v0.12.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.11.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.11.1...db-zenstack-v0.11.2) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.11.0...db-zenstack-v0.11.1) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.10.1...db-zenstack-v0.11.0) (2026-12-25)


### Features

* **db,compiler:** split @supacloud/db runtime/governance exports and enforce portability across all bundlers ([#3502](https://github.com/vibeunion/supacloud/issues/3502)) ([96f43bb](https://github.com/vibeunion/supacloud/commit/96f43bb0bf36b4f6f30129255c3fbea2a610be03))

## [0.10.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.10.0...db-zenstack-v0.10.1) (2026-12-24)


### Bug Fixes

* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.9.1...db-zenstack-v0.10.0) (2026-12-24)


### Features

* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))


### Miscellaneous Chores

* **deps:** align transitive hono lockfiles and benchmark version metadata ([#3418](https://github.com/vibeunion/supacloud/issues/3418)) ([f11b3af](https://github.com/vibeunion/supacloud/commit/f11b3af5b507a5c7e001bd5ba61e5f778c91b84b))

## [0.9.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.9.0...db-zenstack-v0.9.1) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.8.1...db-zenstack-v0.9.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.8.0...db-zenstack-v0.8.1) (2026-12-21)


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.7.0...db-zenstack-v0.8.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.6.2...db-zenstack-v0.7.0) (2026-12-21)


### Features

* **rust:** implement Waves 33-37 default-on cutover, edge container, pg-tune, control-bff model-candidate, repo-doctor gates & realtime switch ([5b1e0e7](https://github.com/vibeunion/supacloud/commit/5b1e0e74074e5c53a4f1914ebf0ce9b80d3df207))

## [0.6.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.6.1...db-zenstack-v0.6.2) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.6.0...db-zenstack-v0.6.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.5.3...db-zenstack-v0.6.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.5.3](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.5.2...db-zenstack-v0.5.3) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.5.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.5.1...db-zenstack-v0.5.2) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.5.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.5.0...db-zenstack-v0.5.1) (2026-12-09)


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.4.0...db-zenstack-v0.5.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.3.3...db-zenstack-v0.4.0) (2026-12-03)


### Features

* **storage:** add authenticated PDF media transforms ([#2912](https://github.com/vibeunion/supacloud/issues/2912)) ([6dfbc4e](https://github.com/vibeunion/supacloud/commit/6dfbc4e603894109b49963e9e6ea591f56349e26))

## [0.3.3](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.3.2...db-zenstack-v0.3.3) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.3.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.3.1...db-zenstack-v0.3.2) (2026-11-19)


### Bug Fixes

* **delivery:** bundle model-command runtime dependencies ([#2693](https://github.com/vibeunion/supacloud/issues/2693)) ([66658c9](https://github.com/vibeunion/supacloud/commit/66658c9f1b61b1315dfa895133ca6493a2037989))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.3.0...db-zenstack-v0.3.1) (2026-11-14)


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.2.2...db-zenstack-v0.3.0) (2026-11-12)


### Features

* **cli:** keep model adoption behind Management API ([#2621](https://github.com/vibeunion/supacloud/issues/2621)) ([fd9c64f](https://github.com/vibeunion/supacloud/commit/fd9c64f222764790ed060da4d644cd276edc1c7c))

## [0.2.2](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.2.1...db-zenstack-v0.2.2) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.2.1](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.2.0...db-zenstack-v0.2.1) (2026-11-10)


### Bug Fixes

* **db:** accept the released ZenStack adapter minor series ([#2542](https://github.com/vibeunion/supacloud/issues/2542)) ([3eb5b81](https://github.com/vibeunion/supacloud/commit/3eb5b813a5a2a328c2776832b7fb5f85b214a2cd))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/db-zenstack-v0.1.0...db-zenstack-v0.2.0) (2026-11-10)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))
* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))
* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## 0.1.0

### Features

* Split the ZenStack model adapter out of `@supacloud/db`. `@supacloud/db/zenstack` and `@supacloud/db/model` re-export this package.
