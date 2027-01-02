# Changelog

## Unreleased

### Features

* **cli:** add atomic named and explicit environment profiles with secret-safe status output
* **cli:** add immutable frontend release upload, activation, and authoritative readback
* **functions:** deploy caller-hash-bound prebuilt runtime artifacts without rebundling

### Bug Fixes

* **cli:** fail closed for production and read-only writes, and require exact production confirmation
* **functions:** bound release mutation response reads and report uncertain outcomes without response content
* **cli:** honor explicit project refs consistently while preventing production cross-ref writes

## [0.170.2](https://github.com/vibeunion/supacloud/compare/cli-v0.170.1...cli-v0.170.2) (2027-01-02)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3753](https://github.com/vibeunion/supacloud/issues/3753)) ([285f582](https://github.com/vibeunion/supacloud/commit/285f582c0a988f0420232b733790f0d27406cd78))

## [0.170.1](https://github.com/vibeunion/supacloud/compare/cli-v0.170.0...cli-v0.170.1) (2027-01-02)


### Bug Fixes

* **db,model-tooling,cli:** admit db-zenstack 0.14 in peer and starter ranges ([#3750](https://github.com/vibeunion/supacloud/issues/3750)) ([337f5eb](https://github.com/vibeunion/supacloud/commit/337f5eb7d2839bb7a8dff986340bf42f8dd4a0b6))

## [0.170.0](https://github.com/vibeunion/supacloud/compare/cli-v0.169.2...cli-v0.170.0) (2027-01-02)


### Features

* **sdk:** ship zero-dependency data-plane client & @supacloud/js/miniprogram and remove @supabase/supabase-js ([#3745](https://github.com/vibeunion/supacloud/issues/3745)) ([c449bb8](https://github.com/vibeunion/supacloud/commit/c449bb827d267374d5aa77f6d716d43128228dc5))

## [0.169.2](https://github.com/vibeunion/supacloud/compare/cli-v0.169.1...cli-v0.169.2) (2027-01-01)


### Bug Fixes

* **cli:** retain fatal migration import errors after warning cap ([#3740](https://github.com/vibeunion/supacloud/issues/3740)) ([2c46168](https://github.com/vibeunion/supacloud/commit/2c46168e355a7325cf2623c689921d19a1a8f052))

## [0.169.1](https://github.com/vibeunion/supacloud/compare/cli-v0.169.0...cli-v0.169.1) (2027-01-01)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3735](https://github.com/vibeunion/supacloud/issues/3735)) ([63847a8](https://github.com/vibeunion/supacloud/commit/63847a8b8e585766f1b88f7d961c09373faa264b))

## [0.169.0](https://github.com/vibeunion/supacloud/compare/cli-v0.168.0...cli-v0.169.0) (2027-01-01)


### Features

* **auth,ops:** Zero-Fork FerrisKey v0.10.2 production closure, JWKS/Abyss sync & dual-DB DR / FerrisKey 多 Realm 生产就绪与双库灾备闭环 ([#3722](https://github.com/vibeunion/supacloud/issues/3722)) ([a19d8f3](https://github.com/vibeunion/supacloud/commit/a19d8f3e7d2e13f9cd29b0c1d6fca78492e03dbf))


### Miscellaneous Chores

* release main ([#3732](https://github.com/vibeunion/supacloud/issues/3732)) ([43921ea](https://github.com/vibeunion/supacloud/commit/43921ea745ce70f81694d69b1887bc7d3787bb0e))

## [0.168.0](https://github.com/vibeunion/supacloud/compare/cli-v0.167.1...cli-v0.168.0) (2027-01-01)


### Features

* **cli:** add generic MySQL, CSV, and SQL migration import planner ([#3727](https://github.com/vibeunion/supacloud/issues/3727)) ([550b8a6](https://github.com/vibeunion/supacloud/commit/550b8a6090affeaf4cac7122cf21f6290cf361f7))

## [0.167.1](https://github.com/vibeunion/supacloud/compare/cli-v0.167.0...cli-v0.167.1) (2027-01-01)


### Miscellaneous Chores

* release main ([#3697](https://github.com/vibeunion/supacloud/issues/3697)) ([d975b30](https://github.com/vibeunion/supacloud/commit/d975b30b4326ce375e28bd202a06a5b76e9d6922))

## [0.167.0](https://github.com/vibeunion/supacloud/compare/cli-v0.166.1...cli-v0.167.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.166.1](https://github.com/vibeunion/supacloud/compare/cli-v0.166.0...cli-v0.166.1) (2026-12-31)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3690](https://github.com/vibeunion/supacloud/issues/3690)) ([b070c25](https://github.com/vibeunion/supacloud/commit/b070c25c1c9ef6ce2e659ba3668cc711c041e474))

## [0.166.0](https://github.com/vibeunion/supacloud/compare/cli-v0.165.2...cli-v0.166.0) (2026-12-31)


### Features

* **auth:** seamless Supabase JWT/key import, cross-ref alias & pure-Rust native WeChat auth closure ([#3681](https://github.com/vibeunion/supacloud/issues/3681)) ([7aff555](https://github.com/vibeunion/supacloud/commit/7aff55516d9baecb05329e0ab3a14ca71f0970f6))
* **postrust,js:** enable pgvector by default and add typed vector codecs & typegen ([#3684](https://github.com/vibeunion/supacloud/issues/3684)) ([e272fbd](https://github.com/vibeunion/supacloud/commit/e272fbd772a7d97479cd9a5bfab8c3372108cb4f))
* **realtime:** stream pgoutput v1 invalidations and retire postgres_changes & container rollback ([#3686](https://github.com/vibeunion/supacloud/issues/3686)) ([c4f7137](https://github.com/vibeunion/supacloud/commit/c4f7137c3e0a246f04e933308f368ff1602710d0))

## [0.165.2](https://github.com/vibeunion/supacloud/compare/cli-v0.165.1...cli-v0.165.2) (2026-12-30)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3665](https://github.com/vibeunion/supacloud/issues/3665)) ([9039489](https://github.com/vibeunion/supacloud/commit/90394894873557218feaf7eccdf623ad47df8bce))

## [0.165.1](https://github.com/vibeunion/supacloud/compare/cli-v0.165.0...cli-v0.165.1) (2026-12-30)


### Miscellaneous Chores

* release main ([#3658](https://github.com/vibeunion/supacloud/issues/3658)) ([b13d11e](https://github.com/vibeunion/supacloud/commit/b13d11eed4d3872e6197767ed7fd1fa8204adfed))

## [0.165.0](https://github.com/vibeunion/supacloud/compare/cli-v0.164.0...cli-v0.165.0) (2026-12-30)


### Features

* **cli:** support profile proxies, XDG named profiles, and ship status ([#3654](https://github.com/vibeunion/supacloud/issues/3654)) ([b4a2840](https://github.com/vibeunion/supacloud/commit/b4a2840be8de362a8698381684abd08c738bdd40))

## [0.164.0](https://github.com/vibeunion/supacloud/compare/cli-v0.163.1...cli-v0.164.0) (2026-12-30)


### Features

* **platform:** complete Waves 2-5 JIT credentials, host lockout, compiler LSP, CLI &lt;2kL split & VS Code quickfixes ([#3653](https://github.com/vibeunion/supacloud/issues/3653)) ([fc48915](https://github.com/vibeunion/supacloud/commit/fc48915df0620db2a0592d1f8fb29a1408ec5ecf))

## [0.163.1](https://github.com/vibeunion/supacloud/compare/cli-v0.163.0...cli-v0.163.1) (2026-12-30)


### Bug Fixes

* **db,model-tooling,cli:** admit db-zenstack 0.13 in peer and starter ranges ([#3651](https://github.com/vibeunion/supacloud/issues/3651)) ([c3cd118](https://github.com/vibeunion/supacloud/commit/c3cd1188a1f84f42ba422df5ffee1da5be77e331))

## [0.163.0](https://github.com/vibeunion/supacloud/compare/cli-v0.162.3...cli-v0.163.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.162.3](https://github.com/vibeunion/supacloud/compare/cli-v0.162.2...cli-v0.162.3) (2026-12-29)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3637](https://github.com/vibeunion/supacloud/issues/3637)) ([4c6c7ae](https://github.com/vibeunion/supacloud/commit/4c6c7aeaefc8e4afa48cb5704a9c456de2b8f6ad))

## [0.162.2](https://github.com/vibeunion/supacloud/compare/cli-v0.162.1...cli-v0.162.2) (2026-12-29)


### Miscellaneous Chores

* release main ([#3635](https://github.com/vibeunion/supacloud/issues/3635)) ([4a4ae9d](https://github.com/vibeunion/supacloud/commit/4a4ae9d2a6a940f875555ee57de078c8102b2530))

## [0.162.1](https://github.com/vibeunion/supacloud/compare/cli-v0.162.0...cli-v0.162.1) (2026-12-29)


### Elegance & Refactoring

* replace hand-rolled implementations with mature libs and harden security ([#3620](https://github.com/vibeunion/supacloud/issues/3620)) ([1ddbeea](https://github.com/vibeunion/supacloud/commit/1ddbeea230ec507eae0e4552b0eea2637cc93667))

## [0.162.0](https://github.com/vibeunion/supacloud/compare/cli-v0.161.3...cli-v0.162.0) (2026-12-28)


### Features

* **crates,packages,scripts:** converge Rust-TS boundaries, AST zero-eval scanner, and edge/CLI bridges ([#3614](https://github.com/vibeunion/supacloud/issues/3614)) ([6a62459](https://github.com/vibeunion/supacloud/commit/6a62459f3048d07afc43c6845871adc8b2645ab1))

## [0.161.3](https://github.com/vibeunion/supacloud/compare/cli-v0.161.2...cli-v0.161.3) (2026-12-27)


### Elegance & Refactoring

* **rust,cli,contracts,compiler,opsd:** converge Rust-TS boundaries, CLI routing, and golden contract vectors ([#3606](https://github.com/vibeunion/supacloud/issues/3606)) ([012e5dc](https://github.com/vibeunion/supacloud/commit/012e5dcb8e5d019ce4c4a35f1248ec31d4dd4f43))

## [0.161.2](https://github.com/vibeunion/supacloud/compare/cli-v0.161.1...cli-v0.161.2) (2026-12-27)


### Elegance & Refactoring

* **gateway,security,control-bff,ops:** retire x-project-ref, legacy /v1/storage & /database/sql, runtime enc:v1, and gate HS256 API keys ([#3602](https://github.com/vibeunion/supacloud/issues/3602)) ([a1eedb6](https://github.com/vibeunion/supacloud/commit/a1eedb61eb4466e4dfd15094cd1e5bb421657d63))

## [0.161.1](https://github.com/vibeunion/supacloud/compare/cli-v0.161.0...cli-v0.161.1) (2026-12-27)


### Elegance & Refactoring

* **control-bff,data-gateway,cli,web-console,js:** govern and retire legacy control-plane storage, sql, auth, config, and functions routes ([#3594](https://github.com/vibeunion/supacloud/issues/3594)) ([0a995b2](https://github.com/vibeunion/supacloud/commit/0a995b2b763b15a8cdabaaf0f0291003cea1d747))
* **worker-supervisor,edge-runtime,delivery,cli:** raise Edge min_compat_epoch to 2 and retire legacy-bun and epoch-1 compat_flags ([#3593](https://github.com/vibeunion/supacloud/issues/3593)) ([fbe5adc](https://github.com/vibeunion/supacloud/commit/fbe5adc90b4278ea65321dafe548976b7d9c37b2))

## [0.161.0](https://github.com/vibeunion/supacloud/compare/cli-v0.160.1...cli-v0.161.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **cli,admin:** converge CLIs on pure Rust by default with @supacloud/compiler bridge ([#3580](https://github.com/vibeunion/supacloud/issues/3580)) ([787c5dd](https://github.com/vibeunion/supacloud/commit/787c5dd2c0a61fe2f684b037fe7d8229d6443d23))
* **compiler,opsd,control-bff,cli:** two-mode .NET PublishAot, closed zero-eval shims, and auto hosted promotion ([#3575](https://github.com/vibeunion/supacloud/issues/3575)) ([33f641b](https://github.com/vibeunion/supacloud/commit/33f641bdad11945db6f7680c975543c040c8ca33))
* **compiler,opsd,packages:** tiered Stage-2 AOT derivation and end-to-end .aot.ts type preservation ([#3571](https://github.com/vibeunion/supacloud/issues/3571)) ([e3b2fa7](https://github.com/vibeunion/supacloud/commit/e3b2fa7ca6dbbeee0d03adbb9a8ade61c03a536c))


### Bug Fixes

* **db,compiler,opsd,model-tooling:** pool tsgo syntax sessions, close global/indirect zero-eval gaps, and align db-zenstack range ([#3586](https://github.com/vibeunion/supacloud/issues/3586)) ([69d9295](https://github.com/vibeunion/supacloud/commit/69d9295028df89740b52cc79a1f4ead63d37a57b))
* **db,model-tooling,cli:** admit db-zenstack 0.12 in peer and starter dependency ranges ([#3588](https://github.com/vibeunion/supacloud/issues/3588)) ([59e538c](https://github.com/vibeunion/supacloud/commit/59e538ccbf24a2be9bf5cc7265c94a9ebf23b570))
* **delivery,cli,web-console,docs:** align release AOT capability and delivery_tier schemas with two-mode PublishAot ([#3576](https://github.com/vibeunion/supacloud/issues/3576)) ([082877b](https://github.com/vibeunion/supacloud/commit/082877b89a66e4543594a04e62d110374f99e8ee))


### Elegance & Refactoring

* **compiler,cli,admin,docs:** retire hostTarget, balanced aotProfile, queue delayMs, and bare .env fallback ([#3583](https://github.com/vibeunion/supacloud/issues/3583)) ([246818b](https://github.com/vibeunion/supacloud/commit/246818bc91a745d5da3bf085899c8d21d161a7c0))
* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.160.1](https://github.com/vibeunion/supacloud/compare/cli-v0.160.0...cli-v0.160.1) (2026-12-26)


### Miscellaneous Chores

* release main ([#3565](https://github.com/vibeunion/supacloud/issues/3565)) ([d55b7e4](https://github.com/vibeunion/supacloud/commit/d55b7e410eb032723e62b49d0ead03e134f093f7))

## [0.160.0](https://github.com/vibeunion/supacloud/compare/cli-v0.159.2...cli-v0.160.0) (2026-12-25)


### Features

* **compiler:** complete Metalama Wave 11 cross-package convergence and ceiling ([#3555](https://github.com/vibeunion/supacloud/issues/3555)) ([4dc4560](https://github.com/vibeunion/supacloud/commit/4dc456045bb2968187e3420f41b401ffc7945c5b))

## [0.159.2](https://github.com/vibeunion/supacloud/compare/cli-v0.159.1...cli-v0.159.2) (2026-12-25)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3541](https://github.com/vibeunion/supacloud/issues/3541)) ([f62d6af](https://github.com/vibeunion/supacloud/commit/f62d6af6feb0327d66f4bbcf84cc974b92cd4b7f))

## [0.159.1](https://github.com/vibeunion/supacloud/compare/cli-v0.159.0...cli-v0.159.1) (2026-12-25)


### Miscellaneous Chores

* release main ([#3536](https://github.com/vibeunion/supacloud/issues/3536)) ([368ea23](https://github.com/vibeunion/supacloud/commit/368ea23de898fec74745e0cab65a14177b5eb872))

## [0.159.0](https://github.com/vibeunion/supacloud/compare/cli-v0.158.3...cli-v0.159.0) (2026-12-25)


### Features

* **compiler,cli,standalone:** add client env governance, Vite preset, runtime config, and built OIDC smoke ([#3509](https://github.com/vibeunion/supacloud/issues/3509)) ([2b49925](https://github.com/vibeunion/supacloud/commit/2b499253738f019ddeb4e1c4de6268cec155c56b))


### Documentation

* regenerate and consolidate official documentation suite ([#3516](https://github.com/vibeunion/supacloud/issues/3516)) ([d476fa1](https://github.com/vibeunion/supacloud/commit/d476fa15274469a799e56fdde153b358ad62d28b))


### Miscellaneous Chores

* **governance:** encode AGENTS.md structural guardrails and empirical vibecoding checks ([#3511](https://github.com/vibeunion/supacloud/issues/3511)) ([5ac1234](https://github.com/vibeunion/supacloud/commit/5ac12349c0313d2dc0144890e620462641d68aad))

## [0.158.3](https://github.com/vibeunion/supacloud/compare/cli-v0.158.2...cli-v0.158.3) (2026-12-25)


### Bug Fixes

* **db:** accept db-zenstack 0.11 in peer range ([#3508](https://github.com/vibeunion/supacloud/issues/3508)) ([a194339](https://github.com/vibeunion/supacloud/commit/a1943399399554ac0d87859421bd575aa0f909b8))


### Miscellaneous Chores

* release main ([#3503](https://github.com/vibeunion/supacloud/issues/3503)) ([4f5c024](https://github.com/vibeunion/supacloud/commit/4f5c024027c2c1bda1bed5b4e6af62ed65b946f4))

## [0.158.2](https://github.com/vibeunion/supacloud/compare/cli-v0.158.1...cli-v0.158.2) (2026-12-25)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3490](https://github.com/vibeunion/supacloud/issues/3490)) ([8228fc8](https://github.com/vibeunion/supacloud/commit/8228fc8a3b8da40c1ba7ed35509dc1737794a0b3))


### Miscellaneous Chores

* release main ([#3495](https://github.com/vibeunion/supacloud/issues/3495)) ([c184a29](https://github.com/vibeunion/supacloud/commit/c184a297ab846693a79bc5059a1f1bab4eb7eb6f))

## [0.158.1](https://github.com/vibeunion/supacloud/compare/cli-v0.158.0...cli-v0.158.1) (2026-12-25)


### Miscellaneous Chores

* release main ([#3487](https://github.com/vibeunion/supacloud/issues/3487)) ([cd31ea3](https://github.com/vibeunion/supacloud/commit/cd31ea3b47b30e1ba1719558d77e7e990f88e600))

## [0.158.0](https://github.com/vibeunion/supacloud/compare/cli-v0.157.3...cli-v0.158.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))


### Miscellaneous Chores

* release main ([#3475](https://github.com/vibeunion/supacloud/issues/3475)) ([6820b3f](https://github.com/vibeunion/supacloud/commit/6820b3f3cef265e52aed4890f546c74e14ac8b1b))

## [0.157.3](https://github.com/vibeunion/supacloud/compare/cli-v0.157.2...cli-v0.157.3) (2026-12-24)


### Bug Fixes

* **cli:** require published compiler 0.96.0 ([#3472](https://github.com/vibeunion/supacloud/issues/3472)) ([b94449f](https://github.com/vibeunion/supacloud/commit/b94449fb27ae1001c99b8e4cd230b907d27214da))


### Miscellaneous Chores

* release main ([#3466](https://github.com/vibeunion/supacloud/issues/3466)) ([7e70b06](https://github.com/vibeunion/supacloud/commit/7e70b06a65db118925c70edfa5e7446c51aae6a8))

## [0.157.2](https://github.com/vibeunion/supacloud/compare/cli-v0.157.1...cli-v0.157.2) (2026-12-24)


### Miscellaneous Chores

* release main ([#3459](https://github.com/vibeunion/supacloud/issues/3459)) ([c8db564](https://github.com/vibeunion/supacloud/commit/c8db5643582785ea3e71c33e031c378d867abfca))

## [0.157.1](https://github.com/vibeunion/supacloud/compare/cli-v0.157.0...cli-v0.157.1) (2026-12-24)


### Miscellaneous Chores

* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))

## [0.157.0](https://github.com/vibeunion/supacloud/compare/cli-v0.156.0...cli-v0.157.0) (2026-12-24)


### Features

* **compiler,db:** add Metalama fabrics, aspect ordering/eligibility, and data-plane contracts ([#3427](https://github.com/vibeunion/supacloud/issues/3427)) ([0db5df0](https://github.com/vibeunion/supacloud/commit/0db5df0b3bc184d93dae1e032f5ffe02a73945a2))


### Bug Fixes

* **ci:** protect release merge runs from pending cancellation ([#3430](https://github.com/vibeunion/supacloud/issues/3430)) ([e438ab7](https://github.com/vibeunion/supacloud/commit/e438ab78a58546bc9503917e49e104a0040eaf43))
* **db:** accept db-zenstack 0.10 in peer range ([#3434](https://github.com/vibeunion/supacloud/issues/3434)) ([14199c2](https://github.com/vibeunion/supacloud/commit/14199c232e3461e14852688320dbcf0b3e8aba88))

## [0.156.0](https://github.com/vibeunion/supacloud/compare/cli-v0.155.4...cli-v0.156.0) (2026-12-24)


### Features

* **ai-gateway:** add declarative provider, MCP guard, async batch usage sink, CLI schema, and PG ledger contracts ([#3397](https://github.com/vibeunion/supacloud/issues/3397)) ([673f309](https://github.com/vibeunion/supacloud/commit/673f309ae8b8ca2a84f0baaabf8de3f60eab4c36))
* **control-bff,opsd,pingap-edge:** support native application runtime deployment and cutover ([#3414](https://github.com/vibeunion/supacloud/issues/3414)) ([0c01df7](https://github.com/vibeunion/supacloud/commit/0c01df742c55125e29641739e2cce4a1e8614b76))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **cli:** sync published compiler dependency ([#3384](https://github.com/vibeunion/supacloud/issues/3384)) ([eccdd15](https://github.com/vibeunion/supacloud/commit/eccdd155db4f4e6e16c9f1cd7a2eb98246552efd))
* **cli:** verify post-activation runtime readiness and self-heal APPLICATION_DEPLOY_PLAN_UNVERIFIED ([#3413](https://github.com/vibeunion/supacloud/issues/3413)) ([e50caff](https://github.com/vibeunion/supacloud/commit/e50caff965397beb4c9195ce0967d4b030929bc6))
* **security,compiler,edge-runtime:** close security review findings and enforce AOT zero-eval ([#3426](https://github.com/vibeunion/supacloud/issues/3426)) ([f34fb2c](https://github.com/vibeunion/supacloud/commit/f34fb2ca474ef99527d75ed0fc8a860b40b519bb))


### Miscellaneous Chores

* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.155.4](https://github.com/vibeunion/supacloud/compare/cli-v0.155.3...cli-v0.155.4) (2026-12-22)


### Miscellaneous Chores

* release main ([#3381](https://github.com/vibeunion/supacloud/issues/3381)) ([18803fd](https://github.com/vibeunion/supacloud/commit/18803fd9fae2ed3364a25f3af79341966bd80eeb))

## [0.155.3](https://github.com/vibeunion/supacloud/compare/cli-v0.155.2...cli-v0.155.3) (2026-12-22)


### Bug Fixes

* **db:** accept db-zenstack 0.9 in peer range and block npm publish on mismatch ([#3365](https://github.com/vibeunion/supacloud/issues/3365)) ([bcbe619](https://github.com/vibeunion/supacloud/commit/bcbe619c01faacdc53580e95309dd75b82fbffdb))

## [0.155.2](https://github.com/vibeunion/supacloud/compare/cli-v0.155.1...cli-v0.155.2) (2026-12-22)


### Bug Fixes

* **quality:** resolve open GitHub Code Quality findings ([#3359](https://github.com/vibeunion/supacloud/issues/3359)) ([1268ece](https://github.com/vibeunion/supacloud/commit/1268ece07da64a007ad17e8b80cb0d38dbb164b2))

## [0.155.1](https://github.com/vibeunion/supacloud/compare/cli-v0.155.0...cli-v0.155.1) (2026-12-22)


### Miscellaneous Chores

* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))

## [0.155.0](https://github.com/vibeunion/supacloud/compare/cli-v0.154.2...cli-v0.155.0) (2026-12-21)


### Features

* **compiler,db:** upgrade workspace to TypeScript 7.1.2 GA, add offline Content Mapper and Snapshot layer LSP ([#3341](https://github.com/vibeunion/supacloud/issues/3341)) ([a2a242d](https://github.com/vibeunion/supacloud/commit/a2a242dcd0696c2f5e42862b135128ade067e309))

## [0.154.2](https://github.com/vibeunion/supacloud/compare/cli-v0.154.1...cli-v0.154.2) (2026-12-21)


### Miscellaneous Chores

* release main ([#3337](https://github.com/vibeunion/supacloud/issues/3337)) ([1bc77f4](https://github.com/vibeunion/supacloud/commit/1bc77f49360a0c755a096aafed601f51a0312192))

## [0.154.1](https://github.com/vibeunion/supacloud/compare/cli-v0.154.0...cli-v0.154.1) (2026-12-21)


### Bug Fixes

* **db:** accept @supacloud/db-zenstack 0.7.x in the @supacloud/db peer range ([#3332](https://github.com/vibeunion/supacloud/issues/3332)) ([e9753f5](https://github.com/vibeunion/supacloud/commit/e9753f504f9d1ce5084fc3f0eb1dd98d4d3e4ce2))

## [0.154.0](https://github.com/vibeunion/supacloud/compare/cli-v0.153.1...cli-v0.154.0) (2026-12-21)


### Features

* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 33-37 default-on cutover, edge container, pg-tune, control-bff model-candidate, repo-doctor gates & realtime switch ([5b1e0e7](https://github.com/vibeunion/supacloud/commit/5b1e0e74074e5c53a4f1914ebf0ce9b80d3df207))


### Bug Fixes

* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))

## [0.153.1](https://github.com/vibeunion/supacloud/compare/cli-v0.153.0...cli-v0.153.1) (2026-12-20)


### Miscellaneous Chores

* release main ([#3312](https://github.com/vibeunion/supacloud/issues/3312)) ([64a379f](https://github.com/vibeunion/supacloud/commit/64a379ffee632340bfc7b729c7dc178ffeb3d6c0))

## [0.153.0](https://github.com/vibeunion/supacloud/compare/cli-v0.152.2...cli-v0.153.0) (2026-12-20)


### Features

* **host,edge-runtime,lite,cli:** extract standalone zero-Elysia @supacloud/host and purge elysia/exact-mirror deps ([#3292](https://github.com/vibeunion/supacloud/issues/3292)) ([be1a69d](https://github.com/vibeunion/supacloud/commit/be1a69d658644e05fc1f8ca00cd168f127016a94))
* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))


### Bug Fixes

* **cli:** sync published compiler dependency ([#3279](https://github.com/vibeunion/supacloud/issues/3279)) ([c836a19](https://github.com/vibeunion/supacloud/commit/c836a19525b6c08826bcdc46a8335b78a0977c87))


### Miscellaneous Chores

* adopt incremental bun check -i, svelte-check --tsgo, and bun fmt gates ([#3290](https://github.com/vibeunion/supacloud/issues/3290)) ([f0b93f4](https://github.com/vibeunion/supacloud/commit/f0b93f49485e1f919fb57cc92616b7c81c217bd5))

## [0.152.2](https://github.com/vibeunion/supacloud/compare/cli-v0.152.1...cli-v0.152.2) (2026-12-19)


### Miscellaneous Chores

* release main ([#3274](https://github.com/vibeunion/supacloud/issues/3274)) ([131d222](https://github.com/vibeunion/supacloud/commit/131d222c9c2c29d19d96bf0f2bce90b79febaad9))

## [0.152.1](https://github.com/vibeunion/supacloud/compare/cli-v0.152.0...cli-v0.152.1) (2026-12-19)


### Bug Fixes

* **db:** accept db-zenstack 0.6 in published peer graph ([#3265](https://github.com/vibeunion/supacloud/issues/3265)) ([5285b21](https://github.com/vibeunion/supacloud/commit/5285b21159af0384ff24c22bca26962dfcd5b19f))

## [0.152.0](https://github.com/vibeunion/supacloud/compare/cli-v0.151.0...cli-v0.152.0) (2026-12-19)


### Features

* **runtime,aot:** upgrade Bun baseline to 1.5.0 with TypeBox static AOT codegen and native Bun.serve host ([#3262](https://github.com/vibeunion/supacloud/issues/3262)) ([21f8ba3](https://github.com/vibeunion/supacloud/commit/21f8ba39628a55314c3c83eb9c2e88aa5de6a9e6))

## [0.151.0](https://github.com/vibeunion/supacloud/compare/cli-v0.150.2...cli-v0.151.0) (2026-12-19)


### Features

* **management-api:** add Rust Release Saga control plane, data-gateway, and CI binary delivery ([#3257](https://github.com/vibeunion/supacloud/issues/3257)) ([ef6f306](https://github.com/vibeunion/supacloud/commit/ef6f3068508da35e77187b89da7e7b8dfd16e087))


### Miscellaneous Chores

* release main ([#3253](https://github.com/vibeunion/supacloud/issues/3253)) ([47df7d0](https://github.com/vibeunion/supacloud/commit/47df7d070b506167f1b8ee657dec7dfefb6c3bf1))

## [0.150.2](https://github.com/vibeunion/supacloud/compare/cli-v0.150.1...cli-v0.150.2) (2026-12-19)


### Bug Fixes

* **ci:** align dependency compatibility pins after dependency updates ([#3250](https://github.com/vibeunion/supacloud/issues/3250)) ([a330630](https://github.com/vibeunion/supacloud/commit/a3306302870423bea9dc6618a62d52c82e0074d7))

## [0.150.1](https://github.com/vibeunion/supacloud/compare/cli-v0.150.0...cli-v0.150.1) (2026-12-18)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3243](https://github.com/vibeunion/supacloud/issues/3243)) ([dfcb702](https://github.com/vibeunion/supacloud/commit/dfcb702a9e506076658306987b7c1215893beaf8))


### Miscellaneous Chores

* release main ([#3242](https://github.com/vibeunion/supacloud/issues/3242)) ([c3efbf5](https://github.com/vibeunion/supacloud/commit/c3efbf5018a279a8c9f7d41d6192b1624714bf8d))

## [0.150.0](https://github.com/vibeunion/supacloud/compare/cli-v0.149.0...cli-v0.150.0) (2026-12-18)


### Features

* **edge-runtime,delivery:** add compatibility epochs, bidirectional flags, and host window gates ([#3215](https://github.com/vibeunion/supacloud/issues/3215)) ([93eec44](https://github.com/vibeunion/supacloud/commit/93eec44da123f76215472bc877d2a0780f09b975))

## [0.149.0](https://github.com/vibeunion/supacloud/compare/cli-v0.148.1...cli-v0.149.0) (2026-12-18)


### Features

* **postrust:** reconcile project runtime services and add runtime controls ([#3210](https://github.com/vibeunion/supacloud/issues/3210)) ([3b1ede1](https://github.com/vibeunion/supacloud/commit/3b1ede16683a10eeb455428d43cbd1ee6a6513cb))

## [0.148.1](https://github.com/vibeunion/supacloud/compare/cli-v0.148.0...cli-v0.148.1) (2026-12-17)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3192](https://github.com/vibeunion/supacloud/issues/3192)) ([578710d](https://github.com/vibeunion/supacloud/commit/578710d71607b5517389dfb4e3545a3686ebbb44))

## [0.148.0](https://github.com/vibeunion/supacloud/compare/cli-v0.147.0...cli-v0.148.0) (2026-12-17)


### Features

* **storage,cli:** unify 1GiB storage SSOT limits and preserve frontend public build env ([#3189](https://github.com/vibeunion/supacloud/issues/3189)) ([8e42844](https://github.com/vibeunion/supacloud/commit/8e4284429f5faac52650c0d3aa43f9f644e96b2a))

## [0.147.0](https://github.com/vibeunion/supacloud/compare/cli-v0.146.1...cli-v0.147.0) (2026-12-17)


### Features

* **frontend:** add explicit immutable release retention and prune ([#3185](https://github.com/vibeunion/supacloud/issues/3185)) ([caca46f](https://github.com/vibeunion/supacloud/commit/caca46fbcfffce7c0bae0879efd6e10a020cfe00))
* publish approval/worker packages and harden edge/deploy workflows ([#3187](https://github.com/vibeunion/supacloud/issues/3187)) ([168f5d0](https://github.com/vibeunion/supacloud/commit/168f5d0f5e5759da21aa050300a2c3258db1ee5e))


### Bug Fixes

* **frontend:** avoid full release verification during blob planning ([#3184](https://github.com/vibeunion/supacloud/issues/3184)) ([87bdd05](https://github.com/vibeunion/supacloud/commit/87bdd0500a4d0571eda7df278c0ca38b93cbd448))


### Miscellaneous Chores

* remove FA project naming ([#3179](https://github.com/vibeunion/supacloud/issues/3179)) ([41c553c](https://github.com/vibeunion/supacloud/commit/41c553c21e66e04a8bfb703a96b72458fe294f61))

## [0.146.1](https://github.com/vibeunion/supacloud/compare/cli-v0.146.0...cli-v0.146.1) (2026-12-16)


### Miscellaneous Chores

* release main ([#3173](https://github.com/vibeunion/supacloud/issues/3173)) ([5663815](https://github.com/vibeunion/supacloud/commit/5663815b324de2576a54d59fda14cfb63d43513d))

## [0.146.0](https://github.com/vibeunion/supacloud/compare/cli-v0.145.0...cli-v0.146.0) (2026-12-16)


### Features

* add permission catalog manifest sync and soft validation ([#3167](https://github.com/vibeunion/supacloud/issues/3167)) ([ca7849c](https://github.com/vibeunion/supacloud/commit/ca7849ceff38827d5879fa225104149106290f38))
* **compiler:** add offline database governance checks ([#3165](https://github.com/vibeunion/supacloud/issues/3165)) ([a27a6fb](https://github.com/vibeunion/supacloud/commit/a27a6fb6ce468f2afd8339e8e29db09924b5a3fc))

## [0.145.0](https://github.com/vibeunion/supacloud/compare/cli-v0.144.1...cli-v0.145.0) (2026-12-16)


### Features

* add Round-4 Vibecoding runtime consumers, golden enterprise template, and data-plane governance ([#3155](https://github.com/vibeunion/supacloud/issues/3155)) ([4859da7](https://github.com/vibeunion/supacloud/commit/4859da73b7c376ca6b97b7c0bded1659766c513d))
* **authz:** add [@supauth-backed](https://github.com/supauth-backed) resource RBAC+ReBAC across db, cli, app, and app-svelte ([#3158](https://github.com/vibeunion/supacloud/issues/3158)) ([5d57ee0](https://github.com/vibeunion/supacloud/commit/5d57ee02b7a17d5df809cf31e01a23202a97436e))


### Bug Fixes

* **cli:** make generated starters pass their own TypeScript 7 typecheck ([#3156](https://github.com/vibeunion/supacloud/issues/3156)) ([5bf3bd2](https://github.com/vibeunion/supacloud/commit/5bf3bd223ab1ca8a1422fb7d44674665014cf951))


### Miscellaneous Chores

* **svelte:** upgrade svelte-check to 4.8.0 and use the TS 7.1 content mapper ([#3153](https://github.com/vibeunion/supacloud/issues/3153)) ([a1dee69](https://github.com/vibeunion/supacloud/commit/a1dee698560b22547cf361feb40608635b39ae4e))

## [0.144.1](https://github.com/vibeunion/supacloud/compare/cli-v0.144.0...cli-v0.144.1) (2026-12-15)


### Bug Fixes

* **vibecoding:** guard RRF divisor and pgvector hnsw limits in hybrid search projection ([#3150](https://github.com/vibeunion/supacloud/issues/3150)) ([fbf9406](https://github.com/vibeunion/supacloud/commit/fbf9406ee56a7dc40459eca40c52dc5eaa2cb429))

## [0.144.0](https://github.com/vibeunion/supacloud/compare/cli-v0.143.0...cli-v0.144.0) (2026-12-15)


### Features

* add Round-3 enterprise Vibecoding codegen, @Schedule deploy manifest, and offline SQL-to-ZModel adoption ([#3144](https://github.com/vibeunion/supacloud/issues/3144)) ([4a3eeb2](https://github.com/vibeunion/supacloud/commit/4a3eeb21fa1acd7a870969689556bb337464c877))

## [0.143.0](https://github.com/vibeunion/supacloud/compare/cli-v0.142.0...cli-v0.143.0) (2026-12-15)


### Features

* add Round-2 Vibecoding 3-tier FSM, hybrid RRF search, [@pii](https://github.com/pii) auto-weaving, snapshot lock, @Job pgmq, and live MCP resources ([#3142](https://github.com/vibeunion/supacloud/issues/3142)) ([fb21042](https://github.com/vibeunion/supacloud/commit/fb21042db9434f3dffc49d6fef84fcd7b7e39ab3))

## [0.142.0](https://github.com/vibeunion/supacloud/compare/cli-v0.141.0...cli-v0.142.0) (2026-12-15)


### Features

* expand ZModel RLS projection with InitPlan, multi-role, composite SQL, and AST diffing ([#3137](https://github.com/vibeunion/supacloud/issues/3137)) ([3db50a2](https://github.com/vibeunion/supacloud/commit/3db50a213c64101e7623bc666d8c448761be5fb4))

## [0.141.0](https://github.com/vibeunion/supacloud/compare/cli-v0.140.0...cli-v0.141.0) (2026-12-13)


### Features

* **platform:** system auto-ops, platform settings, and CLI/admin capability surface ([#3123](https://github.com/vibeunion/supacloud/issues/3123)) ([fe87730](https://github.com/vibeunion/supacloud/commit/fe877307bb3c3ee978637375f8637e682acb9a8b))

## [0.140.0](https://github.com/vibeunion/supacloud/compare/cli-v0.139.3...cli-v0.140.0) (2026-12-13)


### Features

* **deploy,edge,postrust:** Slice 3 per-file asset upload, noisy-neighbor p95 SLO, and Postrust .2 sqlx 0.9.1 script ([#3118](https://github.com/vibeunion/supacloud/issues/3118)) ([54849fe](https://github.com/vibeunion/supacloud/commit/54849febbcda4fc94156265034d94f93e708b982))

## [0.139.3](https://github.com/vibeunion/supacloud/compare/cli-v0.139.2...cli-v0.139.3) (2026-12-12)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3113](https://github.com/vibeunion/supacloud/issues/3113)) ([5e3ec3e](https://github.com/vibeunion/supacloud/commit/5e3ec3e22e4e4cbc3a9e2fa526cc71c1d0707537))

## [0.139.2](https://github.com/vibeunion/supacloud/compare/cli-v0.139.1...cli-v0.139.2) (2026-12-12)


### Bug Fixes

* **db:** declare the model adapter peer as optional and current ([#3110](https://github.com/vibeunion/supacloud/issues/3110)) ([887500a](https://github.com/vibeunion/supacloud/commit/887500ae79fee415031cb0bdd16a138525358c24))

## [0.139.1](https://github.com/vibeunion/supacloud/compare/cli-v0.139.0...cli-v0.139.1) (2026-12-11)


### Miscellaneous Chores

* release main ([#3104](https://github.com/vibeunion/supacloud/issues/3104)) ([077a0f6](https://github.com/vibeunion/supacloud/commit/077a0f6149ffe4a12034e69fbb7c9fd7184437d9))

## [0.139.0](https://github.com/vibeunion/supacloud/compare/cli-v0.138.1...cli-v0.139.0) (2026-12-11)


### Features

* **cli:** declare background_routes and schedule policy, and unbreak ship deploy ([#3078](https://github.com/vibeunion/supacloud/issues/3078)) ([befbd02](https://github.com/vibeunion/supacloud/commit/befbd023f1cc9620ec8db3307db3f8e3a3ed14b3))


### Bug Fixes

* **cli:** sync published compiler dependency ([#3077](https://github.com/vibeunion/supacloud/issues/3077)) ([1b95902](https://github.com/vibeunion/supacloud/commit/1b95902737c06bfcebd1a1985ef636079e0be2c0))

## [0.138.1](https://github.com/vibeunion/supacloud/compare/cli-v0.138.0...cli-v0.138.1) (2026-12-11)


### Bug Fixes

* **cli:** stage edge-safe Function bundles ([#3075](https://github.com/vibeunion/supacloud/issues/3075)) ([2cabacc](https://github.com/vibeunion/supacloud/commit/2cabacc1c64f230115a244672f38696ad3360e8e))


### Miscellaneous Chores

* release main ([#3073](https://github.com/vibeunion/supacloud/issues/3073)) ([6193160](https://github.com/vibeunion/supacloud/commit/6193160d67c8f78251c2b25d87e7759245c29682))

## [0.138.0](https://github.com/vibeunion/supacloud/compare/cli-v0.137.1...cli-v0.138.0) (2026-12-11)


### Features

* **cli:** add ship deploy --dry-run ([#3061](https://github.com/vibeunion/supacloud/issues/3061)) ([5635706](https://github.com/vibeunion/supacloud/commit/56357064a38803739af92501865b7e11f70ffa1f))
* **cli:** allow opting out of generic migration RLS preflight ([#3054](https://github.com/vibeunion/supacloud/issues/3054)) ([86464e1](https://github.com/vibeunion/supacloud/commit/86464e1fba0dcdce8d00a964300a40293bf22e7b))
* **cli:** read-only deploy plan in ship preflight + Wrangler-alignment scope ([#3060](https://github.com/vibeunion/supacloud/issues/3060)) ([1ece26e](https://github.com/vibeunion/supacloud/commit/1ece26ebb55d5da0e0f89100664f286bc082f0f6))


### Bug Fixes

* **cli:** treat auth-only project API answers as reachable in the deploy smoke check ([#3059](https://github.com/vibeunion/supacloud/issues/3059)) ([d00d80f](https://github.com/vibeunion/supacloud/commit/d00d80f8bf60d2133afa6226b1109905179d6cfa))
* **management-api:** redirect published frontend sites from HTTP to HTTPS ([#3065](https://github.com/vibeunion/supacloud/issues/3065)) ([89761dc](https://github.com/vibeunion/supacloud/commit/89761dcaff6981cf090942a5a555b06d8840b4c1))
* **management-api:** reject function releases that silently drop active members ([#3056](https://github.com/vibeunion/supacloud/issues/3056)) ([6c2d922](https://github.com/vibeunion/supacloud/commit/6c2d9220284bd59d1275151a1985bfd05c27f084))

## [0.137.1](https://github.com/vibeunion/supacloud/compare/cli-v0.137.0...cli-v0.137.1) (2026-12-10)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3051](https://github.com/vibeunion/supacloud/issues/3051)) ([d62d6cd](https://github.com/vibeunion/supacloud/commit/d62d6cd21e87e7221fa2a22aac46a194f840c8dc))


### Miscellaneous Chores

* release main ([#3049](https://github.com/vibeunion/supacloud/issues/3049)) ([ff28e20](https://github.com/vibeunion/supacloud/commit/ff28e207c270dc7684943787c40f58ef89734bf7))

## [0.137.0](https://github.com/vibeunion/supacloud/compare/cli-v0.136.1...cli-v0.137.0) (2026-12-10)


### Features

* **cli:** converge declared backend schedules after ship ([#3038](https://github.com/vibeunion/supacloud/issues/3038)) ([fc85dd7](https://github.com/vibeunion/supacloud/commit/fc85dd7e229564d1844ddd52705db560b226c58a))
* **cli:** plan explicit backend function and schedule inventory ([#3036](https://github.com/vibeunion/supacloud/issues/3036)) ([3be4637](https://github.com/vibeunion/supacloud/commit/3be463758424aebf937c84bcaef39b76a037d94a))
* **cli:** publish declared backend functions as one atomic release ([#3037](https://github.com/vibeunion/supacloud/issues/3037)) ([e569829](https://github.com/vibeunion/supacloud/commit/e5698291a9c988aa95c80d0d75685454871c34cb))
* **cli:** support custom backend roots in ship preflight ([#3034](https://github.com/vibeunion/supacloud/issues/3034)) ([df774bd](https://github.com/vibeunion/supacloud/commit/df774bdac846b6de97466898f8d4c22ab88db850))

## [0.136.1](https://github.com/vibeunion/supacloud/compare/cli-v0.136.0...cli-v0.136.1) (2026-12-09)


### Bug Fixes

* **cli:** sync published compiler dependency ([#3013](https://github.com/vibeunion/supacloud/issues/3013)) ([3b6505b](https://github.com/vibeunion/supacloud/commit/3b6505b62bc871dd617a60dd4a00613c71d31119))

## [0.136.0](https://github.com/vibeunion/supacloud/compare/cli-v0.135.0...cli-v0.136.0) (2026-12-09)


### Features

* **compiler,cli:** anti-spaghetti governance ratchet + vibecoding extended eval ([#3012](https://github.com/vibeunion/supacloud/issues/3012)) ([fb1e24c](https://github.com/vibeunion/supacloud/commit/fb1e24c1aec823d109e07067db62ece44a815794))

## [0.135.0](https://github.com/vibeunion/supacloud/compare/cli-v0.134.0...cli-v0.135.0) (2026-12-09)


### Features

* expand media transform suite, CLI/Admin auth UX, and npm publish error handling ([#3004](https://github.com/vibeunion/supacloud/issues/3004)) ([e88c0fb](https://github.com/vibeunion/supacloud/commit/e88c0fb4a7073b761f1c7f04a7c8f439f0458b42))


### Bug Fixes

* **cli:** sync published compiler dependency ([#3003](https://github.com/vibeunion/supacloud/issues/3003)) ([c5b3362](https://github.com/vibeunion/supacloud/commit/c5b3362b665a96c2602b8e633dc2cbeb74031f3c))

## [0.134.0](https://github.com/vibeunion/supacloud/compare/cli-v0.133.0...cli-v0.134.0) (2026-12-09)


### Features

* **vibecoding:** Wave 7 + Vue 3 Chrome E2E, job-slice retries/DLQ, Slice UI UX, and pixel diff snapshots ([#2999](https://github.com/vibeunion/supacloud/issues/2999)) ([e2e6af6](https://github.com/vibeunion/supacloud/commit/e2e6af6431e028f264458ea9480c85a94f23460e))

## [0.133.0](https://github.com/vibeunion/supacloud/compare/cli-v0.132.1...cli-v0.133.0) (2026-12-09)


### Features

* add postgres major-upgrade provider and vibecoding workbench ([#2986](https://github.com/vibeunion/supacloud/issues/2986)) ([f59ad4f](https://github.com/vibeunion/supacloud/commit/f59ad4fbe85b1bd7ebf6fc15fbfb453bb8405b35))


### Miscellaneous Chores

* **deps:** upgrade TypeScript to 7.1.1-rc ([#2992](https://github.com/vibeunion/supacloud/issues/2992)) ([e2ec0db](https://github.com/vibeunion/supacloud/commit/e2ec0dbe3c2999cffccfd497ff64cb535d51906b))

## [0.132.1](https://github.com/vibeunion/supacloud/compare/cli-v0.132.0...cli-v0.132.1) (2026-12-06)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2975](https://github.com/vibeunion/supacloud/issues/2975)) ([0fc30ea](https://github.com/vibeunion/supacloud/commit/0fc30eaa82d93da9500a367f4e3d776c5faf6a95))

## [0.132.0](https://github.com/vibeunion/supacloud/compare/cli-v0.131.0...cli-v0.132.0) (2026-12-06)


### Features

* **cli:** simplify edge_functions deploy database secret binding ([#2972](https://github.com/vibeunion/supacloud/issues/2972)) ([2f9b78f](https://github.com/vibeunion/supacloud/commit/2f9b78f24eb423f8d437b31952fcd4ba5f3c682e))

## [0.131.0](https://github.com/vibeunion/supacloud/compare/cli-v0.130.0...cli-v0.131.0) (2026-12-06)


### Features

* compiler/IDE governance, Lite Studio/AppHost, PG workflow stores, sandbox proxy, and closing-the-loop Milestone G ([#2969](https://github.com/vibeunion/supacloud/issues/2969)) ([d558f65](https://github.com/vibeunion/supacloud/commit/d558f6571e00ab409ff9852126fa0b333067778d))

## [0.130.0](https://github.com/vibeunion/supacloud/compare/cli-v0.129.7...cli-v0.130.0) (2026-12-06)


### Features

* land generation compatibility, platform runtime, and one-container dev ([#2959](https://github.com/vibeunion/supacloud/issues/2959)) ([337d1af](https://github.com/vibeunion/supacloud/commit/337d1af52770c827ef42df136e7b98adabd2d638))

## [0.129.7](https://github.com/vibeunion/supacloud/compare/cli-v0.129.6...cli-v0.129.7) (2026-12-06)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2955](https://github.com/vibeunion/supacloud/issues/2955)) ([9aa2516](https://github.com/vibeunion/supacloud/commit/9aa25164dce544198b962af5728079fc08f5f6ac))

## [0.129.6](https://github.com/vibeunion/supacloud/compare/cli-v0.129.5...cli-v0.129.6) (2026-12-05)


### Miscellaneous Chores

* **deps:** bump elysia from 2.0.0-rc.4 to 2.0.0-rc.6 in /packages/edge-runtime ([#2936](https://github.com/vibeunion/supacloud/issues/2936)) ([dce7a32](https://github.com/vibeunion/supacloud/commit/dce7a326cea373bc4dc54778935fb3948649a92f))

## [0.129.5](https://github.com/vibeunion/supacloud/compare/cli-v0.129.4...cli-v0.129.5) (2026-12-03)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2917](https://github.com/vibeunion/supacloud/issues/2917)) ([85e3e3f](https://github.com/vibeunion/supacloud/commit/85e3e3fc567aa96ef7b7f5b88309ada15385fea1))

## [0.129.4](https://github.com/vibeunion/supacloud/compare/cli-v0.129.3...cli-v0.129.4) (2026-12-03)


### Elegance & Refactoring

* **postrust:** replace PostgREST component naming ([#2914](https://github.com/vibeunion/supacloud/issues/2914)) ([d8b3bd0](https://github.com/vibeunion/supacloud/commit/d8b3bd004cee5ec447a06739ac87555ae7bae687))

## [0.129.3](https://github.com/vibeunion/supacloud/compare/cli-v0.129.2...cli-v0.129.3) (2026-11-30)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2907](https://github.com/vibeunion/supacloud/issues/2907)) ([e141806](https://github.com/vibeunion/supacloud/commit/e141806b1b3416c2b6c1cceb8dc1b824a755e2ad))

## [0.129.2](https://github.com/vibeunion/supacloud/compare/cli-v0.129.1...cli-v0.129.2) (2026-11-30)


### Miscellaneous Chores

* release main ([#2904](https://github.com/vibeunion/supacloud/issues/2904)) ([04ff073](https://github.com/vibeunion/supacloud/commit/04ff07312547af9e8726a9af82d0aa2af0a57df1))

## [0.129.1](https://github.com/vibeunion/supacloud/compare/cli-v0.129.0...cli-v0.129.1) (2026-11-29)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2889](https://github.com/vibeunion/supacloud/issues/2889)) ([881f88c](https://github.com/vibeunion/supacloud/commit/881f88cb63ed6a4a23ed1b18d881987a24a60096))

## [0.129.0](https://github.com/vibeunion/supacloud/compare/cli-v0.128.6...cli-v0.129.0) (2026-11-29)


### Features

* **vibecoding:** integrate runtime, image, and developer workflow improvements ([#2882](https://github.com/vibeunion/supacloud/issues/2882)) ([427ee9a](https://github.com/vibeunion/supacloud/commit/427ee9a44be13e23213b6ed51703d0c441146647))

## [0.128.6](https://github.com/vibeunion/supacloud/compare/cli-v0.128.5...cli-v0.128.6) (2026-11-28)


### Miscellaneous Chores

* release main ([#2865](https://github.com/vibeunion/supacloud/issues/2865)) ([ef4cb14](https://github.com/vibeunion/supacloud/commit/ef4cb14cd9005a3ddac1f0e570e5d4cc545d023b))

## [0.128.5](https://github.com/vibeunion/supacloud/compare/cli-v0.128.4...cli-v0.128.5) (2026-11-27)


### Bug Fixes

* **cli:** distinguish project not found from authentication failure ([#2837](https://github.com/vibeunion/supacloud/issues/2837)) ([340e6e6](https://github.com/vibeunion/supacloud/commit/340e6e69cff5a727e8ac8881be50d89a79c10893))

## [0.128.4](https://github.com/vibeunion/supacloud/compare/cli-v0.128.3...cli-v0.128.4) (2026-11-25)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2807](https://github.com/vibeunion/supacloud/issues/2807)) ([32dd56a](https://github.com/vibeunion/supacloud/commit/32dd56a7df6a4377536430385a265c12a665eeab))

## [0.128.3](https://github.com/vibeunion/supacloud/compare/cli-v0.128.2...cli-v0.128.3) (2026-11-25)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2802](https://github.com/vibeunion/supacloud/issues/2802)) ([0d08469](https://github.com/vibeunion/supacloud/commit/0d084690b97b4bc26c60c4333dea4abd2c43c90d))

## [0.128.2](https://github.com/vibeunion/supacloud/compare/cli-v0.128.1...cli-v0.128.2) (2026-11-24)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2801](https://github.com/vibeunion/supacloud/issues/2801)) ([851bd01](https://github.com/vibeunion/supacloud/commit/851bd0109d37d9c6908ef99935a84477039b6496))


### Miscellaneous Chores

* release main ([#2798](https://github.com/vibeunion/supacloud/issues/2798)) ([9b2e005](https://github.com/vibeunion/supacloud/commit/9b2e005033d27f30b2c51ae1dcf06d6d1f348892))

## [0.128.1](https://github.com/vibeunion/supacloud/compare/cli-v0.128.0...cli-v0.128.1) (2026-11-24)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2780](https://github.com/vibeunion/supacloud/issues/2780)) ([fa8000e](https://github.com/vibeunion/supacloud/commit/fa8000e0c177f15035925937cd18488c92705a64))

## [0.128.0](https://github.com/vibeunion/supacloud/compare/cli-v0.127.1...cli-v0.128.0) (2026-11-24)


### Features

* **app:** complete inference and ownership rollout ([#2776](https://github.com/vibeunion/supacloud/issues/2776)) ([4b48472](https://github.com/vibeunion/supacloud/commit/4b484728eecca66f3e2ae3c3c9949e8324900e16))

## [0.127.1](https://github.com/vibeunion/supacloud/compare/cli-v0.127.0...cli-v0.127.1) (2026-11-23)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2768](https://github.com/vibeunion/supacloud/issues/2768)) ([d8aaee9](https://github.com/vibeunion/supacloud/commit/d8aaee9ed38d5792be2d0e8fcd1b9d59703f7bc7))

## [0.127.0](https://github.com/vibeunion/supacloud/compare/cli-v0.126.2...cli-v0.127.0) (2026-11-23)


### Features

* **db:** add compile-time operation ownership governance ([#2763](https://github.com/vibeunion/supacloud/issues/2763)) ([d5f5b3e](https://github.com/vibeunion/supacloud/commit/d5f5b3eb7fc1ae5484a9f78f3ae08d3dd9ede04f))
* **db:** add operation ownership adoption workflow ([#2765](https://github.com/vibeunion/supacloud/issues/2765)) ([c3df7ad](https://github.com/vibeunion/supacloud/commit/c3df7ada5cd16672370ec45b968959eb78296ba4))


### Bug Fixes

* **cli:** harden operation ownership source adoption ([#2767](https://github.com/vibeunion/supacloud/issues/2767)) ([3251fae](https://github.com/vibeunion/supacloud/commit/3251faead7691be84445355986316a5f76420056))

## [0.126.2](https://github.com/vibeunion/supacloud/compare/cli-v0.126.1...cli-v0.126.2) (2026-11-21)


### Miscellaneous Chores

* release main ([#2755](https://github.com/vibeunion/supacloud/issues/2755)) ([73d02ea](https://github.com/vibeunion/supacloud/commit/73d02eaaa4e86d7a608c32b6e7b1246ab8f848c2))

## [0.126.1](https://github.com/vibeunion/supacloud/compare/cli-v0.126.0...cli-v0.126.1) (2026-11-21)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2751](https://github.com/vibeunion/supacloud/issues/2751)) ([3f0bdba](https://github.com/vibeunion/supacloud/commit/3f0bdba815232fea860968664fa66ff8d1b737ef))

## [0.126.0](https://github.com/vibeunion/supacloud/compare/cli-v0.125.1...cli-v0.126.0) (2026-11-20)


### Features

* **compiler:** bind model commands directly to Functions ([#2748](https://github.com/vibeunion/supacloud/issues/2748)) ([b025da6](https://github.com/vibeunion/supacloud/commit/b025da66ce026b0baa85cb351ec8a1ddba3253a7))

## [0.125.1](https://github.com/vibeunion/supacloud/compare/cli-v0.125.0...cli-v0.125.1) (2026-11-20)


### Miscellaneous Chores

* release main ([#2740](https://github.com/vibeunion/supacloud/issues/2740)) ([4f58c32](https://github.com/vibeunion/supacloud/commit/4f58c326a6f7f0373665fc6a218c0cf89d36d292))

## [0.125.0](https://github.com/vibeunion/supacloud/compare/cli-v0.124.1...cli-v0.125.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **edge-runtime:** Edge functions that rely on `Deno.serve()`, `Deno.env`, `Deno.readTextFile()` or `import "https://deno.land/std/..."` no longer run. Author them as a default-exported handler and use `ctx.env`/`process.env`, Bun/Node APIs and npm specifiers instead. Stored function configs and version metadata that still carry `import_map` keep loading; the key is ignored.

### Bug Fixes

* **cli:** sync published compiler dependency ([#2695](https://github.com/vibeunion/supacloud/issues/2695)) ([8944404](https://github.com/vibeunion/supacloud/commit/89444044eff896a6f62b527d30faec0624947bf8))


### Elegance & Refactoring

* **edge-runtime:** remove the Deno compatibility layer ([#2699](https://github.com/vibeunion/supacloud/issues/2699)) ([7db92d5](https://github.com/vibeunion/supacloud/commit/7db92d5dd630b644f8480674f46098616ca93f89))


### Miscellaneous Chores

* **deps:** upgrade Bun to 1.4.5 and Caddy to 2.11.9 ([#2726](https://github.com/vibeunion/supacloud/issues/2726)) ([e755c41](https://github.com/vibeunion/supacloud/commit/e755c41d512efed7b377aafc613683be8bb3b84c))

## [0.124.1](https://github.com/vibeunion/supacloud/compare/cli-v0.124.0...cli-v0.124.1) (2026-11-19)


### Bug Fixes

* **cli:** run model-command on pooled delivery host ([#2691](https://github.com/vibeunion/supacloud/issues/2691)) ([efd84ec](https://github.com/vibeunion/supacloud/commit/efd84ec84629c7934ef56006692d5ee3cc5013c1))
* **delivery:** bundle model-command runtime dependencies ([#2693](https://github.com/vibeunion/supacloud/issues/2693)) ([66658c9](https://github.com/vibeunion/supacloud/commit/66658c9f1b61b1315dfa895133ca6493a2037989))

## [0.124.0](https://github.com/vibeunion/supacloud/compare/cli-v0.123.2...cli-v0.124.0) (2026-11-17)


### Features

* **cli:** add atomic multi-function deploy manifest ([#2681](https://github.com/vibeunion/supacloud/issues/2681)) ([b2d5902](https://github.com/vibeunion/supacloud/commit/b2d59025499fdea6751b557fc6f985046b0d3070))


### Bug Fixes

* **cli:** validate atomic release receipts ([#2683](https://github.com/vibeunion/supacloud/issues/2683)) ([1ae5f90](https://github.com/vibeunion/supacloud/commit/1ae5f90b9b293650f7bf11aa89a308f956dccca3))

## [0.123.2](https://github.com/vibeunion/supacloud/compare/cli-v0.123.1...cli-v0.123.2) (2026-11-17)


### Bug Fixes

* **cli:** restore safe management URL inference ([#2671](https://github.com/vibeunion/supacloud/issues/2671)) ([4d349bc](https://github.com/vibeunion/supacloud/commit/4d349bc0c7398459abab6cf9a68d61f1407de1e7))

## [0.123.1](https://github.com/vibeunion/supacloud/compare/cli-v0.123.0...cli-v0.123.1) (2026-11-16)


### Miscellaneous Chores

* release main ([#2652](https://github.com/vibeunion/supacloud/issues/2652)) ([3ded100](https://github.com/vibeunion/supacloud/commit/3ded100fd969448207a2b598e4fcc805c02f36ee))

## [0.123.0](https://github.com/vibeunion/supacloud/compare/cli-v0.122.0...cli-v0.123.0) (2026-11-14)


### Features

* automate onboarding and environment configuration ([#2648](https://github.com/vibeunion/supacloud/issues/2648)) ([67b8623](https://github.com/vibeunion/supacloud/commit/67b862328d40be421218026dffa88a2921456830))


### Bug Fixes

* **cli:** make configuration automation executable ([#2650](https://github.com/vibeunion/supacloud/issues/2650)) ([d4c71de](https://github.com/vibeunion/supacloud/commit/d4c71de93b91123ac9de9ee414e31cdd6697578d))
* **db:** support ZenStack adapter 0.3 ([#2643](https://github.com/vibeunion/supacloud/issues/2643)) ([420e5b4](https://github.com/vibeunion/supacloud/commit/420e5b4eb9c43d3a2d07c421112d781716655673))
* **deps:** align db adapter and compiler versions ([#2642](https://github.com/vibeunion/supacloud/issues/2642)) ([5f7c63a](https://github.com/vibeunion/supacloud/commit/5f7c63a32e2d85f0166f20c9a0073737ff153a47))
* **elysia:** upgrade runtime to 2.0.0-rc.4 ([#2625](https://github.com/vibeunion/supacloud/issues/2625)) ([d07c4d6](https://github.com/vibeunion/supacloud/commit/d07c4d61e4fa6ebceab485e2e0455f7ed2479294))
* **model-tooling:** close adoption boundary gaps ([#2644](https://github.com/vibeunion/supacloud/issues/2644)) ([97ec1f3](https://github.com/vibeunion/supacloud/commit/97ec1f3e8400cee7327a06ba6628a67620e31941))

## [0.122.0](https://github.com/vibeunion/supacloud/compare/cli-v0.121.9...cli-v0.122.0) (2026-11-12)


### Features

* **cli:** keep model adoption behind Management API ([#2621](https://github.com/vibeunion/supacloud/issues/2621)) ([fd9c64f](https://github.com/vibeunion/supacloud/commit/fd9c64f222764790ed060da4d644cd276edc1c7c))

## [0.121.9](https://github.com/vibeunion/supacloud/compare/cli-v0.121.8...cli-v0.121.9) (2026-11-12)


### Bug Fixes

* **cli:** support user frontend environment updates ([#2615](https://github.com/vibeunion/supacloud/issues/2615)) ([3e8fdba](https://github.com/vibeunion/supacloud/commit/3e8fdbaffe01c911952707e238363b2d23a58e87))

## [0.121.8](https://github.com/vibeunion/supacloud/compare/cli-v0.121.7...cli-v0.121.8) (2026-11-12)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2612](https://github.com/vibeunion/supacloud/issues/2612)) ([6aeaede](https://github.com/vibeunion/supacloud/commit/6aeaede2ca8b0c8d8c3df71d26ffa816c141dcec))

## [0.121.7](https://github.com/vibeunion/supacloud/compare/cli-v0.121.6...cli-v0.121.7) (2026-11-11)


### Bug Fixes

* **compiler:** name the real write lanes in the context pack ([#2599](https://github.com/vibeunion/supacloud/issues/2599)) ([af0ad4d](https://github.com/vibeunion/supacloud/commit/af0ad4ddc51ee79e7ab2f37f7f5709a55b60fc16))

## [0.121.6](https://github.com/vibeunion/supacloud/compare/cli-v0.121.5...cli-v0.121.6) (2026-11-11)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2592](https://github.com/vibeunion/supacloud/issues/2592)) ([c266318](https://github.com/vibeunion/supacloud/commit/c266318d3c53277228262298f9bc620069fe5ce4))

## [0.121.5](https://github.com/vibeunion/supacloud/compare/cli-v0.121.4...cli-v0.121.5) (2026-11-11)


### Bug Fixes

* **quality:** resolve code quality findings ([#2590](https://github.com/vibeunion/supacloud/issues/2590)) ([eff8397](https://github.com/vibeunion/supacloud/commit/eff8397480efe5c30c5d6d270457383e5f9d7edc))


### Miscellaneous Chores

* release main ([#2588](https://github.com/vibeunion/supacloud/issues/2588)) ([f7d3525](https://github.com/vibeunion/supacloud/commit/f7d3525f3187fbd194f4deb425bba90caaf49bda))

## [0.121.4](https://github.com/vibeunion/supacloud/compare/cli-v0.121.3...cli-v0.121.4) (2026-11-11)


### Bug Fixes

* **elysia:** align every pin on Elysia 2.0.0-rc.3 ([#2575](https://github.com/vibeunion/supacloud/issues/2575)) ([2f1e7d5](https://github.com/vibeunion/supacloud/commit/2f1e7d5f1714685a872d5eea3e445797c1171b84))

## [0.121.3](https://github.com/vibeunion/supacloud/compare/cli-v0.121.2...cli-v0.121.3) (2026-11-10)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2547](https://github.com/vibeunion/supacloud/issues/2547)) ([f10255d](https://github.com/vibeunion/supacloud/commit/f10255dfb1262415067961b128bcb755cd67c99b))

## [0.121.2](https://github.com/vibeunion/supacloud/compare/cli-v0.121.1...cli-v0.121.2) (2026-11-10)


### Miscellaneous Chores

* release main ([#2545](https://github.com/vibeunion/supacloud/issues/2545)) ([77e8592](https://github.com/vibeunion/supacloud/commit/77e8592ed12a8113624bc96a521f56e76fcce58a))

## [0.121.1](https://github.com/vibeunion/supacloud/compare/cli-v0.121.0...cli-v0.121.1) (2026-11-10)


### Bug Fixes

* **db:** accept the released ZenStack adapter minor series ([#2542](https://github.com/vibeunion/supacloud/issues/2542)) ([3eb5b81](https://github.com/vibeunion/supacloud/commit/3eb5b813a5a2a328c2776832b7fb5f85b214a2cd))

## [0.121.0](https://github.com/vibeunion/supacloud/compare/cli-v0.120.1...cli-v0.121.0) (2026-11-10)


### Features

* **lite:** expose the inbound S3-compatible endpoint in the CLI ([#2535](https://github.com/vibeunion/supacloud/issues/2535)) ([143de0c](https://github.com/vibeunion/supacloud/commit/143de0ce052c3d655288591347a7bcb194580a34))

## [0.120.1](https://github.com/vibeunion/supacloud/compare/cli-v0.120.0...cli-v0.120.1) (2026-11-10)


### Bug Fixes

* harden idempotent CLI retries and ZenStack Json regressions ([#2519](https://github.com/vibeunion/supacloud/issues/2519)) ([9b6220d](https://github.com/vibeunion/supacloud/commit/9b6220d50a501decf4d6d44d2d5d93a012c9dc61))

## [0.120.0](https://github.com/vibeunion/supacloud/compare/cli-v0.119.1...cli-v0.120.0) (2026-11-10)


### Features

* **compiler:** add semantic codebase identity lens ([#2512](https://github.com/vibeunion/supacloud/issues/2512)) ([c611783](https://github.com/vibeunion/supacloud/commit/c611783f9ffa060112a497e9daaea0e83857e2b2))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2514](https://github.com/vibeunion/supacloud/issues/2514)) ([11a655f](https://github.com/vibeunion/supacloud/commit/11a655f588fdcaebed481a0bf096d80bd63c89b2))

## [0.119.1](https://github.com/vibeunion/supacloud/compare/cli-v0.119.0...cli-v0.119.1) (2026-11-09)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2509](https://github.com/vibeunion/supacloud/issues/2509)) ([874024b](https://github.com/vibeunion/supacloud/commit/874024b78de5b0589f81d259bb0fba2b1f3cc46f))

## [0.119.0](https://github.com/vibeunion/supacloud/compare/cli-v0.118.3...cli-v0.119.0) (2026-11-09)


### Features

* **db:** bootstrap model adoption without a maintained ZModel ([#2501](https://github.com/vibeunion/supacloud/issues/2501)) ([1f60c94](https://github.com/vibeunion/supacloud/commit/1f60c94852fb38a64d2b732860682504aeb1c920))
* **db:** introduce backend-neutral database contract ([#2506](https://github.com/vibeunion/supacloud/issues/2506)) ([a48247b](https://github.com/vibeunion/supacloud/commit/a48247b2f2424ec0da1e3094d25cb5d299be3435))
* **db:** provide platform-owned Bun SQL host ([#2505](https://github.com/vibeunion/supacloud/issues/2505)) ([f1edbfc](https://github.com/vibeunion/supacloud/commit/f1edbfc07338e408d8c1ed9e5146c6236603dd27))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2493](https://github.com/vibeunion/supacloud/issues/2493)) ([1f8c201](https://github.com/vibeunion/supacloud/commit/1f8c2015ab7e7cf91833b847fa40f74015d1efbd))

## [0.118.3](https://github.com/vibeunion/supacloud/compare/cli-v0.118.2...cli-v0.118.3) (2026-11-07)


### Miscellaneous Chores

* release main ([#2487](https://github.com/vibeunion/supacloud/issues/2487)) ([91804bd](https://github.com/vibeunion/supacloud/commit/91804bd974d7ed6e41652dacb2aac8f66230710d))

## [0.118.2](https://github.com/vibeunion/supacloud/compare/cli-v0.118.1...cli-v0.118.2) (2026-11-07)


### Miscellaneous Chores

* release main ([#2477](https://github.com/vibeunion/supacloud/issues/2477)) ([b3fccc5](https://github.com/vibeunion/supacloud/commit/b3fccc5b0fc7e8c375d42303071ae7ce873bece3))

## [0.118.1](https://github.com/vibeunion/supacloud/compare/cli-v0.118.0...cli-v0.118.1) (2026-11-06)


### Bug Fixes

* **cli:** sync published compiler dependency ([09a41b9](https://github.com/vibeunion/supacloud/commit/09a41b9e6bc70dd926016e49c7cefe052570a01b))

## [0.118.0](https://github.com/vibeunion/supacloud/compare/cli-v0.117.2...cli-v0.118.0) (2026-11-06)


### Features

* make Effect optional for simple CRUD routes ([#2455](https://github.com/vibeunion/supacloud/issues/2455)) ([bbff2c9](https://github.com/vibeunion/supacloud/commit/bbff2c98f95793c0f051bbb995bddbba20ae5bbe))

## [0.117.2](https://github.com/vibeunion/supacloud/compare/cli-v0.117.1...cli-v0.117.2) (2026-11-05)


### Miscellaneous Chores

* release main ([#2448](https://github.com/vibeunion/supacloud/issues/2448)) ([125b05a](https://github.com/vibeunion/supacloud/commit/125b05a8c60dc78d2af6a04f09f28710f7340398))

## [0.117.1](https://github.com/vibeunion/supacloud/compare/cli-v0.117.0...cli-v0.117.1) (2026-11-05)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2443](https://github.com/vibeunion/supacloud/issues/2443)) ([ed1f14c](https://github.com/vibeunion/supacloud/commit/ed1f14c92b4a5f2974a87aac6cbb0313c81de9b1))

## [0.117.0](https://github.com/vibeunion/supacloud/compare/cli-v0.116.0...cli-v0.117.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437))
* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431))

### Features

* adopt ZenStack and enforce static AOP and DI architecture ([#2431](https://github.com/vibeunion/supacloud/issues/2431)) ([6d817df](https://github.com/vibeunion/supacloud/commit/6d817df37c4f5fdd39d6ea53a6ccd61903abb598))
* **compiler:** migrate to TypeScript 7.1 beta async APIs ([#2437](https://github.com/vibeunion/supacloud/issues/2437)) ([454a0ed](https://github.com/vibeunion/supacloud/commit/454a0edef665f379c58658fe60354c52d705b902))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2435](https://github.com/vibeunion/supacloud/issues/2435)) ([a2032fc](https://github.com/vibeunion/supacloud/commit/a2032fc812a90079df660481cc61dbcb1b3c75df))

## [0.116.0](https://github.com/vibeunion/supacloud/compare/cli-v0.115.4...cli-v0.116.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427))

### Features

* **compiler:** enforce compiled execution and route registration contracts ([#2427](https://github.com/vibeunion/supacloud/issues/2427)) ([6458711](https://github.com/vibeunion/supacloud/commit/6458711e41fb54fda6ab147bf500185cb903a7e9))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2430](https://github.com/vibeunion/supacloud/issues/2430)) ([4cb0882](https://github.com/vibeunion/supacloud/commit/4cb088262c3d4c092446cc8a075dcec72e66d261))

## [0.115.4](https://github.com/vibeunion/supacloud/compare/cli-v0.115.3...cli-v0.115.4) (2026-11-04)


### Performance Improvements

* **runtime:** standardize createApplication and add framework benchmark ([#2425](https://github.com/vibeunion/supacloud/issues/2425)) ([411f1c2](https://github.com/vibeunion/supacloud/commit/411f1c294f7e59a982e7cd26ff2c51c2110b5a40))

## [0.115.3](https://github.com/vibeunion/supacloud/compare/cli-v0.115.2...cli-v0.115.3) (2026-11-04)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2421](https://github.com/vibeunion/supacloud/issues/2421)) ([e359590](https://github.com/vibeunion/supacloud/commit/e359590037f04b3039f3647ee179ccf75f731fbc))

## [0.115.2](https://github.com/vibeunion/supacloud/compare/cli-v0.115.1...cli-v0.115.2) (2026-11-03)


### Elegance & Refactoring

* **db:** establish task row contract and explicit SQL boundaries ([#2387](https://github.com/vibeunion/supacloud/issues/2387)) ([1e93d52](https://github.com/vibeunion/supacloud/commit/1e93d5218c8f7aaa63559273ac7560bf2242d9fe))

## [0.115.1](https://github.com/vibeunion/supacloud/compare/cli-v0.115.0...cli-v0.115.1) (2026-11-03)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2376](https://github.com/vibeunion/supacloud/issues/2376)) ([3a16bf1](https://github.com/vibeunion/supacloud/commit/3a16bf105335a5c80471605c4fbf9da6982caad0))

## [0.115.0](https://github.com/vibeunion/supacloud/compare/cli-v0.114.0...cli-v0.115.0) (2026-11-02)


### Features

* **cli:** add JSON output for app init ([#2351](https://github.com/vibeunion/supacloud/issues/2351)) ([e039b50](https://github.com/vibeunion/supacloud/commit/e039b50f02a4eafdddf5c33d3f83bceaaf173be8))
* **cli:** add named agent roots for skill installation ([#2355](https://github.com/vibeunion/supacloud/issues/2355)) ([bf09d25](https://github.com/vibeunion/supacloud/commit/bf09d25308f94328d71fd6a19e9473f8b665b9f5))
* **cli:** apply reviewed fixes directly from doctor output ([#2354](https://github.com/vibeunion/supacloud/issues/2354)) ([7319512](https://github.com/vibeunion/supacloud/commit/731951283712a19fdd784ac1859adbffbff687cf))
* **cli:** return next commands from check and doctor ([#2357](https://github.com/vibeunion/supacloud/issues/2357)) ([07450bf](https://github.com/vibeunion/supacloud/commit/07450bf8d817fb1b579b53d8fbc658e949b9947d))
* **database:** add managed remote module governance checks ([#2345](https://github.com/vibeunion/supacloud/issues/2345)) ([6a99987](https://github.com/vibeunion/supacloud/commit/6a999876d1f51ed883f60bc88b34b7580e4f73da))
* **database:** add managed remote role boundary checks ([#2350](https://github.com/vibeunion/supacloud/issues/2350)) ([450c306](https://github.com/vibeunion/supacloud/commit/450c306bd01d8867f91c0c44f861073bc41fc2b0))
* **effect:** let declared error mappings opt into instance code/message/status ([#2348](https://github.com/vibeunion/supacloud/issues/2348)) ([994787a](https://github.com/vibeunion/supacloud/commit/994787a9345c41ca57672e7e1ec78c54c3386af8))


### Bug Fixes

* repair CLI JSON output, schema export, and effect mappings ([#2371](https://github.com/vibeunion/supacloud/issues/2371)) ([b5e2e2f](https://github.com/vibeunion/supacloud/commit/b5e2e2f46caded161054ff2ddfee828f0724a6dd))


### Elegance & Refactoring

* **cli:** default database shadow to PostgreSQL 18 ([#2368](https://github.com/vibeunion/supacloud/issues/2368)) ([18ff4be](https://github.com/vibeunion/supacloud/commit/18ff4beb9371f921ced8673823c98b301721a621))
* **cli:** hide the internal applications command ([#2365](https://github.com/vibeunion/supacloud/issues/2365)) ([ec54181](https://github.com/vibeunion/supacloud/commit/ec541817990bcc9160e1f56a2501614b5933fe9c))
* **cli:** move project init under deploy ([#2366](https://github.com/vibeunion/supacloud/issues/2366)) ([a2c5de1](https://github.com/vibeunion/supacloud/commit/a2c5de15ec2209961c56ec8eddd31aa93b178219))
* **cli:** rely on governance defaults in starter config ([#2349](https://github.com/vibeunion/supacloud/issues/2349)) ([ba7d3b6](https://github.com/vibeunion/supacloud/commit/ba7d3b6809921f7f829e677c2ba922cf125e83e9))
* **cli:** remove context environment aliases ([#2361](https://github.com/vibeunion/supacloud/issues/2361)) ([b3cd573](https://github.com/vibeunion/supacloud/commit/b3cd5730923df49ba09a8bed4ddd428c8442a865))
* **cli:** remove http and edge starter templates ([#2363](https://github.com/vibeunion/supacloud/issues/2363)) ([32d6a98](https://github.com/vibeunion/supacloud/commit/32d6a980bee3324089ac49a40012e9ababa8d46f))
* **cli:** remove inverse TLS environment alias ([#2367](https://github.com/vibeunion/supacloud/issues/2367)) ([1638ba4](https://github.com/vibeunion/supacloud/commit/1638ba411a36a8eb88e78bed5f139983bc522a5e))
* **cli:** remove top-level app verb aliases ([#2362](https://github.com/vibeunion/supacloud/issues/2362)) ([7da9e45](https://github.com/vibeunion/supacloud/commit/7da9e4511b2b959f89763755a5703acd6e45e823))
* **cli:** resolve kebab flags to one schema field ([#2360](https://github.com/vibeunion/supacloud/issues/2360)) ([c015536](https://github.com/vibeunion/supacloud/commit/c0155360d83db55641d6fc976d9ed4426669cc69))
* **cli:** standardize machine output on format ([#2370](https://github.com/vibeunion/supacloud/issues/2370)) ([6afaf08](https://github.com/vibeunion/supacloud/commit/6afaf08f6dcab3b4a821abd462f3bca6301a62da))


### Documentation

* **cli:** cover application authoring in the bundled agent skill ([#2352](https://github.com/vibeunion/supacloud/issues/2352)) ([b67ffcd](https://github.com/vibeunion/supacloud/commit/b67ffcdfdebbdc3c9624a27fd53d47f46c9bea4a))
* **cli:** point generated agents at the app context loop ([#2353](https://github.com/vibeunion/supacloud/issues/2353)) ([1328c82](https://github.com/vibeunion/supacloud/commit/1328c82e3792294ba4ea7fcdebe23c39f33b3426))


### Miscellaneous Chores

* **deps:** upgrade elysia to 2.0.0-rc.1 ([#2347](https://github.com/vibeunion/supacloud/issues/2347)) ([b5539bc](https://github.com/vibeunion/supacloud/commit/b5539bc4c839fb319f5f073cc1dfbebe3487ff17))

## [0.114.0](https://github.com/vibeunion/supacloud/compare/cli-v0.113.0...cli-v0.114.0) (2026-11-02)


### Features

* **cli:** add export_svadmin_schema action to database tool for vibecoding pipeline ([#2340](https://github.com/vibeunion/supacloud/issues/2340)) ([a767351](https://github.com/vibeunion/supacloud/commit/a7673514c77e69b3bf6b6074830bece0a29b7f46))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2338](https://github.com/vibeunion/supacloud/issues/2338)) ([00e6957](https://github.com/vibeunion/supacloud/commit/00e695757d36d30c7aab5a42710a18822aae48d5))


### Miscellaneous Chores

* release main ([#2341](https://github.com/vibeunion/supacloud/issues/2341)) ([8d27e03](https://github.com/vibeunion/supacloud/commit/8d27e03b0b732d382b278096103c0291cde0d096))

## [0.113.0](https://github.com/vibeunion/supacloud/compare/cli-v0.112.2...cli-v0.113.0) (2026-11-01)


### Features

* **preview:** reclaim isolated pull request environments ([#2324](https://github.com/vibeunion/supacloud/issues/2324)) ([04f57d3](https://github.com/vibeunion/supacloud/commit/04f57d321def83e7cce60eb02657ae1751120f0a))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2323](https://github.com/vibeunion/supacloud/issues/2323)) ([c0477be](https://github.com/vibeunion/supacloud/commit/c0477be18685201d65fb0883f9980a68f9a9aaf9))

## [0.112.2](https://github.com/vibeunion/supacloud/compare/cli-v0.112.1...cli-v0.112.2) (2026-10-31)


### Bug Fixes

* **cli:** reject suppression comments in inline function checks ([#2314](https://github.com/vibeunion/supacloud/issues/2314)) ([dfaaeef](https://github.com/vibeunion/supacloud/commit/dfaaeefeaf9c8fc7a8af1820f306dd22862e8b7d))
* **cli:** sync published compiler dependency ([#2316](https://github.com/vibeunion/supacloud/issues/2316)) ([47f83a2](https://github.com/vibeunion/supacloud/commit/47f83a24e14a7f2d0577ca3949c0070b172a2f75))


### Miscellaneous Chores

* **workspace:** replace Nx scheduling with Bun ([#2321](https://github.com/vibeunion/supacloud/issues/2321)) ([c2d5b27](https://github.com/vibeunion/supacloud/commit/c2d5b270ca0d0d8e04e4547f270c9750b44a0096))

## [0.112.1](https://github.com/vibeunion/supacloud/compare/cli-v0.112.0...cli-v0.112.1) (2026-10-31)


### Miscellaneous Chores

* **runtime:** align Bun 1.4.4 runtime and type baseline ([#2294](https://github.com/vibeunion/supacloud/issues/2294)) ([0f08651](https://github.com/vibeunion/supacloud/commit/0f0865192720f09d693a803fb1e506e79a2a9b83))
* **schema:** align TypeBox 1.4.3 across the compatibility graph ([#2298](https://github.com/vibeunion/supacloud/issues/2298)) ([cd909da](https://github.com/vibeunion/supacloud/commit/cd909dacc7a77178fbe17210745df2160885bdd6))

## [0.112.0](https://github.com/vibeunion/supacloud/compare/cli-v0.111.0...cli-v0.112.0) (2026-10-30)


### Features

* **cli:** verify active frontend release and live URL ([#2289](https://github.com/vibeunion/supacloud/issues/2289)) ([ccbd203](https://github.com/vibeunion/supacloud/commit/ccbd203655e887e49105130615a7dd7f17a88d3c))


### Miscellaneous Chores

* **upstream:** sync Supabase SDK, CLI, Realtime and Storage metadata ([#2290](https://github.com/vibeunion/supacloud/issues/2290)) ([fa15832](https://github.com/vibeunion/supacloud/commit/fa1583267a6535f7f45cb0c2a93c62a1c7643643))

## [0.111.0](https://github.com/vibeunion/supacloud/compare/cli-v0.110.1...cli-v0.111.0) (2026-10-28)


### Features

* **release:** add application release contract plan ([#2285](https://github.com/vibeunion/supacloud/issues/2285)) ([3f339be](https://github.com/vibeunion/supacloud/commit/3f339be6b9d995235f0931c661b9851d052d33a7))

## [0.110.1](https://github.com/vibeunion/supacloud/compare/cli-v0.110.0...cli-v0.110.1) (2026-10-28)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2275](https://github.com/vibeunion/supacloud/issues/2275)) ([3bd6261](https://github.com/vibeunion/supacloud/commit/3bd6261b06f62501d15e5caee2fc3eaac8fc017f))
* **edge-functions:** confirm deploys without config.version ([#2277](https://github.com/vibeunion/supacloud/issues/2277)) ([2a74a17](https://github.com/vibeunion/supacloud/commit/2a74a17c811998b6692c22454c5dee0f90a1c29a))

## [0.110.0](https://github.com/vibeunion/supacloud/compare/cli-v0.109.2...cli-v0.110.0) (2026-10-27)


### Features

* **edge:** add per-Function heap budget limits ([#2270](https://github.com/vibeunion/supacloud/issues/2270)) ([f3a2fa8](https://github.com/vibeunion/supacloud/commit/f3a2fa8be3bb11d5983ae5b572d468a30b9b7260))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2269](https://github.com/vibeunion/supacloud/issues/2269)) ([fe525ea](https://github.com/vibeunion/supacloud/commit/fe525ea836146f380d52751f24f5958871d6452b))

## [0.109.2](https://github.com/vibeunion/supacloud/compare/cli-v0.109.1...cli-v0.109.2) (2026-10-27)


### Miscellaneous Chores

* release main ([#2265](https://github.com/vibeunion/supacloud/issues/2265)) ([a53fcdd](https://github.com/vibeunion/supacloud/commit/a53fcdd52feda11400a2129fc563abe8db61b63a))

## [0.109.1](https://github.com/vibeunion/supacloud/compare/cli-v0.109.0...cli-v0.109.1) (2026-10-26)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2245](https://github.com/vibeunion/supacloud/issues/2245)) ([df0a422](https://github.com/vibeunion/supacloud/commit/df0a42238f98adb80a262b3ed4bf3ed17411495a))

## [0.109.0](https://github.com/vibeunion/supacloud/compare/cli-v0.108.2...cli-v0.109.0) (2026-10-25)


### Features

* **cli:** add project-scoped MCP config command ([#2241](https://github.com/vibeunion/supacloud/issues/2241)) ([333256e](https://github.com/vibeunion/supacloud/commit/333256ea9629746ca0cc732257a262bcb79c58cf))


### Miscellaneous Chores

* **deps:** refresh the Elysia runtime and dependency matrix ([#2243](https://github.com/vibeunion/supacloud/issues/2243)) ([917ff0f](https://github.com/vibeunion/supacloud/commit/917ff0fa81e3c47d86d18e8c58fff79c0f0f67f5))

## [0.108.2](https://github.com/vibeunion/supacloud/compare/cli-v0.108.1...cli-v0.108.2) (2026-10-22)


### Bug Fixes

* **cli:** require successful feature acceptance ([#2220](https://github.com/vibeunion/supacloud/issues/2220)) ([7b92c65](https://github.com/vibeunion/supacloud/commit/7b92c65473d0aa6c8f8ea4d9caa0c2a08f7a32ed))

## [0.108.1](https://github.com/vibeunion/supacloud/compare/cli-v0.108.0...cli-v0.108.1) (2026-10-21)


### Bug Fixes

* **cli:** isolate app starter bundles from frontend output ([#2216](https://github.com/vibeunion/supacloud/issues/2216)) ([9249832](https://github.com/vibeunion/supacloud/commit/92498329097cf4dc687ad1b54e2a0c344bdced8e))

## [0.108.0](https://github.com/vibeunion/supacloud/compare/cli-v0.107.1...cli-v0.108.0) (2026-10-20)


### Features

* **cli:** generate feature slice client adapter ([b7ae753](https://github.com/vibeunion/supacloud/commit/b7ae753e7b9e6053cec5d2a8057c7b64754dfa01))

## [0.107.1](https://github.com/vibeunion/supacloud/compare/cli-v0.107.0...cli-v0.107.1) (2026-10-20)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2207](https://github.com/vibeunion/supacloud/issues/2207)) ([f678f4f](https://github.com/vibeunion/supacloud/commit/f678f4f992b2cdb6fe6c8f1b9cfbd9b10d32f91f))

## [0.107.0](https://github.com/vibeunion/supacloud/compare/cli-v0.106.3...cli-v0.107.0) (2026-10-20)


### Features

* **route:** publish feature read permissions ([#2203](https://github.com/vibeunion/supacloud/issues/2203)) ([65ee9bf](https://github.com/vibeunion/supacloud/commit/65ee9bf6948a63700c4966ac71f48d47551eb30b))

## [0.106.3](https://github.com/vibeunion/supacloud/compare/cli-v0.106.2...cli-v0.106.3) (2026-10-19)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2189](https://github.com/vibeunion/supacloud/issues/2189)) ([87f7cbe](https://github.com/vibeunion/supacloud/commit/87f7cbe34a51275c54482e5998c76c03b9b2dd12))

## [0.106.2](https://github.com/vibeunion/supacloud/compare/cli-v0.106.1...cli-v0.106.2) (2026-10-19)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2169](https://github.com/vibeunion/supacloud/issues/2169)) ([4acf406](https://github.com/vibeunion/supacloud/commit/4acf406b4615e2a5c4e94182f9fbb8d5c477b8fd))
* **compiler:** govern external feature cache invalidation ([#2184](https://github.com/vibeunion/supacloud/issues/2184)) ([905ca9c](https://github.com/vibeunion/supacloud/commit/905ca9c123b0ce3451839fbf09fd5c66501d8e06))

## [0.106.1](https://github.com/vibeunion/supacloud/compare/cli-v0.106.0...cli-v0.106.1) (2026-10-19)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2158](https://github.com/vibeunion/supacloud/issues/2158)) ([565beae](https://github.com/vibeunion/supacloud/commit/565beaee598e6981fec8d8b086bc39c9bb55e330))

## [0.106.0](https://github.com/vibeunion/supacloud/compare/cli-v0.105.0...cli-v0.106.0) (2026-10-19)


### Features

* **cli:** require database provenance for feature generation ([#2167](https://github.com/vibeunion/supacloud/issues/2167)) ([8e1eb5d](https://github.com/vibeunion/supacloud/commit/8e1eb5d500898cf822b79884b4a3012b9f030d09))


### Miscellaneous Chores

* **lite:** restore Supabase SDK 2.118.0 ([#2161](https://github.com/vibeunion/supacloud/issues/2161)) ([0c7d4d0](https://github.com/vibeunion/supacloud/commit/0c7d4d08ed10cce4adcf5d30c9e7e473bc7f492a))

## [0.105.0](https://github.com/vibeunion/supacloud/compare/cli-v0.104.0...cli-v0.105.0) (2026-10-19)


### Features

* complete feature slice governance contracts ([#2151](https://github.com/vibeunion/supacloud/issues/2151)) ([025cb54](https://github.com/vibeunion/supacloud/commit/025cb54d8348931f59e74e1bf1157051218eae9d))


### Bug Fixes

* **cli:** sync published compiler dependency ([#2152](https://github.com/vibeunion/supacloud/issues/2152)) ([251e25c](https://github.com/vibeunion/supacloud/commit/251e25cc148f177955d0b7e9e2216f2b2a36c0d0))
* **compiler:** accept logical names in feature route bindings ([#2155](https://github.com/vibeunion/supacloud/issues/2155)) ([da4e369](https://github.com/vibeunion/supacloud/commit/da4e369b2094912fc72cb314be0633d362ee54ec))

## [0.104.0](https://github.com/vibeunion/supacloud/compare/cli-v0.103.7...cli-v0.104.0) (2026-10-18)


### Features

* **app:** enforce trusted feature request context ([#2056](https://github.com/vibeunion/supacloud/issues/2056)) ([214909b](https://github.com/vibeunion/supacloud/commit/214909bc1daefe8682cb7bd857396d95b13418a3))
* **compiler:** enforce feature persistence boundaries ([#2062](https://github.com/vibeunion/supacloud/issues/2062)) ([aeaa158](https://github.com/vibeunion/supacloud/commit/aeaa158bb452cf44d0122b321e3fc12777c11543))


### Bug Fixes

* **cli:** expose all declared dependency boundaries ([#2067](https://github.com/vibeunion/supacloud/issues/2067)) ([42ea609](https://github.com/vibeunion/supacloud/commit/42ea6091dc52819a2507a35dba702b23bb9a6d1e))
* **cli:** sync published compiler dependency ([#2060](https://github.com/vibeunion/supacloud/issues/2060)) ([780fdf8](https://github.com/vibeunion/supacloud/commit/780fdf8455961c456f74bf90098887dd24c9c337))
* **cli:** validate verification source files ([#2055](https://github.com/vibeunion/supacloud/issues/2055)) ([ae4c91d](https://github.com/vibeunion/supacloud/commit/ae4c91d084f9663088cc6e77eca95b189f9315bb))
* **compiler:** export FeaturePersistenceNode ([#2063](https://github.com/vibeunion/supacloud/issues/2063)) ([20937d4](https://github.com/vibeunion/supacloud/commit/20937d4fc17df43d8df7b8c3e66d37b1b271e511))

## [0.103.7](https://github.com/vibeunion/supacloud/compare/cli-v0.103.6...cli-v0.103.7) (2026-10-17)


### Bug Fixes

* **cli:** align verification target resolution ([#2052](https://github.com/vibeunion/supacloud/issues/2052)) ([3cfcc36](https://github.com/vibeunion/supacloud/commit/3cfcc362f87ecdaf82a4df303f5af436875fb36e))
* **supacloud-lite:** bind email tokens to current account address ([#2047](https://github.com/vibeunion/supacloud/issues/2047)) ([355d08c](https://github.com/vibeunion/supacloud/commit/355d08cdbc7d0d90085a2208557f1decc1d15e82))

## [0.103.6](https://github.com/vibeunion/supacloud/compare/cli-v0.103.5...cli-v0.103.6) (2026-10-17)


### Bug Fixes

* **cli:** include feature specs in verification plans ([#2038](https://github.com/vibeunion/supacloud/issues/2038)) ([67f6db0](https://github.com/vibeunion/supacloud/commit/67f6db0ce09fa3df4df8567d0f93f8c2eba92fe5))
* **cli:** sync published compiler dependency ([#2041](https://github.com/vibeunion/supacloud/issues/2041)) ([be44641](https://github.com/vibeunion/supacloud/commit/be446416b87bf009eec892bc20368e3595d7326a))
* recheck password issuance and align published tool dependencies ([#2039](https://github.com/vibeunion/supacloud/issues/2039)) ([250b1af](https://github.com/vibeunion/supacloud/commit/250b1afef3f78d6dd4ab34e94147f65beb8a8677))

## [0.103.5](https://github.com/vibeunion/supacloud/compare/cli-v0.103.4...cli-v0.103.5) (2026-10-17)


### Bug Fixes

* **cli:** bound starter attachment task versions ([#2013](https://github.com/vibeunion/supacloud/issues/2013)) ([85313a0](https://github.com/vibeunion/supacloud/commit/85313a059dc2ebfdcd043422c47b84a2c5fcecf1))
* **cli:** derive feature writer inputs from request contracts ([#2015](https://github.com/vibeunion/supacloud/issues/2015)) ([befd7c9](https://github.com/vibeunion/supacloud/commit/befd7c99912c696955ec237403be7b185bbbd93a))
* **cli:** sync published compiler dependency ([#2036](https://github.com/vibeunion/supacloud/issues/2036)) ([cbf5895](https://github.com/vibeunion/supacloud/commit/cbf589573f4ee71ae176fe1b0321c33ca149aeec))
* **contracts:** preserve installed command errors and align Lite publication ([#2023](https://github.com/vibeunion/supacloud/issues/2023)) ([eb7b750](https://github.com/vibeunion/supacloud/commit/eb7b75043512bf2026a2e8e125f7c3c4f93a2700))
* **test:** accept canonical published package paths ([#2012](https://github.com/vibeunion/supacloud/issues/2012)) ([e5a356f](https://github.com/vibeunion/supacloud/commit/e5a356f4770dcd77e01a750db8a1bce4f198a9a6))


### Miscellaneous Chores

* release main ([#2033](https://github.com/vibeunion/supacloud/issues/2033)) ([f29ec54](https://github.com/vibeunion/supacloud/commit/f29ec540d47d9645877260cba50f1b1dbe53a8fc))

## [0.103.4](https://github.com/vibeunion/supacloud/compare/cli-v0.103.3...cli-v0.103.4) (2026-10-17)


### Bug Fixes

* **cli:** preserve starter recovery on malformed outcomes ([#2011](https://github.com/vibeunion/supacloud/issues/2011)) ([5b32129](https://github.com/vibeunion/supacloud/commit/5b321290b0099bf7cab9f02fcdff801a4c9eb4de))
* **cli:** validate starter query page envelopes ([#2009](https://github.com/vibeunion/supacloud/issues/2009)) ([e8d392b](https://github.com/vibeunion/supacloud/commit/e8d392bb8ad05ca164bbb3b5e383a95b09aba80a))
* integrate reviewed customer, auth and release repairs ([#2027](https://github.com/vibeunion/supacloud/issues/2027)) ([5c07903](https://github.com/vibeunion/supacloud/commit/5c07903f20bfb069229cf3a829886fe96c78c288))


### Miscellaneous Chores

* release main ([#2030](https://github.com/vibeunion/supacloud/issues/2030)) ([2f7cf91](https://github.com/vibeunion/supacloud/commit/2f7cf91d941ab583ebe21d901069a16e55efc48a))

## [0.103.3](https://github.com/vibeunion/supacloud/compare/cli-v0.103.2...cli-v0.103.3) (2026-10-16)


### Bug Fixes

* **cli:** sync published compiler dependency ([#2005](https://github.com/vibeunion/supacloud/issues/2005)) ([007ca4e](https://github.com/vibeunion/supacloud/commit/007ca4e6b9f51e714df48f3b6d5156bbf23041dd))

## [0.103.2](https://github.com/vibeunion/supacloud/compare/cli-v0.103.1...cli-v0.103.2) (2026-10-16)


### Miscellaneous Chores

* release main ([#2002](https://github.com/vibeunion/supacloud/issues/2002)) ([074028c](https://github.com/vibeunion/supacloud/commit/074028cc770ec140a66b4f7259a9f47f046de7c5))

## [0.103.1](https://github.com/vibeunion/supacloud/compare/cli-v0.103.0...cli-v0.103.1) (2026-10-16)


### Bug Fixes

* **cli:** align starter review versions with postgres integer ([#2000](https://github.com/vibeunion/supacloud/issues/2000)) ([76e8cf2](https://github.com/vibeunion/supacloud/commit/76e8cf22ec7b4b62c6fa0c214294d0054b063fe3))
* **cli:** reconcile committed upload registrations before storage ([#1995](https://github.com/vibeunion/supacloud/issues/1995)) ([7a9fef8](https://github.com/vibeunion/supacloud/commit/7a9fef833cf182e9aa59efd23518b17128b3a9ca))

## [0.103.0](https://github.com/vibeunion/supacloud/compare/cli-v0.102.0...cli-v0.103.0) (2026-10-16)


### Features

* **cli:** share receipt contracts and verify client recovery ([#1989](https://github.com/vibeunion/supacloud/issues/1989)) ([8e319cd](https://github.com/vibeunion/supacloud/commit/8e319cdfb7933d1291dc666f047da56841135b72))

## [0.102.0](https://github.com/vibeunion/supacloud/compare/cli-v0.101.4...cli-v0.102.0) (2026-10-16)


### Features

* **cli:** complete review task status and recovery lifecycle ([#1970](https://github.com/vibeunion/supacloud/issues/1970)) ([4ed6b7b](https://github.com/vibeunion/supacloud/commit/4ed6b7b8a9baced763de5602b67e1bb62d0479e2))
* connect scoped AI workflows, reference clients and deployment evidence ([#1950](https://github.com/vibeunion/supacloud/issues/1950)) ([aa1737a](https://github.com/vibeunion/supacloud/commit/aa1737a68ce7c4429e432c9526be579f6888a9dd))

## [0.101.4](https://github.com/vibeunion/supacloud/compare/cli-v0.101.3...cli-v0.101.4) (2026-10-16)


### Miscellaneous Chores

* release main ([#1969](https://github.com/vibeunion/supacloud/issues/1969)) ([89ba2f7](https://github.com/vibeunion/supacloud/commit/89ba2f77a0f8831cd4be3aa9ccca81886ec3bfb0))

## [0.101.3](https://github.com/vibeunion/supacloud/compare/cli-v0.101.2...cli-v0.101.3) (2026-10-15)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1963](https://github.com/vibeunion/supacloud/issues/1963)) ([a6b7e21](https://github.com/vibeunion/supacloud/commit/a6b7e21859b6619489513ec4bdce4bddca237dd2))

## [0.101.2](https://github.com/vibeunion/supacloud/compare/cli-v0.101.1...cli-v0.101.2) (2026-10-15)


### Miscellaneous Chores

* release main ([#1961](https://github.com/vibeunion/supacloud/issues/1961)) ([428e1a9](https://github.com/vibeunion/supacloud/commit/428e1a91405f52b0273e51aec561c93afd39763b))

## [0.101.1](https://github.com/vibeunion/supacloud/compare/cli-v0.101.0...cli-v0.101.1) (2026-10-15)


### Bug Fixes

* **cli:** recover committed attachment results before job replay ([#1953](https://github.com/vibeunion/supacloud/issues/1953)) ([d7dcf24](https://github.com/vibeunion/supacloud/commit/d7dcf2487441b4e223b64137f1660af0be7434e7))
* **cli:** sync published compiler dependency ([#1956](https://github.com/vibeunion/supacloud/issues/1956)) ([245b3bc](https://github.com/vibeunion/supacloud/commit/245b3bc52be50d8b274f97f1d5d5c4a7471ed9a9))

## [0.101.0](https://github.com/vibeunion/supacloud/compare/cli-v0.100.0...cli-v0.101.0) (2026-10-15)


### Features

* **cli:** generate typed paginated review queries ([#1951](https://github.com/vibeunion/supacloud/issues/1951)) ([50e841e](https://github.com/vibeunion/supacloud/commit/50e841ee06e0ea54a52632bd570c2c51fd5cb381))


### Miscellaneous Chores

* release main ([#1954](https://github.com/vibeunion/supacloud/issues/1954)) ([3c70f03](https://github.com/vibeunion/supacloud/commit/3c70f03b5b4517c98c38bff54c46add159e3ce37))

## [0.100.0](https://github.com/vibeunion/supacloud/compare/cli-v0.99.1...cli-v0.100.0) (2026-10-15)


### Features

* reduce approval infrastructure wiring and reuse business contracts ([#1948](https://github.com/vibeunion/supacloud/issues/1948)) ([7c68543](https://github.com/vibeunion/supacloud/commit/7c6854338968209c2bbd658782224db238650aeb))

## [0.99.1](https://github.com/vibeunion/supacloud/compare/cli-v0.99.0...cli-v0.99.1) (2026-10-15)


### Miscellaneous Chores

* upgrade workspace dependencies ([#1940](https://github.com/vibeunion/supacloud/issues/1940)) ([77ad418](https://github.com/vibeunion/supacloud/commit/77ad418e0568ceeeea0b59a10a3bbc451a68a95f))

## [0.99.0](https://github.com/vibeunion/supacloud/compare/cli-v0.98.0...cli-v0.99.0) (2026-10-15)


### Features

* **deploy:** separate frontend releases from backend jobs ([#1939](https://github.com/vibeunion/supacloud/issues/1939)) ([2230abe](https://github.com/vibeunion/supacloud/commit/2230abea24fd0a9fe99cdea91ad72f35274f12d1))


### Performance Improvements

* **cli:** streamline direct frontend deploy ([#1934](https://github.com/vibeunion/supacloud/issues/1934)) ([04e11ad](https://github.com/vibeunion/supacloud/commit/04e11ad81b8ca07405177263e05d33f26b1d8a08))

## [0.98.0](https://github.com/vibeunion/supacloud/compare/cli-v0.97.1...cli-v0.98.0) (2026-10-15)


### Features

* **cli:** bind internal frontend rollback to release receipts ([#1931](https://github.com/vibeunion/supacloud/issues/1931)) ([d349f79](https://github.com/vibeunion/supacloud/commit/d349f7936fe67d5644846d79572030414c7d8726))


### Bug Fixes

* **cli:** launch installed executable with Bun ([#1926](https://github.com/vibeunion/supacloud/issues/1926)) ([343d5b5](https://github.com/vibeunion/supacloud/commit/343d5b5d4b06321c107856f0c3fdfde413c72f83))

## [0.97.1](https://github.com/vibeunion/supacloud/compare/cli-v0.97.0...cli-v0.97.1) (2026-10-15)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1920](https://github.com/vibeunion/supacloud/issues/1920)) ([6d51e4f](https://github.com/vibeunion/supacloud/commit/6d51e4ff1229a45300c81fe6990c89e7afc2b924))

## [0.97.0](https://github.com/vibeunion/supacloud/compare/cli-v0.96.2...cli-v0.97.0) (2026-10-14)


### Features

* **cli:** scaffold governed approval feature slices ([#1917](https://github.com/vibeunion/supacloud/issues/1917)) ([94affda](https://github.com/vibeunion/supacloud/commit/94affda9aafa8cce92813421b656374d6646298d))

## [0.96.2](https://github.com/vibeunion/supacloud/compare/cli-v0.96.1...cli-v0.96.2) (2026-10-14)


### Miscellaneous Chores

* release main ([#1916](https://github.com/vibeunion/supacloud/issues/1916)) ([64838ca](https://github.com/vibeunion/supacloud/commit/64838ca0d3a75e2e5bab11fbbb5f5cca3b5f830f))

## [0.96.1](https://github.com/vibeunion/supacloud/compare/cli-v0.96.0...cli-v0.96.1) (2026-10-14)


### Bug Fixes

* **cli:** deploy static assets without application binding ([#1899](https://github.com/vibeunion/supacloud/issues/1899)) ([f991518](https://github.com/vibeunion/supacloud/commit/f991518a7695ec1df91f5caf0375408e9f646fd0))

## [0.96.0](https://github.com/vibeunion/supacloud/compare/cli-v0.95.1...cli-v0.96.0) (2026-10-14)


### Features

* **compiler:** enforce vibecoding defaults ([886c82f](https://github.com/vibeunion/supacloud/commit/886c82f1462261e10c490586cc9446cb447a21ae))
* **workflows:** add host-neutral workflow dispatcher ([#1889](https://github.com/vibeunion/supacloud/issues/1889)) ([9fd3184](https://github.com/vibeunion/supacloud/commit/9fd31849cd3dceacb9a4cbc8fa82866512a12ccb))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1891](https://github.com/vibeunion/supacloud/issues/1891)) ([906993e](https://github.com/vibeunion/supacloud/commit/906993e0a52b00ab35a6ed843e98e3a960749487))


### Miscellaneous Chores

* release main ([#1887](https://github.com/vibeunion/supacloud/issues/1887)) ([52d64a9](https://github.com/vibeunion/supacloud/commit/52d64a95d4e02401436e9ab25cb03d1bb25e64d0))

## [0.95.1](https://github.com/vibeunion/supacloud/compare/cli-v0.95.0...cli-v0.95.1) (2026-10-13)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1878](https://github.com/vibeunion/supacloud/issues/1878)) ([64c2eb4](https://github.com/vibeunion/supacloud/commit/64c2eb4d11a5f37033fcfc09785dd6b71796aea6))

## [0.95.0](https://github.com/vibeunion/supacloud/compare/cli-v0.94.0...cli-v0.95.0) (2026-10-13)


### Features

* **compiler:** make database source governance deterministic by default ([#1875](https://github.com/vibeunion/supacloud/issues/1875)) ([e340aed](https://github.com/vibeunion/supacloud/commit/e340aedca7c025462c23ad76a6ed0a553c061b5b))

## [0.94.0](https://github.com/vibeunion/supacloud/compare/cli-v0.93.0...cli-v0.94.0) (2026-10-13)


### ⚠ BREAKING CHANGES

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870))

### Features

* **deploy:** require unified application deployment and reject legacy flows ([#1870](https://github.com/vibeunion/supacloud/issues/1870)) ([ac3562d](https://github.com/vibeunion/supacloud/commit/ac3562dc65d5bd8de63d779f062d2f11c901af69))

## [0.93.0](https://github.com/vibeunion/supacloud/compare/cli-v0.92.0...cli-v0.93.0) (2026-10-12)


### Features

* **deploy:** unify frontend upload with project deployment ([#1862](https://github.com/vibeunion/supacloud/issues/1862)) ([b022c72](https://github.com/vibeunion/supacloud/commit/b022c72331d47d2ab69ebc86fa6450fc9dcd1a37))

## [0.92.0](https://github.com/vibeunion/supacloud/compare/cli-v0.91.0...cli-v0.92.0) (2026-10-12)


### Features

* batch server-owned release preparation and simplify deploy output ([#1856](https://github.com/vibeunion/supacloud/issues/1856)) ([599d274](https://github.com/vibeunion/supacloud/commit/599d274285accb04a7e9e04617d8c91d40fa2b2a))

## [0.91.0](https://github.com/vibeunion/supacloud/compare/cli-v0.90.2...cli-v0.91.0) (2026-10-12)


### Features

* unify project deployment orchestration ([#1851](https://github.com/vibeunion/supacloud/issues/1851)) ([a69d183](https://github.com/vibeunion/supacloud/commit/a69d18384aa09194d0d4d1dc3e81d9211a679540))


### Bug Fixes

* validate deployment receipts and prevent silent Web-only fallback ([#1854](https://github.com/vibeunion/supacloud/issues/1854)) ([8138707](https://github.com/vibeunion/supacloud/commit/813870786a845cee9a726f9dda2b6c889c8e8cdd))

## [0.90.2](https://github.com/vibeunion/supacloud/compare/cli-v0.90.1...cli-v0.90.2) (2026-10-12)


### Documentation

* clarify Example deployment contract status ([#1847](https://github.com/vibeunion/supacloud/issues/1847)) ([19c96f8](https://github.com/vibeunion/supacloud/commit/19c96f8837dfc301a5671dda2be450e99bc89dae))

## [0.90.1](https://github.com/vibeunion/supacloud/compare/cli-v0.90.0...cli-v0.90.1) (2026-10-12)


### Bug Fixes

* **cli:** make one-command deploy Node-compatible ([#1845](https://github.com/vibeunion/supacloud/issues/1845)) ([71c38a5](https://github.com/vibeunion/supacloud/commit/71c38a5b6306d9fa02beb351daf5db7110bfc03a))


### Documentation

* **cli:** define Example deployment capability boundary ([#1844](https://github.com/vibeunion/supacloud/issues/1844)) ([9627144](https://github.com/vibeunion/supacloud/commit/96271440673a4e10e5d8e58936fc84a53268dfc6))

## [0.90.0](https://github.com/vibeunion/supacloud/compare/cli-v0.89.0...cli-v0.90.0) (2026-10-12)


### Features

* **cli:** bind release scopes to environments ([#1832](https://github.com/vibeunion/supacloud/issues/1832)) ([f3930d1](https://github.com/vibeunion/supacloud/commit/f3930d1ca26af1362583d965287cdc8131fa38d9))

## [0.89.0](https://github.com/vibeunion/supacloud/compare/cli-v0.88.0...cli-v0.89.0) (2026-10-12)


### Features

* unify application backend and web deployment ([#1828](https://github.com/vibeunion/supacloud/issues/1828)) ([119fb30](https://github.com/vibeunion/supacloud/commit/119fb30381ee5636a936262319b1e50f19de994b))

## [0.88.0](https://github.com/vibeunion/supacloud/compare/cli-v0.87.1...cli-v0.88.0) (2026-10-11)


### Features

* **cli:** add first-run setup and environment checks ([#1822](https://github.com/vibeunion/supacloud/issues/1822)) ([45aab8e](https://github.com/vibeunion/supacloud/commit/45aab8ef81ce894f6db904161593a754384a5c1e))


### Miscellaneous Chores

* upgrade dependencies and caddy ([#1821](https://github.com/vibeunion/supacloud/issues/1821)) ([91c9a4b](https://github.com/vibeunion/supacloud/commit/91c9a4bd0a14f757670822a1aa953643a00a83c9))

## [0.87.1](https://github.com/vibeunion/supacloud/compare/cli-v0.87.0...cli-v0.87.1) (2026-10-11)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1819](https://github.com/vibeunion/supacloud/issues/1819)) ([493535b](https://github.com/vibeunion/supacloud/commit/493535bd71f85684312b9112ea24d2bbd40690e0))

## [0.87.0](https://github.com/vibeunion/supacloud/compare/cli-v0.86.0...cli-v0.87.0) (2026-10-11)


### Features

* **cli:** make supacloud the one-command deploy entrypoint ([#1817](https://github.com/vibeunion/supacloud/issues/1817)) ([4be5da5](https://github.com/vibeunion/supacloud/commit/4be5da5a9284220610474ca290c708ce982d51bf))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1816](https://github.com/vibeunion/supacloud/issues/1816)) ([8ded450](https://github.com/vibeunion/supacloud/commit/8ded450738b71cce87bb1bbf1b142603d93b41e0))


### Miscellaneous Chores

* release main ([#1813](https://github.com/vibeunion/supacloud/issues/1813)) ([66c3c7b](https://github.com/vibeunion/supacloud/commit/66c3c7bf10f6991936e6983088028659ed51cab2))

## [0.86.0](https://github.com/vibeunion/supacloud/compare/cli-v0.85.0...cli-v0.86.0) (2026-10-11)


### Features

* **app:** orchestrate application releases on platform ([#1808](https://github.com/vibeunion/supacloud/issues/1808)) ([6488889](https://github.com/vibeunion/supacloud/commit/64888896e4a26ecffb5888c26ae18f47804e60e8))
* **cli:** support profile-backed deployment environment ([#1811](https://github.com/vibeunion/supacloud/issues/1811)) ([3814a59](https://github.com/vibeunion/supacloud/commit/3814a59eefbe94915e405b77e81fd1316e5330ec))

## [0.85.0](https://github.com/vibeunion/supacloud/compare/cli-v0.84.0...cli-v0.85.0) (2026-10-11)


### Features

* **cli:** add one-command application release ([#1805](https://github.com/vibeunion/supacloud/issues/1805)) ([66110f0](https://github.com/vibeunion/supacloud/commit/66110f060f48be1bf31a3648ef745117381200ef))

## [0.84.0](https://github.com/vibeunion/supacloud/compare/cli-v0.83.0...cli-v0.84.0) (2026-10-11)


### Features

* **app:** make preview lifecycle resumable and verifiable ([#1786](https://github.com/vibeunion/supacloud/issues/1786)) ([cfd2782](https://github.com/vibeunion/supacloud/commit/cfd2782809fcc6055fe2f4a7c98857c3de204a12))

## [0.83.0](https://github.com/vibeunion/supacloud/compare/cli-v0.82.0...cli-v0.83.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771))

### Features

* **frontend:** migrate uploads to tar.zst and add read-only deployment plans ([#1771](https://github.com/vibeunion/supacloud/issues/1771)) ([819fd3d](https://github.com/vibeunion/supacloud/commit/819fd3d5497a0ce86c9ee3cf1ed4ef4ae4db8637))


### Bug Fixes

* **cli:** keep database parser runtime external ([#1798](https://github.com/vibeunion/supacloud/issues/1798)) ([967d20b](https://github.com/vibeunion/supacloud/commit/967d20b5b43ff9044ef6208f86da996fb5624934))

## [0.82.0](https://github.com/vibeunion/supacloud/compare/cli-v0.81.0...cli-v0.82.0) (2026-10-11)


### Features

* **app:** execute and reconcile fenced application promotions ([#1788](https://github.com/vibeunion/supacloud/issues/1788)) ([ebf9f42](https://github.com/vibeunion/supacloud/commit/ebf9f423330d129c122f247b51a71c7553330f4a))

## [0.81.0](https://github.com/vibeunion/supacloud/compare/cli-v0.80.0...cli-v0.81.0) (2026-10-11)


### Features

* **app:** add verified read-only environment promotion plans ([#1785](https://github.com/vibeunion/supacloud/issues/1785)) ([454b86f](https://github.com/vibeunion/supacloud/commit/454b86fc5f7d7f01b90c801c1f0f1eaa1a53fb03))
* **app:** transfer verified releases across environment projects ([#1784](https://github.com/vibeunion/supacloud/issues/1784)) ([b45db88](https://github.com/vibeunion/supacloud/commit/b45db8810bf184d564b375b299d14407bc686e2a))
* **release:** make logical backups resumable and directly observable ([#1787](https://github.com/vibeunion/supacloud/issues/1787)) ([5c8d6eb](https://github.com/vibeunion/supacloud/commit/5c8d6eb828e74c38ed0bbd257fdef8da2ee5d141))

## [0.80.0](https://github.com/vibeunion/supacloud/compare/cli-v0.79.0...cli-v0.80.0) (2026-10-11)


### Features

* **delivery:** inspect verified application activation history ([#1781](https://github.com/vibeunion/supacloud/issues/1781)) ([46e1ba4](https://github.com/vibeunion/supacloud/commit/46e1ba437bd6a2821d35fb69b1bd945df45e5f26))

## [0.79.0](https://github.com/vibeunion/supacloud/compare/cli-v0.78.0...cli-v0.79.0) (2026-10-11)


### Features

* **applications:** journal-selected application rollback ([#1776](https://github.com/vibeunion/supacloud/issues/1776)) ([68a191c](https://github.com/vibeunion/supacloud/commit/68a191c73d9f5437303885a2f95ba33109d12bc5))

## [0.78.0](https://github.com/vibeunion/supacloud/compare/cli-v0.77.0...cli-v0.78.0) (2026-10-10)


### Features

* **cli:** expose managed application preview lifecycle ([#1773](https://github.com/vibeunion/supacloud/issues/1773)) ([9426dc0](https://github.com/vibeunion/supacloud/commit/9426dc0e4a09c83620fb086ba430624b04e1331c))
* **cli:** harden branch promotion receipts ([#1775](https://github.com/vibeunion/supacloud/issues/1775)) ([a764725](https://github.com/vibeunion/supacloud/commit/a76472571d894a089485b64002736746a941fce8))
* **preview:** expire and safely clean isolated previews ([#1774](https://github.com/vibeunion/supacloud/issues/1774)) ([05f0605](https://github.com/vibeunion/supacloud/commit/05f060552dc49464b791109d64662c4a4f73eecc))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1770](https://github.com/vibeunion/supacloud/issues/1770)) ([844af73](https://github.com/vibeunion/supacloud/commit/844af7331945c8912a2e3df3820e7e442985a2bc))

## [0.77.0](https://github.com/vibeunion/supacloud/compare/cli-v0.76.0...cli-v0.77.0) (2026-10-10)


### Features

* **frontend:** select journal verified rollback target ([#1768](https://github.com/vibeunion/supacloud/issues/1768)) ([28d8a08](https://github.com/vibeunion/supacloud/commit/28d8a08d0e235d4fda04489d7f1760778fc54a10))
* **governance:** enforce strict user and platform type contracts ([#1754](https://github.com/vibeunion/supacloud/issues/1754)) ([b22f889](https://github.com/vibeunion/supacloud/commit/b22f88919c349f088848028f13b15e44994e0d9c))

## [0.76.0](https://github.com/vibeunion/supacloud/compare/cli-v0.75.1...cli-v0.76.0) (2026-10-10)


### Features

* **frontend:** avoid history scans during deploy and retain rollback authority ([#1763](https://github.com/vibeunion/supacloud/issues/1763)) ([772d687](https://github.com/vibeunion/supacloud/commit/772d687e885d912a37d3a03f67fd0b52cb306869))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1762](https://github.com/vibeunion/supacloud/issues/1762)) ([a58b759](https://github.com/vibeunion/supacloud/commit/a58b759b6f6ff7044456c3d8599d311c0099bd44))

## [0.75.1](https://github.com/vibeunion/supacloud/compare/cli-v0.75.0...cli-v0.75.1) (2026-10-10)


### Miscellaneous Chores

* release main ([#1759](https://github.com/vibeunion/supacloud/issues/1759)) ([981e1f0](https://github.com/vibeunion/supacloud/commit/981e1f07b39a99bf012abb01a815a4bb07e01b27))

## [0.75.0](https://github.com/vibeunion/supacloud/compare/cli-v0.74.1...cli-v0.75.0) (2026-10-10)


### Features

* **db:** add controlled declarative adoption workflow ([#1756](https://github.com/vibeunion/supacloud/issues/1756)) ([873c781](https://github.com/vibeunion/supacloud/commit/873c781827508a23cff6868d15728d40826c78be))


### Bug Fixes

* **cli:** enforce schema-derived tool boundaries ([#1755](https://github.com/vibeunion/supacloud/issues/1755)) ([3a0e80f](https://github.com/vibeunion/supacloud/commit/3a0e80f9f58af73fc0fae77009a6c6aeb27a65c9))

## [0.74.1](https://github.com/vibeunion/supacloud/compare/cli-v0.74.0...cli-v0.74.1) (2026-10-10)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1745](https://github.com/vibeunion/supacloud/issues/1745)) ([1f76247](https://github.com/vibeunion/supacloud/commit/1f7624794f57160dd0c19c428ce1149d1b7141aa))

## [0.74.0](https://github.com/vibeunion/supacloud/compare/cli-v0.73.0...cli-v0.74.0) (2026-10-10)


### Features

* **compiler:** enforce semantic Effect guardrails ([#1746](https://github.com/vibeunion/supacloud/issues/1746)) ([d1995ef](https://github.com/vibeunion/supacloud/commit/d1995ef1add86792946b5efa03e0dfb43386e3e6))
* **effect:** upgrade runtime governance to Effect 4 ([#1748](https://github.com/vibeunion/supacloud/issues/1748)) ([2b48efc](https://github.com/vibeunion/supacloud/commit/2b48efcbe78db2a61c0c086f3350eaa87c697e90))

## [0.73.0](https://github.com/vibeunion/supacloud/compare/cli-v0.72.0...cli-v0.73.0) (2026-10-09)


### Features

* **cli:** add bounded database context for AI ([#1740](https://github.com/vibeunion/supacloud/issues/1740)) ([54dafa5](https://github.com/vibeunion/supacloud/commit/54dafa5172f99939c812f2cd4ed07bd447f97f65))
* enable strict Effect route governance by default ([#1742](https://github.com/vibeunion/supacloud/issues/1742)) ([4e18c90](https://github.com/vibeunion/supacloud/commit/4e18c908b9c08a8895be016b4e00a0158bf539c6))

## [0.72.0](https://github.com/vibeunion/supacloud/compare/cli-v0.71.1...cli-v0.72.0) (2026-10-09)


### Features

* **function-adapter:** migrate SvelteKit function adapter to v3 ([a2056f8](https://github.com/vibeunion/supacloud/commit/a2056f89aa8c1d4304b4ae0d8d8edad93371ac98))


### Bug Fixes

* **ci:** pin typebox across every Elysia consumer ([#1737](https://github.com/vibeunion/supacloud/issues/1737)) ([a49a3cd](https://github.com/vibeunion/supacloud/commit/a49a3cd0c30fc5c67a4bbdbbbcb7e5d06bcc3014))


### Miscellaneous Chores

* **deps-dev:** bump @supacloud/elysia in /packages/cli ([#1717](https://github.com/vibeunion/supacloud/issues/1717)) ([8e03b24](https://github.com/vibeunion/supacloud/commit/8e03b249eddf7e35c22aeaa2624d3679e69bea0e))

## [0.71.1](https://github.com/vibeunion/supacloud/compare/cli-v0.71.0...cli-v0.71.1) (2026-10-08)


### Bug Fixes

* **cli:** allow rebase_migrations in local-only mode ([59972a1](https://github.com/vibeunion/supacloud/commit/59972a107978b331beb979c0830726b4a8ccd29c))

## [0.71.0](https://github.com/vibeunion/supacloud/compare/cli-v0.70.2...cli-v0.71.0) (2026-10-08)


### Features

* **cli:** add migration history rebase command ([#1709](https://github.com/vibeunion/supacloud/issues/1709)) ([38774da](https://github.com/vibeunion/supacloud/commit/38774da4fc68f8dbd174934b9cea1a6f913560b4))


### Miscellaneous Chores

* release main ([#1706](https://github.com/vibeunion/supacloud/issues/1706)) ([49d1bc7](https://github.com/vibeunion/supacloud/commit/49d1bc7ad1a8f72910c8e3bcae75737f56c0091e))

## [0.70.2](https://github.com/vibeunion/supacloud/compare/cli-v0.70.1...cli-v0.70.2) (2026-10-08)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1700](https://github.com/vibeunion/supacloud/issues/1700)) ([2f0862c](https://github.com/vibeunion/supacloud/commit/2f0862c95bc668fddc93016fa37f63075790462f))

## [0.70.1](https://github.com/vibeunion/supacloud/compare/cli-v0.70.0...cli-v0.70.1) (2026-10-08)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1694](https://github.com/vibeunion/supacloud/issues/1694)) ([c1322ac](https://github.com/vibeunion/supacloud/commit/c1322acd5a2554ad42c44c3a07da1752787369c4))
* **db:** align Drizzle dependencies with rc5 ([#1696](https://github.com/vibeunion/supacloud/issues/1696)) ([a95da17](https://github.com/vibeunion/supacloud/commit/a95da17b58cdadc8a8148a2002a39e33cee56f3c))


### Miscellaneous Chores

* adopt current Supabase SDK baseline ([#1698](https://github.com/vibeunion/supacloud/issues/1698)) ([4e6613a](https://github.com/vibeunion/supacloud/commit/4e6613aeda3c5958e44cbe9604e30cce0622a66f))

## [0.70.0](https://github.com/vibeunion/supacloud/compare/cli-v0.69.1...cli-v0.70.0) (2026-10-07)


### Features

* **platform:** close application platform P0/P1 capabilities ([dbaf3a6](https://github.com/vibeunion/supacloud/commit/dbaf3a6d01daa71455a8cde96e9e233743bfdfca))

## [0.69.1](https://github.com/vibeunion/supacloud/compare/cli-v0.69.0...cli-v0.69.1) (2026-10-07)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1684](https://github.com/vibeunion/supacloud/issues/1684)) ([348c101](https://github.com/vibeunion/supacloud/commit/348c101a1f36026cf8dc2a1d497f99630d85fa8e))

## [0.69.0](https://github.com/vibeunion/supacloud/compare/cli-v0.68.2...cli-v0.69.0) (2026-10-07)


### Features

* **compiler:** diagnose browser-unsafe client schemas ([#1679](https://github.com/vibeunion/supacloud/issues/1679)) ([18582fc](https://github.com/vibeunion/supacloud/commit/18582fcc0384246d87660cb42b6b4acbdc475b5e))

## [0.68.2](https://github.com/vibeunion/supacloud/compare/cli-v0.68.1...cli-v0.68.2) (2026-10-06)


### Miscellaneous Chores

* release main ([#1671](https://github.com/vibeunion/supacloud/issues/1671)) ([b413a37](https://github.com/vibeunion/supacloud/commit/b413a37ba0b1c8cf7a33649774c1935febd46f92))

## [0.68.1](https://github.com/vibeunion/supacloud/compare/cli-v0.68.0...cli-v0.68.1) (2026-10-06)


### Bug Fixes

* **deps,perf:** replace Bun native APIs and resolve audit vulnerabilities ([#1667](https://github.com/vibeunion/supacloud/issues/1667)) ([06a9199](https://github.com/vibeunion/supacloud/commit/06a91990c754ce586f2a2353f253dc50f4fa0f98))

## [0.68.0](https://github.com/vibeunion/supacloud/compare/cli-v0.67.1...cli-v0.68.0) (2026-10-06)


### Features

* **elysia,compiler:** upgrade to elysia 2.0.0-beta.21 and document aot compiler integration ([#1665](https://github.com/vibeunion/supacloud/issues/1665)) ([a4ae346](https://github.com/vibeunion/supacloud/commit/a4ae346053e004a82b8e552165b9419d9fd418d8))

## [0.67.1](https://github.com/vibeunion/supacloud/compare/cli-v0.67.0...cli-v0.67.1) (2026-10-05)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1660](https://github.com/vibeunion/supacloud/issues/1660)) ([7e2f4a5](https://github.com/vibeunion/supacloud/commit/7e2f4a5aee1aa6af2b602829df6531ce8a0999d3))

## [0.67.0](https://github.com/vibeunion/supacloud/compare/cli-v0.66.1...cli-v0.67.0) (2026-10-05)


### Features

* **elysia:** Elysia 2 AOT evaluation and end-to-end typing architecture ([#1654](https://github.com/vibeunion/supacloud/issues/1654)) ([39ee49f](https://github.com/vibeunion/supacloud/commit/39ee49f760e85e789c43c1d18cf5729db592f6bc))


### Miscellaneous Chores

* **deps:** complete @sinclair/typebox to typebox 1.3.34 migration ([#1655](https://github.com/vibeunion/supacloud/issues/1655)) ([87d1133](https://github.com/vibeunion/supacloud/commit/87d1133c0fa0eadf145afc6c3747f693e3e36200))

## [0.66.1](https://github.com/vibeunion/supacloud/compare/cli-v0.66.0...cli-v0.66.1) (2026-10-05)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1650](https://github.com/vibeunion/supacloud/issues/1650)) ([c0b739e](https://github.com/vibeunion/supacloud/commit/c0b739e1b863c6a1a61b7bfa91efc16278225a2b))

## [0.66.0](https://github.com/vibeunion/supacloud/compare/cli-v0.65.2...cli-v0.66.0) (2026-10-05)


### Features

* add agent backend authoring, runtime and observability workflows ([#1648](https://github.com/vibeunion/supacloud/issues/1648)) ([59a66d1](https://github.com/vibeunion/supacloud/commit/59a66d184a47d19c7f8895f24a6ba2c7e74e93d0))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1646](https://github.com/vibeunion/supacloud/issues/1646)) ([78354f6](https://github.com/vibeunion/supacloud/commit/78354f6f074d7b3b67eb45885abf7915cdaeb4df))

## [0.65.2](https://github.com/vibeunion/supacloud/compare/cli-v0.65.1...cli-v0.65.2) (2026-10-05)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1640](https://github.com/vibeunion/supacloud/issues/1640)) ([8c78e53](https://github.com/vibeunion/supacloud/commit/8c78e537cfa1038fc4f030e747c07b573c702aad))

## [0.65.1](https://github.com/vibeunion/supacloud/compare/cli-v0.65.0...cli-v0.65.1) (2026-10-04)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1636](https://github.com/vibeunion/supacloud/issues/1636)) ([4b9ae47](https://github.com/vibeunion/supacloud/commit/4b9ae4722c356485dd6476a43d387c97ec6847b2))

## [0.65.0](https://github.com/vibeunion/supacloud/compare/cli-v0.64.4...cli-v0.65.0) (2026-10-04)


### Features

* establish single-node delivery baseline ([#1632](https://github.com/vibeunion/supacloud/issues/1632)) ([926de6c](https://github.com/vibeunion/supacloud/commit/926de6c6c72940f7c03e046908ef446c54d37621))

## [0.64.4](https://github.com/vibeunion/supacloud/compare/cli-v0.64.3...cli-v0.64.4) (2026-10-04)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1621](https://github.com/vibeunion/supacloud/issues/1621)) ([978f503](https://github.com/vibeunion/supacloud/commit/978f503c40dd799babc7547f4e24c6bda4e0840e))

## [0.64.3](https://github.com/vibeunion/supacloud/compare/cli-v0.64.2...cli-v0.64.3) (2026-10-04)


### Bug Fixes

* **supacloud:** sync published CLI dependencies ([#1614](https://github.com/vibeunion/supacloud/issues/1614)) ([dc06ea2](https://github.com/vibeunion/supacloud/commit/dc06ea215534fb1d5a2f342c8716075235be28c0))

## [0.64.2](https://github.com/vibeunion/supacloud/compare/cli-v0.64.1...cli-v0.64.2) (2026-10-03)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1612](https://github.com/vibeunion/supacloud/issues/1612)) ([eef9668](https://github.com/vibeunion/supacloud/commit/eef9668abb0f9e40224f71868ca5234c9efa11df))

## [0.64.1](https://github.com/vibeunion/supacloud/compare/cli-v0.64.0...cli-v0.64.1) (2026-10-03)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1605](https://github.com/vibeunion/supacloud/issues/1605)) ([25f303d](https://github.com/vibeunion/supacloud/commit/25f303ded9aa1883dfe3823e252f1778581ed0af))

## [0.64.0](https://github.com/vibeunion/supacloud/compare/cli-v0.63.0...cli-v0.64.0) (2026-10-03)


### Features

* converge SDK-aware vibecoding defaults and local development ([#1607](https://github.com/vibeunion/supacloud/issues/1607)) ([cd66672](https://github.com/vibeunion/supacloud/commit/cd6667252a6a8fe0cc0539bc8610ebb8a818af51))
* **tooling:** synchronize starter metadata and validate local build caching ([#1608](https://github.com/vibeunion/supacloud/issues/1608)) ([31137b1](https://github.com/vibeunion/supacloud/commit/31137b135b31251d9837518c9fb31a330c8f4c58))

## [0.63.0](https://github.com/vibeunion/supacloud/compare/cli-v0.62.1...cli-v0.63.0) (2026-10-03)


### Features

* **db:** default database starters to Drizzle and source-contract gates ([#1599](https://github.com/vibeunion/supacloud/issues/1599)) ([133eb9b](https://github.com/vibeunion/supacloud/commit/133eb9b0d3a6be3690c290041db3906635a376e7))


### Bug Fixes

* **cli:** extend edge function deploy timeout ([#1602](https://github.com/vibeunion/supacloud/issues/1602)) ([6d94d74](https://github.com/vibeunion/supacloud/commit/6d94d745034a03a6fa1d52da1325a09b4d943446))
* **cli:** sync published compiler dependency ([#1598](https://github.com/vibeunion/supacloud/issues/1598)) ([0921645](https://github.com/vibeunion/supacloud/commit/092164593cf8e793c3c277f10e82cb106f43c370))
* **compiler:** compose generated clients with frontend SDK auth ([#1603](https://github.com/vibeunion/supacloud/issues/1603)) ([7b14968](https://github.com/vibeunion/supacloud/commit/7b1496828a9ade663f2a3d4572252af966296763))

## [0.62.1](https://github.com/vibeunion/supacloud/compare/cli-v0.62.0...cli-v0.62.1) (2026-10-02)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1590](https://github.com/vibeunion/supacloud/issues/1590)) ([a6f492a](https://github.com/vibeunion/supacloud/commit/a6f492adeb61916d461baf56f0c432087c830d67))

## [0.62.0](https://github.com/vibeunion/supacloud/compare/cli-v0.61.0...cli-v0.62.0) (2026-10-02)


### Features

* complete Angular framework defaults integration ([#1587](https://github.com/vibeunion/supacloud/issues/1587)) ([0dec8ea](https://github.com/vibeunion/supacloud/commit/0dec8ea48f288da27824579038136dd33f8ccb20))
* **js:** publish SDK and Contracts as dual MJS and CJS ([#1585](https://github.com/vibeunion/supacloud/issues/1585)) ([6183f3e](https://github.com/vibeunion/supacloud/commit/6183f3e7e985f1fb06a6b31aaf2bab125bb1b34d))

## [0.61.0](https://github.com/vibeunion/supacloud/compare/cli-v0.60.1...cli-v0.61.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.
* @supacloud/app no longer publishes dist/index.cjs or a separate synchronous CommonJS entrypoint. CommonJS consumers should use dynamic import() or migrate to ESM. Release-please should handle the corresponding breaking version change.

### Features

* **app:** add governed reactive event streams and lifecycle signals ([38a26e2](https://github.com/vibeunion/supacloud/commit/38a26e2d3b83226a7488df2ef4f1f5714573aeb2))
* default RxJS support with compatible SupaCloud JS calls ([#1556](https://github.com/vibeunion/supacloud/issues/1556)) ([b3015cb](https://github.com/vibeunion/supacloud/commit/b3015cb161c0d87e6611f6c4fc60c120a8c9fffe))


### Elegance & Refactoring

* use ESM-only owned packages and Lite launcher ([#1582](https://github.com/vibeunion/supacloud/issues/1582)) ([ed5ac78](https://github.com/vibeunion/supacloud/commit/ed5ac78ee3ab22567268fa276e5b016ad1e8b575))

## [0.60.1](https://github.com/vibeunion/supacloud/compare/cli-v0.60.0...cli-v0.60.1) (2026-10-01)


### Bug Fixes

* **deps:** sync published CLI and compiler dependencies ([#1545](https://github.com/vibeunion/supacloud/issues/1545)) ([11de44e](https://github.com/vibeunion/supacloud/commit/11de44e43ef1e0ba00c45e5bcf699ca4923987ae))

## [0.60.0](https://github.com/vibeunion/supacloud/compare/cli-v0.59.0...cli-v0.60.0) (2026-09-30)


### Features

* **cli:** add profile-aware app dev local entry (P0-2) ([#1514](https://github.com/vibeunion/supacloud/issues/1514)) ([4e49247](https://github.com/vibeunion/supacloud/commit/4e4924766129a21befb6b01d8844eee55001c382))
* **cli:** safe resource generation and packed consumer acceptance ([#1510](https://github.com/vibeunion/supacloud/issues/1510)) ([4b743b2](https://github.com/vibeunion/supacloud/commit/4b743b2e1d3829add5f891d8f211690386595a46))


### Bug Fixes

* **dev:** repair watch lifecycle and development reports ([#1524](https://github.com/vibeunion/supacloud/issues/1524)) ([69fd216](https://github.com/vibeunion/supacloud/commit/69fd216cbeb3bc68ca182d488bc86e8061283468))

## [0.59.0](https://github.com/vibeunion/supacloud/compare/cli-v0.58.5...cli-v0.59.0) (2026-09-28)


### Features

* **cli:** add application delivery workflow ([#1490](https://github.com/vibeunion/supacloud/issues/1490)) ([da5b4e4](https://github.com/vibeunion/supacloud/commit/da5b4e4098b0478553cc09876217441e24aa8f04))

## [0.58.5](https://github.com/vibeunion/supacloud/compare/cli-v0.58.4...cli-v0.58.5) (2026-09-28)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1485](https://github.com/vibeunion/supacloud/issues/1485)) ([0626bf8](https://github.com/vibeunion/supacloud/commit/0626bf884e381931577074b337322c8c2158cff7))

## [0.58.4](https://github.com/vibeunion/supacloud/compare/cli-v0.58.3...cli-v0.58.4) (2026-09-28)


### Miscellaneous Chores

* adopt AGPL-3.0-only licensing ([#1481](https://github.com/vibeunion/supacloud/issues/1481)) ([8787ad9](https://github.com/vibeunion/supacloud/commit/8787ad9466ebba8f487d28bf62d5f79a220b0ab8))

## [0.58.3](https://github.com/vibeunion/supacloud/compare/cli-v0.58.2...cli-v0.58.3) (2026-09-28)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1477](https://github.com/vibeunion/supacloud/issues/1477)) ([de1debe](https://github.com/vibeunion/supacloud/commit/de1debecbe48d0a784ce31caefa54385dfa46267))

## [0.58.2](https://github.com/vibeunion/supacloud/compare/cli-v0.58.1...cli-v0.58.2) (2026-09-28)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1473](https://github.com/vibeunion/supacloud/issues/1473)) ([677e3f8](https://github.com/vibeunion/supacloud/commit/677e3f82b10793dcdb843ed422760f516aa3b0a6))
* pin Elysia 2 beta compatibility boundary ([#1467](https://github.com/vibeunion/supacloud/issues/1467)) ([bdb2a2e](https://github.com/vibeunion/supacloud/commit/bdb2a2e658cae4160f2a774b5c459d1a2d8fb601))

## [0.58.1](https://github.com/vibeunion/supacloud/compare/cli-v0.58.0...cli-v0.58.1) (2026-09-28)


### Bug Fixes

* **cli:** install delivery deps before building local compiler ([#1466](https://github.com/vibeunion/supacloud/issues/1466)) ([4295663](https://github.com/vibeunion/supacloud/commit/4295663225ecf53fe2c72903ae8000e2cb3cd4fa))
* **cli:** sync published compiler dependency ([#1469](https://github.com/vibeunion/supacloud/issues/1469)) ([f8ac7fb](https://github.com/vibeunion/supacloud/commit/f8ac7fb754d4a8d2014da3831b9d3b84a0546f55))

## [0.58.0](https://github.com/vibeunion/supacloud/compare/cli-v0.57.1...cli-v0.58.0) (2026-09-28)


### Features

* integrate application delivery and platform runtime support ([#1453](https://github.com/vibeunion/supacloud/issues/1453)) ([68594fb](https://github.com/vibeunion/supacloud/commit/68594fb67937091bf274a02b33da0d51d31d7b3a))

## [0.57.1](https://github.com/vibeunion/supacloud/compare/cli-v0.57.0...cli-v0.57.1) (2026-09-26)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1444](https://github.com/vibeunion/supacloud/issues/1444)) ([bdbd2ab](https://github.com/vibeunion/supacloud/commit/bdbd2ab773143f409fc304e89b56272e46630156))

## [0.57.0](https://github.com/vibeunion/supacloud/compare/cli-v0.56.3...cli-v0.57.0) (2026-09-26)


### Features

* **framework:** improve vibecoding development workflow ([#1430](https://github.com/vibeunion/supacloud/issues/1430)) ([7bd35ff](https://github.com/vibeunion/supacloud/commit/7bd35ff216fd276f10643f0f13ae217375badc76))

## [0.56.3](https://github.com/vibeunion/supacloud/compare/cli-v0.56.2...cli-v0.56.3) (2026-09-24)


### Bug Fixes

* pin npm registry for reproducible installs in remaining packages ([#1414](https://github.com/vibeunion/supacloud/issues/1414)) ([8110f3c](https://github.com/vibeunion/supacloud/commit/8110f3c889ac48bc8e4cee35eb37ce7406d35587))

## [0.56.2](https://github.com/vibeunion/supacloud/compare/cli-v0.56.1...cli-v0.56.2) (2026-09-23)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1407](https://github.com/vibeunion/supacloud/issues/1407)) ([9c05538](https://github.com/vibeunion/supacloud/commit/9c05538a655c353a94317f9532472ea6588797ae))

## [0.56.1](https://github.com/vibeunion/supacloud/compare/cli-v0.56.0...cli-v0.56.1) (2026-09-22)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1395](https://github.com/vibeunion/supacloud/issues/1395)) ([bb247a2](https://github.com/vibeunion/supacloud/commit/bb247a2f3f07168dc3295397fcc6ca96fcf85ca2))

## [0.56.0](https://github.com/vibeunion/supacloud/compare/cli-v0.55.1...cli-v0.56.0) (2026-09-22)


### Features

* **cli:** add app context and doctor for AI-driven development ([#1370](https://github.com/vibeunion/supacloud/issues/1370)) ([9212d84](https://github.com/vibeunion/supacloud/commit/9212d8425d9e052138eac28178882c2b3f58f733))
* **cli:** add doctor autoFixable summary and fix plan ([#1379](https://github.com/vibeunion/supacloud/issues/1379)) ([d623325](https://github.com/vibeunion/supacloud/commit/d623325af49864f08c26741bd1b06f707bc098a9))
* **cli:** add http and edge golden-path project templates ([#1376](https://github.com/vibeunion/supacloud/issues/1376)) ([172fa2c](https://github.com/vibeunion/supacloud/commit/172fa2c45844f0eaab7cbb5e77457976bf5b6505))
* **cli:** explain jobs from the compiled manifest ([#1383](https://github.com/vibeunion/supacloud/issues/1383)) ([97bde74](https://github.com/vibeunion/supacloud/commit/97bde74359b6c5c04fbeb9755e3b3b4b092d512b))
* **cli:** expose allowed dependencies in context and assert fix recheck ([#1378](https://github.com/vibeunion/supacloud/issues/1378)) ([cdb2e6b](https://github.com/vibeunion/supacloud/commit/cdb2e6b9eeee3d818cbf348a503e77215ea6d9cf))
* **cli:** guide contract wiring and document quick start ([#1380](https://github.com/vibeunion/supacloud/issues/1380)) ([77a42a5](https://github.com/vibeunion/supacloud/commit/77a42a56aaba682effc0dc6ccba6be5d350aa926))


### Bug Fixes

* **cli:** explain unknown deployment outcomes ([#1360](https://github.com/vibeunion/supacloud/issues/1360)) ([bb2f6d0](https://github.com/vibeunion/supacloud/commit/bb2f6d01f83e9b050d5f69e99635988eb928fc86))

## [0.55.1](https://github.com/vibeunion/supacloud/compare/cli-v0.55.0...cli-v0.55.1) (2026-09-19)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1352](https://github.com/vibeunion/supacloud/issues/1352)) ([51136e4](https://github.com/vibeunion/supacloud/commit/51136e42a599ee2cf565c4f0a5be3d258a4b3a1c))

## [0.55.0](https://github.com/vibeunion/supacloud/compare/cli-v0.54.1...cli-v0.55.0) (2026-09-19)


### Upgrade requirements

Generated application starters now expect incomplete Command governance to fail at startup, rather than returning an error on the first request. Update existing composition roots and their startup assertions when upgrading the compiler and host adapter.

Upgrade the compiler and host adapter together, regenerate application artifacts, and run startup, authorization, replay and rollback tests before deployment. See [the default Command governance migration guide](../../docs/approval-durable.md). Do not use no-op adapters or deploy artifacts produced with `writeOnError: true` to bypass these checks.

### Features

* **framework:** make command governance default ([#1342](https://github.com/vibeunion/supacloud/issues/1342)) ([5ef7362](https://github.com/vibeunion/supacloud/commit/5ef7362ea0bd9f260576b7ecc4c7eef71aa752b4))

## [0.54.1](https://github.com/vibeunion/supacloud/compare/cli-v0.54.0...cli-v0.54.1) (2026-09-16)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1335](https://github.com/vibeunion/supacloud/issues/1335)) ([248c080](https://github.com/vibeunion/supacloud/commit/248c080b0a5a2f41de772706bda152b010a8df38))

## [0.54.0](https://github.com/vibeunion/supacloud/compare/cli-v0.53.1...cli-v0.54.0) (2026-09-16)


### Features

* **extensions:** manage canonical pgflow installation and pause state ([#1331](https://github.com/vibeunion/supacloud/issues/1331)) ([aa666eb](https://github.com/vibeunion/supacloud/commit/aa666eb48130508f39a41523d8aeefdf25912e9a))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1326](https://github.com/vibeunion/supacloud/issues/1326)) ([2778c7d](https://github.com/vibeunion/supacloud/commit/2778c7d44b9d3350f8483cb8cb7611b64affcaa9))

## [0.53.1](https://github.com/vibeunion/supacloud/compare/cli-v0.53.0...cli-v0.53.1) (2026-09-15)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1312](https://github.com/vibeunion/supacloud/issues/1312)) ([038899c](https://github.com/vibeunion/supacloud/commit/038899cd8afba265f89a93cccce1b4225a04ea4a))

## [0.53.0](https://github.com/vibeunion/supacloud/compare/cli-v0.52.0...cli-v0.53.0) (2026-09-15)


### Features

* **architecture:** enforce compile-time application governance ([#1301](https://github.com/vibeunion/supacloud/issues/1301)) ([b2c1df2](https://github.com/vibeunion/supacloud/commit/b2c1df25294d0195ddf313623b965e599847d9f9))

## [0.52.0](https://github.com/vibeunion/supacloud/compare/cli-v0.51.3...cli-v0.52.0) (2026-09-12)


### Features

* **cli:** support configurable upload body limits for edge functions and host install ([#1274](https://github.com/vibeunion/supacloud/issues/1274)) ([5f9e85a](https://github.com/vibeunion/supacloud/commit/5f9e85aa502e06e739fa9e6d43e2bcc1f94d721a))
* **cli:** support unrestricted manual file upload for storage ([#1276](https://github.com/vibeunion/supacloud/issues/1276)) ([53eae1f](https://github.com/vibeunion/supacloud/commit/53eae1f1af3014c014b5cb65127cb9fff2291696))

## [0.51.3](https://github.com/vibeunion/supacloud/compare/cli-v0.51.2...cli-v0.51.3) (2026-09-11)


### Miscellaneous Chores

* **deps:** upgrade Bun runtime baseline from 1.4.0 to 1.4.2 ([#1271](https://github.com/vibeunion/supacloud/issues/1271)) ([f53aee5](https://github.com/vibeunion/supacloud/commit/f53aee52e93c25e017e9c693a920de5752fe3ddc))

## [0.51.2](https://github.com/vibeunion/supacloud/compare/cli-v0.51.1...cli-v0.51.2) (2026-09-09)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1240](https://github.com/vibeunion/supacloud/issues/1240)) ([13bac7f](https://github.com/vibeunion/supacloud/commit/13bac7f164ef5c2761e90ed3e74ff2d89823eae7))

## [0.51.1](https://github.com/vibeunion/supacloud/compare/cli-v0.51.0...cli-v0.51.1) (2026-09-09)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1227](https://github.com/vibeunion/supacloud/issues/1227)) ([391616b](https://github.com/vibeunion/supacloud/commit/391616bf381a924377dcac0add0a7033dc7f2a10))

## [0.51.0](https://github.com/vibeunion/supacloud/compare/cli-v0.50.0...cli-v0.51.0) (2026-09-08)


### Features

* **compiler:** add database-first GraphQL query contracts ([#1224](https://github.com/vibeunion/supacloud/issues/1224)) ([a10e0d5](https://github.com/vibeunion/supacloud/commit/a10e0d54f87bee79c0a3a34f9b8685a994eb444b))


### Bug Fixes

* **cli:** sync published compiler dependency ([#1223](https://github.com/vibeunion/supacloud/issues/1223)) ([6de79e2](https://github.com/vibeunion/supacloud/commit/6de79e20cf3133b45cc8f5f475245cced4841730))

## [0.50.0](https://github.com/vibeunion/supacloud/compare/cli-v0.49.2...cli-v0.50.0) (2026-09-08)


### Features

* add SupAuth identity and Example-driven command governance ([#1220](https://github.com/vibeunion/supacloud/issues/1220)) ([66a77ca](https://github.com/vibeunion/supacloud/commit/66a77caea086bb1282772dd9401bd2adb9c04342))

## [0.49.2](https://github.com/vibeunion/supacloud/compare/cli-v0.49.1...cli-v0.49.2) (2026-09-08)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1204](https://github.com/vibeunion/supacloud/issues/1204)) ([6def11a](https://github.com/vibeunion/supacloud/commit/6def11aea609d39d9448dfac0ebd01864c42551b))

## [0.49.1](https://github.com/vibeunion/supacloud/compare/cli-v0.49.0...cli-v0.49.1) (2026-09-07)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1197](https://github.com/vibeunion/supacloud/issues/1197)) ([89e25a7](https://github.com/vibeunion/supacloud/commit/89e25a79d6db27ff045ae05e55ab5c5f3d8d881f))

## [0.49.0](https://github.com/vibeunion/supacloud/compare/cli-v0.48.2...cli-v0.49.0) (2026-09-07)


### Features

* **cli:** add governed application starter ([#1193](https://github.com/vibeunion/supacloud/issues/1193)) ([f33561b](https://github.com/vibeunion/supacloud/commit/f33561bfb05e0a63ce08de0153a4fa95f02ac2d6))
* **cli:** add release scope rebind, inspect, and create controls ([#1195](https://github.com/vibeunion/supacloud/issues/1195)) ([285882f](https://github.com/vibeunion/supacloud/commit/285882ff6c56496a70413b660e21369fa2568ac5))

## [0.48.2](https://github.com/vibeunion/supacloud/compare/cli-v0.48.1...cli-v0.48.2) (2026-09-06)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1184](https://github.com/vibeunion/supacloud/issues/1184)) ([1ecf5c5](https://github.com/vibeunion/supacloud/commit/1ecf5c5e23b149e4a3104a6be654a1bd36112059))

## [0.48.1](https://github.com/vibeunion/supacloud/compare/cli-v0.48.0...cli-v0.48.1) (2026-09-06)


### Bug Fixes

* **cli:** sync published compiler dependency ([#1174](https://github.com/vibeunion/supacloud/issues/1174)) ([af811e0](https://github.com/vibeunion/supacloud/commit/af811e04af7328773090cbfb4773df1cdc016c92))

## [0.48.0](https://github.com/vibeunion/supacloud/compare/cli-v0.47.0...cli-v0.48.0) (2026-09-06)


### Features

* **app:** provide zero-config project defaults ([#1173](https://github.com/vibeunion/supacloud/issues/1173)) ([489824d](https://github.com/vibeunion/supacloud/commit/489824db5137e4675248cfc789d9d86e8139775e))

## [0.47.0](https://github.com/vibeunion/supacloud/compare/cli-v0.46.0...cli-v0.47.0) (2026-09-06)


### Features

* **cli:** default to permissive TLS for internal deployments ([#1170](https://github.com/vibeunion/supacloud/issues/1170)) ([2b4790c](https://github.com/vibeunion/supacloud/commit/2b4790cd3e4fc7cbcf98d7c16fb07d6ffe1d9f31))

## [0.46.0](https://github.com/vibeunion/supacloud/compare/cli-v0.45.0...cli-v0.46.0) (2026-09-05)


### Features

* **cli:** allow explicit insecure TLS for test environments ([#1165](https://github.com/vibeunion/supacloud/issues/1165)) ([228a9b7](https://github.com/vibeunion/supacloud/commit/228a9b704c02a0a7b52d7b402c7c500840ec0fff))

## [0.45.0](https://github.com/vibeunion/supacloud/compare/cli-v0.44.1...cli-v0.45.0) (2026-09-05)


### Features

* **compiler:** enforce generated type safety ([#1157](https://github.com/vibeunion/supacloud/issues/1157)) ([1c79d4a](https://github.com/vibeunion/supacloud/commit/1c79d4af99cd144c63787a7c69a60f142bcef94a))
* migrate compiler and strengthen type safety ([81ffb9d](https://github.com/vibeunion/supacloud/commit/81ffb9dae9a09b5561f90e655f1503514d3fe1d7))


### Documentation

* **cli:** document Bun execution path ([#1155](https://github.com/vibeunion/supacloud/issues/1155)) ([49a7a3f](https://github.com/vibeunion/supacloud/commit/49a7a3fbd99eca4289a08564b467b5770824dc3a))

## [0.44.1](https://github.com/vibeunion/supacloud/compare/cli-v0.44.0...cli-v0.44.1) (2026-09-04)


### Miscellaneous Chores

* unify all code comments to English across packages ([#1136](https://github.com/vibeunion/supacloud/issues/1136)) ([2587201](https://github.com/vibeunion/supacloud/commit/2587201347494975cd313ff3aa4b0c5c3af48780))

## [0.44.0](https://github.com/vibeunion/supacloud/compare/cli-v0.43.0...cli-v0.44.0) (2026-09-04)


### Features

* **database:** support database execute action and query mutation modes ([#1131](https://github.com/vibeunion/supacloud/issues/1131)) ([7f979b5](https://github.com/vibeunion/supacloud/commit/7f979b5531eb3ed91858ddcb308225c78eb17217))

## [0.43.0](https://github.com/vibeunion/supacloud/compare/cli-v0.42.0...cli-v0.43.0) (2026-09-03)


### Features

* **cli:** export app commands as AI tool contracts ([#1121](https://github.com/vibeunion/supacloud/issues/1121)) ([176b975](https://github.com/vibeunion/supacloud/commit/176b97506136b09ea2b1b449f9f738ef783f4c07))

## [0.42.0](https://github.com/vibeunion/supacloud/compare/cli-v0.41.0...cli-v0.42.0) (2026-09-03)


### Features

* **cli:** add remote test dev sync with drizzle migration flow ([#1119](https://github.com/vibeunion/supacloud/issues/1119)) ([f62c8a0](https://github.com/vibeunion/supacloud/commit/f62c8a093c41ad7fc717692ea24f611e8475a9d0))

## [0.41.0](https://github.com/vibeunion/supacloud/compare/cli-v0.40.0...cli-v0.41.0) (2026-09-03)


### Features

* **compiler,app:** add module tags and boundary governance with Nx workspace configuration ([#1110](https://github.com/vibeunion/supacloud/issues/1110)) ([dda9635](https://github.com/vibeunion/supacloud/commit/dda96355ba25a53f1b550e8e95011b1c806a2003))


### Bug Fixes

* **management-api,cli:** tolerate legacy migration wrappers in project SQL policy ([fe56e62](https://github.com/vibeunion/supacloud/commit/fe56e626c5b622dfd05868199db4536cd28c5a57))


### Miscellaneous Chores

* clean up obsolete scripts, deprecated files and tech debt ([#1109](https://github.com/vibeunion/supacloud/issues/1109)) ([3df42f7](https://github.com/vibeunion/supacloud/commit/3df42f7a3ddfb57866427c648c08fbcac699b7dc))

## [0.40.0](https://github.com/vibeunion/supacloud/compare/cli-v0.39.0...cli-v0.40.0) (2026-09-02)


### Features

* **cli:** db module_check --lite for local SupaCloud Lite projects ([#1105](https://github.com/vibeunion/supacloud/issues/1105)) ([9ca7503](https://github.com/vibeunion/supacloud/commit/9ca7503c145738e61e23fc09d1151d022951cbd4))

## [0.39.0](https://github.com/vibeunion/supacloud/compare/cli-v0.38.0...cli-v0.39.0) (2026-09-02)


### Features

* **cli:** one-command deploy for monorepos ([49ec23a](https://github.com/vibeunion/supacloud/commit/49ec23aca48b217a48d390e03e5b83710b90d013))

## [0.38.0](https://github.com/vibeunion/supacloud/compare/cli-v0.37.0...cli-v0.38.0) (2026-09-02)


### Features

* **cli:** add app framework and database governance commands ([#1087](https://github.com/vibeunion/supacloud/issues/1087)) ([108b5d7](https://github.com/vibeunion/supacloud/commit/108b5d75de404d7d943eab64d17ebf8b7bba5f63))


### Bug Fixes

* harden GoTrue upgrade runtime and CLI compatibility ([#1084](https://github.com/vibeunion/supacloud/issues/1084)) ([3ad2bac](https://github.com/vibeunion/supacloud/commit/3ad2bacad53cdff314d7120c77c9bffff067b2fe))

## [0.37.0](https://github.com/vibeunion/supacloud/compare/cli-v0.36.0...cli-v0.37.0) (2026-09-02)


### Features

* add first-class Function capability and limit profiles ([e7d19b3](https://github.com/vibeunion/supacloud/commit/e7d19b394f72136f16c1a4b68fa14b710ca46617))

## [0.36.0](https://github.com/vibeunion/supacloud/compare/cli-v0.35.1...cli-v0.36.0) (2026-09-01)


### Features

* add first-class edge function framework adapters ([#1072](https://github.com/vibeunion/supacloud/issues/1072)) ([d99f3ea](https://github.com/vibeunion/supacloud/commit/d99f3ea04b333913ad97d302cd722048ea091f44))

## [0.35.1](https://github.com/vibeunion/supacloud/compare/cli-v0.35.0...cli-v0.35.1) (2026-08-29)


### Miscellaneous Chores

* **deps:** upgrade workspace dependencies and svadmin ([#1067](https://github.com/vibeunion/supacloud/issues/1067)) ([9cd8ed6](https://github.com/vibeunion/supacloud/commit/9cd8ed6e81f11da1b26bf491ca745b5599115cc0))

## [0.35.0](https://github.com/vibeunion/supacloud/compare/cli-v0.34.2...cli-v0.35.0) (2026-08-28)


### Features

* **database:** add governance linter and RPC catalog ([#1048](https://github.com/vibeunion/supacloud/issues/1048)) ([c0d1192](https://github.com/vibeunion/supacloud/commit/c0d1192296420fb997766af1a134a227f1d205ad))

## [0.34.2](https://github.com/vibeunion/supacloud/compare/cli-v0.34.1...cli-v0.34.2) (2026-08-23)


### Miscellaneous Chores

* **runtime:** upgrade Bun to 1.4.0 ([a1e4178](https://github.com/vibeunion/supacloud/commit/a1e4178c6a02127e4b71b0976d0f34a5a7940061))

## [0.34.1](https://github.com/vibeunion/supacloud/compare/cli-v0.34.0...cli-v0.34.1) (2026-08-22)


### Documentation

* **release-control:** mark atomic manifests as proposed ([#1039](https://github.com/vibeunion/supacloud/issues/1039)) ([9ad7de1](https://github.com/vibeunion/supacloud/commit/9ad7de10c98902908873b4d7bb4d4ebee69f2574))

## [0.34.0](https://github.com/vibeunion/supacloud/compare/cli-v0.33.0...cli-v0.34.0) (2026-08-20)


### Features

* **cli:** add immutable frontend release control ([#1022](https://github.com/vibeunion/supacloud/issues/1022)) ([435ff43](https://github.com/vibeunion/supacloud/commit/435ff4316e5cd2e70f7851448c2863fad4527e66))

## [0.33.0](https://github.com/vibeunion/supacloud/compare/cli-v0.32.0...cli-v0.33.0) (2026-08-20)


### Features

* **cli:** support SupaCloud Lite commands ([92545ae](https://github.com/vibeunion/supacloud/commit/92545ae4181ae9b9e971f663c78d96b1e6ac2a46))

## [0.32.0](https://github.com/vibeunion/supacloud/compare/cli-v0.31.0...cli-v0.32.0) (2026-08-20)


### Features

* **gateway:** support SPA fallback mode for custom static routes ([#1011](https://github.com/vibeunion/supacloud/issues/1011)) ([455bf23](https://github.com/vibeunion/supacloud/commit/455bf2348442b8c7fa3d2b3c76653ed5cd1fbc83))

## [0.31.0](https://github.com/vibeunion/supacloud/compare/cli-v0.30.0...cli-v0.31.0) (2026-08-19)


### Features

* **cli:** deploy self-contained function bundle directories ([#1004](https://github.com/vibeunion/supacloud/issues/1004)) ([d942a37](https://github.com/vibeunion/supacloud/commit/d942a37f65914e83cda5b2634351bb9a6976619b))
* **cli:** migrate project OAuth signing keys ([765d1de](https://github.com/vibeunion/supacloud/commit/765d1dead3ca9816a018487a7844292a37a493cb))
* **database:** harden migration safety and schema reloads ([#1000](https://github.com/vibeunion/supacloud/issues/1000)) ([dabebf8](https://github.com/vibeunion/supacloud/commit/dabebf8fddeaebc4fa5422959f9e631df7019cc1))

## [0.30.0](https://github.com/vibeunion/supacloud/compare/cli-v0.29.0...cli-v0.30.0) (2026-08-18)


### Features

* **cli:** add release canary fixture disable replay ([4734cb9](https://github.com/vibeunion/supacloud/commit/4734cb9b276133ffb170c18b9b8c384ab3b7cf5e))


### Bug Fixes

* **cli:** match release fixture pending RPC contract ([#974](https://github.com/vibeunion/supacloud/issues/974)) ([7b25b77](https://github.com/vibeunion/supacloud/commit/7b25b7754d15aeec3e5c06ed4eba8ed80d8d14c0))

## [0.29.0](https://github.com/vibeunion/supacloud/compare/cli-v0.28.1...cli-v0.29.0) (2026-08-18)


### Features

* **cli:** replay release canary fixture receipts ([821c6ec](https://github.com/vibeunion/supacloud/commit/821c6ec43298698ac44a86d1c311ef0a3f9fbe6f))

## [0.28.1](https://github.com/vibeunion/supacloud/compare/cli-v0.28.0...cli-v0.28.1) (2026-08-18)


### Bug Fixes

* **cli:** harden auth user and login link boundaries ([#961](https://github.com/vibeunion/supacloud/issues/961)) ([7319f2f](https://github.com/vibeunion/supacloud/commit/7319f2f4afd170af30f72c4a4df52cd478e45e0a))

## [0.28.0](https://github.com/vibeunion/supacloud/compare/cli-v0.27.0...cli-v0.28.0) (2026-08-18)


### Features

* **cli:** expose controlled auth user and login link lifecycle ([4effe92](https://github.com/vibeunion/supacloud/commit/4effe9204638b4aa1db82263acdbfa25468f1006))

## [0.27.0](https://github.com/vibeunion/supacloud/compare/cli-v0.26.0...cli-v0.27.0) (2026-08-18)


### Features

* **cli:** add authoritative project endpoint projection ([9fb670b](https://github.com/vibeunion/supacloud/commit/9fb670b0391149fe6da91a69f4132b40c75c0ef2))

## [0.26.0](https://github.com/vibeunion/supacloud/compare/cli-v0.25.0...cli-v0.26.0) (2026-08-18)


### Features

* **cli:** add release canary OAuth client controls ([8c928f3](https://github.com/vibeunion/supacloud/commit/8c928f39e1e4e195296f777589ada1548cbab080))

## [0.25.0](https://github.com/vibeunion/supacloud/compare/cli-v0.24.0...cli-v0.25.0) (2026-08-18)


### Features

* **cli:** add project recovery controls ([723f3d1](https://github.com/vibeunion/supacloud/commit/723f3d16690225462d79c80b30e5e580b8142531))

## [0.24.0](https://github.com/vibeunion/supacloud/compare/cli-v0.23.0...cli-v0.24.0) (2026-08-17)


### Features

* **cli:** add verified logical backup restore ([d9dd65f](https://github.com/vibeunion/supacloud/commit/d9dd65f1381b2ced1e5f508fd326c3429feadb75))

## [0.23.0](https://github.com/vibeunion/supacloud/compare/cli-v0.22.1...cli-v0.23.0) (2026-08-17)


### Features

* **cli:** add verified release controls ([#937](https://github.com/vibeunion/supacloud/issues/937)) ([d6012c8](https://github.com/vibeunion/supacloud/commit/d6012c8d86afeea2651bfe5856c4ce121b82f9c8))

## [0.22.1](https://github.com/vibeunion/supacloud/compare/cli-v0.22.0...cli-v0.22.1) (2026-08-16)


### Miscellaneous Chores

* migrate repository references to vibeunion org ([#933](https://github.com/vibeunion/supacloud/issues/933)) ([642e14f](https://github.com/vibeunion/supacloud/commit/642e14fa6284be97ab6e964d726f9ffcf7ebf4af))

## [0.22.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.21.4...cli-v0.22.0) (2026-08-13)


### Features

* **cli:** add migration inventory action ([#824](https://github.com/zuohuadong/supacloud/issues/824)) ([d5d81b1](https://github.com/zuohuadong/supacloud/commit/d5d81b1145d4d80ac65adcd2c472785887d42686))
* **cli:** add multi-environment env profiles ([#803](https://github.com/zuohuadong/supacloud/issues/803)) ([e2b98e4](https://github.com/zuohuadong/supacloud/commit/e2b98e4ae993e5ce234eef2184ab3638c1244919))
* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))
* **cli:** expose installed package version ([#816](https://github.com/zuohuadong/supacloud/issues/816)) ([9081fda](https://github.com/zuohuadong/supacloud/commit/9081fdabd8cac373cb87d6d39226c42a20e424ea))
* **cli:** load project secrets from environment ([#806](https://github.com/zuohuadong/supacloud/issues/806)) ([f3952e0](https://github.com/zuohuadong/supacloud/commit/f3952e003cd26f87419eec69a43127095ad13908))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))
* **platform:** add durable project mutation journal ([#854](https://github.com/zuohuadong/supacloud/issues/854)) ([4dc089c](https://github.com/zuohuadong/supacloud/commit/4dc089c82ac31e7c3e33953f24552b98e2470012))
* **runtime:** attest canonical activations ([#868](https://github.com/zuohuadong/supacloud/issues/868)) ([636433e](https://github.com/zuohuadong/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))
* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **cli:** bind legacy migration identities to content ([#876](https://github.com/zuohuadong/supacloud/issues/876)) ([14a7bd0](https://github.com/zuohuadong/supacloud/commit/14a7bd03fbdc88c73fa8a6d87eb563598c972f71))
* **cli:** bind migration pushes to remote content ([#881](https://github.com/zuohuadong/supacloud/issues/881)) ([20d6fc2](https://github.com/zuohuadong/supacloud/commit/20d6fc23adb098a6f4647a96789b2e3d43f633eb))
* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **cli:** bound release mutation response reads ([#842](https://github.com/zuohuadong/supacloud/issues/842)) ([265d9f5](https://github.com/zuohuadong/supacloud/commit/265d9f5473d222dc561c3d591d683c166278cb59))
* **cli:** fail early on migration identity conflicts ([978462c](https://github.com/zuohuadong/supacloud/commit/978462c7aaf5f88719907c344a96b7b6939cb4ef))
* **cli:** harden environment secret boundaries ([#815](https://github.com/zuohuadong/supacloud/issues/815)) ([f62b21d](https://github.com/zuohuadong/supacloud/commit/f62b21daaa2d591f5d887439bededa9977db3312))
* **cli:** harden project read responses ([#861](https://github.com/zuohuadong/supacloud/issues/861)) ([923f145](https://github.com/zuohuadong/supacloud/commit/923f14587ed58b091704436abc66fc3197f5cf46))
* **cli:** keep version command standalone ([#818](https://github.com/zuohuadong/supacloud/issues/818)) ([419d212](https://github.com/zuohuadong/supacloud/commit/419d212386be2076358ad39579f1c862fe81a311))
* **cli:** order and validate migration versions ([9e07e2f](https://github.com/zuohuadong/supacloud/commit/9e07e2fa4ca9c026621fccc5d79c62b0352884d9))
* **cli:** preserve auth mutation failure contract ([#807](https://github.com/zuohuadong/supacloud/issues/807)) ([34d9e01](https://github.com/zuohuadong/supacloud/commit/34d9e01cec1314b9a76650ca1910809f464fe185))
* **cli:** preserve migration version identity ([2a11d53](https://github.com/zuohuadong/supacloud/commit/2a11d5355c43badb7839dcb5e4011aea8703624f))
* **cli:** probe application profiles through data API ([#855](https://github.com/zuohuadong/supacloud/issues/855)) ([c25ff09](https://github.com/zuohuadong/supacloud/commit/c25ff097344ff10b3adaf73b5b941e9642bed9bf))
* **cli:** read legacy scheduled function metadata ([#870](https://github.com/zuohuadong/supacloud/issues/870)) ([9e32501](https://github.com/zuohuadong/supacloud/commit/9e32501f75b59bab2d39eaaa30ea2a3f25b79aec))
* **cli:** recognize direct-apply migration markers ([#530](https://github.com/zuohuadong/supacloud/issues/530)) ([33f433d](https://github.com/zuohuadong/supacloud/commit/33f433d5e4e1d132dd50a8b1d312f0485119bee0))
* **cli:** recognize historical migration hash markers ([a9d55ff](https://github.com/zuohuadong/supacloud/commit/a9d55ff8cce32d475ba4e270ae1c6acaf1929737))
* **cli:** recognize historical migration hash markers ([b372e25](https://github.com/zuohuadong/supacloud/commit/b372e25073bc2ae54578365b524784e41610a010))
* **cli:** redact database mutation failures ([#883](https://github.com/zuohuadong/supacloud/issues/883)) ([8193fe3](https://github.com/zuohuadong/supacloud/commit/8193fe3d42613d55c3df56df7360614d6fe53999))
* **cli:** require atomic function policy receipts ([#797](https://github.com/zuohuadong/supacloud/issues/797)) ([a8c5c52](https://github.com/zuohuadong/supacloud/commit/a8c5c52e63224d5fa8c7fe4a8914c3432358236c))
* **cli:** skip explicit baseline migration markers ([7254552](https://github.com/zuohuadong/supacloud/commit/725455278446582663750097dd870609b36f56c1))
* **cli:** skip explicit baseline migration markers ([756f7ec](https://github.com/zuohuadong/supacloud/commit/756f7ec20702905fe874b93f411e1bb69e6e3a30))
* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))
* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* **management:** disable external mutation reconciliation ([#864](https://github.com/zuohuadong/supacloud/issues/864)) ([c8a2ad1](https://github.com/zuohuadong/supacloud/commit/c8a2ad1de949d7b8b9caf5074e42212a4942f866))
* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))
* **platform:** harden durable project mutations ([#863](https://github.com/zuohuadong/supacloud/issues/863)) ([b59867c](https://github.com/zuohuadong/supacloud/commit/b59867c249fa8c25756149c7cb06c06f15217abf))


### Miscellaneous Chores

* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([fac53ca](https://github.com/zuohuadong/supacloud/commit/fac53ca02906676502cded4620b47a05465a7c5d))
* release main ([00bf23d](https://github.com/zuohuadong/supacloud/commit/00bf23d2c371b4ba4ddb31f20bb289c769848e06))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([975702e](https://github.com/zuohuadong/supacloud/commit/975702e1a8e2c99fc242692a0027645912355c96))
* release main ([2b9f9c6](https://github.com/zuohuadong/supacloud/commit/2b9f9c6c82f1ff31b838f56a51d78f8924d4b627))
* release main ([84f6bc4](https://github.com/zuohuadong/supacloud/commit/84f6bc41795c4602b86a2552ca47c74a0d9337b9))
* release main ([256ce28](https://github.com/zuohuadong/supacloud/commit/256ce289a17fc2187b4bca7080d619d6e7512eda))
* release main ([5833a36](https://github.com/zuohuadong/supacloud/commit/5833a36b277b5fa5e26482d39c14bd7bb5d2d4f6))
* release main ([1c87f14](https://github.com/zuohuadong/supacloud/commit/1c87f14afda9f662cbbe9cee82eb515bd1462b81))
* release main ([#521](https://github.com/zuohuadong/supacloud/issues/521)) ([1230bf3](https://github.com/zuohuadong/supacloud/commit/1230bf3a6d1db6885c67da140d4ef318ec8cdec3))
* release main ([#617](https://github.com/zuohuadong/supacloud/issues/617)) ([45e6527](https://github.com/zuohuadong/supacloud/commit/45e6527d49329903237a6298bfefce27ed1466d4))
* release main ([#629](https://github.com/zuohuadong/supacloud/issues/629)) ([c58c4a4](https://github.com/zuohuadong/supacloud/commit/c58c4a41a1c6719a5e17a0f2c8f7ce2cff9951af))
* release main ([#641](https://github.com/zuohuadong/supacloud/issues/641)) ([80c6b6b](https://github.com/zuohuadong/supacloud/commit/80c6b6be2ac968869c52b180e6c9fdc8a8b816bf))
* release main ([#746](https://github.com/zuohuadong/supacloud/issues/746)) ([216dd76](https://github.com/zuohuadong/supacloud/commit/216dd76ea36c521ebad31356ba0924be5626a924))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#801](https://github.com/zuohuadong/supacloud/issues/801)) ([d88ef58](https://github.com/zuohuadong/supacloud/commit/d88ef587c283b40e7290fbbb47e3495fdd1c16c0))
* release main ([#814](https://github.com/zuohuadong/supacloud/issues/814)) ([5e99377](https://github.com/zuohuadong/supacloud/commit/5e99377cc1cb8fa2e48565c2fc551d03131914b0))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* release main ([#841](https://github.com/zuohuadong/supacloud/issues/841)) ([83a0367](https://github.com/zuohuadong/supacloud/commit/83a03676f5d2334523c8c52d646e875467256b10))
* release main ([#858](https://github.com/zuohuadong/supacloud/issues/858)) ([7cd1d59](https://github.com/zuohuadong/supacloud/commit/7cd1d59a743a01d385020cdbec6b6af41534a276))
* release main ([#862](https://github.com/zuohuadong/supacloud/issues/862)) ([8b745af](https://github.com/zuohuadong/supacloud/commit/8b745af77c4d36d49bec57e4b13f57cf65e6a795))
* release main ([#865](https://github.com/zuohuadong/supacloud/issues/865)) ([78ef6b1](https://github.com/zuohuadong/supacloud/commit/78ef6b1a13c5582cb91ed81d2c4d4ff658342bb9))
* release main ([#867](https://github.com/zuohuadong/supacloud/issues/867)) ([42ea8f3](https://github.com/zuohuadong/supacloud/commit/42ea8f3d3ee33197abb5b2e931f0ea299006c7e6))
* release main ([#872](https://github.com/zuohuadong/supacloud/issues/872)) ([65a97e0](https://github.com/zuohuadong/supacloud/commit/65a97e03e23b64c81894c3fa8d5ba6f701007a79))
* release main ([#877](https://github.com/zuohuadong/supacloud/issues/877)) ([362efa0](https://github.com/zuohuadong/supacloud/commit/362efa060559231f55ca78672ee06cb32afd1611))
* release main ([#882](https://github.com/zuohuadong/supacloud/issues/882)) ([85d7e8e](https://github.com/zuohuadong/supacloud/commit/85d7e8e070e0d6aad75ad17c0ab859dda47bcc81))
* release main ([#888](https://github.com/zuohuadong/supacloud/issues/888)) ([00c5417](https://github.com/zuohuadong/supacloud/commit/00c5417a8b3d95931299ad4ec94fffc201329cac))

## [0.21.4](https://github.com/zuohuadong/supacloud/compare/cli-v0.21.3...cli-v0.21.4) (2026-08-12)


### Bug Fixes

* **cli:** redact database mutation failures ([#883](https://github.com/zuohuadong/supacloud/issues/883)) ([8193fe3](https://github.com/zuohuadong/supacloud/commit/8193fe3d42613d55c3df56df7360614d6fe53999))

## [0.21.3](https://github.com/zuohuadong/supacloud/compare/cli-v0.21.2...cli-v0.21.3) (2026-08-12)


### Bug Fixes

* **cli:** bind migration pushes to remote content ([#881](https://github.com/zuohuadong/supacloud/issues/881)) ([20d6fc2](https://github.com/zuohuadong/supacloud/commit/20d6fc23adb098a6f4647a96789b2e3d43f633eb))

## [0.21.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.21.1...cli-v0.21.2) (2026-08-12)


### Bug Fixes

* **cli:** bind legacy migration identities to content ([#876](https://github.com/zuohuadong/supacloud/issues/876)) ([14a7bd0](https://github.com/zuohuadong/supacloud/commit/14a7bd03fbdc88c73fa8a6d87eb563598c972f71))

## [0.21.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.21.0...cli-v0.21.1) (2026-08-12)


### Bug Fixes

* **cli:** read legacy scheduled function metadata ([#870](https://github.com/zuohuadong/supacloud/issues/870)) ([9e32501](https://github.com/zuohuadong/supacloud/commit/9e32501f75b59bab2d39eaaa30ea2a3f25b79aec))

## [0.21.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.20.0...cli-v0.21.0) (2026-08-12)


### Features

* **runtime:** attest canonical activations ([#868](https://github.com/zuohuadong/supacloud/issues/868)) ([636433e](https://github.com/zuohuadong/supacloud/commit/636433e1dbaaac04ae8d842d858b647a1667b0ce))

## [0.20.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.19.1...cli-v0.20.0) (2026-08-12)


### Features

* **cli:** add migration inventory action ([#824](https://github.com/zuohuadong/supacloud/issues/824)) ([d5d81b1](https://github.com/zuohuadong/supacloud/commit/d5d81b1145d4d80ac65adcd2c472785887d42686))
* **cli:** add multi-environment env profiles ([#803](https://github.com/zuohuadong/supacloud/issues/803)) ([e2b98e4](https://github.com/zuohuadong/supacloud/commit/e2b98e4ae993e5ce234eef2184ab3638c1244919))
* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))
* **cli:** expose installed package version ([#816](https://github.com/zuohuadong/supacloud/issues/816)) ([9081fda](https://github.com/zuohuadong/supacloud/commit/9081fdabd8cac373cb87d6d39226c42a20e424ea))
* **cli:** load project secrets from environment ([#806](https://github.com/zuohuadong/supacloud/issues/806)) ([f3952e0](https://github.com/zuohuadong/supacloud/commit/f3952e003cd26f87419eec69a43127095ad13908))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))
* **platform:** add durable project mutation journal ([#854](https://github.com/zuohuadong/supacloud/issues/854)) ([4dc089c](https://github.com/zuohuadong/supacloud/commit/4dc089c82ac31e7c3e33953f24552b98e2470012))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))
* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **cli:** bound release mutation response reads ([#842](https://github.com/zuohuadong/supacloud/issues/842)) ([265d9f5](https://github.com/zuohuadong/supacloud/commit/265d9f5473d222dc561c3d591d683c166278cb59))
* **cli:** fail early on migration identity conflicts ([978462c](https://github.com/zuohuadong/supacloud/commit/978462c7aaf5f88719907c344a96b7b6939cb4ef))
* **cli:** harden environment secret boundaries ([#815](https://github.com/zuohuadong/supacloud/issues/815)) ([f62b21d](https://github.com/zuohuadong/supacloud/commit/f62b21daaa2d591f5d887439bededa9977db3312))
* **cli:** harden project read responses ([#861](https://github.com/zuohuadong/supacloud/issues/861)) ([923f145](https://github.com/zuohuadong/supacloud/commit/923f14587ed58b091704436abc66fc3197f5cf46))
* **cli:** keep version command standalone ([#818](https://github.com/zuohuadong/supacloud/issues/818)) ([419d212](https://github.com/zuohuadong/supacloud/commit/419d212386be2076358ad39579f1c862fe81a311))
* **cli:** order and validate migration versions ([9e07e2f](https://github.com/zuohuadong/supacloud/commit/9e07e2fa4ca9c026621fccc5d79c62b0352884d9))
* **cli:** preserve auth mutation failure contract ([#807](https://github.com/zuohuadong/supacloud/issues/807)) ([34d9e01](https://github.com/zuohuadong/supacloud/commit/34d9e01cec1314b9a76650ca1910809f464fe185))
* **cli:** preserve migration version identity ([2a11d53](https://github.com/zuohuadong/supacloud/commit/2a11d5355c43badb7839dcb5e4011aea8703624f))
* **cli:** probe application profiles through data API ([#855](https://github.com/zuohuadong/supacloud/issues/855)) ([c25ff09](https://github.com/zuohuadong/supacloud/commit/c25ff097344ff10b3adaf73b5b941e9642bed9bf))
* **cli:** recognize direct-apply migration markers ([#530](https://github.com/zuohuadong/supacloud/issues/530)) ([33f433d](https://github.com/zuohuadong/supacloud/commit/33f433d5e4e1d132dd50a8b1d312f0485119bee0))
* **cli:** recognize historical migration hash markers ([a9d55ff](https://github.com/zuohuadong/supacloud/commit/a9d55ff8cce32d475ba4e270ae1c6acaf1929737))
* **cli:** recognize historical migration hash markers ([b372e25](https://github.com/zuohuadong/supacloud/commit/b372e25073bc2ae54578365b524784e41610a010))
* **cli:** require atomic function policy receipts ([#797](https://github.com/zuohuadong/supacloud/issues/797)) ([a8c5c52](https://github.com/zuohuadong/supacloud/commit/a8c5c52e63224d5fa8c7fe4a8914c3432358236c))
* **cli:** skip explicit baseline migration markers ([7254552](https://github.com/zuohuadong/supacloud/commit/725455278446582663750097dd870609b36f56c1))
* **cli:** skip explicit baseline migration markers ([756f7ec](https://github.com/zuohuadong/supacloud/commit/756f7ec20702905fe874b93f411e1bb69e6e3a30))
* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))
* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* **management:** disable external mutation reconciliation ([#864](https://github.com/zuohuadong/supacloud/issues/864)) ([c8a2ad1](https://github.com/zuohuadong/supacloud/commit/c8a2ad1de949d7b8b9caf5074e42212a4942f866))
* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))
* **platform:** harden durable project mutations ([#863](https://github.com/zuohuadong/supacloud/issues/863)) ([b59867c](https://github.com/zuohuadong/supacloud/commit/b59867c249fa8c25756149c7cb06c06f15217abf))


### Miscellaneous Chores

* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([fac53ca](https://github.com/zuohuadong/supacloud/commit/fac53ca02906676502cded4620b47a05465a7c5d))
* release main ([00bf23d](https://github.com/zuohuadong/supacloud/commit/00bf23d2c371b4ba4ddb31f20bb289c769848e06))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([975702e](https://github.com/zuohuadong/supacloud/commit/975702e1a8e2c99fc242692a0027645912355c96))
* release main ([2b9f9c6](https://github.com/zuohuadong/supacloud/commit/2b9f9c6c82f1ff31b838f56a51d78f8924d4b627))
* release main ([84f6bc4](https://github.com/zuohuadong/supacloud/commit/84f6bc41795c4602b86a2552ca47c74a0d9337b9))
* release main ([256ce28](https://github.com/zuohuadong/supacloud/commit/256ce289a17fc2187b4bca7080d619d6e7512eda))
* release main ([5833a36](https://github.com/zuohuadong/supacloud/commit/5833a36b277b5fa5e26482d39c14bd7bb5d2d4f6))
* release main ([1c87f14](https://github.com/zuohuadong/supacloud/commit/1c87f14afda9f662cbbe9cee82eb515bd1462b81))
* release main ([#521](https://github.com/zuohuadong/supacloud/issues/521)) ([1230bf3](https://github.com/zuohuadong/supacloud/commit/1230bf3a6d1db6885c67da140d4ef318ec8cdec3))
* release main ([#617](https://github.com/zuohuadong/supacloud/issues/617)) ([45e6527](https://github.com/zuohuadong/supacloud/commit/45e6527d49329903237a6298bfefce27ed1466d4))
* release main ([#629](https://github.com/zuohuadong/supacloud/issues/629)) ([c58c4a4](https://github.com/zuohuadong/supacloud/commit/c58c4a41a1c6719a5e17a0f2c8f7ce2cff9951af))
* release main ([#641](https://github.com/zuohuadong/supacloud/issues/641)) ([80c6b6b](https://github.com/zuohuadong/supacloud/commit/80c6b6be2ac968869c52b180e6c9fdc8a8b816bf))
* release main ([#746](https://github.com/zuohuadong/supacloud/issues/746)) ([216dd76](https://github.com/zuohuadong/supacloud/commit/216dd76ea36c521ebad31356ba0924be5626a924))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#801](https://github.com/zuohuadong/supacloud/issues/801)) ([d88ef58](https://github.com/zuohuadong/supacloud/commit/d88ef587c283b40e7290fbbb47e3495fdd1c16c0))
* release main ([#814](https://github.com/zuohuadong/supacloud/issues/814)) ([5e99377](https://github.com/zuohuadong/supacloud/commit/5e99377cc1cb8fa2e48565c2fc551d03131914b0))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))
* release main ([#841](https://github.com/zuohuadong/supacloud/issues/841)) ([83a0367](https://github.com/zuohuadong/supacloud/commit/83a03676f5d2334523c8c52d646e875467256b10))
* release main ([#858](https://github.com/zuohuadong/supacloud/issues/858)) ([7cd1d59](https://github.com/zuohuadong/supacloud/commit/7cd1d59a743a01d385020cdbec6b6af41534a276))
* release main ([#862](https://github.com/zuohuadong/supacloud/issues/862)) ([8b745af](https://github.com/zuohuadong/supacloud/commit/8b745af77c4d36d49bec57e4b13f57cf65e6a795))

## [0.19.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.19.0...cli-v0.19.1) (2026-08-12)


### Bug Fixes

* **cli:** harden project read responses ([#861](https://github.com/zuohuadong/supacloud/issues/861)) ([923f145](https://github.com/zuohuadong/supacloud/commit/923f14587ed58b091704436abc66fc3197f5cf46))
* **platform:** harden durable project mutations ([#863](https://github.com/zuohuadong/supacloud/issues/863)) ([b59867c](https://github.com/zuohuadong/supacloud/commit/b59867c249fa8c25756149c7cb06c06f15217abf))

## [0.19.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.18.0...cli-v0.19.0) (2026-08-11)


### Features

* **platform:** add durable project mutation journal ([#854](https://github.com/zuohuadong/supacloud/issues/854)) ([4dc089c](https://github.com/zuohuadong/supacloud/commit/4dc089c82ac31e7c3e33953f24552b98e2470012))


### Bug Fixes

* **cli:** probe application profiles through data API ([#855](https://github.com/zuohuadong/supacloud/issues/855)) ([c25ff09](https://github.com/zuohuadong/supacloud/commit/c25ff097344ff10b3adaf73b5b941e9642bed9bf))

## [0.18.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.17.1...cli-v0.18.0) (2026-08-11)


### Features

* **cli:** add migration inventory action ([#824](https://github.com/zuohuadong/supacloud/issues/824)) ([d5d81b1](https://github.com/zuohuadong/supacloud/commit/d5d81b1145d4d80ac65adcd2c472785887d42686))
* **cli:** add multi-environment env profiles ([#803](https://github.com/zuohuadong/supacloud/issues/803)) ([e2b98e4](https://github.com/zuohuadong/supacloud/commit/e2b98e4ae993e5ce234eef2184ab3638c1244919))
* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))
* **cli:** expose installed package version ([#816](https://github.com/zuohuadong/supacloud/issues/816)) ([9081fda](https://github.com/zuohuadong/supacloud/commit/9081fdabd8cac373cb87d6d39226c42a20e424ea))
* **cli:** load project secrets from environment ([#806](https://github.com/zuohuadong/supacloud/issues/806)) ([f3952e0](https://github.com/zuohuadong/supacloud/commit/f3952e003cd26f87419eec69a43127095ad13908))
* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))
* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))
* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **cli:** bound release mutation response reads ([#842](https://github.com/zuohuadong/supacloud/issues/842)) ([265d9f5](https://github.com/zuohuadong/supacloud/commit/265d9f5473d222dc561c3d591d683c166278cb59))
* **cli:** fail early on migration identity conflicts ([978462c](https://github.com/zuohuadong/supacloud/commit/978462c7aaf5f88719907c344a96b7b6939cb4ef))
* **cli:** harden environment secret boundaries ([#815](https://github.com/zuohuadong/supacloud/issues/815)) ([f62b21d](https://github.com/zuohuadong/supacloud/commit/f62b21daaa2d591f5d887439bededa9977db3312))
* **cli:** keep version command standalone ([#818](https://github.com/zuohuadong/supacloud/issues/818)) ([419d212](https://github.com/zuohuadong/supacloud/commit/419d212386be2076358ad39579f1c862fe81a311))
* **cli:** order and validate migration versions ([9e07e2f](https://github.com/zuohuadong/supacloud/commit/9e07e2fa4ca9c026621fccc5d79c62b0352884d9))
* **cli:** preserve auth mutation failure contract ([#807](https://github.com/zuohuadong/supacloud/issues/807)) ([34d9e01](https://github.com/zuohuadong/supacloud/commit/34d9e01cec1314b9a76650ca1910809f464fe185))
* **cli:** preserve migration version identity ([2a11d53](https://github.com/zuohuadong/supacloud/commit/2a11d5355c43badb7839dcb5e4011aea8703624f))
* **cli:** recognize direct-apply migration markers ([#530](https://github.com/zuohuadong/supacloud/issues/530)) ([33f433d](https://github.com/zuohuadong/supacloud/commit/33f433d5e4e1d132dd50a8b1d312f0485119bee0))
* **cli:** recognize historical migration hash markers ([a9d55ff](https://github.com/zuohuadong/supacloud/commit/a9d55ff8cce32d475ba4e270ae1c6acaf1929737))
* **cli:** recognize historical migration hash markers ([b372e25](https://github.com/zuohuadong/supacloud/commit/b372e25073bc2ae54578365b524784e41610a010))
* **cli:** require atomic function policy receipts ([#797](https://github.com/zuohuadong/supacloud/issues/797)) ([a8c5c52](https://github.com/zuohuadong/supacloud/commit/a8c5c52e63224d5fa8c7fe4a8914c3432358236c))
* **cli:** skip explicit baseline migration markers ([7254552](https://github.com/zuohuadong/supacloud/commit/725455278446582663750097dd870609b36f56c1))
* **cli:** skip explicit baseline migration markers ([756f7ec](https://github.com/zuohuadong/supacloud/commit/756f7ec20702905fe874b93f411e1bb69e6e3a30))
* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))
* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))
* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))
* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))


### Miscellaneous Chores

* release main ([48db1e2](https://github.com/zuohuadong/supacloud/commit/48db1e2df3cffe2fa70b730dff957bc2539d6617))
* release main ([fac53ca](https://github.com/zuohuadong/supacloud/commit/fac53ca02906676502cded4620b47a05465a7c5d))
* release main ([00bf23d](https://github.com/zuohuadong/supacloud/commit/00bf23d2c371b4ba4ddb31f20bb289c769848e06))
* release main ([4030977](https://github.com/zuohuadong/supacloud/commit/4030977d61182b07e36755e367575859c475b862))
* release main ([7509029](https://github.com/zuohuadong/supacloud/commit/7509029e27b3656885c1dccf55ed2f990f4b8e95))
* release main ([975702e](https://github.com/zuohuadong/supacloud/commit/975702e1a8e2c99fc242692a0027645912355c96))
* release main ([2b9f9c6](https://github.com/zuohuadong/supacloud/commit/2b9f9c6c82f1ff31b838f56a51d78f8924d4b627))
* release main ([84f6bc4](https://github.com/zuohuadong/supacloud/commit/84f6bc41795c4602b86a2552ca47c74a0d9337b9))
* release main ([256ce28](https://github.com/zuohuadong/supacloud/commit/256ce289a17fc2187b4bca7080d619d6e7512eda))
* release main ([5833a36](https://github.com/zuohuadong/supacloud/commit/5833a36b277b5fa5e26482d39c14bd7bb5d2d4f6))
* release main ([1c87f14](https://github.com/zuohuadong/supacloud/commit/1c87f14afda9f662cbbe9cee82eb515bd1462b81))
* release main ([77e93ee](https://github.com/zuohuadong/supacloud/commit/77e93eef13a85052561c1858322d8f5eb1365091))
* release main ([4cedd82](https://github.com/zuohuadong/supacloud/commit/4cedd827eeb6ad003875f6cfac786e727dde2003))
* release main ([0bd41fc](https://github.com/zuohuadong/supacloud/commit/0bd41fc27495e5e61f00bd1136c8f3a4176dfac2))
* release main ([#521](https://github.com/zuohuadong/supacloud/issues/521)) ([1230bf3](https://github.com/zuohuadong/supacloud/commit/1230bf3a6d1db6885c67da140d4ef318ec8cdec3))
* release main ([#617](https://github.com/zuohuadong/supacloud/issues/617)) ([45e6527](https://github.com/zuohuadong/supacloud/commit/45e6527d49329903237a6298bfefce27ed1466d4))
* release main ([#629](https://github.com/zuohuadong/supacloud/issues/629)) ([c58c4a4](https://github.com/zuohuadong/supacloud/commit/c58c4a41a1c6719a5e17a0f2c8f7ce2cff9951af))
* release main ([#641](https://github.com/zuohuadong/supacloud/issues/641)) ([80c6b6b](https://github.com/zuohuadong/supacloud/commit/80c6b6be2ac968869c52b180e6c9fdc8a8b816bf))
* release main ([#746](https://github.com/zuohuadong/supacloud/issues/746)) ([216dd76](https://github.com/zuohuadong/supacloud/commit/216dd76ea36c521ebad31356ba0924be5626a924))
* release main ([#796](https://github.com/zuohuadong/supacloud/issues/796)) ([f336cc1](https://github.com/zuohuadong/supacloud/commit/f336cc1443a4159b242ed754a8410e0403c2f132))
* release main ([#801](https://github.com/zuohuadong/supacloud/issues/801)) ([d88ef58](https://github.com/zuohuadong/supacloud/commit/d88ef587c283b40e7290fbbb47e3495fdd1c16c0))
* release main ([#814](https://github.com/zuohuadong/supacloud/issues/814)) ([5e99377](https://github.com/zuohuadong/supacloud/commit/5e99377cc1cb8fa2e48565c2fc551d03131914b0))
* release main ([#823](https://github.com/zuohuadong/supacloud/issues/823)) ([80fd010](https://github.com/zuohuadong/supacloud/commit/80fd01015ff3008c4ccd83d4d8b8efd125cda48c))
* release main ([#835](https://github.com/zuohuadong/supacloud/issues/835)) ([4d8348a](https://github.com/zuohuadong/supacloud/commit/4d8348a6bfc4779edfc6c2a7eec60bc4e0383ddb))

## [0.17.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.17.0...cli-v0.17.1) (2026-08-11)


### Bug Fixes

* **functions:** support legacy v0 CAS and readback ([5ee1b8b](https://github.com/zuohuadong/supacloud/commit/5ee1b8b5ec5f7177839cb22d497156e93bca589a))

## [0.17.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.16.0...cli-v0.17.0) (2026-08-11)


### Features

* **cli:** add scheduled function revision CAS ([eaa84f3](https://github.com/zuohuadong/supacloud/commit/eaa84f3f66bebc707a75eecad6e66870989ec398))
* **functions:** add active version concurrency control ([7a7e8b9](https://github.com/zuohuadong/supacloud/commit/7a7e8b95cb1e4001765f40302cb5ddbb7b6db372))
* **functions:** deploy exact prebuilt artifacts ([bd3ccf8](https://github.com/zuohuadong/supacloud/commit/bd3ccf853397fd5768a6d54d3885ad8b97c2c403))
* **storage:** add bucket revision CAS ([15f18b0](https://github.com/zuohuadong/supacloud/commit/15f18b08b763b319ebd09efcc7af45deee269044))


### Bug Fixes

* **cli:** fail early on migration identity conflicts ([978462c](https://github.com/zuohuadong/supacloud/commit/978462c7aaf5f88719907c344a96b7b6939cb4ef))

## [0.16.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.15.0...cli-v0.16.0) (2026-08-11)


### Features

* **cli:** add migration inventory action ([#824](https://github.com/zuohuadong/supacloud/issues/824)) ([d5d81b1](https://github.com/zuohuadong/supacloud/commit/d5d81b1145d4d80ac65adcd2c472785887d42686))
* **cli:** add storage bucket lifecycle ([#822](https://github.com/zuohuadong/supacloud/issues/822)) ([e4c9b4c](https://github.com/zuohuadong/supacloud/commit/e4c9b4c8998a1149a527d38c277bf3d77f0f7572))

## [0.15.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.6...cli-v0.15.0) (2026-08-11)


### Features

* **cli:** add multi-environment env profiles ([#803](https://github.com/zuohuadong/supacloud/issues/803)) ([e2b98e4](https://github.com/zuohuadong/supacloud/commit/e2b98e4ae993e5ce234eef2184ab3638c1244919))
* **cli:** expose installed package version ([#816](https://github.com/zuohuadong/supacloud/issues/816)) ([9081fda](https://github.com/zuohuadong/supacloud/commit/9081fdabd8cac373cb87d6d39226c42a20e424ea))
* **cli:** load project secrets from environment ([#806](https://github.com/zuohuadong/supacloud/issues/806)) ([f3952e0](https://github.com/zuohuadong/supacloud/commit/f3952e003cd26f87419eec69a43127095ad13908))


### Bug Fixes

* **cli:** block release writes in read-only mode ([d49aa43](https://github.com/zuohuadong/supacloud/commit/d49aa4388011dafb0e143d54536bbc643040cfea))
* **cli:** harden environment secret boundaries ([#815](https://github.com/zuohuadong/supacloud/issues/815)) ([f62b21d](https://github.com/zuohuadong/supacloud/commit/f62b21daaa2d591f5d887439bededa9977db3312))
* **cli:** keep version command standalone ([#818](https://github.com/zuohuadong/supacloud/issues/818)) ([419d212](https://github.com/zuohuadong/supacloud/commit/419d212386be2076358ad39579f1c862fe81a311))
* **cli:** preserve auth mutation failure contract ([#807](https://github.com/zuohuadong/supacloud/issues/807)) ([34d9e01](https://github.com/zuohuadong/supacloud/commit/34d9e01cec1314b9a76650ca1910809f464fe185))

## [0.14.6](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.5...cli-v0.14.6) (2026-08-10)


### Bug Fixes

* **admin:** support project create domain flags ([#800](https://github.com/zuohuadong/supacloud/issues/800)) ([c47e19c](https://github.com/zuohuadong/supacloud/commit/c47e19c88e1efcaa9864e1902f47a24be22c92ee))

## [0.14.5](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.4...cli-v0.14.5) (2026-08-10)


### Bug Fixes

* **cli:** require atomic function policy receipts ([#797](https://github.com/zuohuadong/supacloud/issues/797)) ([a8c5c52](https://github.com/zuohuadong/supacloud/commit/a8c5c52e63224d5fa8c7fe4a8914c3432358236c))

## [0.14.4](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.3...cli-v0.14.4) (2026-08-10)


### Bug Fixes

* **edge-functions:** align CLI bundles with runtime policy ([#745](https://github.com/zuohuadong/supacloud/issues/745)) ([1ee2f94](https://github.com/zuohuadong/supacloud/commit/1ee2f94752efb0855a1528bd0049c733ae4cc6e5))

## [0.14.3](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.2...cli-v0.14.3) (2026-08-04)


### Bug Fixes

* **functions:** activate code and jwt policy atomically ([447bbf5](https://github.com/zuohuadong/supacloud/commit/447bbf5e1f44651bfb790e54af502a7536b4a52c))
* **functions:** activate code and JWT policy atomically ([c6c5fa9](https://github.com/zuohuadong/supacloud/commit/c6c5fa95aeea7dd09a53de196a98a540622a6d59))

## [0.14.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.1...cli-v0.14.2) (2026-08-02)


### Bug Fixes

* address release-blocking review findings ([0154fdb](https://github.com/zuohuadong/supacloud/commit/0154fdbab758c9d9c6a80fb877b15848a5ace5df))

## [0.14.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.14.0...cli-v0.14.1) (2026-07-29)


### Bug Fixes

* baseline migrations through authorized ledger API ([5cb9518](https://github.com/zuohuadong/supacloud/commit/5cb9518b9eccce5501acd79c65784a0f9ca879d4))
* **platform:** baseline migrations through authorized ledger route ([d494cca](https://github.com/zuohuadong/supacloud/commit/d494cca0d80573ff904d37a08ed72e11f10bb46b))

## [0.14.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.13.0...cli-v0.14.0) (2026-07-29)


### Features

* **gateway:** add managed functions upstream ([a3f8f74](https://github.com/zuohuadong/supacloud/commit/a3f8f744dc4056d50eb70826b298e0e90a861408))

## [0.13.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.12.4...cli-v0.13.0) (2026-07-28)


### Features

* extend Supabase-compatible platform capabilities ([adef019](https://github.com/zuohuadong/supacloud/commit/adef019261f82f123043ab4c7a047e6ad6956e56))

## [0.12.4](https://github.com/zuohuadong/supacloud/compare/cli-v0.12.3...cli-v0.12.4) (2026-07-22)


### Bug Fixes

* **cli:** recognize direct-apply migration markers ([#530](https://github.com/zuohuadong/supacloud/issues/530)) ([33f433d](https://github.com/zuohuadong/supacloud/commit/33f433d5e4e1d132dd50a8b1d312f0485119bee0))

## [0.12.3](https://github.com/zuohuadong/supacloud/compare/cli-v0.12.2...cli-v0.12.3) (2026-07-22)


### Bug Fixes

* **cli:** recognize historical migration hash markers ([a9d55ff](https://github.com/zuohuadong/supacloud/commit/a9d55ff8cce32d475ba4e270ae1c6acaf1929737))
* **cli:** recognize historical migration hash markers ([b372e25](https://github.com/zuohuadong/supacloud/commit/b372e25073bc2ae54578365b524784e41610a010))

## [0.12.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.12.1...cli-v0.12.2) (2026-07-22)


### Bug Fixes

* **cli:** order and validate migration versions ([9e07e2f](https://github.com/zuohuadong/supacloud/commit/9e07e2fa4ca9c026621fccc5d79c62b0352884d9))
* **cli:** preserve migration version identity ([2a11d53](https://github.com/zuohuadong/supacloud/commit/2a11d5355c43badb7839dcb5e4011aea8703624f))
* **cli:** skip explicit baseline migration markers ([7254552](https://github.com/zuohuadong/supacloud/commit/725455278446582663750097dd870609b36f56c1))
* **cli:** skip explicit baseline migration markers ([756f7ec](https://github.com/zuohuadong/supacloud/commit/756f7ec20702905fe874b93f411e1bb69e6e3a30))

## [0.12.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.12.0...cli-v0.12.1) (2026-07-22)


### Bug Fixes

* **migrations:** preserve transactional migration compatibility ([#520](https://github.com/zuohuadong/supacloud/issues/520)) ([360b6cb](https://github.com/zuohuadong/supacloud/commit/360b6cb2222e094dc8539a953503c2d03f4154a5))

## [0.12.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.11.0...cli-v0.12.0) (2026-07-19)


### Features

* complete safe database promotion workflow ([6763d10](https://github.com/zuohuadong/supacloud/commit/6763d10eb4e6b715259a1e445c5921dc276d6dfd))
* improve frontend hosting and console experience ([dc8422c](https://github.com/zuohuadong/supacloud/commit/dc8422c1c15be3c01b73ddb90d12b835c674880f))

## [0.11.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.10.0...cli-v0.11.0) (2026-07-18)


### Features

* **cli:** restore adoption tooling and AI skill ([f562cf0](https://github.com/zuohuadong/supacloud/commit/f562cf0c55003c26ede796ffa060e7014392691c))

## [0.10.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.9.2...cli-v0.10.0) (2026-07-17)


### Features

* **gateway:** support protocol-scoped redirects ([62d02b7](https://github.com/zuohuadong/supacloud/commit/62d02b7eea7eb182462db7a36a3424f379923d87))
* **gateway:** support protocol-scoped redirects ([8a81652](https://github.com/zuohuadong/supacloud/commit/8a81652d463fea3b5265b44de0e74970c4604e27))


### Bug Fixes

* **gateway:** harden redirect route updates ([278c177](https://github.com/zuohuadong/supacloud/commit/278c1776742ed4530bdab0c8c234b2e59cea34b6))

## [0.9.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.9.1...cli-v0.9.2) (2026-07-15)


### Bug Fixes

* **management-api:** support Pigsty 4.4 production compatibility ([d8f6959](https://github.com/zuohuadong/supacloud/commit/d8f6959623e6f09e0e665e3353d56fd7fdbab6de))

## [0.9.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.9.0...cli-v0.9.1) (2026-07-11)


### Miscellaneous Chores

* **deps-dev:** bump typescript from 6.0.3 to 7.0.2 in /packages/cli ([#416](https://github.com/zuohuadong/supacloud/issues/416)) ([46065d1](https://github.com/zuohuadong/supacloud/commit/46065d178735719b480621608ff755a385f4ebdc))

## [0.9.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.8.0...cli-v0.9.0) (2026-07-11)


### Features

* security hardening, idempotent install, and CI reliability fixes ([eb15db0](https://github.com/zuohuadong/supacloud/commit/eb15db0e58b8b2a2d19e4e99d92360a33da116a4))

## [0.8.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.7.0...cli-v0.8.0) (2026-06-28)


### Features

* **supacloud:** add unified entrypoint package ([3364a9d](https://github.com/zuohuadong/supacloud/commit/3364a9de44fad1ae9ddb3959f5416995e94dcf74))

## [0.7.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.6.2...cli-v0.7.0) (2026-06-23)


### Features

* **cli:** add gateway/caddy config tools to cli and admin ([4f5df4f](https://github.com/zuohuadong/supacloud/commit/4f5df4f2ea3f3aca94f95fe47ebc72bc9821e20f))

## [0.6.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.6.1...cli-v0.6.2) (2026-06-03)


### Miscellaneous Chores

* upgrade all dependencies to latest minor ([e9719d9](https://github.com/zuohuadong/supacloud/commit/e9719d983c9303c783ddcd3d772c7e7c56e985b9))

## [0.6.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.6.0...cli-v0.6.1) (2026-05-29)


### Miscellaneous Chores

* **deps:** mark setup-buildx-action v4 PR merged ([e0cadc5](https://github.com/zuohuadong/supacloud/commit/e0cadc5fa00711c15b4d37a8ccf16ea7a7adbe24))

## [0.6.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.5.0...cli-v0.6.0) (2026-05-24)


### Features

* **cli:** add queue and task diagnostics tools ([#181](https://github.com/zuohuadong/supacloud/issues/181)) ([3493dc2](https://github.com/zuohuadong/supacloud/commit/3493dc2923024017cd6c6ca879de606a96b2c184))

## [0.5.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.4.1...cli-v0.5.0) (2026-05-16)


### Features

* **cli:** configure edge function runtime flags ([9c8e496](https://github.com/zuohuadong/supacloud/commit/9c8e496b665fd13c21fbca7d6a9f4cc12d32af58))
* configure edge function runtime flags from CLI ([5276e9d](https://github.com/zuohuadong/supacloud/commit/5276e9df0c950b74206edd5b092ae58ad94a8916))
* improve database sql cli workflows ([cd405b7](https://github.com/zuohuadong/supacloud/commit/cd405b7a667b62a9e98c2216fc772b0f64dc59cc))


### Bug Fixes

* **ci:** normalize release changelog headings ([63f3f4d](https://github.com/zuohuadong/supacloud/commit/63f3f4d37c951f7493cada1cd09e37dfa7eb19ca))
* **ci:** use ascii release notes sections ([2fde822](https://github.com/zuohuadong/supacloud/commit/2fde8225e9a01077e09308c88dd982e81368c90e))
* clarify project cli command name ([bbe32dc](https://github.com/zuohuadong/supacloud/commit/bbe32dccb65ba91d66a8741077dee9f75e0413fa))
* **cli:** add migration baseline repair ([0bd0c00](https://github.com/zuohuadong/supacloud/commit/0bd0c00703488cef130928badda05f7603c8e784))
* **cli:** handle migration list arrays ([5402290](https://github.com/zuohuadong/supacloud/commit/54022903063c00779eff4fa852b5b691e3964e1c))
* **cli:** infer management URL from project API domains ([3ec0087](https://github.com/zuohuadong/supacloud/commit/3ec008799ecf259643141d8c24620b638d21be12))
* **cli:** parse secrets upsert strings ([7a9b1bd](https://github.com/zuohuadong/supacloud/commit/7a9b1bd150d6e49fe6cbd56b359dd87f4b42c9b5))
* **cli:** push migrations through management API ([2d5827e](https://github.com/zuohuadong/supacloud/commit/2d5827e1adb3cc5617f2a994c6280013b5e85a1a))
* **cli:** push migrations via management api ([8d45c6e](https://github.com/zuohuadong/supacloud/commit/8d45c6e2b0525396b699094b3b2c737cb169eac1))
* **database:** consume sql rows response only ([98fede7](https://github.com/zuohuadong/supacloud/commit/98fede7ba3ed80a5d51f9bbb1f1e79eeab901eef))


### Elegance & Refactoring

* remove legacy sql result alias ([3b14b89](https://github.com/zuohuadong/supacloud/commit/3b14b894dfb6cdd03304fbec0a5060439e52d3db))


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/cli ([#80](https://github.com/zuohuadong/supacloud/issues/80)) ([1e00f38](https://github.com/zuohuadong/supacloud/commit/1e00f38c987cd064892f01c48fb50587f1ba5d25))
* release main ([fef7214](https://github.com/zuohuadong/supacloud/commit/fef7214018950c6294e9ede6bc03e9c1cb4494b1))
* release main ([d1cfc6f](https://github.com/zuohuadong/supacloud/commit/d1cfc6f16d702e9e906ccdc839566da2433fa0e6))
* release main ([0848af3](https://github.com/zuohuadong/supacloud/commit/0848af33b2bbc432058e4fc5711824c31bdb6de6))
* release main ([d179e78](https://github.com/zuohuadong/supacloud/commit/d179e786a33f011b3412191b6daadc33a1dc977f))
* release main ([93d8e86](https://github.com/zuohuadong/supacloud/commit/93d8e866b40df0aed02a5e52f1b7aff7ec3e5e9e))
* release main ([1095682](https://github.com/zuohuadong/supacloud/commit/10956829679b6ba4de12f19150deff1a058b836f))
* release main ([3d2dc9e](https://github.com/zuohuadong/supacloud/commit/3d2dc9e68388fc6255ecfa90af363f1a4feaa4d1))
* release main ([c597a22](https://github.com/zuohuadong/supacloud/commit/c597a22d2b36a0e0b327ab77456bde81dbb29525))
* release main ([9fddfb3](https://github.com/zuohuadong/supacloud/commit/9fddfb327fd5e62c20e620d0d9046a13722a94e2))
* release main ([1ecbc25](https://github.com/zuohuadong/supacloud/commit/1ecbc254d4f9cc95c56da279c50ac5e8186cba90))
* release main ([4c02b71](https://github.com/zuohuadong/supacloud/commit/4c02b7122fc26d4a43cb45576621b94e9073addc))
* release main ([cf795eb](https://github.com/zuohuadong/supacloud/commit/cf795eb4acc0de5e947c23cafe22ab93fe06ed0d))
* release main ([aab74b9](https://github.com/zuohuadong/supacloud/commit/aab74b933cf7706fa7fe9eadd8231f206c54309b))
* release main ([43198f3](https://github.com/zuohuadong/supacloud/commit/43198f3d108a43a8bd6468f927ae0f91508d0756))
* release main ([1433283](https://github.com/zuohuadong/supacloud/commit/143328300650aa4eb7036db536cffb6a8cdea675))
* release main ([e761103](https://github.com/zuohuadong/supacloud/commit/e761103b02817ba0f741bede271777b0a067bb2f))
* release main ([77cbf82](https://github.com/zuohuadong/supacloud/commit/77cbf824d2120f59af592ce44300f587c2657913))
* release main ([03a4bfa](https://github.com/zuohuadong/supacloud/commit/03a4bfa21a066aa0ce52b1c14e4cf5daa7f3057d))
* release main ([d2757c8](https://github.com/zuohuadong/supacloud/commit/d2757c800d0f8116bd484e307adf8390e2aba9da))
* release main ([eb82b4d](https://github.com/zuohuadong/supacloud/commit/eb82b4dc38dc4e00401a259030b007ce3d986272))
* release main ([#113](https://github.com/zuohuadong/supacloud/issues/113)) ([3c98a4c](https://github.com/zuohuadong/supacloud/commit/3c98a4c9353f5d53ad1517e4e56a779cece4aded))
* release main ([#114](https://github.com/zuohuadong/supacloud/issues/114)) ([02b89e6](https://github.com/zuohuadong/supacloud/commit/02b89e6d9d1ff7ac85148342415d3f6ae9277fd8))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([6e10ff2](https://github.com/zuohuadong/supacloud/commit/6e10ff2d2c15077b2cdf87c161f5285e4d1240c2))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([2e4376a](https://github.com/zuohuadong/supacloud/commit/2e4376a43affe224eb83c3d2c0f7761eb5fb204a))

## [0.4.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.4.0...cli-v0.4.1) (2026-05-15)


### Bug Fixes

* **ci:** normalize release changelog headings ([a446d69](https://github.com/zuohuadong/supacloud/commit/a446d692c12257753da8603617c3313982a56f87))
* **ci:** use ascii release notes sections ([fc1e24c](https://github.com/zuohuadong/supacloud/commit/fc1e24cc6e549da308a9d312b918eefbc1e9b418))

## [0.4.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.7...cli-v0.4.0) (2026-05-15)


### Features

* **cli:** configure edge function runtime flags ([19c0352](https://github.com/zuohuadong/supacloud/commit/19c0352419360136206fe7f7d225f9c23fc1d34f))
* configure edge function runtime flags from CLI ([a18375b](https://github.com/zuohuadong/supacloud/commit/a18375b81baa35d72db44729b86dca3ee3271cfd))
* improve database sql cli workflows ([d2faf45](https://github.com/zuohuadong/supacloud/commit/d2faf45cf2f962169a28798fb8b626f0e68f6835))


### Bug Fixes

* clarify project cli command name ([52e3a9c](https://github.com/zuohuadong/supacloud/commit/52e3a9cd7ca2fc50e68c2be9982a115f4b21e7c4))
* **cli:** add migration baseline repair ([c290dc5](https://github.com/zuohuadong/supacloud/commit/c290dc52d34e0eb29750793fd80db1113ba480f1))
* **cli:** handle migration list arrays ([584c4a2](https://github.com/zuohuadong/supacloud/commit/584c4a2eda52d8ef6923cb3f6604adb8c9c48b9e))
* **cli:** infer management URL from project API domains ([c5eb874](https://github.com/zuohuadong/supacloud/commit/c5eb874ec4d108f9bb0a8bb530b35269de8cca41))
* **cli:** parse secrets upsert strings ([f648ec1](https://github.com/zuohuadong/supacloud/commit/f648ec1a904dc08384a901a9f586d4deedcc9e44))
* **cli:** push migrations through management API ([300afb4](https://github.com/zuohuadong/supacloud/commit/300afb4a9e56eb15f68da6b1c3b85a0af321689a))
* **cli:** push migrations via management api ([46f6fbc](https://github.com/zuohuadong/supacloud/commit/46f6fbccea1e7188b0faa2dc6d1cb9c8af1f49d0))
* **database:** consume sql rows response only ([3c829df](https://github.com/zuohuadong/supacloud/commit/3c829df24894cbbb184bfb4cb57da9d1506ff31c))


### Elegance & Refactoring

* remove legacy sql result alias ([d9c85e3](https://github.com/zuohuadong/supacloud/commit/d9c85e3916de88bb38b86e943a63a903789379bd))


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/cli ([#80](https://github.com/zuohuadong/supacloud/issues/80)) ([d814cc2](https://github.com/zuohuadong/supacloud/commit/d814cc2711f76a0ed889f3bb0ceabac1e675536a))
* release main ([cff457b](https://github.com/zuohuadong/supacloud/commit/cff457bdf2bc8584b154952162d0e5c621d13a87))
* release main ([608b396](https://github.com/zuohuadong/supacloud/commit/608b3963c1010c8cde63d42cd0f2a24d06a1e15e))
* release main ([65e28b5](https://github.com/zuohuadong/supacloud/commit/65e28b57270c313813cf5aea7f6385a7795623cf))
* release main ([a7d687f](https://github.com/zuohuadong/supacloud/commit/a7d687f39cea00f70dae78e10457d8708819e823))
* release main ([6dc7e2a](https://github.com/zuohuadong/supacloud/commit/6dc7e2a47c96f8d12e8edfd62041c274883c51c2))
* release main ([466e7a9](https://github.com/zuohuadong/supacloud/commit/466e7a9ebe635a8c47378c9e25a14e14e0962441))
* release main ([34a2d74](https://github.com/zuohuadong/supacloud/commit/34a2d74737f627dac011eb88872d9754fa5b6a1e))
* release main ([a8dd5ae](https://github.com/zuohuadong/supacloud/commit/a8dd5ae146b736029568ed47a82c16932304f47b))
* release main ([a922faf](https://github.com/zuohuadong/supacloud/commit/a922faf477bac633cb1852d780fedad772ad8161))
* release main ([c5d39ab](https://github.com/zuohuadong/supacloud/commit/c5d39abf5b1391210fbc39d90f15c2144ed979d3))
* release main ([eedd89d](https://github.com/zuohuadong/supacloud/commit/eedd89d3cccda79b9a939dbb03e252f262b06fcf))
* release main ([b6756c9](https://github.com/zuohuadong/supacloud/commit/b6756c9c1ffee750f1750ae19630d7b15eff0961))
* release main ([a09deaf](https://github.com/zuohuadong/supacloud/commit/a09deaf3b66fb6ff407b23fd6a6a7e57afe3ebe3))
* release main ([723eff5](https://github.com/zuohuadong/supacloud/commit/723eff5454a47abe52fe25f047dc554d4c927798))
* release main ([870112e](https://github.com/zuohuadong/supacloud/commit/870112e8b4314f334b5007a7d148f4fd965a242d))
* release main ([cb5a91c](https://github.com/zuohuadong/supacloud/commit/cb5a91c2fbb230e42a204d060bd5b3158654eb93))
* release main ([519e551](https://github.com/zuohuadong/supacloud/commit/519e5518f0b23aca34ffc4488cf41c6bd320b08b))
* release main ([28dd468](https://github.com/zuohuadong/supacloud/commit/28dd46854718e4cc7ce0484098cea9051be75814))
* release main ([71845b0](https://github.com/zuohuadong/supacloud/commit/71845b0e1da740825cef3131ec89f4962bfeb268))
* release main ([7065db9](https://github.com/zuohuadong/supacloud/commit/7065db93a028d9b48ed093cc5f00f6c21547f2ee))
* release main ([#75](https://github.com/zuohuadong/supacloud/issues/75)) ([58492af](https://github.com/zuohuadong/supacloud/commit/58492afd48273e018bf0df202ab9d7e0a2ac4b79))
* release main ([#91](https://github.com/zuohuadong/supacloud/issues/91)) ([11ff3e7](https://github.com/zuohuadong/supacloud/commit/11ff3e76eeb4f752e51ea3b0b8d6024196f6e99a))

## [0.3.7](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.6...cli-v0.3.7) (2026-05-08)


### Miscellaneous Chores

* **deps:** bump zod from 3.25.76 to 4.4.3 in /packages/cli ([#80](https://github.com/zuohuadong/supacloud/issues/80)) ([db1075a](https://github.com/zuohuadong/supacloud/commit/db1075a35c32e129c705e74a069c4e53eb17f0db))

## [0.3.6](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.5...cli-v0.3.6) (2026-05-08)


### Bug Fixes

* **cli:** infer management URL from project API domains ([41de422](https://github.com/zuohuadong/supacloud/commit/41de422003627bedaae2056916dedad7d012ee54))

## [0.3.5](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.4...cli-v0.3.5) (2026-04-29)


### Bug Fixes

* **cli:** parse secrets upsert strings ([6677a74](https://github.com/zuohuadong/supacloud/commit/6677a74a90a3b3c0cb9506bf6a44644e7f69fd09))

## [0.3.4](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.3...cli-v0.3.4) (2026-04-29)


### Bug Fixes

* **cli:** add migration baseline repair ([739a118](https://github.com/zuohuadong/supacloud/commit/739a118ab5bae4a4d63b6a593d71640a48835604))

## [0.3.3](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.2...cli-v0.3.3) (2026-04-29)


### Bug Fixes

* **cli:** handle migration list arrays ([6d5ab05](https://github.com/zuohuadong/supacloud/commit/6d5ab05995590d974d255a1edeb13899ad5d9d2b))

## [0.3.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.1...cli-v0.3.2) (2026-04-27)


### Bug Fixes

* clarify project cli command name ([e715e59](https://github.com/zuohuadong/supacloud/commit/e715e597e7773dae98f3868f179139a510e6f54a))

## [0.3.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.3.0...cli-v0.3.1) (2026-04-27)


### Bug Fixes

* **database:** consume sql rows response only ([75c3f68](https://github.com/zuohuadong/supacloud/commit/75c3f6818211cf326954cb75c530ef25e48b901b))

## [0.3.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.2.0...cli-v0.3.0) (2026-04-27)


### Features

* improve database sql cli workflows ([1d1ac83](https://github.com/zuohuadong/supacloud/commit/1d1ac83d7518f223e048b8caedd1420460b1e70e))


### Elegance & Refactoring

* remove legacy sql result alias ([3565c00](https://github.com/zuohuadong/supacloud/commit/3565c00f197a35e129785cce299ee48b9f91f7b8))

## [0.2.0](https://github.com/zuohuadong/supacloud/compare/cli-v0.1.2...cli-v0.2.0) (2026-04-26)


### Features

* **cli:** configure edge function runtime flags ([fa0be85](https://github.com/zuohuadong/supacloud/commit/fa0be85be7843425868cc9f991813650a33b2b34))
* configure edge function runtime flags from CLI ([4992d8d](https://github.com/zuohuadong/supacloud/commit/4992d8d363f83b32db5fd4d7f93934f6d3273b9c))

## [0.1.2](https://github.com/zuohuadong/supacloud/compare/cli-v0.1.1...cli-v0.1.2) (2026-04-25)


### Bug Fixes

* **cli:** push migrations through management API ([cee9927](https://github.com/zuohuadong/supacloud/commit/cee9927d29cb0ef514ae5a33080e6cf1c74bdecc))
* **cli:** push migrations via management api ([5b06fa2](https://github.com/zuohuadong/supacloud/commit/5b06fa249802335fbb3c4e77d3f5cefe8c4336b8))

## [0.1.1](https://github.com/zuohuadong/supacloud/compare/cli-v0.1.0...cli-v0.1.1) (2026-04-19)


### Miscellaneous Chores

* release main ([239aea7](https://github.com/zuohuadong/supacloud/commit/239aea7e22bae05cc3c7840bc6c0fd7b322a8862))
* release main ([8d020be](https://github.com/zuohuadong/supacloud/commit/8d020be4e8d374f0cf0498a97e4beb6a88e57fb0))
