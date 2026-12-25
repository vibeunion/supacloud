# Changelog

## [0.63.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.63.0...elysia-v0.63.1) (2026-12-25)


### Performance Improvements

* **host,elysia:** single-microtask WebCrypto JWS verifier, lazy correlation IDs & non-HEAD GET dispatch ([#3564](https://github.com/vibeunion/supacloud/issues/3564)) ([90c1c7c](https://github.com/vibeunion/supacloud/commit/90c1c7ceb1ce74a893784071a0e25f2af7d349b3))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.62.3...elysia-v0.63.0) (2026-12-25)


### Features

* **compiler:** complete Metalama Wave 11 cross-package convergence and ceiling ([#3555](https://github.com/vibeunion/supacloud/issues/3555)) ([4dc4560](https://github.com/vibeunion/supacloud/commit/4dc456045bb2968187e3420f41b401ffc7945c5b))


### Performance Improvements

* **host,compiler:** optimize authenticated SupAuth routes & positional context dispatch ([#3556](https://github.com/vibeunion/supacloud/issues/3556)) ([ed48eea](https://github.com/vibeunion/supacloud/commit/ed48eea30117c8b4357660a44dacb21956700115))

## [0.62.3](https://github.com/vibeunion/supacloud/compare/elysia-v0.62.2...elysia-v0.62.3) (2026-12-25)


### Bug Fixes

* **compiler,host:** preserve bytecode FTL JIT identifiers, isolate params mutability & seal Stage-1/2 .aot.ts bundling ([#3539](https://github.com/vibeunion/supacloud/issues/3539)) ([95b51ae](https://github.com/vibeunion/supacloud/commit/95b51aea3d35e004f15363dad041055790ae6470))

## [0.62.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.62.1...elysia-v0.62.2) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.62.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.62.0...elysia-v0.62.1) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.61.1...elysia-v0.62.0) (2026-12-25)


### Features

* **db,compiler:** split @supacloud/db runtime/governance exports and enforce portability across all bundlers ([#3502](https://github.com/vibeunion/supacloud/issues/3502)) ([96f43bb](https://github.com/vibeunion/supacloud/commit/96f43bb0bf36b4f6f30129255c3fbea2a610be03))

## [0.61.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.61.0...elysia-v0.61.1) (2026-12-24)


### Bug Fixes

* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.60.2...elysia-v0.61.0) (2026-12-24)


### Features

* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))
* **worker:** use monotonic clock for claim rate limiting ([#3395](https://github.com/vibeunion/supacloud/issues/3395)) ([d3ad1ed](https://github.com/vibeunion/supacloud/commit/d3ad1edd3d20b5f9bfe8a81785dce25c72d9872f))

## [0.60.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.60.1...elysia-v0.60.2) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.60.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.60.0...elysia-v0.60.1) (2026-12-22)


### Bug Fixes

* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.59.0...elysia-v0.60.0) (2026-12-22)


### Features

* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.58.0...elysia-v0.59.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.57.0...elysia-v0.58.0) (2026-12-21)


### Features

* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.56.0...elysia-v0.57.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))


### Bug Fixes

* **db:** accept @supacloud/db-zenstack 0.7.x in the @supacloud/db peer range ([#3332](https://github.com/vibeunion/supacloud/issues/3332)) ([e9753f5](https://github.com/vibeunion/supacloud/commit/e9753f504f9d1ce5084fc3f0eb1dd98d4d3e4ce2))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.55.0...elysia-v0.56.0) (2026-12-21)


### Features

* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))


### Bug Fixes

* **lite,ci:** restore the supabase-js compat pin, realtime stop microtasks and apt mirror cleanup ([#3318](https://github.com/vibeunion/supacloud/issues/3318)) ([1df9fbc](https://github.com/vibeunion/supacloud/commit/1df9fbc9b1495564228f1930d93e35bc4cd74be3))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.54.0...elysia-v0.55.0) (2026-12-20)


### Features

* **compiler,elysia:** zero-Elysia bun-native host parity and 6-part Full AOT pipeline ([#3288](https://github.com/vibeunion/supacloud/issues/3288)) ([6107bb2](https://github.com/vibeunion/supacloud/commit/6107bb22ad77b97933b36066527c67e291a226d2))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.53.1...elysia-v0.54.0) (2026-12-19)


### Features

* **compiler,elysia:** auto-emit static TypeBox Code() route validators for zero-eval AOT builds ([#3271](https://github.com/vibeunion/supacloud/issues/3271)) ([e39699f](https://github.com/vibeunion/supacloud/commit/e39699fc06252efb5bb5abe729d2120196e07d48))


### Performance Improvements

* **edge-runtime,elysia:** switch Edge Runtime host to zero-Elysia Bun.serve native router and static TypeBox AOT validators ([#3270](https://github.com/vibeunion/supacloud/issues/3270)) ([673cc08](https://github.com/vibeunion/supacloud/commit/673cc081e85b90efd4d80d1c2a23d5c98666e95b))

## [0.53.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.53.0...elysia-v0.53.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.52.0...elysia-v0.53.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))


### Bug Fixes

* **aot:** harden static validator codegen and Bun native policy guards ([#3264](https://github.com/vibeunion/supacloud/issues/3264)) ([f678036](https://github.com/vibeunion/supacloud/commit/f67803694daba770c4be363e7c486bc3e28c1a03))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.51.2...elysia-v0.52.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252))

### Bug Fixes

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252)) ([c8e45b5](https://github.com/vibeunion/supacloud/commit/c8e45b5e68560b84da4d16bf6bf15327958685f3))

## [0.51.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.51.1...elysia-v0.51.2) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.51.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.51.0...elysia-v0.51.1) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.50.0...elysia-v0.51.0) (2026-12-16)


### Features

* **compiler:** emit route permission metadata and runtime guards ([#3164](https://github.com/vibeunion/supacloud/issues/3164)) ([703a183](https://github.com/vibeunion/supacloud/commit/703a183f2dbb80778124a13fc51bd08fd91415c2))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.49.1...elysia-v0.50.0) (2026-12-16)


### Features

* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))

## [0.49.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.49.0...elysia-v0.49.1) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.48.0...elysia-v0.49.0) (2026-12-11)


### Features

* **elysia:** export standalone createBodyLimitPolicy without SupAuth suite ([#3052](https://github.com/vibeunion/supacloud/issues/3052)) ([dadf120](https://github.com/vibeunion/supacloud/commit/dadf120a20b89a9a7d4099f25cf22e16e5217721))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.47.0...elysia-v0.48.0) (2026-12-10)


### Features

* **elysia:** add built-in bodyLimit HTTP policy and avoid reading ctx.body on parse:none routes ([#3048](https://github.com/vibeunion/supacloud/issues/3048)) ([32be838](https://github.com/vibeunion/supacloud/commit/32be83844fadb8b349d30c2d11f728725e6af030))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.46.0...elysia-v0.47.0) (2026-12-09)


### Features

* **vibecoding:** Wave 7 + Vue 3 Chrome E2E, job-slice retries/DLQ, Slice UI UX, and pixel diff snapshots ([#2999](https://github.com/vibeunion/supacloud/issues/2999)) ([e2e6af6](https://github.com/vibeunion/supacloud/commit/e2e6af6431e028f264458ea9480c85a94f23460e))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.45.0...elysia-v0.46.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.44.0...elysia-v0.45.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.43.2...elysia-v0.44.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.43.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.43.1...elysia-v0.43.2) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.43.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.43.0...elysia-v0.43.1) (2026-11-30)


### Miscellaneous Chores

* merge local main compatibility fixes ([#2902](https://github.com/vibeunion/supacloud/issues/2902)) ([650d044](https://github.com/vibeunion/supacloud/commit/650d044555667639a63cae06fae4154608f1232f))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.6...elysia-v0.43.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.42.6](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.5...elysia-v0.42.6) (2026-11-20)


### Bug Fixes

* **elysia:** align conformance matrix with Bun 1.4.5 ([#2732](https://github.com/vibeunion/supacloud/issues/2732)) ([7ffc241](https://github.com/vibeunion/supacloud/commit/7ffc2412a2e0cde9a8a6debd211ca3553b19bc9a))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.42.5](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.4...elysia-v0.42.5) (2026-11-14)


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **elysia:** accept compiler effect mode route metadata ([#2649](https://github.com/vibeunion/supacloud/issues/2649)) ([2642b20](https://github.com/vibeunion/supacloud/commit/2642b20d8aa2cff061f8a4edae0f0f94fec51066))
* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.42.4](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.3...elysia-v0.42.4) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.42.3](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.2...elysia-v0.42.3) (2026-11-11)


### Bug Fixes

* **ci:** restore main's Elysia pin and TanStack dedupe ([#2585](https://github.com/vibeunion/supacloud/issues/2585)) ([96c3130](https://github.com/vibeunion/supacloud/commit/96c31304224f8cd8ca03a8525850a4859472fd6d))
* **elysia:** align every pin on Elysia 2.0.0-rc.3 ([#2575](https://github.com/vibeunion/supacloud/issues/2575)) ([2f1e7d5](https://github.com/vibeunion/supacloud/commit/2f1e7d5f1714685a872d5eea3e445797c1171b84))
* publish the pending-work app subpath with the next elysia release ([#2553](https://github.com/vibeunion/supacloud/issues/2553)) ([94ccd82](https://github.com/vibeunion/supacloud/commit/94ccd82e3848c135e80f07e3c83e4b808c0ee062))

## [0.42.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.1...elysia-v0.42.2) (2026-11-10)


### Bug Fixes

* **db:** accept the released ZenStack adapter minor series ([#2542](https://github.com/vibeunion/supacloud/issues/2542)) ([3eb5b81](https://github.com/vibeunion/supacloud/commit/3eb5b813a5a2a328c2776832b7fb5f85b214a2cd))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.42.0...elysia-v0.42.1) (2026-11-09)


### Bug Fixes

* **elysia:** close RabbitMQ ports during startup ([#2503](https://github.com/vibeunion/supacloud/issues/2503)) ([417ebd7](https://github.com/vibeunion/supacloud/commit/417ebd71fde07e75d443f2f8c72c3ed6c1907870))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.41.0...elysia-v0.42.0) (2026-11-07)


### Features

* **worker:** support horizontal queue scaling ([#2488](https://github.com/vibeunion/supacloud/issues/2488)) ([4aaa04e](https://github.com/vibeunion/supacloud/commit/4aaa04e0f65ca586e6f7db673fc861366b382614))


### Bug Fixes

* **platform:** align command and database contracts ([#2491](https://github.com/vibeunion/supacloud/issues/2491)) ([866f534](https://github.com/vibeunion/supacloud/commit/866f5343974c6fe197328eaac18bf423ed2852c2))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.40.0...elysia-v0.41.0) (2026-11-06)


### Features

* make Effect optional for simple CRUD routes ([#2455](https://github.com/vibeunion/supacloud/issues/2455)) ([bbff2c9](https://github.com/vibeunion/supacloud/commit/bbff2c98f95793c0f051bbb995bddbba20ae5bbe))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.39.0...elysia-v0.40.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.38.2...elysia-v0.39.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427))

### Features

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427)) ([6458711](https://github.com/vibeunion/supacloud/commit/6458711e41fb54fda6ab147bf500185cb903a7e9))

## [0.38.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.38.1...elysia-v0.38.2) (2026-11-04)


### Performance Improvements

* **runtime:** cache direct invokers and validate framework comparisons ([#2426](https://github.com/vibeunion/supacloud/issues/2426)) ([3b39f67](https://github.com/vibeunion/supacloud/commit/3b39f675ce99e81718c0f18bf352fdd74de9b146))
* **runtime:** standardize createApplication and add framework benchmark ([#2425](https://github.com/vibeunion/supacloud/issues/2425)) ([411f1c2](https://github.com/vibeunion/supacloud/commit/411f1c294f7e59a982e7cd26ff2c51c2110b5a40))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.38.0...elysia-v0.38.1) (2026-11-03)


### Elegance & Refactoring

* **elysia:** name HTTP rate-limit columns ([#2404](https://github.com/vibeunion/supacloud/issues/2404)) ([fe2149c](https://github.com/vibeunion/supacloud/commit/fe2149c1cf113cda3f0f7416d89873712437c001))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.37.0...elysia-v0.38.0) (2026-11-02)


### Features

* **effect:** let declared error mappings opt into instance code/message/status ([#2348](https://github.com/vibeunion/supacloud/issues/2348)) ([994787a](https://github.com/vibeunion/supacloud/commit/994787a9345c41ca57672e7e1ec78c54c3386af8))
* **effect:** require an explicit retry policy ([#2374](https://github.com/vibeunion/supacloud/issues/2374)) ([132acb5](https://github.com/vibeunion/supacloud/commit/132acb5b5dcaf944713713bb0c75eb6d17267f84))


### Bug Fixes

* repair CLI JSON output, schema export, and effect mappings ([#2371](https://github.com/vibeunion/supacloud/issues/2371)) ([b5e2e2f](https://github.com/vibeunion/supacloud/commit/b5e2e2f46caded161054ff2ddfee828f0724a6dd))


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.36.3...elysia-v0.37.0) (2026-10-31)


### Features

* **web-console:** migrate applications page to svadmin ([#2320](https://github.com/vibeunion/supacloud/issues/2320)) ([b643a27](https://github.com/vibeunion/supacloud/commit/b643a279debe862c3feb71e4da10c7d65bdb8769))


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.36.3](https://github.com/vibeunion/supacloud/compare/elysia-v0.36.2...elysia-v0.36.3) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.36.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.36.1...elysia-v0.36.2) (2026-10-27)


### Bug Fixes

* **elysia:** finalize RC compatibility wording and websocket cleanup ([#2264](https://github.com/vibeunion/supacloud/issues/2264)) ([5734c64](https://github.com/vibeunion/supacloud/commit/5734c64183ac759dc2c4db43f74ee4e064552659))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.36.0...elysia-v0.36.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.35.2...elysia-v0.36.0) (2026-10-20)


### Features

* **route:** publish feature read permissions ([#2203](https://github.com/vibeunion/supacloud/issues/2203)) ([65ee9bf](https://github.com/vibeunion/supacloud/commit/65ee9bf6948a63700c4966ac71f48d47551eb30b))

## [0.35.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.35.1...elysia-v0.35.2) (2026-10-19)


### Bug Fixes

* **compiler:** govern external feature cache invalidation ([#2184](https://github.com/vibeunion/supacloud/issues/2184)) ([905ca9c](https://github.com/vibeunion/supacloud/commit/905ca9c123b0ce3451839fbf09fd5c66501d8e06))

## [0.35.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.35.0...elysia-v0.35.1) (2026-10-19)


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.34.0...elysia-v0.35.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.5...elysia-v0.34.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))
* **compiler:** enforce feature persistence boundaries ([#2062](https://github.com/vibeunion/supacloud/issues/2062)) ([aeaa158](https://github.com/vibeunion/supacloud/commit/aeaa158bb452cf44d0122b321e3fc12777c11543))
* govern conditional command adapters ([#2120](https://github.com/vibeunion/supacloud/issues/2120)) ([bf3258f](https://github.com/vibeunion/supacloud/commit/bf3258f050c79a9148e8be3872055ee0f7999f46))

## [0.33.5](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.4...elysia-v0.33.5) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.33.4](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.3...elysia-v0.33.4) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.33.3](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.2...elysia-v0.33.3) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.33.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.1...elysia-v0.33.2) (2026-10-17)


### Bug Fixes

* cover bounded starter task version and failure handling ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Dependencies

* align the published @supacloud/app, @supacloud/commands and @supacloud/contracts dependencies to 0.27.2, 0.9.4 and 0.11.2.

## [0.33.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.33.0...elysia-v0.33.1) (2026-10-16)


### Bug Fixes

* **cli:** align starter review versions with postgres integer ([#2000](https://github.com/vibeunion/supacloud/issues/2000)) ([76e8cf2](https://github.com/vibeunion/supacloud/commit/76e8cf22ec7b4b62c6fa0c214294d0054b063fe3))
* **cli:** reconcile committed upload registrations before storage ([#1995](https://github.com/vibeunion/supacloud/issues/1995)) ([7a9fef8](https://github.com/vibeunion/supacloud/commit/7a9fef833cf182e9aa59efd23518b17128b3a9ca))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.32.0...elysia-v0.33.0) (2026-10-16)


### Features

* **cli:** share receipt contracts and verify client recovery ([#1989](https://github.com/vibeunion/supacloud/issues/1989)) ([8e319cd](https://github.com/vibeunion/supacloud/commit/8e319cdfb7933d1291dc666f047da56841135b72))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.31.1...elysia-v0.32.0) (2026-10-16)


### Features

* **cli:** complete review task status and recovery lifecycle ([#1970](https://github.com/vibeunion/supacloud/issues/1970)) ([4ed6b7b](https://github.com/vibeunion/supacloud/commit/4ed6b7b8a9baced763de5602b67e1bb62d0479e2))
* **elysia:** expose read-only transactional command lookup ([#1977](https://github.com/vibeunion/supacloud/issues/1977)) ([3452413](https://github.com/vibeunion/supacloud/commit/345241318e337eac6d52953c3e84ee51899e133a))

## [0.31.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.31.0...elysia-v0.31.1) (2026-10-15)


### Bug Fixes

* **cli:** recover committed attachment results before job replay ([#1953](https://github.com/vibeunion/supacloud/issues/1953)) ([d7dcf24](https://github.com/vibeunion/supacloud/commit/d7dcf2487441b4e223b64137f1660af0be7434e7))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.30.1...elysia-v0.31.0) (2026-10-15)


### Features

* reduce approval infrastructure wiring and reuse business contracts ([#1948](https://github.com/vibeunion/supacloud/issues/1948)) ([7c68543](https://github.com/vibeunion/supacloud/commit/7c6854338968209c2bbd658782224db238650aeb))

## [0.30.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.30.0...elysia-v0.30.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.29.2...elysia-v0.30.0) (2026-10-14)


### Features

* **stability:** add Example delivery and acceptance governance ([#1915](https://github.com/vibeunion/supacloud/issues/1915)) ([f70b607](https://github.com/vibeunion/supacloud/commit/f70b6079234d849d5059dd5a879d22b895022987))

## [0.29.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.29.1...elysia-v0.29.2) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.29.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.29.0...elysia-v0.29.1) (2026-10-11)


### Bug Fixes

* **elysia:** reuse managed Effect runtimes ([#1810](https://github.com/vibeunion/supacloud/issues/1810)) ([c31a62d](https://github.com/vibeunion/supacloud/commit/c31a62d133fa6497077a020c901b0c781f570dab))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.28.0...elysia-v0.29.0) (2026-10-10)


### Features

* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.27.1...elysia-v0.28.0) (2026-10-09)


### Features

* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.27.0...elysia-v0.27.1) (2026-10-08)


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.26.0...elysia-v0.27.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.25.0...elysia-v0.26.0) (2026-10-07)


### Features

* **compiler:** diagnose browser-unsafe client schemas ([#1679](https://github.com/vibeunion/supacloud/issues/1679)) ([18582fc](https://github.com/vibeunion/supacloud/commit/18582fcc0384246d87660cb42b6b4acbdc475b5e))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.24.1...elysia-v0.25.0) (2026-10-06)


### Features

* **elysia:** improve Elysia 2.0 type safety and native error handling ([#1669](https://github.com/vibeunion/supacloud/issues/1669)) ([0df61c3](https://github.com/vibeunion/supacloud/commit/0df61c3f82ce61ba9875d9139e0414ae9c68d0e2))


### Bug Fixes

* **elysia:** preserve error code normalization ([#1672](https://github.com/vibeunion/supacloud/issues/1672)) ([e7e4ee4](https://github.com/vibeunion/supacloud/commit/e7e4ee47bfafed1c0451e8af4f074c190a967189))


### Miscellaneous Chores

* **elysia:** regenerate webhook example fixture ([#1673](https://github.com/vibeunion/supacloud/issues/1673)) ([93c8dad](https://github.com/vibeunion/supacloud/commit/93c8dade33d5380a87154e90576faadcbf3bf763))

## [0.24.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.24.0...elysia-v0.24.1) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.23.1...elysia-v0.24.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))

## [0.23.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.23.0...elysia-v0.23.1) (2026-10-02)


### Bug Fixes

* **elysia:** return 503 when pending work admission is full ([#1594](https://github.com/vibeunion/supacloud/issues/1594)) ([a1e5d2e](https://github.com/vibeunion/supacloud/commit/a1e5d2e9e023a45f852ae7b278509913f0c50e1e))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.22.0...elysia-v0.23.0) (2026-10-02)


### Features

* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.21.0...elysia-v0.22.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.20.2...elysia-v0.21.0) (2026-09-30)


### Features

* **app:** add portable execution pipeline for Elysia 2 beta ([#1506](https://github.com/vibeunion/supacloud/issues/1506)) ([02486f4](https://github.com/vibeunion/supacloud/commit/02486f43a12d6260cbcabde305857fb92464529a))
* **elysia:** add experimental SupaCloud framework profile ([#1513](https://github.com/vibeunion/supacloud/issues/1513)) ([fe0b5a9](https://github.com/vibeunion/supacloud/commit/fe0b5a96a586957d129ce3bc2aade1786452f8bb))

## [0.20.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.20.1...elysia-v0.20.2) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.20.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.20.0...elysia-v0.20.1) (2026-09-28)


### Bug Fixes

* pin Elysia 2 beta compatibility boundary ([#1467](https://github.com/vibeunion/supacloud/issues/1467)) ([bdb2a2e](https://github.com/vibeunion/supacloud/commit/bdb2a2e658cae4160f2a774b5c459d1a2d8fb601))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.19.0...elysia-v0.20.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.18.0...elysia-v0.19.0) (2026-09-26)


### Features

* **compiler:** preserve raw body and wildcard transport contracts ([#1442](https://github.com/vibeunion/supacloud/issues/1442)) ([436146d](https://github.com/vibeunion/supacloud/commit/436146d0f7f74be1c53969a2fc4854b59976d01d))
* **elysia:** preserve static DI and add native HTTP policy suite ([#1441](https://github.com/vibeunion/supacloud/issues/1441)) ([6a34a55](https://github.com/vibeunion/supacloud/commit/6a34a551aa42c18ffbeda8f57b791373c67b83d2))
* **framework:** add command composition and recovery observability ([#1432](https://github.com/vibeunion/supacloud/issues/1432)) ([456efcd](https://github.com/vibeunion/supacloud/commit/456efcd807deabeb3f3df6d718c47c427673b1f5))
* **framework:** improve vibecoding development workflow ([#1430](https://github.com/vibeunion/supacloud/issues/1430)) ([7bd35ff](https://github.com/vibeunion/supacloud/commit/7bd35ff216fd276f10643f0f13ae217375badc76))


### Bug Fixes

* **compiler:** preserve controller prefix params and route titles ([#1439](https://github.com/vibeunion/supacloud/issues/1439)) ([0c62a1f](https://github.com/vibeunion/supacloud/commit/0c62a1fcb784aa4ee43a952323d3126bde7c0e0b))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.17.0...elysia-v0.18.0) (2026-09-19)


### Upgrade requirements

Application construction now rejects missing or non-callable declared authorization, audit, idempotency, transaction and named RPC adapters, including modules with Commands but no HTTP binding. The explicit custom executor path remains supported only when it implements or delegates the complete governance boundary; a pass-through executor is not a migration fix.

Upgrade the compiler and host adapter together, regenerate application artifacts, and run startup, authorization, replay and rollback tests before deployment. See [the default Command governance migration guide](../../docs/command-governance-defaults.md). Do not use no-op adapters or deploy artifacts produced with `writeOnError: true` to bypass these checks.

### Features

* **framework:** centralize command runtime governance contract ([#1341](https://github.com/vibeunion/supacloud/issues/1341)) ([2d7e795](https://github.com/vibeunion/supacloud/commit/2d7e79595af64c8fbe95a5e754dedcd0a825a282))
* **framework:** make command governance default ([#1342](https://github.com/vibeunion/supacloud/issues/1342)) ([5ef7362](https://github.com/vibeunion/supacloud/commit/5ef7362ea0bd9f260576b7ecc4c7eef71aa752b4))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.16.0...elysia-v0.17.0) (2026-09-16)


### Features

* complete compile-time database architecture ([#1332](https://github.com/vibeunion/supacloud/issues/1332)) ([4a82b4b](https://github.com/vibeunion/supacloud/commit/4a82b4b89078ef371029c6d18b7c674086627a88))


### Documentation

* complete compile-time architecture usage guides ([#1333](https://github.com/vibeunion/supacloud/issues/1333)) ([3190178](https://github.com/vibeunion/supacloud/commit/319017810deb4d7c9911f1bd001ca898f9ea9982))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.15.0...elysia-v0.16.0) (2026-09-16)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* add application framework packages (app, compiler, elysia) ([#1082](https://github.com/vibeunion/supacloud/issues/1082)) ([7e6ccca](https://github.com/vibeunion/supacloud/commit/7e6cccaef340ea18b10040b32871cded1206fe91))
* add statically compiled AOP boundaries and jobs ([#1160](https://github.com/vibeunion/supacloud/issues/1160)) ([66c962a](https://github.com/vibeunion/supacloud/commit/66c962a923ed6c4dbd3a354715346878793bb14c))
* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))
* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **app:** add DB_CLIENT token and composeCommandExecutors pipeline ([#1103](https://github.com/vibeunion/supacloud/issues/1103)) ([cbba56f](https://github.com/vibeunion/supacloud/commit/cbba56f400ecb0b6948969c1ab16a75eed82c6f4))
* **app:** enforce command governance at runtime ([#1096](https://github.com/vibeunion/supacloud/issues/1096)) ([63f59e0](https://github.com/vibeunion/supacloud/commit/63f59e09bb98835ba3dc414e9fcc3806295850e4))
* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))
* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))
* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))
* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))
* **compiler:** add checkProject drift detection, capabilities governance, and CLI ([#1134](https://github.com/vibeunion/supacloud/issues/1134)) ([831225a](https://github.com/vibeunion/supacloud/commit/831225a6d8d5c79392c4e261ddbffb092125c97f))
* complete compiler runtime roadmap ([cb4618a](https://github.com/vibeunion/supacloud/commit/cb4618aef455853f7ad408f06d67004d49155ffb))
* **elysia:** add opt-in OpenAPI and GraphQL documentation ([#1297](https://github.com/vibeunion/supacloud/issues/1297)) ([d5b3f32](https://github.com/vibeunion/supacloud/commit/d5b3f32a075e813708b462a7b9d45458800b10e5))
* **elysia:** add read-only command preview ([#1302](https://github.com/vibeunion/supacloud/issues/1302)) ([995bcd4](https://github.com/vibeunion/supacloud/commit/995bcd43ac3639465eab476deefadd0f37867427))
* **elysia:** add validated native JSON responses ([#1210](https://github.com/vibeunion/supacloud/issues/1210)) ([28e73fe](https://github.com/vibeunion/supacloud/commit/28e73feff26d77010c23fd439c31b334a7705885))
* **framework:** add OpenAPI generation and typed worker execution ([#1286](https://github.com/vibeunion/supacloud/issues/1286)) ([25dcffb](https://github.com/vibeunion/supacloud/commit/25dcffb9a7a33ee7205868c860126d3d2ef50ff4))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))
* **framework:** runtime acceptance and versioned upgrade gates ([#1318](https://github.com/vibeunion/supacloud/issues/1318)) ([69dfba4](https://github.com/vibeunion/supacloud/commit/69dfba4f44ca3bd9a35b8a5f6fca91d61c9c2f0b))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))


### Bug Fixes

* **compiler:** align migration dependency pin with released elysia 0.15.0 ([#1324](https://github.com/vibeunion/supacloud/issues/1324)) ([459ee84](https://github.com/vibeunion/supacloud/commit/459ee840ade78b7f5891a678ef8ccbdd29631a30))
* **compiler:** close job scope review gaps ([#1161](https://github.com/vibeunion/supacloud/issues/1161)) ([2784942](https://github.com/vibeunion/supacloud/commit/278494285d6225d98619e3df76071418539894e6))
* **elysia:** distinguish response contract failures and scope error mapping ([#1200](https://github.com/vibeunion/supacloud/issues/1200)) ([a6fd97b](https://github.com/vibeunion/supacloud/commit/a6fd97b95ec394098eedffbf0626785fff18ce8c))
* **elysia:** recognize only Elysia status() responses ([#1307](https://github.com/vibeunion/supacloud/issues/1307)) ([b3fa60c](https://github.com/vibeunion/supacloud/commit/b3fa60c41ec71ef703c939f9d7bd5c38791750e1))


### Performance Improvements

* optimize compiler and upgrade Bun runtime ([#1283](https://github.com/vibeunion/supacloud/issues/1283)) ([381c1b9](https://github.com/vibeunion/supacloud/commit/381c1b98264a563d22fc2f4af85f7f7117563481))


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))
* release main ([3d041a4](https://github.com/vibeunion/supacloud/commit/3d041a4f2d7d6f29a9160f2c32bea959df72f5d4))
* release main ([f8262b9](https://github.com/vibeunion/supacloud/commit/f8262b9b9ad50d05433e400c88eac4ae94bc8711))
* release main ([#1086](https://github.com/vibeunion/supacloud/issues/1086)) ([1a1deea](https://github.com/vibeunion/supacloud/commit/1a1deea43217a0f831fca875e57f28b885e46511))
* release main ([#1098](https://github.com/vibeunion/supacloud/issues/1098)) ([c79ea95](https://github.com/vibeunion/supacloud/commit/c79ea95807bb09532de8b1e033c97c479b3572ba))
* release main ([#1133](https://github.com/vibeunion/supacloud/issues/1133)) ([34b54cf](https://github.com/vibeunion/supacloud/commit/34b54cf66636b3005b8a75de74e24533c9da7fe6))
* release main ([#1156](https://github.com/vibeunion/supacloud/issues/1156)) ([3827ba0](https://github.com/vibeunion/supacloud/commit/3827ba09bc1dd1c37e5075773900e2005aed3e0f))
* release main ([#1162](https://github.com/vibeunion/supacloud/issues/1162)) ([df72d07](https://github.com/vibeunion/supacloud/commit/df72d07f6fc025c759145d5fef8d0189e8a801f4))
* release main ([#1176](https://github.com/vibeunion/supacloud/issues/1176)) ([c04a50d](https://github.com/vibeunion/supacloud/commit/c04a50df7df76408208429587970fd1e66ffc789))
* release main ([#1183](https://github.com/vibeunion/supacloud/issues/1183)) ([07ca38e](https://github.com/vibeunion/supacloud/commit/07ca38e6db6c66a2b60f601a6561f65b2a99e65f))
* release main ([#1194](https://github.com/vibeunion/supacloud/issues/1194)) ([7d0eb27](https://github.com/vibeunion/supacloud/commit/7d0eb27ec8b118321e9085aff6cd9f77a2eec642))
* release main ([#1199](https://github.com/vibeunion/supacloud/issues/1199)) ([f374806](https://github.com/vibeunion/supacloud/commit/f3748068f6f0a838b668b81a7b23f9cffd74ca37))
* release main ([#1211](https://github.com/vibeunion/supacloud/issues/1211)) ([5b06eda](https://github.com/vibeunion/supacloud/commit/5b06eda20f637c121f177880291f6ee997cd01a1))
* release main ([#1221](https://github.com/vibeunion/supacloud/issues/1221)) ([254364e](https://github.com/vibeunion/supacloud/commit/254364e9b29bcf873773ef0e54017422e7889a0c))
* release main ([#1244](https://github.com/vibeunion/supacloud/issues/1244)) ([7abc6de](https://github.com/vibeunion/supacloud/commit/7abc6ded6e70fd45cd3da14960a8e4e72933e069))
* release main ([#1272](https://github.com/vibeunion/supacloud/issues/1272)) ([8b5c40d](https://github.com/vibeunion/supacloud/commit/8b5c40d442a3c2b7981b084d31da6c60f2d8db1c))
* release main ([#1284](https://github.com/vibeunion/supacloud/issues/1284)) ([b347a92](https://github.com/vibeunion/supacloud/commit/b347a92b0b4bcfd00b3ee23d22fa17d77225b689))
* release main ([#1287](https://github.com/vibeunion/supacloud/issues/1287)) ([99688d6](https://github.com/vibeunion/supacloud/commit/99688d69245cb881d14e98d0cb38037b45c3a343))
* release main ([#1298](https://github.com/vibeunion/supacloud/issues/1298)) ([2011f2d](https://github.com/vibeunion/supacloud/commit/2011f2dfddc277dee1d9f7b2a87fd8d96b7cfab6))
* release main ([#1303](https://github.com/vibeunion/supacloud/issues/1303)) ([7cf5889](https://github.com/vibeunion/supacloud/commit/7cf588922e5081926e34ae8b2438634e0ea16c2a))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.14.1...elysia-v0.15.0) (2026-09-16)


### Features

* **framework:** runtime acceptance and versioned upgrade gates ([#1318](https://github.com/vibeunion/supacloud/issues/1318)) ([69dfba4](https://github.com/vibeunion/supacloud/commit/69dfba4f44ca3bd9a35b8a5f6fca91d61c9c2f0b))

## [0.14.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.14.0...elysia-v0.14.1) (2026-09-15)


### Bug Fixes

* **elysia:** recognize only Elysia status() responses ([#1307](https://github.com/vibeunion/supacloud/issues/1307)) ([b3fa60c](https://github.com/vibeunion/supacloud/commit/b3fa60c41ec71ef703c939f9d7bd5c38791750e1))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.13.0...elysia-v0.14.0) (2026-09-15)


### Features

* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))
* **elysia:** add read-only command preview ([#1302](https://github.com/vibeunion/supacloud/issues/1302)) ([995bcd4](https://github.com/vibeunion/supacloud/commit/995bcd43ac3639465eab476deefadd0f37867427))
* **framework:** complete schema-first route contracts ([#1304](https://github.com/vibeunion/supacloud/issues/1304)) ([4acc3ac](https://github.com/vibeunion/supacloud/commit/4acc3aced2b6e3202705dd87071131af631abad2))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.12.0...elysia-v0.13.0) (2026-09-15)


### Features

* **elysia:** add opt-in OpenAPI and GraphQL documentation ([#1297](https://github.com/vibeunion/supacloud/issues/1297)) ([d5b3f32](https://github.com/vibeunion/supacloud/commit/d5b3f32a075e813708b462a7b9d45458800b10e5))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.11.2...elysia-v0.12.0) (2026-09-13)


### Features

* **framework:** add OpenAPI generation and typed worker execution ([#1286](https://github.com/vibeunion/supacloud/issues/1286)) ([25dcffb](https://github.com/vibeunion/supacloud/commit/25dcffb9a7a33ee7205868c860126d3d2ef50ff4))

## [0.11.2](https://github.com/vibeunion/supacloud/compare/elysia-v0.11.1...elysia-v0.11.2) (2026-09-13)


### Performance Improvements

* optimize compiler and upgrade Bun runtime ([#1283](https://github.com/vibeunion/supacloud/issues/1283)) ([381c1b9](https://github.com/vibeunion/supacloud/commit/381c1b98264a563d22fc2f4af85f7f7117563481))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.11.0...elysia-v0.11.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.10.0...elysia-v0.11.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.9.0...elysia-v0.10.0) (2026-09-08)


### Features

* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.8.1...elysia-v0.9.0) (2026-09-08)


### Features

* **elysia:** add validated native JSON responses ([#1210](https://github.com/vibeunion/supacloud/issues/1210)) ([28e73fe](https://github.com/vibeunion/supacloud/commit/28e73feff26d77010c23fd439c31b334a7705885))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.8.0...elysia-v0.8.1) (2026-09-07)


### Bug Fixes

* **elysia:** distinguish response contract failures and scope error mapping ([#1200](https://github.com/vibeunion/supacloud/issues/1200)) ([a6fd97b](https://github.com/vibeunion/supacloud/commit/a6fd97b95ec394098eedffbf0626785fff18ce8c))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.7.0...elysia-v0.8.0) (2026-09-07)


### Features

* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.6.0...elysia-v0.7.0) (2026-09-06)


### Features

* complete compiler runtime roadmap ([cb4618a](https://github.com/vibeunion/supacloud/commit/cb4618aef455853f7ad408f06d67004d49155ffb))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.5.1...elysia-v0.6.0) (2026-09-06)


### Features

* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))

## [0.5.1](https://github.com/vibeunion/supacloud/compare/elysia-v0.5.0...elysia-v0.5.1) (2026-09-05)


### Bug Fixes

* **compiler:** close job scope review gaps ([#1161](https://github.com/vibeunion/supacloud/issues/1161)) ([2784942](https://github.com/vibeunion/supacloud/commit/278494285d6225d98619e3df76071418539894e6))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.4.0...elysia-v0.5.0) (2026-09-05)


### Features

* add statically compiled AOP boundaries and jobs ([#1160](https://github.com/vibeunion/supacloud/issues/1160)) ([66c962a](https://github.com/vibeunion/supacloud/commit/66c962a923ed6c4dbd3a354715346878793bb14c))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.3.0...elysia-v0.4.0) (2026-09-04)


### Features

* **compiler:** add checkProject drift detection, capabilities governance, and CLI ([#1134](https://github.com/vibeunion/supacloud/issues/1134)) ([831225a](https://github.com/vibeunion/supacloud/commit/831225a6d8d5c79392c4e261ddbffb092125c97f))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.2.0...elysia-v0.3.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/elysia-v0.1.0...elysia-v0.2.0) (2026-09-02)


### Features

* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **app:** add DB_CLIENT token and composeCommandExecutors pipeline ([#1103](https://github.com/vibeunion/supacloud/issues/1103)) ([cbba56f](https://github.com/vibeunion/supacloud/commit/cbba56f400ecb0b6948969c1ab16a75eed82c6f4))
* **app:** enforce command governance at runtime ([#1096](https://github.com/vibeunion/supacloud/issues/1096)) ([63f59e0](https://github.com/vibeunion/supacloud/commit/63f59e09bb98835ba3dc414e9fcc3806295850e4))

## 0.1.0 (2026-09-02)


### Features

* add application framework packages (app, compiler, elysia) ([#1082](https://github.com/vibeunion/supacloud/issues/1082)) ([7e6ccca](https://github.com/vibeunion/supacloud/commit/7e6cccaef340ea18b10040b32871cded1206fe91))
