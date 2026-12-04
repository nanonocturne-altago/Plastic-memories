"""Build the Mac test disk image from the explicitly requested release line."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def stage_service(destination, plugins, manifest):
    destination.mkdir()
    for name in ['Dockerfile', '.dockerignore', 'compose.yaml', 'package.json', 'package-lock.json', 'LICENSE', 'ACKNOWLEDGMENTS.md', 'CITATION.cff']:
        shutil.copyfile(root / name, destination / name)
    for folder, patterns in [('src', ['*.mjs']), ('setup', ['*.js', '*.html', '*.css']),
                             ('scripts', ['restore-backup.mjs']), ('config', ['*.example.*'])]:
        (destination / folder).mkdir()
        for pattern in patterns:
            for file in (root / folder).glob(pattern):
                shutil.copyfile(file, destination / folder / file.name)
    (destination / 'dsh').mkdir()
    with tarfile.open(plugins / manifest['file']) as archive:
        for member in archive:
            path = Path(member.name)
            if not member.isfile() or len(path.parts) < 2 or path.parts[0] != 'package' or '..' in path.parts:
                raise ValueError(f'Unexpected plugin member {path}')
            relative = path.relative_to('package')
            if relative.as_posix() not in manifest['files']:
                raise ValueError(f'Unexpected plugin member {path}')
            target = destination / 'dsh' / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.extractfile(member).read())
    run('npm', 'ci', '--prefer-offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', cwd=destination)


def build(expected):
    version = json.loads((root / 'package.json').read_text())['version']
    if version != expected:
        raise SystemExit(f'请求构建 {expected}，当前源码为 {version}（{root}）。')
    run('npm', 'run', 'build:macos', cwd=root, env={**os.environ, 'PLASTIC_MEMORIES_EXPECTED_VERSION': expected})
    app = root / 'build/macos/Plastic memories.app'
    run('codesign', '--verify', '--deep', '--strict', app)
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    build_id = info['CFBundleVersion']
    plugins = app / 'Contents/Resources/dsh'
    manifest = json.loads((plugins / 'plugin.json').read_text())
    if info['CFBundleShortVersionString'] != version or manifest['version'] != version:
        raise ValueError('应用、插件和服务版本不一致')
    if hashlib.sha256((plugins / manifest['file']).read_bytes()).hexdigest() != manifest['sha256']:
        raise ValueError('插件与构建清单不一致')
    output = root / 'build' / f'mac-test-{version}-build{build_id}'
    output.mkdir(parents=True, exist_ok=True)
    name = f'Plastic-memories-{version}-build{build_id}-macos-{platform.machine()}-test.dmg'
    with tempfile.TemporaryDirectory(dir=output) as staging:
        stage = Path(staging) / 'image'
        stage.mkdir()
        run('ditto', '--noqtn', app, stage / app.name)
        (stage / 'Applications').symlink_to('/Applications', target_is_directory=True)
        stage_service(stage / 'Plastic memories 服务', plugins, manifest)
        shutil.copyfile(root / 'docs/安装包说明.md', stage / 'README.md')
        shutil.copyfile(root / 'docs/mcp-guide.md', stage / 'MCP 接入指南.md')
        guide = (root / 'docs/Mac测试说明.txt').read_text()
        (stage / 'Mac测试说明.txt').write_text(f'Plastic memories · Mac 测试版 {version}（构建 {build_id}）\n' + guide)
        shutil.copyfile(root / 'docs/角色直写与L3展示方案.md', stage / '角色直写与L3展示方案.md')
        image = Path(staging) / name
        run('hdiutil', 'create', '-volname', f'Plastic memories {version} ({build_id})', '-srcfolder', stage, '-format', 'UDZO', image)
        run('hdiutil', 'verify', image)
        sha = hashlib.sha256(image.read_bytes()).hexdigest()
        image.replace(output / name)
        (output / (name + '.sha256')).write_text(f'{sha}  {name}\n')
    print(output / name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('expected_version')
    build(parser.parse_args().expected_version)
