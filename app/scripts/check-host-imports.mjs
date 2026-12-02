#!/usr/bin/env node
/**
 * Guard: code outside the seams may not gain a React Native or Expo import.
 *
 * A "host" package only exists on React Native / Expo. Screens and features are
 * meant to reach the host through Sovran's own modules — the seams below — so
 * that the host can be tuned, or replaced, in one place. Today hundreds of files
 * import it directly; this records which host packages each such file imports
 * and fails when a file gains one. Same idea as `check-styling.mjs`: every entry
 * is debt, and the only allowed direction is down.
 *
 * Counting is textual and deliberately crude, like `check-styling.mjs`: an import
 * named in a comment counts too. The entry and build files outside the roots
 * below (`index.js`, `shim.js`, Metro and Expo config) are the host's own.
 *
 *   node scripts/check-host-imports.mjs            # check (exits 1 on regression)
 *   node scripts/check-host-imports.mjs --update   # re-record after reducing debt
 */
import { readFileSync, readdirSync } from 'node:fs';

import { writeRatchetArtifact } from './lib/ratchet-artifact.mjs';

const ROOTS = ['app', 'features', 'shared', 'navigation', 'config', 'runtime'];
/** Where host imports belong. */
const SEAMS = ['shared/ui/', 'shared/platform/', 'navigation/'];
const BUDGET_FILE = 'host-imports-budget.json';

const HOST =
  /^(react-native($|-)|expo($|-)|@expo\/|@shopify\/|@react-native|uniwind$|bitchat-module$|liquid-glass-|@cashu\/coco-expo-sqlite$)/;
const IMPORT =
  /(?:from|require\s*\(|import\s*\(|^\s*import)\s*(?:\/\*[\s\S]*?\*\/\s*)?['"`]([^'"`]+)['"`]/gm;
const SKIP = /(^|\/)(__tests__|__mocks__|node_modules)\/|\.test\.|\.d\.ts$/;

/** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`. */
const packageOf = (spec) =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/');

function measure() {
  /** @type {Record<string, string[]>} */
  const found = {};
  let scanned = 0;
  for (const root of ROOTS) {
    for (const name of readdirSync(root, { recursive: true })) {
      const file = `${root}/${name}`.replace(/\\/g, '/');
      if (!/\.tsx?$/.test(file) || SKIP.test(file)) continue;
      if (SEAMS.some((seam) => file.startsWith(seam))) continue;
      scanned += 1;
      const host = new Set();
      for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
        const name = packageOf(match[1]);
        if (HOST.test(name)) host.add(name);
      }
      if (host.size > 0) found[file] = [...host].sort();
    }
  }
  return { found, scanned };
}

const { found, scanned } = measure();
const count = (record) => Object.values(record).reduce((sum, list) => sum + list.length, 0);

if (process.argv.includes('--update')) {
  const sorted = Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)));
  await writeRatchetArtifact(BUDGET_FILE, sorted);
  console.log(
    `✓ Host imports recorded: ${Object.keys(found).length} files, ${count(found)} imports.`
  );
  process.exit(0);
}

/** @type {Record<string, string[]>} */
let budget;
try {
  budget = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'));
} catch {
  console.error(
    `✖ Host import guard: ${BUDGET_FILE} is missing or unreadable.\n` +
      '  Run `node scripts/check-host-imports.mjs --update` to record the current state.'
  );
  process.exit(1);
}

const regressions = [];
for (const [file, list] of Object.entries(found)) {
  for (const name of list) {
    if (!budget[file]?.includes(name)) regressions.push(`${file}  imports ${name}`);
  }
}

if (regressions.length > 0) {
  console.error('✖ Host import guard: new React Native / Expo imports outside the seams.\n');
  for (const regression of regressions) console.error(`    ${regression}`);
  console.error(
    '\n  Reach the host through Sovran’s own modules instead: `@/shared/ui` for' +
      '\n  anything drawn, `@/shared/platform` for device services, `@/navigation` for' +
      '\n  routing. If the seam lacks what you need, add it there. Record a genuine' +
      '\n  exception with `node scripts/check-host-imports.mjs --update` and say why in' +
      '\n  the commit.'
  );
  process.exit(1);
}

const gone = count(budget) - count(found);
if (gone > 0) {
  console.log(`✓ Host import guard: nothing new, and ${gone} import(s) are gone.`);
  console.log('\n  Run `node scripts/check-host-imports.mjs --update` to bank the reduction.');
  process.exit(0);
}

console.log(
  `✓ Host import guard: ${scanned} files scanned, ${Object.keys(found).length} import the host ` +
    `(${count(found)} imports), none new.`
);
