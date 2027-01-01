# Changelog

## [0.175.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.174.0...management-api-v0.175.0) (2027-01-01)


### Features

* **compiler,db,docs:** add Rust Oxc AST engine, .linq/.logdef mappers, SC4255 EXPLAIN gate, and competitor comparisons ([#3694](https://github.com/vibeunion/supacloud/issues/3694)) ([0a9ce77](https://github.com/vibeunion/supacloud/commit/0a9ce77f803d4f538821d86fc0a4288b4c9cdbbd))

## [0.174.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.173.1...management-api-v0.174.0) (2026-12-30)


### Features

* **platform,compiler,db-zenstack,docs:** converge zero-downtime cutover, jsonb & zero-eval fixes, Rust ceiling splits, and 100% zh-CN docs ([#3647](https://github.com/vibeunion/supacloud/issues/3647)) ([374ae60](https://github.com/vibeunion/supacloud/commit/374ae6022bade59a3059966f205e141937c1244e))

## [0.173.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.173.0...management-api-v0.173.1) (2026-12-27)


### Elegance & Refactoring

* **gateway,security,control-bff,ops:** retire x-project-ref, legacy /v1/storage & /database/sql, runtime enc:v1, and gate HS256 API keys ([#3602](https://github.com/vibeunion/supacloud/issues/3602)) ([a1eedb6](https://github.com/vibeunion/supacloud/commit/a1eedb61eb4466e4dfd15094cd1e5bb421657d63))

## [0.173.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.172.2...management-api-v0.173.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569))

### Features

* **cli,admin:** converge CLIs on pure Rust by default with @supacloud/compiler bridge ([#3580](https://github.com/vibeunion/supacloud/issues/3580)) ([787c5dd](https://github.com/vibeunion/supacloud/commit/787c5dd2c0a61fe2f684b037fe7d8229d6443d23))
* **ops,monitoring,ci:** production readiness gates, SLO metrics, soak harness, and weekly PG19 cloud drill ([#3581](https://github.com/vibeunion/supacloud/issues/3581)) ([db0f282](https://github.com/vibeunion/supacloud/commit/db0f28289ff4c60f1a5882807765aa7d981ad610))


### Elegance & Refactoring

* physically purge Elysia compatibility layers and legacy baggage ([#3569](https://github.com/vibeunion/supacloud/issues/3569)) ([dfc319e](https://github.com/vibeunion/supacloud/commit/dfc319e8a794d798fd23274c1941d679ea030f19))


### Documentation

* complete framework, usage, 236 SC diagnostics, crate/package READMEs, and environment guides ([#3573](https://github.com/vibeunion/supacloud/issues/3573)) ([b3d648a](https://github.com/vibeunion/supacloud/commit/b3d648aab3398bf92eb6c5a90d73d991a0f0ae59))

## [0.172.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.172.1...management-api-v0.172.2) (2026-12-25)


### Bug Fixes

* **release-upgrade:** unify CLI contract and restore direct downloads ([#3498](https://github.com/vibeunion/supacloud/issues/3498)) ([c49b794](https://github.com/vibeunion/supacloud/commit/c49b79473f618a2c20473990e583f844808c36bb))

## [0.172.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.172.0...management-api-v0.172.1) (2026-12-24)


### Bug Fixes

* **release:** sort candle image assets in management manifest allowlist ([#3483](https://github.com/vibeunion/supacloud/issues/3483)) ([e4fca51](https://github.com/vibeunion/supacloud/commit/e4fca51b8e7f28709ca736ae2aa8e2c794148bd3))

## [0.172.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.171.1...management-api-v0.172.0) (2026-12-24)


### Features

* **compiler,sdk,control-bff:** deprecate legacy compatibility shims and add SC9006-SC9009 governance ([#3481](https://github.com/vibeunion/supacloud/issues/3481)) ([ef46082](https://github.com/vibeunion/supacloud/commit/ef46082e227c5038c60097db41d3a1922eb708e4))
* **image:** replace ONNX with pure-Rust candle safetensors, static musl release, and split optional pdfium ([#3478](https://github.com/vibeunion/supacloud/issues/3478)) ([191a9de](https://github.com/vibeunion/supacloud/commit/191a9deb19fbcea2faaf6e349b7d8e15d4ac08c8))

## [0.171.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.171.0...management-api-v0.171.1) (2026-12-24)


### Bug Fixes

* **release:** build non-ONNX Linux release binaries as static musl ([#3477](https://github.com/vibeunion/supacloud/issues/3477)) ([587188e](https://github.com/vibeunion/supacloud/commit/587188ec04291a8b292db792efe89794e2cce24b))

## [0.171.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.5.0...management-api-v0.171.0) (2026-12-24)


### Features

* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **platformd:** wire Api and InitDb personalities and single-binary offline bundle hardlink cutover ([8bedd67](https://github.com/vibeunion/supacloud/commit/8bedd67313f25d7c4dfdffb873296873d6ae1212))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 25-32 across installer, admin-cli, edge-supervisor, db-governance, lite-server, app-compiler AOT, cli & repo-doctor ([e3a46af](https://github.com/vibeunion/supacloud/commit/e3a46af374d82f28ba1207393f23e9d655fa86d0))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **ci:** free Linux delivery acceptance ports and retry transient binds ([#3343](https://github.com/vibeunion/supacloud/issues/3343)) ([b4b01c3](https://github.com/vibeunion/supacloud/commit/b4b01c3c3781929bacdd69e9c15aebd52f2fca61))
* **ci:** repair Rust control-plane workflows after management-api removal ([056ac00](https://github.com/vibeunion/supacloud/commit/056ac001557595d719d587cebb26760bf527abbe))
* **management-api:** guard ONNX release builder glibc baseline ([#3458](https://github.com/vibeunion/supacloud/issues/3458)) ([6549312](https://github.com/vibeunion/supacloud/commit/6549312dc582be7b3de32d544cac0c2667b8b53c))
* **postrust:** default host installs to v3.5.0+supacloud.2 ([#3375](https://github.com/vibeunion/supacloud/issues/3375)) ([9799ece](https://github.com/vibeunion/supacloud/commit/9799ecee7bdbd2484999f0868f841c2e17d74c2a))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **rust:** close review blockers, freeze cutovers, and complete Waves 25-37 hardening ([#3328](https://github.com/vibeunion/supacloud/issues/3328)) ([6479858](https://github.com/vibeunion/supacloud/commit/6479858173a81124b749247590ebb45e21294fa9))
* **rust:** close third codex review findings on validation and insert semantics ([358f1d9](https://github.com/vibeunion/supacloud/commit/358f1d9ce53ee4b989bed26de3ac31090f0722a3))


### Elegance & Refactoring

* **rust:** converge dataplane-core, ops-tooling, auth-broker, and &lt;2000L boundaries ([#3422](https://github.com/vibeunion/supacloud/issues/3422)) ([27d0e83](https://github.com/vibeunion/supacloud/commit/27d0e83bcf527b33760f80765524a506d78d7f31))


### Miscellaneous Chores

* **deps:** pin GoTrue v2.200.0 across runtime surfaces ([#3321](https://github.com/vibeunion/supacloud/issues/3321)) ([c549671](https://github.com/vibeunion/supacloud/commit/c54967161b9a5ad9a0f8cef00b845c63e62c3560))
* release main ([#3324](https://github.com/vibeunion/supacloud/issues/3324)) ([419668d](https://github.com/vibeunion/supacloud/commit/419668d4f3dc1f543d87666bb20d1ed81033decb))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3377](https://github.com/vibeunion/supacloud/issues/3377)) ([55e3c8a](https://github.com/vibeunion/supacloud/commit/55e3c8a87365d28c3f8ef394a1ca0d8c13a023a4))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* release main ([#3450](https://github.com/vibeunion/supacloud/issues/3450)) ([798da43](https://github.com/vibeunion/supacloud/commit/798da43a968410c0c252561ab543284fbbf10e04))
* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.5.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.4.0...management-api-v0.5.0) (2026-12-24)


### Features

* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **platformd:** wire Api and InitDb personalities and single-binary offline bundle hardlink cutover ([8bedd67](https://github.com/vibeunion/supacloud/commit/8bedd67313f25d7c4dfdffb873296873d6ae1212))
* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-wave6:** retire 100% Python and remaining host/delivery TS into platformd & opsd ([#3286](https://github.com/vibeunion/supacloud/issues/3286)) ([1c655f4](https://github.com/vibeunion/supacloud/commit/1c655f44c39210e815f655dc7dddb8ccda84e6c3))
* **rust-waves7-11:** complete host/attestation/upgrade/data-plane Rust migrations and retire 55 TS files ([#3291](https://github.com/vibeunion/supacloud/issues/3291)) ([6f28e62](https://github.com/vibeunion/supacloud/commit/6f28e62d5d4e9e20ec55d832cb68ae5ed46a5d91))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 25-32 across installer, admin-cli, edge-supervisor, db-governance, lite-server, app-compiler AOT, cli & repo-doctor ([e3a46af](https://github.com/vibeunion/supacloud/commit/e3a46af374d82f28ba1207393f23e9d655fa86d0))
* **rust:** land single-track Rust workspace, CRDT persistence, Pingap edge gateway, and legacy TS cleanup ([#3267](https://github.com/vibeunion/supacloud/issues/3267)) ([6e713b1](https://github.com/vibeunion/supacloud/commit/6e713b1d0f013f38efbbb5e861556c6fba0eb23d))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **ci:** free Linux delivery acceptance ports and retry transient binds ([#3343](https://github.com/vibeunion/supacloud/issues/3343)) ([b4b01c3](https://github.com/vibeunion/supacloud/commit/b4b01c3c3781929bacdd69e9c15aebd52f2fca61))
* **ci:** repair Rust control-plane workflows after management-api removal ([056ac00](https://github.com/vibeunion/supacloud/commit/056ac001557595d719d587cebb26760bf527abbe))
* **postrust:** default host installs to v3.5.0+supacloud.2 ([#3375](https://github.com/vibeunion/supacloud/issues/3375)) ([9799ece](https://github.com/vibeunion/supacloud/commit/9799ecee7bdbd2484999f0868f841c2e17d74c2a))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **rust:** close review blockers, freeze cutovers, and complete Waves 25-37 hardening ([#3328](https://github.com/vibeunion/supacloud/issues/3328)) ([6479858](https://github.com/vibeunion/supacloud/commit/6479858173a81124b749247590ebb45e21294fa9))
* **rust:** close third codex review findings on validation and insert semantics ([358f1d9](https://github.com/vibeunion/supacloud/commit/358f1d9ce53ee4b989bed26de3ac31090f0722a3))


### Elegance & Refactoring

* **rust:** converge dataplane-core, ops-tooling, auth-broker, and &lt;2000L boundaries ([#3422](https://github.com/vibeunion/supacloud/issues/3422)) ([27d0e83](https://github.com/vibeunion/supacloud/commit/27d0e83bcf527b33760f80765524a506d78d7f31))


### Miscellaneous Chores

* **deps:** pin GoTrue v2.200.0 across runtime surfaces ([#3321](https://github.com/vibeunion/supacloud/issues/3321)) ([c549671](https://github.com/vibeunion/supacloud/commit/c54967161b9a5ad9a0f8cef00b845c63e62c3560))
* release main ([#3324](https://github.com/vibeunion/supacloud/issues/3324)) ([419668d](https://github.com/vibeunion/supacloud/commit/419668d4f3dc1f543d87666bb20d1ed81033decb))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3377](https://github.com/vibeunion/supacloud/issues/3377)) ([55e3c8a](https://github.com/vibeunion/supacloud/commit/55e3c8a87365d28c3f8ef394a1ca0d8c13a023a4))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* release main ([#3433](https://github.com/vibeunion/supacloud/issues/3433)) ([c838b09](https://github.com/vibeunion/supacloud/commit/c838b09f0b638a66244df34387379951f6d6af72))
* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.4.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.3.0...management-api-v0.4.0) (2026-12-24)


### Features

* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **platformd:** wire Api and InitDb personalities and single-binary offline bundle hardlink cutover ([8bedd67](https://github.com/vibeunion/supacloud/commit/8bedd67313f25d7c4dfdffb873296873d6ae1212))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 25-32 across installer, admin-cli, edge-supervisor, db-governance, lite-server, app-compiler AOT, cli & repo-doctor ([e3a46af](https://github.com/vibeunion/supacloud/commit/e3a46af374d82f28ba1207393f23e9d655fa86d0))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Bug Fixes

* **ci:** free Linux delivery acceptance ports and retry transient binds ([#3343](https://github.com/vibeunion/supacloud/issues/3343)) ([b4b01c3](https://github.com/vibeunion/supacloud/commit/b4b01c3c3781929bacdd69e9c15aebd52f2fca61))
* **ci:** repair Rust control-plane workflows after management-api removal ([056ac00](https://github.com/vibeunion/supacloud/commit/056ac001557595d719d587cebb26760bf527abbe))
* **postrust:** default host installs to v3.5.0+supacloud.2 ([#3375](https://github.com/vibeunion/supacloud/issues/3375)) ([9799ece](https://github.com/vibeunion/supacloud/commit/9799ecee7bdbd2484999f0868f841c2e17d74c2a))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **rust:** close review blockers, freeze cutovers, and complete Waves 25-37 hardening ([#3328](https://github.com/vibeunion/supacloud/issues/3328)) ([6479858](https://github.com/vibeunion/supacloud/commit/6479858173a81124b749247590ebb45e21294fa9))
* **rust:** close third codex review findings on validation and insert semantics ([358f1d9](https://github.com/vibeunion/supacloud/commit/358f1d9ce53ee4b989bed26de3ac31090f0722a3))


### Elegance & Refactoring

* **rust:** converge dataplane-core, ops-tooling, auth-broker, and &lt;2000L boundaries ([#3422](https://github.com/vibeunion/supacloud/issues/3422)) ([27d0e83](https://github.com/vibeunion/supacloud/commit/27d0e83bcf527b33760f80765524a506d78d7f31))


### Miscellaneous Chores

* **deps:** pin GoTrue v2.200.0 across runtime surfaces ([#3321](https://github.com/vibeunion/supacloud/issues/3321)) ([c549671](https://github.com/vibeunion/supacloud/commit/c54967161b9a5ad9a0f8cef00b845c63e62c3560))
* release main ([#3324](https://github.com/vibeunion/supacloud/issues/3324)) ([419668d](https://github.com/vibeunion/supacloud/commit/419668d4f3dc1f543d87666bb20d1ed81033decb))
* release main ([#3347](https://github.com/vibeunion/supacloud/issues/3347)) ([1c2621f](https://github.com/vibeunion/supacloud/commit/1c2621fbaffd370cb7b3b9f895c9461c263191ad))
* release main ([#3377](https://github.com/vibeunion/supacloud/issues/3377)) ([55e3c8a](https://github.com/vibeunion/supacloud/commit/55e3c8a87365d28c3f8ef394a1ca0d8c13a023a4))
* release main ([#3429](https://github.com/vibeunion/supacloud/issues/3429)) ([48db784](https://github.com/vibeunion/supacloud/commit/48db78493614b0e48a68e8f04df9d6b83c783c6c))
* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.3.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.2.2...management-api-v0.3.0) (2026-12-24)


### Features

* **ai-gateway:** production AI gateway data plane with control-plane sync, hexagonal ports, and streaming edge routes ([#3396](https://github.com/vibeunion/supacloud/issues/3396)) ([6668d08](https://github.com/vibeunion/supacloud/commit/6668d08409529d12b55a24863c0be3a68c369b80))
* **standalone:** replace supacloud-lite with single-file Rust runtime and passwordless Bun SSR studio ([#3401](https://github.com/vibeunion/supacloud/issues/3401)) ([6c07e9d](https://github.com/vibeunion/supacloud/commit/6c07e9d51cee64ad2fc5b12d78c1a57f3dbedc9f))


### Elegance & Refactoring

* **rust:** converge dataplane-core, ops-tooling, auth-broker, and &lt;2000L boundaries ([#3422](https://github.com/vibeunion/supacloud/issues/3422)) ([27d0e83](https://github.com/vibeunion/supacloud/commit/27d0e83bcf527b33760f80765524a506d78d7f31))


### Miscellaneous Chores

* **standalone:** remove legacy @supacloud/lite CLI wrappers, aliases, and stale docs ([#3412](https://github.com/vibeunion/supacloud/issues/3412)) ([3a2f8a1](https://github.com/vibeunion/supacloud/commit/3a2f8a1a363db5281f4896948083b22bc8564849))

## [0.2.2](https://github.com/vibeunion/supacloud/compare/management-api-v0.2.1...management-api-v0.2.2) (2026-12-22)


### Bug Fixes

* **postrust:** default host installs to v3.5.0+supacloud.2 ([#3375](https://github.com/vibeunion/supacloud/issues/3375)) ([9799ece](https://github.com/vibeunion/supacloud/commit/9799ecee7bdbd2484999f0868f841c2e17d74c2a))

## [0.2.1](https://github.com/vibeunion/supacloud/compare/management-api-v0.2.0...management-api-v0.2.1) (2026-12-22)


### Bug Fixes

* **ci:** free Linux delivery acceptance ports and retry transient binds ([#3343](https://github.com/vibeunion/supacloud/issues/3343)) ([b4b01c3](https://github.com/vibeunion/supacloud/commit/b4b01c3c3781929bacdd69e9c15aebd52f2fca61))

## [0.2.0](https://github.com/vibeunion/supacloud/compare/management-api-v0.1.0...management-api-v0.2.0) (2026-12-21)


### Features

* **platformd:** wire Api and InitDb personalities and single-binary offline bundle hardlink cutover ([8bedd67](https://github.com/vibeunion/supacloud/commit/8bedd67313f25d7c4dfdffb873296873d6ae1212))
* **rust-ops,diagnostics:** complete opsd host orchestration, zero-TCP worker-supervisor UDS & repair audit ([#3280](https://github.com/vibeunion/supacloud/issues/3280)) ([3ae6fd5](https://github.com/vibeunion/supacloud/commit/3ae6fd5db1c24bea650b9f33f5e1a29f5c3b2a6a))
* **rust-wave6:** retire 100% Python and remaining host/delivery TS into platformd & opsd ([#3286](https://github.com/vibeunion/supacloud/issues/3286)) ([1c655f4](https://github.com/vibeunion/supacloud/commit/1c655f44c39210e815f655dc7dddb8ccda84e6c3))
* **rust-waves7-11:** complete host/attestation/upgrade/data-plane Rust migrations and retire 55 TS files ([#3291](https://github.com/vibeunion/supacloud/issues/3291)) ([6f28e62](https://github.com/vibeunion/supacloud/commit/6f28e62d5d4e9e20ec55d832cb68ae5ed46a5d91))
* **rust:** complete Waves 12-17 and retire packages/management-api ([3ce8e55](https://github.com/vibeunion/supacloud/commit/3ce8e5591341878ac066d471e676565a68e7b316))
* **rust:** implement Waves 18-24 across host ops, admin-cli, edge-supervisor, db-governance, app-compiler, cli & lite-dataplane ([8e71bf7](https://github.com/vibeunion/supacloud/commit/8e71bf74d3286334080dcdd15bc33f83d5b3aa9e))
* **rust:** implement Waves 25-32 across installer, admin-cli, edge-supervisor, db-governance, lite-server, app-compiler AOT, cli & repo-doctor ([e3a46af](https://github.com/vibeunion/supacloud/commit/e3a46af374d82f28ba1207393f23e9d655fa86d0))
* **rust:** land single-track Rust workspace, CRDT persistence, Pingap edge gateway, and legacy TS cleanup ([#3267](https://github.com/vibeunion/supacloud/issues/3267)) ([6e713b1](https://github.com/vibeunion/supacloud/commit/6e713b1d0f013f38efbbb5e861556c6fba0eb23d))


### Bug Fixes

* **ci:** repair Rust control-plane workflows after management-api removal ([056ac00](https://github.com/vibeunion/supacloud/commit/056ac001557595d719d587cebb26760bf527abbe))
* **rust:** close review blockers and freeze unverified default cutovers ([a1beef4](https://github.com/vibeunion/supacloud/commit/a1beef49717dfc5b149d9767b2f8e6e25df4c34d))
* **rust:** close review blockers, freeze cutovers, and complete Waves 25-37 hardening ([#3328](https://github.com/vibeunion/supacloud/issues/3328)) ([6479858](https://github.com/vibeunion/supacloud/commit/6479858173a81124b749247590ebb45e21294fa9))
* **rust:** close third codex review findings on validation and insert semantics ([358f1d9](https://github.com/vibeunion/supacloud/commit/358f1d9ce53ee4b989bed26de3ac31090f0722a3))


### Miscellaneous Chores

* **deps:** pin GoTrue v2.200.0 across runtime surfaces ([#3321](https://github.com/vibeunion/supacloud/issues/3321)) ([c549671](https://github.com/vibeunion/supacloud/commit/c54967161b9a5ad9a0f8cef00b845c63e62c3560))
