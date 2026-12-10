#!/usr/bin/env bash
# Bütünlük testini gateway üzerinden başlatır, bitene dek izler, raporu yazdırır.
# Kullanım: scripts/integrity-run.sh [adet=1000] [eşzamanlılık=16] [hata_olasılığı=0.15]
# Çıkış kodu: PASSED → 0, aksi → 1 (CI bunu kullanır).
set -euo pipefail
G=${GATEWAY_URL:-http://localhost:8080}/api
COUNT=${1:-1000}; CONC=${2:-16}; P=${3:-0.15}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
TOKEN=$(curl -sf -X POST "$G/v1/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"${ADMIN_EMAIL:-admin@cuzdan.dev}\",\"password\":\"${ADMIN_PASSWORD:-Admin123!}\"}" | json j.accessToken)
RUN=$(curl -sf -X POST "$G/v1/admin/integrity-tests" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"count\":$COUNT,\"concurrency\":$CONC,\"faultProbability\":$P}")
ID=$(echo "$RUN" | json j.id)
echo "bütünlük testi $ID: $COUNT transfer, eşzamanlılık $CONC, hata olasılığı $P"
while :; do
  R=$(curl -sf "$G/v1/admin/integrity-tests/$ID" -H "authorization: Bearer $TOKEN")
  ST=$(echo "$R" | json j.status)
  echo "  $(echo "$R" | json '`${j.phase.padEnd(9)} ${j.progress.finished}/${j.progress.total}  ✓${j.progress.completed} ↺${j.progress.rolledBack} ✗${j.progress.failed}`')"
  [ "$ST" = RUNNING ] || break
  sleep 2
done
echo "$R" | json '[`sonuç: ${j.status}  (${j.durationMs} ms, ${j.stats?.throughputPerSec} transfer/sn)`,
  `enjekte hata: önce=${j.stats?.faultsBefore} yanıt-kaybı=${j.stats?.responsesLost}  yeniden deneme=${j.stats?.retries}  telafi=${j.stats?.compensations}`,
  ...j.checks.map(c => `  ${c.ok ? "✓" : "✗"} ${c.title}: ${c.detail}`), j.error ? "hata: " + j.error : ""].join("\n")'
[ "$ST" = PASSED ]
