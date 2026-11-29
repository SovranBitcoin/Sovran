#!/usr/bin/env node
/**
 * Times app code on the Hermes VM the app ships, which has no JIT: Node's
 * timings say nothing about it.
 *
 *   npx expo export --platform android --no-minify --no-bytecode --output-dir <out>
 *   node scripts/hermes-bench.mjs <hermes bin dir> <out> [scenario…]
 *
 * The VM is facebook/hermes at the tag in node_modules/react-native/sdks/.hermesv1version,
 * built with `cmake -DCMAKE_BUILD_TYPE=Release --target hermes hermesc`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Each scenario: the modules it needs, found by their text, and what to time. */
const SCENARIOS = {
  // What one curve multiplication and one signature check cost.
  curve: {
    modules: { pure: '  // pure.ts' },
    run: `
      const key = new Uint8Array(32).fill(7);
      time('public key, first', 1, () => pure.getPublicKey(key));
      time('public key', 10, () => pure.getPublicKey(key));
      const event = pure.finalizeEvent({ kind: 1, content: '', tags: [], created_at: 1 }, key);
      time('signature check', 5, () => pure.verifyEvent(JSON.parse(JSON.stringify(event))));`,
  },
  // Opening Receive, and an animated token's code turning through its parts.
  qr: {
    modules: { qr: 'function encodeQrPath' },
    run: `
      for (const length of [62, 200, 460]) {
        time('placeholder for a ' + length + '-character code', 1, () => qr.qrPlaceholderFrames(length, 300));
      }
      const parts = Array.from({ length: 10 }, (_, i) => 'ur:bytes/' + (i + 1) + '-10/' + qr.qrJunkPayload(i, 220));
      const draw = qr.createQrPathCache?.(parts) ?? qr.encodeQrPath;
      time('a frame of a 10-part code, over 10 laps', 100, (i) => draw(parts[i % 10], 300));`,
  },
  // Loading the saved BTC Map places: the file's parse and the envelope check.
  'map-cache': {
    modules: { zod: 'exports.looseObject = ' },
    run: `
      const data = Array.from({ length: 30000 }, (_, id) => ({ id, lat: 42.2762511, lon: 42.7024218, icon: 'hotel', updated_at: '2025-09-18T05:36:26.232Z' }));
      const raw = JSON.stringify({ state: { placesCache: { data, timestamp: 1 }, placeDetailsCache: {} }, version: 1 });
      const envelope = zod.object({ data: zod.array(zod.unknown()).max(200000), timestamp: zod.number() });
      time('parse and check 30,000 places', 3, () => envelope.parse(JSON.parse(raw).state.placesCache));`,
  },
};

const PROCESSES = 7;

const PRELUDE = `
globalThis.window = globalThis;
globalThis.process ??= { env: {} };
globalThis.performance ??= { now: () => Date.now() };
globalThis.crypto ??= { getRandomValues: (bytes) => bytes.fill(1) };
globalThis.TextDecoder ??= class {
  decode(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return decodeURIComponent(escape(s)); }
};
for (const level of ['log', 'info', 'warn', 'error', 'debug']) (globalThis.console ??= {})[level] ??= () => {};
function time(label, runs, work) {
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) work(i);
  print(label + '\t' + (performance.now() - t0) / runs);
}
`;

const [bin, out, ...wanted] = process.argv.slice(2);
if (!out) throw new Error('usage: hermes-bench.mjs <hermes bin dir> <expo export dir> [scenario…]');
const jsDir = path.join(out, '_expo/static/js/android');
const bundle = readFileSync(
  path.join(
    jsDir,
    readdirSync(jsDir).find((file) => file.endsWith('.js'))
  ),
  'utf8'
).replace(/(\n__r\(\d+\);)+\s*$/, '\n');
const modules = bundle.split(/^(?=__d\()/m).slice(1);
const idOf = (text) => {
  const found = modules.find((body) => body.includes(text));
  if (!found) return null;
  return [...found.matchAll(/\},(\d+),(?:\[[\d,\s]*\]|\{[^\n]*\})\);/g)].pop()[1];
};

const work = mkdtempSync(path.join(tmpdir(), 'hermes-bench-'));
for (const name of wanted.length > 0 ? wanted : Object.keys(SCENARIOS)) {
  const { modules: needed, run } = SCENARIOS[name];
  const missing = Object.values(needed).filter((text) => idOf(text) === null);
  if (missing.length > 0) {
    console.log(`${name}: not in this bundle (${missing.join(', ')})`);
    continue;
  }
  const requires = Object.entries(needed)
    .map(([key, text]) => `const ${key} = __r(${idOf(text)});`)
    .join('\n');
  const source = path.join(work, `${name}.js`);
  const bytecode = path.join(work, `${name}.hbc`);
  writeFileSync(source, `${PRELUDE}${bundle}\n(() => {${requires}\n${run}\n})();`);
  execFileSync(path.join(bin, 'hermesc'), ['-O', '-w', '-emit-binary', '-out', bytecode, source]);
  // The best of several processes: "first use" happens once in each, and a busy
  // machine only ever adds time.
  const best = new Map();
  for (let run = 0; run < PROCESSES; run++) {
    const printed = execFileSync(path.join(bin, 'hermes'), ['-b', bytecode], { encoding: 'utf8' });
    for (const line of printed.trim().split('\n')) {
      const [label, ms] = line.split('\t');
      best.set(label, Math.min(best.get(label) ?? Infinity, Number(ms)));
    }
  }
  console.log(name);
  for (const [label, ms] of best) console.log(`  ${label.padEnd(44)}${ms.toFixed(1)} ms`);
}
