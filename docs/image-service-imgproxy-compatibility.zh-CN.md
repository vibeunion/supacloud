# 对象存储、项目级 S3 与纯 Rust 媒体服务参考手册

[English](image-service-imgproxy-compatibility.md) | [简体中文](image-service-imgproxy-compatibility.zh-CN.md)

SupaCloud 将对象存储、TUS 断点续传、向量存储桶、imgproxy 兼容图像变换、PDF/视频帧渲染与 Office 文档转换全部实现在纯 Rust 数据平面（`crates/data-gateway`、`crates/dataplane-core`、`crates/image-gateway`、`crates/image-core`、`crates/pdf-helper`、`crates/office-converter`）中。

## 1. Storage 数据面与协议端点

所有 `/storage/v1/*` 流量由 Pingap 直接转发至 `supacloud-data-gateway`（`127.0.0.1:9112`），不经过控制面 HTTP 监听器：

| 端点路径 | 功能与安全契约 |
| --- | --- |
| `POST/GET/PUT/DELETE /storage/v1/bucket/*` | 逻辑 Bucket 管理，强制绑定当前项目的 `storage.buckets` 表与 PostgreSQL RLS |
| `POST/PUT/GET/DELETE /storage/v1/object/{bucket}/{*path}` | 标准对象上传、读取、移动、复制与批量删除；落库失败时自动登记物理对象补偿清理 |
| `POST /storage/v1/object/upload/sign/{bucket}/{*path}` | 生成一次性原子签名上传令牌，在接受请求体字节流前原子消费，防并发重放 |
| `POST/PATCH/HEAD /storage/v1/upload/resumable/*` | TUS 1.0.0 断点续传协议，支持分片校验、偏移续传与单租户存储配额上限（默认 1 GiB 沙箱守卫，可按项目调整） |
| `POST /storage/v1/vector/*` | 结构化向量存储桶（Vector Buckets）写入（`PutVectors`）与近邻检索兼容端点 |
| `GET /storage/v1/render/image/{public\|authenticated\|sign}/{bucket}/{*path}` | 委托 `supacloud-image-gateway` 执行受控图像缩放、裁剪、转码、水印与 ICC/HDR 处理 |
| `GET /storage/v1/render/pdf/{public\|authenticated\|sign}/{bucket}/{*path}` | 单页 PDF 栅格化渲染（`?page=1&dpi=150&format=webp&maxWidth=1024`） |
| `GET /storage/v1/render/pdf/pages/{public\|authenticated\|sign}/{bucket}/{*path}` | 多页范围 PDF 批量渲染（`?pages=1-4&dpi=150&format=webp`） |
| `GET /storage/v1/render/pdf/meta/{public\|authenticated\|sign}/{bucket}/{*path}` | 提取 PDF 页数、页面尺寸等结构化元数据 |
| `POST /internal/v1/storage/security/{validate-key,sigv4/verify,multipart/etag,media/inspect}` | 内部对象键路径穿越校验、AWS SigV4 验签、分片 ETag 核验与媒体魔数嗅探 |

## 2. 项目级外部 S3 绑定（零回退隔离契约）

每个项目拥有单一确定的物理存储路由（按已验证的 `projectRef` 解析）：

1. **未绑定项目**：沿用平台默认驱动（PostgreSQL 元数据的 JuiceFS 或受 `cap-std` `O_NOFOLLOW` 保护的本机租户目录），保持原有逻辑桶与对象键布局。
2. **绑定外部 S3 的项目**：管理员通过 `supacloud-admin` 或 Web Console 配置项目专属 `endpoint`、Region、AES-256-GCM 加密凭据、物理 Bucket 与根前缀，该项目下全部逻辑桶共用这一不可变客户端。
3. **故障失败关闭**：外部 S3 不可达、鉴权失败或配置被禁用时，网关直接返回明确错误，**绝不回退到平台共享存储**。存量项目接管外部 S3 必须在静默窗口内执行对象盘点、SHA256 核对与元数据切换。

### 应用编译期存储治理（`SC4046` & `SC4047`）

在 `supacloud.config.ts` 中声明 `storageBuckets` 后，`@supacloud/compiler` 自动生成 `generated/storage-buckets.ts`（含 `buildBucketObjectPath`、`assertBucketUploadAllowed` 与 `STORAGE_BUCKET_RLS_SQL`）：

```ts
export default defineSupacloudConfig({
  storageBuckets: {
    invoices: {
      public: false,
      fileSizeLimit: 10 * 1024 * 1024,
      allowedMimeTypes: ["application/pdf", "image/webp", "image/png"],
      rls: { read: "authenticated", write: "authenticated" },
    },
  },
});
```

- **`SC4046`（`transactional-command-external-storage-write`）**：禁止在开启数据库事务的 `@Command` 内直接写入外部对象存储（应先上传临时对象或在事务提交后由 Outbox Worker 处理），避免事务回滚留下孤儿文件。
- **`SC4047`（`unprotected-storage-bucket`）**：阻断未声明 RLS 策略或未在模块 `@InfraResource({ kind: "bucket" })` 中登记的裸存储桶，并通过 `SC4230` 棘轮防止后续意外将私有桶改成 `public: true` 或放大体积上限。

## 3. `supacloud-image-gateway` 与 imgproxy 兼容算子矩阵

`crates/image-gateway` 内链 `crates/image-core`（纯 Rust 光栅管线，默认开启 `icc`、`pdf`、`c2pa` 特性），输入与输出统一支持 `jpeg`、`png`、`webp`、`avif`、`gif`、`bmp`、`tiff` 与 `ico`。

### 支持的 imgproxy 处理算子

| 分类 | URL 算子名称（全称 / 缩写） | 参数说明与行为 |
| --- | --- | --- |
| 尺寸与缩放 | `resize` (`rs`)、`size` (`s`)、`resizing_type` (`rt`: `fit`\|`fill`\|`force`\|`auto`)、`width` (`w`)、`height` (`h`)、`min-width` (`mw`)、`min-height` (`mh`) | 按目标宽高与模式缩放；支持 `resizing_algorithm` (`ra`: `nearest`\|`linear`\|`cubic`\|`lanczos2`\|`lanczos3`) |
| 倍率与画布扩展 | `dpr`、`zoom` (`z`)、`enlarge` (`el`)、`extend` (`ex`)、`extend_aspect_ratio` (`exar`)、`padding` (`pd`)、`background` (`bg`)、`background_alpha` (`bga`) | Retina 倍率放大、小图放大开关、按比例补齐画布与透明/纯色背景填充 |
| 裁剪与几何变换 | `crop` (`c`)、`crop_aspect_ratio` (`car`)、`gravity` (`g`)、`objects_position` (`op`)、`trim` (`t`)、`auto_rotate` (`ar`)、`rotate` (`rot`)、`flip` (`fl`) | 焦点/主体对齐裁剪、边缘空白修剪、EXIF 方向自动旋转、90 度倍数旋转与水平/垂直翻转 |
| 色彩、HDR 与 ICC | `adjust` (`a`)、`brightness` (`br`)、`contrast` (`co`)、`saturation` (`sa`)、`hue`、`modulate`、`monochrome` (`mc`)、`duotone` (`dt`)、`colorize` (`col`)、`gradient` (`gr`)、`bitdepth`、`preserve_hdr` (`ph`)、`strip_color_profile` (`scp`)、`color_profile` (`cp`/`icc`) | 基于 `moxcms` 执行 ICC 色彩空间转换，支持 Apple HDR 色调映射与保留控制 |
| 滤镜与局部脱敏 | `blur` (`bl`)、`sharpen` (`sh`)、`unsharp_masking` (`ush`)、`pixelate` (`pix`)、`blur_areas` (`ba`)、`progressive_blur` (`pbl`) | 高斯模糊、锐化、像素化马赛克与指定矩形区域脱敏 |
| 水印与版权溯源 | `watermark` (`wm`)、`watermark_url` (`wmu`)、`watermark_text` (`wmt`)、`watermark_size` (`wms`)、`watermark_rotate` (`wmr`)、`watermark_shadow` (`wmsh`)、`strip_metadata` (`sm`)、`keep_copyright` (`kcr`) | 图片/文字水印叠加、阴影旋转控制、EXIF 元数据剥离及 C2PA JUMBF（PNG `caBX`、JPEG `APP11`、WebP）数字内容溯源读取 |
| 质量与输出格式 | `quality` (`q`)、`format_quality` (`fq`)、`autoquality` (`aq`)、`dpi`、`enforce_thumbnail` (`eth`) | 按目标格式精细控制编码质量与自动画质收敛 |
| Candle 视觉算子（可选特性） | `crop_objects` (`c_obj`)、`blur_detections` (`bd`)、`draw_detections` (`dd`) | 启用 `--features candle` 并由运维挂载 `.safetensors` 模型权重后，可执行目标检测裁剪、隐私区域自动打码与检测框绘制 |

### 纯 Rust `candle` 视觉特性（零 ONNX Runtime / 零 glibc 耦合）

默认 Linux 发布二进制不含第三方模型权重文件，保持纯静态 musl CPU 构建。当使用 `bash scripts/build_supacloud_image.sh --candle` 开启可选 `candle` 特性并配置运维提供的 `.safetensors` 权重时，原生支持以下架构（可选开启 `cuda` 或 `metal` 硬件加速）：

- **目标检测**：`YOLOv8`（`yolov8n/s/m/l/x`，兼容 `lmz/candle-yolo-v8` `.safetensors` 权重结构）；
- **图像分类**：`ResNet`（`resnet18/34/50/101/152`）与 `ConvNeXt`（`convnext-atto` 至 `convnext-huge`，含 v1 与 v2 GRN）。

### 编译期图片预设治理（`SC4050` & `SC4244`）

在 `supacloud.config.ts` 配置 `imagePresets` 后，编译器生成 `generated/image-presets.ts`（`buildPresetImageQuery`、`buildPresetImageRenderUrl`），静态校验尺寸、格式与水印参数（`SC4050`），通过 `SC4230` 棘轮防止误删强制水印，并以 `SC4244` 禁止在同步云函数中直接打包 `sharp`/`ffmpeg` 或回传无界 Base64 图像负载。

## 4. PDF、视频抽帧与 Office 文档转换

当项目开启限流策略时，Pingap 会自动为 `/storage/v1/render/pdf/*` 与 `/storage/v1/render/video/*` 挂载独立的 `media_heavy` 限流子路由（上限 `20/s`、`300/m`、`5000/h`）：

- **PDF 渲染双引擎**：`image-core` 默认内置纯 Rust `hayro` PDF 渲染适配器（零外部动态库依赖）；需要完整复杂字体/印章兼容性的环境可额外部署可选 `pdfium` 动态适配器或独立 `supacloud-pdf-helper`（`crates/pdf-helper`）。客户端使用 `@supacloud/js` 的 `supacloud.storage.pdf` 构造文档级（`scope=pdf`）或单页级签名 URL。
- **视频元数据与关键帧抽取**：`image-gateway` 提供内部 `/media/video/{meta,frame,frames}` 媒体处理接口，受超时与内存配额保护。
- **Office 文档与 OpenXML 模板转换**：可选组件 `supacloud-office-converter`（`crates/office-converter`）在沙箱临时目录与页数/字节上限内执行 DOCX / XLSX / PPTX 转 PDF 预览及 OpenXML 模板填充（配合 `@supacloud/js/office` 导出的受控契约，自动剔除 ZModel `@pii.*` 敏感列）。
