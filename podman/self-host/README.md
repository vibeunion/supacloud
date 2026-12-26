# SupaCloud Podman 单机安装指南

本目录提供无 Pigsty 依赖的单机自托管安装路径。生产守护进程由 **Podman Quadlet + systemd**（`supacloud.target`）统一编排；安装器不会调用 `podman-compose`，也不会隐式回退到 Docker。完整部署档次对比见[部署档次选型指南](../../docs/deployment-profiles.zh-CN.md)。

当前路径定位为单节点容器化部署边界，不替代多项目原生 `pigsty`（Pigsty `v4.7.0` / PostgreSQL 19 + HBA `db: samerole` + `pgBackRest`）的第二至第四道生产验收证据。

## 快速开始

在已安装 Podman、systemd 与 Quadlet generator 的 Linux 主机上，以 root 执行：

```bash
sudo ./podman/self-host/install.sh \
  --public-url https://api.example.com \
  --studio-url https://studio.example.com
```

安装器执行以下收敛步骤：

- 生成 `/etc/supacloud/supacloud.env` 及按组件最小权限拆分的 `0600` 私有环境文件（Edge Runtime 与 Pingap 不持有平台元数据库密码）；
- 初始化 `/var/lib/supacloud` 下的数据库、函数包、Storage、Pingap 路由配置与日志目录；
- 安装 `podman/self-host/quadlet/*.container` / `*.network`、默认 Rust Realtime 服务 `supacloud-realtime-gateway.service`（仅当 `SUPACLOUD_REALTIME_ENGINE=container` 时才启用 Elixir 容器单元）与 `supacloud.target`；
- 按健康检查顺序拉起 PostgreSQL 19、GoTrue、Postrust、Realtime、控制与数据面服务、Edge Runtime、VictoriaLogs 和 Pingap。

预览单机安装计划而不写入宿主机：

```bash
./podman/self-host/install.sh --dry-run --no-start
```

查看运行状态与启停整套单机服务：

```bash
systemctl status supacloud.target
systemctl list-dependencies supacloud.target
podman ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

sudo systemctl stop supacloud.target
sudo systemctl start supacloud.target
```

## 数据库、存储与单机非集群边界

- **本地数据卷与备份**：默认采用单实例 PostgreSQL 容器与 `/var/lib/supacloud/storage` 本地文件存储，备份时须将 PostgreSQL 逻辑/物理快照与 `/var/lib/supacloud/storage` 一并纳入。
- **严禁将单机 Podman 当作多节点集群**：Quadlet 与 `supacloud.target` 仅管理单台宿主机的生命周期，不提供跨主机容器调度、PostgreSQL 自动选主故障转移、跨节点 Realtime WebSocket 迁移或多副本对象复制。
- **向多项目 Pigsty 或外部集群演进**：需要多主机数据库 HA、每租户独立 systemd 进程隔离或外部 S3 时，请遵循 [Podman 单机边界与集群交接手册](../../docs/podman-cluster-migration.md)在静默窗口内迁移数据与加密密钥。
