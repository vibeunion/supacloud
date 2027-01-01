# Rust 自治运维与数据面切流规范（`supacloud.release-control.v2`）

[English](rust-ops-cutover.md) | [简体中文](rust-ops-cutover.zh-CN.md)

本规范定义 SupaCloud 纯 Rust 运维守护进程拓扑、统一 Release Saga 状态机、Postrust 三级 Schema 重载门禁、逆拓扑自动 CAS 回滚、静态 musl CI 交付流水线以及计划停机切流操作单。

## 1. Rust 守护进程与 Crate 拓扑

| Crate / 二进制 | 监听地址 / systemd 单元 | 核心职责 |
| --- | --- | --- |
| `crates/contracts`（`supacloud-contracts`） | 共享库 + `contracts/wire.schema.json` | 权威 `supacloud.release-control.v2`、`supacloud.project-release-apply.v1`、`supacloud.project-release-checkpoint.v1`、`supacloud.data-plane-snapshot.v1` 协议、64 KiB 负载与 26 项敏感键脱敏校验器、识别 dollar-quote 的 SQL 回滚安全性词法分析器、HMAC-SHA256 快照签名 |
| `crates/fs-authority`（`supacloud-fs-authority`） | 共享库（`cap-std` + `rustix`） | `O_NOFOLLOW \| O_CLOEXEC` inode 校验读取、临时 inode + `fsync` + 原子 `rename` + 父目录 `fsync` 写入，以及 `.project-release.json`、`active-release.json`、`<ref>_postrust.current` 与 `data-plane-snapshot.json` CAS 指针存储 |
| `crates/platformd`（`supacloud-platformd`） | `:8080` / `:9090`（`supacloud.service`） | `#![forbid(unsafe_code)]` 多角色控制面 BFF（`control-bff` + `studio-host` + `meta-db`）、协作者 RBAC（`operations.read` / `operations.manage`）、`SUPACLOUD_CUTOVER_QUIESCED=1` 停机写围栏、Pingap 单轨路由与宿主机 `ops-tooling` 子命令 |
| `crates/opsd`（`supacloud-opsd`） | `127.0.0.1:9110`（`supacloud-opsd.service`） | 统一 Release Saga 状态机、`project_mutations` 围栏租约存储、Postrust 三级 Schema 重载门禁、Stage-2 `.aot` 节点沙箱派生、Canary SLO 门禁、逆拓扑自动 CAS 回滚、定时平台备份、函数版本保留 GC 与 `postrust_watchdog` |
| `crates/data-gateway`（`supacloud-data-gateway`） | `127.0.0.1:9112`（`supacloud-data-gateway.service`） | 无锁签名快照租户路由、恒定时间 `sb_*` 与 JWT 验签、`backgroundRoutes` 直接 PGMQ 异步准入（`202 Accepted`）、`pgredis` L1 + `LISTEN/NOTIFY` 缓存与 4 类限流器、分布式锁与四态幂等屏障、SSE 实时日志流、免 SSH `dev --remote` 路由及 Storage / TUS / 向量数据面 |
| `crates/worker-supervisor`（`supacloud-worker-supervisor`） | `127.0.0.1:9114`（`supacloud-worker-supervisor.service`） | Worker 生命周期（`Loading -> Initializing -> Ready -> Draining -> Destroying -> Closed \| Quarantined`）、`429` 公平背压、`compat_epoch >= 2` 准入、`SIGKILL` 隔离、后台异步函数（`project_tasks` + `enc:v2:` 内存解密 + DLQ）、定时调度（`scheduled_jobs`）与外发 Webhook（`webhook_outbox` + `v1=` HMAC-SHA256 + SSRF 拦截） |
| `@supacloud/delivery` | 共享 TypeScript 子包 | 与 `crates/contracts/contracts/wire.schema.json` 字节级对齐的 TypeScript 校验器、SQL 回滚安全性分类器与 HMAC-SHA256 快照签名器 |

`supacloud-opsd`、`supacloud-data-gateway` 与 `supacloud-worker-supervisor` 均运行在独立 systemd cgroup 中，不绑定 `PartOf=supacloud.service` 或 `BindsTo=supacloud.service`；端口 `9110`、`9112` 与 `9114` 在 `RESERVED_PLATFORM_PORTS` 中硬性保留。

## 2. 静态 Musl CI 编译与零工具链交付

生产服务器绝不安装 `rustc` 或 `cargo`。所有 Linux 正式发布二进制均在 GitHub Actions 中编译为静态链接 musl 可执行文件（默认启用 `mimalloc` 与 2 MiB 线程栈）并在安装前严格验签：

1. **`.github/workflows/rust.yml`**：在 29 个 Crate 工作区上强制执行 `cargo metadata --locked`、`cargo fmt --all --check`、`cargo clippy --all-targets --locked -- -D warnings` 与 `cargo test --locked`。
2. **`.github/workflows/release-please.yml` & `.github/workflows/rust-ops-release.yml`**：交叉编译 `linux-amd64` 与 `linux-arm64` 产物，核验 `SUPACLOUD-RELEASE.json` 白名单与 `SHA256SUMS`，并附加 SLSA 构建来源证明（`actions/attest-build-provenance@v4`）。
3. **`.github/workflows/offline-bundle-release.yml` & `install.sh`**：将核心二进制打包进 Ed25519 签名的 `.run` / `.tar.xz` 离线安装包，并在宿主机激活阶段执行 `supacloud-opsd cutover migrate`。

## 3. 统一 Release Saga 状态机与自动 CAS 回滚

1. **`preflight_fenced`**：获取单调递增的 `project_mutations` 围栏租约（`fencing_epoch`），采集 `BeforeReadBackSnapshot`，并通过 `classify_migration_rollback_safety` 判定待执行 SQL 批次；未显式授权 `allowDestructiveMigrations=true` 的破坏性 DDL 直接以 `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL` 失败关闭。
2. **`resources_reconciled` -> `migrations_applied`**：收敛声明式运行期绑定，按序执行 Expand 兼容或已审批的前滚 SQL 迁移。
3. **`postrust_schema_synced`（Postrust 三级 Schema 重载门禁）**：
   - **第 1 级**：执行 `SELECT pg_notify('pgrst', 'reload schema')` 并轮询 Postrust OpenAPI 根文档直至新 Schema 指纹生效。
   - **第 2 级**：读取 `<ref>_postrust.current`，核对 `/proc/<pid>/stat` 进程启动时钟滴答后发送 `SIGUSR1`。
   - **第 3 级**：受控重启 `supacloud-postrust@<ref>.service` 并确认 `/ready` 与 OpenAPI 收敛后才允许激活新应用代码。
4. **`candidates_preheated` -> `functions_activated` -> `frontend_activated` -> `schedules_converged` -> `canary_verifying` -> `reconciled`**：
   - 预热候选云函数产物，按拓扑顺序推进 CAS 权威指针，并校验冒烟探针与 Canary 5xx SLO 观察窗。
   - 对配置了非默认 `delivery_tier`（`native-aot`，或在 Bun >= `1.5.0` 上针对带 `bundle/index.aot.ts` 且核验通过 `pureAotCompatible` 自动晋升的 `auto`）的受管应用目标，`supacloud-opsd`（`crates/opsd/src/stage2_derivation.rs`）预先核验 `.aot.ts` SHA-256 摘要与零 `eval` 不变量，在清空环境变量的临时隔离沙箱中调用锁定版 Bun 派生共享运行时 `.aot` 产物并缓存至 `/var/supacloud/application-derived-cache`（见[双模式 PublishAot 治理规范](architecture/tiered-aot-governance.zh-CN.md)）。
5. **逆拓扑自动 CAS 回滚（`Schedules -> Frontend -> Functions`）**：
   - 激活后探针失败或 Canary SLO 越界且 `autoRollbackEligible == true` 时自动触发（保留兼容旧代码的增量 Expand 迁移于 `retainedExpandMigrations`）。
   - 逐项比对当前 CAS 指针与 `afterSnapshot`；若期间已有更新的热修复接管指针，回滚立即以 `STALE_AUTHORITY_SUPERSEDED` 安全中止，绝不覆盖新状态。

## 4. 计划停机切流操作单

仓库合入代码绝不会自动变更线上主机（合码≠上线）。请在计划维护窗口内使用已验签的正式 Release 制品执行切流：

```bash
# 方式 A：针对已发布 Release Tag 只读预览 6 步切流计划
bash scripts/cutover_rust_ops.sh --dry-run --release-tag <published-release-tag>

# 方式 B：使用经 SHA256 校验的 GitHub Release 二进制执行切流
sudo bash scripts/cutover_rust_ops.sh --apply --release-tag <published-release-tag>

# 方式 C：内网离线主机从已解压的离线包目录执行切流
sudo bash scripts/cutover_rust_ops.sh --apply --assets-dir /opt/supacloud/rust-ops/bin

# 切流验证期间如需紧急回退
sudo bash scripts/cutover_rust_ops.sh --rollback
```
