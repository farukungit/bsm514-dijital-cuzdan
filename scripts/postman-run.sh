#!/usr/bin/env bash
# Postman koleksiyonunu newman ile koşar. SSE klasörü (sonsuz akış) dışarıda bırakılır.
# Kullanım: scripts/postman-run.sh [baseUrl=http://localhost:8080]
set -euo pipefail
cd "$(dirname "$0")/.."
FOLDERS=()
while IFS= read -r f; do FOLDERS+=(--folder "$f"); done < <(node -e '
  const c = require("./postman/cuzdan.postman_collection.json");
  c.item.filter((f) => !f.name.includes("SSE")).forEach((f) => console.log(f.name));')
npx --yes newman@6 run postman/cuzdan.postman_collection.json "${FOLDERS[@]}" \
  --env-var "baseUrl=${1:-http://localhost:8080}" \
  --reporters cli,junit --reporter-junit-export newman/rapor.xml
