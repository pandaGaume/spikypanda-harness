"""Export actual initialized LLMLingua-2 weights and record the official pipeline.

Parameters are streamed separately to avoid the protobuf 2 GiB limit. No
quantization, reduced layer count or substitute model is used.
"""
from pathlib import Path
import os
ROOT = Path(__file__).resolve().parent
os.environ["TIKTOKEN_CACHE_DIR"] = str(ROOT / "cache" / "tiktoken")
os.environ["HF_HUB_OFFLINE"] = "1"
import json
import hashlib
import time
import collections
import importlib.metadata
import types
import numpy as np
import torch
import onnx
import onnxruntime as ort
from llmlingua import PromptCompressor

OUT = ROOT / "exports"
OUT.mkdir(exist_ok=True)
RESULTS = ROOT / "results"
RESULTS.mkdir(exist_ok=True)
torch.backends.cuda.matmul.allow_tf32 = False
torch.backends.cudnn.allow_tf32 = False


def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def write_json(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def make_compressor(device=None):
    c = PromptCompressor(
        model_name=str(ROOT / "models" / "xlm-roberta-large"),
        device_map=device or ("cuda" if torch.cuda.is_available() else "cpu"),
        model_config={"trust_remote_code": False, "local_files_only": True,
                      "torch_dtype": torch.float32, "attn_implementation": "eager"},
        use_llmlingua2=True)
    c.model.eval()
    return c


def frame_key(ids, mask):
    return hashlib.sha256(ids.astype("<i8").tobytes() + mask.astype("<i8").tobytes()).hexdigest()


def main():
    print("Loading full trained checkpoint and official initialization", flush=True)
    c = make_compressor()
    from safetensors import safe_open
    trained_tensor_count = 0
    loaded_state = c.model.state_dict()
    with safe_open(str(ROOT / "models" / "xlm-roberta-large" / "model.safetensors"), framework="pt", device="cpu") as checkpoint:
        for name in checkpoint.keys():
            trained = checkpoint.get_tensor(name)
            actual = loaded_state[name]
            if name == "roberta.embeddings.word_embeddings.weight":
                actual = actual[:trained.shape[0]]
            assert actual.shape == trained.shape, f"Trained shape mismatch: {name}"
            assert torch.equal(actual, trained.to(actual.device)), f"Trained values mismatch: {name}"
            trained_tensor_count += 1
    del loaded_state, trained, actual
    print("Verified exact trained tensor values:", trained_tensor_count, flush=True)
    # PromptCompressor forwards model options to the tokenizer as well.
    # torch.dtype is not JSON serializable and has no tokenizer semantics.
    c.tokenizer.init_kwargs.pop("torch_dtype", None)
    c.tokenizer.init_kwargs["padding_side"] = c.tokenizer.padding_side
    c.tokenizer.init_kwargs["truncation_side"] = c.tokenizer.truncation_side
    c.tokenizer.save_pretrained(OUT / "tokenizer")
    class ExportModel(torch.nn.Module):
        def __init__(self, model):
            super().__init__()
            self.model = model
        def forward(self, input_ids, attention_mask):
            return self.model(input_ids=input_ids, attention_mask=attention_mask).logits

    wrapper = ExportModel(c.model).eval()
    encoded = c.tokenizer("Inspect the pump.", return_tensors="pt")
    args = tuple(encoded[k].to(c.device) for k in ("input_ids", "attention_mask"))
    print("Tracing exact topology, dynamic batch and sequence, opset 17", flush=True)
    torch.onnx.export(wrapper, args, str(OUT / "model.onnx"), dynamo=False,
                      export_params=False, do_constant_folding=False, opset_version=17,
                      input_names=["input_ids", "attention_mask"], output_names=["logits"],
                      dynamic_axes={"input_ids": {0: "batch", 1: "sequence"},
                                    "attention_mask": {0: "batch", 1: "sequence"},
                                    "logits": {0: "batch", 1: "sequence"}})
    model = onnx.load(OUT / "model.onnx", load_external_data=False)
    state = wrapper.state_dict()
    offset = 0
    parameter_names = []
    with open(OUT / "weights.bin", "wb") as f:
        for inp in list(model.graph.input):
            if inp.name in ("input_ids", "attention_mask"):
                continue
            if inp.name not in state:
                raise RuntimeError(f"Exported parameter missing from actual state: {inp.name}")
            array = state[inp.name].detach().cpu().contiguous().numpy()
            assert array.dtype == np.float32
            data = array.astype("<f4", copy=False).tobytes()
            f.write(data)
            tensor = onnx.TensorProto(name=inp.name, data_type=onnx.TensorProto.FLOAT,
                                      dims=list(array.shape), data_location=onnx.TensorProto.EXTERNAL)
            for key, value in (("location", "weights.bin"), ("offset", str(offset)), ("length", str(len(data)))):
                entry = tensor.external_data.add()
                entry.key, entry.value = key, value
            model.graph.initializer.append(tensor)
            model.graph.input.remove(inp)
            parameter_names.append(inp.name)
            offset += len(data)
    onnx.save(model, OUT / "model.onnx")
    onnx.checker.check_model(str(OUT / "model.onnx"))
    inventory = dict(sorted(collections.Counter(n.op_type for n in model.graph.node).items()))
    manifest = {"spec": json.loads((ROOT / "model.json").read_text()),
                "versions": {k: importlib.metadata.version(k) for k in
                             ("torch", "llmlingua", "transformers", "onnx", "onnxruntime", "numpy", "tokenizers", "safetensors", "tiktoken", "accelerate", "huggingface-hub", "sentencepiece")},
                "device": str(c.device), "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
                "trained_tensors_verified_bitwise":trained_tensor_count,
                "tf32": False, "seed_official_initialization":42,
                "vocabulary_before_initialization":c.tokenizer.vocab_size,
                "vocabulary_after_initialization":len(c.tokenizer),
                "checkpoint_embedding_rows":json.loads((ROOT/"models"/"xlm-roberta-large"/"config.json").read_text())["vocab_size"],
                "budget_tokenizer":c.oai_tokenizer.name,
                "added_tokens":c.added_tokens, "operators":inventory, "node_count":len(model.graph.node),
                "opset_imports":[{"domain":o.domain, "version":o.version} for o in model.opset_import],
                "ir_version":model.ir_version,
                "constant_folding":False,
                "parameter_serialization":"Exact state_dict tensors streamed as external little-endian FP32",
                "initializer_count":len(model.graph.initializer), "exported_parameter_names":parameter_names,
                "maximum_tensor_name_length":max(len(v) for n in model.graph.node for v in list(n.input)+list(n.output)),
                "files":{str(p.relative_to(ROOT)): {"bytes":p.stat().st_size, "sha256":digest(p)}
                         for p in [ROOT/"models"/"xlm-roberta-large"/"model.safetensors", *sorted((ROOT/"models"/"xlm-roberta-large").glob("*.json")), OUT/"model.onnx", OUT/"weights.bin", *sorted((OUT/"tokenizer").glob("*"))]},
                "reserved_embeddings_sha256": hashlib.sha256(c.model.get_input_embeddings().weight[-100:].detach().cpu().numpy().tobytes()).hexdigest()}
    import llmlingua.prompt_compressor as pipeline_module
    import llmlingua.utils as utils_module
    manifest["upstream_source_sha256"] = {Path(m.__file__).name: digest(m.__file__) for m in (pipeline_module, utils_module)}
    manifest["validation_scripts_sha256"] = {p.name:digest(p) for p in ROOT.iterdir() if p.suffix in (".py", ".mjs", ".json") or p.name == "requirements.txt"}
    manifest["budget_tokenizer_files"] = {str(p.relative_to(ROOT)):digest(p) for p in (ROOT/"cache"/"tiktoken").glob("*") if p.is_file()}
    manifest["upstream_special_token_diagnostic"] = {
        "dataset_default_model_name":"bert-base-multilingual-cased",
        "actual_dataset_special_ids":c.tokenizer.convert_tokens_to_ids(["[CLS]", "[SEP]", "[PAD]"]),
        "native_xlm_special_ids":c.tokenizer.convert_tokens_to_ids(["<s>", "</s>", "<pad>"]),
        "policy":"Preserve upstream 0.2.2 behavior for exact reference comparison; do not silently correct it."}
    write_json(RESULTS / "manifest.json", manifest)
    print("Export ready:", inventory, flush=True)

    original_forward = c.model.forward
    frames = {}
    def record(*args, **kwargs):
        with torch.no_grad():
            output = original_forward(*args, **kwargs)
        ids = kwargs["input_ids"].cpu().numpy().astype(np.int64)
        mask = kwargs["attention_mask"].cpu().numpy().astype(np.int64)
        key = frame_key(ids, mask)
        length = int(np.max(np.sum(mask, axis=1)))
        assert not np.any(mask[:, length:])
        trimmed = {"input_ids":ids[:, :length], "attention_mask":mask[:, :length]}
        frames[key] = {"key":key, "shape":list(trimmed["input_ids"].shape),
                       "full_shape":list(ids.shape),
                       "inputs":{k:{"shape":list(v.shape), "data":v.flatten().tolist()} for k,v in trimmed.items()},
                       "tokens":[c.tokenizer.convert_ids_to_tokens(row[:length].tolist()) for row in ids],
                       "pytorch_logits":output.logits[:, :length].detach().cpu().numpy().flatten().tolist()}
        return output
    c.model.forward = record
    cases = json.loads((ROOT / "cases.json").read_text(encoding="utf-8"))
    reference = []
    for case in cases:
        print("Reference full 512:", case["name"], flush=True)
        kwargs = {k:v for k,v in case.items() if k not in ("name", "repeat_context")}
        if "repeat_context" in case:
            kwargs["context"] = [text * case["repeat_context"] for text in kwargs["context"]]
        result = c.compress_prompt_llmlingua2(**kwargs, return_word_label=True)
        reference.append({"name":case["name"], "result":result})
    c.model.forward = original_forward
    write_json(RESULTS / "reference.json", reference)
    write_json(RESULTS / "frames.json", list(frames.values()))
    del wrapper, state
    c.model.to("cpu")
    torch.cuda.empty_cache()
    print("Checking exact ONNX export in ONNX Runtime", flush=True)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 8
    session = ort.InferenceSession(str(OUT / "model.onnx"), opts, providers=["CPUExecutionProvider"])
    ort_frames = {}
    for key, frame in frames.items():
        feeds = {k:np.array(v["data"],dtype=np.int64).reshape(v["shape"]) for k,v in frame["inputs"].items()}
        started = time.perf_counter()
        logits = session.run(["logits"], feeds)[0]
        ref = np.array(frame["pytorch_logits"], dtype=np.float32).reshape(logits.shape)
        active = feeds["attention_mask"].astype(bool)
        diff = np.abs(ref[active] - logits[active])
        np.testing.assert_allclose(logits[active], ref[active], atol=5e-4, rtol=5e-4)
        ort_frames[key] = {"shape":list(logits.shape), "data":logits.flatten().tolist(),
                           "active_max_absolute_error":float(diff.max()), "seconds":time.perf_counter()-started}
        print(key[:10], logits.shape, "max error", float(diff.max()), flush=True)
    write_json(RESULTS / "onnx-runtime.json", ort_frames)
    print("Preparation complete", flush=True)


if __name__ == "__main__":
    main()
