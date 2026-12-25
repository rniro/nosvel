#!/usr/bin/env bash
set -euo pipefail
# Local deploy: test, copy app code, rebuild app container, verify health.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "${ROOT}"
export PATH="${HOME}/.nvm/versions/node/v24.22.0/bin:/opt/homebrew/bin:${PATH}"
rm -rf app/scripts/__pycache__ infra/scripts/__pycache__
( cd app && pnpm test && pnpm build )
COPYFILE_DISABLE=1 tar \
  --exclude='._*' --exclude='.DS_Store' --exclude=.git --exclude=node_modules \
  --exclude=dist --exclude=data --exclude=.env \
  -czf - app | ssh edge "ssh vm 'sudo rm -rf /opt/music-community/app/src /opt/music-community/app/test /opt/music-community/app/scripts && sudo tar -C /opt/music-community -xzf -'"
ssh edge "ssh vm 'bash -s'" <<'REMOTE'
set -e
sudo find /opt/music-community/app /opt/music-community/infra/scripts /opt/music-community/infra/systemd /opt/music-community/infra/nginx /opt/music-community/infra/simplex -name '._*' -delete 2>/dev/null || true
sudo chown -R ubuntu:ubuntu /opt/music-community/app /opt/music-community/infra/scripts /opt/music-community/infra/systemd /opt/music-community/infra/nginx /opt/music-community/infra/simplex
sudo chown ubuntu:ubuntu /opt/music-community/infra/compose/docker-compose.yml
cd /opt/music-community
sudo DOCKER_BUILDKIT=1 docker compose -f infra/compose/docker-compose.yml build --build-arg NOSVEL_CACHEBUST=$(date +%s) app 2>&1 | tail -3
sudo docker compose -f infra/compose/docker-compose.yml up -d --no-deps app 2>&1 | tail -2
sleep 12
sudo docker ps --format '{{.Names}} {{.Status}}' | grep music-community-app-1
REMOTE
sleep 3
curl -fsS -m 10 https://nosvel.example.com/share/health
echo
