# Changelog

## [0.51.1](https://github.com/vibeunion/supacloud/compare/db-v0.51.0...db-v0.51.1) (2027-01-02)


### Bug Fixes

* **db,model-tooling,cli:** admit db-zenstack 0.14 in peer and starter ranges ([#3750](https://github.com/vibeunion/supacloud/issues/3750)) ([337f5eb](https://github.com/vibeunion/supacloud/commit/337f5eb7d2839bb7a8dff986340bf42f8dd4a0b6))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/db-v0.50.0...db-v0.51.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/db-v0.49.0...db-v0.50.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/db-v0.48.0...db-v0.49.0) (2026-12-31)


### Features

* **postrust,js:** enable pgvector by default and add typed vector codecs & typegen ([#3684](https://github.com/vibeunion/supacloud/issues/3684)) ([e272fbd](https://github.com/vibeunion/supacloud/commit/e272fbd772a7d97479cd9a5bfab8c3372108cb4f))
* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/db-v0.47.0...db-v0.48.0) (2026-12-30)


### Features

* **mq,mqtt:** bound tenant work and persist MQTT jobs directly to pinned PGMQ cells ([#3659](https://github.com/vibeunion/supacloud/issues/3659)) ([748931f](https://github.com/vibeunion/supacloud/commit/748931fff3c0b6e7d4ed92b5031b45ec0ca4bd69))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/db-v0.46.3...db-v0.47.0) (2026-12-30)


### ⚠ BREAKING CHANGES

* **mq,mqtt:** @supacloud/host no longer exports createRabbitMqQueuePort or RabbitMq types. Use a PGMQ port or supply a custom WorkerQueuePort. MQTT tenants use slash-delimited topics only.

### Features

* **mq,mqtt:** pure-Rust RMQTT 5.0 bridge, federated sharded PG19 PGMQ pool & multi-tenant governed queues ([#3656](https://github.com/vibeunion/supacloud/issues/3656)) ([30f7e0e](https://github.com/vibeunion/supacloud/commit/30f7e0e3412889e011f8a72a139eb30a5d707320))

## [0.46.3](https://github.com/vibeunion/supacloud/compare/db-v0.46.2...db-v0.46.3) (2026-12-30)


### Bug Fixes

* **db,model-tooling,cli:** admit db-zenstack 0.13 in peer and starter ranges ([#3651](https://github.com/vibeunion/supacloud/issues/3651)) ([c3cd118](https://github.com/vibeunion/supacloud/commit/c3cd1188a1f84f42ba422df5ffee1da5be77e331))

## [0.46.2](https://github.com/vibeunion/supacloud/compare/db-v0.46.1...db-v0.46.2) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.46.1](https://github.com/vibeunion/supacloud/compare/db-v0.46.0...db-v0.46.1) (2026-12-27)


### Elegance & Refactoring

* **db,compiler,scripts:** add zero-file-sink and canonical GUC ratchets and purge residual SC9009 JSDocs ([#3592](https://github.com/vibeunion/supacloud/issues/3592)) ([4b15de4](https://github.com/vibeunion/supacloud/commit/4b15de44a128ae2f2af148c4e6c8887ab59ce915))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/db-v0.45.2...db-v0.46.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Bug Fixes

* **db,compiler,opsd,model-tooling:** pool tsgo syntax sessions, close global/indirect zero-eval gaps, and align db-zenstack range ([#3586](https://github.com/vibeunion/supacloud/issues/3586)) ([69d9295](https://github.com/vibeunion/supacloud/commit/69d9295028df89740b52cc79a1f4ead63d37a57b))
* **db,model-tooling,cli:** admit db-zenstack 0.12 in peer and starter dependency ranges ([#3588](https://github.com/vibeunion/supacloud/issues/3588)) ([59e538c](https://github.com/vibeunion/supacloud/commit/59e538ccbf24a2be9bf5cc7265c94a9ebf23b570))


### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))

## [0.45.2](https://github.com/vibeunion/supacloud/compare/db-v0.45.1...db-v0.45.2) (2026-12-25)


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* **governance:** encode AGENTS.md structural guardrails and empirical vibecoding checks ([#3511](https://github.com/vibeunion/supacloud/issues/3511)) ([5ac1234](https://github.com/vibeunion/supacloud/commit/5ac12349c0313d2dc0144890e620462641d68aad))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/db-v0.45.0...db-v0.45.1) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/db-v0.44.2...db-v0.45.0) (2026-12-25)


### Features

* **db,compiler:** split @supacloud/db runtime/governance exports and enforce portability across all bundlers ([#3502](https://github.com/vibeunion/supacloud/issues/3502)) ([96f43bb](https://github.com/vibeunion/supacloud/commit/96f43bb0bf36b4f6f30129255c3fbea2a610be03))

## [0.44.2](https://github.com/vibeunion/supacloud/compare/db-v0.44.1...db-v0.44.2) (2026-12-25)


### Bug Fixes

* **db:** lazy-load libpg-query so backend bundles stay portable ([#3500](https://github.com/vibeunion/supacloud/issues/3500)) ([1a14722](https://github.com/vibeunion/supacloud/commit/1a14722c13d5e8c530add70fc44ebd5408ea3972))

## [0.44.1](https://github.com/vibeunion/supacloud/compare/db-v0.44.0...db-v0.44.1) (2026-12-24)


### Bug Fixes

* **db,compiler,opsd:** automate Bun SQL host pool lifecycle and URL boundary validation ([#3485](https://github.com/vibeunion/supacloud/issues/3485)) ([bba926b](https://github.com/vibeunion/supacloud/commit/bba926b455ca4b597d27a3b468004830c04f5efb))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/db-v0.43.0...db-v0.44.0) (2026-12-24)


### Features

* **compiler,db:** add Metalama fabrics, aspect ordering/eligibility, and data-plane contracts ([#3427](https://github.com/vibeunion/supacloud/issues/3427)) ([0db5df0](https://github.com/vibeunion/supacloud/commit/0db5df0b3bc184d93dae1e032f5ffe02a73945a2))


### Bug Fixes

* **db,postgres:** bound idle app pools and reserve GoTrue connections ([#3441](https://github.com/vibeunion/supacloud/issues/3441)) ([132cf70](https://github.com/vibeunion/supacloud/commit/132cf702914f27fe7e0fdce5125e51fbbb1e8e6e))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/db-v0.42.2...db-v0.43.0) (2026-12-24)


### Features

* **ai-gateway:** add declarative provider, MCP guard, async batch usage sink, CLI schema, and PG ledger contracts ([#3397](https://github.com/vibeunion/supacloud/issues/3397)) ([673f309](https://github.com/vibeunion/supacloud/commit/673f309ae8b8ca2a84f0baaabf8de3f60eab4c36))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))

## [0.42.2](https://github.com/vibeunion/supacloud/compare/db-v0.42.1...db-v0.42.2) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/db-v0.42.0...db-v0.42.1) (2026-12-22)


### Bug Fixes

* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/db-v0.41.0...db-v0.42.0) (2026-12-22)


### Features

* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/db-v0.40.1...db-v0.41.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/db-v0.40.0...db-v0.40.1) (2026-12-21)


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/db-v0.39.0...db-v0.40.0) (2026-12-21)


### Features

* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))


### Bug Fixes

* **db:** accept @supacloud/db-zenstack 0.7.x in the @supacloud/db peer range ([#3332](https://github.com/vibeunion/supacloud/issues/3332)) ([e9753f5](https://github.com/vibeunion/supacloud/commit/e9753f504f9d1ce5084fc3f0eb1dd98d4d3e4ce2))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/db-v0.38.1...db-v0.39.0) (2026-12-21)


### Features

* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 33-37 default-on cutover, edge container, pg-tune, control-bff model-candidate, repo-doctor gates & realtime switch ([5b1e0e7](https://github.com/vibeunion/supacloud/commit/5b1e0e74074e5c53a4f1914ebf0ce9b80d3df207))


### Bug Fixes

* **ci:** repair the Vibecoding PG18 + pgmq + pgvector nightly smoke ([#3316](https://github.com/vibeunion/supacloud/issues/3316)) ([055c8b6](https://github.com/vibeunion/supacloud/commit/055c8b65676fbd3c39cdae00d06bbf84a9af5616))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))


### Miscellaneous Chores

* **db:** drop duplicate supacloud-model bin from @supacloud/db ([c5a804b](https://github.com/vibeunion/supacloud/commit/c5a804b1f851f46f16e9eeac17597566c0adb9cd))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/db-v0.38.0...db-v0.38.1) (2026-12-20)


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/db-v0.37.1...db-v0.38.0) (2026-12-19)


### Features

* **rust:** land single-track Rust workspace, CRDT persistence, Pingap edge gateway, and legacy TS cleanup ([#3267](https://github.com/vibeunion/supacloud/issues/3267)) ([6e713b1](https://github.com/vibeunion/supacloud/commit/6e713b1d0f013f38efbbb5e861556c6fba0eb23d))

## [0.37.1](https://github.com/vibeunion/supacloud/compare/db-v0.37.0...db-v0.37.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/db-v0.36.1...db-v0.37.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.36.1](https://github.com/vibeunion/supacloud/compare/db-v0.36.0...db-v0.36.1) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/db-v0.35.0...db-v0.36.0) (2026-12-17)


### Features

* **authz:** add ReBAC v1.1 lifecycle triggers, group expansion, parent-domain RLS, and delegated access approval ([#3183](https://github.com/vibeunion/supacloud/issues/3183)) ([4ee511a](https://github.com/vibeunion/supacloud/commit/4ee511a96693cc1c40dcac9942e32dec3ac553b2))
* **authz:** add ReBAC v1.2 batch check, reverse subject lookup, direct TTL grants, and static invariant analysis ([#3186](https://github.com/vibeunion/supacloud/issues/3186)) ([e54a66b](https://github.com/vibeunion/supacloud/commit/e54a66b524710419995ce0308198b52fa59449a8))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/db-v0.34.0...db-v0.35.0) (2026-12-16)


### Features

* **db:** support external-projection ReBAC adoption ([#3172](https://github.com/vibeunion/supacloud/issues/3172)) ([25ecc08](https://github.com/vibeunion/supacloud/commit/25ecc08243f5b833cf32397ea3ba5485621c4783))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/db-v0.33.1...db-v0.34.0) (2026-12-16)


### Features

* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))

## [0.33.1](https://github.com/vibeunion/supacloud/compare/db-v0.33.0...db-v0.33.1) (2026-12-15)


### Bug Fixes

* **vibecoding:** guard RRF divisor and pgvector hnsw limits in hybrid search projection ([#3150](https://github.com/vibeunion/supacloud/issues/3150)) ([fbf9406](https://github.com/vibeunion/supacloud/commit/fbf9406ee56a7dc40459eca40c52dc5eaa2cb429))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/db-v0.32.0...db-v0.33.0) (2026-12-15)


### Features

* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/db-v0.31.0...db-v0.32.0) (2026-12-15)


### Features

* add Round-2 Vibecoding 3-tier FSM, hybrid RRF search, [@pii](https://github.com/pii) auto-weaving, snapshot lock, @Job pgmq, and live MCP resources ([#3142](https://github.com/vibeunion/supacloud/issues/3142)) ([fb21042](https://github.com/vibeunion/supacloud/commit/fb21042db9434f3dffc49d6fef84fcd7b7e39ab3))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/db-v0.30.1...db-v0.31.0) (2026-12-15)


### Features

* expand ZModel RLS projection with InitPlan, multi-role, composite SQL, and AST diffing ([#3137](https://github.com/vibeunion/supacloud/issues/3137)) ([3db50a2](https://github.com/vibeunion/supacloud/commit/3db50a213c64101e7623bc666d8c448761be5fb4))

## [0.30.1](https://github.com/vibeunion/supacloud/compare/db-v0.30.0...db-v0.30.1) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/db-v0.29.0...db-v0.30.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/db-v0.28.0...db-v0.29.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/db-v0.27.1...db-v0.28.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/db-v0.27.0...db-v0.27.1) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/db-v0.26.1...db-v0.27.0) (2026-11-29)


### Features

* complete Postrust GraphQL cutover ([#2886](https://github.com/vibeunion/supacloud/issues/2886)) ([6e57421](https://github.com/vibeunion/supacloud/commit/6e5742141c432d43b776c34f2d75747801fe5dec))
* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.26.1](https://github.com/vibeunion/supacloud/compare/db-v0.26.0...db-v0.26.1) (2026-11-24)


### Bug Fixes

* **db:** stop default library ASTs from stalling noImplicitThis ([#2799](https://github.com/vibeunion/supacloud/issues/2799)) ([12bdda1](https://github.com/vibeunion/supacloud/commit/12bdda13f08404626a6a881051dee2fc9b3e969b))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/db-v0.25.2...db-v0.26.0) (2026-11-23)


### Features

* **db:** add compile-time operation ownership governance ([#2763](https://github.com/vibeunion/supacloud/issues/2763)) ([d5f5b3e](https://github.com/vibeunion/supacloud/commit/d5f5b3eb7fc1ae5484a9f78f3ae08d3dd9ede04f))

## [0.25.2](https://github.com/vibeunion/supacloud/compare/db-v0.25.1...db-v0.25.2) (2026-11-20)


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.25.1](https://github.com/vibeunion/supacloud/compare/db-v0.25.0...db-v0.25.1) (2026-11-14)


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/db-v0.24.2...db-v0.25.0) (2026-11-12)


### Features

* **cli:** keep model adoption behind Management API ([#2621](https://github.com/vibeunion/supacloud/issues/2621)) ([fd9c64f](https://github.com/vibeunion/supacloud/commit/fd9c64f222764790ed060da4d644cd276edc1c7c))

## [0.24.2](https://github.com/vibeunion/supacloud/compare/db-v0.24.1...db-v0.24.2) (2026-11-10)


### Bug Fixes

* **db:** accept the released ZenStack adapter minor series ([#2542](https://github.com/vibeunion/supacloud/issues/2542)) ([3eb5b81](https://github.com/vibeunion/supacloud/commit/3eb5b813a5a2a328c2776832b7fb5f85b214a2cd))

## [0.24.1](https://github.com/vibeunion/supacloud/compare/db-v0.24.0...db-v0.24.1) (2026-11-10)


### Bug Fixes

* harden idempotent CLI retries and ZenStack Json regressions ([#2519](https://github.com/vibeunion/supacloud/issues/2519)) ([9b6220d](https://github.com/vibeunion/supacloud/commit/9b6220d50a501decf4d6d44d2d5d93a012c9dc61))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/db-v0.23.1...db-v0.24.0) (2026-11-09)


### Features

* **db:** bootstrap model adoption without a maintained ZModel ([#2501](https://github.com/vibeunion/supacloud/issues/2501)) ([1f60c94](https://github.com/vibeunion/supacloud/commit/1f60c94852fb38a64d2b732860682504aeb1c920))
* **db:** introduce backend-neutral database contract ([#2506](https://github.com/vibeunion/supacloud/issues/2506)) ([a48247b](https://github.com/vibeunion/supacloud/commit/a48247b2f2424ec0da1e3094d25cb5d299be3435))
* **db:** provide platform-owned Bun SQL host ([#2505](https://github.com/vibeunion/supacloud/issues/2505)) ([f1edbfc](https://github.com/vibeunion/supacloud/commit/f1edbfc07338e408d8c1ed9e5146c6236603dd27))


### Bug Fixes

* **db:** make missing model adoption errors explicit ([#2507](https://github.com/vibeunion/supacloud/issues/2507)) ([b67f99e](https://github.com/vibeunion/supacloud/commit/b67f99ed2db5e95e7503195ffa87b3cbca873a16))
* **db:** preserve JSON contracts and add governed function calls ([#2497](https://github.com/vibeunion/supacloud/issues/2497)) ([5800626](https://github.com/vibeunion/supacloud/commit/580062627732b81ab1f35d1faaefbc24eabda057))

## [0.23.1](https://github.com/vibeunion/supacloud/compare/db-v0.23.0...db-v0.23.1) (2026-11-07)


### Bug Fixes

* **platform:** align command and database contracts ([#2491](https://github.com/vibeunion/supacloud/issues/2491)) ([866f534](https://github.com/vibeunion/supacloud/commit/866f5343974c6fe197328eaac18bf423ed2852c2))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/db-v0.22.0...db-v0.23.0) (2026-11-06)


### Features

* **db:** expose readFunction for existing read-only SQL definitions ([c19d30d](https://github.com/vibeunion/supacloud/commit/c19d30d935aa97156d1a241180aa32c7ef0a37ba))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/db-v0.21.1...db-v0.22.0) (2026-11-06)


### Features

* **db:** 命令事务暴露 lock(keys) 写序列化原语 ([#2458](https://github.com/vibeunion/supacloud/issues/2458)) ([a55c3c2](https://github.com/vibeunion/supacloud/commit/a55c3c20c98ebbd592993a2197d16a2a0a617444))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/db-v0.21.0...db-v0.21.1) (2026-11-05)


### Bug Fixes

* pin npmjs registry for ZenStack workspace checks ([#2451](https://github.com/vibeunion/supacloud/issues/2451)) ([07e74f9](https://github.com/vibeunion/supacloud/commit/07e74f97e92e436a7dbc509ad4a980be7762a84b))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/db-v0.20.5...db-v0.21.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.20.5](https://github.com/vibeunion/supacloud/compare/db-v0.20.4...db-v0.20.5) (2026-11-03)


### Elegance & Refactoring

* **db:** name command receipt recovery columns ([#2405](https://github.com/vibeunion/supacloud/issues/2405)) ([80bbcd5](https://github.com/vibeunion/supacloud/commit/80bbcd538db054fe75d3212bd2b3f2b5e85c9be0))

## [0.20.4](https://github.com/vibeunion/supacloud/compare/db-v0.20.3...db-v0.20.4) (2026-11-02)


### Elegance & Refactoring

* **cli:** remove http and edge starter templates ([#2363](https://github.com/vibeunion/supacloud/issues/2363)) ([32d6a98](https://github.com/vibeunion/supacloud/commit/32d6a980bee3324089ac49a40012e9ababa8d46f))

## [0.20.3](https://github.com/vibeunion/supacloud/compare/db-v0.20.2...db-v0.20.3) (2026-10-31)


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.20.2](https://github.com/vibeunion/supacloud/compare/db-v0.20.1...db-v0.20.2) (2026-10-31)


### Documentation

* **svadmin:** refresh task adapter compatibility ([#2309](https://github.com/vibeunion/supacloud/issues/2309)) ([728e04f](https://github.com/vibeunion/supacloud/commit/728e04fb576ddf62fb2954dffa5e5e694d2837b9))


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.20.1](https://github.com/vibeunion/supacloud/compare/db-v0.20.0...db-v0.20.1) (2026-10-25)


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/db-v0.19.0...db-v0.20.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/db-v0.18.4...db-v0.19.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))

## [0.18.4](https://github.com/vibeunion/supacloud/compare/db-v0.18.3...db-v0.18.4) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))

## [0.18.3](https://github.com/vibeunion/supacloud/compare/db-v0.18.2...db-v0.18.3) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))

## [0.18.2](https://github.com/vibeunion/supacloud/compare/db-v0.18.1...db-v0.18.2) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.18.1](https://github.com/vibeunion/supacloud/compare/db-v0.18.0...db-v0.18.1) (2026-10-17)


### Bug Fixes

* preserve known transaction failures across duplicate contracts package copies ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Dependencies

* align the published @supacloud/contracts dependency to 0.11.2.

## [0.18.0](https://github.com/vibeunion/supacloud/compare/db-v0.17.1...db-v0.18.0) (2026-10-16)


### Features

* **cli:** complete review task status and recovery lifecycle ([#1970](https://github.com/vibeunion/supacloud/issues/1970)) ([4ed6b7b](https://github.com/vibeunion/supacloud/commit/4ed6b7b8a9baced763de5602b67e1bb62d0479e2))
* connect scoped AI workflows, reference clients and deployment evidence ([#1950](https://github.com/vibeunion/supacloud/issues/1950)) ([aa1737a](https://github.com/vibeunion/supacloud/commit/aa1737a68ce7c4429e432c9526be579f6888a9dd))

## [0.17.1](https://github.com/vibeunion/supacloud/compare/db-v0.17.0...db-v0.17.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/db-v0.16.2...db-v0.17.0) (2026-10-14)


### Features

* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))

## [0.16.2](https://github.com/vibeunion/supacloud/compare/db-v0.16.1...db-v0.16.2) (2026-10-13)


### Bug Fixes

* **db:** detect catalog contract drift and function overloads ([#1867](https://github.com/vibeunion/supacloud/issues/1867)) ([b44bfee](https://github.com/vibeunion/supacloud/commit/b44bfee59579a949c86ffaf2920adbd564f87401))

## [0.16.1](https://github.com/vibeunion/supacloud/compare/db-v0.16.0...db-v0.16.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/db-v0.15.0...db-v0.16.0) (2026-10-10)


### Features

* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/db-v0.14.0...db-v0.15.0) (2026-10-10)


### Features

* **db:** add controlled declarative adoption workflow ([#1756](https://github.com/vibeunion/supacloud/issues/1756)) ([873c781](https://github.com/vibeunion/supacloud/commit/873c781827508a23cff6868d15728d40826c78be))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/db-v0.13.2...db-v0.14.0) (2026-10-08)


### Features

* **db:** add migration history rebase workflow ([#1705](https://github.com/vibeunion/supacloud/issues/1705)) ([de0587b](https://github.com/vibeunion/supacloud/commit/de0587b3297ba01b068b280111b69966f0459c23))

## [0.13.2](https://github.com/vibeunion/supacloud/compare/db-v0.13.1...db-v0.13.2) (2026-10-08)


### Bug Fixes

* **db:** align Drizzle dependencies with rc5 ([#1696](https://github.com/vibeunion/supacloud/issues/1696)) ([a95da17](https://github.com/vibeunion/supacloud/commit/a95da17b58cdadc8a8148a2002a39e33cee56f3c))

## [0.13.1](https://github.com/vibeunion/supacloud/compare/db-v0.13.0...db-v0.13.1) (2026-10-05)


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/db-v0.12.0...db-v0.13.0) (2026-10-03)


### Features

* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/db-v0.11.0...db-v0.12.0) (2026-10-03)


### Features

* **db:** default database starters to Drizzle and source-contract gates ([#1599](https://github.com/vibeunion/supacloud/issues/1599)) ([133eb9b](https://github.com/vibeunion/supacloud/commit/133eb9b0d3a6be3690c290041db3906635a376e7))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/db-v0.10.0...db-v0.11.0) (2026-10-02)


### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/db-v0.9.1...db-v0.10.0) (2026-09-28)


### Features

* **commands:** persist definitive external rejections ([#1496](https://github.com/vibeunion/supacloud/issues/1496)) ([5c1b816](https://github.com/vibeunion/supacloud/commit/5c1b816e138b7d0415224076621a937142965ea3))

## [0.9.1](https://github.com/vibeunion/supacloud/compare/db-v0.9.0...db-v0.9.1) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/db-v0.8.0...db-v0.9.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.8.0](https://github.com/vibeunion/supacloud/compare/db-v0.7.1...db-v0.8.0) (2026-09-16)


### Features

* complete compile-time database architecture ([#1332](https://github.com/vibeunion/supacloud/issues/1332)) ([4a82b4b](https://github.com/vibeunion/supacloud/commit/4a82b4b89078ef371029c6d18b7c674086627a88))


### Documentation

* complete compile-time architecture usage guides ([#1333](https://github.com/vibeunion/supacloud/issues/1333)) ([3190178](https://github.com/vibeunion/supacloud/commit/319017810deb4d7c9911f1bd001ca898f9ea9982))

## [0.7.1](https://github.com/vibeunion/supacloud/compare/db-v0.7.0...db-v0.7.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.7.0](https://github.com/vibeunion/supacloud/compare/db-v0.6.0...db-v0.7.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.6.0](https://github.com/vibeunion/supacloud/compare/db-v0.5.0...db-v0.6.0) (2026-09-08)


### Features

* **db:** add target-bound migration template rendering ([#1207](https://github.com/vibeunion/supacloud/issues/1207)) ([9af38ae](https://github.com/vibeunion/supacloud/commit/9af38aef91351cf576869a2cbb7dc8c85c2442de))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/db-v0.4.0...db-v0.5.0) (2026-09-07)


### Features

* **db:** add decoder-inferred RPC contracts ([#1198](https://github.com/vibeunion/supacloud/issues/1198)) ([6c404e9](https://github.com/vibeunion/supacloud/commit/6c404e901ff64d3a72817410ffad1656b7274f7b))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/db-v0.3.1...db-v0.4.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.3.1](https://github.com/vibeunion/supacloud/compare/db-v0.3.0...db-v0.3.1) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/db-v0.2.0...db-v0.3.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/db-v0.1.0...db-v0.2.0) (2026-09-02)


### Features

* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **db:** trigger reconcile and transactional plan/apply executor ([#1106](https://github.com/vibeunion/supacloud/issues/1106)) ([49a258b](https://github.com/vibeunion/supacloud/commit/49a258bfadffd84301239eb8f7c7519f2c84b909))

## 0.1.0 (2026-09-02)


### Features

* add database governance and testing packages (db, testing) ([#1083](https://github.com/vibeunion/supacloud/issues/1083)) ([5bb08b9](https://github.com/vibeunion/supacloud/commit/5bb08b90b7bdac3f721ded39af525ca02bd289cb))
