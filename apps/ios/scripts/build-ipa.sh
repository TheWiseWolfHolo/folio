#!/bin/bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
check_source() {
  [[ -n "${IPA_SOURCE_COMMIT:-}" ]] || return 0
  local head changes
  head="$(git rev-parse --verify HEAD)"
  if [[ "$head" != "$IPA_SOURCE_COMMIT" ]]; then
    echo "error: 指定的提交为 $IPA_SOURCE_COMMIT，实际检出 $head" >&2
    exit 1
  fi
  changes="$(git status --porcelain --untracked-files=normal)"
  if [[ -n "$changes" ]]; then
    echo 'error: 指定提交打包需要干净的工作树' >&2
    printf '%s\n' "$changes" >&2
    exit 1
  fi
}

check_source
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'error: 需要在装有 Xcode 和 XcodeGen 的 macOS 上打包' >&2
  exit 1
fi

project_setting() {
  local value double_quoted single_quoted
  value="$(awk -v key="$1" '$0 ~ "^[[:blank:]]*" key "[[:blank:]]*:" {
    sub(/^[^:]*:[[:space:]]*/, "")
    sub(/#.*/, "")
    sub(/[[:space:]]+$/, "")
    print
    count++
  } END { if (count != 1) exit 1 }' project.yml)" || {
    echo "error: project.yml 需要唯一的 $1" >&2
    return 1
  }
  double_quoted="^\"($2)\"$"
  single_quoted="^'($2)'$"
  if [[ "$value" =~ $double_quoted || "$value" =~ $single_quoted ]]; then
    value="${BASH_REMATCH[1]}"
  fi
  if [[ ! "$value" =~ ^$2$ ]]; then
    echo "error: project.yml 的 $1 格式不正确" >&2
    return 1
  fi
  printf '%s\n' "$value"
}

positive='[1-9][0-9]*'
declared="$(project_setting CURRENT_PROJECT_VERSION "$positive")"
marketing="$(project_setting MARKETING_VERSION '[0-9]+([.][0-9]+)*')"
BUILD="${1:-$declared}"
if [[ ! "$BUILD" =~ ^$positive$ ]]; then
  echo 'error: 构建号必须是正整数' >&2
  exit 1
fi
if [[ ${#BUILD} -lt ${#declared} || ( ${#BUILD} -eq ${#declared} && "$BUILD" < "$declared" ) ]]; then
  echo "error: 构建号 $BUILD 低于 project.yml 的 CURRENT_PROJECT_VERSION $declared" >&2
  exit 1
fi

xcodebuild -version
xcrun --sdk iphoneos --show-sdk-version
xcodegen --version

out="$PWD/Folio-unsigned-build$BUILD.ipa"
stage="$(mktemp -d "$PWD/.folio-ipa.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
archive="$stage/Folio.xcarchive"
tmp_ipa="$stage/package.ipa"
mkdir "$stage/Payload"
xcodegen generate
xcodebuild archive -project Folio.xcodeproj -scheme Folio -configuration Release \
  -destination "generic/platform=iOS" -archivePath "$archive" \
  CURRENT_PROJECT_VERSION="$BUILD" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO
app="$archive/Products/Applications/Folio.app"
widget="$app/PlugIns/FolioWidget.appex"
share="$app/PlugIns/FolioShare.appex"
check_bundle() {
  local bundle="$1" expected="$2" plist="$1/Info.plist" executable identifier version build
  [[ -f "$plist" ]] || { echo "error: 缺少 $plist" >&2; exit 1; }
  executable="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist")"
  xcrun lipo "$bundle/$executable" -verify_arch arm64
  identifier="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")"
  version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")"
  build="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")"
  [[ "$identifier" == "$expected" && "$version" == "$marketing" && "$build" == "$BUILD" ]] || {
    echo "error: $bundle 标识或版本不符 $identifier / $version / $build" >&2; exit 1
  }
}
check_bundle "$app" dev.holo.folio
check_bundle "$widget" dev.holo.folio.widget
check_bundle "$share" dev.holo.folio.share
check_extension() {
  local point
  point="$(/usr/libexec/PlistBuddy -c 'Print :NSExtension:NSExtensionPointIdentifier' "$1/Info.plist")"
  [[ "$point" == "$2" ]] || { echo "error: $1 扩展类型不符 $point" >&2; exit 1; }
}
check_extension "$widget" com.apple.widgetkit-extension
check_extension "$share" com.apple.share-services
icon="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIcons:CFBundlePrimaryIcon:CFBundleIconName' "$app/Info.plist" 2>/dev/null || true)"
[[ -f "$app/Assets.car" && "$icon" == "AppIcon" ]] || {
  echo "error: 应用图标没有编进包里" >&2
  exit 1
}
[[ -s "$app/PrivacyInfo.xcprivacy" ]] || { echo "error: 缺少隐私清单 PrivacyInfo.xcprivacy" >&2; exit 1; }
ditto "$app" "$stage/Payload/Folio.app"
if [[ -n "${IPA_SOURCE_COMMIT:-}" ]]; then
  /usr/libexec/PlistBuddy -c "Add :FolioGitCommit string $IPA_SOURCE_COMMIT" "$stage/Payload/Folio.app/Info.plist"
fi
signed="$(find "$stage/Payload" \( -name _CodeSignature -o -name embedded.mobileprovision \) -print)"
[[ -z "$signed" ]] || { printf 'error: 包里含签名材料\n%s\n' "$signed" >&2; exit 1; }
(cd "$stage" && zip -qry "$tmp_ipa" Payload) || { echo "error: 打包 IPA 失败" >&2; exit 1; }
unzip -tq "$tmp_ipa" || { echo "error: 校验 IPA 压缩包失败" >&2; exit 1; }
if [[ -n "${IPA_SOURCE_COMMIT:-}" ]]; then
  # 从压好的包里读回来核对，确认写进去的提交号真的随包交付。
  unzip -p "$tmp_ipa" Payload/Folio.app/Info.plist > "$stage/packaged.plist"
  packaged="$(/usr/libexec/PlistBuddy -c 'Print :FolioGitCommit' "$stage/packaged.plist")"
  [[ "$packaged" == "$IPA_SOURCE_COMMIT" ]] || { echo "error: IPA 内提交号为 $packaged，应为 $IPA_SOURCE_COMMIT" >&2; exit 1; }
fi
check_source
[[ ! -d "$out" ]] || { echo "error: $out 是一个目录" >&2; exit 1; }
bytes="$(stat -f %z "$tmp_ipa")"
if (( bytes > 128 * 1024 * 1024 )); then
  echo 'error: IPA 超出 128 MiB 上限' >&2
  exit 1
fi
digest="$(shasum -a 256 < "$tmp_ipa")"
mv -f "$tmp_ipa" "$out"
printf 'source_commit=%s version=%s build=%s extensions=FolioWidget.appex,FolioShare.appex bytes=%s sha256=%s\n' \
  "${IPA_SOURCE_COMMIT:-unverified}" "$marketing" "$BUILD" "$bytes" "${digest%% *}"
printf '%s\n' "$out"
