#!/usr/bin/env sh
# Tum sistemi derleyip baslatir ve tarayicida acar. Durdurmak: docker compose down
set -e
cd "$(dirname "$0")"
docker info >/dev/null 2>&1 || { echo "Docker calismiyor. Once Docker'i baslatin."; exit 1; }
echo "Baslatiliyor (ilk seferde 3-5 dakika surebilir)..."
docker compose up -d --build --wait
echo "Hazir: http://localhost:3000"
(command -v xdg-open >/dev/null && xdg-open http://localhost:3000) || (command -v open >/dev/null && open http://localhost:3000) || true
