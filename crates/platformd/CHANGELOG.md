# Changelog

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
