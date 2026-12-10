#!/usr/bin/env bash
# Bütünlük testini gateway üzerinden başlatır, bitene dek izler, raporu yazdırır.
# Kullanım: scripts/integrity-run.sh [adet=1000] [eşzamanlılık=16] [hata_olasılığı=0.15]
# Çıkış kodu: PASSED → 0, aksi → 1 (CI bunu kullanır).
set -euo pipefail
G=${GATEWAY_URL:-http://localhost:8080}/api
COUNT=${1:-1000}; CONC=${2:-16}; P=${3:-0.15}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
TOKEN=

# Gateway IP başına hız sınırı uygular (giriş: 20/dk, genel: 300/dk). CI'da e2e + newman kotayı doldurabilir;
# 429 gelirse Retry-After kadar bekleyip yeniden dener. Diğer hatalarda gövdeyi yazdırıp çıkar.
api() {
  local method=$1 path=$2 body=${3:-} code wait
  for _ in 1 2 3 4 5 6; do
    code=$(curl -s -D "$TMP/h" -o "$TMP/b" -w '%{http_code}' -X "$method" "$G$path" \
      -H 'content-type: application/json' ${TOKEN:+-H "authorization: Bearer $TOKEN"} ${body:+-d "$body"})
    case $code in
      2??) cat "$TMP/b"; return 0 ;;
      429) wait=$(grep -i '^retry-after:' "$TMP/h" | tr -dc 0-9 || true); wait=${wait:-10}
           echo "hız sınırı ($method $path), ${wait}s bekleniyor" >&2; sleep "$wait" ;;
      *)   echo "$method $path → HTTP $code: $(cat "$TMP/b")" >&2; return 1 ;;
    esac
  done
  echo "$method $path: hız sınırı aşılamadı" >&2; return 1
}

TOKEN=$(api POST /v1/auth/login "{\"email\":\"${ADMIN_EMAIL:-admin@cuzdan.dev}\",\"password\":\"${ADMIN_PASSWORD:-Admin123!}\"}" | json j.accessToken)
# Aynı anda tek test koşabilir (409 INTEGRITY_TEST_RUNNING). Önceden başlatılmış biri varsa (ör. newman
# koleksiyonundaki kısa test) bitmesini bekle.
for i in $(seq 1 120); do
  RUNNING=$(api GET '/v1/admin/integrity-tests?limit=5' | json 'j.items.filter(x => x.status === "RUNNING").length')
  [ "$RUNNING" = 0 ] && break
  [ "$i" = 1 ] && echo "çalışan bir bütünlük testi var, bitmesi bekleniyor…"
  sleep 2
done
RUN=$(api POST /v1/admin/integrity-tests "{\"count\":$COUNT,\"concurrency\":$CONC,\"faultProbability\":$P}")
ID=$(echo "$RUN" | json j.id)
echo "bütünlük testi $ID: $COUNT transfer, eşzamanlılık $CONC, hata olasılığı $P"
while :; do
  R=$(api GET "/v1/admin/integrity-tests/$ID")
  ST=$(echo "$R" | json j.status)
  echo "  $(echo "$R" | json '`${j.phase.padEnd(9)} ${j.progress.finished}/${j.progress.total}  ✓${j.progress.completed} ↺${j.progress.rolledBack} ✗${j.progress.failed}`')"
  [ "$ST" = RUNNING ] || break
  sleep 2
done
echo "$R" | json '[`sonuç: ${j.status}  (${j.durationMs} ms, ${j.stats?.throughputPerSec} transfer/sn)`,
  `enjekte hata: önce=${j.stats?.faultsBefore} yanıt-kaybı=${j.stats?.responsesLost}  yeniden deneme=${j.stats?.retries}  telafi=${j.stats?.compensations}`,
  ...j.checks.map(c => `  ${c.ok ? "✓" : "✗"} ${c.title}: ${c.detail}`), j.error ? "hata: " + j.error : ""].join("\n")'
[ "$ST" = PASSED ]
