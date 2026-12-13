// Copy Tesseract's worker and WebAssembly cores out of node_modules and into
// `public/`, so the app serves them from its own origin.
//
// Why not just use the CDN that tesseract.js defaults to:
//
//   * An app whose whole premise is working offline should not have a feature
//     that silently requires jsdelivr to be reachable.
//   * The CDN URL embeds the package version. Copying from node_modules means
//     the assets can never drift out of step with the installed library.
//   * It is one less third party watching the user's requests.
//
// These are build artefacts, not source: `public/tesseract/` is gitignored and
// this script runs from `predev` and `prebuild`, so a fresh clone needs only
// `npm install`.
//
// No new dependency for the copying itself — a glob/copy plugin would be a
// dependency for twenty lines of fs calls.

import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'public', 'tesseract');

/**
 * Only the LSTM cores are copied.
 *
 * LSTM is Tesseract's neural engine and the only one this app asks for, so the
 * legacy cores would be ~7 MB of files nothing ever requests. All three LSTM
 * variants are needed, though: the worker picks one at runtime from the
 * browser's WebAssembly SIMD support, and a missing variant is a 404 at the
 * moment the user tries to scan. Only one is ever downloaded by a given
 * browser.
 */
const CORE_FILES = [
  'tesseract-core-lstm.wasm',
  'tesseract-core-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-relaxedsimd-lstm.wasm',
  'tesseract-core-relaxedsimd-lstm.wasm.js',
];

const WORKER_FILE = 'worker.min.js';

async function copyFile(from, to, label) {
  if (!existsSync(from)) {
    throw new Error(`Missing ${label}: ${from}\nRun \`npm install\` first.`);
  }
  await cp(from, to);
  const { size } = await stat(to);
  return size;
}

async function main() {
  const workerSource = join(root, 'node_modules', 'tesseract.js', 'dist', WORKER_FILE);
  const coreSource = join(root, 'node_modules', 'tesseract.js-core');

  await mkdir(join(target, 'core'), { recursive: true });

  let bytes = await copyFile(workerSource, join(target, WORKER_FILE), 'tesseract.js worker');

  for (const file of CORE_FILES) {
    bytes += await copyFile(
      join(coreSource, file),
      join(target, 'core', file),
      `core file ${file}`,
    );
  }

  const copied = await readdir(target, { recursive: true });
  const megabytes = (bytes / 1_024 / 1_024).toFixed(1);
  process.stdout.write(
    `tesseract assets ready: ${String(copied.length)} entries, ${megabytes} MB in public/tesseract\n`,
  );
}

await main();
