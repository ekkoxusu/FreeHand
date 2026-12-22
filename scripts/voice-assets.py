#!/usr/bin/env python3
"""Fetch the browser-local voice runtime and zh streaming Zipformer model into frontend/public/voice/.

Assets are third-party (sherpa-onnx WebAssembly runtime + k2-fsa/csukuangfj zh-14M int8 model) and are
not committed; Vite copies this folder into src/freehand/web/voice/ on build and the server serves it.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import re
import tarfile
import urllib.request
from pathlib import Path

NPM_TARBALL = "https://registry.npmjs.org/speech-asr/-/speech-asr-1.1.6.tgz"
HF_BASE = (
    "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main"
)
FILES = {
    "sherpa-onnx-wasm-main-asr.wasm": ("npm", "package/dist/lib/sherpa-onnx-wasm-main-asr.wasm"),
    "sherpa-onnx-asr.js": ("npm", "package/dist/lib/sherpa-onnx-asr.js"),
    "encoder.onnx": ("hf", "encoder-epoch-99-avg-1.int8.onnx"),
    "decoder.onnx": ("hf", "decoder-epoch-99-avg-1.int8.onnx"),
    "joiner.onnx": ("hf", "joiner-epoch-99-avg-1.int8.onnx"),
    "tokens.txt": ("hf", "tokens.txt"),
}
SHA256 = {
    "sherpa-onnx-wasm-main-asr.wasm": "36486d8642ffa6c6499d7f8e7c8cd567556ad9d2fd7c2879741037c9c696295a",
    "sherpa-onnx-asr.js": "8600719d0d181d9e1fd2c3aea6513553b05cd383ccdd1450792f3d61438b6d72",
    "encoder.onnx": "1c556ea57cec304e55ec4b72e52c1cc098bb01476ed7d90f3de939fe126487b1",
    "decoder.onnx": "22f123bb8cba9b38974b3df18a3f45e7081f4985ebb2e075d9f21f618c468bbf",
    "joiner.onnx": "a7cf9d82757bdcf786059454495a9ca95e4bd7347f72473fc08d794475c36169",
    "tokens.txt": "8b294db9045d6e5f94647f4c1eec1af4da143a75053c399611444b378ff966ac",
}
PATCHED_LOADER_SHA256 = "748365fc3ed9c4c3220644763586e7062c076d5ca018ce2265db8f1e4324882c"


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "freehand-voice-assets/1"})
    with urllib.request.urlopen(request, timeout=300) as response:
        return response.read()


def patch_loader(source: str) -> str:
    start = source.find('(function(){if(Module["ENVIRONMENT_IS_PTHREAD"]')
    if start < 0:
        raise ValueError("loader data-package block not found")
    match = re.search(r'"remote_package_size":\d+\}\)\}\)\(\);', source[start:])
    if not match:
        raise ValueError("loader data-package end not found")
    patched = (
        source[:start]
        + "/* model files are loaded from browser cache into Module.FS */"
        + source[start + match.end():]
    )
    if "loadPackage(" in patched:
        raise ValueError("loader still references loadPackage")
    return patched


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="frontend/public/voice", type=Path)
    args = parser.parse_args()
    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)

    print(f"Fetching {NPM_TARBALL}")
    archive = tarfile.open(fileobj=io.BytesIO(fetch(NPM_TARBALL)), mode="r:gz")
    loader_name = "package/dist/lib/sherpa-onnx-wasm-main-asr.js"
    for name, (source, remote) in FILES.items():
        target = out / name
        cached = target.exists() and sha256(target.read_bytes()) == SHA256[name]
        if cached:
            print(f"ok   {target}")
            continue
        if source == "npm":
            print(f"fetch {remote}")
            data = archive.extractfile(remote).read()
        else:
            print(f"fetch {HF_BASE}/{remote}")
            data = fetch(f"{HF_BASE}/{remote}")
        if sha256(data) != SHA256[name]:
            raise SystemExit(f"checksum mismatch for {name}")
        target.write_bytes(data)
        print(f"ok   {target}")

    loader = out / "sherpa-onnx-wasm-main-asr.js"
    if not loader.exists() or sha256(loader.read_bytes()) != PATCHED_LOADER_SHA256:
        raw = archive.extractfile(loader_name).read().decode("utf-8")
        patched = patch_loader(raw).encode("utf-8")
        if sha256(patched) != PATCHED_LOADER_SHA256:
            raise SystemExit("patched loader checksum mismatch")
        loader.write_bytes(patched)
        print(f"ok   {loader}")


if __name__ == "__main__":
    main()
