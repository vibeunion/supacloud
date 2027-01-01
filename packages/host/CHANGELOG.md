# Changelog

## [0.18.0](https://github.com/vibeunion/supacloud/compare/host-v0.17.0...host-v0.18.0) (2027-01-01)


### Features

* **compiler,app,cli:** complete Metalama/Roslyn Waves 3-6, includeDerivedTypes, and offline MCP diagnostics ([#3723](https://github.com/vibeunion/supacloud/issues/3723)) ([e90ca76](https://github.com/vibeunion/supacloud/commit/e90ca761987ce508a21ac9436211d4c45464e144))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/host-v0.16.0...host-v0.17.0) (2027-01-01)


### Features

* **auth:** replace per-tenant GoTrue with Zero-Fork FerrisKey v0.10.x multi-realm OIDC architecture ([#3695](https://github.com/vibeunion/supacloud/issues/3695)) ([75a6232](https://github.com/vibeunion/supacloud/commit/75a6232499a2017a4d7c027f2f11ef5e4b8c2b42))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/host-v0.15.0...host-v0.16.0) (2026-12-30)


### Features

* **mq,mqtt:** bound tenant work and persist MQTT jobs directly to pinned PGMQ cells ([#3659](https://github.com/vibeunion/supacloud/issues/3659)) ([748931f](https://github.com/vibeunion/supacloud/commit/748931fff3c0b6e7d4ed92b5031b45ec0ca4bd69))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/host-v0.14.0...host-v0.15.0) (2026-12-30)


### ⚠ BREAKING CHANGES

* **mq,mqtt:** @supacloud/host no longer exports createRabbitMqQueuePort or RabbitMq types. Use a PGMQ port or supply a custom WorkerQueuePort. MQTT tenants use slash-delimited topics only.

### Features

* **mq,mqtt:** pure-Rust RMQTT 5.0 bridge, federated sharded PG19 PGMQ pool & multi-tenant governed queues ([#3656](https://github.com/vibeunion/supacloud/issues/3656)) ([30f7e0e](https://github.com/vibeunion/supacloud/commit/30f7e0e3412889e011f8a72a139eb30a5d707320))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/host-v0.13.0...host-v0.14.0) (2026-12-30)


### Features

* **platform:** complete Waves 2-5 JIT credentials, host lockout, compiler LSP, CLI &lt;2kL split & VS Code quickfixes ([#3653](https://github.com/vibeunion/supacloud/issues/3653)) ([fc48915](https://github.com/vibeunion/supacloud/commit/fc48915df0620db2a0592d1f8fb29a1408ec5ecf))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/host-v0.12.1...host-v0.13.0) (2026-12-29)


### Features

* **compiler,app,host:** add mechanized falsification, semantic diff, and cancellation guards ([#3634](https://github.com/vibeunion/supacloud/issues/3634)) ([f1b5904](https://github.com/vibeunion/supacloud/commit/f1b5904aa9fff23771ad201a6ce0f105e43e4ba1))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/host-v0.12.0...host-v0.12.1) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/host-v0.11.1...host-v0.12.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **compiler,host,sdk:** enforce 21 .aot.ts exports, host production startup gate, release-evidence zero-eval, and doctor --production ([#3582](https://github.com/vibeunion/supacloud/issues/3582)) ([b7213f6](https://github.com/vibeunion/supacloud/commit/b7213f671dec662e4cf13ee8531b0f6e63ea52ce))


### Bug Fixes

* **compiler,opsd,packages:** preserve .aot.ts types and resolve PR [#3571](https://github.com/vibeunion/supacloud/issues/3571) review findings ([#3572](https://github.com/vibeunion/supacloud/issues/3572)) ([fc1863a](https://github.com/vibeunion/supacloud/commit/fc1863ac3412e2ec541b3fa43b328d1bcc1c4edb))
* **delivery,cli,web-console,docs:** align release AOT capability and delivery_tier schemas with two-mode PublishAot ([#3576](https://github.com/vibeunion/supacloud/issues/3576)) ([082877b](https://github.com/vibeunion/supacloud/commit/082877b89a66e4543594a04e62d110374f99e8ee))


### Elegance & Refactoring

* **compiler,cli,admin,docs:** retire hostTarget, balanced aotProfile, queue delayMs, and bare .env fallback ([#3583](https://github.com/vibeunion/supacloud/issues/3583)) ([246818b](https://github.com/vibeunion/supacloud/commit/246818bc91a745d5da3bf085899c8d21d161a7c0))
* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.11.1](https://github.com/vibeunion/supacloud/compare/host-v0.11.0...host-v0.11.1) (2026-12-25)


### Performance Improvements

* **host,elysia:** single-microtask WebCrypto JWS verifier, lazy correlation IDs & non-HEAD GET dispatch ([#3564](https://github.com/vibeunion/supacloud/issues/3564)) ([90c1c7c](https://github.com/vibeunion/supacloud/commit/90c1c7ceb1ce74a893784071a0e25f2af7d349b3))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/host-v0.10.0...host-v0.11.0) (2026-12-25)


### Features

* **compiler:** complete Metalama Wave 11 cross-package convergence and ceiling ([#3555](https://github.com/vibeunion/supacloud/issues/3555)) ([4dc4560](https://github.com/vibeunion/supacloud/commit/4dc456045bb2968187e3420f41b401ffc7945c5b))


### Performance Improvements

* **host,compiler:** optimize authenticated SupAuth routes & positional context dispatch ([#3556](https://github.com/vibeunion/supacloud/issues/3556)) ([ed48eea](https://github.com/vibeunion/supacloud/commit/ed48eea30117c8b4357660a44dacb21956700115))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/host-v0.9.0...host-v0.10.0) (2026-12-25)


### Features

* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/host-v0.8.2...host-v0.9.0) (2026-12-25)


### Features

* **compiler,host:** preserve .aot.ts types, devirtualize controller invokers & add Stage-2 PGO derive-binary ([#3537](https://github.com/vibeunion/supacloud/issues/3537)) ([8c78e03](https://github.com/vibeunion/supacloud/commit/8c78e039730abfeb74e7f661fed8fa68f521a000))


### Bug Fixes

* **compiler,host:** preserve bytecode FTL JIT identifiers, isolate params mutability & seal Stage-1/2 .aot.ts bundling ([#3539](https://github.com/vibeunion/supacloud/issues/3539)) ([95b51ae](https://github.com/vibeunion/supacloud/commit/95b51aea3d35e004f15363dad041055790ae6470))


### Performance Improvements

* **compiler,host:** eliminate per-request decoder allocations and flatten bun-native hot paths ([#3532](https://github.com/vibeunion/supacloud/issues/3532)) ([6ac8088](https://github.com/vibeunion/supacloud/commit/6ac8088281642962b9d3de6b16b047634d09e485))

## [0.8.2](https://github.com/vibeunion/supacloud/compare/host-v0.8.1...host-v0.8.2) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))

## [0.8.1](https://github.com/vibeunion/supacloud/compare/host-v0.8.0...host-v0.8.1) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/host-v0.7.1...host-v0.8.0) (2026-12-24)


### Features

* **ai-gateway:** add dedicated Rust AI gateway data plane, Pingap SSE routing, and Bun governance hooks ([#3393](https://github.com/vibeunion/supacloud/issues/3393)) ([d770a89](https://github.com/vibeunion/supacloud/commit/d770a8980d3f2003b89c8706caaa9c7327b3e838))
* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))
* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))
* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))
* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))
* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))
* **host:** add .js extensions to relative imports for NodeNext consumers ([#3389](https://github.com/vibeunion/supacloud/issues/3389)) ([cdcd895](https://github.com/vibeunion/supacloud/commit/cdcd89553cc05fcfd2474f35900483d2ebec211f))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))
* **worker:** use monotonic clock for claim rate limiting ([#3395](https://github.com/vibeunion/supacloud/issues/3395)) ([d3ad1ed](https://github.com/vibeunion/supacloud/commit/d3ad1edd3d20b5f9bfe8a81785dce25c72d9872f))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))
* **host,compiler:** decouple pendingWork direct fast-path and optimize AOT response serializers ([#3390](https://github.com/vibeunion/supacloud/issues/3390)) ([48f93b4](https://github.com/vibeunion/supacloud/commit/48f93b4da1cfb492a70fc88443e8a859f027e8a6))


### Miscellaneous Chores

* release main ([#3282](https://github.com/vibeunion/supacloud/issues/3282)) ([2d4498c](https://github.com/vibeunion/supacloud/commit/2d4498cb3ff53585a300a62a8aef33ff60c68f13))
* release main ([#3333](https://github.com/vibeunion/supacloud/issues/3333)) ([08febfa](https://github.com/vibeunion/supacloud/commit/08febfae91350c19b972fe996b8f4298af5a1abd))
* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))
* release main ([#3342](https://github.com/vibeunion/supacloud/issues/3342)) ([92077ae](https://github.com/vibeunion/supacloud/commit/92077ae0f9c85f9a7353137bd79b58dd8173014a))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3366](https://github.com/vibeunion/supacloud/issues/3366)) ([7dddf16](https://github.com/vibeunion/supacloud/commit/7dddf16c792c14e157911ebc4e8b66bb3d8c9878))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))

## [0.7.1](https://github.com/vibeunion/supacloud/compare/host-v0.7.0...host-v0.7.1) (2026-12-24)


### Bug Fixes

* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/host-v0.6.1...host-v0.7.0) (2026-12-24)


### Features

* **ai-gateway:** add dedicated Rust AI gateway data plane, Pingap SSE routing, and Bun governance hooks ([#3393](https://github.com/vibeunion/supacloud/issues/3393)) ([d770a89](https://github.com/vibeunion/supacloud/commit/d770a8980d3f2003b89c8706caaa9c7327b3e838))
* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **host:** add .js extensions to relative imports for NodeNext consumers ([#3389](https://github.com/vibeunion/supacloud/issues/3389)) ([cdcd895](https://github.com/vibeunion/supacloud/commit/cdcd89553cc05fcfd2474f35900483d2ebec211f))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))
* **worker:** use monotonic clock for claim rate limiting ([#3395](https://github.com/vibeunion/supacloud/issues/3395)) ([d3ad1ed](https://github.com/vibeunion/supacloud/commit/d3ad1edd3d20b5f9bfe8a81785dce25c72d9872f))


### Performance Improvements

* **host,compiler:** decouple pendingWork direct fast-path and optimize AOT response serializers ([#3390](https://github.com/vibeunion/supacloud/issues/3390)) ([48f93b4](https://github.com/vibeunion/supacloud/commit/48f93b4da1cfb492a70fc88443e8a859f027e8a6))

## [0.6.1](https://github.com/vibeunion/supacloud/compare/host-v0.6.0...host-v0.6.1) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/host-v0.5.0...host-v0.6.0) (2026-12-22)


### Features

* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/host-v0.4.0...host-v0.5.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/host-v0.3.0...host-v0.4.0) (2026-12-21)


### Features

* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/host-v0.2.0...host-v0.3.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/host-v0.1.0...host-v0.2.0) (2026-12-20)


### Features

* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
