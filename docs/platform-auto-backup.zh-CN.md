# 平台自动备份、智能保留与函数清理

[English](platform-auto-backup.md) | [简体中文](platform-auto-backup.zh-CN.md)

SupaCloud 的 `opsd` 内置了平台状态自动维护循环。它不替代 Pigsty/pgBackRest 的物理备份，也不新增第二套恢复执行器，而是补充便携快照、滚动保留与有界的函数版本清理。

## 自动执行内容

每隔 `SUPACLOUD_AUTOBACKUP_INTERVAL_SECS`（默认 6 小时），`opsd` 会：

1. 在检测到可用的 pgBackRest 管理脚本和配置时自动触发物理备份：首次或全量超过 7 天选择 `full`，跨天选择 `diff`，其余选择 `incr`。
2. 在 `/var/lib/supacloud/backups/platform` 生成一份平台快照目录：
   - `database/control-plane.pgdump`：控制面数据库 custom 格式 `pg_dump`，存在 `pg_restore` 时用 `pg_restore --list` 校验；
   - `functions/`：函数发布/配置清单、激活世代日志以及当前活跃版本的不可变制品（优先硬链接；不备份旧版本和仅暂存版本）；
   - `config/`：`/etc/supabase`、运行时快照、租户配置以及可选的 `/opt/supacloud/config.env`，使用私有权限；
   - `manifest.json`：`supacloud.platform-backup.v1` 清单，记录校验和、大小、数据库端点身份（不含密码）、保留策略和警告。
3. 清理过期快照和残留 `.tmp-*` 临时目录。
4. 扫描函数目录，清理能够证明曾激活且严格旧于活跃版本的不可变旧版本，并删除超过 24 小时的 `.pending-*` 暂存目录。

循环是幂等的：如果最新快照距离当前时间小于配置周期，轮询不会重复创建快照。失败快照只在私有临时目录中构建，不会发布成正式快照。创建前会检查最小可用空间（默认 512 MiB），空间不足时失败关闭。

## 配置项

安装器会把以下配置写入 `/etc/supabase/opsd.env`：

```text
SUPACLOUD_AUTOBACKUP_ENABLED=true
SUPACLOUD_AUTOBACKUP_DIR=/var/lib/supacloud/backups/platform
SUPACLOUD_AUTOBACKUP_INTERVAL_SECS=21600
SUPACLOUD_AUTOBACKUP_KEEP_RECENT=4
SUPACLOUD_AUTOBACKUP_HOURLY_HOURS=48
SUPACLOUD_AUTOBACKUP_DAILY_DAYS=14
SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS=8
SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS=6
SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION=20
SUPACLOUD_FUNCTION_CLEANUP_INTERVAL_SECS=21600
SUPACLOUD_PGBACKREST_CONFIG=/etc/supabase/pgbackrest.conf
SUPACLOUD_PGBACKREST_STANZA=db-main
SUPACLOUD_PGBACKREST_USER=postgres
SUPACLOUD_PGBACKREST_BIN=pgbackrest
SUPACLOUD_BACKUP_MANAGER=/opt/supacloud/scripts/lib/backup_manager.sh
```

`SUPACLOUD_AUTOBACKUP_ENABLED=false` 关闭快照与 pgBackRest 自动触发；`SUPACLOUD_FUNCTION_CLEANUP_ENABLED=false` 关闭函数清理。快照目录权限为 `0700`，复制的配置文件和数据库转储权限为 `0600`。备份可能包含密钥，应按数据库备份级别保护。

可通过 `SUPACLOUD_PG_DUMP_BIN`、`SUPACLOUD_PG_RESTORE_BIN` 指定数据库客户端路径；`SUPACLOUD_AUTOBACKUP_CONFIG_PATHS` 支持逗号分隔的额外配置路径。

## 智能保留

快照命名为 `platform-YYYYMMDDTHHMMSSZ`，按 UTC 时间桶选择：

- 始终保留最新 `KEEP_RECENT` 份；
- `HOURLY_HOURS` 内每个 UTC 小时桶保留最新一份；
- `DAILY_DAYS` 内每个 UTC 日桶保留最新一份；
- `WEEKLY_WEEKS` 内每个 7 天桶保留最新一份；
- `MONTHLY_MONTHS` 内每个 UTC 自然月桶保留最新一份。

同一份快照可同时满足多个桶（例如日桶和周桶），因此实际份数小于各阈值之和；清理是确定性的，且绝不删除最新快照。

pgBackRest 默认保留 4 份全量与 14 份差异备份（`repo1-retention-full=4`、`repo1-retention-diff=14`），每次成功备份后由 pgBackRest 自动过期清理。

## 函数版本保留

旧 TypeScript 部署路径曾清理旧版本，但函数部署迁移到 Rust 后该行为没有恢复，导致版本历史无限增长。现在 Rust 在每次激活时追加 `.activation-generations/<slug>/<activation_id>.json`，并在单函数部署或项目发布成功后执行清理。

清理只会在以下条件全部满足时删除版本：

- 版本目录名为正整数，且严格旧于 `.project-release.json`（或旧版 `<slug>.config.json`）中的活跃版本；
- `.activation-generations/<slug>` 或 `_project-release` 日志证明该版本曾激活，且记录中的制品 SHA-256 与 `.supacloud-version.json` 一致；
- 该版本不在最新 `SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION` 个版本内（默认 20，含活跃版本）。

暂存版本、无法证明来源的版本和活跃版本永不删除；来源缺失或格式错误时失败关闭，保留目录。`.pending-*` 暂存目录只在超过配置时间（默认 24 小时）后清理。

## 手动执行与恢复

可通过已安装二进制和环境文件手动执行一次：

```bash
sudo bash -c 'set -a; . /etc/supabase/opsd.env; set +a; \
  /usr/local/bin/supacloud-opsd maintenance --backup'
```

命令输出包含备份、pgBackRest 和函数保留结果的 JSON 报告；只有快照创建或已尝试的 pgBackRest 备份失败时才返回非零退出码。日志见 `journalctl -u supacloud-opsd`。

恢复说明：

```bash
# 控制面元数据（恢复到独立/恢复用数据库，不要盲目原地覆盖）
pg_restore --clean --if-exists --no-owner --no-privileges \
  -d "$RESTORE_DATABASE_URL" \
  /var/lib/supacloud/backups/platform/platform-YYYYMMDDTHHMMSSZ/database/control-plane.pgdump
```

函数与配置文件为快照目录下的普通文件，恢复前请核对 `manifest.json` 校验和。完整集群恢复仍按 [Pigsty 备份与恢复运维](pigsty-backup-operations.zh-CN.md) 使用 pgBackRest/PITR。本快照仅包含控制面逻辑元数据、活跃函数制品和配置文件，不复制用户对象存储、大型前端发布树或异机副本；灾难恢复仍需把备份目录复制到独立位置。
