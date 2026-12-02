#!/usr/bin/env bash
# Starhive macOS 桌面客户端一键安装 / 升级脚本：
# - 通过 curl 拉取 GitHub Release 官方 .zip 与 .sha256（不经浏览器，避免 com.apple.quarantine 拦截）；
# - 严格校验 SHA-256，原子替换 /Applications/Starhive.app 并保留 ~/Library/Application Support/Starhive 配置；
# - 自动清理残留隔离属性并确保干净的 ad-hoc 签名，首次启动即可自动挂载本机 Starhive 节点。
#
# 用法：
#   curl -fsSL https://github.com/grassX1998/starhive/releases/latest/download/install-desktop-mac.sh | bash
#   bash install-desktop-mac.sh [--version 0.27.0] [--app-dir /Applications] [--no-open]
set -euo pipefail

REPO="${STARHIVE_RELEASE_REPO:-grassX1998/starhive}"
VERSION=""
APP_DIR="/Applications"
OPEN_AFTER=1

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --app-dir)
      APP_DIR="${2:-}"
      shift 2
      ;;
    --no-open)
      OPEN_AFTER=0
      shift
      ;;
    --help|-h)
      echo "Usage: install-desktop-mac.sh [--version <semver>] [--app-dir <dir>] [--no-open]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This installer is for macOS only." >&2
  exit 1
fi

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *)
    echo "Unsupported macOS architecture: $RAW_ARCH" >&2
    exit 1
    ;;
esac

if [ -z "$VERSION" ]; then
  MANIFEST_URL="https://github.com/${REPO}/releases/latest/download/latest-mac.yml"
  echo "[starhive] 正在查询最新版本号..."
  MANIFEST="$(curl -fsSL "$MANIFEST_URL")"
  VERSION="$(printf '%s\n' "$MANIFEST" | sed -n 's/^version:[[:space:]]*['\''"]*\([^'\''"[:space:]]*\)['\''"]*/\1/p' | head -n 1)"
  VERSION="${VERSION#v}"
  if [ -z "$VERSION" ]; then
    echo "[starhive] 无法从 latest-mac.yml 解析最新版本号" >&2
    exit 1
  fi
else
  VERSION="${VERSION#v}"
fi

ZIP_NAME="Starhive-${VERSION}-mac-${ARCH}.zip"
BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/starhive-desktop-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "[starhive] 正在下载 ${ZIP_NAME}..."
curl -fL --progress-bar "${BASE_URL}/${ZIP_NAME}" -o "${TMP_DIR}/${ZIP_NAME}"
curl -fsSL "${BASE_URL}/${ZIP_NAME}.sha256" -o "${TMP_DIR}/${ZIP_NAME}.sha256"

echo "[starhive] 正在校验 SHA-256..."
(cd "$TMP_DIR" && shasum -a 256 -c "${ZIP_NAME}.sha256")

echo "[starhive] 正在解压并准备 Starhive.app..."
STAGE_DIR="${TMP_DIR}/stage"
mkdir -p "$STAGE_DIR"
ditto -xk "${TMP_DIR}/${ZIP_NAME}" "$STAGE_DIR"

STAGED_APP="${STAGE_DIR}/Starhive.app"
if [ ! -f "${STAGED_APP}/Contents/Info.plist" ]; then
  echo "[starhive] 解压失败：未找到 Starhive.app" >&2
  exit 1
fi

xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true
if ! codesign -dv --verbose=4 "$STAGED_APP" 2>&1 | grep -q 'Authority=Developer ID Application:'; then
  codesign --force --deep --sign - "$STAGED_APP" >/dev/null 2>&1 || true
fi

mkdir -p "$APP_DIR"
TARGET_APP="${APP_DIR}/Starhive.app"
BACKUP_APP="${APP_DIR}/Starhive.app.backup.$$"

if [ ! -w "$APP_DIR" ]; then
  echo "[starhive] 当前用户对 ${APP_DIR} 没有写入权限，可改用 --app-dir \"$HOME/Applications\"" >&2
  exit 1
fi

# 若正在运行旧版 Starhive，先温和退出避免替换占用。
osascript -e 'tell application "Starhive" to quit' >/dev/null 2>&1 || true
sleep 1

if [ -e "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  if [ -e "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
  fi
  echo "[starhive] 替换 ${TARGET_APP} 失败，已自动回滚旧版本" >&2
  exit 1
fi

rm -rf "$BACKUP_APP"
xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true

echo "[starhive] Starhive v${VERSION} (${ARCH}) 已安装到 ${TARGET_APP}"
if [ "$OPEN_AFTER" -eq 1 ]; then
  open -a "$TARGET_APP"
fi
