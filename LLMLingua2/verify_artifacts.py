"""Verify the checkpoint, exported model, external weights and tokenizer hashes."""
import json
from prepare import ROOT, RESULTS, digest, write_json

manifest = json.loads((RESULTS / "manifest.json").read_text(encoding="utf-8"))
verified = []
for relative, expected in manifest["files"].items():
    path = (ROOT / relative).resolve()
    assert path.is_relative_to(ROOT), f"Artifact outside the experiment: {relative}"
    assert path.stat().st_size == expected["bytes"], f"Size differs: {relative}"
    assert digest(path) == expected["sha256"], f"SHA-256 differs: {relative}"
    verified.append(relative)
for relative, expected in manifest["budget_tokenizer_files"].items():
    path = (ROOT / relative).resolve()
    assert path.is_relative_to(ROOT)
    assert digest(path) == expected, f"Budget tokenizer differs: {relative}"
    verified.append(relative)
write_json(RESULTS / "artifact-verification.json", {"status":"passed", "verified_files":verified})
print(f"Verified {len(verified)} artifact sizes and SHA-256 fingerprints", flush=True)
