#!/usr/bin/env bash
# k6 yük testini compose ağı içinden koşar (gateway:8080), özet JSON'u loadtest/sonuc/ altına yazar.
#
# Ölçüm profili: demo için konan yapay sınırlar ölçümü bozmasın diye kapatılır.
#   DEMO_STEP_DELAY_MS=0              saga adımları arası görselleştirme beklemesi yok
#   RATE_LIMIT_PER_MIN=1000000        tek IP'den gelen yük gateway hız sınırına takılmasın
#   AUTH_RATE_LIMIT_PER_MIN=1000000   setup() içindeki toplu kayıt için
# İş kuralları (fraud limitleri, bulkhead, devre kesici, zaman aşımları) olduğu gibi kalır.
#
# Kullanım: bash loadtest/calistir.sh [etiket]   ortam: USERS, READ_RPS, TX_PER_MIN, DURATION
#           bash loadtest/calistir.sh --geri     demo profiline dön
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" = "--geri" ]; then
  docker compose up -d --wait gateway transfer-service
  exit 0
fi
TAG=${1:-temel}
DEMO_STEP_DELAY_MS=0 RATE_LIMIT_PER_MIN=1000000 AUTH_RATE_LIMIT_PER_MIN=1000000 \
  docker compose up -d --wait gateway transfer-service >/dev/null 2>&1
mkdir -p loadtest/sonuc
MSYS_NO_PATHCONV=1 docker run --rm -i --network cuzdan_default \
  -e USERS -e READ_RPS -e TX_PER_MIN -e DURATION \
  -v "$(pwd -W 2>/dev/null || pwd)/loadtest:/scripts" \
  grafana/k6:latest run --quiet --summary-export "/scripts/sonuc/$TAG.json" /scripts/yuk.js
