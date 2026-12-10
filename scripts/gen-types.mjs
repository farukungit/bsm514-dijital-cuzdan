// OpenAPI sözleşmelerinden TypeScript tipleri üretir (design-first: önce sözleşme, sonra kod).
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const targets = { 'auth-service': 'auth', 'wallet-service': 'wallet', 'transfer-service': 'transfer', 'audit-service': 'audit' };
for (const [svc, spec] of Object.entries(targets)) {
  // Göreli yol: ASCII dışı karakter içeren mutlak yollarda (Windows) çözümleyici hata veriyor.
  const out = `services/${svc}/src/generated/api.ts`;
  mkdirSync(join(root, dirname(out)), { recursive: true });
  execFileSync(process.execPath, ['node_modules/openapi-typescript/bin/cli.js', `openapi/${spec}.yaml`, '-o', out], { stdio: 'inherit', cwd: root });
}
