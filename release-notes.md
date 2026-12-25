:robot: I have created a release *beep* *boop*
---


<details><summary>cli: 0.160.0</summary>

## [0.160.0](https://github.com/vibeunion/supacloud/compare/cli-v0.159.2...cli-v0.160.0) (2026-12-25)


### Features

* add permission catalog manifest sync and soft validation ([#3167](https://github.com/vibeunion/supacloud/issues/3167)) ([ca7849c](https://github.com/vibeunion/supacloud/commit/ca7849ceff38827d5879fa225104149106290f38))
* add Round-2 Vibecoding 3-tier FSM, hybrid RRF search, [@pii](https://github.com/pii) auto-weaving, snapshot lock, @Job pgmq, and live MCP resources ([#3142](https://github.com/vibeunion/supacloud/issues/3142)) ([fb21042](https://github.com/vibeunion/supacloud/commit/fb21042db9434f3dffc49d6fef84fcd7b7e39ab3))
* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))
* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* **ai-gateway:** add declarative provider, MCP guard, async batch usage sink, CLI schema, and PG ledger contracts ([#3397](https://github.com/vibeunion/supacloud/issues/3397)) ([673f309](https://github.com/vibeunion/supacloud/commit/673f309ae8b8ca2a84f0baaabf8de3f60eab4c36))
* **app,compiler,cli:** complete Metalama 2027.0 compile-time ceiling convergence (SC4051, SC4052, SC4249, TypeFabric) ([#3512](https://github.com/vibeunion/supacloud/issues/3512)) ([6a442b6](https://github.com/vibeunion/supacloud/commit/6a442b6d48630de3ebef9efd7c06d466f75b94e1))
* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))
* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))
* **cli:** add ship deploy --dry-run ([#3061](https://github.com/vibeunion/supacloud/issues/3061)) ([5635706](https://github.com/vibeunion/supacloud/commit/56357064a38803739af92501865b7e11f70ffa1f))
* **cli:** allow opting out of generic migration RLS preflight ([#3054](https://github.com/vibeunion/supacloud/issues/3054)) ([86464e1](https://github.com/vibeunion/supacloud/commit/86464e1fba0dcdce8d00a964300a40293bf22e7b))
* **cli:** declare background_routes and schedule policy, and unbreak ship deploy ([#3078](https://github.com/vibeunion/supacloud/issues/3078)) ([befbd02](https://github.com/vibeunion/supacloud/commit/befbd023f1cc9620ec8db3307db3f8e3a3ed14b3))
* **cli:** read-only deploy plan in ship preflight + Wrangler-alignment scope ([#3060](https://github.com/vibeunion/supacloud/issues/3060)) ([1ece26e](https://github.com/vibeunion/supacloud/commit/1ece26ebb55d5da0e0f89100664f286bc082f0f6))
* **compiler,cli,standalone:** add client env governance, Vite preset, runtime config, and built OIDC smoke ([#3509](https://github.com/vibeunion/supacloud/issues/3509)) ([2b49925](https://github.com/vibeunion/supacloud/commit/2b499253738f019ddeb4e1c4de6268cec155c56b))
* **compiler,db:** add Metalama fabrics, aspect ordering/eligibility, and data-plane contracts ([#3427](https://github.com/vibeunion/supacloud/issues/3427)) ([0db5df0](https://github.com/vibeunion/supacloud/commit/0db5df0b3bc184d93dae1e032f5ffe02a73945a2))
* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))
* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))
* **compiler:** add offline database governance checks ([#3165](https://github.com/vibeunion/supacloud/issues/3165)) ([a27a6fb](https://github.com/vibeunion/supacloud/commit/a27a6fb6ce468f2afd8339e8e29db09924b5a3fc))
* **control-bff,opsd,pingap-edge:** support native application runtime deployment and cutover ([#3414](https://github.com/vibeunion/supacloud/issues/3414)) ([0c01df7](https://github.com/vibeunion/supacloud/commit/0c01df742c55125e29641739e2cce4a1e8614b76))
* **deploy,edge,postrust:** Slice 3 per-file asset upload, noisy-neighbor p95 SLO, and Postrust .2 sqlx 0.9.1 script ([#3118](https://github.com/vibeunion/supacloud/issues/3118)) ([54849fe](https://github.com/vibeunion/supacloud/commit/54849febbcda4fc94156265034d94f93e708b982))
* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))
* expand ZModel RLS projection with InitPlan, multi-role, composite SQL, and AST diffing ([#3137](https://github.com/vibeunion/supacloud/issues/3137)) ([3db50a2](https://github.com/vibeunion/supacloud/commit/3db50a213c64101e7623bc666d8c448761be5fb4))
* **frontend:** add explicit immutable release retention and prune ([#3185](https://github.com/vibeunion/supacloud/issues/3185)) ([caca46f](https://github.com/vibeunion/supacloud/commit/caca46fbcfffce7c0bae0879efd6e10a020cfe00))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **management-api:** add Rust Release Saga control plane, data-gateway, and CI binary delivery ([#3257](https://github.com/vibeunion/supacloud/issues/3257)) ([ef6f306](https://github.com/vibeunion/supacloud/commit/ef6f3068508da35e77187b89da7e7b8dfd16e087))
* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))
* **postrust:** reconcile project runtime services and add runtime controls ([#3210](https://github.com/vibeunion/supacloud/issues/3210)) ([3b1ede1](https://github.com/vibeunion/supacloud/commit/3b1ede16683a10eeb455428d43cbd1ee6a6513cb))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))
* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))
* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 33-37 default-on cutover, edge container, pg-tune, control-bff model-candidate, repo-doctor gates & realtime switch ([5b1e0e7](https://github.com/vibeunion/supacloud/commit/5b1e0e74074e5c53a4f1914ebf0ce9b80d3df207))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))
* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))
* **ci:** protect release merge runs from pending cancellation ([#3430](https://github.com/vibeunion/supacloud/issues/3430)) ([e438ab7](https://github.com/vibeunion/supacloud/commit/e438ab78a58546bc9503917e49e104a0040eaf43))
* **cli:** accept literal directory paths in workspace shared_paths ([#3506](https://github.com/vibeunion/supacloud/issues/3506)) ([79c67d9](https://github.com/vibeunion/supacloud/commit/79c67d97fd0010a988fd51726aa0957119a0e463))
* **cli:** make generated starters pass their own TypeScript 7 typecheck ([#3156](https://github.com/vibeunion/supacloud/issues/3156)) ([5bf3bd2](https://github.com/vibeunion/supacloud/commit/5bf3bd223ab1ca8a1422fb7d44674665014cf951))
* **cli:** require published compiler 0.96.0 ([#3472](https://github.com/vibeunion/supacloud/issues/3472)) ([b94449f](https://github.com/vibeunion/supacloud/commit/b94449fb27ae1001c99b8e4cd230b907d27214da))
* **cli:** stage edge-safe Function bundles ([#3075](https://github.com/vibeunion/supacloud/issues/3075)) ([2cabacc](https://github.com/vibeunion/supacloud/commit/2cabacc1c64f230115a244672f38696ad3360e8e))
* **cli:** sync published compiler dependency ([#3051](https://github.com/vibeunion/supacloud/issues/3051)) ([d62d6cd](https://github.com/vibeunion/supacloud/commit/d62d6cd21e87e7221fa2a22aac46a194f840c8dc))
* **cli:** sync published compiler dependency ([#3077](https://github.com/vibeunion/supacloud/issues/3077)) ([1b95902](https://github.com/vibeunion/supacloud/commit/1b95902737c06bfcebd1a1985ef636079e0be2c0))
* **cli:** sync published compiler dependency ([#3113](https://github.com/vibeunion/supacloud/issues/3113)) ([5e3ec3e](https://github.com/vibeunion/supacloud/commit/5e3ec3e22e4e4cbc3a9e2fa526cc71c1d0707537))
* **cli:** sync published compiler dependency ([#3192](https://github.com/vibeunion/supacloud/issues/3192)) ([578710d](https://github.com/vibeunion/supacloud/commit/578710d71607b5517389dfb4e3545a3686ebbb44))
* **cli:** sync published compiler dependency ([#3243](https://github.com/vibeunion/supacloud/issues/3243)) ([dfcb702](https://github.com/vibeunion/supacloud/commit/dfcb702a9e506076658306987b7c1215893beaf8))
* **cli:** sync published compiler dependency ([#3279](https://github.com/vibeunion/supacloud/issues/3279)) ([c836a19](https://github.com/vibeunion/supacloud/commit/c836a19525b6c08826bcdc46a8335b78a0977c87))
* **cli:** sync published compiler dependency ([#3384](https://github.com/vibeunion/supacloud/issues/3384)) ([eccdd15](https://github.com/vibeunion/supacloud/commit/eccdd155db4f4e6e16c9f1cd7a2eb98246552efd))
* **cli:** sync published compiler dependency ([#3464](https://github.com/vibeunion/supacloud/issues/3464)) ([b6bafad](https://github.com/vibeunion/supacloud/commit/b6bafad8b26728e3fb6ea3b54d996ffe127fe742))
* **cli:** sync published compiler dependency ([#3490](https://github.com/vibeunion/supacloud/issues/3490)) ([8228fc8](https://github.com/vibeunion/supacloud/commit/8228fc8a3b8da40c1ba7ed35509dc1737794a0b3))
* **cli:** sync published compiler dependency ([#3541](https://github.com/vibeunion/supacloud/issues/3541)) ([f62d6af](https://github.com/vibeunion/supacloud/commit/f62d6af6feb0327d66f4bbcf84cc974b92cd4b7f))
* **cli:** treat auth-only project API answers as reachable in the deploy smoke check ([#3059](https://github.com/vibeunion/supacloud/issues/3059)) ([d00d80f](https://github.com/vibeunion/supacloud/commit/d00d80f8bf60d2133afa6226b1109905179d6cfa))
* **cli:** verify post-activation runtime readiness and self-heal APPLICATION_DEPLOY_PLAN_UNVERIFIED ([#3413](https://github.com/vibeunion/supacloud/issues/3413)) ([e50caff](https://github.com/vibeunion/supacloud/commit/e50caff965397beb4c9195ce0967d4b030929bc6))
* **db:** accept @supacloud/db-zenstack 0.7.x in the @supacloud/db peer range ([#3332](https://github.com/vibeunion/supacloud/issues/3332)) ([e9753f5](https://github.com/vibeunion/supacloud/commit/e9753f504f9d1ce5084fc3f0eb1dd98d4d3e4ce2))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))
* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))
* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))
* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))
* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))
* **frontend:** avoid full release verification during blob planning ([#3184](https://github.com/vibeunion/supacloud/issues/3184)) ([87bdd05](https://github.com/vibeunion/supacloud/commit/87bdd0500a4d0571eda7df278c0ca38b93cbd448))
* **management-api:** redirect published frontend sites from HTTP to HTTPS ([#3065](https://github.com/vibeunion/supacloud/issues/3065)) ([89761dc](https://github.com/vibeunion/supacloud/commit/89761dcaff6981cf090942a5a555b06d8840b4c1))
* **management-api:** reject function releases that silently drop active members ([#3056](https://github.com/vibeunion/supacloud/issues/3056)) ([6c2d922](https://github.com/vibeunion/supacloud/commit/6c2d9220284bd59d1275151a1985bfd05c27f084))
* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))
* **vibecoding:** guard RRF divisor and pgvector hnsw limits in hybrid search projection ([#3150](https://github.com/vibeunion/supacloud/issues/3150)) ([fbf9406](https://github.com/vibeunion/supacloud/commit/fbf9406ee56a7dc40459eca40c52dc5eaa2cb429))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))
* **compiler:** migrate migration-policy, consumer verification, and model-tooling to @supacloud/host ([#3382](https://github.com/vibeunion/supacloud/issues/3382)) ([5db2008](https://github.com/vibeunion/supacloud/commit/5db200871766fc6b355e426759487c95b0a226c2))
* **governance:** encode AGENTS.md structural guardrails and empirical vibecoding checks ([#3511](https://github.com/vibeunion/supacloud/issues/3511)) ([5ac1234](https://github.com/vibeunion/supacloud/commit/5ac12349c0313d2dc0144890e620462641d68aad))
* **main:** release main ([#3314](https://github.com/vibeunion/supacloud/issues/3314)) ([b5a160b](https://github.com/vibeunion/supacloud/commit/b5a160be5771cede5e2b97bd52754af8ea60aeb2))
* release main ([#3049](https://github.com/vibeunion/supacloud/issues/3049)) ([ff28e20](https://github.com/vibeunion/supacloud/commit/ff28e207c270dc7684943787c40f58ef89734bf7))
* release main ([#3050](https://github.com/vibeunion/supacloud/issues/3050)) ([dac6807](https://github.com/vibeunion/supacloud/commit/dac6807e832296df5e869e9c3af1780a6d252c7e))
* release main ([#3053](https://github.com/vibeunion/supacloud/issues/3053)) ([326ba47](https://github.com/vibeunion/supacloud/commit/326ba474a52cb425c8f2f5c238c5c02d287e0af2))
* release main ([#3073](https://github.com/vibeunion/supacloud/issues/3073)) ([6193160](https://github.com/vibeunion/supacloud/commit/6193160d67c8f78251c2b25d87e7759245c29682))
* release main ([#3076](https://github.com/vibeunion/supacloud/issues/3076)) ([1a1062e](https://github.com/vibeunion/supacloud/commit/1a1062e5b9efa5360fae03975252f159340de6d0))
* release main ([#3080](https://github.com/vibeunion/supacloud/issues/3080)) ([364de4b](https://github.com/vibeunion/supacloud/commit/364de4b6f96d480bd2f831ed039d211293fee3fc))
* release main ([#3104](https://github.com/vibeunion/supacloud/issues/3104)) ([077a0f6](https://github.com/vibeunion/supacloud/commit/077a0f6149ffe4a12034e69fbb7c9fd7184437d9))
* release main ([#3105](https://github.com/vibeunion/supacloud/issues/3105)) ([cc39b26](https://github.com/vibeunion/supacloud/commit/cc39b269e30905e51768901e966252f5ebf37d40))
* release main ([#3111](https://github.com/vibeunion/supacloud/issues/3111)) ([7dbb36a](https://github.com/vibeunion/supacloud/commit/7dbb36a848669a0606ad941cf90ee9d0e8da7074))
* release main ([#3115](https://github.com/vibeunion/supacloud/issues/3115)) ([b64e210](https://github.com/vibeunion/supacloud/commit/b64e2105a9e52a34838a14f5beffb49c462babf6))
* release main ([#3119](https://github.com/vibeunion/supacloud/issues/3119)) ([e9a019a](https://github.com/vibeunion/supacloud/commit/e9a019a5e7649e406cd9cfe92eb18b52e23127ef))
* release main ([#3124](https://github.com/vibeunion/supacloud/issues/3124)) ([1ebb483](https://github.com/vibeunion/supacloud/commit/1ebb483daf4121cf6c42421a88826e3e2ac9447a))
* release main ([#3138](https://github.com/vibeunion/supacloud/issues/3138)) ([336d721](https://github.com/vibeunion/supacloud/commit/336d7219e63148d146e91c043bf14c44f1073b2f))
* release main ([#3143](https://github.com/vibeunion/supacloud/issues/3143)) ([96973ee](https://github.com/vibeunion/supacloud/commit/96973ee95c91618c52cfb386cf706aaa23e30e1f))
* release main ([#3147](https://github.com/vibeunion/supacloud/issues/3147)) ([077323b](https://github.com/vibeunion/supacloud/commit/077323bffbc6426de273b4234ae8698146e58437))
* release main ([#3151](https://github.com/vibeunion/supacloud/issues/3151)) ([ddf508a](https://github.com/vibeunion/supacloud/commit/ddf508a6f90a918028374a03f74fdef3d5f70cc9))
* release main ([#3154](https://github.com/vibeunion/supacloud/issues/3154)) ([f8ff852](https://github.com/vibeunion/supacloud/commit/f8ff85272564e947428fcf4573aef3d0b0653c36))
* release main ([#3168](https://github.com/vibeunion/supacloud/issues/3168)) ([b8c0e1c](https://github.com/vibeunion/supacloud/commit/b8c0e1c82487452943abad13562dfe640ede486d))
* release main ([#3173](https://github.com/vibeunion/supacloud/issues/3173)) ([5663815](https://github.com/vibeunion/supacloud/commit/5663815b324de2576a54d59fda14cfb63d43513d))
* release main ([#3174](https://github.com/vibeunion/supacloud/issues/3174)) ([b4950aa](https://github.com/vibeunion/supacloud/commit/b4950aabd73da2ac438e7d1262143b5346e742c8))
* release main ([#3180](https://github.com/vibeunion/supacloud/issues/3180)) ([9ef789c](https://github.com/vibeunion/supacloud/commit/9ef789c20c49b73a74eda9e9764f48ff6c85103d))
* release main ([#3194](https://github.com/vibeunion/supacloud/issues/3194)) ([9bde6ed](https://github.com/vibeunion/supacloud/commit/9bde6ed32ec39ae622f2abf960da6975f3b4561f))
* release main ([#3198](https://github.com/vibeunion/supacloud/issues/3198)) ([3d085df](https://github.com/vibeunion/supacloud/commit/3d085df283ceead41581a92f7363b50ea1527ac7))
* release main ([#3211](https://github.com/vibeunion/supacloud/issues/3211)) ([b7f6785](https://github.com/vibeunion/supacloud/commit/b7f678543267aae123dde83eaff4e20dccae2017))
* release main ([#3216](https://github.com/vibeunion/supacloud/issues/3216)) ([63a8aec](https://github.com/vibeunion/supacloud/commit/63a8aec1db6789a9511905a19bb0747d67a675a9))
* release main ([#3242](https://github.com/vibeunion/supacloud/issues/3242)) ([c3efbf5](https://github.com/vibeunion/supacloud/commit/c3efbf5018a279a8c9f7d41d6192b1624714bf8d))
* release main ([#3247](https://github.com/vibeunion/supacloud/issues/3247)) ([3c2938a](https://github.com/vibeunion/supacloud/commit/3c2938a4fda21dde64da1309e410c679d01fc145))
* release main ([#3249](https://github.com/vibeunion/supacloud/issues/3249)) ([23eb40b](https://github.com/vibeunion/supacloud/commit/23eb40b344a7526d84c6180209068ba2ef4eaaf9))
* release main ([#3253](https://github.com/vibeunion/supacloud/issues/3253)) ([47df7d0](https://github.com/vibeunion/supacloud/commit/47df7d070b506167f1b8ee657dec7dfefb6c3bf1))
* release main ([#3254](https://github.com/vibeunion/supacloud/issues/3254)) ([9c35df7](https://github.com/vibeunion/supacloud/commit/9c35df7bfbcf631108faa0598c73f3007d7a85da))
* release main ([#3263](https://github.com/vibeunion/supacloud/issues/3263)) ([067dc1b](https://github.com/vibeunion/supacloud/commit/067dc1b8fc02faf340b110436dd7a48d37303a48))
* release main ([#3266](https://github.com/vibeunion/supacloud/issues/3266)) ([c7966bc](https://github.com/vibeunion/supacloud/commit/c7966bcf121ddd305af7a7c88697f527df365679))
* release main ([#3274](https://github.com/vibeunion/supacloud/issues/3274)) ([131d222](https://github.com/vibeunion/supacloud/commit/131d222c9c2c29d19d96bf0f2bce90b79febaad9))
* release main ([#3277](https://github.com/vibeunion/supacloud/issues/3277)) ([7e806c8](https://github.com/vibeunion/supacloud/commit/7e806c8107138665f1c394f0c30af00114ec4363))
* release main ([#3282](https://github.com/vibeunion/supacloud/issues/3282)) ([2d4498c](https://github.com/vibeunion/supacloud/commit/2d4498cb3ff53585a300a62a8aef33ff60c68f13))
* release main ([#3312](https://github.com/vibeunion/supacloud/issues/3312)) ([64a379f](https://github.com/vibeunion/supacloud/commit/64a379ffee632340bfc7b729c7dc178ffeb3d6c0))
* release main ([#3324](https://github.com/vibeunion/supacloud/issues/3324)) ([419668d](https://github.com/vibeunion/supacloud/commit/419668d4f3dc1f543d87666bb20d1ed81033decb))
* release main ([#3333](https://github.com/vibeunion/supacloud/issues/3333)) ([08febfa](https://github.com/vibeunion/supacloud/commit/08febfae91350c19b972fe996b8f4298af5a1abd))
* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))
* release main ([#3339](https://github.com/vibeunion/supacloud/issues/3339)) ([7afc2fa](https://github.com/vibeunion/supacloud/commit/7afc2faab35b74652880c4982073d2598dac770d))
* release main ([#3342](https://github.com/vibeunion/supacloud/issues/3342)) ([92077ae](https://github.com/vibeunion/supacloud/commit/92077ae0f9c85f9a7353137bd79b58dd8173014a))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3352](https://github.com/vibeunion/supacloud/issues/3352)) ([1546b7a](https://github.com/vibeunion/supacloud/commit/1546b7a2921282548cee540273c05bdac13e24d0))
* release main ([#3361](https://github.com/vibeunion/supacloud/issues/3361)) ([9683ae1](https://github.com/vibeunion/supacloud/commit/9683ae17dcbfd66b5f82198e1b2eb80f4d3e1ccd))
* release main ([#3366](https://github.com/vibeunion/supacloud/issues/3366)) ([7dddf16](https://github.com/vibeunion/supacloud/commit/7dddf16c792c14e157911ebc4e8b66bb3d8c9878))
* release main ([#3381](https://github.com/vibeunion/supacloud/issues/3381)) ([18803fd](https://github.com/vibeunion/supacloud/commit/18803fd9fae2ed3364a25f3af79341966bd80eeb))
* release main ([#3383](https://github.com/vibeunion/supacloud/issues/3383)) ([65eef50](https://github.com/vibeunion/supacloud/commit/65eef503b4b19ebf1be2d6ceb37702e4674a894f))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))
* release main ([#3452](https://github.com/vibeunion/supacloud/issues/3452)) ([1492873](https://github.com/vibeunion/supacloud/commit/14928737c4a6ab329f81b937e8094b9f50d4daa3))
* release main ([#3459](https://github.com/vibeunion/supacloud/issues/3459)) ([c8db564](https://github.com/vibeunion/supacloud/commit/c8db5643582785ea3e71c33e031c378d867abfca))
* release main ([#3463](https://github.com/vibeunion/supacloud/issues/3463)) ([d0e851b](https://github.com/vibeunion/supacloud/commit/d0e851b1b135ec90961c0492ca589ab15bd11031))
* release main ([#3466](https://github.com/vibeunion/supacloud/issues/3466)) ([7e70b06](https://github.com/vibeunion/supacloud/commit/7e70b06a65db118925c70edfa5e7446c51aae6a8))
* release main ([#3470](https://github.com/vibeunion/supacloud/issues/3470)) ([90fd7f4](https://github.com/vibeunion/supacloud/commit/90fd7f40a47bcb43afc79bcf78fbc0b5a99cd4a2))
* release main ([#3475](https://github.com/vibeunion/supacloud/issues/3475)) ([6820b3f](https://github.com/vibeunion/supacloud/commit/6820b3f3cef265e52aed4890f546c74e14ac8b1b))
* release main ([#3479](https://github.com/vibeunion/supacloud/issues/3479)) ([e233e21](https://github.com/vibeunion/supacloud/commit/e233e21fa042db9015c40bc1fddee4cacdef5bb6))
* release main ([#3487](https://github.com/vibeunion/supacloud/issues/3487)) ([cd31ea3](https://github.com/vibeunion/supacloud/commit/cd31ea3b47b30e1ba1719558d77e7e990f88e600))
* release main ([#3489](https://github.com/vibeunion/supacloud/issues/3489)) ([556a19f](https://github.com/vibeunion/supacloud/commit/556a19feb261e9e604370781226b10def6ea69d1))
* release main ([#3495](https://github.com/vibeunion/supacloud/issues/3495)) ([c184a29](https://github.com/vibeunion/supacloud/commit/c184a297ab846693a79bc5059a1f1bab4eb7eb6f))
* release main ([#3499](https://github.com/vibeunion/supacloud/issues/3499)) ([22b79bb](https://github.com/vibeunion/supacloud/commit/22b79bbb960b6b3766f9d88ad2d99bc61521f9b8))
* release main ([#3503](https://github.com/vibeunion/supacloud/issues/3503)) ([4f5c024](https://github.com/vibeunion/supacloud/commit/4f5c024027c2c1bda1bed5b4e6af62ed65b946f4))
* release main ([#3507](https://github.com/vibeunion/supacloud/issues/3507)) ([76204b1](https://github.com/vibeunion/supacloud/commit/76204b133e874d3508d22fbe0de01130e3f8854e))
* release main ([#3513](https://github.com/vibeunion/supacloud/issues/3513)) ([0078fe4](https://github.com/vibeunion/supacloud/commit/0078fe4bf8317124b16625ea3f803e177b1e0781))
* release main ([#3536](https://github.com/vibeunion/supacloud/issues/3536)) ([368ea23](https://github.com/vibeunion/supacloud/commit/368ea23de898fec74745e0cab65a14177b5eb872))
* release main ([#3540](https://github.com/vibeunion/supacloud/issues/3540)) ([fccc7a4](https://github.com/vibeunion/supacloud/commit/fccc7a4a29ce1f1695072f370f3175e47713a2b9))
* release main ([#3545](https://github.com/vibeunion/supacloud/issues/3545)) ([bd92801](https://github.com/vibeunion/supacloud/commit/bd928019e0d58911f229f2c5473ee0331032e6bc))
* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))
* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))
* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))
</details>

<details><summary>supacloud: 0.24.9</summary>

## [0.24.9](https://github.com/vibeunion/supacloud/compare/supacloud-v0.24.8...supacloud-v0.24.9) (2026-12-25)


### Bug Fixes

* **supacloud:** sync published CLI dependencies ([#3546](https://github.com/vibeunion/supacloud/issues/3546)) ([d8abbaf](https://github.com/vibeunion/supacloud/commit/d8abbafa30f7de254bd4ad2b1d8011bf30b1242c))
</details>

<details><summary>app: 0.64.0</summary>

## [0.64.0](https://github.com/vibeunion/supacloud/compare/app-v0.63.0...app-v0.64.0) (2026-12-25)


### Features

* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))
* **app,compiler,cli:** complete Metalama 2027.0 compile-time ceiling convergence (SC4051, SC4052, SC4249, TypeFabric) ([#3512](https://github.com/vibeunion/supacloud/issues/3512)) ([6a442b6](https://github.com/vibeunion/supacloud/commit/6a442b6d48630de3ebef9efd7c06d466f75b94e1))
* **app,compiler,data-gateway:** add @Sse/@Ndjson catalog AOT promotion, P0-P3 projections, SC4234-SC4236 ratchet & zero-alloc data kernels ([#3355](https://github.com/vibeunion/supacloud/issues/3355)) ([6e57615](https://github.com/vibeunion/supacloud/commit/6e5761568dac853e7a8c83225273ff0e7ca25081))
* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))
* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))
* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))
* **app,compiler:** add Metalama hierarchical options, inherited cascade, ifEligible selectors, and SC4039/SC4216/SC4217 governance ([#3465](https://github.com/vibeunion/supacloud/issues/3465)) ([423d6ff](https://github.com/vibeunion/supacloud/commit/423d6ffbd8ff0184fd55734197147d472780636c))
* **app,compiler:** complete Metalama Phase 2-3 compile-time AOP & fabric alignment ([#3438](https://github.com/vibeunion/supacloud/issues/3438)) ([3da012c](https://github.com/vibeunion/supacloud/commit/3da012c22b72c170ae9b348cb43d14939c141e7d))
* **app,compiler:** complete Metalama Wave 9 compile-time ceiling closure (auto-woven contracts, SC4053, SC4054, SC4250) ([#3538](https://github.com/vibeunion/supacloud/issues/3538)) ([d1b8283](https://github.com/vibeunion/supacloud/commit/d1b82837fb6c8fbf9c17769357571834c0c23cbb))
* **app,compiler:** complete Metalama Wave-7 convergence and ceiling governance ([#3493](https://github.com/vibeunion/supacloud/issues/3493)) ([e295c1b](https://github.com/vibeunion/supacloud/commit/e295c1bd4ca2b9ee6cdd19c661a631043389ea59))
* **app,query,app-svelte:** add read-cache singleflight SWR and zero-provider Svelte query primitives ([#3255](https://github.com/vibeunion/supacloud/issues/3255)) ([a571adc](https://github.com/vibeunion/supacloud/commit/a571adcb03da54f8af8de39cb0269e5a16e84714))
* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))
* **authz:** add ReBAC v1.1 lifecycle triggers, group expansion, parent-domain RLS, and delegated access approval ([#3183](https://github.com/vibeunion/supacloud/issues/3183)) ([4ee511a](https://github.com/vibeunion/supacloud/commit/4ee511a96693cc1c40dcac9942e32dec3ac553b2))
* **authz:** add ReBAC v1.2 batch check, reverse subject lookup, direct TTL grants, and static invariant analysis ([#3186](https://github.com/vibeunion/supacloud/issues/3186)) ([e54a66b](https://github.com/vibeunion/supacloud/commit/e54a66b524710419995ce0308198b52fa59449a8))
* **compiler,app,delivery:** complete Metalama Phase 4 compile-time AOP & fabric convergence ([#3457](https://github.com/vibeunion/supacloud/issues/3457)) ([c98b9f8](https://github.com/vibeunion/supacloud/commit/c98b9f80feda050e872f5c761479bc04099cdcd0))
* **compiler,app:** align compile-time ReBAC v1.2 static governance with Metalama ([#3486](https://github.com/vibeunion/supacloud/issues/3486)) ([e88275a](https://github.com/vibeunion/supacloud/commit/e88275ae04e3209ec5dbbfc6fa2e1c7959b58628))
* **compiler,app:** compile-time cache, storage, outbox queue, and media static governance ([#3488](https://github.com/vibeunion/supacloud/issues/3488)) ([0f72a5b](https://github.com/vibeunion/supacloud/commit/0f72a5b9409f72975014e9b44fc173d568ba4cd1))
* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))
* **compiler,delivery:** version-gated deprecation auto-retirement (SC9001-SC9005) & migration codemods ([#3432](https://github.com/vibeunion/supacloud/issues/3432)) ([c02d350](https://github.com/vibeunion/supacloud/commit/c02d350ca9c4e7214b733d09317c643491924a79))
* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))
* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))
* **compiler:** emit route permission metadata and runtime guards ([#3164](https://github.com/vibeunion/supacloud/issues/3164)) ([703a183](https://github.com/vibeunion/supacloud/commit/703a183f2dbb80778124a13fc51bd08fd91415c2))
* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))
* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))
* release main ([#3147](https://github.com/vibeunion/supacloud/issues/3147)) ([077323b](https://github.com/vibeunion/supacloud/commit/077323bffbc6426de273b4234ae8698146e58437))
* release main ([#3154](https://github.com/vibeunion/supacloud/issues/3154)) ([f8ff852](https://github.com/vibeunion/supacloud/commit/f8ff85272564e947428fcf4573aef3d0b0653c36))
* release main ([#3168](https://github.com/vibeunion/supacloud/issues/3168)) ([b8c0e1c](https://github.com/vibeunion/supacloud/commit/b8c0e1c82487452943abad13562dfe640ede486d))
* release main ([#3180](https://github.com/vibeunion/supacloud/issues/3180)) ([9ef789c](https://github.com/vibeunion/supacloud/commit/9ef789c20c49b73a74eda9e9764f48ff6c85103d))
* release main ([#3194](https://github.com/vibeunion/supacloud/issues/3194)) ([9bde6ed](https://github.com/vibeunion/supacloud/commit/9bde6ed32ec39ae622f2abf960da6975f3b4561f))
* release main ([#3249](https://github.com/vibeunion/supacloud/issues/3249)) ([23eb40b](https://github.com/vibeunion/supacloud/commit/23eb40b344a7526d84c6180209068ba2ef4eaaf9))
* release main ([#3254](https://github.com/vibeunion/supacloud/issues/3254)) ([9c35df7](https://github.com/vibeunion/supacloud/commit/9c35df7bfbcf631108faa0598c73f3007d7a85da))
* release main ([#3263](https://github.com/vibeunion/supacloud/issues/3263)) ([067dc1b](https://github.com/vibeunion/supacloud/commit/067dc1b8fc02faf340b110436dd7a48d37303a48))
* release main ([#3282](https://github.com/vibeunion/supacloud/issues/3282)) ([2d4498c](https://github.com/vibeunion/supacloud/commit/2d4498cb3ff53585a300a62a8aef33ff60c68f13))
* release main ([#3333](https://github.com/vibeunion/supacloud/issues/3333)) ([08febfa](https://github.com/vibeunion/supacloud/commit/08febfae91350c19b972fe996b8f4298af5a1abd))
* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))
* release main ([#3342](https://github.com/vibeunion/supacloud/issues/3342)) ([92077ae](https://github.com/vibeunion/supacloud/commit/92077ae0f9c85f9a7353137bd79b58dd8173014a))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3361](https://github.com/vibeunion/supacloud/issues/3361)) ([9683ae1](https://github.com/vibeunion/supacloud/commit/9683ae17dcbfd66b5f82198e1b2eb80f4d3e1ccd))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* release main ([#3459](https://github.com/vibeunion/supacloud/issues/3459)) ([c8db564](https://github.com/vibeunion/supacloud/commit/c8db5643582785ea3e71c33e031c378d867abfca))
* release main ([#3466](https://github.com/vibeunion/supacloud/issues/3466)) ([7e70b06](https://github.com/vibeunion/supacloud/commit/7e70b06a65db118925c70edfa5e7446c51aae6a8))
* release main ([#3487](https://github.com/vibeunion/supacloud/issues/3487)) ([cd31ea3](https://github.com/vibeunion/supacloud/commit/cd31ea3b47b30e1ba1719558d77e7e990f88e600))
* release main ([#3489](https://github.com/vibeunion/supacloud/issues/3489)) ([556a19f](https://github.com/vibeunion/supacloud/commit/556a19feb261e9e604370781226b10def6ea69d1))
* release main ([#3499](https://github.com/vibeunion/supacloud/issues/3499)) ([22b79bb](https://github.com/vibeunion/supacloud/commit/22b79bbb960b6b3766f9d88ad2d99bc61521f9b8))
* release main ([#3513](https://github.com/vibeunion/supacloud/issues/3513)) ([0078fe4](https://github.com/vibeunion/supacloud/commit/0078fe4bf8317124b16625ea3f803e177b1e0781))
* release main ([#3536](https://github.com/vibeunion/supacloud/issues/3536)) ([368ea23](https://github.com/vibeunion/supacloud/commit/368ea23de898fec74745e0cab65a14177b5eb872))
* release main ([#3545](https://github.com/vibeunion/supacloud/issues/3545)) ([bd92801](https://github.com/vibeunion/supacloud/commit/bd928019e0d58911f229f2c5473ee0331032e6bc))
* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))
</details>

<details><summary>compiler: 0.106.0</summary>

## [0.106.0](https://github.com/vibeunion/supacloud/compare/compiler-v0.105.0...compiler-v0.106.0) (2026-12-25)


### Features

* add permission catalog manifest sync and soft validation ([#3167](https://github.com/vibeunion/supacloud/issues/3167)) ([ca7849c](https://github.com/vibeunion/supacloud/commit/ca7849ceff38827d5879fa225104149106290f38))
* add Round-2 Vibecoding 3-tier FSM, hybrid RRF search, [@pii](https://github.com/pii) auto-weaving, snapshot lock, @Job pgmq, and live MCP resources ([#3142](https://github.com/vibeunion/supacloud/issues/3142)) ([fb21042](https://github.com/vibeunion/supacloud/commit/fb21042db9434f3dffc49d6fef84fcd7b7e39ab3))
* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))
* **app,compiler,cli:** complete Metalama 2027.0 compile-time ceiling convergence (SC4051, SC4052, SC4249, TypeFabric) ([#3512](https://github.com/vibeunion/supacloud/issues/3512)) ([6a442b6](https://github.com/vibeunion/supacloud/commit/6a442b6d48630de3ebef9efd7c06d466f75b94e1))
* **app,compiler,data-gateway:** add @Sse/@Ndjson catalog AOT promotion, P0-P3 projections, SC4234-SC4236 ratchet & zero-alloc data kernels ([#3355](https://github.com/vibeunion/supacloud/issues/3355)) ([6e57615](https://github.com/vibeunion/supacloud/commit/6e5761568dac853e7a8c83225273ff0e7ca25081))
* **app,compiler,delivery:** add Metalama contracts, cache invalidation, diff preview, and aspect divorce ([#3461](https://github.com/vibeunion/supacloud/issues/3461)) ([36b3cab](https://github.com/vibeunion/supacloud/commit/36b3cab1e1a33c9ecc03aca2adce750f0b47103e))
* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))
* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))
* **app,compiler:** add Metalama hierarchical options, inherited cascade, ifEligible selectors, and SC4039/SC4216/SC4217 governance ([#3465](https://github.com/vibeunion/supacloud/issues/3465)) ([423d6ff](https://github.com/vibeunion/supacloud/commit/423d6ffbd8ff0184fd55734197147d472780636c))
* **app,compiler:** complete Metalama Phase 2-3 compile-time AOP & fabric alignment ([#3438](https://github.com/vibeunion/supacloud/issues/3438)) ([3da012c](https://github.com/vibeunion/supacloud/commit/3da012c22b72c170ae9b348cb43d14939c141e7d))
* **app,compiler:** complete Metalama Wave 9 compile-time ceiling closure (auto-woven contracts, SC4053, SC4054, SC4250) ([#3538](https://github.com/vibeunion/supacloud/issues/3538)) ([d1b8283](https://github.com/vibeunion/supacloud/commit/d1b82837fb6c8fbf9c17769357571834c0c23cbb))
* **app,compiler:** complete Metalama Wave-7 convergence and ceiling governance ([#3493](https://github.com/vibeunion/supacloud/issues/3493)) ([e295c1b](https://github.com/vibeunion/supacloud/commit/e295c1bd4ca2b9ee6cdd19c661a631043389ea59))
* **compiler,app,delivery:** complete Metalama Phase 4 compile-time AOP & fabric convergence ([#3457](https://github.com/vibeunion/supacloud/issues/3457)) ([c98b9f8](https://github.com/vibeunion/supacloud/commit/c98b9f80feda050e872f5c761479bc04099cdcd0))
* **compiler,app:** align compile-time ReBAC v1.2 static governance with Metalama ([#3486](https://github.com/vibeunion/supacloud/issues/3486)) ([e88275a](https://github.com/vibeunion/supacloud/commit/e88275ae04e3209ec5dbbfc6fa2e1c7959b58628))
* **compiler,app:** compile-time cache, storage, outbox queue, and media static governance ([#3488](https://github.com/vibeunion/supacloud/issues/3488)) ([0f72a5b](https://github.com/vibeunion/supacloud/commit/0f72a5b9409f72975014e9b44fc173d568ba4cd1))
* **compiler,cli,standalone:** add client env governance, Vite preset, runtime config, and built OIDC smoke ([#3509](https://github.com/vibeunion/supacloud/issues/3509)) ([2b49925](https://github.com/vibeunion/supacloud/commit/2b499253738f019ddeb4e1c4de6268cec155c56b))
* **compiler,db:** add Metalama fabrics, aspect ordering/eligibility, and data-plane contracts ([#3427](https://github.com/vibeunion/supacloud/issues/3427)) ([0db5df0](https://github.com/vibeunion/supacloud/commit/0db5df0b3bc184d93dae1e032f5ffe02a73945a2))
* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))
* **compiler,delivery:** complete Phase-6 Metalama convergence (controller/inherited divorce, SC4039 quickfix, LSP hover, contracts ratchet) ([#3469](https://github.com/vibeunion/supacloud/issues/3469)) ([cabe374](https://github.com/vibeunion/supacloud/commit/cabe3747573c8ff2fcf73d178e6442238f34de14))
* **compiler,delivery:** version-gated deprecation auto-retirement (SC9001-SC9005) & migration codemods ([#3432](https://github.com/vibeunion/supacloud/issues/3432)) ([c02d350](https://github.com/vibeunion/supacloud/commit/c02d350ca9c4e7214b733d09317c643491924a79))
* **compiler,elysia:** auto-emit static TypeBox Code() route validators for zero-eval AOT builds ([#3271](https://github.com/vibeunion/supacloud/issues/3271)) ([e39699f](https://github.com/vibeunion/supacloud/commit/e39699fc06252efb5bb5abe729d2120196e07d48))
* **compiler,elysia:** zero-Elysia bun-native host parity and 6-part Full AOT pipeline ([#3288](https://github.com/vibeunion/supacloud/issues/3288)) ([6107bb2](https://github.com/vibeunion/supacloud/commit/6107bb22ad77b97933b36066527c67e291a226d2))
* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))
* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))
* **compiler,host:** preserve .aot.ts types, devirtualize controller invokers & add Stage-2 PGO derive-binary ([#3537](https://github.com/vibeunion/supacloud/issues/3537)) ([8c78e03](https://github.com/vibeunion/supacloud/commit/8c78e039730abfeb74e7f661fed8fa68f521a000))
* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))
* **compiler:** accept readonly arrays in SupaCloudConfig and CompileOptions ([#3047](https://github.com/vibeunion/supacloud/issues/3047)) ([c59c45e](https://github.com/vibeunion/supacloud/commit/c59c45e95c1ea3b84c38d2e6e5387ef7a4991378))
* **compiler:** add aspect policies, provenance, and conflict quickfix ([#3425](https://github.com/vibeunion/supacloud/issues/3425)) ([c81f5cf](https://github.com/vibeunion/supacloud/commit/c81f5cfa18323c5a7f490cf7602de71b3ed98bbb))
* **compiler:** add offline database governance checks ([#3165](https://github.com/vibeunion/supacloud/issues/3165)) ([a27a6fb](https://github.com/vibeunion/supacloud/commit/a27a6fb6ce468f2afd8339e8e29db09924b5a3fc))
* **compiler:** add permission syntax governance ([#3166](https://github.com/vibeunion/supacloud/issues/3166)) ([ccdfa38](https://github.com/vibeunion/supacloud/commit/ccdfa38ca01587cd661c7c8a45790f5438db1f95))
* **compiler:** emit /llms.txt, /.well-known/model-context.json, and x-supacloud.agent OpenAPI metadata ([#3245](https://github.com/vibeunion/supacloud/issues/3245)) ([9336e74](https://github.com/vibeunion/supacloud/commit/9336e74b46011d8a4a302c8d68f0d4da656f8c6c))
* **compiler:** emit route permission metadata and runtime guards ([#3164](https://github.com/vibeunion/supacloud/issues/3164)) ([703a183](https://github.com/vibeunion/supacloud/commit/703a183f2dbb80778124a13fc51bd08fd91415c2))
* **compiler:** support rpcGoverned branched commands and databaseGovernance.catalogWarnings policy ([#3046](https://github.com/vibeunion/supacloud/issues/3046)) ([9d68bd9](https://github.com/vibeunion/supacloud/commit/9d68bd949813e621ebe5a8c4bf6e13aa49d46d7d))
* **db,compiler:** split @supacloud/db runtime/governance exports and enforce portability across all bundlers ([#3502](https://github.com/vibeunion/supacloud/issues/3502)) ([96f43bb](https://github.com/vibeunion/supacloud/commit/96f43bb0bf36b4f6f30129255c3fbea2a610be03))
* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))
* expand ZModel RLS projection with InitPlan, multi-role, composite SQL, and AST diffing ([#3137](https://github.com/vibeunion/supacloud/issues/3137)) ([3db50a2](https://github.com/vibeunion/supacloud/commit/3db50a213c64101e7623bc666d8c448761be5fb4))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))
* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))
* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))


### Bug Fixes

* **aot:** harden static validator codegen and Bun native policy guards ([#3264](https://github.com/vibeunion/supacloud/issues/3264)) ([f678036](https://github.com/vibeunion/supacloud/commit/f67803694daba770c4be363e7c486bc3e28c1a03))
* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))
* **compiler,host:** preserve bytecode FTL JIT identifiers, isolate params mutability & seal Stage-1/2 .aot.ts bundling ([#3539](https://github.com/vibeunion/supacloud/issues/3539)) ([95b51ae](https://github.com/vibeunion/supacloud/commit/95b51aea3d35e004f15363dad041055790ae6470))
* **compiler:** drop unused route-schema-aot imports from OpenAPI codegen ([dee3aef](https://github.com/vibeunion/supacloud/commit/dee3aef8649650e3fc746f172adc7fa1ee6db05b))
* **compiler:** eliminate false-positive RLS lint diagnostics on platform schemas, deferred policyRls, and internal roles ([#3380](https://github.com/vibeunion/supacloud/issues/3380)) ([fd28e96](https://github.com/vibeunion/supacloud/commit/fd28e96d376b17a68b1b136d36d8ae2081e976f4))
* **compiler:** emit agent surface artifacts and cover wildcard routes ([#3246](https://github.com/vibeunion/supacloud/issues/3246)) ([f6771ed](https://github.com/vibeunion/supacloud/commit/f6771ed38a5e50c602009ffd5e4d8c0559594061))
* **compiler:** extend SC9001-SC9005 auto-retirement window ([#3444](https://github.com/vibeunion/supacloud/issues/3444)) ([61c7cb3](https://github.com/vibeunion/supacloud/commit/61c7cb349a73793f60764c9d8073993682ec37bd))
* **compiler:** import ApplicationGraph in RLS lint test ([#3386](https://github.com/vibeunion/supacloud/issues/3386)) ([4a6dea6](https://github.com/vibeunion/supacloud/commit/4a6dea6be13df1a2364fab4bb3938d49d64f7501))
* **compiler:** keep SC9001-SC9009 active during 0.100 release ([#3494](https://github.com/vibeunion/supacloud/issues/3494)) ([843ec02](https://github.com/vibeunion/supacloud/commit/843ec02aadc0bafa2e780ace3bc9ee03ae59dad8))
* **compiler:** stop type-safety scanner from stalling on hash tokens ([#3043](https://github.com/vibeunion/supacloud/issues/3043)) ([26c0adb](https://github.com/vibeunion/supacloud/commit/26c0adbc771b6e558dbc86ffc380298b99fb24b1))
* **control-bff,studio-host,data-gateway:** close Rust route/method parity gaps and add parity + transport contract gates ([#3447](https://github.com/vibeunion/supacloud/issues/3447)) ([085859a](https://github.com/vibeunion/supacloud/commit/085859a4b0ce7725f4d41c1e8a2c046f093a607c))
* **db,compiler,opsd:** automate Bun SQL host pool lifecycle and URL boundary validation ([#3485](https://github.com/vibeunion/supacloud/issues/3485)) ([bba926b](https://github.com/vibeunion/supacloud/commit/bba926b455ca4b597d27a3b468004830c04f5efb))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))
* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))
* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))
* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))
* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))
* **db:** lazy-load libpg-query so backend bundles stay portable ([#3500](https://github.com/vibeunion/supacloud/issues/3500)) ([1a14722](https://github.com/vibeunion/supacloud/commit/1a14722c13d5e8c530add70fc44ebd5408ea3972))
* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))
* **compiler,host:** eliminate per-request decoder allocations and flatten bun-native hot paths ([#3532](https://github.com/vibeunion/supacloud/issues/3532)) ([6ac8088](https://github.com/vibeunion/supacloud/commit/6ac8088281642962b9d3de6b16b047634d09e485))
* **host,compiler:** decouple pendingWork direct fast-path and optimize AOT response serializers ([#3390](https://github.com/vibeunion/supacloud/issues/3390)) ([48f93b4](https://github.com/vibeunion/supacloud/commit/48f93b4da1cfb492a70fc88443e8a859f027e8a6))
* **management-api,supacloud-lite:** isolate tenant Bun.build env and precompile TypeBox checks ([#3269](https://github.com/vibeunion/supacloud/issues/3269)) ([f2d97d2](https://github.com/vibeunion/supacloud/commit/f2d97d20c54650f369491cdad209172f04b92837))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))
* **compiler:** migrate migration-policy, consumer verification, and model-tooling to @supacloud/host ([#3382](https://github.com/vibeunion/supacloud/issues/3382)) ([5db2008](https://github.com/vibeunion/supacloud/commit/5db200871766fc6b355e426759487c95b0a226c2))
* release main ([#3049](https://github.com/vibeunion/supacloud/issues/3049)) ([ff28e20](https://github.com/vibeunion/supacloud/commit/ff28e207c270dc7684943787c40f58ef89734bf7))
* release main ([#3053](https://github.com/vibeunion/supacloud/issues/3053)) ([326ba47](https://github.com/vibeunion/supacloud/commit/326ba474a52cb425c8f2f5c238c5c02d287e0af2))
* release main ([#3073](https://github.com/vibeunion/supacloud/issues/3073)) ([6193160](https://github.com/vibeunion/supacloud/commit/6193160d67c8f78251c2b25d87e7759245c29682))
* release main ([#3111](https://github.com/vibeunion/supacloud/issues/3111)) ([7dbb36a](https://github.com/vibeunion/supacloud/commit/7dbb36a848669a0606ad941cf90ee9d0e8da7074))
* release main ([#3124](https://github.com/vibeunion/supacloud/issues/3124)) ([1ebb483](https://github.com/vibeunion/supacloud/commit/1ebb483daf4121cf6c42421a88826e3e2ac9447a))
* release main ([#3138](https://github.com/vibeunion/supacloud/issues/3138)) ([336d721](https://github.com/vibeunion/supacloud/commit/336d7219e63148d146e91c043bf14c44f1073b2f))
* release main ([#3143](https://github.com/vibeunion/supacloud/issues/3143)) ([96973ee](https://github.com/vibeunion/supacloud/commit/96973ee95c91618c52cfb386cf706aaa23e30e1f))
* release main ([#3147](https://github.com/vibeunion/supacloud/issues/3147)) ([077323b](https://github.com/vibeunion/supacloud/commit/077323bffbc6426de273b4234ae8698146e58437))
* release main ([#3154](https://github.com/vibeunion/supacloud/issues/3154)) ([f8ff852](https://github.com/vibeunion/supacloud/commit/f8ff85272564e947428fcf4573aef3d0b0653c36))
* release main ([#3168](https://github.com/vibeunion/supacloud/issues/3168)) ([b8c0e1c](https://github.com/vibeunion/supacloud/commit/b8c0e1c82487452943abad13562dfe640ede486d))
* release main ([#3180](https://github.com/vibeunion/supacloud/issues/3180)) ([9ef789c](https://github.com/vibeunion/supacloud/commit/9ef789c20c49b73a74eda9e9764f48ff6c85103d))
* release main ([#3194](https://github.com/vibeunion/supacloud/issues/3194)) ([9bde6ed](https://github.com/vibeunion/supacloud/commit/9bde6ed32ec39ae622f2abf960da6975f3b4561f))
* release main ([#3216](https://github.com/vibeunion/supacloud/issues/3216)) ([63a8aec](https://github.com/vibeunion/supacloud/commit/63a8aec1db6789a9511905a19bb0747d67a675a9))
* release main ([#3242](https://github.com/vibeunion/supacloud/issues/3242)) ([c3efbf5](https://github.com/vibeunion/supacloud/commit/c3efbf5018a279a8c9f7d41d6192b1624714bf8d))
* release main ([#3249](https://github.com/vibeunion/supacloud/issues/3249)) ([23eb40b](https://github.com/vibeunion/supacloud/commit/23eb40b344a7526d84c6180209068ba2ef4eaaf9))
* release main ([#3253](https://github.com/vibeunion/supacloud/issues/3253)) ([47df7d0](https://github.com/vibeunion/supacloud/commit/47df7d070b506167f1b8ee657dec7dfefb6c3bf1))
* release main ([#3254](https://github.com/vibeunion/supacloud/issues/3254)) ([9c35df7](https://github.com/vibeunion/supacloud/commit/9c35df7bfbcf631108faa0598c73f3007d7a85da))
* release main ([#3263](https://github.com/vibeunion/supacloud/issues/3263)) ([067dc1b](https://github.com/vibeunion/supacloud/commit/067dc1b8fc02faf340b110436dd7a48d37303a48))
* release main ([#3266](https://github.com/vibeunion/supacloud/issues/3266)) ([c7966bc](https://github.com/vibeunion/supacloud/commit/c7966bcf121ddd305af7a7c88697f527df365679))
* release main ([#3274](https://github.com/vibeunion/supacloud/issues/3274)) ([131d222](https://github.com/vibeunion/supacloud/commit/131d222c9c2c29d19d96bf0f2bce90b79febaad9))
* release main ([#3282](https://github.com/vibeunion/supacloud/issues/3282)) ([2d4498c](https://github.com/vibeunion/supacloud/commit/2d4498cb3ff53585a300a62a8aef33ff60c68f13))
* release main ([#3324](https://github.com/vibeunion/supacloud/issues/3324)) ([419668d](https://github.com/vibeunion/supacloud/commit/419668d4f3dc1f543d87666bb20d1ed81033decb))
* release main ([#3333](https://github.com/vibeunion/supacloud/issues/3333)) ([08febfa](https://github.com/vibeunion/supacloud/commit/08febfae91350c19b972fe996b8f4298af5a1abd))
* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))
* release main ([#3342](https://github.com/vibeunion/supacloud/issues/3342)) ([92077ae](https://github.com/vibeunion/supacloud/commit/92077ae0f9c85f9a7353137bd79b58dd8173014a))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3361](https://github.com/vibeunion/supacloud/issues/3361)) ([9683ae1](https://github.com/vibeunion/supacloud/commit/9683ae17dcbfd66b5f82198e1b2eb80f4d3e1ccd))
* release main ([#3366](https://github.com/vibeunion/supacloud/issues/3366)) ([7dddf16](https://github.com/vibeunion/supacloud/commit/7dddf16c792c14e157911ebc4e8b66bb3d8c9878))
* release main ([#3381](https://github.com/vibeunion/supacloud/issues/3381)) ([18803fd](https://github.com/vibeunion/supacloud/commit/18803fd9fae2ed3364a25f3af79341966bd80eeb))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))
* release main ([#3452](https://github.com/vibeunion/supacloud/issues/3452)) ([1492873](https://github.com/vibeunion/supacloud/commit/14928737c4a6ab329f81b937e8094b9f50d4daa3))
* release main ([#3459](https://github.com/vibeunion/supacloud/issues/3459)) ([c8db564](https://github.com/vibeunion/supacloud/commit/c8db5643582785ea3e71c33e031c378d867abfca))
* release main ([#3466](https://github.com/vibeunion/supacloud/issues/3466)) ([7e70b06](https://github.com/vibeunion/supacloud/commit/7e70b06a65db118925c70edfa5e7446c51aae6a8))
* release main ([#3475](https://github.com/vibeunion/supacloud/issues/3475)) ([6820b3f](https://github.com/vibeunion/supacloud/commit/6820b3f3cef265e52aed4890f546c74e14ac8b1b))
* release main ([#3479](https://github.com/vibeunion/supacloud/issues/3479)) ([e233e21](https://github.com/vibeunion/supacloud/commit/e233e21fa042db9015c40bc1fddee4cacdef5bb6))
* release main ([#3487](https://github.com/vibeunion/supacloud/issues/3487)) ([cd31ea3](https://github.com/vibeunion/supacloud/commit/cd31ea3b47b30e1ba1719558d77e7e990f88e600))
* release main ([#3489](https://github.com/vibeunion/supacloud/issues/3489)) ([556a19f](https://github.com/vibeunion/supacloud/commit/556a19feb261e9e604370781226b10def6ea69d1))
* release main ([#3495](https://github.com/vibeunion/supacloud/issues/3495)) ([c184a29](https://github.com/vibeunion/supacloud/commit/c184a297ab846693a79bc5059a1f1bab4eb7eb6f))
* release main ([#3499](https://github.com/vibeunion/supacloud/issues/3499)) ([22b79bb](https://github.com/vibeunion/supacloud/commit/22b79bbb960b6b3766f9d88ad2d99bc61521f9b8))
* release main ([#3503](https://github.com/vibeunion/supacloud/issues/3503)) ([4f5c024](https://github.com/vibeunion/supacloud/commit/4f5c024027c2c1bda1bed5b4e6af62ed65b946f4))
* release main ([#3507](https://github.com/vibeunion/supacloud/issues/3507)) ([76204b1](https://github.com/vibeunion/supacloud/commit/76204b133e874d3508d22fbe0de01130e3f8854e))
* release main ([#3513](https://github.com/vibeunion/supacloud/issues/3513)) ([0078fe4](https://github.com/vibeunion/supacloud/commit/0078fe4bf8317124b16625ea3f803e177b1e0781))
* release main ([#3536](https://github.com/vibeunion/supacloud/issues/3536)) ([368ea23](https://github.com/vibeunion/supacloud/commit/368ea23de898fec74745e0cab65a14177b5eb872))
* release main ([#3545](https://github.com/vibeunion/supacloud/issues/3545)) ([bd92801](https://github.com/vibeunion/supacloud/commit/bd928019e0d58911f229f2c5473ee0331032e6bc))
* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))
* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))
</details>

<details><summary>host: 0.11.0</summary>

## [0.11.0](https://github.com/vibeunion/supacloud/compare/host-v0.10.0...host-v0.11.0) (2026-12-25)


### Features

* **ai-gateway:** add dedicated Rust AI gateway data plane, Pingap SSE routing, and Bun governance hooks ([#3393](https://github.com/vibeunion/supacloud/issues/3393)) ([d770a89](https://github.com/vibeunion/supacloud/commit/d770a8980d3f2003b89c8706caaa9c7327b3e838))
* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **app,compiler,host:** add strongly-typed SSE contracts and trusted-json AOT response serialization ([#3335](https://github.com/vibeunion/supacloud/issues/3335)) ([208acd3](https://github.com/vibeunion/supacloud/commit/208acd37112453976798e60922edb493eec8db38))
* **app,compiler,host:** complete Metalama Wave 10 cross-package ceiling closure ([#3543](https://github.com/vibeunion/supacloud/issues/3543)) ([b09e566](https://github.com/vibeunion/supacloud/commit/b09e5667e2b27ad7147f5bdc3979b04e648ba6a5))
* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))
* **compiler,host,db:** add Wave F discriminated SSE/NDJSON AOT, Splinter RLS rules, WebMCP codegen, 405 Allow & Bun.sql dirty hub ([#3340](https://github.com/vibeunion/supacloud/issues/3340)) ([44f3f38](https://github.com/vibeunion/supacloud/commit/44f3f380bc17230e98f5c302ff8c613af964700d))
* **compiler,host,db:** default bun-native AOT parity, --bytecode --trim Stage-2 sandbox & Bun.sql hardening ([#3331](https://github.com/vibeunion/supacloud/issues/3331)) ([38d467c](https://github.com/vibeunion/supacloud/commit/38d467cac567ab028d4db91b2a76ec5a900dcdb1))
* **compiler,host:** preserve .aot.ts types, devirtualize controller invokers & add Stage-2 PGO derive-binary ([#3537](https://github.com/vibeunion/supacloud/issues/3537)) ([8c78e03](https://github.com/vibeunion/supacloud/commit/8c78e039730abfeb74e7f661fed8fa68f521a000))
* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **compiler,host:** preserve bytecode FTL JIT identifiers, isolate params mutability & seal Stage-1/2 .aot.ts bundling ([#3539](https://github.com/vibeunion/supacloud/issues/3539)) ([95b51ae](https://github.com/vibeunion/supacloud/commit/95b51aea3d35e004f15363dad041055790ae6470))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))
* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))
* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))
* **host:** add .js extensions to relative imports for NodeNext consumers ([#3389](https://github.com/vibeunion/supacloud/issues/3389)) ([cdcd895](https://github.com/vibeunion/supacloud/commit/cdcd89553cc05fcfd2474f35900483d2ebec211f))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))
* **worker:** use monotonic clock for claim rate limiting ([#3395](https://github.com/vibeunion/supacloud/issues/3395)) ([d3ad1ed](https://github.com/vibeunion/supacloud/commit/d3ad1edd3d20b5f9bfe8a81785dce25c72d9872f))


### Performance Improvements

* **compiler,host,commands,db:** Waves A-E AOT zero-alloc dispatch + Roslyn-style contract-level incremental short-circuiting ([#3334](https://github.com/vibeunion/supacloud/issues/3334)) ([2398491](https://github.com/vibeunion/supacloud/commit/2398491ede185bdbdd2020cb38f0ba8c185c04fb))
* **compiler,host:** eliminate per-request decoder allocations and flatten bun-native hot paths ([#3532](https://github.com/vibeunion/supacloud/issues/3532)) ([6ac8088](https://github.com/vibeunion/supacloud/commit/6ac8088281642962b9d3de6b16b047634d09e485))
* **host,compiler:** decouple pendingWork direct fast-path and optimize AOT response serializers ([#3390](https://github.com/vibeunion/supacloud/issues/3390)) ([48f93b4](https://github.com/vibeunion/supacloud/commit/48f93b4da1cfb492a70fc88443e8a859f027e8a6))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* release main ([#3282](https://github.com/vibeunion/supacloud/issues/3282)) ([2d4498c](https://github.com/vibeunion/supacloud/commit/2d4498cb3ff53585a300a62a8aef33ff60c68f13))
* release main ([#3333](https://github.com/vibeunion/supacloud/issues/3333)) ([08febfa](https://github.com/vibeunion/supacloud/commit/08febfae91350c19b972fe996b8f4298af5a1abd))
* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))
* release main ([#3342](https://github.com/vibeunion/supacloud/issues/3342)) ([92077ae](https://github.com/vibeunion/supacloud/commit/92077ae0f9c85f9a7353137bd79b58dd8173014a))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3366](https://github.com/vibeunion/supacloud/issues/3366)) ([7dddf16](https://github.com/vibeunion/supacloud/commit/7dddf16c792c14e157911ebc4e8b66bb3d8c9878))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))
* release main ([#3507](https://github.com/vibeunion/supacloud/issues/3507)) ([76204b1](https://github.com/vibeunion/supacloud/commit/76204b133e874d3508d22fbe0de01130e3f8854e))
* release main ([#3513](https://github.com/vibeunion/supacloud/issues/3513)) ([0078fe4](https://github.com/vibeunion/supacloud/commit/0078fe4bf8317124b16625ea3f803e177b1e0781))
* release main ([#3536](https://github.com/vibeunion/supacloud/issues/3536)) ([368ea23](https://github.com/vibeunion/supacloud/commit/368ea23de898fec74745e0cab65a14177b5eb872))
* release main ([#3545](https://github.com/vibeunion/supacloud/issues/3545)) ([bd92801](https://github.com/vibeunion/supacloud/commit/bd928019e0d58911f229f2c5473ee0331032e6bc))
</details>

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).