"""Download the pinned Microsoft checkpoint into this experiment only."""
from pathlib import Path
import json
import os
os.environ["HF_HUB_DISABLE_XET"] = "1"
from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent
spec = json.loads((ROOT / "model.json").read_text(encoding="utf-8"))
snapshot_download(repo_id=spec["model_id"], revision=spec["revision"],
                  local_dir=ROOT / "models" / "xlm-roberta-large",
                  cache_dir=ROOT / "cache" / "huggingface",
                  allow_patterns=["*.json", "model.safetensors"], max_workers=2)
print("Pinned model downloaded", flush=True)
