#!/bin/bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
output_dir="$project_dir/build/macos"
app_path="$output_dir/Plastic memories.app"
arch="$(uname -m)"
mkdir -p "$output_dir"

staging="$(mktemp -d "$output_dir/.setup-build.XXXXXXXX")"
trap 'rm -rf -- "$staging"' EXIT
contents="$staging/Plastic memories.app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/setup" "$staging/SetupIcon.iconset"

target="$arch-apple-macosx13.0"
xcrun --sdk macosx swiftc -swift-version 5 -target "$target" -O -parse-as-library \
    "$project_dir/macos/SetupApp.swift" "$project_dir/macos/LocalLlamaBridge.swift" "$project_dir/macos/SystemResources.swift" \
    "$project_dir/macos/ServiceDeployment.swift" "$project_dir/macos/PoolSettings.swift" -o "$contents/MacOS/PlasticMemories"
xcrun --sdk macosx swiftc -swift-version 5 -target "$target" -O \
    "$project_dir/macos/SetupIcon.swift" -o "$staging/draw-icon"
"$staging/draw-icon" "$staging/icon.png"

for size in 16 32 128 256 512; do
    large=$((size * 2))
    file_base="$(printf 'icon_%sx%s' "$size" "$size")"
    sips -z "$size" "$size" "$staging/icon.png" \
        --out "$staging/SetupIcon.iconset/$file_base.png" >/dev/null
    sips -z "$large" "$large" "$staging/icon.png" \
        --out "$staging/SetupIcon.iconset/$file_base@2x.png" >/dev/null
done
iconutil -c icns "$staging/SetupIcon.iconset" -o "$contents/Resources/SetupIcon.icns"
cp "$project_dir/macos/Info.plist" "$contents/Info.plist"
cp "$project_dir/setup/index.html" "$project_dir/setup/local-llama.js" "$project_dir/setup/style.css" "$project_dir/setup/setup.js" "$project_dir/setup/memories.js" "$project_dir/setup/pools.js" "$contents/Resources/setup/"
python3 "$project_dir/scripts/prepare-mac-model-runtime.py" "$arch" "$contents"
/usr/bin/codesign --force --sign - "$contents/MacOS/node"
/usr/bin/codesign --force --sign - "$staging/Plastic memories.app"

if [ -e "$app_path" ]; then
    identifier="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app_path/Contents/Info.plist")"
    if [ "$identifier" != "local.fishbuddymemory.setup" ]; then
        printf '输出路径已有其他应用 %s\n' "$app_path" >&2
        exit 1
    fi
    mv "$app_path" "$staging/previous.app"
fi
if ! mv "$staging/Plastic memories.app" "$app_path"; then
    if [ -d "$staging/previous.app" ]; then mv "$staging/previous.app" "$app_path"; fi
    exit 1
fi
printf '%s\n' "$app_path"
