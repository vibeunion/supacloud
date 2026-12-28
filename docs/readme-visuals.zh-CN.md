# README 架构配图与维护说明

[English](readme-visuals.md) | [简体中文](readme-visuals.zh-CN.md) · [English homepage](../README.md) · [中文首页](../README.zh-CN.md) · [翻译策略](translation-policy.zh-CN.md)

## 唯一事实源

`assets/readme/labels.json` 维护英文、简体中文与西班牙语的配图标签文本，`benchmarks/framework-comparison-latest.json` 保存最新归一化的云端 CI HTTP 框架基准测试中位数。`scripts/readme-diagrams.mjs` 统一掌管 SVG 几何坐标、节点顺序、连线与横向柱状图渲染，`scripts/update-readme-benchmark.mjs` 同步更新三语首页中的 SVG 与 `<!-- benchmark-table:start --> ... <!-- benchmark-table:end -->` 数据表。生成的 12 张 SVG 直接提交入库，使仓库首页无需构建即可离线渲染；图形采用系统字体回退，零脚本、零内嵌字体且零外部远程资源。

| 配图组 | 表达含义 | 严禁暗示 |
| --- | --- | --- |
| `overview.{en,zh-CN,es-ES}.svg` | 完整多项目平台主产品、可选编译期静态应用工程栈与单文件 Standalone 运行时的职责划分 | 三种可互换的发行版或自动等价的部署承诺 |
| `build-runtime.{en,zh-CN,es-ES}.svg` | 编译期静态 AOT 产物与 `@supacloud/host`（`Bun.serve`）运行期及 Stage-2 `derive-binary` 派生档次 | 支持任意 HTTP 框架，或仅靠编译即可替代业务逻辑正确性 |
| `project-storage.{en,zh-CN,es-ES}.svg` | 项目级鉴权与每项目独立独占的外部 S3 绑定 | 桶级后端混用、跨区域自动复制或故障时静默回退共享存储 |
| `framework-benchmark.{en,zh-CN,es-ES}.svg` | 4 核云端 CI Runner 上同契约本地回环 HTTP 校验吞吐与 P95 尾延迟 | 生产全链路 SLA、数据库/TLS/鉴权容量或跨硬件等价表现 |

在仓库根目录使用 Node.js 22 及以上版本执行重生成与一致性校验：

```bash
node scripts/update-readme-benchmark.mjs
node scripts/update-readme-benchmark.mjs --check
node scripts/readme-diagrams.mjs --check
node --test scripts/readme-docs.test.mjs
node scripts/check-readme-docs.mjs
```

在核心框架或运行时包发版后（或在 `main` 分支携带 `sync_readme=true` 手动触发 `workflow_dispatch`），`.github/workflows/framework-comparison.yml` 会通过 `node scripts/update-readme-benchmark.mjs --from-report ...` 归一化最新云端 `report.json`，自动创建或更新 `automation/sync-framework-benchmark` PR。

校验脚本会同步核查三语首页以及核心运维、稳定基线与维护文档：本地 Markdown 链接与标题锚点存在性、非空图像替代文本、英/中/西三语代码块与章节标记完全对齐、基准测试表新鲜度，以及确定性 SVG 卡片文字无越界。

## 提交前视觉核验

提交前请检查全部三语 SVG，确认卡片文字未溢出边框或遮挡箭头与柱条，且在 GitHub 浅色与深色主题下均清晰可读（每张 SVG 均带显式白色底板）。关键架构边界与基准数字同时在图下以 Markdown 正文陈述，保障无障碍可访问性。

## 文档边界

三语首页定位为精炼导航入口，而非完整操作单。详细的安装部署、发布验签、升级观察窗口超时排查及回滚流程统一归档在[平台安装与运维手册](platform-operations.zh-CN.md)与[文档中心](README.zh-CN.md)。请严格区分仓库合入源码、已发布产物与带日期的实机验收记录（合码≠上线）。
