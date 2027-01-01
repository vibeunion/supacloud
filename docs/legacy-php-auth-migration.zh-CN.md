# 旧版 PHP 用户迁移到 SupaCloud Auth（FerrisKey OIDC）

[English](./legacy-php-auth-migration.md) | [简体中文](./legacy-php-auth-migration.zh-CN.md)

本指南覆盖从旧版 PHP 应用（Laravel、ThinkPHP、WordPress、自定义 PHP session 等）迁移**身份数据**到 SupaCloud 自有认证运行时的流程。它不提供 PHP 运行时、PHP 到 TypeScript 编译器，也不提供第二套认证服务。

> 认证归属：SupaCloud 的认证由 **FerrisKey OIDC 2.1** 运行时负责（多 Realm OIDC、PKCE、JWKS）。早期 GoTrue 兼容的 `/auth/v1/*` 接口属于过渡兼容面；新 PHP 应用不要再自行签发 JWT，也不要再维护独立的 `users/passwords` 表。

## 1. 架构边界

- **不要在 PHP 或 BFF 中再造一套认证。**
  - 不自签 JWT、不另建密码表、不自管 refresh token。
  - BFF/边缘网关只负责按项目 JWKS 校验 SupaCloud/FerrisKey JWT 并转发请求。
- **继续用 SupaCloud 用户 UUID 作为身份主键。**
  - `auth.uid()` 和 RLS 策略都依赖 SupaCloud/FerrisKey 的 `sub` UUID。
  - 业务表应引用该 UUID，而不是旧 PHP 自增 ID。
- **密码只以哈希形式导入。**
  - 不导出明文密码，不把明文密码发给 BFF，也不写入日志或 metadata。
  - 旧 session 只能作为过渡桥接，最终登录统一走边缘/BFF 的 OIDC。

```text
浏览器 / 小程序
        │  OIDC Authorization Code + PKCE
        ▼
BFF（服务端持有 token 的 session cookie） ──► SupaCloud FerrisKey OIDC
        │  Authorization: Bearer <FerrisKey JWT>        │ JWKS
        ▼                                                ▼
SupaCloud Data API / Edge Functions ───────────────► PostgreSQL RLS（auth.uid()）
```

## 2. 导出旧版 PHP 用户

只导出身份字段和密码哈希（例如从通用 `users` 表导出的 CSV/JSONL）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `legacy_id` / `id` | 建议 | 整数或字符串；如果是合法 UUID 会原样保留 |
| `email` | email/phone/ID 至少一个 | 会规范化为小写 |
| `phone` | 可选 | 建议统一为 E.164 格式 |
| `password_hash` / `encrypted_password` / `user_pass` | 可选 | 仅支持 bcrypt；为空表示无密码/SSO 用户 |
| `email_verified`、`phone_verified` | 可选 | 支持布尔值、`0/1` 或时间戳 |
| `roles` | 可选 | 逗号分隔；`:` 会清洗为 `_` 以符合 FerrisKey 角色规则 |
| `created_at` | 可选 | ISO-8601 或 Unix 秒/毫秒 |
| `user_metadata`、`app_metadata` | 可选 | JSON 对象或 JSON 字符串 |
| `deleted`、`is_anonymous`、`banned` | 可选 | 布尔标志 |

> 辅助脚本会拒绝明文 `password` 列。请先导出 `password_hash`（PHP `password_hash(..., PASSWORD_BCRYPT)` 或框架等价字段），并删除明文列。

支持的密码哈希格式（与 FerrisKey bcrypt 导入约束一致）：

- 前缀：`$2a$`、`$2b$`、`$2y$`（PHP `PASSWORD_BCRYPT` 输出的 `$2y$` 可直接接受）
- Cost：`04` 到 `14`
- 总长度：60 字符
- 不支持：Argon2、phpass/WordPress `$P$`/`$H$`、MD5/SHA、明文 → 标记为**需要重置密码**，不会写入产物文件

## 3. 生成并校验迁移产物

```bash
bun --no-env-file scripts/import_legacy_php_users.ts \
  --input ./legacy-users.csv \
  --output-dir ./legacy-import-out \
  --source-name my-legacy-app
```

常用参数：

- `--allow-unsupported-hashes` — 允许包含需要重置密码的用户（否则默认阻塞导入规划）
- `--strict` — 将警告（metadata/created_at 非法等）也视为阻塞项
- `--namespace <uuid>` — 覆盖确定性 UUIDv5 命名空间
- `--help` — 查看全部字段别名和参数

脚本会写出权限为 `0600` 的文件：

| 文件 | 用途 |
| --- | --- |
| `legacy-users.csv` | 供 `ferris-ctl import-supabase-users --realm <project-ref> --input <csv>` 使用（`id,email,encrypted_password,email_verified,created_at`） |
| `migrate-ferriskey-request.json` | 供 `POST /v1/projects/{ref}/auth/migrate-ferriskey` 使用的请求体（`source_users`） |
| `id-map.csv` | `legacy_id,supacloud_user_id,email,phone` 映射，用于外键和回填 |
| `report.json` | 脱敏审计摘要：行数、阻塞项、需重置密码用户、重复/非法原因（不包含密码哈希） |

脚本不会访问网络、不会创建用户、不会修改数据库。只要存在阻塞项，就只写 `report.json` 并以非零状态退出。

### 旧 ID 映射

- 合法的 UUID 旧 ID 会直接保留为 SupaCloud 用户 UUID。
- 数字/字符串旧 ID 使用 UUIDv5 确定性映射（`<source-name>:legacy:<id>`），重复执行结果一致。
- 旧 ID 缺失时回退到 `<source-name>:email:<email>` 或 `<source-name>:phone:<phone>`。
- 请保持 `--source-name` 稳定，修改它会导致派生 UUID 变化。
- 使用 `id-map.csv` 把业务外键和 RLS 辅助列更新为 `supacloud_user_id`。

## 4. 导入 SupaCloud FerrisKey

使用 SupaCloud 已有迁移入口，不要另造密码接口：

1. **在线迁移 API**
   - 将 `migrate-ferriskey-request.json` 提交到 `POST /v1/projects/{ref}/auth/migrate-ferriskey`。
   - 先使用 plan/dry-run 模式检查结果，再开启在线执行。
2. **离线凭据导入**
   - 按 FerrisKey 迁移操作单，使用 `ferris-ctl import-supabase-users --realm <project-ref> --input <csv>...` 导入 `legacy-users.csv`。
   - 导入的 bcrypt 用户由 FerrisKey 认证运行时校验；请用测试账号确认当前部署版本的登录行为及 Argon2id 升级策略。

导入完成后：

- 确认 `auth.users`（或 FerrisKey 用户投影）包含全部映射 UUID 及 email/phone；
- 用真实用户 token 验证 RLS：`auth.uid()` 必须等于映射的 `supacloud_user_id`；
- 先在 staging 项目测试 bcrypt、无密码/OIDC、封禁、需重置密码等账号的登录。

## 5. 迁移 PHP 应用登录链路

旧 PHP 应用推荐做法：

1. **由 BFF/网关处理 OIDC**
   - 对项目 Realm 使用 Authorization Code + PKCE。
   - access/refresh token 只保存在 BFF 服务端 session，浏览器仅拿到 `HttpOnly`、`SameSite` Cookie。
   - 通过 `id-map.csv` 或业务 `profiles` 表把已验证的 `sub` 映射到本地业务记录。
2. **PHP 不签发 token**
   - PHP 应用只从 BFF/session 读取已验证身份，或按 JWKS 校验 SupaCloud JWT；
   - 不再调用 GoTrue 旧密码接口，也不再为新用户维护本地密码哈希。
3. **旧 session 桥接（仅限短期）**
   - 如必须保留现有登录态，可在 BFF 中把旧 Cookie 映射到 SupaCloud UUID，并设置明确过期时间和审计日志；
   - 不要在 SupaCloud 之外重建永久 shadow session 存储。
4. **下线旧认证**
   - 切换完成后删除旧密码登录接口、重置流程和 session 表；
   - 对不支持的哈希用户强制重置密码，并吊销旧会话。

## 6. 安全检查清单

- 生成的 CSV/JSON 含 bcrypt 哈希：限制访问权限（`0600`）、加密保存，并在导入后粉碎删除。
- 不要把密码哈希、service_role key 或 JWT 签名密钥放到前端、日志、`user_metadata`/`app_metadata` 中。
- `service_role` 只能留在服务端；浏览器/小程序使用 publishable key 和用户 JWT。
- 上线前用两个租户/用户验证 RLS；业务处理代码不要用共享 service role 绕过 RLS。
- 修改辅助脚本后运行 `bun test scripts/import_legacy_php_users.test.ts`。

## 7. 相关文档

- [Supabase 零停机平迁与原生微信认证升级指南](./supabase-migration.zh-CN.md)
- [身份认证、OAuth 2.1 / OIDC 与授权边界](./authorization-boundary.zh-CN.md)
- [数据库治理、ZModel RLS 与环境晋级](./database-governance.zh-CN.md)
