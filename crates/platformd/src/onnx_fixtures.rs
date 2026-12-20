//! Pure-Rust Deterministic ONNX Test Fixture Generator (`supacloud-platformd generate-onnx-fixtures`).
//!
//! Replaces legacy `scripts/generate_onnx_test_fixtures.py` without Python, NumPy, or `onnx` pip packages.
//! Encodes valid ONNX IR v8 / opset 17 Protobuf models directly.

use std::fs;
use std::path::{Path, PathBuf};

const TENSOR_FLOAT: u64 = 1;
const TENSOR_INT64: u64 = 7;
const ATTR_INT: u64 = 2;
const ATTR_INTS: u64 = 7;

fn push_varint(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn push_tag(out: &mut Vec<u8>, field_number: u32, wire_type: u8) {
    push_varint(out, (u64::from(field_number) << 3) | u64::from(wire_type));
}

fn push_varint_field(out: &mut Vec<u8>, field_number: u32, value: u64) {
    push_tag(out, field_number, 0);
    push_varint(out, value);
}

fn push_bytes_field(out: &mut Vec<u8>, field_number: u32, bytes: &[u8]) {
    push_tag(out, field_number, 2);
    push_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn push_str_field(out: &mut Vec<u8>, field_number: u32, s: &str) {
    push_bytes_field(out, field_number, s.as_bytes());
}

fn encode_value_info(name: &str, elem_type: u64, shape: &[i64]) -> Vec<u8> {
    let mut shape_proto = Vec::new();
    for &dim in shape {
        let mut dim_proto = Vec::new();
        push_varint_field(&mut dim_proto, 1, dim as u64);
        push_bytes_field(&mut shape_proto, 1, &dim_proto);
    }
    let mut tensor_type = Vec::new();
    push_varint_field(&mut tensor_type, 1, elem_type);
    push_bytes_field(&mut tensor_type, 2, &shape_proto);

    let mut type_proto = Vec::new();
    push_bytes_field(&mut type_proto, 1, &tensor_type);

    let mut vi = Vec::new();
    push_str_field(&mut vi, 1, name);
    push_bytes_field(&mut vi, 2, &type_proto);
    vi
}

fn encode_attr_int(name: &str, val: i64) -> Vec<u8> {
    let mut attr = Vec::new();
    push_str_field(&mut attr, 1, name);
    push_varint_field(&mut attr, 3, val as u64);
    push_varint_field(&mut attr, 20, ATTR_INT);
    attr
}

fn encode_attr_ints(name: &str, vals: &[i64]) -> Vec<u8> {
    let mut attr = Vec::new();
    push_str_field(&mut attr, 1, name);
    for &v in vals {
        push_varint_field(&mut attr, 8, v as u64);
    }
    push_varint_field(&mut attr, 20, ATTR_INTS);
    attr
}

fn encode_node(op_type: &str, inputs: &[&str], outputs: &[&str], attrs: &[Vec<u8>]) -> Vec<u8> {
    let mut node = Vec::new();
    for inp in inputs {
        push_str_field(&mut node, 1, inp);
    }
    for out in outputs {
        push_str_field(&mut node, 2, out);
    }
    push_str_field(&mut node, 4, op_type);
    for attr in attrs {
        push_bytes_field(&mut node, 5, attr);
    }
    node
}

fn encode_f32_tensor(name: &str, dims: &[i64], values: &[f32]) -> Vec<u8> {
    let mut t = Vec::new();
    for &d in dims {
        push_varint_field(&mut t, 1, d as u64);
    }
    push_varint_field(&mut t, 2, TENSOR_FLOAT);
    push_str_field(&mut t, 8, name);
    let mut raw = Vec::with_capacity(values.len() * 4);
    for &v in values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    push_bytes_field(&mut t, 9, &raw);
    t
}

fn encode_i64_tensor(name: &str, dims: &[i64], values: &[i64]) -> Vec<u8> {
    let mut t = Vec::new();
    for &d in dims {
        push_varint_field(&mut t, 1, d as u64);
    }
    push_varint_field(&mut t, 2, TENSOR_INT64);
    push_str_field(&mut t, 8, name);
    let mut raw = Vec::with_capacity(values.len() * 8);
    for &v in values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    push_bytes_field(&mut t, 9, &raw);
    t
}

fn encode_model(
    graph_name: &str,
    nodes: &[Vec<u8>],
    inputs: &[Vec<u8>],
    outputs: &[Vec<u8>],
    initializers: &[Vec<u8>],
) -> Vec<u8> {
    let mut graph = Vec::new();
    for n in nodes {
        push_bytes_field(&mut graph, 1, n);
    }
    push_str_field(&mut graph, 2, graph_name);
    for init in initializers {
        push_bytes_field(&mut graph, 5, init);
    }
    for inp in inputs {
        push_bytes_field(&mut graph, 11, inp);
    }
    for out in outputs {
        push_bytes_field(&mut graph, 12, out);
    }

    let mut opset = Vec::new();
    push_str_field(&mut opset, 1, "");
    push_varint_field(&mut opset, 2, 17);

    let mut model = Vec::new();
    push_varint_field(&mut model, 1, 8); // ir_version = 8
    push_bytes_field(&mut model, 7, &graph);
    push_bytes_field(&mut model, 8, &opset);
    model
}

fn save_fixture(out_dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let target = out_dir.join(name);
    fs::write(&target, bytes).map_err(|e| e.to_string())?;
    Ok(target)
}

fn make_yolox_detection() -> Vec<u8> {
    let mut base = vec![0.0_f32; 60];
    base[0..6].copy_from_slice(&[20.0, 20.0, 20.0, 20.0, 0.5, 0.5]);
    base[6..12].copy_from_slice(&[21.0, 20.0, 20.0, 20.0, 0.5, 0.5]);
    base[12..18].copy_from_slice(&[50.0, 50.0, 10.0, 10.0, 0.4, 0.5]);
    for cand in 3..10 {
        base[cand * 6..(cand + 1) * 6].copy_from_slice(&[0.0, 0.0, 1.0, 1.0, 0.001, 0.001]);
    }
    let mut delta = vec![0.0_f32; 60];
    delta[0..6].copy_from_slice(&[0.0, 0.0, 0.0, 0.0, 0.4, 0.4]);
    delta[6..12].copy_from_slice(&[0.0, 0.0, 0.0, 0.0, 0.4, 0.35]);
    delta[12..18].copy_from_slice(&[0.0, 0.0, 0.0, 0.0, 0.5, 0.4]);

    encode_model(
        "yolox_detection_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["mean"],
                &[
                    encode_attr_ints("axes", &[0, 1, 2, 3]),
                    encode_attr_int("keepdims", 0),
                ],
            ),
            encode_node("Mul", &["mean", "delta"], &["scaled"], &[]),
            encode_node("Add", &["base", "scaled"], &["output"], &[]),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 64, 64])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 10, 6])],
        &[
            encode_f32_tensor("base", &[1, 10, 6], &base),
            encode_f32_tensor("delta", &[1, 10, 6], &delta),
        ],
    )
}

fn make_yolox_raw() -> Vec<u8> {
    let mut base = vec![0.0_f32; 21 * 6];
    for cand in 0..21 {
        base[cand * 6 + 4] = 0.001;
        base[cand * 6 + 5] = 0.001;
    }
    base[6 * 6..7 * 6].copy_from_slice(&[0.0, 0.0, 0.0, 0.0, 0.5, 0.5]);
    let mut delta = vec![0.0_f32; 21 * 6];
    delta[6 * 6..7 * 6].copy_from_slice(&[0.0, 0.0, 0.0, 0.0, 0.4, 0.4]);

    encode_model(
        "yolox_raw_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["mean"],
                &[
                    encode_attr_ints("axes", &[0, 1, 2, 3]),
                    encode_attr_int("keepdims", 0),
                ],
            ),
            encode_node("Mul", &["mean", "delta"], &["scaled"], &[]),
            encode_node("Add", &["base", "scaled"], &["output"], &[]),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 32, 32])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 21, 6])],
        &[
            encode_f32_tensor("base", &[1, 21, 6], &base),
            encode_f32_tensor("delta", &[1, 21, 6], &delta),
        ],
    )
}

fn make_yolov8_detection() -> Vec<u8> {
    let mut base = vec![0.0_f32; 6 * 10];
    let set = |b: &mut [f32], attr: usize, cand: usize, val: f32| {
        b[attr * 10 + cand] = val;
    };
    set(&mut base, 0, 0, 16.0);
    set(&mut base, 1, 0, 16.0);
    set(&mut base, 2, 0, 16.0);
    set(&mut base, 3, 0, 16.0);
    set(&mut base, 4, 0, 0.4);
    set(&mut base, 5, 0, 0.2);
    for cand in 1..10 {
        set(&mut base, 0, cand, 0.0);
        set(&mut base, 1, cand, 0.0);
        set(&mut base, 2, cand, 1.0);
        set(&mut base, 3, cand, 1.0);
        set(&mut base, 4, cand, 0.001);
        set(&mut base, 5, cand, 0.001);
    }
    let mut delta = vec![0.0_f32; 6 * 10];
    delta[4 * 10] = 0.6;

    encode_model(
        "yolov8_detection_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["channel_means"],
                &[
                    encode_attr_ints("axes", &[0, 2, 3]),
                    encode_attr_int("keepdims", 1),
                ],
            ),
            encode_node(
                "Slice",
                &["channel_means", "starts", "ends", "axes"],
                &["red_channel"],
                &[],
            ),
            encode_node(
                "Reshape",
                &["red_channel", "broadcast_shape"],
                &["red_mean"],
                &[],
            ),
            encode_node("Mul", &["red_mean", "delta"], &["scaled"], &[]),
            encode_node("Add", &["base", "scaled"], &["output"], &[]),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 32, 32])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 6, 10])],
        &[
            encode_f32_tensor("base", &[1, 6, 10], &base),
            encode_f32_tensor("delta", &[1, 6, 10], &delta),
            encode_i64_tensor("starts", &[1], &[0]),
            encode_i64_tensor("ends", &[1], &[1]),
            encode_i64_tensor("axes", &[1], &[1]),
            encode_i64_tensor("broadcast_shape", &[3], &[1, 1, 1]),
        ],
    )
}

fn make_classifier_nchw() -> Vec<u8> {
    let weights = [
        5.0, -2.0, -2.0, -2.0, -2.0, 5.0, -2.0, -2.0, -2.0, -2.0, 5.0, -2.0,
    ];
    let bias = [0.0, 0.0, 0.0, 0.0];
    encode_model(
        "classifier_nchw_imagenet_fixture",
        &[
            encode_node("GlobalAveragePool", &["images"], &["pooled"], &[]),
            encode_node(
                "Flatten",
                &["pooled"],
                &["flat"],
                &[encode_attr_int("axis", 1)],
            ),
            encode_node("MatMul", &["flat", "weights"], &["logits"], &[]),
            encode_node("Add", &["logits", "bias"], &["biased"], &[]),
            encode_node(
                "Softmax",
                &["biased"],
                &["output"],
                &[encode_attr_int("axis", 1)],
            ),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 16, 16])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 4])],
        &[
            encode_f32_tensor("weights", &[3, 4], &weights),
            encode_f32_tensor("bias", &[4], &bias),
        ],
    )
}

fn make_classifier_nhwc() -> Vec<u8> {
    let weights = [4.0, -1.0, -1.0, -1.0, 4.0, -1.0, -1.0, -1.0, 4.0];
    encode_model(
        "classifier_nhwc_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["means"],
                &[
                    encode_attr_ints("axes", &[0, 1, 2]),
                    encode_attr_int("keepdims", 1),
                ],
            ),
            encode_node("Reshape", &["means", "shape"], &["flat"], &[]),
            encode_node("MatMul", &["flat", "weights"], &["logits"], &[]),
            encode_node(
                "Softmax",
                &["logits"],
                &["output"],
                &[encode_attr_int("axis", 1)],
            ),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 16, 16, 3])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 3])],
        &[
            encode_f32_tensor("weights", &[3, 3], &weights),
            encode_i64_tensor("shape", &[2], &[1, 3]),
        ],
    )
}

fn make_classifier_pairs() -> Vec<u8> {
    let pairs = [0.0, 0.15, 2.0, 0.9, 1.0, 0.4];
    encode_model(
        "classifier_pairs_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["mean"],
                &[
                    encode_attr_ints("axes", &[0, 1, 2, 3]),
                    encode_attr_int("keepdims", 0),
                ],
            ),
            encode_node("Mul", &["mean", "zero"], &["zero_scalar"], &[]),
            encode_node("Add", &["pairs", "zero_scalar"], &["output"], &[]),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 8, 8])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 3, 2])],
        &[
            encode_f32_tensor("pairs", &[1, 3, 2], &pairs),
            encode_f32_tensor("zero", &[], &[0.0]),
        ],
    )
}

fn make_classifier_small_logits() -> Vec<u8> {
    let logits = [0.1, 0.2, 0.3];
    encode_model(
        "classifier_small_logits_fixture",
        &[
            encode_node(
                "ReduceMean",
                &["images"],
                &["mean"],
                &[
                    encode_attr_ints("axes", &[0, 1, 2, 3]),
                    encode_attr_int("keepdims", 0),
                ],
            ),
            encode_node("Mul", &["mean", "zero"], &["zero_scalar"], &[]),
            encode_node("Add", &["logits", "zero_scalar"], &["output"], &[]),
        ],
        &[encode_value_info("images", TENSOR_FLOAT, &[1, 3, 8, 8])],
        &[encode_value_info("output", TENSOR_FLOAT, &[1, 3])],
        &[
            encode_f32_tensor("logits", &[1, 3], &logits),
            encode_f32_tensor("zero", &[], &[0.0]),
        ],
    )
}

pub fn generate_all_onnx_fixtures(out_dir: &Path) -> Result<Vec<(PathBuf, usize)>, String> {
    let specs: [(&str, Vec<u8>); 7] = [
        ("yolox_1class_mean_gate.onnx", make_yolox_detection()),
        ("yolox_raw_grid.onnx", make_yolox_raw()),
        ("yolov8_2class_channel_gate.onnx", make_yolov8_detection()),
        ("classifier_nchw_imagenet.onnx", make_classifier_nchw()),
        ("classifier_nhwc_half.onnx", make_classifier_nhwc()),
        ("classifier_pairs.onnx", make_classifier_pairs()),
        (
            "classifier_small_logits.onnx",
            make_classifier_small_logits(),
        ),
    ];
    let mut out = Vec::with_capacity(specs.len());
    for (name, bytes) in specs {
        let p = save_fixture(out_dir, name, &bytes)?;
        out.push((p, bytes.len()));
    }
    Ok(out)
}

pub fn run_generate_onnx_fixtures_cli(args: &[String]) -> Result<(), String> {
    let out_dir = args
        .windows(2)
        .find(|w| w[0] == "--output-dir")
        .map(|w| PathBuf::from(&w[1]))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("crates/image-core/tests/fixtures/onnx")
        });
    let written = generate_all_onnx_fixtures(&out_dir)?;
    for (path, size) in written {
        println!("wrote {} ({size} bytes)", path.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_all_seven_deterministic_onnx_fixtures() {
        let dir = tempfile::tempdir().unwrap();
        let first = generate_all_onnx_fixtures(dir.path()).unwrap();
        assert_eq!(first.len(), 7);
        for (path, size) in &first {
            assert!(path.is_file());
            assert!(*size > 64);
            // Must start with ModelProto ir_version = 8 (tag 0x08, val 0x08)
            let bytes = fs::read(path).unwrap();
            assert_eq!(&bytes[..2], &[0x08, 0x08]);
        }
    }
}
