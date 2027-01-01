#!/usr/bin/env bash
set -euo pipefail

# One-line installer:
# bash <(curl -fsSL https://raw.githubusercontent.com/ruixi-ovo/tg-faka-bot/master/install.sh)

APP_DIR="${APP_DIR:-/opt/tg-faka-bot}"
SERVICE_USER="${SERVICE_USER:-tg-faka-bot}"
REPO_URL="${REPO_URL:-https://github.com/ruixi-ovo/tg-faka-bot.git}"
REPO_BRANCH="${REPO_BRANCH:-master}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请用 root 运行：sudo bash <(curl -fsSL https://raw.githubusercontent.com/ruixi-ovo/tg-faka-bot/master/install.sh)" >&2
  exit 1
fi

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
TEMP_DIR=""
if [[ ! -f "$SOURCE_DIR/package.json" || ! -f "$SOURCE_DIR/server/index.ts" ]]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y ca-certificates curl git
  TEMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TEMP_DIR"' EXIT
  echo "下载 tg-faka-bot..."
  git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" "$TEMP_DIR"
  SOURCE_DIR="$TEMP_DIR"
fi

export APP_DIR SERVICE_USER
bash "$SOURCE_DIR/scripts/install-linux.sh"
