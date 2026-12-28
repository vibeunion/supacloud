# 可观测性、VictoriaLogs 与 Prometheus 指标

[English](observability.md) | [简体中文](observability.zh-CN.md)

SupaCloud 将日志持久化、Prometheus 指标暴露、实时 SSE 日志流以及外部日志投递（Log Drains）直接内建于平台底座，不依赖 Supabase Analytics 或 Logflare。

## 1. 可观测性组件栈与采集拓扑

| 观测面 | 归属组件与端点 | 运维覆盖范围 |
| --- | --- | --- |
| **持久化结构化日志** | **VictoriaLogs** + 进程内及 systemd journal 采集器 | 持久化存储平台级与项目级结构化日志（`database`、`auth`、`rest`、`storage`、`edge_function`、`gateway`）；可通过 Web Console 或 `supacloud project logs` 检索 |
| **实时日志流（SSE）** | `GET /v1/projects/:ref/logs/stream` 与 `data-gateway` `GET /v1/projects/:ref/tail` | 基于 `text/event-stream` 的实时日志追踪，内置单租户并发连接上限及 Bearer/密钥自动脱敏 |
| **控制面与 Saga 指标** | `supacloud-platformd`（`:8080/metrics`）与 `supacloud-opsd`（`:9110/metrics`） | `supacloud_management_http_*` 请求率/5xx/耗时直方图、活跃 `project_mutations` 租约、`supacloud_release_saga_*` 执行结果、`supacloud_backup_*` 备份新鲜度以及 `supacloud_restore_drill_*` 演练状态 |
| **数据面与 Worker 指标** | `supacloud-data-gateway`（`:9112`）、`worker-supervisor`（`:9114/metrics`）、`realtime-gateway`（`:4000/metrics`）、`image-gateway`（`/metrics`） | `pgredis` L1 命中/未命中/驱逐计数、`supacloud_background_*` 执行/失败/排队等待直方图、`supacloud_worker_pool_workers` 隔离检疫仪表盘、`supacloud_log_ingestion_delay_seconds`、`supacloud_realtime_lagging_drops_total` 及媒体渲染耗时 |
| **数据库与边缘网关指标** | Pigsty PostgreSQL / Patroni Exporter 与 Pingap 指标端点 | 连接池饱和度、流复制延迟、WAL 归档新鲜度、TLS 握手耗时与上游 5xx 比例 |

注：Docker Compose（`docker/self-host`）采集的是 Edge Function 与容器标准输出流，而非宿主机每租户 `supacloud-postrust@<ref>` systemd 单元日志；Grafana 作为可选只读看板消费 VictoriaLogs 与 Prometheus 数据。设置 `SUPACLOUD_METRICS_TOKEN` 可强制 `/metrics` 启用 Bearer 鉴权；告警路由可基于 `infrastructure/monitoring/alertmanager.supacloud.yml.example` 配置严重与警告级 Webhook 通知。

## 2. CLI 日志巡检与存储保留治理

```bash
# Project-scoped log queries (developer CLI)
supacloud project logs --log_type edge_function --limit 100
supacloud project logs --log_type database --limit 50

# Host systemd unit logs & disk-watermark GC preview (operator CLI)
npx @supacloud/admin platform logs --unit edge_runtime --limit 100
npx @supacloud/admin platform gc_plan
```

`supacloud-platformd task-output-retention` 与周期性低磁盘水位 GC 会自动清理过期的任务输出日志及已被取代的历史函数构建世代，同时严格保护当前生效的版本指针与审计账本。

## 3. 外部日志投递（External Log Drains）

项目可在 Web Console **Project → Logs → Drains** 配置出站日志投递，将经批量聚合与密钥脱敏的 JSON 日志转发至外部 SIEM 或可观测性后端：

- **通用 HTTPS Webhook**：带自定义请求头与退避重试的批量 NDJSON/JSON `POST` 投递。
- **Datadog Logs**：直连 HTTP 采集接口（自动附加 `ddsource=supacloud`、`service=<component>` 与项目标签）。
- **Grafana Loki**：按 `project_ref`、`log_type`、`level` 流标签写入 `/loki/api/v1/push`。
- **Elasticsearch / OpenSearch**：通过 `/_bulk` NDJSON 接口批量写入索引。

所有出站 Log Drain 目标均强制执行 SSRF 私网与回环 CIDR 阻断，防止租户借助日志投递探测宿主机本机内部守护进程（`:9110`、`:9112`、`:9114`、`:2019`）。

## 4. 零流量兼容层退役遥测

在正式下线兼容桥接层（如传统 JWT API Key 或历史存储路径前缀）之前，应在完整业务周期内持续观测 `supacloud_legacy_api_key_uses_total` 等 Prometheus 计数器归零；分层退役门禁详见[兼容性、弃用诊断与自动退役策略](compatibility-and-deprecation-policy.zh-CN.md)，线上告警排查操作单详见[SLO 告警处置单与请求/任务追踪](request-task-tracing.zh-CN.md)。
