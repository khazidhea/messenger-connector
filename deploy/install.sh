#!/usr/bin/env bash
# Ставит коннектор на чистый сервер с Ubuntu или Debian (VPS, AWS Lightsail, EC2).
#   curl -fsSL https://raw.githubusercontent.com/khazidhea/messenger-connector/main/deploy/install.sh | sudo bash
# Свой домен: ... | sudo DOMAIN=chat.example.com bash
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo 'Запустите через sudo.' >&2; exit 1; }

dir=/opt/messenger-connector
source_url=https://raw.githubusercontent.com/khazidhea/messenger-connector/main
mkdir -p "$dir" && cd "$dir"

command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
curl -fsSL "$source_url/compose.yaml" -o compose.yaml

if [[ ! -f .env ]]; then
  # Без своего домена адрес получается из IP: sslip.io превращает 1-2-3-4.sslip.io в 1.2.3.4.
  domain=${DOMAIN:-$(curl -4 -fsS https://checkip.amazonaws.com | tr . -).sslip.io}
  umask 077
  cat > .env <<EOF
DOMAIN=$domain
ADMIN_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=' | head -c 24)
ENCRYPTION_KEY=$(openssl rand -hex 32)
TIMEZONE=${TIMEZONE:-Asia/Almaty}
EOF
fi

# Обновления безопасности ставятся сами, раз в день.
cat > /etc/cron.daily/messenger-connector <<EOF
#!/bin/sh
cd $dir && docker compose pull -q && docker compose up -d --quiet-pull && docker image prune -f >/dev/null
EOF
chmod +x /etc/cron.daily/messenger-connector

docker compose up -d
. ./.env
cat <<EOF

Готово. Откройте через минуту:
  Админка: https://$DOMAIN/admin
  Пароль:  $ADMIN_PASSWORD
  Адрес для Claude: https://$DOMAIN/mcp

На сервере должны быть открыты порты 80 и 443.
Пароль и ключ шифрования лежат в $dir/.env. Без ключа сохранённые данные не прочитать.
EOF
