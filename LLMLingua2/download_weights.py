"""Stream the pinned checkpoint, verifying its content hash before publishing."""
from pathlib import Path
import hashlib
import json
import requests

ROOT = Path(__file__).resolve().parent
spec = json.loads((ROOT / "model.json").read_text())
destination = ROOT / "models" / "xlm-roberta-large" / "model.safetensors"
partial = destination.with_suffix(".download")
expected = "a33a153b2493bff6be06af6921e69de9c0d0bb6ff06fe5bbb68670ba8d980ae2"
url = f"https://huggingface.co/{spec['model_id']}/resolve/{spec['revision']}/model.safetensors"
with requests.get(url, stream=True, timeout=(30, 60)) as response:
    response.raise_for_status()
    total = int(response.headers["Content-Length"])
    digest = hashlib.sha256()
    count = 0
    with partial.open("wb") as f:
        for block in response.iter_content(1024 * 1024):
            f.write(block)
            digest.update(block)
            count += len(block)
            if count % (128 * 1024 * 1024) == 0:
                print(f"{count / total:.1%} ({count // 1048576} MiB)", flush=True)
    assert count == total
    assert digest.hexdigest() == expected, digest.hexdigest()
partial.replace(destination)
print("Full trained weights downloaded and SHA-256 verified", flush=True)
