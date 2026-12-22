# Changelog

## [0.60.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.60.1...supacloud-lite-v0.60.2) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.60.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.60.0...supacloud-lite-v0.60.1) (2026-12-22)


### Miscellaneous Chores

* release main ([#3361](https://github.com/vibeunion/supacloud/issues/3361)) ([9683ae1](https://github.com/vibeunion/supacloud/commit/9683ae17dcbfd66b5f82198e1b2eb80f4d3e1ccd))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.59.1...supacloud-lite-v0.60.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.59.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.59.0...supacloud-lite-v0.59.1) (2026-12-21)


### Bug Fixes

* **db:** accept @supacloud/db-zenstack 0.7.x in the @supacloud/db peer range ([#3332](https://github.com/vibeunion/supacloud/issues/3332)) ([e9753f5](https://github.com/vibeunion/supacloud/commit/e9753f504f9d1ce5084fc3f0eb1dd98d4d3e4ce2))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.58.1...supacloud-lite-v0.59.0) (2026-12-21)


### Features

* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 25-32 across installer, admin-cli, edge-supervisor, db-governance, lite-server, app-compiler AOT, cli & repo-doctor ([e3a46af](https://github.com/vibeunion/supacloud/commit/e3a46af374d82f28ba1207393f23e9d655fa86d0))


### Bug Fixes

* **lite,ci:** restore the supabase-js compat pin, realtime stop microtasks and apt mirror cleanup ([#3318](https://github.com/vibeunion/supacloud/issues/3318)) ([1df9fbc](https://github.com/vibeunion/supacloud/commit/1df9fbc9b1495564228f1930d93e35bc4cd74be3))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))

## [0.58.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.58.0...supacloud-lite-v0.58.1) (2026-12-20)


### Miscellaneous Chores

* **deps:** merge dependabot dependency updates [#3293](https://github.com/vibeunion/supacloud/issues/3293)-[#3309](https://github.com/vibeunion/supacloud/issues/3309) ([#3310](https://github.com/vibeunion/supacloud/issues/3310)) ([89e341d](https://github.com/vibeunion/supacloud/commit/89e341daaf5a6fcba75c1f875ffb94f6c74b8a6d))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.57.0...supacloud-lite-v0.58.0) (2026-12-20)


### Features

* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))
* release main ([#3277](https://github.com/vibeunion/supacloud/issues/3277)) ([7e806c8](https://github.com/vibeunion/supacloud/commit/7e806c8107138665f1c394f0c30af00114ec4363))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.56.1...supacloud-lite-v0.57.0) (2026-12-19)


### Features

* **rust:** land single-track Rust workspace, CRDT persistence, Pingap edge gateway, and legacy TS cleanup ([#3267](https://github.com/vibeunion/supacloud/issues/3267)) ([6e713b1](https://github.com/vibeunion/supacloud/commit/6e713b1d0f013f38efbbb5e861556c6fba0eb23d))


### Performance Improvements

* **management-api,supacloud-lite:** isolate tenant Bun.build env and precompile TypeBox checks ([#3269](https://github.com/vibeunion/supacloud/issues/3269)) ([f2d97d2](https://github.com/vibeunion/supacloud/commit/f2d97d20c54650f369491cdad209172f04b92837))

## [0.56.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.56.0...supacloud-lite-v0.56.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.55.0...supacloud-lite-v0.56.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.54.2...supacloud-lite-v0.55.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252))

### Bug Fixes

* **elysia,commands,supacloud-lite:** upgrade PGlite stack and align peer release policy ([#3252](https://github.com/vibeunion/supacloud/issues/3252)) ([c8e45b5](https://github.com/vibeunion/supacloud/commit/c8e45b5e68560b84da4d16bf6bf15327958685f3))

## [0.54.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.54.1...supacloud-lite-v0.54.2) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))


### Miscellaneous Chores

* **deps-dev:** bump @supabase/supabase-js in /packages/supacloud-lite ([#3238](https://github.com/vibeunion/supacloud/issues/3238)) ([d18349b](https://github.com/vibeunion/supacloud/commit/d18349bb0668e4a18223eef01687e384f0c271bc))
* **deps-dev:** bump effect in /packages/supacloud-lite ([#3237](https://github.com/vibeunion/supacloud/issues/3237)) ([8905891](https://github.com/vibeunion/supacloud/commit/8905891bbde04ad73aca8bcb4b5cc2f317dbc244))
* **deps-dev:** bump jose in /packages/supacloud-lite ([#3240](https://github.com/vibeunion/supacloud/issues/3240)) ([e2213ab](https://github.com/vibeunion/supacloud/commit/e2213abc678d71ab0fafbe808c85c525cc3559b1))
* **deps:** bump @electric-sql/pglite-postgis ([#3239](https://github.com/vibeunion/supacloud/issues/3239)) ([be9c5df](https://github.com/vibeunion/supacloud/commit/be9c5df57e8bf5912d2076557b94beeec2459149))
* **deps:** bump typebox in /packages/supacloud-lite ([#3241](https://github.com/vibeunion/supacloud/issues/3241)) ([9018922](https://github.com/vibeunion/supacloud/commit/901892260a07ce5e00d862c46659644ad4025e32))

## [0.54.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.54.0...supacloud-lite-v0.54.1) (2026-12-18)


### Miscellaneous Chores

* release main ([#3216](https://github.com/vibeunion/supacloud/issues/3216)) ([63a8aec](https://github.com/vibeunion/supacloud/commit/63a8aec1db6789a9511905a19bb0747d67a675a9))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.53.1...supacloud-lite-v0.54.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.53.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.53.0...supacloud-lite-v0.53.1) (2026-12-17)


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.52.2...supacloud-lite-v0.53.0) (2026-12-16)


### Features

* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))

## [0.52.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.52.1...supacloud-lite-v0.52.2) (2026-12-14)


### Bug Fixes

* **ci:** build Lite realtime core and preserve checkpoint line endings ([#3136](https://github.com/vibeunion/supacloud/issues/3136)) ([1bd69bf](https://github.com/vibeunion/supacloud/commit/1bd69bf6828a8710d5e57be0c10c66de9bcdc995))

## [0.52.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.52.0...supacloud-lite-v0.52.1) (2026-12-14)


### Miscellaneous Chores

* release main ([#3130](https://github.com/vibeunion/supacloud/issues/3130)) ([f7c074a](https://github.com/vibeunion/supacloud/commit/f7c074a1d44f6988ce31690dc344f5df87f298fd))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.8...supacloud-lite-v0.52.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))


### Bug Fixes

* **quality:** clear remaining Code Quality findings ([#3125](https://github.com/vibeunion/supacloud/issues/3125)) ([fb71dd3](https://github.com/vibeunion/supacloud/commit/fb71dd3cb76661a7b387bb7428d0666e7a7b3067))

## [0.51.8](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.7...supacloud-lite-v0.51.8) (2026-12-13)


### Miscellaneous Chores

* release main ([#3119](https://github.com/vibeunion/supacloud/issues/3119)) ([e9a019a](https://github.com/vibeunion/supacloud/commit/e9a019a5e7649e406cd9cfe92eb18b52e23127ef))

## [0.51.7](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.6...supacloud-lite-v0.51.7) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.51.6](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.5...supacloud-lite-v0.51.6) (2026-12-11)


### Bug Fixes

* **supacloud-lite:** align pgvector with the pglite 0.6.2 peer ([#3107](https://github.com/vibeunion/supacloud/issues/3107)) ([f39d161](https://github.com/vibeunion/supacloud/commit/f39d161bde8699ce09953a59d940a22fd976e6f0))

## [0.51.5](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.4...supacloud-lite-v0.51.5) (2026-12-11)


### Miscellaneous Chores

* **deps:** bump @electric-sql/pglite in /packages/supacloud-lite ([#3098](https://github.com/vibeunion/supacloud/issues/3098)) ([1ffef7d](https://github.com/vibeunion/supacloud/commit/1ffef7dde91ce467734d5bfec7608c0668ceca5e))
* **deps:** bump @electric-sql/pglite-pg_textsearch ([#3095](https://github.com/vibeunion/supacloud/issues/3095)) ([97d26c5](https://github.com/vibeunion/supacloud/commit/97d26c5b1b25139607c90e1935f152f0d9208aca))
* **deps:** bump @electric-sql/pglite-pgmq in /packages/supacloud-lite ([#3096](https://github.com/vibeunion/supacloud/issues/3096)) ([0cc973f](https://github.com/vibeunion/supacloud/commit/0cc973f6c981c73e9761781f2ec5a4a52d16da4c))
* **deps:** bump @electric-sql/pglite-postgis ([#3097](https://github.com/vibeunion/supacloud/issues/3097)) ([a564da4](https://github.com/vibeunion/supacloud/commit/a564da4397f8edcec9c505c339bbd461a3ffe194))
* **deps:** bump tar from 8.1.0 to 8.1.5 in /packages/supacloud-lite ([#3099](https://github.com/vibeunion/supacloud/issues/3099)) ([85d5873](https://github.com/vibeunion/supacloud/commit/85d587343243248b21f6d964611e4f3599c89633))

## [0.51.4](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.3...supacloud-lite-v0.51.4) (2026-12-11)


### Miscellaneous Chores

* release main ([#3053](https://github.com/vibeunion/supacloud/issues/3053)) ([326ba47](https://github.com/vibeunion/supacloud/commit/326ba474a52cb425c8f2f5c238c5c02d287e0af2))

## [0.51.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.2...supacloud-lite-v0.51.3) (2026-12-10)


### Miscellaneous Chores

* release main ([#3035](https://github.com/vibeunion/supacloud/issues/3035)) ([bc533e5](https://github.com/vibeunion/supacloud/commit/bc533e5e82392ffb35c8a700223bfef3b7534108))

## [0.51.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.1...supacloud-lite-v0.51.2) (2026-12-10)


### Miscellaneous Chores

* release main ([#3025](https://github.com/vibeunion/supacloud/issues/3025)) ([f3ae6e5](https://github.com/vibeunion/supacloud/commit/f3ae6e50c2ee6962f1acebc6f289a44e3508179d))

## [0.51.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.51.0...supacloud-lite-v0.51.1) (2026-12-10)


### Miscellaneous Chores

* release main ([#3019](https://github.com/vibeunion/supacloud/issues/3019)) ([5995cbe](https://github.com/vibeunion/supacloud/commit/5995cbefb51e290bbefe9438488755b31d508899))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.50.0...supacloud-lite-v0.51.0) (2026-12-09)


### Features

* expand media transform suite, CLI/Admin auth UX, and npm publish error handling ([#3004](https://github.com/vibeunion/supacloud/issues/3004)) ([e88c0fb](https://github.com/vibeunion/supacloud/commit/e88c0fb4a7073b761f1c7f04a7c8f439f0458b42))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.49.1...supacloud-lite-v0.50.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.49.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.49.0...supacloud-lite-v0.49.1) (2026-12-07)


### Bug Fixes

* **lite:** reject unsigned S3 uploads before reading the body ([#2982](https://github.com/vibeunion/supacloud/issues/2982)) ([bd0e8ae](https://github.com/vibeunion/supacloud/commit/bd0e8ae63e3eeb97f099969f483afd25ca958840))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.48.0...supacloud-lite-v0.49.0) (2026-12-06)


### Features

* **postgres:** upgrade container images and Lite native engine to PostgreSQL 19 ([#2979](https://github.com/vibeunion/supacloud/issues/2979)) ([dbdf4ba](https://github.com/vibeunion/supacloud/commit/dbdf4ba176aae5c10fbd816ad290f2dc4dea70f8))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.47.0...supacloud-lite-v0.48.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.46.3...supacloud-lite-v0.47.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.46.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.46.2...supacloud-lite-v0.46.3) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump @electric-sql/pglite in /packages/supacloud-lite ([#2949](https://github.com/vibeunion/supacloud/issues/2949)) ([cff58e0](https://github.com/vibeunion/supacloud/commit/cff58e0b17e01ec907ecc1205299b3da6e09180e))
* **deps:** bump @electric-sql/pglite-pg_textsearch ([#2952](https://github.com/vibeunion/supacloud/issues/2952)) ([c8b2fa0](https://github.com/vibeunion/supacloud/commit/c8b2fa0c81b85fc587d796c1fca89da94989a7c7))
* **deps:** bump @electric-sql/pglite-pgmq in /packages/supacloud-lite ([#2951](https://github.com/vibeunion/supacloud/issues/2951)) ([707f046](https://github.com/vibeunion/supacloud/commit/707f046fb919906ad02ab9beebe76db1d602c354))
* **deps:** bump @electric-sql/pglite-pgvector ([#2950](https://github.com/vibeunion/supacloud/issues/2950)) ([0dc3262](https://github.com/vibeunion/supacloud/commit/0dc3262b23bd63ad8bcf6c8f77133dc0c808a430))
* **deps:** bump @electric-sql/pglite-postgis ([#2953](https://github.com/vibeunion/supacloud/issues/2953)) ([895546f](https://github.com/vibeunion/supacloud/commit/895546f679edf9cf7f4c99746d2b68275a6c2e51))
* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.46.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.46.1...supacloud-lite-v0.46.2) (2026-12-03)


### Bug Fixes

* **lite:** upgrade tar to 8.1.0 ([#2915](https://github.com/vibeunion/supacloud/issues/2915)) ([6f3c067](https://github.com/vibeunion/supacloud/commit/6f3c067aa7a9c9eec6a3777ba5a14ca8e174f24f))


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.46.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.46.0...supacloud-lite-v0.46.1) (2026-11-30)


### Bug Fixes

* **lite:** migrate PGlite data directories from PostgreSQL 18 to 19 ([#2897](https://github.com/vibeunion/supacloud/issues/2897)) ([27ba601](https://github.com/vibeunion/supacloud/commit/27ba6019d5e226b8c4e98611a9b3aac963b47466))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.45.1...supacloud-lite-v0.46.0) (2026-11-29)


### Features

* complete Postrust GraphQL cutover ([#2886](https://github.com/vibeunion/supacloud/issues/2886)) ([6e57421](https://github.com/vibeunion/supacloud/commit/6e5742141c432d43b776c34f2d75747801fe5dec))
* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.45.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.45.0...supacloud-lite-v0.45.1) (2026-11-28)


### Bug Fixes

* **deps:** bump @electric-sql/pglite in /packages/supacloud-lite ([#2856](https://github.com/vibeunion/supacloud/issues/2856)) ([4e3398d](https://github.com/vibeunion/supacloud/commit/4e3398d753704d74f204f6abaaced76f7faa0ccb))
* **deps:** bump @electric-sql/pglite-pgmq in /packages/supacloud-lite ([#2859](https://github.com/vibeunion/supacloud/issues/2859)) ([5474fe3](https://github.com/vibeunion/supacloud/commit/5474fe32f747061f2b5403d452f9daad07365277))
* **deps:** bump @electric-sql/pglite-postgis in /packages/supacloud-lite ([#2858](https://github.com/vibeunion/supacloud/issues/2858)) ([79bdffa](https://github.com/vibeunion/supacloud/commit/79bdffad1b4a83c39a157175737a013132762b33))
* **lite:** keep Windows realtime core cleanup best-effort ([#2863](https://github.com/vibeunion/supacloud/issues/2863)) ([5aab4d8](https://github.com/vibeunion/supacloud/commit/5aab4d8579892f36c33f16fa3ec1b62c66872084))


### Performance Improvements

* **lite:** keep large Realtime payloads out of the core JSON bridge ([#2867](https://github.com/vibeunion/supacloud/issues/2867)) ([9ec8e60](https://github.com/vibeunion/supacloud/commit/9ec8e60699e6047a122ae69bd3af42b9efa3edea))


### Miscellaneous Chores

* **deps:** bump pglite-pg_textsearch to 0.1.0 ([#2857](https://github.com/vibeunion/supacloud/issues/2857)) ([2bf6a74](https://github.com/vibeunion/supacloud/commit/2bf6a746f0fa8a9ad5614b1489f545d839cfc97b))
* **deps:** bump pglite-pgvector to 0.1.0 ([#2860](https://github.com/vibeunion/supacloud/issues/2860)) ([43948e8](https://github.com/vibeunion/supacloud/commit/43948e8f79df0cdfab2d8a2ac6c92a1105a04d62))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.44.0...supacloud-lite-v0.45.0) (2026-11-27)


### Features

* **lite:** embed shared Rust Realtime core behind opt-in FFI ([#2838](https://github.com/vibeunion/supacloud/issues/2838)) ([73aacd2](https://github.com/vibeunion/supacloud/commit/73aacd200f314bd6610094e4d9bf791bbc49e14e))
* **lite:** serve Realtime through the Rust core only ([#2862](https://github.com/vibeunion/supacloud/issues/2862)) ([dee73db](https://github.com/vibeunion/supacloud/commit/dee73db0c2f371a9407c2e2646bab4f59b9f7163))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.43.2...supacloud-lite-v0.44.0) (2026-11-24)


### Features

* serve public /graphql/v1 with Postrust GraphQL ([ce7b167](https://github.com/vibeunion/supacloud/commit/ce7b167a57b4d22971865e8b07e7e55187be1033))

## [0.43.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.43.1...supacloud-lite-v0.43.2) (2026-11-24)


### Bug Fixes

* **lite:** restore the start banner sentinel and fail fast when it moves ([#2793](https://github.com/vibeunion/supacloud/issues/2793)) ([963389a](https://github.com/vibeunion/supacloud/commit/963389a9c73708fd68fa5c40b0288e118b34ba6b))

## [0.43.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.43.0...supacloud-lite-v0.43.1) (2026-11-24)


### Documentation

* **lite:** state the data-directory lock and list the new commands ([#2791](https://github.com/vibeunion/supacloud/issues/2791)) ([86c5cb7](https://github.com/vibeunion/supacloud/commit/86c5cb70aab741974f75b978a00307c364768fce))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.42.2...supacloud-lite-v0.43.0) (2026-11-23)


### Features

* **dataplane:** unify the REST data plane and retire per-project Postrust ([#2766](https://github.com/vibeunion/supacloud/issues/2766)) ([e4217b6](https://github.com/vibeunion/supacloud/commit/e4217b6907b44d6edaee58f6fa1ec8daf3f4c5c0))

## [0.42.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.42.1...supacloud-lite-v0.42.2) (2026-11-21)


### Miscellaneous Chores

* release main ([#2755](https://github.com/vibeunion/supacloud/issues/2755)) ([73d02ea](https://github.com/vibeunion/supacloud/commit/73d02eaaa4e86d7a608c32b6e7b1246ab8f848c2))

## [0.42.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.42.0...supacloud-lite-v0.42.1) (2026-11-20)


### Miscellaneous Chores

* release main ([#2744](https://github.com/vibeunion/supacloud/issues/2744)) ([0e21c5d](https://github.com/vibeunion/supacloud/commit/0e21c5d26166f4175c62e2d2f8fb01ea02ab69d4))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.41.0...supacloud-lite-v0.42.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **edge-runtime:** Edge functions that rely on `Deno.serve()`, `Deno.env`, `Deno.readTextFile()` or `import "https://deno.land/std/..."` no longer run. Author them as a default-exported handler and use `ctx.env`/`process.env`, Bun/Node APIs and npm specifiers instead. Stored function configs and version metadata that still carry `import_map` keep loading; the key is ignored.

### Bug Fixes

* **deps:** bump fast-xml-parser in /packages/supacloud-lite ([#2723](https://github.com/vibeunion/supacloud/issues/2723)) ([fc439ff](https://github.com/vibeunion/supacloud/commit/fc439ff1d2e1f680a00d4d52e66fe5b36093fac9))
* **deps:** bump tar from 7.5.22 to 7.5.23 in /packages/supacloud-lite ([#2724](https://github.com/vibeunion/supacloud/issues/2724)) ([3c1b52e](https://github.com/vibeunion/supacloud/commit/3c1b52ec58453c6b6183c38572e25e9e0f3fa847))


### Elegance & Refactoring

* **edge-runtime:** remove the Deno compatibility layer ([#2699](https://github.com/vibeunion/supacloud/issues/2699)) ([7db92d5](https://github.com/vibeunion/supacloud/commit/7db92d5dd630b644f8480674f46098616ca93f89))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.40.3...supacloud-lite-v0.41.0) (2026-11-17)


### Features

* **lite:** add local CAPTCHA for public OTP ([#2679](https://github.com/vibeunion/supacloud/issues/2679)) ([5ab4ad7](https://github.com/vibeunion/supacloud/commit/5ab4ad7d6e300531ca94a042da70e475e73fa6e8))

## [0.40.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.40.2...supacloud-lite-v0.40.3) (2026-11-17)


### Bug Fixes

* **lite:** expose runtime mode to functions ([#2675](https://github.com/vibeunion/supacloud/issues/2675)) ([5500847](https://github.com/vibeunion/supacloud/commit/550084739d882112396cae42454b5080ad8c58ab))

## [0.40.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.40.1...supacloud-lite-v0.40.2) (2026-11-16)


### Miscellaneous Chores

* release main ([#2660](https://github.com/vibeunion/supacloud/issues/2660)) ([1ef5c7a](https://github.com/vibeunion/supacloud/commit/1ef5c7ae5bdce95a70112c12bfb9904d137626a8))

## [0.40.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.40.0...supacloud-lite-v0.40.1) (2026-11-15)


### Bug Fixes

* **deps:** adopt compatible Lite, SDK and console upgrades ([#2633](https://github.com/vibeunion/supacloud/issues/2633)) ([90cd99e](https://github.com/vibeunion/supacloud/commit/90cd99e1cbb3f9e9ca55aff56997982bdcbabb45))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.39.4...supacloud-lite-v0.40.0) (2026-11-14)


### Features

* **lite:** support AVIF image transforms ([#2651](https://github.com/vibeunion/supacloud/issues/2651)) ([4860ea2](https://github.com/vibeunion/supacloud/commit/4860ea24d304940a40596c2a9cab58ddd9d2959b))


### Bug Fixes

* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.39.4](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.39.3...supacloud-lite-v0.39.4) (2026-11-12)


### Bug Fixes

* **lite:** enforce UTC database timezone ([#2609](https://github.com/vibeunion/supacloud/issues/2609)) ([3c2ac46](https://github.com/vibeunion/supacloud/commit/3c2ac46a902af6421f5d16da4526569b4da9c954))

## [0.39.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.39.2...supacloud-lite-v0.39.3) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))

## [0.39.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.39.1...supacloud-lite-v0.39.2) (2026-11-11)


### Bug Fixes

* **elysia:** align every pin on Elysia 2.0.0-rc.3 ([#2575](https://github.com/vibeunion/supacloud/issues/2575)) ([2f1e7d5](https://github.com/vibeunion/supacloud/commit/2f1e7d5f1714685a872d5eea3e445797c1171b84))


### Miscellaneous Chores

* **deps:** bump @electric-sql/pglite in /packages/supacloud-lite ([#2569](https://github.com/vibeunion/supacloud/issues/2569)) ([2334953](https://github.com/vibeunion/supacloud/commit/2334953a4a63e4cfc00017982bbf6c24c28fc9ad))
* **deps:** bump @electric-sql/pglite-pg_textsearch ([#2572](https://github.com/vibeunion/supacloud/issues/2572)) ([fea652c](https://github.com/vibeunion/supacloud/commit/fea652c5fc1ef0d8e54a7ed9bfab8d1f6a1e69c5))
* **deps:** bump @electric-sql/pglite-pgmq in /packages/supacloud-lite ([#2568](https://github.com/vibeunion/supacloud/issues/2568)) ([727847a](https://github.com/vibeunion/supacloud/commit/727847aefd3bf1f3129bab9b11765d4469973ba2))
* **deps:** bump @electric-sql/pglite-pgvector ([#2571](https://github.com/vibeunion/supacloud/issues/2571)) ([48f6efb](https://github.com/vibeunion/supacloud/commit/48f6efb33ce91ac2f064d3ae040cb3b4aa086ca1))
* **deps:** bump @electric-sql/pglite-postgis ([#2584](https://github.com/vibeunion/supacloud/issues/2584)) ([86ab176](https://github.com/vibeunion/supacloud/commit/86ab176b55919fe61ba4f567c0d6296ddb39638d))
* **deps:** bump fast-xml-parser in /packages/supacloud-lite ([#2570](https://github.com/vibeunion/supacloud/issues/2570)) ([d8c50b1](https://github.com/vibeunion/supacloud/commit/d8c50b135af5bc7c10fc53b9d888cc6a3acbb067))

## [0.39.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.39.0...supacloud-lite-v0.39.1) (2026-11-10)


### Bug Fixes

* **db:** accept the released ZenStack adapter minor series ([#2542](https://github.com/vibeunion/supacloud/issues/2542)) ([3eb5b81](https://github.com/vibeunion/supacloud/commit/3eb5b813a5a2a328c2776832b7fb5f85b214a2cd))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.38.3...supacloud-lite-v0.39.0) (2026-11-10)


### Features

* **lite:** expose the inbound S3-compatible endpoint in the CLI ([#2535](https://github.com/vibeunion/supacloud/issues/2535)) ([143de0c](https://github.com/vibeunion/supacloud/commit/143de0ce052c3d655288591347a7bcb194580a34))


### Bug Fixes

* **lite:** align edge function routing environment ([#2529](https://github.com/vibeunion/supacloud/issues/2529)) ([d70e074](https://github.com/vibeunion/supacloud/commit/d70e07456716eff64cc3414472cdf87042da5b85))

## [0.38.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.38.2...supacloud-lite-v0.38.3) (2026-11-07)


### Miscellaneous Chores

* release main ([#2482](https://github.com/vibeunion/supacloud/issues/2482)) ([583c818](https://github.com/vibeunion/supacloud/commit/583c8182fc0f133c307bbe985b5a40a55fe3735d))

## [0.38.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.38.1...supacloud-lite-v0.38.2) (2026-11-07)


### Miscellaneous Chores

* release main ([#2477](https://github.com/vibeunion/supacloud/issues/2477)) ([b3fccc5](https://github.com/vibeunion/supacloud/commit/b3fccc5b0fc7e8c375d42303071ae7ce873bece3))

## [0.38.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.38.0...supacloud-lite-v0.38.1) (2026-11-06)


### Bug Fixes

* **lite:** allow uploads with insert-only storage policies ([#2454](https://github.com/vibeunion/supacloud/issues/2454)) ([7b47297](https://github.com/vibeunion/supacloud/commit/7b472971a84f73c3a5bdf821b7c56085efeb28f1))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.37.2...supacloud-lite-v0.38.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))

## [0.37.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.37.1...supacloud-lite-v0.37.2) (2026-11-03)


### Elegance & Refactoring

* **commands:** name command and artifact row columns ([#2418](https://github.com/vibeunion/supacloud/issues/2418)) ([7da4967](https://github.com/vibeunion/supacloud/commit/7da496706a152a3c3cbe7529d46ab4ac6c6b2bf0))
* **workflows:** name workflow row columns ([#2417](https://github.com/vibeunion/supacloud/issues/2417)) ([5e3e9c2](https://github.com/vibeunion/supacloud/commit/5e3e9c20141e0e47ac939888b18cce7f938fabc1))

## [0.37.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.37.0...supacloud-lite-v0.37.1) (2026-11-02)


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.36.0...supacloud-lite-v0.37.0) (2026-11-01)


### Features

* **lite:** add a local Supabase import and compatibility lab ([#2325](https://github.com/vibeunion/supacloud/issues/2325)) ([aa739cb](https://github.com/vibeunion/supacloud/commit/aa739cb0fe47811833294bcfbcb90fded4116b83))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.35.2...supacloud-lite-v0.36.0) (2026-10-31)


### ⚠ BREAKING CHANGES

* **lite:** new native databases and default physical snapshot restores target PostgreSQL 18. Existing PostgreSQL 17 state requires an explicitly selected PostgreSQL 17 installation until logical migration.

### Features

* **lite:** upgrade default native PostgreSQL to 18 ([#2313](https://github.com/vibeunion/supacloud/issues/2313)) ([325ff75](https://github.com/vibeunion/supacloud/commit/325ff75bbc81249bc5fb4c1e8cf249185f1e6065))
* **web-console:** migrate applications page to svadmin ([#2320](https://github.com/vibeunion/supacloud/issues/2320)) ([b643a27](https://github.com/vibeunion/supacloud/commit/b643a279debe862c3feb71e4da10c7d65bdb8769))


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.35.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.35.1...supacloud-lite-v0.35.2) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.35.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.35.0...supacloud-lite-v0.35.1) (2026-10-30)


### Miscellaneous Chores

* **upstream:** sync Supabase SDK, CLI, Realtime and Storage metadata ([#2290](https://github.com/vibeunion/supacloud/issues/2290)) ([fa15832](https://github.com/vibeunion/supacloud/commit/fa1583267a6535f7f45cb0c2a93c62a1c7643643))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.34.0...supacloud-lite-v0.35.0) (2026-10-26)


### Features

* **lite:** add Postrust count strategies and rollback preference ([#2253](https://github.com/vibeunion/supacloud/issues/2253)) ([b87ef01](https://github.com/vibeunion/supacloud/commit/b87ef01f320cb1ed5b94cd16ea0412cf798fe5c9))
* **lite:** add S3-compatible storage endpoint ([#2252](https://github.com/vibeunion/supacloud/issues/2252)) ([37a37b3](https://github.com/vibeunion/supacloud/commit/37a37b3e193cd328a5ef5e852d927b594ad1856f))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.33.2...supacloud-lite-v0.34.0) (2026-10-26)


### Features

* **lite:** add authorized realtime HTTP broadcast ([#2250](https://github.com/vibeunion/supacloud/issues/2250)) ([405747c](https://github.com/vibeunion/supacloud/commit/405747cce8f055c371e8f76c38a862aaf480f94c))
* **lite:** add production readiness doctor checks ([#2249](https://github.com/vibeunion/supacloud/issues/2249)) ([d9f09f2](https://github.com/vibeunion/supacloud/commit/d9f09f2ff797898af9a68d2c261b9d66e0eea001))
* **lite:** add restricted same-origin external auth proxy ([#2247](https://github.com/vibeunion/supacloud/issues/2247)) ([10e420e](https://github.com/vibeunion/supacloud/commit/10e420e700f206a8f190e6d51622c980d867fc68))
* **lite:** add storage status and metrics endpoints ([#2251](https://github.com/vibeunion/supacloud/issues/2251)) ([183b323](https://github.com/vibeunion/supacloud/commit/183b32397006a2b80d9961e7ae26d5779654b064))


### Documentation

* **lite:** add single-node production deployment assets ([#2248](https://github.com/vibeunion/supacloud/issues/2248)) ([1e36554](https://github.com/vibeunion/supacloud/commit/1e36554cbbdbfecbb1e2a4974af560e8fa62124a))

## [0.33.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.33.1...supacloud-lite-v0.33.2) (2026-10-25)


### Bug Fixes

* **lite:** preserve shared realtime presence sessions ([#2242](https://github.com/vibeunion/supacloud/issues/2242)) ([b6cff5a](https://github.com/vibeunion/supacloud/commit/b6cff5a4117a093fb7c75034bf09575eddb74bd8))


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.33.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.33.0...supacloud-lite-v0.33.1) (2026-10-19)


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.32.0...supacloud-lite-v0.33.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.31.3...supacloud-lite-v0.32.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))


### Bug Fixes

* restore 500 MiB body limit defaults ([#2066](https://github.com/vibeunion/supacloud/issues/2066)) ([3290f26](https://github.com/vibeunion/supacloud/commit/3290f26cc70a090904d2b80042ca1d57da6319fe))
* **storage:** align standard upload limit ([#2072](https://github.com/vibeunion/supacloud/issues/2072)) ([5948ba3](https://github.com/vibeunion/supacloud/commit/5948ba3df9acfbf368012fc37ceffa53c7643fb0))

## [0.31.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.31.2...supacloud-lite-v0.31.3) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))
* **lite:** align default storage size limit ([#2053](https://github.com/vibeunion/supacloud/issues/2053)) ([8414234](https://github.com/vibeunion/supacloud/commit/8414234d72fc42440ea1133646d6b11422097a4a))
* **lite:** validate image size metadata ([#2046](https://github.com/vibeunion/supacloud/issues/2046)) ([9ea248e](https://github.com/vibeunion/supacloud/commit/9ea248ecca9cebf5b1bba8b70ea50195613d1f3d))
* **supacloud-lite:** bind email tokens to current account address ([#2047](https://github.com/vibeunion/supacloud/issues/2047)) ([355d08c](https://github.com/vibeunion/supacloud/commit/355d08cdbc7d0d90085a2208557f1decc1d15e82))

## [0.31.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.31.1...supacloud-lite-v0.31.2) (2026-10-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))
* **lite:** preflight image transformation size ([#2037](https://github.com/vibeunion/supacloud/issues/2037)) ([fd0e790](https://github.com/vibeunion/supacloud/commit/fd0e790a18513dfd7fa1682b7e72c0a147f392cc))
* recheck password issuance and align published tool dependencies ([#2039](https://github.com/vibeunion/supacloud/issues/2039)) ([250b1af](https://github.com/vibeunion/supacloud/commit/250b1afef3f78d6dd4ab34e94147f65beb8a8677))

## [0.31.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.31.0...supacloud-lite-v0.31.1) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.30.0...supacloud-lite-v0.31.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))
* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))
* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))
* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))
* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))
* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))
* **lite:** add offline auth user provisioning ([#1911](https://github.com/vibeunion/supacloud/issues/1911)) ([e9c8931](https://github.com/vibeunion/supacloud/commit/e9c89319cf39d9fe2d71ceac9ab76e6856bb5d84))
* **lite:** bundle PostgreSQL extension parity set ([#1849](https://github.com/vibeunion/supacloud/issues/1849)) ([233fb1b](https://github.com/vibeunion/supacloud/commit/233fb1bb9d52673a7f38d77d47e8c1e6c0b7c5e4))
* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))
* reduce approval infrastructure wiring and reuse business contracts ([#1948](https://github.com/vibeunion/supacloud/issues/1948)) ([7c68543](https://github.com/vibeunion/supacloud/commit/7c6854338968209c2bbd658782224db238650aeb))


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))
* integrate reviewed customer, auth and release repairs ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))
* **lite:** classify PL/pgSQL failures as server errors ([#1986](https://github.com/vibeunion/supacloud/issues/1986)) ([27c5e29](https://github.com/vibeunion/supacloud/commit/27c5e29b351e2b6bc0d3da55a1ccb6607e4e06a5))
* **lite:** close backend after startup failure ([#1903](https://github.com/vibeunion/supacloud/issues/1903)) ([3de47be](https://github.com/vibeunion/supacloud/commit/3de47be7821072b88563d51ee388bf76062040f4))
* **lite:** enforce read-only table and view requests ([#1941](https://github.com/vibeunion/supacloud/issues/1941)) ([d726716](https://github.com/vibeunion/supacloud/commit/d726716a1492a5a581f99a1aa40f15a1125a23aa))
* **lite:** enforce RPC transaction access modes ([#1936](https://github.com/vibeunion/supacloud/issues/1936)) ([fb90dcc](https://github.com/vibeunion/supacloud/commit/fb90dcc43ed49a45656e1877493eaa641ef494da))
* **lite:** normalize filesystem storage roots ([#1902](https://github.com/vibeunion/supacloud/issues/1902)) ([f1b5141](https://github.com/vibeunion/supacloud/commit/f1b5141c1e831e68aaf94b505909c9e4942a42df))
* **lite:** preserve single-column table RPC responses ([#1971](https://github.com/vibeunion/supacloud/issues/1971)) ([63edb93](https://github.com/vibeunion/supacloud/commit/63edb937322130796260a1284c09cc895735214e))
* **lite:** reject ineligible password logins ([#1998](https://github.com/vibeunion/supacloud/issues/1998)) ([479e967](https://github.com/vibeunion/supacloud/commit/479e96719209f7aed26c44663d78e1442a7097f0))
* **lite:** report effective local auth configuration in doctor ([#1907](https://github.com/vibeunion/supacloud/issues/1907)) ([c167617](https://github.com/vibeunion/supacloud/commit/c1676176bdd5a2c057114474186570b7e6d5d0dd))
* **lite:** resolve RPC overloads using required arguments ([#1967](https://github.com/vibeunion/supacloud/issues/1967)) ([e00ffaf](https://github.com/vibeunion/supacloud/commit/e00ffafd41aa52c8f14c2e81f3bb8a8914b336c8))
* **lite:** roll back rejected singular REST writes ([#1925](https://github.com/vibeunion/supacloud/issues/1925)) ([0af235d](https://github.com/vibeunion/supacloud/commit/0af235d55a3619ffd150e4b16751a27a32d1f2e0))
* pin Elysia 2 beta compatibility boundary ([#1467](https://github.com/vibeunion/supacloud/issues/1467)) ([bdb2a2e](https://github.com/vibeunion/supacloud/commit/bdb2a2e658cae4160f2a774b5c459d1a2d8fb601))
* **worker:** ship reviewed PGMQ job controls and concurrency repairs ([#1689](https://github.com/vibeunion/supacloud/issues/1689)) ([e283915](https://github.com/vibeunion/supacloud/commit/e283915e66e119b75ad1b909e18816270b5d01e3))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))
* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))
* release main ([#1474](https://github.com/vibeunion/supacloud/issues/1474)) ([6255eb7](https://github.com/vibeunion/supacloud/commit/6255eb7e7eefc4ee5cd06bef05d4c81a29be706a))
* release main ([#1484](https://github.com/vibeunion/supacloud/issues/1484)) ([41b3e72](https://github.com/vibeunion/supacloud/commit/41b3e72d25dd8b1ea1d3dea5b75c90bdea9be797))
* release main ([#1561](https://github.com/vibeunion/supacloud/issues/1561)) ([3ee71e3](https://github.com/vibeunion/supacloud/commit/3ee71e301e7a5499780b45ec6c64e53698000029))
* release main ([#1609](https://github.com/vibeunion/supacloud/issues/1609)) ([b52c79c](https://github.com/vibeunion/supacloud/commit/b52c79ceda912786f1299ae2d618172f9252607a))
* release main ([#1647](https://github.com/vibeunion/supacloud/issues/1647)) ([9afdb5c](https://github.com/vibeunion/supacloud/commit/9afdb5c348a2e87169e8898b3842091bb8f1ddea))
* release main ([#1657](https://github.com/vibeunion/supacloud/issues/1657)) ([1a3f7ff](https://github.com/vibeunion/supacloud/commit/1a3f7ff901f05dda38ed4827d70a91a4acccd8b3))
* release main ([#1668](https://github.com/vibeunion/supacloud/issues/1668)) ([a7ce18b](https://github.com/vibeunion/supacloud/commit/a7ce18b73e0a2e93df664fb8da08cd40f3bdae82))
* release main ([#1691](https://github.com/vibeunion/supacloud/issues/1691)) ([2d47123](https://github.com/vibeunion/supacloud/commit/2d47123013522350129d49480ce6d132595976db))
* release main ([#1695](https://github.com/vibeunion/supacloud/issues/1695)) ([2b9da10](https://github.com/vibeunion/supacloud/commit/2b9da1004b8cc1fd78cfcad79110d5c5eba5349d))
* release main ([#1743](https://github.com/vibeunion/supacloud/issues/1743)) ([dcbf82c](https://github.com/vibeunion/supacloud/commit/dcbf82c29fb6de94bd6be0c37df20662a6861b2e))
* release main ([#1747](https://github.com/vibeunion/supacloud/issues/1747)) ([cbdf2a4](https://github.com/vibeunion/supacloud/commit/cbdf2a426aeb5a405a4d27820fdfb51dd489b93a))
* release main ([#1767](https://github.com/vibeunion/supacloud/issues/1767)) ([d31bf06](https://github.com/vibeunion/supacloud/commit/d31bf06a2bfbdb353554a44576d0c54685f46193))
* release main ([#1825](https://github.com/vibeunion/supacloud/issues/1825)) ([4819f95](https://github.com/vibeunion/supacloud/commit/4819f95ae7ce722b58f4858261c100c448c9975e))
* release main ([#1857](https://github.com/vibeunion/supacloud/issues/1857)) ([6b98454](https://github.com/vibeunion/supacloud/commit/6b9845403733f7ffac7711587982979d928702b2))
* release main ([#1890](https://github.com/vibeunion/supacloud/issues/1890)) ([8b88c00](https://github.com/vibeunion/supacloud/commit/8b88c00e4eb523203520757219be1bc42e45e44d))
* release main ([#1904](https://github.com/vibeunion/supacloud/issues/1904)) ([c9dc22b](https://github.com/vibeunion/supacloud/commit/c9dc22b89383eefffe11ae4cfa6df57114165a78))
* release main ([#1909](https://github.com/vibeunion/supacloud/issues/1909)) ([e6590d5](https://github.com/vibeunion/supacloud/commit/e6590d539d92bd99a31e91f9a48f98d0d5a177a5))
* release main ([#1930](https://github.com/vibeunion/supacloud/issues/1930)) ([2a0a7fa](https://github.com/vibeunion/supacloud/commit/2a0a7fa8ad5c2d88bd8b9ce76b9a6a1744428eb4))
* release main ([#1937](https://github.com/vibeunion/supacloud/issues/1937)) ([c63b5dd](https://github.com/vibeunion/supacloud/commit/c63b5dd722571e884dbbca379781ecf44542d643))
* release main ([#1944](https://github.com/vibeunion/supacloud/issues/1944)) ([206d711](https://github.com/vibeunion/supacloud/commit/206d711a0012bad9465283f2f2bfc5f4eb80d269))
* release main ([#1952](https://github.com/vibeunion/supacloud/issues/1952)) ([1693369](https://github.com/vibeunion/supacloud/commit/1693369010c63e77de8012d0a8acd7b116def94c))
* release main ([#1955](https://github.com/vibeunion/supacloud/issues/1955)) ([1d93a49](https://github.com/vibeunion/supacloud/commit/1d93a491a8ee2b514e18b802db71233c4535bc23))
* release main ([#1969](https://github.com/vibeunion/supacloud/issues/1969)) ([89ba2f7](https://github.com/vibeunion/supacloud/commit/89ba2f77a0f8831cd4be3aa9ccca81886ec3bfb0))
* release main ([#1982](https://github.com/vibeunion/supacloud/issues/1982)) ([02cb9a7](https://github.com/vibeunion/supacloud/commit/02cb9a7011588e7d02e22a84f972c324e4983de4))
* release main ([#1988](https://github.com/vibeunion/supacloud/issues/1988)) ([e1b912d](https://github.com/vibeunion/supacloud/commit/e1b912df24c27cf822d1f82df6561248783abbb5))
* release main ([#1999](https://github.com/vibeunion/supacloud/issues/1999)) ([af2a885](https://github.com/vibeunion/supacloud/commit/af2a885e70d8baf3bad4cc3c8264efe62b87d8e9))
* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))
* unify project licensing under Apache-2.0 ([#1566](https://github.com/vibeunion/supacloud/issues/1566)) ([36dd377](https://github.com/vibeunion/supacloud/commit/36dd37796147a5e7051534d6d9535f13ad881a93))
* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))
* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.5...supacloud-lite-v0.30.0) (2026-10-17)


### Features

* add configurable image-transformation input and output limits with a 500 MiB default and maximum ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Bug Fixes

* enforce account eligibility consistently for bearer, email, OAuth and refresh authentication ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))
* prepare isolated package artifacts against the current database dependency ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Dependencies

* align the published @supacloud/db dependency to 0.18.1.

## [0.29.5](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.4...supacloud-lite-v0.29.5) (2026-10-16)


### Bug Fixes

* **lite:** reject ineligible password logins ([#1998](https://github.com/vibeunion/supacloud/issues/1998)) ([479e967](https://github.com/vibeunion/supacloud/commit/479e96719209f7aed26c44663d78e1442a7097f0))

## [0.29.4](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.3...supacloud-lite-v0.29.4) (2026-10-16)


### Bug Fixes

* **lite:** classify PL/pgSQL failures as server errors ([#1986](https://github.com/vibeunion/supacloud/issues/1986)) ([27c5e29](https://github.com/vibeunion/supacloud/commit/27c5e29b351e2b6bc0d3da55a1ccb6607e4e06a5))

## [0.29.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.2...supacloud-lite-v0.29.3) (2026-10-16)


### Bug Fixes

* **lite:** preserve single-column table RPC responses ([#1971](https://github.com/vibeunion/supacloud/issues/1971)) ([63edb93](https://github.com/vibeunion/supacloud/commit/63edb937322130796260a1284c09cc895735214e))

## [0.29.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.1...supacloud-lite-v0.29.2) (2026-10-15)


### Bug Fixes

* **lite:** resolve RPC overloads using required arguments ([#1967](https://github.com/vibeunion/supacloud/issues/1967)) ([e00ffaf](https://github.com/vibeunion/supacloud/commit/e00ffafd41aa52c8f14c2e81f3bb8a8914b336c8))

## [0.29.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.29.0...supacloud-lite-v0.29.1) (2026-10-15)


### Bug Fixes

* **lite:** enforce read-only table and view requests ([#1941](https://github.com/vibeunion/supacloud/issues/1941)) ([d726716](https://github.com/vibeunion/supacloud/commit/d726716a1492a5a581f99a1aa40f15a1125a23aa))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.28.3...supacloud-lite-v0.29.0) (2026-10-15)


### Features

* reduce approval infrastructure wiring and reuse business contracts ([#1948](https://github.com/vibeunion/supacloud/issues/1948)) ([7c68543](https://github.com/vibeunion/supacloud/commit/7c6854338968209c2bbd658782224db238650aeb))

## [0.28.3](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.28.2...supacloud-lite-v0.28.3) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.28.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.28.1...supacloud-lite-v0.28.2) (2026-10-15)


### Bug Fixes

* **lite:** enforce RPC transaction access modes ([#1936](https://github.com/vibeunion/supacloud/issues/1936)) ([fb90dcc](https://github.com/vibeunion/supacloud/commit/fb90dcc43ed49a45656e1877493eaa641ef494da))

## [0.28.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.28.0...supacloud-lite-v0.28.1) (2026-10-15)


### Bug Fixes

* **lite:** roll back rejected singular REST writes ([#1925](https://github.com/vibeunion/supacloud/issues/1925)) ([0af235d](https://github.com/vibeunion/supacloud/commit/0af235d55a3619ffd150e4b16751a27a32d1f2e0))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.27.1...supacloud-lite-v0.28.0) (2026-10-14)


### Features

* **lite:** add offline auth user provisioning ([#1911](https://github.com/vibeunion/supacloud/issues/1911)) ([e9c8931](https://github.com/vibeunion/supacloud/commit/e9c89319cf39d9fe2d71ceac9ab76e6856bb5d84))


### Bug Fixes

* **lite:** normalize filesystem storage roots ([#1902](https://github.com/vibeunion/supacloud/issues/1902)) ([f1b5141](https://github.com/vibeunion/supacloud/commit/f1b5141c1e831e68aaf94b505909c9e4942a42df))
* **lite:** report effective local auth configuration in doctor ([#1907](https://github.com/vibeunion/supacloud/issues/1907)) ([c167617](https://github.com/vibeunion/supacloud/commit/c1676176bdd5a2c057114474186570b7e6d5d0dd))

## [0.27.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.27.0...supacloud-lite-v0.27.1) (2026-10-14)


### Bug Fixes

* **lite:** close backend after startup failure ([#1903](https://github.com/vibeunion/supacloud/issues/1903)) ([3de47be](https://github.com/vibeunion/supacloud/commit/3de47be7821072b88563d51ee388bf76062040f4))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.26.0...supacloud-lite-v0.27.0) (2026-10-14)


### Features

* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.25.1...supacloud-lite-v0.26.0) (2026-10-12)


### Features

* **lite:** bundle PostgreSQL extension parity set ([#1849](https://github.com/vibeunion/supacloud/issues/1849)) ([233fb1b](https://github.com/vibeunion/supacloud/commit/233fb1bb9d52673a7f38d77d47e8c1e6c0b7c5e4))

## [0.25.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.25.0...supacloud-lite-v0.25.1) (2026-10-11)


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.24.0...supacloud-lite-v0.25.0) (2026-10-10)


### Features

* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.23.0...supacloud-lite-v0.24.0) (2026-10-10)


### Features

* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.22.1...supacloud-lite-v0.23.0) (2026-10-09)


### Features

* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))

## [0.22.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.22.0...supacloud-lite-v0.22.1) (2026-10-08)


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.22.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.21.1...supacloud-lite-v0.22.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))


### Bug Fixes

* **worker:** ship reviewed PGMQ job controls and concurrency repairs ([#1689](https://github.com/vibeunion/supacloud/issues/1689)) ([e283915](https://github.com/vibeunion/supacloud/commit/e283915e66e119b75ad1b909e18816270b5d01e3))

## [0.21.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.21.0...supacloud-lite-v0.21.1) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.21.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.20.0...supacloud-lite-v0.21.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))

## [0.20.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.19.0...supacloud-lite-v0.20.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))

## [0.19.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.18.0...supacloud-lite-v0.19.0) (2026-10-03)


### Features

* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))

## [0.18.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.17.2...supacloud-lite-v0.18.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))


### Miscellaneous Chores

* unify project licensing under Apache-2.0 ([#1566](https://github.com/vibeunion/supacloud/issues/1566)) ([36dd377](https://github.com/vibeunion/supacloud/commit/36dd37796147a5e7051534d6d9535f13ad881a93))

## [0.17.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.17.1...supacloud-lite-v0.17.2) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.17.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.17.0...supacloud-lite-v0.17.1) (2026-09-28)


### Bug Fixes

* pin Elysia 2 beta compatibility boundary ([#1467](https://github.com/vibeunion/supacloud/issues/1467)) ([bdb2a2e](https://github.com/vibeunion/supacloud/commit/bdb2a2e658cae4160f2a774b5c459d1a2d8fb601))

## [0.17.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.16.1...supacloud-lite-v0.17.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.16.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.16.0...supacloud-lite-v0.16.1) (2026-09-15)


### Bug Fixes

* **release:** retry npm view after a just-published sibling ([a9576cd](https://github.com/vibeunion/supacloud/commit/a9576cd8b76cf99ebb73bada7bbcb3351148099c))

## [0.16.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.15.1...supacloud-lite-v0.16.0) (2026-09-14)


### Features

* **auth:** add project OAuth Server console and GoTrue admin proxy ([#1293](https://github.com/vibeunion/supacloud/issues/1293)) ([2cbc565](https://github.com/vibeunion/supacloud/commit/2cbc5657ee59d173869cbf36d979b14babd81e56))
* **management-api:** add PGMQ queue settings, batch ingestion, and queue governance ([#1291](https://github.com/vibeunion/supacloud/issues/1291)) ([8362642](https://github.com/vibeunion/supacloud/commit/8362642267c18f92beee2e3f5833eef3945651a0))
* **supacloud-js:** add durable workflow, command, artifact, and queue RPC client ([#1290](https://github.com/vibeunion/supacloud/issues/1290)) ([0183c74](https://github.com/vibeunion/supacloud/commit/0183c7441988902fcad98b25bd80b8cb15d254de))

## [0.15.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.15.0...supacloud-lite-v0.15.1) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.15.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.14.0...supacloud-lite-v0.15.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **commands:** HTTP JSON methods return unknown unless decoded through a contract; writes default to no replay. Durable adapters require explicit authorization and input codecs. See docs/command-migration.md for import, auth, schema, and deployment migration steps.

### Features

* **commands:** unify durable execution with existing workflows ([#1243](https://github.com/vibeunion/supacloud/issues/1243)) ([6da15d4](https://github.com/vibeunion/supacloud/commit/6da15d459e1883ab94e240834200a57e9a41676b))

## [0.14.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.13.0...supacloud-lite-v0.14.0) (2026-09-09)


### Features

* **lite:** align runtime contracts and support real pg_graphql ([#1231](https://github.com/vibeunion/supacloud/issues/1231)) ([9dec0ce](https://github.com/vibeunion/supacloud/commit/9dec0ceca8f0457cd8f514506c4660b5148226b3))

## [0.13.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.12.2...supacloud-lite-v0.13.0) (2026-09-05)


### Features

* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))

## [0.12.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.12.1...supacloud-lite-v0.12.2) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.12.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.12.0...supacloud-lite-v0.12.1) (2026-09-04)


### Miscellaneous Chores

* **deps:** bump supabase-js, ts-morph and type definitions ([#1129](https://github.com/vibeunion/supacloud/issues/1129)) ([c56c38e](https://github.com/vibeunion/supacloud/commit/c56c38e54d3b293a9a86359d79a2f3ff1db7da64))

## [0.12.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.11.0...supacloud-lite-v0.12.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))

## [0.11.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.10.0...supacloud-lite-v0.11.0) (2026-09-02)


### Features

* **app:** add command governance boundaries ([#1104](https://github.com/vibeunion/supacloud/issues/1104)) ([48b6f4f](https://github.com/vibeunion/supacloud/commit/48b6f4f1dc9c8f474faa325172ee9f20b42d8332))
* **lite:** add read-only db check against the live catalog ([#1100](https://github.com/vibeunion/supacloud/issues/1100)) ([f5b2efd](https://github.com/vibeunion/supacloud/commit/f5b2efd7635a72c5b21fb9197f1fe2da5bc5a3f6))
* **lite:** add response body limits and EdgeRuntime.waitUntil support ([#1099](https://github.com/vibeunion/supacloud/issues/1099)) ([4500d9d](https://github.com/vibeunion/supacloud/commit/4500d9d4abc291b7e76add4a6f936463ff9c6d08))
* **lite:** enforce function limits and capability declarations locally ([#1097](https://github.com/vibeunion/supacloud/issues/1097)) ([1ec0cfb](https://github.com/vibeunion/supacloud/commit/1ec0cfb43226ed2b3b5d4246d55b7cd8b7504a91))

## [0.10.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.9.2...supacloud-lite-v0.10.0) (2026-09-02)


### Features

* **lite:** support Elysia/Hono framework functions with function-local routing ([#1093](https://github.com/vibeunion/supacloud/issues/1093)) ([e92dbea](https://github.com/vibeunion/supacloud/commit/e92dbeaacb4386d17f64985b74f97b146090bbf9))

## [0.9.2](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.9.1...supacloud-lite-v0.9.2) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.9.1](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.9.0...supacloud-lite-v0.9.1) (2026-08-23)


### Miscellaneous Chores

* **runtime:** upgrade Bun to 1.4.0 ([a1e4178](https://github.com/vibeunion/supacloud/commit/a1e4178c6a02127e4b71b0976d0f34a5a7940061))

## [0.9.0](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.8.5...supacloud-lite-v0.9.0) (2026-08-20)


### Features

* complete Lite application primitives and PowerSync profile ([#1017](https://github.com/vibeunion/supacloud/issues/1017)) ([134444f](https://github.com/vibeunion/supacloud/commit/134444f98d310f65bf376be1ef7bb92445701b6b))

## [0.8.5](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.8.4...supacloud-lite-v0.8.5) (2026-08-18)


### Bug Fixes

* resolve all GitHub Code Quality findings ([#952](https://github.com/vibeunion/supacloud/issues/952)) ([df0fb0c](https://github.com/vibeunion/supacloud/commit/df0fb0c53eb9a6424565bf39f1ce2f00ace429f1))

## [0.8.4](https://github.com/vibeunion/supacloud/compare/supacloud-lite-v0.8.3...supacloud-lite-v0.8.4) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.8.3](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.8.2...supacloud-lite-v0.8.3) (2026-08-15)


### Bug Fixes

* **lite:** detect glibc in standalone runtime ([#925](https://github.com/zuohuadong/supacloud/issues/925)) ([c18f0f6](https://github.com/zuohuadong/supacloud/commit/c18f0f6ee86e488a7c603e13416e794060f2012d))

## [0.8.2](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.8.1...supacloud-lite-v0.8.2) (2026-08-15)


### Bug Fixes

* **lite:** support mirrored native postgres downloads ([#916](https://github.com/zuohuadong/supacloud/issues/916)) ([48224b7](https://github.com/zuohuadong/supacloud/commit/48224b7b067fcc56b3be8059301525cebeefb98d))

## [0.8.1](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.8.0...supacloud-lite-v0.8.1) (2026-08-15)


### Bug Fixes

* **lite:** complete extended auth compatibility ([#912](https://github.com/zuohuadong/supacloud/issues/912)) ([dd657f5](https://github.com/zuohuadong/supacloud/commit/dd657f5b52f2f3d65c0178f76fd78d027c153c5a))

## [0.8.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.7.3...supacloud-lite-v0.8.0) (2026-08-15)


### Features

* add project-scoped durable workflows ([#901](https://github.com/zuohuadong/supacloud/issues/901)) ([af4fbc2](https://github.com/zuohuadong/supacloud/commit/af4fbc257f18431f1ba68854ac8bdde03ec3af96))
* **lite:** add native engine and image transform caching ([#909](https://github.com/zuohuadong/supacloud/issues/909)) ([631f575](https://github.com/zuohuadong/supacloud/commit/631f5758c7bb6649678465a62d229f0a0e0528dd))


### Bug Fixes

* **lite:** keep inspection commands read-only ([#900](https://github.com/zuohuadong/supacloud/issues/900)) ([9437b80](https://github.com/zuohuadong/supacloud/commit/9437b808cd8a376f779d2391da25661f938047f2))

## [0.7.3](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.7.2...supacloud-lite-v0.7.3) (2026-08-14)


### Bug Fixes

* **lite:** load fetch-object edge functions ([#897](https://github.com/zuohuadong/supacloud/issues/897)) ([149e430](https://github.com/zuohuadong/supacloud/commit/149e4300ab17c0627e2f89990aabed9b7605b7cf))
* **lite:** skip request log for auth health probe ([#898](https://github.com/zuohuadong/supacloud/issues/898)) ([618d31c](https://github.com/zuohuadong/supacloud/commit/618d31c652ed1ec7b1ec6a9462e468ce1b7aa7b3))

## [0.7.2](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.7.1...supacloud-lite-v0.7.2) (2026-08-14)


### Bug Fixes

* **lite:** expose auth health probe ([#895](https://github.com/zuohuadong/supacloud/issues/895)) ([2a2930d](https://github.com/zuohuadong/supacloud/commit/2a2930d75acdcd44216bb60e89701b092e4fd352))

## [0.7.1](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.7.0...supacloud-lite-v0.7.1) (2026-08-11)


### Bug Fixes

* **lite:** bound standalone subprocess collection ([#827](https://github.com/zuohuadong/supacloud/issues/827)) ([4c37c33](https://github.com/zuohuadong/supacloud/commit/4c37c3325391de11ff6224b0297eb211a3627f5a))
* **lite:** guard db reset on uninitialized state ([#826](https://github.com/zuohuadong/supacloud/issues/826)) ([1e45f5f](https://github.com/zuohuadong/supacloud/commit/1e45f5fdd0cda0dbe238043526eb8d5ab8ebf1e1))
* **lite:** keep project API keys stable ([#817](https://github.com/zuohuadong/supacloud/issues/817)) ([80c5818](https://github.com/zuohuadong/supacloud/commit/80c581846a91654268af2b745f9a7d3d01ab8d5e))

## [0.7.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.6.0...supacloud-lite-v0.7.0) (2026-08-11)


### Features

* **lite:** support admin magic link verification ([#788](https://github.com/zuohuadong/supacloud/issues/788)) ([97defa0](https://github.com/zuohuadong/supacloud/commit/97defa0e3ba875d1bd0363f9f64df02a089238ff))

## [0.6.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.10...supacloud-lite-v0.6.0) (2026-08-11)


### Features

* **lite:** add secure phone OTP compatibility ([#790](https://github.com/zuohuadong/supacloud/issues/790)) ([b16b88d](https://github.com/zuohuadong/supacloud/commit/b16b88d36629fbb47e8afbfc25d2e75abf59b234))


### Bug Fixes

* **lite:** support storage owner_id compatibility ([#787](https://github.com/zuohuadong/supacloud/issues/787)) ([5fe92ea](https://github.com/zuohuadong/supacloud/commit/5fe92ea141a8fdc9328708ff8e2b565529fd8393))

## [0.5.10](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.9...supacloud-lite-v0.5.10) (2026-08-10)


### Bug Fixes

* **lite:** default PGlite timezone to UTC ([#793](https://github.com/zuohuadong/supacloud/issues/793)) ([e79cb42](https://github.com/zuohuadong/supacloud/commit/e79cb421e970f94a06df01d4e325f75960803c6d))
* **lite:** delegate function CORS preflights ([#792](https://github.com/zuohuadong/supacloud/issues/792)) ([5dd5f0f](https://github.com/zuohuadong/supacloud/commit/5dd5f0f290c6edf81c335bda8cdc27e857d4eabd))
* **lite:** respect project function execution grants ([#795](https://github.com/zuohuadong/supacloud/issues/795)) ([becd0ec](https://github.com/zuohuadong/supacloud/commit/becd0ecc5cc255777a225d9378b5cd3135136fce))

## [0.5.9](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.8...supacloud-lite-v0.5.9) (2026-08-09)


### Miscellaneous Chores

* **deps:** upgrade dependencies and remove svadmin patch ([6215cb7](https://github.com/zuohuadong/supacloud/commit/6215cb7091a4d0f3dbca754984931fb5aa0e2181))

## [0.5.8](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.7...supacloud-lite-v0.5.8) (2026-08-05)


### Bug Fixes

* **lite:** actionable hint when storage upload is denied by RLS ([2de9601](https://github.com/zuohuadong/supacloud/commit/2de96016c802f43a588e22e4dacc91d4efdaa1f3))

## [0.5.7](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.6...supacloud-lite-v0.5.7) (2026-08-05)


### Bug Fixes

* **lite:** rename internal runtime identities ([a8183d6](https://github.com/zuohuadong/supacloud/commit/a8183d6c9dd9a726e416698f5039be86ef6a3b0c))

## [0.5.6](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.5...supacloud-lite-v0.5.6) (2026-08-04)


### Documentation

* **lite:** add bilingual Chinese/English README ([2b31e87](https://github.com/zuohuadong/supacloud/commit/2b31e8778389200b1077d77e7b1e9999db57d848))

## [0.5.5](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.4...supacloud-lite-v0.5.5) (2026-08-03)


### Bug Fixes

* **lite:** exit Windows CLI after cleanup ([579a714](https://github.com/zuohuadong/supacloud/commit/579a7147a2007885ddcaaabc0123ba10866187a5))
* **lite:** exit Windows CLI after cleanup ([17fe71e](https://github.com/zuohuadong/supacloud/commit/17fe71e23bdd2b1c79de3fbc7ec54fe3432981d1))
* **lite:** keep Windows CLI alive through cleanup ([2032834](https://github.com/zuohuadong/supacloud/commit/20328342240321c1f9267b307d9e546849fed85a))

## [0.5.4](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.3...supacloud-lite-v0.5.4) (2026-08-02)


### Bug Fixes

* **lite:** await realtime listener shutdown ([797699b](https://github.com/zuohuadong/supacloud/commit/797699bcc8b0fcaafccf076acec3c8a49a7ee447))
* **lite:** ignore stale background timer callbacks ([004ba74](https://github.com/zuohuadong/supacloud/commit/004ba74bf3f7970377fc743368d45cf4b6837da4))
* **lite:** skip runtime services for utility commands ([050576e](https://github.com/zuohuadong/supacloud/commit/050576ebcf0a25a0ddd28db020eca759c2521753))

## [0.5.3](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.2...supacloud-lite-v0.5.3) (2026-08-02)


### Bug Fixes

* **lite:** drain active background services before shutdown ([af0546d](https://github.com/zuohuadong/supacloud/commit/af0546d8b9cd15b21d61c8d953f9deed27dc9bff))

## [0.5.2](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.1...supacloud-lite-v0.5.2) (2026-07-30)


### Bug Fixes

* **lite:** release shadow backend after lock conflicts ([c44e7a3](https://github.com/zuohuadong/supacloud/commit/c44e7a3c17f3a2d1ae9f285f7f9ad5187ebd178b))

## [0.5.1](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.5.0...supacloud-lite-v0.5.1) (2026-07-30)


### Bug Fixes

* make Lite Windows shutdown verification reliable ([#650](https://github.com/zuohuadong/supacloud/issues/650)) ([c208006](https://github.com/zuohuadong/supacloud/commit/c208006aa49839562dda5b0fe1419f183ceb5b12))
* stabilize Lite shutdown and Studio interactions ([a4d6f19](https://github.com/zuohuadong/supacloud/commit/a4d6f19db6c4aa71702fccec83bfbdd2a0c8b2b1))

## [0.5.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.4.0...supacloud-lite-v0.5.0) (2026-07-29)


### Features

* **lite:** build standalone single-file binaries with embedded PGlite assets ([#644](https://github.com/zuohuadong/supacloud/issues/644)) ([50da574](https://github.com/zuohuadong/supacloud/commit/50da574a4643fba9d5027464b501e18afe79926b))

## [0.4.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.3.0...supacloud-lite-v0.4.0) (2026-07-29)


### Features

* **lite:** align auth queue and cache compatibility ([f6efcd3](https://github.com/zuohuadong/supacloud/commit/f6efcd3168392f96b36ad4a9b89fafd379f523a4))


### Bug Fixes

* resolve remaining reported runtime and console issues ([5fda9f0](https://github.com/zuohuadong/supacloud/commit/5fda9f0960fe7c1a03765f69cc59ebe847016a2c))
* resolve reported console and Lite issues ([781fba4](https://github.com/zuohuadong/supacloud/commit/781fba47412ed44272dc355d484c9d2c283151c9))

## [0.3.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.2.0...supacloud-lite-v0.3.0) (2026-07-28)


### Features

* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* harden Supabase Cloud compatibility ([ab64374](https://github.com/zuohuadong/supacloud/commit/ab643743b058ad08a0d32c124d26bed0863db397))


### Bug Fixes

* use installed TypeScript in Lite smoke ([8a64050](https://github.com/zuohuadong/supacloud/commit/8a64050833c47778e931067f8f30e541141256bf))


### Documentation

* **lite:** document snapshot archive dependency ([1c0a8cc](https://github.com/zuohuadong/supacloud/commit/1c0a8cccc4e6cbb0804c7badf6573d6d986c2528))

## [0.2.0](https://github.com/zuohuadong/supacloud/compare/supacloud-lite-v0.1.0...supacloud-lite-v0.2.0) (2026-07-28)


### Features

* **lite:** support image transforms and S3 storage ([7dbe7c7](https://github.com/zuohuadong/supacloud/commit/7dbe7c7d2972be5dac1e6c6597eafdcc6234a92a))


### Bug Fixes

* **lite:** preserve npm cli bin entry ([c208fee](https://github.com/zuohuadong/supacloud/commit/c208fee7b052377fd378bae99211dd55cdeea0f2))

## 0.1.0 (2026-07-27)


### Features

* **lite:** add SupaCloud Lite single-project PGlite runtime ([#602](https://github.com/zuohuadong/supacloud/issues/602)) ([a98ae0d](https://github.com/zuohuadong/supacloud/commit/a98ae0dfb31060348db4752b92ad39da13bc6793))


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## 0.1.0

- Initial Bun-native single-project SupaCloud Lite implementation using PGlite.
