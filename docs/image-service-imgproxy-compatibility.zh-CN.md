# SupaCloud 图片服务与 imgproxy / imgproxy Pro 兼容性对照

本文说明 SupaCloud 独立 Rust 图片网关（`supacloud-image`，`crates/image-gateway` + `crates/image-core`）对 imgproxy URL 协议、处理选项、Info 接口和部署方式的兼容程度，并给出迁移与差距说明。

## 结论

SupaCloud 图片服务已经实现 imgproxy 的核心 URL 协议和绝大多数日常处理能力：

- 兼容 `/:signature/:options/:source`、`/info/:signature/:options/:source`、`plain`、Base64、`enc` 和 `@ext` / `.ext` 扩展名。
- 兼容 HMAC-SHA256 签名、多组 key/salt、`IMGPROXY_TRUSTED_SIGNATURES`、签名长度、Bearer 鉴权、CORS、`expires`、`hashsum`、`fallback_image_url`、`presets`。
- 支持 HTTP(S)、data URI、本地文件、加密源，以及 S3/MinIO、GCS、Azure Blob、Swift 原生对象源（预签名 URL 仍可用）。
- 支持 JPEG、PNG、WebP、AVIF、HEIC、JXL（外部 `cjxl`）、GIF、BMP、TIFF、ICO 输出，支持 JPEG/PNG/WebP/AVIF/JXL/BMP/TIFF/ICO/SVG/GIF 输入。
- 保留原有 Thumbor 风格 POST API 和管理 API，不改变现有调用方。

它适合作为 imgproxy OSS 的日常替代，也已覆盖主要 imgproxy Pro 能力，尤其是“对象存储 + CDN + 签名缩略图”与音视频衍生处理场景。PDF 通过同一套 URL 协议和 storage 的认证 transform 路由提供（`pdftocairo` / `pdfinfo` 或按需配置的 PDFium），默认渲染第 0 页并支持 `/info` 返回页数。视频通过 `ffmpeg` / `ffprobe` 提供首帧与指定秒数截取（`vts`）、关键帧（`vtk`）、雪碧图拼图（`vtt`）、动图生成（`vta`）及 `/info` 视频元数据（`vm`）。构建按 **标准版（`supacloud-image`，约 16MB，无 ONNX 依赖）** 与 **ONNX 完整版（`supacloud-image-onnx`，`--onnx` 开启）** 双变体发布，用户或部署可通过 `SUPACLOUD_IMAGE_VARIANT=onnx` 自由选择；标准版已经直接包含 imgproxy OSS 与 imgproxy Pro 除 ONNX 之外的能力（几何/水印/编码/PDF/视频/Info 等），ONNX 完整版只额外提供可选 ONNX 检测与分类，不再把 Pro 能力另拆一个版本。离线核心包同样同时内置 `core/bin/supacloud-image` 与 `core/bin/supacloud-image-onnx` 两个二进制，模型文件不随包内置。所有依赖 ONNX 的能力默认关闭，必须同时满足“ONNX 变体构建 + 显式启用 `IMGPROXY_ENABLE_ONNX=1` + 配置对应模型”才生效；仅配置模型路径不会自动开启 ONNX；其余情况下 `do`/`cl`/`dd`/`bd`/`crop_objects`/`g:obj`/`g:objw` 统一显式返回 `422`，不会静默回退为近似算法。

## 兼容目标分层

“100% 兼容”只按下面三层验收，不承诺跟随 imgproxy 无限升级：

- **协议 100%**：URL 形态、签名、鉴权、presets、`expires`/`hashsum`/`raw`/`skip_processing`、错误码。
- **语义 100%**：核心几何、滤镜、水印、编码/质量、Info 核心字段、PDF 页面渲染；Pro 的链式 pipeline、安全选项开关、允许选项白名单与 ONNX 显式开关均按协议对齐。
- **像素 100%**：只覆盖缩放、裁剪、旋转、格式转换、质量这五类；`fill-down`、`trim`、`gravity:obj` 等保持文档化的近似实现；`thumb_hash` 已切换为标准 ThumbHash，`autoquality:dssim` 已切换为自研多尺度 Lab SSIM/DSSIM 实现（兼容 imgproxy autoquality 参数协议；评分公式、感知权重和质量搜索策略独立实现，不保证与 imgproxy Pro 或 dssim-core 数值及输出质量完全一致）。

明确不做 100% 的项目：数字相机 RAW 输入。内部结果缓存（含 `bypass_cache`/`cache_tags`/ETag/Vary）、Prometheus 指标、S3/MinIO/GCS/Azure/Swift 原生源、IPTC/XMP 写回、HEIC 编码、JXL（外部 `cjxl`，`IMGPROXY_JXL_ENCODER_PATH`）、`cp:cmyk` CMYK JPEG 输出（内置 Apache-2.0 `CMYK-to-XYZ.icc`，仅 JPEG 输出）、`preserve_hdr`（16-bit PNG / AVIF/HEIC HDR 线性光管线，支持 resize/format/quality 与 PNG16/AVIF/HEIC/JXL 输出）均已内置；live 差分测试与 Supabase 边界契约测试也已加入仓库。

## URL 与签名

### 处理 URL

```text
/:signature/:options/:source
/info/:signature/:options/:source
```

签名计算方式与 imgproxy 一致：

```text
signature = base64url(HMAC-SHA256(key, salt + path))
```

其中 `path` 是签名之后、查询参数之前的路径。例如：

```text
/rs:fit:300:300/g:ce/plain/http://example.com/image.jpg@webp
```

生成签名：

```ts
import { createHmac } from "node:crypto";

const key = Buffer.from("736563726574", "hex");
const salt = Buffer.from("68656C6C6F", "hex");
const path = "/rs:fit:300:300/g:ce/plain/http://example.com/image.jpg@webp";

const signature = createHmac("sha256", key)
  .update(salt)
  .update(path)
  .digest("base64url");
```

如果配置了 `IMGPROXY_SIGNATURE_SIZE`，取 HMAC 摘要的前 N 字节再做 base64url。

### 源 URL 形式

| 形式 | 示例 | 说明 |
| --- | --- | --- |
| `plain` | `/plain/http://example.com/a.jpg@webp` | 明文 URL，`@webp` 指定输出格式 |
| Base64 | `/aHR0cDovL2V4YW1wbGUuY29tL2EuanBn.webp` | Base64url 源 URL，`.webp` 指定输出格式 |
| `enc` | `/enc/<base64url>` | AES-CBC 加密源 URL，需配置加密 key |
| data URI | Base64 编码后作为源 | 适合小图和内联测试 |
| 本地文件 | `/plain/local://path/to/a.jpg` | 需配置 `IMGPROXY_LOCAL_FILESYSTEM_ROOT` |

本地源必须使用 `plain/local://...`，否则 `local:` 会被解析成处理选项。

### Info 接口

```text
/info/:signature/:source
/info/:signature/:info_options/:source
```

示例：

```text
/info/<signature>/plain/http://example.com/a.jpg
/info/<signature>/exif:0/dominant_colors:1/plain/http://example.com/a.jpg
```

默认返回 `size`、`format`、`dimensions`、`orientation`、`exif` 和 `colorspace`。

## 功能矩阵

图例：`是` 表示已支持；`近似` 表示行为接近但算法或边界不同；`部分` 表示只覆盖常见子集；`否` 表示未实现。

### 源与访问控制

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| HTTP(S) 源 | 是 | 是 | 是 | 支持重定向、超时、User-Agent |
| data URI 源 | 是 | 是 | 是 | |
| 本地文件源 | 是 | 是 | 是 | 需 `IMGPROXY_LOCAL_FILESYSTEM_ROOT` |
| `plain` / Base64 / `enc` 源 | 是 | 是 | 是 | `enc` 使用 AES-CBC |
| S3 原生源 | 是 | 是 | 是 | `s3://bucket/key`；也可用预签名 URL |
| GCS 原生源 | 是 | 是 | 是 | `gs://bucket/key` |
| Azure Blob 原生源 | 否 | 是 | 是 | `az://container/key` / `azure://`；SharedKey 或 SAS |
| OpenStack Swift 原生源 | 否 | 是 | 是 | `swift://container/key` |
| `IMGPROXY_BASE_URL` | 是 | 是 | 是 | |
| `IMGPROXY_ALLOWED_SOURCES` | 是 | 是 | 是 | 支持 `*` 通配 |
| 环回/私网/链路本地 SSRF 开关 | 是 | 是 | 是 | 默认均关闭（`false`），内网/回环源站需显式放行 |
| 源 URL 加密 | 是 | 是 | 是 | `IMGPROXY_SOURCE_URL_ENCRYPTION_KEY` |
| 源大小/分辨率限制 | 是 | 是 | 是 | |
| 重定向次数限制 | 是 | 是 | 是 | 默认最多 10 次（`IMGPROXY_MAX_REDIRECTS`，0–50） |

### 签名、鉴权与缓存

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| HMAC-SHA256 签名 | 是 | 是 | 是 | |
| 多组 key/salt | 是 | 是 | 是 | 逗号分隔 |
| `IMGPROXY_TRUSTED_SIGNATURES` | 是 | 是 | 是 | |
| `IMGPROXY_SIGNATURE_SIZE` | 是 | 是 | 是 | 1-32 字节 |
| Bearer 鉴权 | 是 | 是 | 是 | `IMGPROXY_SECRET` |
| CORS | 是 | 是 | 是 | `IMGPROXY_ALLOW_ORIGIN` |
| `expires` | 是 | 是 | 是 | 过期返回 404 |
| `hashsum` | 是 | 是 | 是 | MD5/SHA1/SHA256/SHA512；`raw` 流式不校验 |
| `fallback_image_url` | 是 | 是 | 是 | 源失败时返回兜底图 |
| `presets` / `IMGPROXY_ONLY_PRESETS` | 是 | 是 | 是 | 支持 `default` 预设 |
| `raw` | 是 | 是 | 是 | 流式返回源文件 |
| `skip_processing` | 是 | 是 | 是 | 按源格式跳过 |
| `cachebuster` | 是 | 是 | 是 | 参与签名并进入内部缓存键 |
| `bypass_cache` / `cache_tags` | 是 | 是 | 是 | 需 `IMGPROXY_ALLOW_BYPASS_CACHE=true` 才允许 `bypass_cache` |
| `Cache-Control` | 是 | 是 | 是 | `IMGPROXY_CACHE_CONTROL` |
| 内部结果缓存 | 是 | 是 | 是 | 内存 LRU（默认 64MiB），支持 ETag/`If-None-Match`/Vary |
| Prometheus 指标 | 是 | 是 | 是 | `GET /metrics`，默认关闭（`IMGPROXY_PROMETHEUS_ENABLED=true` 开启） |

### 尺寸与几何

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| `fit` / `fill` / `fill-down` / `force` / `auto` | 是 | 是 | 是 | `fill-down` 为近似实现 |
| `enlarge` | 是 | 是 | 是 | |
| `extend` / `extend_aspect_ratio` | 是 | 是 | 是 | |
| `width` / `height` / `min-width` / `min-height` | 是 | 是 | 是 | |
| `zoom` / `dpr` | 是 | 是 | 是 | 支持 `z:x` 与 `z:x:y` 独立缩放；`dpr` 影响尺寸与偏移 |
| `gravity` 基础方向 | 是 | 是 | 是 | `no/so/ea/we/noea/nowe/soea/sowe/ce/fp` |
| `gravity:sm` 智能裁剪 | 是 | 是 | 是 | 基于 saliency |
| `gravity:obj` / `objw` | 否 | 是 | 按需（ONNX） | 需显式开启 ONNX 与检测模型；支持类别、权重、`all` 伪类与 `objects_position`；未开启返回 422，不再回退 saliency |
| `crop` / `crop_aspect_ratio` | 是 | 是 | 是 | 支持 `crop_aspect_ratio` 的 `enlarge` 参数 |
| `objects_position` | 否 | 是 | 按需（ONNX） | 调整检测对象在裁剪区域中的位置，缺省 `ce` |
| 链式 pipeline（`-`） | 否 | 是 | 是 | 支持多段 `-` 分隔 pipeline 顺序处理；`IMGPROXY_MAX_CHAINED_PIPELINES` 可限制段数 |
| `trim` | 是 | 是 | 近似 | 角点平均色作为背景 |
| `padding` | 是 | 是 | 是 | |
| `background` / `background_alpha` | 是 | 是 | 是 | |
| `rotate` / `flip` / `auto_rotate` | 是 | 是 | 是 | 旋转按 90 度步进 |
| `resizing_algorithm` | 是 | 是 | 是 | 映射到 `fast_image_resize` filter |
| `max_result_dimension` | 是 | 是 | 是 | |

### 滤镜与水印

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| `brightness` / `contrast` / `saturation` | 是 | 是 | 是 | |
| `hue` / `modulate` | 部分 | 部分 | 是 | HSL 色相旋转与亮度/饱和度/色相三元组 |
| `bitdepth` | 部分 | 部分 | 是 | 1–8 位每通道色彩深度量化 |
| `blur` / `sharpen` / `pixelate` | 是 | 是 | 是 | |
| `unsharp_masking` | 是 | 是 | 是 | |
| `monochrome` / `duotone` | 是 | 是 | 是 | |
| `colorize` / `gradient` | 是 | 是 | 是 | |
| `blur_areas` | 是 | 是 | 是 | 坐标为 0-1 相对值 |
| `progressive_blur` | 视版本 | 是 | 是 | 方向 0-3，支持起止位置 |
| `grayscale` / `invert` | 是 | 是 | 是 | |
| 图片水印 | 是 | 是 | 是 | URL、请求体及 `IMGPROXY_WATERMARK_DATA`/`_PATH`/`_URL` 配置；支持 `IMGPROXY_WATERMARK_OPACITY` 基础透明度 |
| 文字水印 | 是 | 是 | 是 | 支持 Pango 富文本子集（`<b>`/`<i>`/`<u>`/`<s>`/`<tt>`/`<span>` 前景背景色、透明度、字号、字重、斜体） |
| 水印位置/偏移/缩放/透明度 | 是 | 是 | 是 | |
| 水印平铺 | 是 | 是 | 是 | `re` / `ch` |
| 水印旋转 | 是 | 是 | 是 | 支持任意角度顺时针旋转（90 度倍数精确，其余角度双线性插值） |
| 水印阴影 | 是 | 是 | 近似 | |
| 水印宽高 | 是 | 是 | 是 | |
| Pango 富文本水印 | 是 | 是 | 部分 | 通过 `cosmic-text` 原生支持常见 Pango 标签、字体属性与前景色/高亮背景 |

### 编码与质量

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| JPEG 输出 | 是 | 是 | 是 | |
| PNG 输出 | 是 | 是 | 是 | |
| WebP 输出 | 是 | 是 | 是 | |
| AVIF 输出 | 是 | 是 | 是 | |
| GIF 输出 | 是 | 是 | 是 | 支持单帧与多帧动画输出 |
| BMP / TIFF / ICO 输出 | 是 | 是 | 是 | |
| HEIC 输出 | 是 | 是 | 是 | 内置纯 Rust `heifer` 编码器 |
| JXL 输出 | 是 | 是 | 是 | 通过外部 `cjxl`（`IMGPROXY_JXL_ENCODER_PATH`），缺失时返回 `422` |
| SVG 输入 | 是 | 是 | 是 | 可注入 CSS |
| PDF 输入 | 否 | 是 | 是 | `pdftocairo` 栅格化；`page` 从 0 开始 |
| 视频输入 | 是 | 是 | 是 | `ffmpeg` 提取首帧封面、`vts` 指定秒数、`vtk` 关键帧、`vtt` 雪碧图与 `vta` WebP/GIF 动图 |
| `quality` / `format_quality` | 是 | 是 | 是 | `q:0` 回退到 `IMGPROXY_QUALITY`/`format_quality`；显式 `q` 优先生效 |
| `autoquality` | 是 | 是 | 部分 | 支持 `none`/`size`/`dssim`/`ml`；`dssim` 使用自研多尺度 CIE L*a*b* SSIM/DSSIM（`1/SSIM-1`，不引入 AGPL 依赖，采用线性光分数重叠降采样、8×8 裁剪/归一化盒窗口、L/a/b/alpha 权重与二分质量搜索；与 imgproxy Pro/dssim-core 不保证数值等价）。`dssim`/`ml` 仅支持 JPEG/WebP/AVIF，动画多帧、PNG/GIF/BMP/TIFF/ICO 与 `mb` 组合显式返回 `422`；显式 `q`/`fq` 被 aq 覆盖；二分搜索保留精确 `min`/`max` 边界；`ml` 默认显式返回 `422`，仅在设置 `IMGPROXY_AUTOQUALITY_ML_FALLBACK=true` 时显式回退 `dssim` |
| `max_bytes` | 是 | 是 | 是 | |
| `bypass_cache` / `cache_tags` | 是 | 是 | 是 | `bypass_cache` 需 `IMGPROXY_ALLOW_BYPASS_CACHE=true`，否则 `422`；`cache_tags` 按 `IMGPROXY_CACHE_TAGS_FORMAT` 写入 `x-amz-meta-cache-tag` / `Cache-Tag` |
| 内部结果缓存 / ETag / Vary | 是 | 是 | 是 | 内存 LRU（`IMGPROXY_INTERNAL_CACHE_MAX_BYTES` 默认 64MiB），支持 `If-None-Match` → `304`、`HEAD` 与 `Vary: Accept` |
| Prometheus 指标 | 是 | 是 | 是 | `GET /metrics`（`IMGPROXY_PROMETHEUS_ENABLED=true` 显式开启，默认关闭；无内置鉴权，生产需在网络层限制访问） |
| S3 / MinIO 原生源 | 是 | 是 | 是 | `s3://bucket/key`，AWS SigV4、path/virtual-host style、`IMGPROXY_S3_ALLOWED_BUCKETS` 白名单 |
| `jpeg_options` | 是 | 是 | 是 | 支持 `progressive`（SOF2）、`no_subsample`（4:4:4）、优化 Huffman 表及量化表 |
| `png_options` | 是 | 是 | 是 | 支持 Adam7 `interlaced` 与量化调色板（含二者组合） |
| `webp_options` | 是 | 是 | 是 | 支持 `lossy`/`near_lossless`/`lossless`、effort、色调自适应及 preset |
| `avif_options` | 是 | 是 | 部分 | 支持 4:2:0 子采样 |
| `strip_metadata` / `strip_color_profile` / `color_profile` | 是 | 是 | 是 | 支持 EXIF 剥离与保留（含自动旋转方向归一化）、`keep_copyright`、源 ICC 保留（`scp:0`）、Display P3/AdobeRGB/BT.2020/sRGB ICC 回写及 `cp:cmyk` CMYK JPEG 输出（按 GCR 数学分色并内嵌内置 Apache-2.0 `CMYK-to-XYZ.icc`，不是完整 ICC CMM 设备链接转换；非 JPEG 输出显式返回 422）；未知 profile 显式返回 422 |
| `preserve_hdr` | 是 | 是 | 部分 | `ph:1` / `IMGPROXY_PRESERVE_HDR=true` 启用线性光 HDR 管线：支持 16-bit PNG、AVIF/HEIC HDR 输入与 PNG16/AVIF/HEIC/JXL 输出、resize；复杂滤镜/裁剪/水印与不支持的输出格式显式返回 422 |
| `enforce_thumbnail` | 是 | 是 | 是 | 从 JPEG EXIF IFD1 提取内嵌缩略图；无缩略图时回退主图 |
| 输出 `dpi` | 是 | 是 | 是 | 写入 PNG `pHYs` 与 JPEG JFIF density；PDF 仍用于栅格化 DPI |

### Info 接口

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| `size` / `format` / `dimensions` / `orientation` | 是 | 是 | 是 | |
| `exif` | 是 | 是 | 是 | 支持 `exif:1:1` 输出规范字段名 |
| `colorspace` | 是 | 是 | 是 | 解析源图像 ICC 轮廓（`display-p3`、`adobe-rgb`、`bt2020`、`srgb` 等） |
| `dominant_colors` | 是 | 是 | 是 | 量化近似 |
| `iptc` / `xmp` | 视版本 | 是 | 是 | 解析 JPEG APP13/APP1、PNG `iTXt`/`tEXt`、WebP `XMP ` 与 TIFF IPTC 标签 |
| `video_meta` | 否 | 是 | 是 | 通过 `ffprobe` 返回视频尺寸、封装格式、时长与编码 |
| `detect_objects` / `classify` | 否 | 是 | 按需（ONNX） | 需显式开启 ONNX 与模型；支持 `cl:top_k:class...`、分类阈值/归一化/布局及类别过滤；返回 `objects`（相对坐标 + `class_name`）与 `classes`；未开启返回 422 |
| `bands` / `sample_format` / `pages_number` | 视版本 | 是 | 是 | 返回通道数、样本格式与页/动画帧数 |
| `alpha` / `has_transparency` | 视版本 | 是 | 是 | `a:1` 检查 alpha 通道，`a:1:1` 额外检查实际透明像素 |
| `crop` / `objects_position` | 否 | 是 | 是 | 返回相对裁剪坐标；`obj`/`objw` 需 ONNX |
| `palette` / `average` | 视版本 | 是 | 是 | 调色板量化（2–256 色）与平均色（可忽略全透明像素） |
| `thumb_hash` / `perceptual_hash` / `calc_hashsums` | 视版本 | 是 | 是 / 近似 / 是 | `thumb_hash` 使用标准 ThumbHash（MIT `thumbhash` crate，21–25 字节十六进制，超过 100px 先等比缩放）；`perceptual_hash` 为 dHash；`chs` 支持 md5/sha1/sha256/sha512 |
| `page` / `vts` / `vtk` / `expires` / `hashsum` / `max_*` | 视版本 | 是 | 是 | 支持多页 Info 选页、过期/哈希校验及安全选项开关限制 |
| `blurhash` | 视版本 | 是 | 是 | 纯 Rust 实现 `bh` / `blurhash`（支持 `bh:1` 与 `bh:x:y` 1–9 分量） |

### imgproxy Pro 专属能力与构建变体

| 能力 | SupaCloud | 行为 |
| --- | --- | --- |
| ONNX 物体检测 / 分类 | 按需且默认关闭 | 使用 `bash scripts/build_supacloud_image.sh --all` 构建 `supacloud-image-onnx`（或 `SUPACLOUD_IMAGE_VARIANT=onnx`），并显式设置 `IMGPROXY_ENABLE_ONNX=1` 后生效（仅配置 `IMGPROXY_OBJECT_DETECTION_NET` / `IMGPROXY_CLASSIFICATION_NET` 不会自动开启）；标准版、关闭开关或缺少模型均返回 422 |
| `gravity:obj` / `objw` | 按需（ONNX） | 按检测框、类别权重与 `objects_position` 裁剪；支持 `all` 伪类与类别文件默认权重；未开启 ONNX 返回 422；无检测结果时按 `IMGPROXY_OBJECT_DETECTION_FALLBACK_TO_SMART_CROP` 回退 saliency/center |
| `crop_objects` | 按需（ONNX） | 支持 `scale_factor` 与类别过滤，裁剪到所有检测对象包围盒；未开启 ONNX 返回 422 |
| `blur_detections` | 按需（ONNX） | 仅模糊匹配类别的检测区域；未开启 ONNX 返回 422，无匹配对象时不修改图像 |
| `draw_detections` | 按需（ONNX） | 按类别绘制边框、类别名与置信度标签；未开启 ONNX 返回 422 |
| ONNX 检测模型类型 | 部分 | 支持 `yolox`（自动识别 `[1,N,5+C]` raw grid 输出及 decoded/flat N×6）、`yolov4`/`yolov5`/`yolov6`/`yolov7`/`yolov8`/`yolov9`/`yolov10`/`yolov11`/`yolo-nas` 常见矩阵输出；支持置信度阈值、NMS、`swap_rb`、归一化/布局/letterbox、输出 schema、类别文件；小模型 ORT 端到端测试位于 `crates/image-core/tests/onnx_models.rs` 与 `crates/image-gateway/tests/onnx_models.rs` |
| 视频生成（`vts` / `vtk` / `vtt` / `vta`） | 是 | 支持指定秒数、关键帧抽样、雪碧图拼图（`vtt`）与动图（`vta`） |
| C2PA | 是 | 支持 `/info` 解析与处理保留 |
| `max_animation_frames` / `max_animation_frame_resolution` | 是 | 强制限制帧数与单帧分辨率，超限返回 422 |

#### ONNX 模型契约与测试夹具

- 测试夹具位于 `crates/image-core/tests/fixtures/onnx/`，由 `supacloud-platformd generate-onnx-fixtures` 原生确定性编码生成；CI 通过真实 ONNX Runtime 执行：
  - YOLOX matrix `[1,10,6]`、YOLOX raw grid `[1,21,6]`（自动 grid/exp 解码、letterbox 坐标反变换）；
  - YOLOv8 attr-major `[1,6,10]` + `swap_rb`；
  - NCHW/ImageNet 分类 logits、NHWC/half 分类概率、class-pairs 布局。
- 网关端到端测试覆盖 `/info` 的 `do`/`cl`/`crop`、`g:obj`/`c_obj`/`dd`/`bd`、类别过滤、多页 GIF 选页检测以及 ONNX 显式开关返回 `422`。
- 真实预训练权重（YOLOX/YOLOv8n/MobileNetV2）体积较大，不进入仓库与核心离线包；模型权重应独立打包并携带 source/version/sha256/license 清单。ONNX Runtime 许可说明见根目录 `ONNX-RUNTIME-NOTICE.txt`。

## 动画与多页

| 能力 | SupaCloud | 说明 |
| --- | --- | --- |
| GIF 解码与编码 | 是 | 支持完整多帧 GIF 变换与动画重编码 |
| 动画 WebP 解码与编码 | 是 | 支持动画 WebP 多帧变换、与 GIF 互转及循环次数保留 |
| `page` / `pages` | 是 | `pg` 支持 PDF、多页 TIFF、GIF 与 WebP（0 基）；`pgs` 支持控制保留动画帧数（超范围或单页栅格图传 `pg>0` 返回 422） |
| `disable_animation` | 是 | 输出单帧（默认第 0 帧或指定 `pg`） |
| 多页 TIFF | 是 | 支持 `pg:N` 选择任意页并在 `/info` 中返回 `pages` |

## Candle 视觉模型可选能力与显式开关（兼容 `onnx` feature 名）

视觉推理不进入核心默认依赖，也不再加载任意第三方 `.onnx` 文件；改为纯 Rust **Candle**（`candle-core` + `candle-nn`）内置固定架构 + `.safetensors` 权重，支持零 glibc 静态 musl CPU 发布，也可按需通过 `--features cuda` / `--features metal` 开启 GPU 加速：

1. **构建隔离**：默认构建 `supacloud-image` 不编译推理引擎；完整版通过 `bash scripts/build_supacloud_image.sh --onnx`（或 `--all`）产出 `supacloud-image-onnx`（Cargo feature `candle` 为 `onnx` 别名）。
2. **运行时开关**：即使使用完整版，也必须显式设置 `IMGPROXY_ENABLE_ONNX=1`；仅配置 `IMGPROXY_OBJECT_DETECTION_NET` / `IMGPROXY_CLASSIFICATION_NET` 不会自动开启。显式设置 `IMGPROXY_ENABLE_ONNX=0` 或未设置均保持关闭。
3. **内置架构与权重格式**（仅支持 `.safetensors`，旧 `.onnx` 文件会返回 `422`）：
   - **物体检测**：`YOLOv8`（`yolov8n/s/m/l/x` 与 `auto`，权重布局兼容 HuggingFace `lmz/candle-yolo-v8` `.safetensors`）。
   - **图像分类**：`ResNet`（`resnet18/34/50/101/152`）与 `ConvNeXt`（`convnext-{atto,femto,pico,nano,tiny,small,base,large,xlarge,huge}`，含 v1 `gamma` 与 v2 GRN），通过 `IMGPROXY_CLASSIFICATION_NET_TYPE` 指定或默认 `auto` 自动识别。
4. **能力独立**：物体检测与分类分别需要各自的模型路径；`do`/`cl`/`dd`/`bd`/`crop_objects`/`g:obj`/`g:objw`（及与它们联用的 `objects_position`）在对应能力未就绪时统一返回 `422`，不会降级为 saliency 或全图模糊。
5. **推荐模型配置**（保留 imgproxy 环境变量名，同时兼容旧别名 `IMGPROXY_OBJECT_DETECTION_MODEL` / `IMGPROXY_CLASSIFICATION_MODEL`）：
   - 物体检测：`IMGPROXY_OBJECT_DETECTION_NET`、`IMGPROXY_OBJECT_DETECTION_NET_TYPE`（默认 `yolov8`）、`IMGPROXY_OBJECT_DETECTION_NET_SIZE`（默认 `416`，内部按 32 向上对齐）、`IMGPROXY_OBJECT_DETECTION_CLASSES`（每行一个类名，可写 `person=2` 默认权重）、`IMGPROXY_OBJECT_DETECTION_CONFIDENCE_THRESHOLD`、`IMGPROXY_OBJECT_DETECTION_NMS_THRESHOLD`、`IMGPROXY_OBJECT_DETECTION_SWAP_RB`、`IMGPROXY_OBJECT_DETECTION_FALLBACK_TO_SMART_CROP`。
   - 图像分类：`IMGPROXY_CLASSIFICATION_NET`、`IMGPROXY_CLASSIFICATION_NET_TYPE`（默认 `auto`）、`IMGPROXY_CLASSIFICATION_CLASSES`、`IMGPROXY_CLASSIFICATION_NET_SIZE`（默认 `224`）、`IMGPROXY_CLASSIFICATION_THRESHOLD`、`IMGPROXY_CLASSIFICATION_NORMALIZATION`（默认 `imagenet`）、`IMGPROXY_CLASSIFICATION_LAYOUT`（默认 `nchw`，Candle 内部固定 NCHW）。
   - 公共：`IMGPROXY_ONNX_THREADS`（通过 Rayon 线程池控制单次推理线程数，不会分裂模型缓存）与 `IMGPROXY_ONNX_MAX_CONCURRENCY`（控制并发推理数，已加载模型通过 `Arc` 无锁共享）。

## 配置项

图片服务通过环境变量配置，systemd 部署写入 `/etc/supabase/image-service.env`。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IMGPROXY_KEY` | 空 | 十六进制 key，多组用逗号分隔；为空时不校验签名 |
| `IMGPROXY_SALT` | 空 | 十六进制 salt，数量必须与 key 一致 |
| `IMGPROXY_SIGNATURE_SIZE` | `32` | 签名字节数，1-32 |
| `IMGPROXY_TRUSTED_SIGNATURES` | 空 | 免校验签名，逗号分隔 |
| `IMGPROXY_SECRET` | 空 | Bearer 鉴权密钥 |
| `IMGPROXY_ALLOWED_SOURCES` | 空 | 源 URL 白名单，支持 `*` 通配 |
| `IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES` | `false` | 允许 `127.0.0.0/8`、`::1`（原生 S3/对象源 endpoint 同样受控） |
| `IMGPROXY_ALLOW_LINK_LOCAL_SOURCE_ADDRESSES` | `false` | 允许 `169.254.0.0/16`、`fe80::/10` |
| `IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES` | `false` | 允许私网与 CGNAT/ULA（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`、`fc00::/7`）；内网 MinIO/Garage 需显式设为 `true` |
| `IMGPROXY_LOCAL_FILESYSTEM_ROOT` | 空 | 本地源根目录，为空则禁用 |
| `IMGPROXY_SOURCE_URL_ENCRYPTION_KEY` | 空 | `enc` 源的 AES key，16/24/32 字节 |
| `IMGPROXY_BASE_URL` | 空 | 相对源 URL 的前缀 |
| `IMGPROXY_LEGACY_COMPAT_PREFIX` | 空 | 旧 OSS/七牛查询参数兼容路由前缀（如 `/legacy`）；为空关闭，必须与 `_SOURCE` 同时配置 |
| `IMGPROXY_LEGACY_COMPAT_SOURCE` | 空 | 兼容路由映射的源基础地址（如 `s3://bucket`、`https://origin/prefix`），对象 key 追加其后，仍受 `IMGPROXY_ALLOWED_SOURCES` 等源安全配置约束 |
| `SUPACLOUD_MEDIA_TOOLS_DIR` | `/opt/supacloud/media-tools` | 静态媒体工具包根目录；未显式覆盖路径时自动探测其下 `bin/ffmpeg`、`bin/ffprobe` 与 `fonts/NotoSansCJKsc-Regular.otf` |
| `IMGPROXY_PDFIUM_LIBRARY_PATH` | 空 | 仅在自定义 glibc `--features pdfium` 构建中加载 `libpdfium.so`；默认纯 Rust/静态 musl 构建（内置 `hayro`）会忽略该变量并记录启动告警，不会阻断 PDF 渲染 |
| `IMGPROXY_PDF_RENDERER_PATH` | `pdftocairo` | 外部 PDF 页面栅格化程序路径 |
| `IMGPROXY_PDF_INFO_PATH` | `pdfinfo` | 外部 PDF 页数检测程序路径 |
| `IMGPROXY_FFMPEG_PATH` | `ffmpeg`（或 `{SUPACLOUD_MEDIA_TOOLS_DIR}/bin/ffmpeg`） | 视频截帧/雪碧图/动图程序路径 |
| `IMGPROXY_FFPROBE_PATH` | `ffprobe`（或 `{SUPACLOUD_MEDIA_TOOLS_DIR}/bin/ffprobe`） | 视频尺寸、时长、编码元数据检测路径 |
| `IMAGE_WATERMARK_FONT_PATH` | 空（自动探测 `{SUPACLOUD_MEDIA_TOOLS_DIR}/fonts/NotoSansCJKsc-Regular.otf`） | 文字水印字体文件路径 |
| `IMGPROXY_MEDIA_MAX_CONCURRENCY` | `4` | PDF/视频渲染全局并发信号量上限（最小 `1`） |
| `IMGPROXY_MEDIA_QUEUE_TIMEOUT_MS` | `5000` | PDF/视频信号量排队超时毫秒数（最小 `100`，饱和超时返回 `503` + `Retry-After: 2`） |
| `IMGPROXY_MEDIA_PROCESS_TIMEOUT` | `30` | PDF/视频渲染子进程超时秒数 |
| `IMGPROXY_PRESETS` | 空 | 内联预设，`name=options`，逗号分隔 |
| `IMGPROXY_PRESETS_SEPARATOR` | `,` | 内联预设分隔符 |
| `IMGPROXY_PRESETS_PATH` | 空 | 预设文件路径，每行 `name=options` |
| `IMGPROXY_ONLY_PRESETS` | `false` | 只允许预设选项 |
| `IMGPROXY_ALLOWED_PROCESSING_OPTIONS` | 空 | 允许的处理选项白名单（逗号分隔，预设内选项不受限） |
| `IMGPROXY_ALLOWED_INFO_OPTIONS` | 空 | 允许的 Info 选项白名单（逗号分隔，预设内选项不受限） |
| `IMGPROXY_ALLOW_SECURITY_OPTIONS` | `false` | 是否允许 URL 覆盖 `max_src_*`/`max_animation_*`/`max_result_dimension` 安全限制；默认拒绝 |
| `IMGPROXY_MAX_REDIRECTS` | `10` | 源请求最大重定向次数 |
| `IMGPROXY_PREFERRED_FORMATS` | `jpeg,png,gif` | 未显式指定输出格式时的优先格式列表 |
| `IMGPROXY_AUTO_WEBP` / `IMGPROXY_ENFORCE_WEBP` | `false` | 按 `Accept` 自动选择/强制 WebP；兼容旧别名 `IMGPROXY_ENABLE_WEBP_DETECTION` |
| `IMGPROXY_AUTO_AVIF` / `IMGPROXY_ENFORCE_AVIF` | `false` | 按 `Accept` 自动选择/强制 AVIF；兼容旧别名 `IMGPROXY_ENABLE_AVIF_DETECTION` |
| `IMGPROXY_MAX_CHAINED_PIPELINES` | `0` | 最大 pipeline 数量；0 使用安全上限 16（硬上限 16） |
| `IMGPROXY_PRESERVE_HDR` | `false` | 启用 `preserve_hdr` 线性光 HDR 处理管线 |
| `IMGPROXY_QUALITY` | `80` | 默认质量 |
| `IMGPROXY_FORMAT_QUALITY` | 空 | 例如 `jpeg=75,webp=80` |
| `IMGPROXY_AUTOQUALITY_METHOD` | `none` | `none`/`size`/`dssim`/`ml`（`ml` 需显式 `IMGPROXY_AUTOQUALITY_ML_FALLBACK=true` 才回退 `dssim`） |
| `IMGPROXY_AUTOQUALITY_TARGET` / `_MIN` / `_MAX` / `_ALLOWED_ERROR` | `0.02` / `70` / `80` / `0.002` | Autoquality 默认参数；`dssim`/`ml` 接受 `metric <= target + allowed_error` 的最小整数质量 |
| `IMGPROXY_AUTOQUALITY_DSSIM_MAX_DIMENSION` | `1024` | DSSIM 比较金字塔最长边上限（64–4096），在进入编码循环前只准备一次原图参考金字塔 |
| `IMGPROXY_INTERNAL_CACHE_MAX_BYTES` / `_MAX_ENTRY_BYTES` / `_TTL_SECONDS` | `67108864` / `16777216` / `3600` | 内部结果缓存预算、单条上限与 TTL；`0` 关闭缓存 |
| `IMGPROXY_ALLOW_BYPASS_CACHE` | `false` | 是否允许 URL `bc`/`bypass_cache` 选项 |
| `IMGPROXY_S3_ENDPOINT` | 空 | S3/MinIO endpoint，如 `http://minio:9000` 或 `https://s3.amazonaws.com` |
| `IMGPROXY_S3_REGION` | `us-east-1` | SigV4 region |
| `IMGPROXY_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` / `_SESSION_TOKEN` | 空 | S3 凭据 |
| `IMGPROXY_S3_PATH_STYLE` | `true` | `true` 为 MinIO path-style，`false` 为 virtual-host style |
| `IMGPROXY_S3_ALLOWED_BUCKETS` | 空 | 允许的 bucket 白名单（逗号分隔），空为允许所有已配置凭据可访问的 bucket |
| `IMGPROXY_GCS_ENDPOINT` / `_ACCESS_TOKEN` / `_ALLOWED_BUCKETS` | 默认 GCS endpoint / 空 / 空 | GCS `gs://` 原生源，Bearer token 鉴权 |
| `IMGPROXY_AZURE_ENDPOINT` / `_ACCOUNT` / `_KEY` / `_SAS_TOKEN` / `_ALLOWED_CONTAINERS` | 空 / 空 / 空 / 空 / 空 | Azure Blob `az://` 原生源，SharedKey 或 SAS 鉴权 |
| `IMGPROXY_SWIFT_ENDPOINT` / `_TOKEN` / `_ALLOWED_CONTAINERS` | 空 / 空 / 空 | OpenStack Swift `swift://` 原生源，`X-Auth-Token` |
| `IMGPROXY_JXL_ENCODER_PATH` | `cjxl` | JXL 编码器可执行文件路径；缺失时显式返回 422 |
| `IMGPROXY_CACHE_TAGS_FORMAT` | `all` | `all`/`cloudfront`/`cloudflare`/`none` |
| `IMGPROXY_PROMETHEUS_ENABLED` | `false` | 是否暴露 `/metrics`（默认关闭；无内置鉴权，需网络层限制） |
| `IMGPROXY_MAX_SRC_RESOLUTION` | `0` | 源最大百万像素，0 表示不限制 |
| `IMGPROXY_MAX_SRC_FILE_SIZE` | `0` | 源最大字节数 |
| `IMGPROXY_MAX_RESULT_DIMENSION` | `0` | 结果最大宽高 |
| `IMGPROXY_MAX_ANIMATION_FRAMES` | `0` | 最大动画帧数限制（超限返回 422），0 使用安全上限 |
| `IMGPROXY_MAX_ANIMATION_FRAME_RESOLUTION` | `0` | 单帧最大百万像素限制（超限返回 422），0 表示不限制 |
| `IMGPROXY_AUTO_ROTATE` | `true` | 自动旋转 |
| `IMGPROXY_RETURN_ATTACHMENT` | `false` | 默认作为附件下载 |
| `IMGPROXY_ALLOW_ORIGIN` | 空 | CORS Origin |
| `IMGPROXY_TIMEOUT` | `10` | 源请求超时秒数 |
| `IMGPROXY_CACHE_CONTROL` | `public, max-age=3600, stale-while-revalidate=86400` | 缓存头 |
| `IMGPROXY_ARGUMENTS_SEPARATOR` | `:` | 选项参数分隔符 |
| `IMGPROXY_SKIP_PROCESSING_FORMATS` | 空 | 默认跳过处理的格式 |
| `IMGPROXY_STRIP_METADATA` | `true` | 是否剥离 EXIF 等元数据 |
| `IMGPROXY_STRIP_COLOR_PROFILE` | `true` | 是否将非 sRGB ICC 转回 sRGB 并剥离 ICC 轮廓 |
| `IMGPROXY_ENABLE_ONNX` | `false` | Candle 视觉推理显式总开关（保留历史环境变量名）；默认关闭，必须显式设为 `1` 才启用（仅配置模型路径不会开启） |
| `IMGPROXY_OBJECT_DETECTION_NET` / `_NET_TYPE` / `_NET_SIZE` / `_CLASSES` / `_CONFIDENCE_THRESHOLD` / `_NMS_THRESHOLD` / `_SWAP_RB` / `_FALLBACK_TO_SMART_CROP` | 空 / `yolov8` / `416` / 空 / `0.2` / `0.4` / `false` / `true` | Candle YOLOv8 `.safetensors` 物体检测配置（兼容 `auto`/`yolov8`/`yolov8n`/`yolov8s`/`yolov8m`/`yolov8l`/`yolov8x`）；旧别名 `IMGPROXY_OBJECT_DETECTION_MODEL`、`IMGPROXY_OBJECT_DETECTION_CONFIDENCE` 仍兼容 |
| `IMGPROXY_OBJECT_DETECTION_NORMALIZATION` / `_LAYOUT` / `_LETTERBOX` / `_OUTPUT_SCHEMA` | `half` / `nchw` / `false` / `auto` | 检测预处理配置（Candle 内部固定 `nchw` 输入与 YOLOv8 输出解析；`_LAYOUT`/`_OUTPUT_SCHEMA` 仅保留配置兼容） |
| `IMGPROXY_CLASSIFICATION_OUTPUT_TYPE` / `_NORMALIZATION` / `_LAYOUT` | `auto` / `imagenet` / `nchw` | 分类输出语义 `auto|logits|probabilities`（Candle 内部固定 `nchw`） |
| `IMGPROXY_ONNX_THREADS` / `IMGPROXY_ONNX_MAX_SESSIONS` / `IMGPROXY_ONNX_MAX_CONCURRENCY` / `IMGPROXY_ONNX_QUEUE_TIMEOUT_MS` | `1` / `4` / `2` / `5000` | Candle 推理 Rayon 线程数、模型缓存 LRU 上限（按 `kind`/`model_path`/`size`/`mtime`/`net_type` 键控，无锁共享，不因 `threads` 或 `input_size` 分裂）、全局推理并发上限与排队超时（超时返回 `503` + `Retry-After`） |
| `IMGPROXY_CLASSIFICATION_NET` / `_NET_TYPE` / `_CLASSES` / `_NET_SIZE` / `_THRESHOLD` / `_NORMALIZATION` / `_LAYOUT` | 空 / `auto` / 空 / `224` / `0.5` / `imagenet` / `nchw` | Candle ResNet / ConvNeXt `.safetensors` 图像分类配置；旧别名 `IMGPROXY_CLASSIFICATION_MODEL` 仍兼容 |
| `IMGPROXY_WATERMARK_PATH` / `_URL` / `_DATA` / `_OPACITY` | 空 / 空 / 空 / `1` | 配置默认水印源与基础透明度；`wm` 的 opacity 与其相乘 |
| `IMGPROXY_UNSHARP_MASKING_MODE` / `_WEIGHT` / `_DIVIDER` | `auto` / `1` / `24` | Unsharp masking 默认参数；`ush` 未传参时继承；默认行为保持关闭直至显式 `ush` 或 `mode=always` |
| `IMGPROXY_VIDEO_THUMBNAIL_SECOND` / `_KEYFRAMES` | `0` / `false` | 视频缩略图默认秒数与关键帧模式（为兼容历史首帧语义默认 0） |

## 部署与路由

图片服务默认监听 `127.0.0.1:9010`，只应通过网关或反向代理暴露。示例 Pingap 配置：

```pingapfile
img.example.com {
    reverse_proxy 127.0.0.1:9010
}
```

如果挂在子路径下，需要在反向代理层重写路径，并确保转发给服务的路径仍然是 `/:signature/:options/:source`。签名只覆盖签名之后的路径，不包含域名和查询参数。

systemd 部署时，`install.sh` 会将配置写入 `/etc/supabase/image-service.env`；已部署主机可直接编辑 `/etc/supabase/image-service.env`（若修改仓库 `config.env` 则需重跑 `install.sh` 才会同步写入）：

```bash
IMGPROXY_KEY="736563726574"
IMGPROXY_SALT="68656C6C6F"
IMGPROXY_ALLOWED_SOURCES="https://storage.example.com/*"
IMGPROXY_LOCAL_FILESYSTEM_ROOT=""
IMGPROXY_SOURCE_URL_ENCRYPTION_KEY=""
IMGPROXY_SECRET=""
```

修改 `/etc/supabase/image-service.env` 后重启服务生效：

```bash
systemctl restart supacloud-image
```

生产建议：

- 一定设置 `IMGPROXY_KEY` / `IMGPROXY_SALT`，不要把无签名服务直接暴露到公网。
- 用 `IMGPROXY_ALLOWED_SOURCES` 限制源站，降低 SSRF 和盗刷风险。
- 回环与私网源地址默认均关闭（`false`）；仅在源站位于本机或内网时按需开启 `IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES` 或 `IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES`，公网场景保持默认关闭。
- 可在 CDN 之外启用内部结果缓存（`IMGPROXY_INTERNAL_CACHE_MAX_BYTES`），并设置 `IMGPROXY_PROMETHEUS_ENABLED=true` 仅在内网暴露 `/metrics`。
- 对大图设置 `IMGPROXY_MAX_SRC_RESOLUTION` 和 `IMGPROXY_MAX_SRC_FILE_SIZE`。

### 自建 S3 / MinIO / Garage 与媒体工具部署

以自建 S3 兼容存储（Garage、MinIO 等）作为图片/视频源时，可使用 `s3://bucket/key` 原生源（请求路径形如 `/<sig>/rs:fit:640:360/plain/s3://media-bucket/path/a.jpg@webp` 或 Base64url 编码源），不要求对象公网可读。示例 `/etc/supabase/image-service.env`：

```bash
# 源站：Garage S3 API（回环或内网地址）
IMGPROXY_S3_ENDPOINT="http://127.0.0.1:3900"
# 必须与 Garage / MinIO 配置的 region 完全一致；Garage 默认 garage，图片服务默认 us-east-1
IMGPROXY_S3_REGION="garage"
IMGPROXY_S3_ACCESS_KEY_ID="GK..."
IMGPROXY_S3_SECRET_ACCESS_KEY="..."
IMGPROXY_S3_PATH_STYLE="true"
IMGPROXY_S3_ALLOWED_BUCKETS="media-bucket"

# 只放行需要的源，建议使用只读 S3 凭据
IMGPROXY_ALLOWED_SOURCES="s3://media-bucket/*"

# S3 endpoint 同样走 SSRF DNS/IP 校验（默认均为 false），回环或私网地址必须显式放行对应开关
IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES="true"
# IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES="true"  # 源站在 10.x / 172.16-31.x / 192.168.x / 100.64.x / fc00::/7 时开启

IMGPROXY_KEY="736563726574"
IMGPROXY_SALT="68656C6C6F"
```

注意事项：

- **region 必须一致**：Garage 的 `s3_region` 若不是 `us-east-1`，必须同步设置 `IMGPROXY_S3_REGION`，否则读取会报 `the region 'us-east-1' is wrong; expecting 'garage'` 等 SigV4 签名错误；MinIO 通常使用 `us-east-1`。
- **path-style 与反代双斜杠**：Garage/MinIO 默认使用 `IMGPROXY_S3_PATH_STYLE=true`（仅在配置了 bucket 泛域名解析时设为 `false`）。使用 `plain/s3://...` 明文源时，前置反向代理需保留路径中的 `//`（Pingap 默认保留；Nginx 需设置 `merge_slashes off;`，或改用 Base64url 编码源地址），避免 `s3://` 被折叠成 `s3:/`。
- **同域名暴露 S3 API 与图片服务**：签名上传/删除（带 `Authorization: AWS4-*` 或 `PUT`/`DELETE`）应转发给 Garage/MinIO S3 API，匿名读取/图片处理请求才转发给图片服务；不要把 `PUT`/`DELETE` 误转发到 `127.0.0.1:9010`（会返回 `405`）。图片服务按 `/:signature/:options/:source` 接收请求，不会直接按 `/bucket/key` 暴露桶路径；若需经图片服务签名读取原对象，使用 `/<sig>/raw:1/plain/s3://bucket/key`（按流式直出并受 `IMGPROXY_MAX_SRC_FILE_SIZE` 限制，不整包缓冲到内存）。
- **凭据与白名单**：优先为图片服务创建只读 S3 凭据；同时配置 `IMGPROXY_S3_ALLOWED_BUCKETS` 与 `IMGPROXY_ALLOWED_SOURCES`，避免被当作通用 S3 代理。

媒体工具（`ffmpeg` / `ffprobe` / PDFium / CJK 字体）安装与发现：

- 推荐通过 `scripts/install_supacloud_media_tools.sh` 安装静态运行时包到 `/opt/supacloud/media-tools`（脚本需指定 `RELEASE_TAG=<tag>` 在线下载校验，或指定 `PREBUILT_BUNDLE=/path/to/supacloud-media-tools-linux-{amd64,arm64}.tar.gz` 离线安装；包内包含 `bin/ffmpeg`、`bin/ffprobe`、`lib/libpdfium.so` 与 `fonts/NotoSansCJKsc-Regular.otf`），也可配合 `SUPACLOUD_MEDIA_TOOLS_DIR` 安装到自定义绝对路径。
- `ffmpeg`、`ffprobe` 与水印字体在进程内按“显式环境变量 `IMGPROXY_FFMPEG_PATH` / `IMGPROXY_FFPROBE_PATH` / `IMAGE_WATERMARK_FONT_PATH` > `SUPACLOUD_MEDIA_TOOLS_DIR`（默认 `/opt/supacloud/media-tools`）> 系统 `PATH`”查找；当 `/etc/supabase` 可写且未设置 `CONFIGURE_SYSTEMD_ENV=false` 时，安装脚本（及 `install.sh`）会自动把上述三项路径写入 `/etc/supabase/image-service.env`（不再写入 `IMGPROXY_PDFIUM_LIBRARY_PATH`，默认 `supacloud-image` 内置纯 Rust `hayro`）。若后续通过 `SUPACLOUD_MEDIA_TOOLS_DIR` 迁移目录，需同步更新或移除 `image-service.env` 中的显式 `IMGPROXY_*_PATH` 项；使用系统包安装时请确认运行用户可执行 `ffmpeg -version` 与 `ffprobe -version`。
- 默认情况下常规 PDF 由内置纯 Rust `hayro` 引擎直接渲染（即使存量 env 中仍残留 `IMGPROXY_PDFIUM_LIBRARY_PATH` 也会安全回退到 `hayro` 并打印告警）；如需针对复杂 PDF 强制改用外部 Poppler，可安装 `poppler-utils` 并设置完整路径 `IMGPROXY_PDF_RENDERER_PATH=/usr/bin/pdftocairo` 与 `IMGPROXY_PDF_INFO_PATH=/usr/bin/pdfinfo`（或使用动态 glibc `--features pdfium` 自定义构建）。缺少 `ffmpeg`/`ffprobe` 时，图片与 PDF 处理不受影响，视频截帧与 `/info` 视频元数据接口会显式返回 `422`。可用 `IMGPROXY_VIDEO_THUMBNAIL_SECOND`、`IMGPROXY_VIDEO_THUMBNAIL_KEYFRAMES` 调整默认截帧行为。

低内存主机（如 2GB 级 VPS / 容器）建议：

```ini
# 仓库自带 supacloud-image.service 默认已设 MemoryHigh=512M、MemoryMax=1G；
# 2GB 级主机建议保持该上限（或按需通过 systemctl edit supacloud-image 微调）：
[Service]
MemoryHigh=512M
MemoryMax=1G
```

```bash
# /etc/supabase/image-service.env：限制媒体并发与缓存，避免 ffmpeg 与大图同时挤压内存
IMGPROXY_MEDIA_MAX_CONCURRENCY="1"
IMGPROXY_MEDIA_QUEUE_TIMEOUT_MS="5000"
IMGPROXY_MEDIA_PROCESS_TIMEOUT="30"
IMGPROXY_INTERNAL_CACHE_MAX_BYTES="33554432"
IMGPROXY_MAX_SRC_FILE_SIZE="52428800"
IMGPROXY_MAX_SRC_RESOLUTION="64"
IMGPROXY_PROMETHEUS_ENABLED="true"   # 仅在内网暴露 /metrics 时开启
```

`ffmpeg` / `pdftocairo` 子进程与图片服务处于同一 systemd cgroup，同样计入 `MemoryMax`；队列饱和超过 `IMGPROXY_MEDIA_QUEUE_TIMEOUT_MS` 时服务返回 `503` + `Retry-After: 2` 保护内存，高并发主机需同步调高 `IMGPROXY_MEDIA_MAX_CONCURRENCY` 与 `MemoryHigh` / `MemoryMax`，并结合 `/metrics` 与 `/healthcheck`（含 `media` 探针）观察水位。

## 迁移示例

### 旧 OSS / 七牛 URL 查询参数兼容

为迁移历史应用，可启用一个可选的查询参数兼容路由，将旧 URL 中的图片/视频处理参数转换为 SupaCloud 内部处理选项，无处理参数或无法识别的查询串则按原图/原视频流式返回：

```bash
IMGPROXY_LEGACY_COMPAT_PREFIX="/legacy"
IMGPROXY_LEGACY_COMPAT_SOURCE="s3://my-bucket"
IMGPROXY_ALLOWED_SOURCES="s3://my-bucket/*"
```

请求示例：

```text
# 阿里云 OSS 图片处理参数
GET /legacy/image/a.jpg?x-oss-process=image/resize,w_300/quality,q_70

# 阿里云 OSS 视频截帧（t_1000 为毫秒，输出 JPG）
GET /legacy/video/a.mp4?x-oss-process=video/snapshot,t_1000,f_jpg,w_1024,m_fast

# 旧版阿里云风格 / 七牛风格
GET /legacy/image/a.jpg?image/auto-orient,1/interlace,1/resize,m_fill,w_200,h_200/quality,q_70
GET /legacy/image/a.jpg?imageView2/5/w/200/h/200/format/jpg/q/75
GET /legacy/image/a.jpg?imageMogr2/auto-orient/thumbnail/750x/format/jpg/quality/75

# Supabase 风格查询参数
GET /legacy/image/a.jpg?width=200&height=150&resize=fill&format=webp&quality=80
```

说明：

- `IMGPROXY_LEGACY_COMPAT_PREFIX` 与 `IMGPROXY_LEGACY_COMPAT_SOURCE` 需同时设置才会启用；`/media`、`/health`、`/healthcheck`、`/metrics` 为保留前缀。
- 兼容路由本身不带 imgproxy HMAC 签名，适用于前端/CDN 已有鉴权的场景；可通过 `IMGPROXY_SECRET`（Bearer Token）或外层网关限制访问。源访问仍受 `IMGPROXY_ALLOWED_SOURCES`、bucket/container 白名单和 SSRF 开关约束。
- 支持 `x-oss-process=image/...`（`resize` 的 `m_fill` / `m_lfit`、`quality`、`format` 等）、`video/snapshot`（`t_` 毫秒、`f_`、`w_`、`h_`）、`?image/...`、`imageView2`、`imageMogr2` 及 `width/height/resize/format/quality` 查询参数；不支持的 OSS 处理动作会退回原图，避免返回 404。
- 所有尺寸、质量、格式转换仍复用现有 `IMGPROXY_MAX_SRC_FILE_SIZE`、`IMGPROXY_MAX_RESULT_DIMENSION`、允许处理选项白名单等安全限制。

### 从 imgproxy 迁移

1. 生成新的 key/salt，写入 `IMGPROXY_KEY` / `IMGPROXY_SALT`。
2. 将原来指向 imgproxy 的域名或路径转发到 `127.0.0.1:9010`。
3. 保持签名算法和路径格式不变，现有 imgproxy 客户端通常无需改动。
4. 用 `/info` 和签名 URL 做冒烟测试。
5. S3/GCS/Azure/Swift 原生源可直接迁移，需配置对应端点、凭据和 allowlist；也可继续使用预签名 URL。
6. ONNX 能力可切换到 `supacloud-image-onnx` 并显式启用模型；HEIC 可直接使用，JXL 需部署 `cjxl`；数字相机 RAW 仍需预转换或保留 imgproxy。

### 常用 URL

```text
# 适配 300x300，智能裁剪，输出 WebP
/<sig>/rs:fill:300:300/g:sm/plain/http://example.com/a.jpg@webp

# 固定宽 300，等比缩放，质量 85
/<sig>/w:300/q:85/plain/http://example.com/a.jpg@webp

# 缩放并加水印
/<sig>/rs:fit:800:800/wm:0.5:ce:20:20:0.2/plain/http://example.com/a.jpg@webp

# 带过期时间
/<sig>/exp:1735689600/rs:fit:300:300/plain/http://example.com/a.jpg

# 原图返回
/<sig>/raw:1/plain/http://example.com/a.jpg

# PDF 第 0 页缩略图
/<sig>/rs:fit:800:800/pg:0/plain/http://example.com/a.pdf@png

# 视频首帧封面（默认第 0 秒）与指定秒数截帧
/<sig>/rs:fit:640:360/plain/http://example.com/a.mp4@webp
/<sig>/vts:2.5/rs:fit:640:360/plain/http://example.com/a.mp4@jpg

# 链式 pipeline：先等比缩到 500，再添加第二段水印
/<sig>/rs:fit:500:500/-/wm:0.5:ce/plain/http://example.com/a.jpg@webp

# 获取 Info / PDF 页数 / 视频元数据
/info/<sig>/plain/http://example.com/a.jpg
/info/<sig>/plain/http://example.com/a.pdf
/info/<sig>/vm:1/plain/http://example.com/a.mp4
```

## 黄金图像素对比套件

围绕“像素 100%”五大类（缩放、裁剪与重力、旋转翻转、格式转换、质量）以及 `hue`/`modulate`/`bitdepth` 已落地黄金图像素回归测试套件：

- 离线确定性黄金基线套件：`packages/management-api/tests/unit/imgproxy-golden.test.ts` 与基线清单 `packages/management-api/tests/fixtures/imgproxy-golden-baseline.json`（覆盖无损 `maxDiff = 0`、PSNR/SSIM、单调质量曲线及精确像素级参考实现）。
- 一键运行与上游对照脚本：`scripts/verify_imgproxy_golden.sh`（默认离线执行；传入 `--live` 可拉起 `darthsim/imgproxy` Docker 实例进行实时像素差异对比）。

- 黄金图像素回归测试套件详见上方；以下为 Storage PDF 渲染与 `@supacloud/js` 约定。

## Storage 图片/PDF 渲染、批量光栅化与 `@supacloud/js`

Management API 在兼容层与原生 `/v1/storage/:ref/transform/*` 提供了完整的图片与 PDF 渲染、元信息、单飞去重（singleflight）与服务端有界结果缓存（支持 `If-None-Match` -> `304`、`X-PDF-Page-Count` 与隔离态 `423 Locked` 拦截）：

- **图片兼容路由与安全加固**：
  - 支持 `GET /storage/v1/render/image/{public,authenticated,sign}/:bucket/*` 与 `GET /storage/v1/render/image/info/{public,authenticated,sign}/:bucket/*`（带用户 JWT+RLS / Signed URL / 服务端缓存 + 304）。
  - 所有 `/object/sign/*`、`/render/image/*`、`/render/pdf/*` 及原生 `/v1/storage/:ref/render/*` / `/transform/*` 均前置校验 `isObjectQuarantined`（隔离态返回 `423`）与 `64 MiB` 源文件大小上限（超限返回 `413`），私有桶严格返回 `Cache-Control: private, max-age=3600`。
  - `format=origin` 保留原图编码并跳过 `Accept` 协商；支持 `format=gif`、`gravity` 与 `smartcrop + watermark + blur` 组合变换；Rust 引擎支持 HEIC/HEIF 解码与 `into_dimensions()` + `image::Limits` 解压炸弹前置拦截。
  - Signed URL（带 `transform` 参数签发时）将规范化 transform 参数与 `versionId` 绑定进签名校验，防止篡改分辨率/水印或降级读取原件。
  - 异步上传后处理 sidecar 绑定 `object_version` 并在新版本处理/隔离期间自动回退源对象，避免返回旧版本缓存图。
- **Storage PDF 对象路径渲染（1-based `page`，默认 `page=1`、`dpi=150`）**：
  - `GET /storage/v1/render/pdf/public/:bucket/*`
  - `GET /storage/v1/render/pdf/authenticated/:bucket/*`（支持用户 JWT + Storage RLS 及项目 `service_role`）
  - `GET /storage/v1/render/pdf/sign/:bucket/*`（校验签名 URL `token` / `expiresAt` / `versionId` / transform 参数）
  - `GET /storage/v1/render/pdf/meta/{public,authenticated,sign}/:bucket/*`（返回 `{ pages, format, mime_type }` 并附带 `X-PDF-Page-Count`）
  - `GET /storage/v1/render/pdf/pages/{public,authenticated,sign}/:bucket/*?pages=1-6&dpi=150&format=webp`（单次下载 + 单次解析批量出图，并自动预热单页缓存）
  - 兼容入口 `GET /storage/v1/render/image/{public,authenticated,sign}/:bucket/*` 与 `GET /storage/v1/object/*?...` 同样支持 `application/pdf` 对象及 `page`/`dpi`/`maxWidth`/`format`/`quality` 参数。
- **页码约定、加密错误与健康探针**：
  - Storage HTTP 路由与 `/v1/storage/:ref/transform/pdf/*` 对外统一使用 **1-based** 页码（`page >= 1`）；`image-gateway` 内部 Thumbor/imgproxy 协议保持 **0-based**（`pg:0` 为第 1 页），由 Management API 在边界层自动转换。
  - 加密 PDF 返回 `422` 与稳定错误码 `PDF_PASSWORD_REQUIRED`；`/v1/storage/image-transform/health` 返回 `media` 探针（含 `hayro_available`、`pdfium_compiled`、`pdf_engine`、`pdfium_available`、`pdftocairo_available`、`pdfinfo_available`、`heic_supported`、`cjk_fonts_detected` 等）。
- **格式、缩放与 CORS 暴露头**：支持 `format=webp|jpeg|png|avif|gif|origin`、`width`、`height`、`maxWidth`（自动等比缩放且不放大）、`resize`、`quality`，并在 CORS 中暴露 `X-PDF-Page-Count`、`X-Image-Engine` 与 `X-SupaCloud-Transform-Cache`。
- **字节流与单次解析批量出图**：
  - `POST /v1/storage/:ref/transform/pdf/meta`
  - `POST /v1/storage/:ref/transform/pdf/page/:page?dpi=150&format=webp&maxWidth=1200`（支持 `format`/`width`/`maxWidth`/`quality`，默认输出 `webp`）
  - `POST /v1/storage/:ref/transform/pdf/pages?pages=1-6&dpi=150&format=webp`（单次解析 PDF 批量渲染最多 20 页，底层对应 `image-gateway` `POST /media/pdf/pages`）
- **Storage 与字节流视频截帧 / 元数据**：
  - `GET /storage/v1/render/video/meta/{public,authenticated,sign}/:bucket/*`（带 RLS / 签名校验、隔离态 `423`、`If-None-Match` -> `304` 与结果缓存，响应头附带 `X-Video-Duration` / `X-Video-Width` / `X-Video-Height`）
  - `GET /storage/v1/render/video/frame/{public,authenticated,sign}/:bucket/*?second=1.5&maxWidth=640&format=webp`（默认 `webp`，带 `Cache-Control` 私有/公有隔离与 `X-Video-*` 头）
  - `POST /v1/storage/:ref/transform/video/meta`
  - `POST /v1/storage/:ref/transform/video/frame?second=1.5&format=webp`（非兼容原生路由默认输出 `webp`，显式支持 `format=png|jpeg|avif`）
  - `POST /v1/storage/:ref/transform/video/frames?seconds=0,1.5,3&maxWidth=640&format=webp`（单次解析视频批量截取最多 20 帧，底层对应 `image-gateway` `POST /media/video/frames`）
- **SDK 封装**：`@supacloud/js` 提供强类型：
  - `client.pdf`（`SupaCloudPdfClient`，含 `getPublicPageUrl` / `getAuthenticatedPageUrl` / `getSignedPageUrl` / `createSignedPageUrl` / `createSignedDocumentUrls` / `renderObjectPage` / `renderObjectPages` / `getObjectMeta` / `inspectBytes` / `renderBytesPage` / `renderBytesPages`）
  - `client.images`（`SupaCloudImagesClient`，含 `getObjectRenderUrl` / `getObjectInfoUrl` / `getSignedRenderUrl` / `createSignedRenderUrl` / `getObjectInfo` / `renderObject` / `transformBytes`）
  - `client.video`（`SupaCloudVideoClient`，含 `getObjectMetaUrl` / `getObjectFrameUrl` / `getSignedFrameUrl` / `createSignedFrameUrl` / `createSignedVideoUrls` / `getObjectMeta` / `renderObjectFrame` / `inspectBytes` / `extractBytesFrame` / `extractBytesFrames`）
- **生产级强化特性（大文件、签名作用域、背压、缓存与可观测性）**：
  - **Scoped & Multi-type Signed URLs**：`POST /object/sign/:bucket/*` 与批量签发 `POST /object/sign/:bucket` 支持 `renderType`（`image` / `pdf` / `pdf_pages` / `pdf_meta` / `video_frame` / `video_meta`）与 `scope`（`pdf` / `video`），私有 PDF/视频浏览器 `<img src>` 一次签发即可翻页/切换时间点，且批量签发同样拦截隔离态（quarantine）对象；配套 `HEAD /render/{pdf,video}/*`。
  - **超过 64 MiB 大文件直通**：对超过直传阈值的大视频、大图片与大 PDF，Management API 通过内网短时预签名 `X-SupaCloud-Source-Url` 交由 Rust `image-gateway` 拉流或以 `ffmpeg`/`ffprobe` HTTP Range 按需读取，避免 413 与 OOM；视频默认 `-pix_fmt rgb24` 归一化避免 HDR 10-bit 偏灰。
  - **超大 DOCX/PPTX 与压缩包支持**：`document-ingest.service` 优先读取 ZIP End-of-Central-Directory (EOCD) 并支持对超限 `.docx`/`.pptx` 使用 HTTP Range 按需提取 XML 文本（跳过超大内置媒体目录，并兼容 Word/PowerPoint Data Descriptor）；`inspectZipBomb` 优先按 EOCD 精确解析并将默认上限提高到 2 GiB，同时保留高低压缩比炸弹检测。
  - **排队背压与请求取消**：`image-gateway` 获取媒体信号量支持 `IMGPROXY_MEDIA_QUEUE_TIMEOUT_MS`（默认 5000ms），饱和时返回 `503 Service Unavailable` + `Retry-After`；Management API 透传 `request.signal` 并在公共缓存路由补齐 `/render/{pdf,video}/meta/public/*` 与独立限流；可选 `SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS`（档位吸附）与 `SUPACLOUD_TRANSFORM_L2_CACHE_ENABLED`（对象存储二级缓存），并将 `supacloud_media_transform_*` 指标接入 Prometheus `/metrics`。
  - **宿主机验收自检**：`scripts/verify_platform_multirole_host.sh` 新增 `ffprobe` / `pdftocairo` / `pdfinfo`、中文字体 `fc-list :lang=zh`（及 `/opt/supacloud/media-tools` 可选运行时包）与 `/healthcheck` `media` 探针校验。
- **可选免配置媒体运行时包（CI 构建）**：
  - 支持两种宿主机依赖方案：① `install.sh` 通过发行版包管理器自动安装 `poppler-utils`、`fonts-noto-cjk` 与 `ffmpeg`；② 由 GitHub Actions 工作流 `.github/workflows/media-tools-release.yml`（调用 `scripts/build_supacloud_media_tools.sh`）构建独立的 `supacloud-media-tools-linux-{amd64,arm64}.tar.gz`（内含 Alpine musl 全静态 `ffmpeg` / `ffprobe`、`libpdfium.so` 与 `NotoSansCJKsc-Regular.otf`，无系统动态库依赖）。
  - 可通过 `scripts/install_supacloud_media_tools.sh` 安装到 `/opt/supacloud/media-tools`（或将 tarball 置于 `dist/` 由 `install.sh` 自动安装）；`supacloud-image`（`crates/image-core` / `crates/image-gateway`）与 `media-security-pipeline.service` 会按“显式环境变量 > `SUPACLOUD_MEDIA_TOOLS_DIR` / `/opt/supacloud/media-tools` > 系统 PATH”自动发现，无需重复手配。
- **`supacloud-lite` 本地对齐**：本地开发运行时同样提供 `/storage/v1/render/pdf/*`、`/storage/v1/render/video/*` 与 `maxWidth`（不放大原图）变换支持（调用本机 `pdfinfo`/`pdftocairo`/`ffprobe`/`ffmpeg`）。

## 已知差距

以下能力当前不提供或仅提供近似实现，需要保留 imgproxy Pro 或在外围补齐：

- 数字相机 RAW 输入；`preserve_hdr` 不支持复杂滤镜/裁剪/水印（显式 422）。
- HDR 10-bit 保留当前支持 16-bit PNG、AVIF/HEIC HDR 输入与 PNG16/AVIF/HEIC/JXL 输出（保留 alpha；PNG16 完整写回可解析元数据，AVIF/HEIC 写回 EXIF/XMP/IPTC/ICC），几何/滤镜能力有限（复杂变换显式 422）；`cp:cmyk` 支持 JPEG 输出（GCR 数学分色 + 内嵌内置 `CMYK-to-XYZ.icc`，非完整 ICC CMM 设备链接转换；非 JPEG 显式 422）。
- `autoquality:dssim` 使用自研多尺度 CIE L*a*b* SSIM/DSSIM 实现（公式 `1/SSIM - 1`，基于 Wang et al. 2004 论文的 clean-room 实现，不包含或派生自 AGPL `dssim`/`dssim-core` 代码；与上游实现及 imgproxy Pro 不保证数值等价）；`thumb_hash` 使用标准 ThumbHash；`ml` autoquality 默认显式拒绝，需设置 `IMGPROXY_AUTOQUALITY_ML_FALLBACK=true` 显式回退 `dssim`。
- ONNX 推理仅支持列出的 YOLO/分类模型家族；其他模型输出布局会显式报错。ONNX 默认关闭，需单独构建并显式启用；仓库已覆盖小模型 ORT 端到端回归，但真实预训练权重验收仍需独立模型包/测试环境。

这些差距不影响最常见的“缩放、裁剪、格式转换、质量、水印、签名、Info、链式 pipeline”工作流。若业务强依赖上述 Pro 能力，建议按路由分流：普通图片和 PDF 单页缩略图走 SupaCloud 图片服务；需要 ONNX 时启用 `supacloud-image-onnx` 并显式配置模型，视频继续走现有媒体路径或 imgproxy Pro。
