#!/usr/bin/env bash
# Kaos gösterimi: hata enjeksiyonu ve gerçek servis kesintileri altında sagaların nasıl davrandığını adım adım
# gösterir, sonunda çift kayıt defterinin hâlâ dengede olduğunu doğrular.
#
# Kullanım: scripts/kaos-demo.sh            (tüm senaryolar)
#           scripts/kaos-demo.sh 1 3 5      (yalnız seçilen senaryolar)
# Gereken: çalışan sistem (docker compose up), curl, node. Servis durdurma senaryoları docker compose kullanır.
set -euo pipefail
cd "$(dirname "$0")/.."
G=${GATEWAY_URL:-http://localhost:8080}/api
TO=${TO_ACCOUNT:-CZ10000003}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
uuid() { node -e 'console.log(crypto.randomUUID())'; }
B=$'\e[1m'; D=$'\e[2m'; OK=$'\e[32m'; WR=$'\e[33m'; BAD=$'\e[31m'; R=$'\e[0m'

login() { curl -sf "$G/v1/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}" | json j.accessToken; }
ADMIN=$(login admin@cuzdan.dev 'Admin123!')
USER=

# Fraud hız kuralı (dakikada en fazla 4 transfer) senaryoları birbirine karıştırmasın diye her senaryo
# taze bir kullanıcıyla oynanır: kayıt → cüzdan olayla açılır → yönetici ₺1.000 yükler.
fresh() {
  local email="kaos-$(date +%s%N | tail -c 9)@cuzdan.dev" wid
  USER=$(curl -sf "$G/v1/auth/register" -H 'content-type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"Kaos1234!\",\"fullName\":\"Kaos Demo\"}" | json j.accessToken)
  for _ in $(seq 1 20); do
    wid=$(curl -s "$G/v2/wallets/me" -H "authorization: Bearer $USER" | json 'j.id ?? ""') && [ -n "$wid" ] && break
    sleep 0.5
  done
  curl -sf -X POST "$G/v1/admin/wallets/$wid/deposit" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -H "idempotency-key: $(uuid)" -d '{"amountMinor":100000}' >/dev/null
}

fault() { curl -sf -X PUT "$G/v1/admin/fault-injection" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d "{\"step\":\"$1\",\"mode\":\"${2:-ONCE}\"}" >/dev/null; }
trap 'fault NONE ONCE 2>/dev/null || true; docker compose unpause wallet-service >/dev/null 2>&1; docker compose start fraud-check >/dev/null 2>&1 || true' EXIT

# Transfer gönderir, Prefer: wait ile sonucu bekler; JSON'u $T'ye yazar.
send() {
  T=$(curl -s "$G/v2/transfers" -H "authorization: Bearer $USER" -H 'content-type: application/json' \
    -H "prefer: wait=${2:-12}" -H "idempotency-key: $(uuid)" -d "{\"toAccountNo\":\"$TO\",\"amountMinor\":${1:-150},\"description\":\"kaos demo\"}")
}
show() {
  echo "$1" | json '(() => {
    const c = { COMPLETED: "\x1b[32m", ROLLED_BACK: "\x1b[33m", FAILED: "\x1b[31m" }[j.status] ?? "\x1b[36m";
    const steps = (j.saga?.steps ?? []).map(s => (s.compensation ? "↺" : "") + s.step + (s.status === "SUCCEEDED" ? "✓" : s.status === "FAILED" ? "✗" : "…")).join(" → ");
    return `  durum: ${c}${j.status}\x1b[0m${j.failure ? "  (" + j.failure.code + ": " + j.failure.message + ")" : ""}\n  adımlar: ${steps}`;
  })()'
}
poll() { # transfer terminal duruma gelene kadar bekle
  local id; id=$(echo "$T" | json j.id)
  for _ in $(seq 1 60); do
    T=$(curl -s "$G/v2/transfers/$id" -H "authorization: Bearer $USER")
    case $(echo "$T" | json j.status) in COMPLETED|ROLLED_BACK|FAILED) return ;; esac
    sleep 1
  done
}
title() { echo; echo "${B}$1${R}"; echo "${D}$2${R}"; }
want() { local got; got=$(echo "$T" | json j.status); [ "$got" = "$1" ] && echo "  ${OK}✓ beklenen: $1${R}" || { echo "  ${BAD}✗ beklenen $1, gelen $got${R}"; FAILS=$((FAILS+1)); }; }
FAILS=0
SEL=" ${*:-1 2 3 4 5 6} "
on() { [[ $SEL == *" $1 "* ]]; }

if on 1; then
  fresh
  title "1) Mutlu yol" "Fraud onayı → gönderenden borç → alıcıya alacak → tamam."
  send 150; show "$T"; want COMPLETED
fi

if on 2; then
  fresh
  title "2) Geçici hata (CREDIT_RECEIVER · ONCE)" "Alacak bir kez kopar; orkestratör aynı idempotency anahtarıyla yeniden dener. Para iki kez yazılmaz."
  fault CREDIT_RECEIVER ONCE; send 150; show "$T"; want COMPLETED
fi

if on 3; then
  fresh
  title "3) Kesin red → telafi (CREDIT_RECEIVER · ALWAYS)" "Para gönderenden çıktı ama alıcıya geçemiyor; REFUND_SENDER ile iade edilir."
  fault CREDIT_RECEIVER ALWAYS; send 150; show "$T"; want ROLLED_BACK; fault NONE
fi

if on 4; then
  fresh
  title "4) Sunucusuz fonksiyon kapalı (docker compose stop fraud-check)" "Fail-closed: kontrol edilemeyen transfer reddedilir, para hareket etmez."
  docker compose stop fraud-check >/dev/null 2>&1
  send 150; poll; show "$T"; want FAILED
  docker compose up -d --wait fraud-check >/dev/null 2>&1
  echo "  ${D}fraud-check yeniden başlatıldı; devre kesicinin açık kalma süresi (10 sn) bekleniyor…${R}"
  sleep 11
fi

if on 5; then
  fresh
  title "5) Cüzdan servisi saga ortasında donuyor (docker compose pause wallet-service)" \
    "Transfer kabul edilir (202), hemen ardından cüzdan servisi dondurulur. Çağrılar zaman aşımına düşer: sonuç belirsiz, saga yarıda kalır. Servis çözülünce kurtarma döngüsü aynı idempotency anahtarlarıyla işi tamamlar."
  send 150 0
  docker compose pause wallet-service >/dev/null 2>&1
  sleep 8; T=$(curl -s "$G/v2/transfers/$(echo "$T" | json j.id)" -H "authorization: Bearer $USER"); show "$T"
  echo "  ${WR}cüzdan servisi donuk; transfer yarım. Servis çözülüyor…${R}"
  docker compose unpause wallet-service >/dev/null 2>&1
  poll; show "$T"
  # Dondurma anı yarışlıdır: borçtan önce donarsa belirsiz borç → telafi (ROLLED_BACK); borçtan sonra donarsa
  # servis dönünce adım yeniden denenir / ileri kurtarma (COMPLETED). İkisi de doğrudur; önemli olan takılı kalmaması ve defterin dengesi.
  case $(echo "$T" | json j.status) in
    ROLLED_BACK) echo "  ${OK}✓ belirsiz borç → telafi; iptal kaydı sayesinde yolda kalan borç sonradan yazılamaz${R}" ;;
    COMPLETED)   echo "  ${OK}✓ yarım kalan adım aynı idempotency anahtarıyla yeniden denendi; transfer tamamlandı, para tek kez yazıldı${R}" ;;
    *) want ROLLED_BACK ;;
  esac
fi

if on 6; then
  fresh
  title "6) Geçici hata ve telafi birlikte (REFUND_SENDER · ONCE, kapalı hesaba transfer)" \
    "Alıcı kapalı → telafi; iade bir kez kopar, telafi vazgeçilmez olduğu için yeniden denenir."
  fault REFUND_SENDER ONCE
  TO=CZ10000004 send 150; show "$T"; want ROLLED_BACK; fault NONE
fi

title "Defter denetimi" "Σ cüzdanlar + transit + dış dünya = 0 ve her bakiye defter toplamına eşit mi?"
V=$(curl -s "$G/v1/admin/ledger/verify" -H "authorization: Bearer $ADMIN")
echo "$V" | json '`  ${j.ok ? "\x1b[32m✓ dengeli" : "\x1b[31m✗ DENGESİZ"}\x1b[0m  toplam=${j.totals.sumMinor}  yevmiye=${j.journals.count}  dengesiz=${j.journals.unbalanced}  bakiye uyuşmazlığı=${j.walletMismatches?.length ?? 0}`'
[ "$(echo "$V" | json j.ok)" = true ] || FAILS=$((FAILS+1))

echo
[ $FAILS = 0 ] && echo "${OK}${B}Tüm senaryolar beklendiği gibi.${R}" || { echo "${BAD}${B}$FAILS senaryo beklenmedik sonuç verdi.${R}"; exit 1; }
