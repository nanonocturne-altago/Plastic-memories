#!/bin/bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
output_dir="${PLASTIC_MEMORIES_MACOS_OUTPUT:-$project_dir/build/macos}"
app_path="$output_dir/Plastic memories.app"
arch="$(uname -m)"
# A DMG is cut from a versioned worktree. Check the requested release
# against both npm packages and the version Finder displays.
version="$(node -p "require(process.argv[1]).version" "$project_dir/package.json")"
plugin_version="$(node -p "require(process.argv[1]).version" "$project_dir/dsh/package.json")"
app_version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$project_dir/macos/Info.plist")"
if [[ "$version" != "${PLASTIC_MEMORIES_EXPECTED_VERSION:-$version}" || "$app_version" != "$version" || "$plugin_version" != "$version" ]]; then
    printf '版本校验失败：期望 %s，服务 %s，应用 %s，插件 %s\n' "${PLASTIC_MEMORIES_EXPECTED_VERSION:-$version}" "$version" "$app_version" "$plugin_version" >&2
    exit 1
fi
mkdir -p "$output_dir"

staging="$(mktemp -d "$output_dir/.setup-build.XXXXXXXX")"
trap 'rm -rf -- "$staging"' EXIT
contents="$staging/Plastic memories.app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/setup" "$staging/SetupIcon.iconset"

target="$arch-apple-macosx13.0"
xcrun --sdk macosx swiftc -swift-version 5 -target "$target" -O -parse-as-library \
    "$project_dir/macos/SetupApp.swift" "$project_dir/macos/StageConversation.swift" \
    "$project_dir/macos/SetupBridgeMemory.swift" "$project_dir/macos/SetupBridgeBackup.swift" \
    "$project_dir/macos/DSHPluginInstaller.swift" "$project_dir/macos/LocalLlamaBridge.swift" "$project_dir/macos/SystemResources.swift" \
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
cp "$project_dir/LICENSE" "$contents/Resources/LICENSE"
cp "$project_dir/macos/Info.plist" "$contents/Info.plist"
cp "$project_dir/setup/index.html" "$project_dir/setup/style.css" "$project_dir/setup/"*.js "$contents/Resources/setup/"
(cd "$project_dir" && npm run build:dsh)
plugin_file="$(node -p "const p=require(process.argv[1]); p.name+'-'+p.version+'.tgz'" "$project_dir/dsh/package.json")"
mkdir -p "$contents/Resources/dsh"
cp "$project_dir/dsh/HOST-COMPATIBILITY.md" "$project_dir/dsh/ANSWERING.md" "$project_dir/build/dsh/$plugin_file" "$contents/Resources/dsh/"
cp "$project_dir/build/dsh/$plugin_file.json" "$contents/Resources/dsh/plugin.json"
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
