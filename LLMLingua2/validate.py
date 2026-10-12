"""Replay official tokenization, selection and reconstruction for both backends."""
import json
import types
import time
import hashlib
import argparse
import numpy as np
import torch
from prepare import ROOT, RESULTS, OUT, make_compressor, frame_key, write_json, digest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=["onnx-runtime", "spikypanda", "spikypanda-gpu", "spikypanda-workers", "spikypanda-workers-optimized", "spikypanda-preoptimized", "spikypanda-webgpu-nvidia", "spikypanda-webgpu-intel"])
    selected = parser.parse_args().backend
    frames = {f["key"]:f for f in json.loads((RESULTS / "frames.json").read_text(encoding="utf-8"))}
    baseline = json.loads((RESULTS / "reference.json").read_text(encoding="utf-8"))
    cases = json.loads((ROOT / "cases.json").read_text(encoding="utf-8"))
    c = make_compressor()
    from transformers import AutoTokenizer
    restored = AutoTokenizer.from_pretrained(OUT / "tokenizer", local_files_only=True)
    assert restored.get_vocab() == c.tokenizer.get_vocab()
    assert restored.special_tokens_map == c.tokenizer.special_tokens_map
    assert restored.padding_side == c.tokenizer.padding_side
    assert restored.truncation_side == c.tokenizer.truncation_side
    for case in cases:
        for text in case["context"]:
            assert restored(text) == c.tokenizer(text), "Saved tokenizer changes tokenization"
    for frame in frames.values():
        for row, tokens in enumerate(frame["tokens"]):
            actual_ids = restored.convert_tokens_to_ids(tokens)
            width = frame["shape"][1]
            assert actual_ids == frame["inputs"]["input_ids"]["data"][row*width:(row+1)*width]
    manifest = json.loads((RESULTS / "manifest.json").read_text(encoding="utf-8"))
    added_hash = hashlib.sha256(c.model.get_input_embeddings().weight[-100:].detach().cpu().numpy().tobytes()).hexdigest()
    assert added_hash == manifest["reserved_embeddings_sha256"], "Reserved embeddings are not reproducible"
    report = {"status":"passed", "atol":5e-4, "rtol":5e-4,
              "padding_policy":"Only the common masked right tail is removed; active logits compared against the official full 512 PyTorch forward.",
              "pipeline":"Unmodified LLMLingua 0.2.2 compress_prompt_llmlingua2; only model.forward logits are substituted.",
              "backends":{}, "cases":len(cases), "frames":len(frames),
              "saved_tokenizer_roundtrip":"passed", "vocabulary_size":len(restored),
              "reserved_embeddings_roundtrip":"passed"}
    backends = [("onnx-runtime", "onnx-runtime.json"), ("spikypanda", "spikypanda.json")]
    if selected in ("spikypanda-gpu", "spikypanda-workers", "spikypanda-workers-optimized", "spikypanda-preoptimized", "spikypanda-webgpu-nvidia", "spikypanda-webgpu-intel"): backends = [(selected, f"{selected}.json")]
    for backend, filename in backends:
        if selected and backend != selected:
            continue
        outputs = json.loads((RESULTS / filename).read_text(encoding="utf-8"))
        assert set(outputs) == set(frames), f"Incomplete {backend} execution"
        metrics = []
        for key, frame in frames.items():
            result = outputs[key]
            assert result["shape"] == frame["shape"]+[2]
            actual = np.array(result["data"], dtype=np.float32).reshape(result["shape"])
            expected = np.array(frame["pytorch_logits"], dtype=np.float32).reshape(result["shape"])
            active = np.array(frame["inputs"]["attention_mask"]["data"], dtype=bool).reshape(frame["shape"])
            assert np.isfinite(actual).all()
            np.testing.assert_allclose(actual[active], expected[active], atol=report["atol"], rtol=report["rtol"])
            errors = np.abs(actual[active]-expected[active])
            mismatches = int(np.count_nonzero(actual.argmax(-1)[active] != expected.argmax(-1)[active]))
            assert mismatches == 0, f"Token classification differs for {backend}"
            metrics.append({"key":key, "shape":frame["shape"], "full_shape":frame["full_shape"],
                            "active_tokens":int(active.sum()), "max_absolute_error":float(errors.max()),
                            "mean_absolute_error":float(errors.mean()), "class_mismatches":mismatches,
                            "seconds":result["seconds"]})

        call_count = 0
        def replay(*args, **kwargs):
            nonlocal call_count
            ids = kwargs["input_ids"].detach().cpu().numpy().astype(np.int64)
            mask = kwargs["attention_mask"].detach().cpu().numpy().astype(np.int64)
            key = frame_key(ids, mask)
            assert key in outputs, "Tokenization or context selection generated an unvalidated input"
            saved = outputs[key]
            logits = np.zeros(list(ids.shape)+[2], dtype=np.float32)
            logits[:, :saved["shape"][1], :] = np.array(saved["data"], dtype=np.float32).reshape(saved["shape"])
            call_count += 1
            return types.SimpleNamespace(loss=None, logits=torch.tensor(logits, device=c.device))
        c.model.forward = replay
        reconstructed = []
        for index, case in enumerate(cases):
            kwargs = {k:v for k,v in case.items() if k not in ("name", "repeat_context")}
            if "repeat_context" in case:
                kwargs["context"] = [text * case["repeat_context"] for text in kwargs["context"]]
            actual = c.compress_prompt_llmlingua2(**kwargs, return_word_label=True)
            assert actual == baseline[index]["result"], f"Official reconstruction differs for {backend}: {case['name']}"
            reconstructed.append({"name":case["name"], "result":actual})
            print(backend, case["name"], "exact output match", flush=True)
        write_json(RESULTS / f"reconstructed-{backend}.json", reconstructed)
        report["backends"][backend] = {"frames":metrics, "replayed_forward_calls":call_count,
                                      "exact_pipeline_outputs":len(reconstructed)}
    evidence = [ROOT/"cases.json", RESULTS/"frames.json", RESULTS/"reference.json"]
    for backend in report["backends"]:
        evidence.extend([RESULTS/f"{backend}.json", RESULTS/f"reconstructed-{backend}.json"])
    report["evidence_sha256"] = {str(p.relative_to(ROOT)):digest(p) for p in evidence}
    write_json(RESULTS / (f"validation-{selected}.json" if selected else "validation.json"), report)
    print(f"Full weights, tokenizer, logits and compressed text validation passed: {selected or 'both backends'}", flush=True)


if __name__ == "__main__":
    main()
