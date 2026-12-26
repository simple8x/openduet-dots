#!/usr/bin/env bash
# Install Orchestra on a bare VPS (no Docker) with systemd.
#
#   sudo ./deploy/install.sh
#
# It creates a service user, installs the code, generates an API token,
# installs the systemd unit and starts the service.
set -euo pipefail

APP_DIR=/opt/orchestra
DATA_DIR=/var/lib/orchestra
ENV_DIR=/etc/orchestra
SERVICE_USER=orchestra

if [ "$(id -u)" != "0" ]; then
  echo "run as root: sudo $0"
  exit 1
fi

echo "==> creating service user"
id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"

echo "==> installing code into $APP_DIR"
mkdir -p "$APP_DIR"
if [ -d "$(dirname "$0")/../orchestra" ]; then
  cp -r "$(dirname "$0")/../orchestra" "$APP_DIR/"
else
  cp -r orchestra "$APP_DIR/"
fi
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

echo "==> preparing $DATA_DIR and $ENV_DIR"
mkdir -p "$DATA_DIR" "$ENV_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"

if [ ! -f "$ENV_DIR/env" ]; then
  TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 40)
  cat > "$ENV_DIR/env" <<ENVFILE
ORCHESTRA_PROVIDER=openai_compat
OPENAI_BASE_URL=https://api.minimax.io/v1
OPENAI_API_KEY=
ORCHESTRA_MODEL=MiniMax-M3.1-Flash
ORCHESTRA_API_TOKEN=$TOKEN
ORCHESTRA_API_HOST=127.0.0.1
ORCHESTRA_API_PORT=8787
ENVFILE
  chmod 640 "$ENV_DIR/env"
  chown "$SERVICE_USER:$SERVICE_USER" "$ENV_DIR/env"
  echo "==> generated API token (see $ENV_DIR/env)"
fi

echo "==> installing systemd unit"
cp "$(dirname "$0")/orchestra.service" /etc/systemd/system/orchestra.service
systemctl daemon-reload
systemctl enable --now orchestra

echo "==> status"
systemctl status orchestra --no-pager | head -20
echo
echo "next: edit $ENV_DIR/env (API key, token), then: systemctl restart orchestra"
