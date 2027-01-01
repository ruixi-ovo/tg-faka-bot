#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/tg-faka-bot}"
SERVICE_USER="${SERVICE_USER:-tg-faka-bot}"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请用 root 运行：sudo bash scripts/install-linux.sh" >&2
  exit 1
fi

if [[ ! -f "$SOURCE_DIR/package.json" || ! -f "$SOURCE_DIR/server/index.ts" ]]; then
  echo "请从 tg-faka-bot 仓库目录运行此脚本。" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl rsync build-essential

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi

if [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]]; then
  echo "需要 Node.js 24 或更高版本；当前版本：$(node --version)" >&2
  exit 1
fi

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$APP_DIR" "$APP_DIR/data"
rsync -a --delete \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='.wrangler' \
  --exclude='data' \
  --exclude='.dev.vars' \
  "$SOURCE_DIR/" "$APP_DIR/"

cd "$APP_DIR"
npm install --omit=dev
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

ENV_FILE="/etc/tg-faka-bot.env"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
PORT=8787
PUBLIC_URL=
WORKER_NAME=tg-faka-bot
SQLITE_PATH=$APP_DIR/data/tg-faka-bot.sqlite
CRON_INTERVAL_MS=600000
ORDER_TIMEOUT_SECONDS=900
ADMIN_ID=0
BOT_USERNAME=
TG_API_BASE=
TELEGRAM_BOT_TOKEN=
WEBHOOK_SECRET=
EOF
  chmod 640 "$ENV_FILE"
  chown root:"$SERVICE_USER" "$ENV_FILE"
  echo "已创建 $ENV_FILE，请填入 Telegram token、webhook 密钥、PUBLIC_URL 和 ADMIN_ID。"
fi

cat > "/etc/systemd/system/tg-faka-bot.service" <<EOF
[Unit]
Description=tg-faka-bot Telegram store
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node server/index.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$APP_DIR/data

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable tg-faka-bot.service
systemctl restart tg-faka-bot.service

cat <<EOF

安装完成。

配置文件：$ENV_FILE
数据文件：$APP_DIR/data/tg-faka-bot.sqlite
服务状态：systemctl status tg-faka-bot
服务日志：journalctl -u tg-faka-bot -f
本机检查：curl http://127.0.0.1:${PORT:-8787}/healthz

填好配置后执行：
  systemctl restart tg-faka-bot
  node $APP_DIR/scripts/setup-linux.mjs --env-file $ENV_FILE
EOF
