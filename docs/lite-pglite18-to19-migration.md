# PGlite PostgreSQL 18 → 19 数据目录迁移

SupaCloud Lite 从 PGlite 0.5.x 升级到 0.6.x 时，底层 PostgreSQL 主版本从 18 变为 19。
PGlite 的数据目录是物理 PostgreSQL 目录，**不能**由 PostgreSQL 19 直接打开。
新版 Lite 会在启动前读取 `PG_VERSION`，发现 18 时拒绝打开并提示迁移，而不是让 PGlite
抛出难以理解的初始化错误。

## npm 安装：自动迁移

先停止 Lite，确认已有快照，然后执行：

```bash
bunx supacloud-lite upgrade --project-dir /path/to/project
```

`upgrade` 的顺序是：

1. 创建升级前快照（默认 `.supacloud-lite/backups/pre-upgrade-<timestamp>.tar.gz`）。
2. 用内置的 PGlite 0.5.16（PostgreSQL 18）打开旧目录，通过 `pg_dump` 导出逻辑 SQL。
3. 用当前 PGlite（PostgreSQL 19）在新的临时目录恢复 SQL。
4. 把旧目录保留为 `<data-dir>.pg18-<timestamp>`，把新目录切换为正式数据目录。
5. 继续执行 Lite 的 bootstrap、未应用的 migrations 和 seed。

成功后会打印旧目录路径。确认新数据无误后可以手动删除该备份；它不包含在后续
Lite 快照中。

如果迁移或后续 migration 失败，`upgrade` 会保留升级前快照，按提示执行：

```bash
bunx supacloud-lite snapshot restore <pre-upgrade.tar.gz> --force
```

## 单文件二进制：一次性使用 npm 包迁移

单文件二进制为了保持体积，不内嵌 PostgreSQL 18 的旧 PGlite 与旧扩展。检测到旧目录时
会拒绝启动，并提示执行一次 npm 包的 `upgrade`：

```bash
# 停止当前 Lite 进程
bunx @supacloud/lite upgrade --project-dir /path/to/project

# 迁移完成后继续使用新的单文件二进制
./supacloud-lite start --project-dir /path/to/project
```

迁移只读取项目数据目录和写入 `.supacloud-lite`，不会改动二进制文件。

## 快照兼容性

- 新建快照会记录 PGlite 的 PostgreSQL 主版本。
- 新版 Lite 恢复旧版 PGlite 快照（`PG_VERSION=18`）时会拒绝，提示先用创建该快照的
  Lite 版本恢复，再执行逻辑迁移。
- 回滚到旧版本时，使用旧版 Lite 恢复旧快照即可；物理目录格式与旧版一致。

## 验证

```bash
# 查看数据目录版本
cat /path/to/project/.supacloud-lite/db/PG_VERSION

# 迁移后确认数据和迁移历史
bunx supacloud-lite db check --project-dir /path/to/project
bunx supacloud-lite status --project-dir /path/to/project
```

迁移使用 `--inserts --no-owner --no-privileges`，避免 `COPY FROM STDIN` 和跨环境角色
依赖。大数据库的迁移时间会明显长于普通启动，请预留磁盘空间给新旧两份数据目录。