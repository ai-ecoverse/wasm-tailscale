import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MINIMUM = 'go1.27.3';

export function parse(go) {
  const match = /^go(\d+)\.(\d+)\.(\d+)$/.exec(go ?? '');
  if (!match) throw new Error(`${JSON.stringify(go)} is not a Go release version`);
  return match.slice(1).map(Number);
}

export function atLeast(go, minimum = MINIMUM) {
  const have = parse(go);
  const want = parse(minimum);
  const at = have.findIndex((n, i) => n !== want[i]);
  return at === -1 || have[at] > want[at];
}

export function check(dist) {
  const info = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
  const wasm = readFileSync(join(dist, 'main.wasm'));
  const sha = createHash('sha256').update(wasm).digest('hex');
  if (sha !== info.files?.['main.wasm']) throw new Error(`main.wasm is ${sha}, build-info.json says ${info.files?.['main.wasm']}`);
  if (!atLeast(info.go)) throw new Error(`main.wasm is built with ${info.go}, older than ${MINIMUM}, which refuses the distrusted eMudhra intermediates (GO-2026-6809)`);
  if (!new RegExp(`${info.go.replaceAll('.', '\\.')}(?![0-9])`).test(wasm.toString('latin1'))) throw new Error(`main.wasm does not carry ${info.go}`);
  return info.go;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.argv[2] ?? fileURLToPath(new URL('../package/dist', import.meta.url));
  try {
    console.log(`go-version: PASS main.wasm is built with ${check(dist)}, at least ${MINIMUM}`);
  } catch (error) {
    console.error(`go-version: FAIL ${error.message}`);
    process.exit(1);
  }
}
