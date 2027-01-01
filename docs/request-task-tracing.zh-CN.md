# SLO 告警处置单与请求/任务全链路追踪

[English](request-task-tracing.md) | [简体中文](request-task-tracing.zh-CN.md)

本手册说明跨 HTTP 请求、持久化 `@Command` 与后台异步队列的端到端追踪上下文及围栏租约传播机制，并给出 `infrastructure/monitoring/supacloud-slo.rules.yml` 全部十项 Prometheus SLO 告警的标准化线上处置单。

## 1. 追踪关联 ID 与围栏令牌传播

1. **边缘入口（`Pingap` -> `data-gateway` / `platformd`）**：校验入站 W3C `traceparent` 与 `x-request-id` 请求头（缺失时自动签发新请求 ID），并在所有 HTTP 响应头及结构化错误信封中原样回显 `x-request-id`。
2. **编译期应用与 `@Command` 持久化账本**：`@supacloud/host` 将 `requestId`、`traceparent` 与已验证身份绑定至 `REQUEST_CONTEXT`（挂载 `telemetry` 时导出 OTLP Span）；`@Command` 在单一数据库事务内将关联 ID 原子写入 `supacloud_commands.execution_receipts` 与 `execution_audit`。
3. **异步任务、定时调度与 Outbox（`worker-supervisor`）**：`202 Accepted` 后台函数准入、PGMQ 消息、`scheduled_function_runs` 与 `webhook_deliveries` 统一携带 `correlation_id`、重试序号以及单调递增的 `fencing_token` 进入 `JOB_CONTEXT` 与 VictoriaLogs 结构化字段。

## 2. Prometheus SLO 故障处置单

<a id="management-errors"></a>
### 控制面 5xx 错误率超限（`#management-errors`）

- **触发条件**：`supacloud-platformd` 或 `supacloud-opsd` 的 5xx 错误比例超出 SLO 误差预算。
- **排查与恢复步骤**：
  1. 执行 `npx @supacloud/admin status` 与 `npx @supacloud/admin platform logs --unit supacloud --limit 100`。
  2. 核查元数据库 PostgreSQL 连通性及磁盘余量（`df -h /pg/data /var/lib/supacloud`）。
  3. 重新发起失败的控制面写操作前，先检查 `project_mutations` 表是否存在阻塞的 `outcome_unknown` 记录或过期围栏租约。

<a id="management-latency"></a>
### 控制面请求延迟升高（`#management-latency`）

- **触发条件**：控制面 HTTP P95/P99 响应耗时超过告警阈值。
- **排查与恢复步骤**：
  1. 区分元数据库锁等待（排查 `pg_stat_activity` 等待队列）与耗时较长的 Release Saga 阶段（如 `supacloud-opsd :9110` 正在执行 `postrust_schema_synced` 或候选函数预热）。
  2. 确认 `supacloud-data-gateway`（`127.0.0.1:9112`）与 Postrust（`:310x`）上的现网租户业务流量未受影响。

<a id="background-failures"></a>
### 后台异步任务失败率升高（`#background-failures`）

- **触发条件**：`supacloud-worker-supervisor`（`:9114`）出现异常升高的执行失败、隔离检疫或 `dead_lettered` 死信比例。
- **排查与恢复步骤**：
  1. 执行 `supacloud project logs --log_type edge_function --limit 100` 拉取函数错误日志。
  2. 核查 Worker 是否因 OOM 或超时死循环触发 `SIGKILL` 进入 `Quarantined` 状态，或被 `503 COMPAT_EPOCH_RETIRED` / 出站域名白名单拦截。
  3. 部署修复后的函数包，并在确认业务 Handler 具备幂等性后再重放 DLQ 死信任务。

<a id="queue-delay"></a>
### 队列消费与调度积压（`#queue-delay`）

- **触发条件**：PGMQ 最老未归档消息存活时长或 `scheduled_jobs` 派发延迟超出阈值。
- **排查与恢复步骤**：
  1. 检查 `worker-supervisor` 活跃槽位占用率与 `429` 公平份额背压计数。
  2. 通过 `supacloud queue list` 排查是否存在单一租户因慢速外部 I/O 或长事务行锁独占槽位。
  3. 扩容 Worker 池并发度，或将超大批处理任务拆分为细粒度幂等 PGMQ 消息。

<a id="backup-freshness"></a>
### 物理备份新鲜度超期（`#backup-freshness`）

- **触发条件**：最近一次通过校验的 `pgBackRest` 物理备份或 `supacloud-opsd` 定时平台备份距今时长超过 RPO 目标。
- **排查与恢复步骤**：
  1. 检查 `pgbackrest info`、PostgreSQL `pg_stat_archiver`（关注 `failed_count`）以及备份磁盘或远端 S3 连通性。
  2. 存储库连通恢复后，执行 `npx @supacloud/admin platform create_backup` 立即触发一次带校验的备份，并确认新鲜度指标复位。

<a id="restore-failure"></a>
### 恢复演练或还原校验失败（`#restore-failure`）

- **触发条件**：逻辑还原或自动化异机恢复演练未通过 Schema、校验和或健康探针验收。
- **排查与恢复步骤**：
  1. 确保现网 DNS 与 Pingap 路由严禁切往任何未完成验收的还原目标。
  2. 审阅还原回执中的偏差明细，核对 `SECRETS_ENCRYPTION_KEY` 一致性、PostgreSQL 19 扩展版本（`pgvector`、`pgmq`）及内置 `pgoutput` 逻辑复制配置与 S3 对象计数后，在干净库上重新执行还原。

<a id="log-ingestion-delay"></a>
### 日志入库与外部投递延迟（`#log-ingestion-delay`）

- **触发条件**：采集器写入 VictoriaLogs 的延迟或丢日志计数上升，或外部 Log Drain 投递队列停滞。
- **排查与恢复步骤**：
  1. 检查 VictoriaLogs 进程状态与磁盘余量；若达到保留水位上限，执行 `npx @supacloud/admin platform gc_plan` 评估空间回收。
  2. 暂停或修复持续返回 4xx/5xx 或连接超时的外部 Webhook / Loki / Datadog 日志接收端。

<a id="release-saga-unknown"></a>
### Release Saga 结果未知状态驻留（`#release-saga-unknown`）

- **触发条件**：`supacloud-opsd`（`:9110/metrics`）上的 `supacloud_release_saga_outcome_unknown_active > 0` 持续达到 5 分钟。
- **排查与恢复步骤**：
  1. 在原 `mutation_id` 完成对账收敛前冻结受影响项目的新发布请求，严禁盲目强清活跃租约。
  2. 访问 `opsd`（`:9110`）的 `GET /v1/projects/:ref/releases/:mutation_id`，结合 `project_mutations` 表与 `/var/lib/supacloud` 下的版本指针（`active-release.json`、`.project-release.json`）核实现场状态。
  3. 确认现网 Postrust Schema 与 Pingap 路由实况后，携带**同一** `mutation_id` 重新提交对账收敛，或在核实一致后执行显式人工回滚。

<a id="worker-quarantine"></a>
### Worker 槽位进入隔离检疫（`#worker-quarantine`）

- **触发条件**：`supacloud-worker-supervisor`（`:9114/metrics`）上的 `supacloud_worker_pool_workers{state="quarantined"} > 0` 持续达到 5 分钟。
- **排查与恢复步骤**：
  1. 执行 `supacloud project logs --log_type edge_function --limit 100` 并检查 `:9114` 的 `GET /internal/pool-metrics`。
  2. 定位引发 `SIGKILL` 检疫隔离的内存暴涨、CPU 死循环或阻塞原生句柄。
  3. 部署修复版本后调用 `POST /internal/retire-worker` 退役隔离槽位，确认 `quarantined` 指标归零。

<a id="realtime-lagging-drops"></a>
### Realtime 慢客户端消息丢弃（`#realtime-lagging-drops`）

- **触发条件**：`supacloud-realtime-gateway`（`:4000/metrics`）上的 `rate(supacloud_realtime_lagging_drops_total[5m]) > 1`。
- **排查与恢复步骤**：
  1. 访问 `http://127.0.0.1:4000/healthcheck` 检查活跃连接数、订阅主题与高频广播租户。
  2. 收窄过宽的 PostgreSQL CDC 逻辑复制发布范围，或降低高频频道单条负载扇出，使弱网移动端/浏览器客户端及时消费。
  3. 若正常客户端亦出现网关侧异常丢包或 `pgoutput` 复制槽停滞，按第 3 节第 1 条执行复制槽巡检与网关恢复。

## 3. 五大高频线上故障三命令紧急止血单

### 1. Realtime `:4000` 异常 → `pgoutput` 逻辑复制槽巡检与网关重启恢复

```bash
sudo -u postgres psql -c "SELECT slot_name, plugin, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal FROM pg_replication_slots;"
sudo systemctl restart supacloud-realtime-gateway.service
curl -fsS http://127.0.0.1:4000/healthcheck
```

### 2. 平台升级观察窗口超时排查

观察窗口超时**不会**终止后台独立运行的临时 systemd 升级单元，也**不代表**升级失败。重试或清理暂存目录前必须先核查单元状态：

```bash
systemctl list-units 'supacloud-upgrade*' --all --no-pager
sudo journalctl -u 'supacloud-upgrade*' -n 120 --no-pager
ls -la /var/lib/supacloud/upgrade* /run/supacloud* 2>/dev/null || true
```

### 3. Pigsty `pg_hba.conf` 重建与 `samerole` 锁死修复

```bash
sudo -u postgres psql -c "SELECT rolname, member::regrole FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname LIKE 'supa_%' ORDER BY 1;"
PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
curl -fsS -H "Authorization: Bearer $MASTER_TOKEN" http://127.0.0.1:8080/v1/system/cluster-login-audit
```

### 4. 吵闹邻居 / 失控租户紧急限流与暂停

```bash
npx @supacloud/admin gateway config --project_ref "$PROJECT_REF" --rate_limit_rps 10
npx @supacloud/admin project pause --project_ref "$PROJECT_REF"
curl -fsS http://127.0.0.1:9112/health
```

### 5. 磁盘高水位（`> 80%`）紧急空间回收

```bash
df -h /pg/data /var/lib/supacloud /var/log
npx @supacloud/admin platform gc_plan && npx @supacloud/admin platform gc_apply
sudo bash scripts/lib/platformd_exec.sh task-output-retention
```
