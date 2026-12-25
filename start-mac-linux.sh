#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[LOI] Chua cai Node.js LTS (>=18). Tai tai https://nodejs.org"
  exit 1
fi
exec node server.js
