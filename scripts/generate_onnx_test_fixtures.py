#!/usr/bin/env python3
"""Generate small deterministic ONNX fixtures used by Rust inference tests.

The graphs are intentionally tiny and dependency-free (no real trained weights),
but they are valid ONNX models executed through ONNX Runtime.  They exercise:
- YOLOX-style [1, candidates, 4+obj+classes] output with input-dependent scores
- YOLOv8-style [1, 4+classes, candidates] output and swap_rb channel selection
- NCHW/ImageNet classifier -> softmax logits
- NHWC classifier -> direct probabilities
- flat class-pair output layout

Run from repository root:
    python3 scripts/generate_onnx_test_fixtures.py
"""
from pathlib import Path
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

OUT_DIR = Path(__file__).resolve().parent.parent / "crates/image-core/tests/fixtures/onnx"


def save_model(graph: onnx.GraphProto, name: str) -> None:
    onnx.checker.check_model(graph)
    inferred = onnx.shape_inference.infer_shapes(graph)
    onnx.checker.check_model(inferred)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    target = OUT_DIR / name
    onnx.save(inferred, target)
    print(f"wrote {target} ({target.stat().st_size} bytes)")


def make_yolox_detection() -> None:
    # Output shape [1, 10 candidates, 6 attrs]: cx, cy, w, h, objectness, class0.
    # Candidate confidence depends on normalized input mean; white image (half => 1.0)
    # yields two detections (one suppressed duplicate), black image yields none.
    base = np.zeros((1, 10, 6), dtype=np.float32)
    base[0, 0] = [20.0, 20.0, 20.0, 20.0, 0.5, 0.5]
    base[0, 1] = [21.0, 20.0, 20.0, 20.0, 0.5, 0.5]
    base[0, 2] = [50.0, 50.0, 10.0, 10.0, 0.4, 0.5]
    base[0, 3:] = [0.0, 0.0, 1.0, 1.0, 0.001, 0.001]
    delta = np.zeros((1, 10, 6), dtype=np.float32)
    delta[0, 0] = [0.0, 0.0, 0.0, 0.0, 0.4, 0.4]
    delta[0, 1] = [0.0, 0.0, 0.0, 0.0, 0.4, 0.35]
    delta[0, 2] = [0.0, 0.0, 0.0, 0.0, 0.5, 0.4]
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 64, 64])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 10, 6])
    nodes = [
        helper.make_node("ReduceMean", ["images"], ["mean"], axes=[0, 1, 2, 3], keepdims=0),
        helper.make_node("Mul", ["mean", "delta"], ["scaled"]),
        helper.make_node("Add", ["base", "scaled"], ["output"]),
    ]
    graph = helper.make_graph(
        nodes,
        "yolox_detection_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(base, "base"),
            numpy_helper.from_array(delta, "delta"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "yolox_1class_mean_gate.onnx")


def make_yolov8_detection() -> None:
    # Output shape [1, 6 attrs, 10 candidates] attr-major: cx, cy, w, h, class0, class1.
    # class0 score depends on input channel 0 mean, so swap_rb changes the result for red.
    base = np.zeros((1, 6, 10), dtype=np.float32)
    # rows are attributes, columns candidates
    base[0, 0, 0] = 16.0
    base[0, 1, 0] = 16.0
    base[0, 2, 0] = 16.0
    base[0, 3, 0] = 16.0
    base[0, 4, 0] = 0.4
    base[0, 5, 0] = 0.2
    base[0, 0, 1:] = [0.0] * 9
    base[0, 1, 1:] = [0.0] * 9
    base[0, 2, 1:] = [1.0] * 9
    base[0, 3, 1:] = [1.0] * 9
    base[0, 4, 1:] = [0.001] * 9
    base[0, 5, 1:] = [0.001] * 9
    delta = np.zeros((1, 6, 10), dtype=np.float32)
    delta[0, 4, 0] = 0.6
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 32, 32])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 6, 10])
    nodes = [
        helper.make_node("ReduceMean", ["images"], ["channel_means"], axes=[0, 2, 3], keepdims=1),
        helper.make_node("Slice", ["channel_means", "starts", "ends", "axes"], ["red_channel"]),
        helper.make_node("Reshape", ["red_channel", "broadcast_shape"], ["red_mean"]),
        helper.make_node("Mul", ["red_mean", "delta"], ["scaled"]),
        helper.make_node("Add", ["base", "scaled"], ["output"]),
    ]
    graph = helper.make_graph(
        nodes,
        "yolov8_detection_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(base, "base"),
            numpy_helper.from_array(delta, "delta"),
            numpy_helper.from_array(np.array([0], dtype=np.int64), "starts"),
            numpy_helper.from_array(np.array([1], dtype=np.int64), "ends"),
            numpy_helper.from_array(np.array([1], dtype=np.int64), "axes"),
            numpy_helper.from_array(np.array([1, 1, 1], dtype=np.int64), "broadcast_shape"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "yolov8_2class_channel_gate.onnx")


def make_yolox_raw() -> None:
    # Raw YOLOX grid output [1, 21 candidates, 6 attrs] for 32x32 input:
    # strides 8 (4x4), 16 (2x2), 32 (1x1) => 21 raw candidates.
    # Candidate at grid (gx=2, gy=1) of stride 8: tx=0, ty=0, tw=0, th=0,
    # obj/class confidence scales with input mean.
    base = np.zeros((1, 21, 6), dtype=np.float32)
    base[0, :, 4:6] = 0.001
    base[0, 6] = [0.0, 0.0, 0.0, 0.0, 0.5, 0.5]
    delta = np.zeros((1, 21, 6), dtype=np.float32)
    delta[0, 6] = [0.0, 0.0, 0.0, 0.0, 0.4, 0.4]
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 32, 32])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 21, 6])
    nodes = [
        helper.make_node("ReduceMean", ["images"], ["mean"], axes=[0, 1, 2, 3], keepdims=0),
        helper.make_node("Mul", ["mean", "delta"], ["scaled"]),
        helper.make_node("Add", ["base", "scaled"], ["output"]),
    ]
    graph = helper.make_graph(
        nodes,
        "yolox_raw_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(base, "base"),
            numpy_helper.from_array(delta, "delta"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "yolox_raw_grid.onnx")


def make_classifier_nchw() -> None:
    # NCHW input [1,3,16,16], ImageNet normalization is applied by Rust before inference.
    # GAP -> 3 channel means -> 4 logits -> softmax.
    weights = np.array(
        [
            [5.0, -2.0, -2.0, -2.0],
            [-2.0, 5.0, -2.0, -2.0],
            [-2.0, -2.0, 5.0, -2.0],
        ],
        dtype=np.float32,
    )
    bias = np.array([0.0, 0.0, 0.0, 0.0], dtype=np.float32)
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 16, 16])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 4])
    nodes = [
        helper.make_node("GlobalAveragePool", ["images"], ["pooled"]),
        helper.make_node("Flatten", ["pooled"], ["flat"], axis=1),
        helper.make_node("MatMul", ["flat", "weights"], ["logits"]),
        helper.make_node("Add", ["logits", "bias"], ["biased"]),
        helper.make_node("Softmax", ["biased"], ["output"], axis=1),
    ]
    graph = helper.make_graph(
        nodes,
        "classifier_nchw_imagenet_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(weights, "weights"),
            numpy_helper.from_array(bias, "bias"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "classifier_nchw_imagenet.onnx")


def make_classifier_nhwc() -> None:
    # NHWC input [1,16,16,3], half normalization, direct probabilities from Softmax.
    weights = np.array(
        [
            [4.0, -1.0, -1.0],
            [-1.0, 4.0, -1.0],
            [-1.0, -1.0, 4.0],
        ],
        dtype=np.float32,
    )
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 16, 16, 3])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 3])
    nodes = [
        helper.make_node("ReduceMean", ["images"], ["means"], axes=[0, 1, 2], keepdims=1),
        helper.make_node("Reshape", ["means", "shape"], ["flat"]),
        helper.make_node("MatMul", ["flat", "weights"], ["logits"]),
        helper.make_node("Softmax", ["logits"], ["output"], axis=1),
    ]
    graph = helper.make_graph(
        nodes,
        "classifier_nhwc_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(weights, "weights"),
            numpy_helper.from_array(np.array([1, 3], dtype=np.int64), "shape"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "classifier_nhwc_half.onnx")


def make_classifier_small_logits() -> None:
    # Outputs logits that all happen to lie in [0, 1]; explicit output_type=logits
    # must still apply softmax instead of treating them as probabilities.
    logits = np.array([[0.1, 0.2, 0.3]], dtype=np.float32)
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 8, 8])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 3])
    graph = helper.make_graph(
        [
            helper.make_node("ReduceMean", ["images"], ["mean"], axes=[0, 1, 2, 3], keepdims=0),
            helper.make_node("Mul", ["mean", "zero"], ["zero_scalar"]),
            helper.make_node("Add", ["logits", "zero_scalar"], ["output"]),
        ],
        "classifier_small_logits_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(logits, "logits"),
            numpy_helper.from_array(np.array(0.0, dtype=np.float32), "zero"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "classifier_small_logits.onnx")


def make_classifier_pairs() -> None:
    pairs = np.array([[[0.0, 0.15], [2.0, 0.9], [1.0, 0.4]]], dtype=np.float32)
    inp = helper.make_tensor_value_info("images", TensorProto.FLOAT, [1, 3, 8, 8])
    out = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 3, 2])
    graph = helper.make_graph(
        [
            helper.make_node("ReduceMean", ["images"], ["mean"], axes=[0, 1, 2, 3], keepdims=0),
            helper.make_node("Mul", ["mean", "zero"], ["zero_scalar"]),
            helper.make_node("Add", ["pairs", "zero_scalar"], ["output"]),
        ],
        "classifier_pairs_fixture",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(pairs, "pairs"),
            numpy_helper.from_array(np.array(0.0, dtype=np.float32), "zero"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    save_model(model, "classifier_pairs.onnx")


if __name__ == "__main__":
    make_yolox_detection()
    make_yolox_raw()
    make_yolov8_detection()
    make_classifier_nchw()
    make_classifier_nhwc()
    make_classifier_pairs()
    make_classifier_small_logits()
