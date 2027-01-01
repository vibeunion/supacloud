# 内网离线安装与升级手册

[English](offline-airgap-delivery.md) | [简体中文](offline-airgap-delivery.zh-CN.md)

SupaCloud 面向无公网出口的政企专网与物理隔离 Linux 主机，提供 `linux-amd64` 与 `linux-arm64` 双架构完整离线交付包（`offline-v<version>`）。

## 1. 离线包形态与离线密码学验签

GitHub Releases 中每次离线发版均同时提供两种归档形态及配套校验文件：

- **`supacloud-offline-v<version>-linux-<arch>.run`**：内置静态编译 `unxz` 的自解压安装包，即使最小化安装的 Linux 主机未预装 `xz-utils` 也可直接验签解包。
- **`supacloud-offline-v<version>-linux-<arch>.tar.xz`**：标准压缩归档，便于企业制品库镜像审计。
- **`.sha256` 校验文件与 Ed25519 签名清单**：`install.sh`、`supacloudctl` 与 `supacloud-platformd verify-offline-bundle` 在解包及执行任何二进制前，会使用内置固定信任公钥离线核验 Ed25519 清单签名与全部资产 SHA256，全程无需访问外网 Sigstore TUF 服务。

### 内置核心组件清单

每个完整离线包均包含静态 musl 编译的纯 Rust 核心二进制（`supacloud-platformd`、`supacloud-opsd`、`supacloud-data-gateway`、`supacloud-worker-supervisor`、`supacloud-edge-gateway` / Pingap、`supacloud-realtime-gateway`、内置纯 Rust `candle` safetensors 视觉模型权重的 `supacloud-image-gateway`）、Edge Runtime（`@supacloud/edge-runtime` + Bun 运行时）、Postrust `v6.0.0`、零分叉 FerrisKey `v0.10.x`（含存量 GoTrue 平迁工具）、Web Console 前端静态产物、VictoriaLogs、主流发行版（Ubuntu 24.04、Debian 12、RHEL/Rocky/AlmaLinux 9、openEuler、Anolis OS、OpenCloudOS）的 PostgreSQL 19 / Pigsty `v4.7.0` 离线包，以及 `install.sh` 与 `supacloudctl`。

需要 PDF 页面栅格化或 Office 文档转换的主机，可按需一并放入可选的 `supacloud-pdf-helper`（含 `pdfium`）与 `supacloud-office-converter` 离线扩展包。

## 2. 全新离线主机引导安装

1. 在可联网工作站下载对应架构的 `.run`（或 `.tar.xz`）离线包及 `.sha256` 文件，先完成哈希核验再摆渡至内网：

   ```bash
   sha256sum -c supacloud-offline-v<version>-linux-amd64.run.sha256
   ```

2. 在目标内网主机赋权并执行自解压安装（内置 PostgreSQL 19 模式）：

   ```bash
   chmod +x supacloud-offline-v<version>-linux-amd64.run
   sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
     --ip 10.20.30.40 \
     --domain api.internal.example
   ```

3. **外部 PostgreSQL 模式**：若内网已有独立运维的 PostgreSQL 19 集群，显式传入外部数据库连接串即可跳过本机 Pigsty 数据库安装：

   ```bash
   sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
     --ip 10.20.30.40 \
     --domain api.internal.example \
     --external-db-url "postgres://postgres:<password>@10.20.30.50:5432/postgres"
   ```

安装阶段会自动完成 Ed25519 离线验签、Rust 控制面与数据面 systemd 服务注册、`supacloud-opsd cutover migrate` 数据面快照初始化及本机健康回读检查。

## 3. 内网有状态升级与回滚边界

1. 将目标版本 `offline-v<target>` 离线包上传至服务器（或在运维跳板机使用 `supacloud-admin ssh upgrade --artifact_transport local --github_proxy none` 推送原子暂存目录，目标服务器零外网请求）。
2. 确认已完成最新 `pgBackRest` 物理备份或逻辑备份核验后，触发离线升级事务：

   ```bash
   sudo ./supacloud-offline-v<target>-linux-amd64.run -- --upgrade
   ```

3. 升级流程获取主机级非阻塞锁，在原子暂存目录内完成离线验签，并在独立命名的临时 systemd 单元中由**目标版本** `supacloud-platformd` 执行协同激活（要求 `EDGE_RUNTIME_MODE=external`）。
4. **回滚约束**：历史版本二进制与配置快照保留在 `/opt/supacloud/releases/` 下，可通过 `supacloudctl rollback` 回切可执行文件与控制台静态资源。二进制回滚不会撤销已生效的数据库迁移或外部存储写入；升级后健康核验与独立环境恢复演练规范见[平台安装与运维手册](platform-operations.zh-CN.md)。
