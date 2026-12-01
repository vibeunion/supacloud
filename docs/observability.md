# 可选 Grafana 的日志基线

[简体中文](observability.md) | [English](observability.en.md)

SupaCloud 的默认日志基线是 **VictoriaLogs + 内置采集器**。主机安装使用单个原生 systemd 服务；Docker Compose 部署使用固定版本的独立 VictoriaLogs 容器和持久卷。日志采集仍运行在既有的 SupaCloud 管理进程中，不新增 Vector、Logflare、Analytics 或日志采集容器。它独立于 PostgreSQL、Pigsty 和 Grafana。

```text
systemd journal
  -> SupaCloud 内置采集器
Edge Function .logs
  -> SupaCloud 内置采集器
  -> VictoriaLogs (127.0.0.1:9428, 独立磁盘目录)
  -> VictoriaLogs Web UI / HTTP API
  -> Grafana（可选数据源）
```

## 规范

- 禁止在新安装中部署 Supabase Analytics、Logflare 或其 Vector-to-Logflare 管道。
- `SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK=true` 会被安装器拒绝，因为该旧 Compose 栈会带入 Analytics。
- 不得把日志写入任何业务、租户或管理 PostgreSQL 数据库。
- Grafana 只能作为可选查询和告警界面；日志采集、存储和检索不得依赖 Grafana 存在。
- VictoriaLogs 仅监听 `127.0.0.1:9428`。远程访问必须经受控代理、VPN 或独立的鉴权层，不能直接暴露端口。
- 内置采集器从 journald 中先筛选 SupaCloud、Patroni/PostgreSQL unit，并读取 Edge Function 的 `.logs/*.log`；租户级 GoTrue、Postrust、Storage unit 和函数日志路径会被解析为 `project_ref` 与 `service`，供项目日志页面隔离查询。
- 内置采集器在持久化前只保留日志正文、时间与 systemd unit，并脱敏 Authorization、Cookie、JWT、token 和数据库 DSN；不得绕过该采集器直接写入日志库。
- 采集游标和函数文件偏移保存于 `/var/lib/supacloud/log-collector/state.json`。写入成功后才前移游标；管理进程重启会从该位置续传。首次启用只回填最近 15 分钟 journald 和每个函数日志文件末尾最多 1 MiB，避免意外全量回灌。

## Grafana 子路径服务

管理 API 通过公网 `/grafana` 前缀反向代理 Grafana（`GRAFANA_URL`，默认 `http://127.0.0.1:3000/grafana`）。Grafana 必须以相同子路径提供服务，否则其 HTML 中的 `<base href>` 与静态资源 URL 会指向错误前缀，出现 "Grafana has failed to load its application files" 与连续 404。

- `grafana.ini` 必须设置 `root_url = https://<studio 域名>/grafana/` 且 `serve_from_sub_path = true`。
- 安装器在 Pigsty 安装完成后自动写入上述配置（`configure_grafana_subpath`），并同步修补 Pigsty 的 `grafana.ini.j2` 模板，避免 infra playbook 重跑后回退到 Pigsty 默认的 `/ui/`。
- Management API 二进制升级会事务性修复旧实例的 live 配置、Pigsty 模板和 `GRAFANA_URL`；失败时恢复原文件，并在 Grafana 原本运行时重启服务使配置生效。

## 默认配置

`config.env` 中的默认值：

- `SUPACLOUD_LOGS_ENABLED=true`
- `VICTORIALOGS_DATA_DIR=/var/lib/supacloud/victorialogs`
- `VICTORIALOGS_RETENTION=7d`

`VICTORIALOGS_DATA_DIR` 只能设置为 `/var/lib/supacloud/` 下的非符号链接目录；安装器会拒绝根目录、`..` 路径和符号链接。管理 API 仅读取允许的 unit 和函数日志文件，不挂载或运行任何额外日志采集容器。

主机安装器只注册 `supacloud-victorialogs.service` 这一个新增日志服务。Compose 则通过内部地址 `http://victorialogs:9428` 连接同版本日志库，且不向宿主机暴露 9428。Compose 不读取容器内不存在的 systemd journal；管理 API 继续独立轮询共享的项目函数日志目录，并把游标保存在持久卷中。可用以下命令检查主机服务：

```bash
systemctl status supacloud-victorialogs
curl -fsS http://127.0.0.1:9428/health
```

Edge Function 的函数级运行日志仍写入各项目的 `.logs/<function>.log`，并由管理 API 的函数日志接口读取；内置采集器同时读取这些文件并写入 VictoriaLogs。函数日志路径不依赖 VictoriaLogs 或 Logflare，项目服务日志与 SSE 日志流直接读取 journald。

## 历史主机

旧 Logflare 主机只能通过现有的迁移/清理工具显式处理。新安装调用兼容脚本时固定传入 `--skip-analytics`，不会创建、迁移或重建 Analytics 数据库或容器；不要把旧 Logflare 数据库作为 VictoriaLogs 的数据目录。

## 请求关联与 SLO 指标

Management API 为每个请求生成或验证以下标识，并在响应中回写：

- `x-request-id`：单次请求标识
- `x-supacloud-trace-id`：跨组件追踪标识；优先承接合法 W3C `traceparent`
- `x-supacloud-correlation-id`：业务流程或工作流关联标识

Management API 的 `/metrics` 输出 Prometheus 文本格式。默认适合本机受控
采集；设置 `SUPACLOUD_METRICS_TOKEN` 后必须使用对应 Bearer Token。指标包括
请求总数、5xx 数量、HTTP 状态分布和延迟桶。

建议由 Pigsty/VictoriaMetrics 采集并配置以下最小 SLO：

| SLI | 推荐告警条件 |
| --- | --- |
| Management API 5xx 比例 | 5 分钟窗口 > 1% |
| Management API p95 延迟 | 5 分钟窗口 > 500ms |
| Edge Function 失败率 | 5 分钟窗口 > 2% |
| pgBackRest 最新成功备份年龄 | 超过备份周期的 2 倍 |
| Patroni/数据库复制延迟 | 超过业务 RPO 阈值 |
| VictoriaLogs ingestion delay | 超过 5 分钟 |

告警必须关联 `x-supacloud-trace-id`、租户 project ref 和对应 runbook；
只有 Grafana 面板而没有告警阈值和处置手册，不算 SLO 闭环。
