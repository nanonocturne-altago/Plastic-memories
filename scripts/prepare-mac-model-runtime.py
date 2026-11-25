"""Stage the official Node runtime and the model manager in the macOS bundle."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

machine, destination = sys.argv[1:]
arch = {"arm64": "arm64", "x86_64": "x64"}[machine]
digest = {"arm64": "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
          "x64": "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"}[arch]
project = Path(__file__).resolve().parents[1]
cache = project / "build/llama-cache"
cache.mkdir(parents=True, exist_ok=True)
prefix = "node-v24.22.3-darwin-" + arch
archive = cache / (prefix + ".tar.gz")
if not archive.exists():
    with tempfile.TemporaryDirectory(dir=cache) as folder:
        downloaded = Path(folder) / archive.name
        subprocess.run(["curl", "-fLsS", "--retry", "2", "https://nodejs.org/dist/v24.22.3/" + archive.name, "-o", downloaded], check=True)
        if hashlib.sha256(downloaded.read_bytes()).hexdigest() != digest:
            sys.exit("Invalid Node.js runtime digest")
        downloaded.replace(archive)
if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
    sys.exit("Invalid cached Node.js runtime digest")
contents = Path(destination)
resources = contents / "Resources/llama"
resources.mkdir()
node = contents / "MacOS/node"
with tarfile.open(archive) as tar:
    for src, dst in [("bin/node", node), ("LICENSE", resources / "Node-LICENSE")]:
        with dst.open("wb") as target:
            shutil.copyfileobj(tar.extractfile(prefix + "/" + src), target)
node.chmod(0o755)
for filename in ["local-llama.mjs", "llama-bridge.mjs"]:
    shutil.copyfile(project / "src" / filename, resources / filename)
name = f"llama-b12556-bin-macos-{arch}.tar.gz"
if (cache / name).is_file():
    shutil.copyfile(cache / name, resources / name)
