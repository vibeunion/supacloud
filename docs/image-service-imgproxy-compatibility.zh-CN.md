# SupaCloud 图片服务与 imgproxy / imgproxy Pro 兼容性对照

本文说明 SupaCloud 独立 Rust 图片网关（`supacloud-image`，`crates/image-gateway` + `crates/image-core`）对 imgproxy URL 协议、处理选项、Info 接口和部署方式的兼容程度，并给出迁移与差距说明。

## 结论

SupaCloud 图片服务已经实现 imgproxy 的核心 URL 协议和绝大多数日常处理能力：

- 兼容 `/:signature/:options/:source`、`/info/:signature/:options/:source`、`plain`、Base64、`enc` 和 `@ext` / `.ext` 扩展名。
- 兼容 HMAC-SHA256 签名、多组 key/salt、`IMGPROXY_TRUSTED_SIGNATURES`、签名长度、Bearer 鉴权、CORS、`expires`、`hashsum`、`fallback_image_url`、`presets`。
- 支持 HTTP(S)、data URI、本地文件和加密源，不支持 S3/GCS/Azure/Swift 原生源，但可以通过预签名 URL 间接访问。
- 支持 JPEG、PNG、WebP、AVIF、GIF、BMP、TIFF、ICO 输出，支持 JPEG/PNG/WebP/AVIF/JXL/BMP/TIFF/ICO/SVG/GIF 输入。
- 保留原有 Thumbor 风格 POST API 和管理 API，不改变现有调用方。

它适合作为 imgproxy OSS 的日常替代，也已覆盖主要 imgproxy Pro 能力，尤其是“对象存储 + CDN + 签名缩略图”与音视频衍生处理场景。PDF 通过同一套 URL 协议和 storage 的认证 transform 路由提供（`pdftocairo` / `pdfinfo` 或按需配置的 PDFium），默认渲染第 0 页并支持 `/info` 返回页数。视频通过 `ffmpeg` / `ffprobe` 提供首帧与指定秒数截取（`vts`）、关键帧（`vtk`）、雪碧图拼图（`vtt`）、动图生成（`vta`）及 `/info` 视频元数据（`vm`）。构建提供 **标准版（`supacloud-image`，约 16MB，无 ONNX 依赖）** 与 **ONNX 完整版（`supacloud-image-onnx`，`--onnx` 开启）** 双变体，用户或部署可通过 `SUPACLOUD_IMAGE_VARIANT=onnx` 自由选择；默认构建下未配置 ONNX 能力时 `do:1`/`cl:1`/`dd:1` 显式返回 `422`。

## 兼容目标分层

“100% 兼容”只按下面三层验收，不承诺跟随 imgproxy 无限升级：

- **协议 100%**：URL 形态、签名、鉴权、presets、`expires`/`hashsum`/`raw`/`skip_processing`、错误码。
- **语义 100%**：核心几何、滤镜、水印、编码/质量、Info 核心字段、PDF 页面渲染。
- **像素 100%**：只覆盖缩放、裁剪、旋转、格式转换、质量这五类；`fill-down`、`trim`、`gravity:obj`、`autoquality` 等保持文档化的近似实现。

明确不做 100% 的项目：云原生源（S3/GCS/Azure/Swift，使用预签名 URL 即可）、内部结果缓存/缓存标签/Prometheus、HDR 10-bit 保留、IPTC/XMP 回写（仅 `/info` 解析提取）、JXL/HEIC 编码。未支持项必须显式返回 `400`/`422`，不得静默忽略。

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
| S3 原生源 | 是 | 是 | 否 | 可用预签名 URL |
| GCS 原生源 | 是 | 是 | 否 | |
| Azure Blob 原生源 | 否 | 是 | 否 | |
| OpenStack Swift 原生源 | 否 | 是 | 否 | |
| `IMGPROXY_BASE_URL` | 是 | 是 | 是 | |
| `IMGPROXY_ALLOWED_SOURCES` | 是 | 是 | 是 | 支持 `*` 通配 |
| 环回/私网/链路本地 SSRF 开关 | 是 | 是 | 是 | 默认允许私网，便于内网 MinIO |
| 源 URL 加密 | 是 | 是 | 是 | `IMGPROXY_SOURCE_URL_ENCRYPTION_KEY` |
| 源大小/分辨率限制 | 是 | 是 | 是 | |
| 重定向次数限制 | 是 | 是 | 是 | 最多 5 次 |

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
| `cachebuster` | 是 | 是 | 是 | 参与签名，不做缓存键 |
| `bypass_cache` / `cache_tags` | 是 | 是 | 否 | 无内部结果缓存 |
| `Cache-Control` | 是 | 是 | 是 | `IMGPROXY_CACHE_CONTROL` |
| 内部结果缓存 | 是 | 是 | 否 | 建议交给 CDN |
| Prometheus 指标 | 是 | 是 | 否 | |

### 尺寸与几何

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| `fit` / `fill` / `fill-down` / `force` / `auto` | 是 | 是 | 是 | `fill-down` 为近似实现 |
| `enlarge` | 是 | 是 | 是 | |
| `extend` / `extend_aspect_ratio` | 是 | 是 | 是 | |
| `width` / `height` / `min-width` / `min-height` | 是 | 是 | 是 | |
| `zoom` / `dpr` | 是 | 是 | 是 | |
| `gravity` 基础方向 | 是 | 是 | 是 | `no/so/ea/we/noea/nowe/soea/sowe/ce/fp` |
| `gravity:sm` 智能裁剪 | 是 | 是 | 是 | 基于 saliency |
| `gravity:obj` / `objw` | 否 | 是 | 近似 | 使用 saliency，不是 ONNX |
| `crop` / `crop_aspect_ratio` | 是 | 是 | 是 | |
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
| 图片水印 | 是 | 是 | 是 | URL 或请求体 |
| 文字水印 | 是 | 是 | 是 | 支持 Pango 富文本子集（`<b>`/`<i>`/`<u>`/`<s>`/`<tt>`/`<span>` 前景背景色、透明度、字号、字重、斜体） |
| 水印位置/偏移/缩放/透明度 | 是 | 是 | 是 | |
| 水印平铺 | 是 | 是 | 是 | `re` / `ch` |
| 水印旋转 | 是 | 是 | 部分 | 90 度步进 |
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
| HEIC 输出 | 是 | 是 | 平台相关 | Linux 通常不可用 |
| JXL 输出 | 是 | 是 | 否 | 仅解码 |
| SVG 输入 | 是 | 是 | 是 | 可注入 CSS |
| PDF 输入 | 否 | 是 | 是 | `pdftocairo` 栅格化；`page` 从 0 开始 |
| 视频输入 | 是 | 是 | 是 | `ffmpeg` 提取首帧封面、`vts` 指定秒数、`vtk` 关键帧、`vtt` 雪碧图与 `vta` WebP/GIF 动图 |
| `quality` / `format_quality` | 是 | 是 | 是 | |
| `autoquality` | 是 | 是 | 部分 | 基于 `max_bytes` 的质量递减 |
| `max_bytes` | 是 | 是 | 是 | |
| `jpeg_options` | 是 | 是 | 是 | 支持 `progressive`（SOF2）、`no_subsample`（4:4:4）、优化 Huffman 表及量化表 |
| `png_options` | 是 | 是 | 是 | 支持 Adam7 `interlaced` 与量化调色板（含二者组合） |
| `webp_options` | 是 | 是 | 是 | 支持 `lossy`/`near_lossless`/`lossless`、effort、色调自适应及 preset |
| `avif_options` | 是 | 是 | 部分 | 支持 4:2:0 子采样 |
| `strip_metadata` / `strip_color_profile` / `color_profile` | 是 | 是 | 是 | 支持 EXIF 剥离与保留（含自动旋转方向归一化）、`keep_copyright`、源 ICC 保留（`scp:0`）及 Display P3/AdobeRGB/BT.2020/sRGB ICC 回写 |
| `preserve_hdr` | 是 | 是 | 否 | |
| `dpi` / `keep_copyright` | 是 | 是 | 是 | `dpi` 用于 PDF 栅格化；`keep_copyright` 保留 EXIF Copyright/Artist 与 PNG `tEXt` |

### Info 接口

| 能力 | imgproxy OSS | imgproxy Pro | SupaCloud | 说明 |
| --- | --- | --- | --- | --- |
| `size` / `format` / `dimensions` / `orientation` | 是 | 是 | 是 | |
| `exif` | 是 | 是 | 是 | |
| `colorspace` | 是 | 是 | 是 | 解析源图像 ICC 轮廓（`display-p3`、`adobe-rgb`、`bt2020`、`srgb` 等） |
| `dominant_colors` | 是 | 是 | 是 | 量化近似 |
| `iptc` / `xmp` | 视版本 | 是 | 是 | 解析 JPEG APP13/APP1、PNG `iTXt`/`tEXt`、WebP `XMP ` 与 TIFF IPTC 标签 |
| `video_meta` | 否 | 是 | 是 | 通过 `ffprobe` 返回视频尺寸、封装格式、时长与编码 |
| `detect_objects` / `classify` | 否 | 是 | 按需（`--onnx`） | `supacloud-image-onnx` 变体支持；标准版或未配置模型返回 422 |
| `blurhash` | 视版本 | 是 | 是 | 纯 Rust 实现 `bh` / `blurhash`（支持 `bh:1` 与 `bh:x:y` 1–9 分量） |

### imgproxy Pro 专属能力与构建变体

| 能力 | SupaCloud | 行为 |
| --- | --- | --- |
| ONNX 物体检测 / 分类 | 按需（`--onnx`） | 使用 `bash scripts/build_supacloud_image.sh --all` 同时构建标准版与 `supacloud-image-onnx`，或设置 `SUPACLOUD_IMAGE_VARIANT=onnx`；未开启时返回 422 |
| `gravity:obj` / `objw` | 是 / 近似 | ONNX 版按检测框与类别权重裁剪；无模型时降级为 saliency |
| `crop_objects` | 是 / 近似 | ONNX 版聚焦检测对象，无模型时降级为 saliency |
| `blur_detections` | 是 / 近似 | ONNX 版支持按类别仅模糊目标区域；无模型时全图模糊 |
| `draw_detections` | 按需（`--onnx`） | ONNX 版支持按类别绘制边框与置信度标签；无模型返回 422 |
| 视频生成（`vts` / `vtk` / `vtt` / `vta`） | 是 | 支持指定秒数、关键帧抽样、雪碧图拼图（`vtt`）与动图（`vta`） |
| C2PA | 是 | 支持 `/info` 解析与处理保留 |
| `max_animation_frames` / `max_animation_frame_resolution` | 是 | 强制限制帧数与单帧分辨率，超限返回 422 |

### 动画与多页

| 能力 | SupaCloud | 说明 |
| --- | --- | --- |
| GIF 解码与编码 | 是 | 支持完整多帧 GIF 变换与动画重编码 |
| 动画 WebP 解码与编码 | 是 | 支持动画 WebP 多帧变换、与 GIF 互转及循环次数保留 |
| `page` / `pages` | 是 | `pg` 支持 PDF、多页 TIFF、GIF 与 WebP（0 基）；`pgs` 支持控制保留动画帧数（超范围或单页栅格图传 `pg>0` 返回 422） |
| `disable_animation` | 是 | 输出单帧（默认第 0 帧或指定 `pg`） |
| 多页 TIFF | 是 | 支持 `pg:N` 选择任意页并在 `/info` 中返回 `pages` |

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
| `IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES` | `false` | 允许 127.0.0.0/8、::1 |
| `IMGPROXY_ALLOW_LINK_LOCAL_SOURCE_ADDRESSES` | `false` | 允许 169.254.0.0/16、fe80::/10 |
| `IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES` | `true` | 允许私网，默认开启便于内网 MinIO |
| `IMGPROXY_LOCAL_FILESYSTEM_ROOT` | 空 | 本地源根目录，为空则禁用 |
| `IMGPROXY_SOURCE_URL_ENCRYPTION_KEY` | 空 | `enc` 源的 AES key，16/24/32 字节 |
| `IMGPROXY_BASE_URL` | 空 | 相对源 URL 的前缀 |
| `IMGPROXY_PDF_RENDERER_PATH` | `pdftocairo` | PDF 页面栅格化程序路径 |
| `IMGPROXY_PDF_INFO_PATH` | `pdfinfo` | PDF 页数检测程序路径 |
| `IMGPROXY_FFMPEG_PATH` | `ffmpeg` | 视频首帧/指定秒数截帧程序路径 |
| `IMGPROXY_FFPROBE_PATH` | `ffprobe` | 视频尺寸、时长、编码元数据检测路径 |
| `IMGPROXY_MEDIA_PROCESS_TIMEOUT` | `30` | PDF/视频渲染子进程超时秒数 |
| `IMGPROXY_PRESETS` | 空 | 内联预设，`name=options`，逗号分隔 |
| `IMGPROXY_PRESETS_SEPARATOR` | `,` | 内联预设分隔符 |
| `IMGPROXY_PRESETS_PATH` | 空 | 预设文件路径，每行 `name=options` |
| `IMGPROXY_ONLY_PRESETS` | `false` | 只允许预设选项 |
| `IMGPROXY_QUALITY` | `80` | 默认质量 |
| `IMGPROXY_FORMAT_QUALITY` | 空 | 例如 `jpeg=75,webp=80` |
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

## 部署与路由

图片服务默认监听 `127.0.0.1:9010`，只应通过网关或反向代理暴露。示例 Caddy 配置：

```caddyfile
img.example.com {
    reverse_proxy 127.0.0.1:9010
}
```

如果挂在子路径下，需要在反向代理层重写路径，并确保转发给服务的路径仍然是 `/:signature/:options/:source`。签名只覆盖签名之后的路径，不包含域名和查询参数。

systemd 部署时，在 `config.env` 中设置：

```bash
IMGPROXY_KEY="736563726574"
IMGPROXY_SALT="68656C6C6F"
IMGPROXY_ALLOWED_SOURCES="https://storage.example.com/*"
IMGPROXY_LOCAL_FILESYSTEM_ROOT=""
IMGPROXY_SOURCE_URL_ENCRYPTION_KEY=""
IMGPROXY_SECRET=""
```

然后重新运行安装脚本或重启服务：

```bash
systemctl restart supacloud-image
```

生产建议：

- 一定设置 `IMGPROXY_KEY` / `IMGPROXY_SALT`，不要把无签名服务直接暴露到公网。
- 用 `IMGPROXY_ALLOWED_SOURCES` 限制源站，降低 SSRF 和盗刷风险。
- 公网场景关闭 `IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES`，除非源站在内网。
- 结果缓存交给 CDN，服务本身不做内部缓存。
- 对大图设置 `IMGPROXY_MAX_SRC_RESOLUTION` 和 `IMGPROXY_MAX_SRC_FILE_SIZE`。

## 迁移示例

### 从 imgproxy 迁移

1. 生成新的 key/salt，写入 `IMGPROXY_KEY` / `IMGPROXY_SALT`。
2. 将原来指向 imgproxy 的域名或路径转发到 `127.0.0.1:9010`。
3. 保持签名算法和路径格式不变，现有 imgproxy 客户端通常无需改动。
4. 用 `/info` 和签名 URL 做冒烟测试。
5. 如果使用了 S3/GCS/Azure/Swift 原生源，改成预签名 URL，或保留 imgproxy 作为源适配层。
6. 如果使用了视频、ONNX、C2PA，保留 imgproxy Pro 或增加对应适配器；PDF 单页缩略图可直接迁移。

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
  - 加密 PDF 返回 `422` 与稳定错误码 `PDF_PASSWORD_REQUIRED`；`/v1/storage/image-transform/health` 返回 `media` 探针（含 `pdfium_available`、`pdftocairo_available`、`heic_supported`、`cjk_fonts_detected` 等）。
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

以下能力当前不提供，需要保留 imgproxy Pro 或在外围补齐：

- S3、GCS、Azure Blob、Swift 原生源适配。
- 仅 HDR 10-bit 保留、IPTC/XMP 回写、内部结果缓存/Prometheus 指标与 JXL/HEIC 编码输出不在内置范围；动画 GIF/WebP、多页 TIFF、`jpgo`/`pngo`/`webpo`、`kcr`/`sm`/`scp`/`cp`、`blurhash`/`iptc`/`xmp`、Pango 富文本、视频 `vta`/`vtt`/`vtk` 及可选 `--onnx` 检测均已支持。
- 内部结果缓存、缓存标签、Prometheus 指标。
- Pango 富文本水印。

这些差距不影响最常见的“缩放、裁剪、格式转换、质量、水印、签名、Info”工作流。若业务强依赖上述 Pro 能力，建议按路由分流：普通图片和 PDF 单页缩略图走 SupaCloud 图片服务，视频/ONNX 继续走 imgproxy Pro。
