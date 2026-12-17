# SupaCloud 内网离线安装、扩展与离线升级交付指南

本文档定义 SupaCloud 面向企业内网 / 物理隔离网（Air-Gapped）环境的离线打包、Linux 与国产信创系统兼容、数据库双模式（默认内置安装 vs 对接已有 PostgreSQL）、双阶段可视化交付、内置运维 CLI（`supacloudctl` / `sc`）及 CI 构建策略。

## 1. 目标平台与国产信创兼容矩阵

SupaCloud 离线包仅面向 **Linux (`amd64` / `arm64`)** 构建，严格遵循**零外网连接、零宿主机源修改、不关闭 SELinux** 三条红线：

| 发行版家族 | 支持版本基线 | CPU 架构与内核特性 | 容器与单元编排策略 |
| :--- | :--- | :--- | :--- |
| Debian | Debian 11 / 12+ | `amd64`, `arm64` (4KB Page) | 宿主 Podman / Docker + 标准 `systemd .service` |
| Ubuntu | Ubuntu 20.04 / 22.04 / 24.04 LTS | `amd64`, `arm64` (4KB Page) | 宿主 Podman / Docker + 标准 `systemd .service` |
| RHEL 系 | RHEL / Rocky / AlmaLinux 8 / 9 | `amd64`, `arm64` (glibc 2.28+) | 非 Quadlet 标准 `.service` + SELinux `:Z` / `restorecon` |
| openEuler（欧拉） | openEuler 22.03 LTS / 24.03 LTS | `amd64`, `arm64` (鲲鹏/飞腾 **64KB Page** 兼容) | 零修改系统 OpenSSL/OpenSSH 与 `/etc/yum.repos.d` |
| Anolis OS（龙蜥） | Anolis OS 8 / 23 | `amd64`, `arm64` (4KB / 64KB Page) | 兼容老版 Podman (<4.4) 或预装 Docker Engine |
| OpenCloudOS（鸥栖） | OpenCloudOS 8 / 9 | `amd64`, `arm64` (4KB / 64KB Page) | 兼容无预装运行时场景（可选 `addon-runtime-podman` 或外部数据库模式） |

## 2. 分层离线包架构 (`1 + N + Patch`)

吸收 OneinStack / LNMP「解压即自包含目录 + 同级扩展自动发现 + 内置管理命令」的直观体验，同时采用现代不可变原子目录 `/opt/supacloud/releases/<version>`：

1. **核心全量离线底座包 (`supacloud-offline-v<ver>-linux-<arch>.run` 与 `.tar.xz`)**
   - 内置全部 **12 个核心组件**：PostgreSQL 19（`supacloud-postgres-19.oci.tar`，含核心扩展）、Postrust、GoTrue、Realtime Gateway、Caddy、Management API、Edge Runtime、pgredis-runtime、Image Gateway、JIT Gateway、VictoriaLogs、Web Console。
   - 自带 `install.sh`、`bin/supacloudctl`、`systemd/*.service`（含 `systemd/external/*.service` 外部数据库单元模板）、`SUPACLOUD-OFFLINE-BUNDLE.json`、`SUPACLOUD-OFFLINE-BUNDLE.sig`（Ed25519 离线签名）与 `SHA256SUMS`。
   - 官方 `.run` 为单文件自解压安装包：内嵌静态 `unxz`（XZ Utils 5.8.4，0BSD 许可）与 `.tar.xz` 载荷，目标宿主机无需安装 `xz` 即可一条命令解压安装。
2. **可选热插拔扩展包 (`addon-*.tar.xz` / `.tar.gz`，全部非必须)**
   - `addon-doc-media`（Office / 文档转换与媒体能力）
   - `addon-storage`（JuiceFS + MinIO 离线对象存储底座）
   - `addon-pipelines-realtime-elixir`（CDC 逻辑复制管道与 Elixir 兼容层）
   - `addon-runtime-podman`（宿主机无容器引擎时的静态 Podman 运行时）
   - `addon-pigsty-ha`（Patroni + pgBackRest 企业多节点高可用仓库包，单机离线部署完全无需安装）
   - 首次安装前放入解压目录 `addons/` 下即可自动识别勾选；运行期也可通过 `sc addon install` 或控制台 `/platform/packages` 在线热装。
3. **单组件热补丁包 (`patch-<component>-v<ver>-linux-<arch>.tar.xz` / `.tar.gz`)**
   - 仅数 MB 至数十 MB，无需重传 GB 级全量包即可在内网单独热替换 `postrust`、`management-api` 或 `web-console`。

新构建不再产出 `.tar.zst` 包；旧版 `.tar.zst` 归档仍由 `supacloudctl`、Web Console 和 Management API 兼容读取。

## 3. 数据库部署双模式：默认内置安装 vs 对接已有数据库

离线安装器默认开箱即用安装内置 PostgreSQL，同时支持企业内网直接对接 DBA 现管 PostgreSQL 集群或内网 RDS：

| 对比维度 | 模式 A：默认内置安装 (`--db-mode bundled`，默认选中) | 模式 B：对接已有 PostgreSQL (`--db-mode external`) |
| :--- | :--- | :--- |
| 适用场景 | 全新单机交付、独立部门级产线、POC 演示 | 内网已有企业级 RDS、DBA 统一纳管的 PG 15–19 或现存高可用集群 |
| 本地数据库服务 | 自动加载内置镜像并托管 `supacloud-postgres.service` | 自动禁用本地 `supacloud-postgres.service`，控制面与数据面单元解除本地 PG 依赖 |
| 宿主机容器要求 | 需要宿主 Podman / Docker（或 `addon-runtime-podman`） | 核心服务全部以原生二进制运行，宿主机无容器引擎亦可直接放行安装 |
| 配置持久化 | `SUPACLOUD_DEPLOYMENT_PROFILE="podman"` | `SUPACLOUD_DEPLOYMENT_PROFILE="external"` + `SUPACLOUD_DATABASE_URL`（`0600` 权限落盘，YAML 与终端全程密码脱敏） |

对接已有 PostgreSQL 时的预检基线要求（安装向导「测试连接与扩展预检」按钮及 `sc test-db` 会自动核验）：
- **版本基线**：PostgreSQL `15` 及以上（推荐 PostgreSQL `18` / `19`）。
- **必需扩展**：`pgcrypto`、`uuid-ossp` 必须存在于 `pg_available_extensions`；可选推荐扩展为 `vector`、`pg_stat_statements`、`pgmq`、`pg_graphql`。
- **角色权限**：若需通过控制台动态创建多租户隔离项目库（`supa_<ref>` / `role_<ref>`），连接账号需具备 `SUPERUSER` 或企业 RDS 常见的 `CREATEDB + CREATEROLE` 权限。

## 4. 双阶段可视化 + 内置 `supacloudctl` (`sc`) 管理体验

### 阶段一：首次离线安装的临时 Web 安装向导 (`./install.sh --ui`)

```bash
# 方式 A：使用自解压 .run（推荐，宿主机无需安装 xz），任一参数直接透传给 install.sh
chmod +x supacloud-offline-v0.159.0-linux-amd64.run
./supacloud-offline-v0.159.0-linux-amd64.run --ui

# 若只想解压出目录再手动执行：
./supacloud-offline-v0.159.0-linux-amd64.run --extract-only supacloud-offline-v0.159.0-linux-amd64
cd supacloud-offline-v0.159.0-linux-amd64

# 方式 B：纯终端静默安装 — 默认安装内置 PostgreSQL
./install.sh --non-interactive

# 方式 C：纯终端静默安装 — 对接内网已有 PostgreSQL（自动跳过本地 supacloud-postgres.service）
./install.sh --non-interactive \
  --db-mode external \
  --db-host 127.0.0.1 \
  --db-port 5432 \
  --db-name postgres \
  --db-user postgres \
  --db-password '<DB_PASSWORD>' \
  --db-sslmode prefer
```

若跳板机仅开放 SSH `22` 端口，可按终端输出的隧道命令在本地电脑转发访问：`ssh -L 9443:127.0.0.1:9443 root@<内网IP>`。

### 阶段二：Web Console「离线包与组件管理中心」(`/platform/packages`)

部署完成后，平台管理员登录控制台进入 **平台管理 → 离线包与组件 (`/platform/packages`)**：
- **4 MiB 浏览器分片直传**：无需 SSH / SCP，直接穿透堡垒机 WebSSH 文件大小限制上传 `.tar.xz` / `.tar.gz`（兼容旧版 `.tar.zst`）。
- **离线 Ed25519 签名 + SHA-256 完整性校验**：杜绝 U 盘或内网中转摆渡过程中的包篡改与截断；`supacloudctl` 强制校验 `SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM` 信任公钥、严格 manifest schema、`SHA256SUMS` 与归档成员白名单/类型（拒绝路径穿越、软硬链接及额外成员）。
- **可视化升级预检与风险分级**：自动对比当前已装版本与目标包组件差异，标注 Class A / B / C 风险等级与磁盘空间预算。
- **一键原子升级与秒级版本回滚**：底层切换 `/opt/supacloud/current` 软链，升级过程自动继承当前数据库模式（`bundled` 或 `external`），支持保留历史版本一键回切。

### 内置命令行 (`supacloudctl` / 短别名 `sc`)

```bash
sc status                                                # 查看当前生效原子版本、数据库模式（密码脱敏）与保留版本
sc preflight --db-mode external                          # 执行 Linux / 国产系统 / 64KB 页 / SELinux 离线体检
sc test-db --db-host 127.0.0.1 --db-user postgres        # 离线探测已有 PostgreSQL 连通性与版本
sc addon list                                            # 查看已装可选组件
sc addon install ./addon-doc-media-v0.159.0-linux-amd64.tar.xz
sc upgrade ./supacloud-offline-v0.160.0-linux-amd64.run --dry-run
sc upgrade ./supacloud-offline-v0.160.0-linux-amd64.run --yes
sc rollback --to v0.159.0                                # 5 秒内原子回滚至上一版本目录
sc cleanup --keep 2                                      # 清理旧版本目录，保留当前版本 + 最近 2 个回滚点
```

## 5. 离线升级的 Class A / B / C 事务分级与自动回滚

- **Class A（无状态二进制/静态前端替换）**：涵盖 `postrust`、`caddy`、`web-console`、`realtime-gateway`、`victoria-logs` 等。解压至 `/opt/supacloud/releases/v<new>` 后原子切换 `/opt/supacloud/current` 并平滑重启对应单元；回滚仅需切回软链（`< 5s`）。
- **Class B（前向兼容控制面/元数据迁移）**：涵盖 `management-api`、`gotrue`、`edge-runtime`、PostgreSQL 同大版本小版本补丁。升级事务在获取宿主机升级互斥锁后，强制先生成并校验 `pg_dump` 备份（自动兼容内置库或 `SUPACLOUD_DATABASE_URL` 外部库，`pg_restore --list` 可读、SHA-256 回执），失败立即中止；随后加载 OCI 镜像、安装 systemd 单元、`daemon-reload`、重启服务并做 active 健康探针，失败自动恢复并重启旧版本。
- **Class C（跨大版本数据库引擎升级，如 PG 18 -> PG 19）**：预检自动拦截原位覆盖，引导进入独立的 `pg_upgrade --link --check` 集群大版本升级证据流。

## 6. 官方完整包发布与下载

每次 Management API 发版都会自动触发 `.github/workflows/offline-bundle-release.yml` 构建带签名的核心全量离线包，并发布 `offline-v<management-api-version>` 的 GitHub Release（例如 `offline-v0.160.0`）。每个 Release 包含双架构完整包、校验文件与信任公钥：

- `supacloud-offline-v<version>-linux-amd64.run` 与 `supacloud-offline-v<version>-linux-arm64.run`
- 对应的 `*.run.sha256` 校验文件与 `*.run.json` 构建元数据（含内嵌 `unxz` 的 SHA-256）
- `supacloud-offline-v<version>-linux-amd64.tar.xz` 与 `supacloud-offline-v<version>-linux-arm64.tar.xz`（及 `*.tar.xz.sha256`、`*.run.json`），供习惯直接解压归档的场景使用
- `OFFLINE-UNXZ-NOTICE.txt`
- `SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem` 信任公钥

发布下载页：https://github.com/vibeunion/supacloud/releases

```bash
VERSION=0.160.0
BASE="https://github.com/vibeunion/supacloud/releases/download/offline-v${VERSION}"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.run"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.run.sha256"
curl -fLO "${BASE}/SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem"
sha256sum -c "supacloud-offline-v${VERSION}-linux-amd64.run.sha256"
export SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM="$(cat SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem)"
chmod +x "supacloud-offline-v${VERSION}-linux-amd64.run"
sudo "./supacloud-offline-v${VERSION}-linux-amd64.run" --non-interactive

# 可选 .tar.xz 归档兜底（宿主机需安装 xz）：
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.tar.xz"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.tar.xz.sha256"
sha256sum -c "supacloud-offline-v${VERSION}-linux-amd64.tar.xz.sha256"
```

`.run` 安装包仅依赖 POSIX `sh`、`tail`、`head`、`chmod`、`sha256sum`/`shasum` 与 `tar`；只解压不安装可运行 `./supacloud-offline-v${VERSION}-linux-amd64.run --extract-only <目录>`（省略目录默认解压到当前目录下的包名目录）。`.tar.xz` 归档仍保留给 `tar -xJf` 或 `supacloudctl` 使用，若宿主机缺少 `xz` 命令请优先使用 `.run`。

已有环境整包升级可直接使用内置升级命令（`.run` 会由 `sc upgrade` 调用内嵌 `unxz` 自动解包，随后完成 Ed25519 验签、Class-B 预检/备份与 `/opt/supacloud/current` 原子切换）：

```bash
sc upgrade ./supacloud-offline-v0.161.0-linux-amd64.run --dry-run
sc upgrade ./supacloud-offline-v0.161.0-linux-amd64.run --yes
```

`sc upgrade` 同样接受 `supacloud-offline-v<version>-linux-<arch>.tar.xz`（以及旧版 `.tar.zst` / `.tar.gz`）归档。

`.run` 文件由脚本（stub + 内嵌 `unxz`）与 `.tar.xz` 载荷拼接而成，其 SHA-256 校验文件与元数据由构建脚本生成，并纳入 SLSA 构建溯源证明。离线包签名使用仓库 Secret `SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM`；`install.sh` 与 `supacloudctl` 强制校验 manifest 的 Ed25519 签名与 `SHA256SUMS`，校验失败立即终止。`@supacloud/delivery/offline-bundle` 内置的默认信任公钥与此发布密钥一致，因此通过 Web Console 上传官方离线包无需额外配置公钥。私钥只保存在 GitHub Repository Secrets，禁止写入仓库。维护者也可通过 `workflow_dispatch` 传入 `bundle_kind`、`release_version` 和 `upload_release_tag` 手工构建并发布定制的 core、addon 或 patch 包。

## 7. GitHub Actions CI 三级构建策略 (`.github/workflows/offline-bundle-release.yml`)

1. **PR 门禁级 (`pull_request`)**：不打数 GB 重包，35 秒内完成契约测试、Ed25519 验签测试、`supacloudctl.sh` 语法与双数据库模式校验及使用临时测试密钥的 `--synthetic-smoke` 双架构打包冒烟；正式发布禁止 `--synthetic-smoke`。
2. **正式发版级（Management API 发版自动触发、`offline-v*` Tag 或 `release`）**：使用 GitHub 原生双架构 Runner（`ubuntu-24.04` 构建 `linux-amd64`，`ubuntu-24.04-arm` 原生构建 `linux-arm64`，零 QEMU 模拟开销），完整构建全部声明核心组件并拒绝缺失产物；强制注入 `SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM`（从私钥推导并校验公钥，不再自动生成临时密钥），完成 Ed25519 离线签名、SLSA 构建溯源证明（Sigstore Attestation），并自动挂载到 GitHub Release。
3. **按需定制级 (`workflow_dispatch`)**：支持随时手动指定 `core`、`addon` 或 `patch` 构建政企 POC 定制包或几十 MB 的单组件紧急热补丁包；未提供真实组件产物时 fail closed，不再生成桩文件。
4. **ARM64 64KB Page 说明**：未显式传入 `--arm64-64k-page-verified` 的构建默认将 `supports_arm64_64k_page` 标为 `false`，64KB 内核页宿主预检会阻断该包；仅在对真实 64KB 环境完成二进制验证后才可开启该标记。
