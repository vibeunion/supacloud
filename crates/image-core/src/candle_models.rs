//! Pure-Rust HuggingFace Candle vision models loaded from `.safetensors` weights.
//!
//! Supported architectures (zero `unsafe`, zero C/C++ deps on default CPU backend):
//! - Detection: `YOLOv8` (`yolov8n/s/m/l/x` + auto-inferred shapes), weight-compatible
//!   with official `lmz/candle-yolo-v8` `.safetensors` checkpoints.
//! - Classification: `ResNet` (`resnet18/34/50/101/152`) and `ConvNeXt`
//!   (`convnext-{atto,femto,pico,nano,tiny,small,base,large,xlarge,huge}`, v1 `gamma`
//!   and v2 `grn`), weight-compatible with official PyTorch/timm/Candle checkpoints.

use candle_core::safetensors::SliceSafetensors;
use candle_core::{DType, Device, IndexOp, Result as CandleResult, Tensor, D};
use candle_nn::{
    batch_norm, conv2d, conv2d_no_bias, layer_norm, linear, ops, Conv2d, Conv2dConfig, LayerNorm,
    Linear, Module, VarBuilder,
};
use std::collections::HashMap;

pub(crate) fn select_device() -> std::result::Result<Device, String> {
    #[cfg(feature = "cuda")]
    {
        if let Ok(dev) = Device::new_cuda(0) {
            return Ok(dev);
        }
    }
    #[cfg(feature = "metal")]
    {
        if let Ok(dev) = Device::new_metal(0) {
            return Ok(dev);
        }
    }
    Ok(Device::Cpu)
}

fn inspect_safetensors_shapes(
    bytes: &[u8],
) -> std::result::Result<HashMap<String, Vec<usize>>, String> {
    let st = SliceSafetensors::new(bytes).map_err(|error| {
        format!(
            "failed to parse .safetensors weights ({error}); arbitrary .onnx files are not supported by the pure-Rust Candle backend"
        )
    })?;
    let mut shapes = HashMap::new();
    for (name, view) in st.tensors() {
        shapes.insert(name, view.shape().to_vec());
    }
    Ok(shapes)
}

fn require_shape<'a>(
    shapes: &'a HashMap<String, Vec<usize>>,
    key: &str,
) -> std::result::Result<&'a [usize], String> {
    shapes
        .get(key)
        .map(Vec::as_slice)
        .ok_or_else(|| format!("missing required tensor `{key}` in safetensors weights"))
}

fn require_dim(
    shapes: &HashMap<String, Vec<usize>>,
    key: &str,
    axis: usize,
) -> std::result::Result<usize, String> {
    let shape = require_shape(shapes, key)?;
    shape
        .get(axis)
        .copied()
        .filter(|&d| d > 0)
        .ok_or_else(|| format!("tensor `{key}` shape {shape:?} missing positive dim {axis}"))
}

fn count_indexed(shapes: &HashMap<String, Vec<usize>>, prefix: &str, suffix: &str) -> usize {
    let mut count = 0usize;
    while shapes.contains_key(&format!("{prefix}.{count}.{suffix}")) {
        count += 1;
    }
    count
}

fn load_var_builder(
    bytes: Vec<u8>,
    device: &Device,
) -> std::result::Result<VarBuilder<'static>, String> {
    VarBuilder::from_buffered_safetensors(bytes, DType::F32, device)
        .map_err(|error| format!("failed to build Candle VarBuilder from safetensors: {error}"))
}

// ============================================================================
// YOLOv8 object detection (compatible with lmz/candle-yolo-v8 safetensors)
// ============================================================================

#[derive(Debug, Clone, Copy)]
struct YoloV8Spec {
    c_b1: usize,
    c_b2: usize,
    f1: usize,
    f2: usize,
    f3: usize,
    n_short: usize,
    n_long: usize,
    dfl_ch: usize,
    num_classes: usize,
    c1: usize,
    c2: usize,
}

impl YoloV8Spec {
    fn from_shapes(
        shapes: &HashMap<String, Vec<usize>>,
        net_type: &str,
    ) -> std::result::Result<Self, String> {
        let c_b1 = require_dim(shapes, "net.b1.0.conv.weight", 0)?;
        let c_b2 = require_dim(shapes, "net.b1.1.conv.weight", 0)?;
        let f1 = require_dim(shapes, "net.b2.1.conv.weight", 0)?;
        let f2 = require_dim(shapes, "net.b3.0.conv.weight", 0)?;
        let f3 = require_dim(shapes, "net.b4.0.conv.weight", 0)?;
        let n_short = count_indexed(shapes, "net.b2.0.bottleneck", "cv1.conv.weight");
        let n_long = count_indexed(shapes, "net.b2.2.bottleneck", "cv1.conv.weight");
        if n_short == 0 || n_long == 0 {
            return Err(format!(
                "invalid YOLOv8 C2f bottleneck counts: n_short={n_short}, n_long={n_long}"
            ));
        }
        let dfl_ch = require_dim(shapes, "head.dfl.conv.weight", 1)?;
        let num_classes = require_dim(shapes, "head.cv3.0.2.weight", 0)?;
        let nc1 = require_dim(shapes, "head.cv3.1.2.weight", 0)?;
        let nc2 = require_dim(shapes, "head.cv3.2.2.weight", 0)?;
        if num_classes != nc1 || num_classes != nc2 {
            return Err(format!(
                "inconsistent YOLOv8 class counts across heads: {num_classes}, {nc1}, {nc2}"
            ));
        }
        let c1 = require_dim(shapes, "head.cv3.0.0.conv.weight", 0)?;
        let c2 = require_dim(shapes, "head.cv2.0.0.conv.weight", 0)?;
        for (name, val) in [("c_b2", c_b2), ("f1", f1), ("f2", f2), ("f3", f3)] {
            if !val.is_multiple_of(2) || val < 2 {
                return Err(format!(
                    "invalid YOLOv8 channel width {name}={val} (must be even and >= 2)"
                ));
            }
        }

        let preset = match net_type {
            "yolov8n" => Some((16, 256, 1)),
            "yolov8s" => Some((32, 512, 1)),
            "yolov8m" => Some((48, 576, 2)),
            "yolov8l" => Some((64, 512, 3)),
            "yolov8x" => Some((80, 640, 3)),
            "yolov8" | "auto" => None,
            other => {
                return Err(format!(
                    "unsupported detection architecture `{other}`; expected auto, yolov8, yolov8n, yolov8s, yolov8m, yolov8l, or yolov8x"
                ));
            }
        };
        if let Some((exp_b1, exp_f3, exp_n)) = preset {
            if (c_b1, f3, n_short) != (exp_b1, exp_f3, exp_n) {
                return Err(format!(
                    "weights do not match `{net_type}` (expected c_b1={exp_b1}, f3={exp_f3}, n_short={exp_n}; got c_b1={c_b1}, f3={f3}, n_short={n_short})"
                ));
            }
        }

        Ok(Self {
            c_b1,
            c_b2,
            f1,
            f2,
            f3,
            n_short,
            n_long,
            dfl_ch,
            num_classes,
            c1,
            c2,
        })
    }
}

struct ConvBlock {
    conv: Conv2d,
}

impl ConvBlock {
    fn load(
        vb: VarBuilder,
        c1: usize,
        c2: usize,
        k: usize,
        stride: usize,
        padding: Option<usize>,
    ) -> CandleResult<Self> {
        let cfg = Conv2dConfig {
            padding: padding.unwrap_or(k / 2),
            stride,
            groups: 1,
            dilation: 1,
            cudnn_fwd_algo: None,
        };
        let bn = batch_norm(c2, 1e-3, vb.pp("bn"))?;
        let conv = conv2d_no_bias(c1, c2, k, cfg, vb.pp("conv"))?.absorb_bn(&bn)?;
        Ok(Self { conv })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let xs = self.conv.forward(xs)?;
        ops::silu(&xs)
    }
}

struct Bottleneck {
    cv1: ConvBlock,
    cv2: ConvBlock,
    residual: bool,
}

impl Bottleneck {
    fn load(vb: VarBuilder, c1: usize, c2: usize, shortcut: bool) -> CandleResult<Self> {
        let cv1 = ConvBlock::load(vb.pp("cv1"), c1, c2, 3, 1, None)?;
        let cv2 = ConvBlock::load(vb.pp("cv2"), c2, c2, 3, 1, None)?;
        Ok(Self {
            cv1,
            cv2,
            residual: c1 == c2 && shortcut,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let ys = self.cv2.forward(&self.cv1.forward(xs)?)?;
        if self.residual {
            xs + ys
        } else {
            Ok(ys)
        }
    }
}

struct C2f {
    cv1: ConvBlock,
    cv2: ConvBlock,
    bottleneck: Vec<Bottleneck>,
}

impl C2f {
    fn load(vb: VarBuilder, c1: usize, c2: usize, n: usize, shortcut: bool) -> CandleResult<Self> {
        let c = c2 / 2;
        let cv1 = ConvBlock::load(vb.pp("cv1"), c1, 2 * c, 1, 1, None)?;
        let cv2 = ConvBlock::load(vb.pp("cv2"), (2 + n) * c, c2, 1, 1, None)?;
        let mut bottleneck = Vec::with_capacity(n);
        for idx in 0..n {
            bottleneck.push(Bottleneck::load(
                vb.pp(format!("bottleneck.{idx}")),
                c,
                c,
                shortcut,
            )?);
        }
        Ok(Self {
            cv1,
            cv2,
            bottleneck,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let ys = self.cv1.forward(xs)?;
        let mut ys = ys.chunk(2, 1)?;
        for m in &self.bottleneck {
            let last = ys
                .last()
                .ok_or_else(|| candle_core::Error::Msg("empty C2f chunk".to_string()))?;
            ys.push(m.forward(last)?);
        }
        let zs = Tensor::cat(ys.as_slice(), 1)?;
        self.cv2.forward(&zs)
    }
}

struct Sppf {
    cv1: ConvBlock,
    cv2: ConvBlock,
    k: usize,
}

impl Sppf {
    fn load(vb: VarBuilder, c1: usize, c2: usize, k: usize) -> CandleResult<Self> {
        let c_ = c1 / 2;
        let cv1 = ConvBlock::load(vb.pp("cv1"), c1, c_, 1, 1, None)?;
        let cv2 = ConvBlock::load(vb.pp("cv2"), c_ * 4, c2, 1, 1, None)?;
        Ok(Self { cv1, cv2, k })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let xs = self.cv1.forward(xs)?;
        let pad = self.k / 2;
        let xs2 = xs
            .pad_with_zeros(2, pad, pad)?
            .pad_with_zeros(3, pad, pad)?
            .max_pool2d_with_stride(self.k, 1)?;
        let xs3 = xs2
            .pad_with_zeros(2, pad, pad)?
            .pad_with_zeros(3, pad, pad)?
            .max_pool2d_with_stride(self.k, 1)?;
        let xs4 = xs3
            .pad_with_zeros(2, pad, pad)?
            .pad_with_zeros(3, pad, pad)?
            .max_pool2d_with_stride(self.k, 1)?;
        self.cv2.forward(&Tensor::cat(&[&xs, &xs2, &xs3, &xs4], 1)?)
    }
}

struct Dfl {
    conv: Conv2d,
    ch: usize,
}

impl Dfl {
    fn load(vb: VarBuilder, ch: usize) -> CandleResult<Self> {
        let conv = conv2d_no_bias(ch, 1, 1, Conv2dConfig::default(), vb.pp("conv"))?;
        Ok(Self { conv, ch })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let (b_sz, _channels, anchors) = xs.dims3()?;
        let xs = xs.reshape((b_sz, 4, self.ch, anchors))?.transpose(2, 1)?;
        let xs = ops::softmax(&xs, 1)?;
        self.conv.forward(&xs)?.reshape((b_sz, 4, anchors))
    }
}

fn upsample_nearest_2x(xs: &Tensor) -> CandleResult<Tensor> {
    let (_b, _c, h, w) = xs.dims4()?;
    xs.upsample_nearest2d(h * 2, w * 2)
}

struct DarkNet {
    b1_0: ConvBlock,
    b1_1: ConvBlock,
    b2_0: C2f,
    b2_1: ConvBlock,
    b2_2: C2f,
    b3_0: ConvBlock,
    b3_1: C2f,
    b4_0: ConvBlock,
    b4_1: C2f,
    b5: Sppf,
}

impl DarkNet {
    fn load(vb: VarBuilder, spec: YoloV8Spec) -> CandleResult<Self> {
        Ok(Self {
            b1_0: ConvBlock::load(vb.pp("b1.0"), 3, spec.c_b1, 3, 2, Some(1))?,
            b1_1: ConvBlock::load(vb.pp("b1.1"), spec.c_b1, spec.c_b2, 3, 2, Some(1))?,
            b2_0: C2f::load(vb.pp("b2.0"), spec.c_b2, spec.c_b2, spec.n_short, true)?,
            b2_1: ConvBlock::load(vb.pp("b2.1"), spec.c_b2, spec.f1, 3, 2, Some(1))?,
            b2_2: C2f::load(vb.pp("b2.2"), spec.f1, spec.f1, spec.n_long, true)?,
            b3_0: ConvBlock::load(vb.pp("b3.0"), spec.f1, spec.f2, 3, 2, Some(1))?,
            b3_1: C2f::load(vb.pp("b3.1"), spec.f2, spec.f2, spec.n_long, true)?,
            b4_0: ConvBlock::load(vb.pp("b4.0"), spec.f2, spec.f3, 3, 2, Some(1))?,
            b4_1: C2f::load(vb.pp("b4.1"), spec.f3, spec.f3, spec.n_short, true)?,
            b5: Sppf::load(vb.pp("b5.0"), spec.f3, spec.f3, 5)?,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<(Tensor, Tensor, Tensor)> {
        let x1 = self.b1_1.forward(&self.b1_0.forward(xs)?)?;
        let x2 = self
            .b2_2
            .forward(&self.b2_1.forward(&self.b2_0.forward(&x1)?)?)?;
        let x3 = self.b3_1.forward(&self.b3_0.forward(&x2)?)?;
        let x4 = self.b4_1.forward(&self.b4_0.forward(&x3)?)?;
        let x5 = self.b5.forward(&x4)?;
        Ok((x2, x3, x5))
    }
}

struct YoloV8Neck {
    n1: C2f,
    n2: C2f,
    n3: ConvBlock,
    n4: C2f,
    n5: ConvBlock,
    n6: C2f,
}

impl YoloV8Neck {
    fn load(vb: VarBuilder, spec: YoloV8Spec) -> CandleResult<Self> {
        Ok(Self {
            n1: C2f::load(
                vb.pp("n1"),
                spec.f3 + spec.f2,
                spec.f2,
                spec.n_short,
                false,
            )?,
            n2: C2f::load(
                vb.pp("n2"),
                spec.f2 + spec.f1,
                spec.f1,
                spec.n_short,
                false,
            )?,
            n3: ConvBlock::load(vb.pp("n3"), spec.f1, spec.f1, 3, 2, Some(1))?,
            n4: C2f::load(
                vb.pp("n4"),
                spec.f1 + spec.f2,
                spec.f2,
                spec.n_short,
                false,
            )?,
            n5: ConvBlock::load(vb.pp("n5"), spec.f2, spec.f2, 3, 2, Some(1))?,
            n6: C2f::load(
                vb.pp("n6"),
                spec.f2 + spec.f3,
                spec.f3,
                spec.n_short,
                false,
            )?,
        })
    }

    fn forward(&self, p3: &Tensor, p4: &Tensor, p5: &Tensor) -> CandleResult<(Tensor, Tensor, Tensor)> {
        let x = self
            .n1
            .forward(&Tensor::cat(&[&upsample_nearest_2x(p5)?, p4], 1)?)?;
        let head_1 = self
            .n2
            .forward(&Tensor::cat(&[&upsample_nearest_2x(&x)?, p3], 1)?)?;
        let head_2 = self
            .n4
            .forward(&Tensor::cat(&[&self.n3.forward(&head_1)?, &x], 1)?)?;
        let head_3 = self
            .n6
            .forward(&Tensor::cat(&[&self.n5.forward(&head_2)?, p5], 1)?)?;
        Ok((head_1, head_2, head_3))
    }
}

fn make_anchors(
    xs0: &Tensor,
    xs1: &Tensor,
    xs2: &Tensor,
    (s0, s1, s2): (usize, usize, usize),
    grid_cell_offset: f64,
) -> CandleResult<(Tensor, Tensor)> {
    let dev = xs0.device();
    let mut anchor_points = Vec::with_capacity(3);
    let mut stride_tensor = Vec::with_capacity(3);
    for (xs, stride) in [(xs0, s0), (xs1, s1), (xs2, s2)] {
        let (_, _, h, w) = xs.dims4()?;
        let sx = (Tensor::arange(0, w as u32, dev)?.to_dtype(DType::F32)? + grid_cell_offset)?;
        let sy = (Tensor::arange(0, h as u32, dev)?.to_dtype(DType::F32)? + grid_cell_offset)?;
        let sx = sx
            .reshape((1, sx.elem_count()))?
            .repeat((h, 1))?
            .flatten_all()?;
        let sy = sy
            .reshape((sy.elem_count(), 1))?
            .repeat((1, w))?
            .flatten_all()?;
        anchor_points.push(Tensor::stack(&[&sx, &sy], D::Minus1)?);
        stride_tensor.push((Tensor::ones(h * w, DType::F32, dev)? * stride as f64)?);
    }
    let anchor_points = Tensor::cat(anchor_points.as_slice(), 0)?;
    let stride_tensor = Tensor::cat(stride_tensor.as_slice(), 0)?.unsqueeze(1)?;
    Ok((anchor_points, stride_tensor))
}

fn dist2bbox(distance: &Tensor, anchor_points: &Tensor) -> CandleResult<Tensor> {
    let chunks = distance.chunk(2, 1)?;
    let lt = &chunks[0];
    let rb = &chunks[1];
    let x1y1 = anchor_points.sub(lt)?;
    let x2y2 = anchor_points.add(rb)?;
    let c_xy = ((&x1y1 + &x2y2)? * 0.5)?;
    let wh = (&x2y2 - &x1y1)?;
    Tensor::cat(&[c_xy, wh], 1)
}

struct DetectionHead {
    dfl: Dfl,
    cv2: [(ConvBlock, ConvBlock, Conv2d); 3],
    cv3: [(ConvBlock, ConvBlock, Conv2d); 3],
    ch: usize,
    no: usize,
    num_classes: usize,
}

impl DetectionHead {
    fn load(vb: VarBuilder, spec: YoloV8Spec) -> CandleResult<Self> {
        let filters = (spec.f1, spec.f2, spec.f3);
        let dfl = Dfl::load(vb.pp("dfl"), spec.dfl_ch)?;
        let cv3 = [
            Self::load_cv3(vb.pp("cv3.0"), spec.c1, spec.num_classes, filters.0)?,
            Self::load_cv3(vb.pp("cv3.1"), spec.c1, spec.num_classes, filters.1)?,
            Self::load_cv3(vb.pp("cv3.2"), spec.c1, spec.num_classes, filters.2)?,
        ];
        let cv2 = [
            Self::load_cv2(vb.pp("cv2.0"), spec.c2, spec.dfl_ch, filters.0)?,
            Self::load_cv2(vb.pp("cv2.1"), spec.c2, spec.dfl_ch, filters.1)?,
            Self::load_cv2(vb.pp("cv2.2"), spec.c2, spec.dfl_ch, filters.2)?,
        ];
        Ok(Self {
            dfl,
            cv2,
            cv3,
            ch: spec.dfl_ch,
            no: spec.num_classes + spec.dfl_ch * 4,
            num_classes: spec.num_classes,
        })
    }

    fn load_cv3(
        vb: VarBuilder,
        c1: usize,
        nc: usize,
        filter: usize,
    ) -> CandleResult<(ConvBlock, ConvBlock, Conv2d)> {
        let block0 = ConvBlock::load(vb.pp("0"), filter, c1, 3, 1, None)?;
        let block1 = ConvBlock::load(vb.pp("1"), c1, c1, 3, 1, None)?;
        let conv = conv2d(c1, nc, 1, Conv2dConfig::default(), vb.pp("2"))?;
        Ok((block0, block1, conv))
    }

    fn load_cv2(
        vb: VarBuilder,
        c2: usize,
        ch: usize,
        filter: usize,
    ) -> CandleResult<(ConvBlock, ConvBlock, Conv2d)> {
        let block0 = ConvBlock::load(vb.pp("0"), filter, c2, 3, 1, None)?;
        let block1 = ConvBlock::load(vb.pp("1"), c2, c2, 3, 1, None)?;
        let conv = conv2d(c2, 4 * ch, 1, Conv2dConfig::default(), vb.pp("2"))?;
        Ok((block0, block1, conv))
    }

    fn forward(&self, xs0: &Tensor, xs1: &Tensor, xs2: &Tensor) -> CandleResult<Tensor> {
        let forward_cv = |xs: &Tensor, i: usize| -> CandleResult<Tensor> {
            let xs_2 = self.cv2[i].0.forward(xs)?;
            let xs_2 = self.cv2[i].1.forward(&xs_2)?;
            let xs_2 = self.cv2[i].2.forward(&xs_2)?;

            let xs_3 = self.cv3[i].0.forward(xs)?;
            let xs_3 = self.cv3[i].1.forward(&xs_3)?;
            let xs_3 = self.cv3[i].2.forward(&xs_3)?;
            Tensor::cat(&[&xs_2, &xs_3], 1)
        };
        let xs0 = forward_cv(xs0, 0)?;
        let xs1 = forward_cv(xs1, 1)?;
        let xs2 = forward_cv(xs2, 2)?;

        let (anchors, strides) = make_anchors(&xs0, &xs1, &xs2, (8, 16, 32), 0.5)?;
        let anchors = anchors.transpose(0, 1)?.unsqueeze(0)?;
        let strides = strides.transpose(0, 1)?;

        let reshape = |xs: &Tensor| -> CandleResult<Tensor> {
            let d = xs.dim(0)?;
            let el = xs.elem_count();
            xs.reshape((d, self.no, el / (d * self.no)))
        };
        let ys0 = reshape(&xs0)?;
        let ys1 = reshape(&xs1)?;
        let ys2 = reshape(&xs2)?;

        let x_cat = Tensor::cat(&[ys0, ys1, ys2], 2)?;
        let box_ = x_cat.i((.., ..self.ch * 4))?;
        let cls = x_cat.i((.., self.ch * 4..))?;

        let dbox = dist2bbox(&self.dfl.forward(&box_)?, &anchors)?;
        let dbox = dbox.broadcast_mul(&strides)?;
        Tensor::cat(&[dbox, ops::sigmoid(&cls)?], 1)
    }
}

pub(crate) struct YoloV8 {
    net: DarkNet,
    fpn: YoloV8Neck,
    head: DetectionHead,
}

impl YoloV8 {
    fn load(bytes: Vec<u8>, net_type: &str, device: &Device) -> std::result::Result<Self, String> {
        let shapes = inspect_safetensors_shapes(&bytes)?;
        let spec = YoloV8Spec::from_shapes(&shapes, net_type)?;
        let vb = load_var_builder(bytes, device)?;
        let net = DarkNet::load(vb.pp("net"), spec)
            .map_err(|e| format!("failed to load YOLOv8 backbone: {e}"))?;
        let fpn = YoloV8Neck::load(vb.pp("fpn"), spec)
            .map_err(|e| format!("failed to load YOLOv8 neck: {e}"))?;
        let head = DetectionHead::load(vb.pp("head"), spec)
            .map_err(|e| format!("failed to load YOLOv8 head: {e}"))?;
        Ok(Self { net, fpn, head })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<(usize, Vec<usize>, Vec<f32>)> {
        let (xs1, xs2, xs3) = self.net.forward(xs)?;
        let (xs1, xs2, xs3) = self.fpn.forward(&xs1, &xs2, &xs3)?;
        let pred = self.head.forward(&xs1, &xs2, &xs3)?;
        let pred = pred.to_device(&Device::Cpu)?.to_dtype(DType::F32)?;
        let shape = pred.dims().to_vec();
        let values = pred.flatten_all()?.to_vec1::<f32>()?;
        Ok((self.head.num_classes, shape, values))
    }
}

// ============================================================================
// ResNet image classification (PyTorch / timm / Candle safetensors)
// ============================================================================

fn conv_bn_relu_absorbed(
    c_in: usize,
    c_out: usize,
    ksize: usize,
    padding: usize,
    stride: usize,
    conv_vb: VarBuilder,
    bn_vb: VarBuilder,
) -> CandleResult<Conv2d> {
    let cfg = Conv2dConfig {
        stride,
        padding,
        ..Default::default()
    };
    let bn = batch_norm(c_out, 1e-5, bn_vb)?;
    conv2d_no_bias(c_in, c_out, ksize, cfg, conv_vb)?.absorb_bn(&bn)
}

enum ResNetBlock {
    Basic {
        conv1: Conv2d,
        conv2: Conv2d,
        downsample: Option<Conv2d>,
    },
    Bottleneck {
        conv1: Conv2d,
        conv2: Conv2d,
        conv3: Conv2d,
        downsample: Option<Conv2d>,
    },
}

impl ResNetBlock {
    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        match self {
            Self::Basic {
                conv1,
                conv2,
                downsample,
            } => {
                let ys = conv1.forward(xs)?.relu()?;
                let ys = conv2.forward(&ys)?;
                let skip = match downsample {
                    Some(ds) => ds.forward(xs)?,
                    None => xs.clone(),
                };
                (skip + ys)?.relu()
            }
            Self::Bottleneck {
                conv1,
                conv2,
                conv3,
                downsample,
            } => {
                let ys = conv1.forward(xs)?.relu()?;
                let ys = conv2.forward(&ys)?.relu()?;
                let ys = conv3.forward(&ys)?;
                let skip = match downsample {
                    Some(ds) => ds.forward(xs)?,
                    None => xs.clone(),
                };
                (skip + ys)?.relu()
            }
        }
    }
}

pub(crate) struct ResNet {
    conv1: Conv2d,
    stages: [Vec<ResNetBlock>; 4],
    fc: Linear,
}

impl ResNet {
    fn load(bytes: Vec<u8>, net_type: &str, device: &Device) -> std::result::Result<Self, String> {
        let shapes = inspect_safetensors_shapes(&bytes)?;
        let stem_out = require_dim(&shapes, "conv1.weight", 0)?;
        let num_classes = require_dim(&shapes, "fc.weight", 0)?;
        let fc_in = require_dim(&shapes, "fc.weight", 1)?;

        let mut counts = [0usize; 4];
        let mut is_bottleneck = false;
        for (idx, count) in counts.iter_mut().enumerate() {
            let prefix = format!("layer{}", idx + 1);
            let n = count_indexed(&shapes, &prefix, "conv1.weight");
            if n == 0 {
                return Err(format!(
                    "missing ResNet stage `{prefix}.0.conv1.weight` in safetensors weights"
                ));
            }
            if idx == 0 {
                is_bottleneck = shapes.contains_key("layer1.0.conv3.weight");
            }
            *count = n;
        }

        let preset = match net_type {
            "resnet18" => Some(([2, 2, 2, 2], false)),
            "resnet34" => Some(([3, 4, 6, 3], false)),
            "resnet50" => Some(([3, 4, 6, 3], true)),
            "resnet101" => Some(([3, 4, 23, 3], true)),
            "resnet152" => Some(([3, 8, 36, 3], true)),
            "resnet" | "auto" => None,
            other => {
                return Err(format!(
                    "weights match ResNet, incompatible with requested `{other}`"
                ));
            }
        };
        if let Some((exp_counts, exp_bn)) = preset {
            if counts != exp_counts || is_bottleneck != exp_bn {
                return Err(format!(
                    "weights do not match `{net_type}` (expected blocks={exp_counts:?}, bottleneck={exp_bn}; got blocks={counts:?}, bottleneck={is_bottleneck})"
                ));
            }
        }

        let vb = load_var_builder(bytes, device)?;
        let conv1 = conv_bn_relu_absorbed(3, stem_out, 7, 3, 2, vb.pp("conv1"), vb.pp("bn1"))
            .map_err(|e| format!("failed to load ResNet stem: {e}"))?;

        let mut stages: [Vec<ResNetBlock>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        for stage_idx in 0..4 {
            let stage_name = format!("layer{}", stage_idx + 1);
            let mut blocks = Vec::with_capacity(counts[stage_idx]);
            for block_idx in 0..counts[stage_idx] {
                let prefix = format!("{stage_name}.{block_idx}");
                let bvb = vb.pp(&prefix);
                let stride = if stage_idx > 0 && block_idx == 0 {
                    2
                } else {
                    1
                };
                let downsample_key = format!("{prefix}.downsample.0.weight");
                let downsample = if let Some(ds_shape) = shapes.get(&downsample_key) {
                    if ds_shape.len() != 4 {
                        return Err(format!(
                            "unexpected shape {ds_shape:?} for `{downsample_key}`"
                        ));
                    }
                    Some(
                        conv_bn_relu_absorbed(
                            ds_shape[1],
                            ds_shape[0],
                            ds_shape[2],
                            0,
                            stride,
                            bvb.pp("downsample.0"),
                            bvb.pp("downsample.1"),
                        )
                        .map_err(|e| format!("failed to load ResNet `{prefix}.downsample`: {e}"))?,
                    )
                } else {
                    None
                };

                let c1_shape = require_shape(&shapes, &format!("{prefix}.conv1.weight"))?;
                let c2_shape = require_shape(&shapes, &format!("{prefix}.conv2.weight"))?;
                if c1_shape.len() != 4 || c2_shape.len() != 4 {
                    return Err(format!("unexpected conv rank in ResNet `{prefix}`"));
                }

                let block = if is_bottleneck {
                    let c3_shape = require_shape(&shapes, &format!("{prefix}.conv3.weight"))?;
                    if c3_shape.len() != 4 {
                        return Err(format!(
                            "unexpected conv3 rank in ResNet `{prefix}`: {c3_shape:?}"
                        ));
                    }
                    let conv1 = conv_bn_relu_absorbed(
                        c1_shape[1],
                        c1_shape[0],
                        1,
                        0,
                        1,
                        bvb.pp("conv1"),
                        bvb.pp("bn1"),
                    )
                    .map_err(|e| format!("failed to load ResNet `{prefix}.conv1`: {e}"))?;
                    let conv2 = conv_bn_relu_absorbed(
                        c2_shape[1],
                        c2_shape[0],
                        3,
                        1,
                        stride,
                        bvb.pp("conv2"),
                        bvb.pp("bn2"),
                    )
                    .map_err(|e| format!("failed to load ResNet `{prefix}.conv2`: {e}"))?;
                    let conv3 = conv_bn_relu_absorbed(
                        c3_shape[1],
                        c3_shape[0],
                        1,
                        0,
                        1,
                        bvb.pp("conv3"),
                        bvb.pp("bn3"),
                    )
                    .map_err(|e| format!("failed to load ResNet `{prefix}.conv3`: {e}"))?;
                    ResNetBlock::Bottleneck {
                        conv1,
                        conv2,
                        conv3,
                        downsample,
                    }
                } else {
                    let conv1 = conv_bn_relu_absorbed(
                        c1_shape[1],
                        c1_shape[0],
                        3,
                        1,
                        stride,
                        bvb.pp("conv1"),
                        bvb.pp("bn1"),
                    )
                    .map_err(|e| format!("failed to load ResNet `{prefix}.conv1`: {e}"))?;
                    let conv2 = conv_bn_relu_absorbed(
                        c2_shape[1],
                        c2_shape[0],
                        3,
                        1,
                        1,
                        bvb.pp("conv2"),
                        bvb.pp("bn2"),
                    )
                    .map_err(|e| format!("failed to load ResNet `{prefix}.conv2`: {e}"))?;
                    ResNetBlock::Basic {
                        conv1,
                        conv2,
                        downsample,
                    }
                };
                blocks.push(block);
            }
            stages[stage_idx] = blocks;
        }

        let fc = linear(fc_in, num_classes, vb.pp("fc"))
            .map_err(|e| format!("failed to load ResNet fc head: {e}"))?;
        Ok(Self { conv1, stages, fc })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<(Vec<usize>, Vec<f32>)> {
        let mut xs = self
            .conv1
            .forward(xs)?
            .relu()?
            .pad_with_same(D::Minus1, 1, 1)?
            .pad_with_same(D::Minus2, 1, 1)?
            .max_pool2d_with_stride(3, 2)?;
        for stage in &self.stages {
            for block in stage {
                xs = block.forward(&xs)?;
            }
        }
        let logits = xs
            .mean(D::Minus1)?
            .mean(D::Minus1)?
            .apply(&self.fc)?
            .to_device(&Device::Cpu)?
            .to_dtype(DType::F32)?;
        let shape = logits.dims().to_vec();
        let values = logits.flatten_all()?.to_vec1::<f32>()?;
        Ok((shape, values))
    }
}

// ============================================================================
// ConvNeXt / ConvNeXt-V2 image classification (timm / Candle safetensors)
// ============================================================================

struct ConvNeXtGrn {
    gamma: Tensor,
    beta: Tensor,
    channels_last: bool,
}

impl ConvNeXtGrn {
    fn load(dim: usize, channels_last: bool, vb: VarBuilder) -> CandleResult<Self> {
        let shape = if channels_last {
            vec![1, 1, 1, dim]
        } else {
            vec![1, dim, 1, 1]
        };
        let gamma = vb.get(dim, "weight")?.reshape(shape.as_slice())?;
        let beta = vb.get(dim, "bias")?.reshape(shape.as_slice())?;
        Ok(Self {
            gamma,
            beta,
            channels_last,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let (spatial_dim, channel_dim) = if self.channels_last {
            ([1, 2], 3)
        } else {
            ([2, 3], 1)
        };
        let gx = xs
            .sqr()?
            .sum_keepdim(spatial_dim)?
            .mean_keepdim(spatial_dim)?
            .sqrt()?;
        let gxmean = gx.mean_keepdim(channel_dim)?;
        let nx = gx.broadcast_div(&(gxmean + 1e-6)?)?;
        let out = xs
            .broadcast_mul(&nx)?
            .broadcast_mul(&self.gamma)?
            .broadcast_add(&self.beta)?;
        out + xs
    }
}

enum ConvNeXtMlp {
    Linear {
        fc1: Linear,
        fc2: Linear,
        grn: Option<ConvNeXtGrn>,
    },
    Conv {
        fc1: Conv2d,
        fc2: Conv2d,
        grn: Option<ConvNeXtGrn>,
    },
}

impl ConvNeXtMlp {
    fn load(dim: usize, use_conv_mlp: bool, has_grn: bool, vb: VarBuilder) -> CandleResult<Self> {
        let hidden = dim * 4;
        if use_conv_mlp {
            let fc1 = conv2d(dim, hidden, 1, Conv2dConfig::default(), vb.pp("fc1"))?;
            let fc2 = conv2d(hidden, dim, 1, Conv2dConfig::default(), vb.pp("fc2"))?;
            let grn = if has_grn {
                Some(ConvNeXtGrn::load(hidden, false, vb.pp("grn"))?)
            } else {
                None
            };
            Ok(Self::Conv { fc1, fc2, grn })
        } else {
            let fc1 = linear(dim, hidden, vb.pp("fc1"))?;
            let fc2 = linear(hidden, dim, vb.pp("fc2"))?;
            let grn = if has_grn {
                Some(ConvNeXtGrn::load(hidden, true, vb.pp("grn"))?)
            } else {
                None
            };
            Ok(Self::Linear { fc1, fc2, grn })
        }
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        match self {
            Self::Linear { fc1, fc2, grn } => {
                let mut xs = xs.apply(fc1)?.gelu_erf()?;
                if let Some(g) = grn {
                    xs = g.forward(&xs)?;
                }
                xs.apply(fc2)
            }
            Self::Conv { fc1, fc2, grn } => {
                let mut xs = xs.apply(fc1)?.gelu_erf()?;
                if let Some(g) = grn {
                    xs = g.forward(&xs)?;
                }
                xs.apply(fc2)
            }
        }
    }
}

struct ConvNeXtBlock {
    conv_dw: Conv2d,
    norm: LayerNorm,
    mlp: ConvNeXtMlp,
    gamma: Option<Tensor>,
    use_conv_mlp: bool,
}

impl ConvNeXtBlock {
    fn load(
        dim: usize,
        use_conv_mlp: bool,
        has_gamma: bool,
        has_grn: bool,
        vb: VarBuilder,
    ) -> CandleResult<Self> {
        let dw_cfg = Conv2dConfig {
            groups: dim,
            padding: 3,
            ..Default::default()
        };
        let conv_dw = conv2d(dim, dim, 7, dw_cfg, vb.pp("conv_dw"))?;
        let norm = layer_norm(dim, 1e-6, vb.pp("norm"))?;
        let mlp = ConvNeXtMlp::load(dim, use_conv_mlp, has_grn, vb.pp("mlp"))?;
        let gamma = if has_gamma {
            Some(vb.get(dim, "gamma")?.reshape((1, dim, 1, 1))?)
        } else {
            None
        };
        Ok(Self {
            conv_dw,
            norm,
            mlp,
            gamma,
            use_conv_mlp,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let residual = xs;
        let xs = self.conv_dw.forward(xs)?;
        let mut xs = if self.use_conv_mlp {
            let xs = xs
                .permute((0, 2, 3, 1))?
                .apply(&self.norm)?
                .permute((0, 3, 1, 2))?;
            self.mlp.forward(&xs)?
        } else {
            let xs = xs.permute((0, 2, 3, 1))?.apply(&self.norm)?;
            self.mlp.forward(&xs)?.permute((0, 3, 1, 2))?
        };
        if let Some(gamma) = &self.gamma {
            xs = xs.broadcast_mul(gamma)?;
        }
        xs + residual
    }
}

struct ConvNeXtDownsample {
    norm: LayerNorm,
    conv: Conv2d,
}

impl ConvNeXtDownsample {
    fn load(c_in: usize, c_out: usize, vb: VarBuilder) -> CandleResult<Self> {
        let norm = layer_norm(c_in, 1e-6, vb.pp(0))?;
        let conv = conv2d(
            c_in,
            c_out,
            2,
            Conv2dConfig {
                stride: 2,
                ..Default::default()
            },
            vb.pp(1),
        )?;
        Ok(Self { norm, conv })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let xs = xs
            .permute((0, 2, 3, 1))?
            .apply(&self.norm)?
            .permute((0, 3, 1, 2))?;
        self.conv.forward(&xs)
    }
}

struct ConvNeXtStage {
    downsample: Option<ConvNeXtDownsample>,
    blocks: Vec<ConvNeXtBlock>,
}

impl ConvNeXtStage {
    fn forward(&self, xs: &Tensor) -> CandleResult<Tensor> {
        let mut xs = match &self.downsample {
            Some(ds) => ds.forward(xs)?,
            None => xs.clone(),
        };
        for block in &self.blocks {
            xs = block.forward(&xs)?;
        }
        Ok(xs)
    }
}

pub(crate) struct ConvNeXt {
    stem_conv: Conv2d,
    stem_norm: LayerNorm,
    stages: [ConvNeXtStage; 4],
    head_norm: LayerNorm,
    head_fc: Linear,
}

impl ConvNeXt {
    fn load(bytes: Vec<u8>, net_type: &str, device: &Device) -> std::result::Result<Self, String> {
        let shapes = inspect_safetensors_shapes(&bytes)?;
        let stem_out = require_dim(&shapes, "stem.0.weight", 0)?;
        let num_classes = require_dim(&shapes, "head.fc.weight", 0)?;
        let fc1_shape = require_shape(&shapes, "stages.0.blocks.0.mlp.fc1.weight")?;
        let use_conv_mlp = fc1_shape.len() == 4;

        let mut counts = [0usize; 4];
        let mut channels = [0usize; 4];
        for stage_idx in 0..4 {
            let prefix = format!("stages.{stage_idx}.blocks");
            let n = count_indexed(&shapes, &prefix, "conv_dw.weight");
            if n == 0 {
                return Err(format!(
                    "missing ConvNeXt stage `{prefix}.0.conv_dw.weight` in safetensors weights"
                ));
            }
            counts[stage_idx] = n;
            channels[stage_idx] =
                require_dim(&shapes, &format!("{prefix}.0.conv_dw.weight"), 0)?;
        }

        let preset = match net_type {
            "convnext-atto" => Some(([2, 2, 6, 2], [40, 80, 160, 320])),
            "convnext-femto" => Some(([2, 2, 6, 2], [48, 96, 192, 384])),
            "convnext-pico" => Some(([2, 2, 6, 2], [64, 128, 256, 512])),
            "convnext-nano" => Some(([2, 2, 8, 2], [80, 160, 320, 640])),
            "convnext-tiny" => Some(([3, 3, 9, 3], [96, 192, 384, 768])),
            "convnext-small" => Some(([3, 3, 27, 3], [96, 192, 384, 768])),
            "convnext-base" => Some(([3, 3, 27, 3], [128, 256, 512, 1024])),
            "convnext-large" => Some(([3, 3, 27, 3], [192, 384, 768, 1536])),
            "convnext-xlarge" => Some(([3, 3, 27, 3], [256, 512, 1024, 2048])),
            "convnext-huge" => Some(([3, 3, 27, 3], [352, 704, 1408, 2816])),
            "convnext" | "auto" => None,
            other => {
                return Err(format!(
                    "weights match ConvNeXt, incompatible with requested `{other}`"
                ));
            }
        };
        if let Some((exp_counts, exp_channels)) = preset {
            if counts != exp_counts || channels != exp_channels {
                return Err(format!(
                    "weights do not match `{net_type}` (expected blocks={exp_counts:?}, channels={exp_channels:?}; got blocks={counts:?}, channels={channels:?})"
                ));
            }
        }

        let vb = load_var_builder(bytes, device)?;
        let stem_conv = conv2d(
            3,
            stem_out,
            4,
            Conv2dConfig {
                stride: 4,
                ..Default::default()
            },
            vb.pp("stem.0"),
        )
        .map_err(|e| format!("failed to load ConvNeXt stem conv: {e}"))?;
        let stem_norm = layer_norm(stem_out, 1e-6, vb.pp("stem.1"))
            .map_err(|e| format!("failed to load ConvNeXt stem norm: {e}"))?;

        let make_stage = |stage_idx: usize| -> std::result::Result<ConvNeXtStage, String> {
            let svb = vb.pp(format!("stages.{stage_idx}"));
            let dim = channels[stage_idx];
            let downsample = if stage_idx > 0 {
                let prev = channels[stage_idx - 1];
                Some(
                    ConvNeXtDownsample::load(prev, dim, svb.pp("downsample"))
                        .map_err(|e| format!("failed to load ConvNeXt stage {stage_idx} downsample: {e}"))?,
                )
            } else {
                None
            };
            let mut blocks = Vec::with_capacity(counts[stage_idx]);
            for block_idx in 0..counts[stage_idx] {
                let key_prefix = format!("stages.{stage_idx}.blocks.{block_idx}");
                let has_gamma = shapes.contains_key(&format!("{key_prefix}.gamma"));
                let has_grn = shapes.contains_key(&format!("{key_prefix}.mlp.grn.weight"));
                blocks.push(
                    ConvNeXtBlock::load(
                        dim,
                        use_conv_mlp,
                        has_gamma,
                        has_grn,
                        svb.pp(format!("blocks.{block_idx}")),
                    )
                    .map_err(|e| format!("failed to load ConvNeXt block `{key_prefix}`: {e}"))?,
                );
            }
            Ok(ConvNeXtStage { downsample, blocks })
        };

        let stages = [make_stage(0)?, make_stage(1)?, make_stage(2)?, make_stage(3)?];
        let head_norm = layer_norm(channels[3], 1e-6, vb.pp("head.norm"))
            .map_err(|e| format!("failed to load ConvNeXt head norm: {e}"))?;
        let head_fc = linear(channels[3], num_classes, vb.pp("head.fc"))
            .map_err(|e| format!("failed to load ConvNeXt head fc: {e}"))?;

        Ok(Self {
            stem_conv,
            stem_norm,
            stages,
            head_norm,
            head_fc,
        })
    }

    fn forward(&self, xs: &Tensor) -> CandleResult<(Vec<usize>, Vec<f32>)> {
        let mut xs = self
            .stem_conv
            .forward(xs)?
            .permute((0, 2, 3, 1))?
            .apply(&self.stem_norm)?
            .permute((0, 3, 1, 2))?;
        for stage in &self.stages {
            xs = stage.forward(&xs)?;
        }
        let logits = xs
            .mean(D::Minus2)?
            .mean(D::Minus1)?
            .apply(&self.head_norm)?
            .apply(&self.head_fc)?
            .to_device(&Device::Cpu)?
            .to_dtype(DType::F32)?;
        let shape = logits.dims().to_vec();
        let values = logits.flatten_all()?.to_vec1::<f32>()?;
        Ok((shape, values))
    }
}

// ============================================================================
// Public internal model wrappers
// ============================================================================

pub(crate) enum DetectionModel {
    YoloV8(YoloV8),
}

impl DetectionModel {
    pub(crate) fn load(
        bytes: Vec<u8>,
        net_type: &str,
        device: &Device,
    ) -> std::result::Result<Self, String> {
        let normalized = net_type.trim().to_ascii_lowercase();
        let model = YoloV8::load(bytes, &normalized, device)?;
        Ok(Self::YoloV8(model))
    }

    pub(crate) fn forward(
        &self,
        xs: &Tensor,
    ) -> std::result::Result<(usize, Vec<usize>, Vec<f32>), String> {
        match self {
            Self::YoloV8(model) => model.forward(xs).map_err(|e| e.to_string()),
        }
    }
}

pub(crate) enum ClassificationModel {
    ResNet(ResNet),
    ConvNeXt(Box<ConvNeXt>),
}

impl ClassificationModel {
    pub(crate) fn load(
        bytes: Vec<u8>,
        net_type: &str,
        device: &Device,
    ) -> std::result::Result<Self, String> {
        let normalized = net_type.trim().to_ascii_lowercase();
        let shapes = inspect_safetensors_shapes(&bytes)?;
        let is_convnext =
            shapes.contains_key("stem.0.weight") && shapes.contains_key("head.fc.weight");
        let is_resnet =
            shapes.contains_key("conv1.weight") && shapes.contains_key("layer1.0.conv1.weight");

        let want_convnext = normalized == "convnext" || normalized.starts_with("convnext-");
        let want_resnet = normalized == "resnet" || normalized.starts_with("resnet");
        if normalized != "auto" && !want_convnext && !want_resnet {
            return Err(format!(
                "unsupported classification architecture `{net_type}`; expected auto, resnet{{18,34,50,101,152}}, or convnext-{{atto,femto,pico,nano,tiny,small,base,large,xlarge,huge}}"
            ));
        }

        if want_convnext || (normalized == "auto" && is_convnext) {
            return ConvNeXt::load(bytes, &normalized, device).map(|m| Self::ConvNeXt(Box::new(m)));
        }
        if want_resnet || (normalized == "auto" && is_resnet) {
            return ResNet::load(bytes, &normalized, device).map(Self::ResNet);
        }

        Err(
            "unrecognized classification .safetensors layout; expected ResNet (`conv1.weight`, `layer1.0.conv1.weight`, `fc.weight`) or ConvNeXt (`stem.0.weight`, `stages.0.blocks.0.conv_dw.weight`, `head.fc.weight`)"
                .to_string(),
        )
    }

    pub(crate) fn min_input_size(&self) -> u32 {
        match self {
            Self::ResNet(_) => 16,
            Self::ConvNeXt(_) => 32,
        }
    }

    pub(crate) fn forward(
        &self,
        xs: &Tensor,
    ) -> std::result::Result<(Vec<usize>, Vec<f32>), String> {
        match self {
            Self::ResNet(model) => model.forward(xs).map_err(|e| e.to_string()),
            Self::ConvNeXt(model) => model.forward(xs).map_err(|e| e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn candle_models_are_send_and_sync() {
        assert_send_sync::<DetectionModel>();
        assert_send_sync::<ClassificationModel>();
    }
}
