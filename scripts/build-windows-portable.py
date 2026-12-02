"""Build the Windows x64 portable ZIP from project files and a verified Node release."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlretrieve
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
NODE = "node-v24.22.3-win-x64"
NODE_SHA256 = "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f"


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def build(runtime_zip, output_dir):
    version = json.loads((ROOT / "package.json").read_text())["version"]
    name = f"Plastic-memories-{version}-windows-x64-portable"
    destination = output_dir or ROOT / "build" / f"Plastic-memories-{version}-prerelease"
    destination.mkdir(parents=True, exist_ok=True)
    npm = "npm.cmd" if os.name == "nt" else "npm"

    with tempfile.TemporaryDirectory(dir=destination) as temp:
        stage = Path(temp)
        if not runtime_zip:
            runtime_zip = stage / (NODE + ".zip")
            urlretrieve(f"https://nodejs.org/dist/v24.22.3/{NODE}.zip", runtime_zip)
        if digest(runtime_zip) != NODE_SHA256:
            raise ValueError("Node.js Windows x64 archive checksum mismatch")
        bundle = stage / name
        runtime = bundle / "runtime"
        runtime.mkdir(parents=True)
        with ZipFile(runtime_zip) as upstream:
            for file in ("node.exe", "LICENSE"):
                (runtime / file).write_bytes(upstream.read(f"{NODE}/{file}"))

        app = bundle / "app"
        paths = [
            "package.json", "package-lock.json", "ACKNOWLEDGMENTS.md", "CITATION.cff",
            "windows/portable.mjs", "scripts/pack-dsh.mjs",
            "config/identity.example.md", "config/fish-buddy-memory.example.json",
            "dsh/package.json", "dsh/cordis.patch.yml", "dsh/README.md", "dsh/HOST-COMPATIBILITY.md", "dsh/ANSWERING.md",
        ]
        for pattern in ("src/*.mjs", "setup/*.js", "setup/*.css", "setup/*.html", "dsh/*.mjs"):
            paths.extend(str(file.relative_to(ROOT)) for file in ROOT.glob(pattern))
        for file in paths:
            (app / file).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / file, app / file)
        subprocess.run([npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=app, check=True)
        subprocess.run([npm, "run", "build:dsh"], cwd=app, check=True)
        runtime_archive = ROOT / "build/llama-cache/llama-b12556-bin-win-vulkan-x64.zip"
        if runtime_archive.is_file():
            archives = app / "llama-runtime"
            archives.mkdir()
            shutil.copyfile(runtime_archive, archives / runtime_archive.name)
        plugins = bundle / "plugins"
        plugins.mkdir()
        (app / "build" / "dsh" / f"dsh-fish-buddy-memory-{version}.tgz").rename(plugins / f"dsh-fish-buddy-memory-{version}.tgz")
        shutil.rmtree(app / "build")
        for source, target, encoding in [
            ("start.cmd", "Start Plastic memories.cmd", "ascii"),
            ("使用说明.txt", "使用说明.txt", "utf-8-sig"),
        ]:
            (bundle / target).write_bytes((ROOT / "windows" / source).read_text(encoding="utf-8").replace("\n", "\r\n").encode(encoding))

        archive = stage / (name + ".zip")
        with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=8) as zipfile:
            for file in sorted(bundle.rglob("*")):
                if file.is_file():
                    zipfile.write(file, file.relative_to(stage))
        output = destination / archive.name
        checksum = stage / (archive.name + ".sha256")
        checksum.write_text(f"{digest(archive)}  {archive.name}\n", encoding="ascii")
        archive.replace(output)
        checksum.replace(destination / checksum.name)
        print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-zip", type=Path, help="Use a previously downloaded official Node.js ZIP")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    build(args.runtime_zip, args.output_dir)
