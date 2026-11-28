import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Bluetooth runs if and only if a nearby view holds the radio and the app is
// active (ADR 0023). That holds because one file commands it; anything else
// takes a hold (`useNearbyRadio`, `holdNearbyRadio`).
const OWNER = 'features/nearPay/hooks/useNearbyDiscovery.ts';
const ROOT = join(__dirname, '..');
const SKIPPED = new Set(['node_modules', '__tests__', 'android', 'ios', 'assets', 'e2e', 'docs']);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED.has(entry.name) || entry.name.startsWith('.') ? [] : sources(path);
    }
    return /\.(tsx?|jsx?|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

/** Code only: a comment may name the commands. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

it('only the discovery owner names the native Bluetooth start and stop', () => {
  const commanders = sources(ROOT)
    .filter((path) => !relative(ROOT, path).startsWith('modules/bitchat-module/'))
    .filter((path) => /\b(startBLE|stopBLE)\b/.test(withoutComments(readFileSync(path, 'utf8'))))
    .map((path) => relative(ROOT, path));

  expect(commanders).toEqual([OWNER]);
});

it('a public mesh lease is a need, not a command: the module starts only what it is asked to', () => {
  const module = withoutComments(
    readFileSync(join(ROOT, 'modules/bitchat-module/src/BitChatModule.ts'), 'utf8')
  );
  // The one exported definition and the one native call behind it.
  expect(module.match(/\bstartBLE\(/g)).toHaveLength(3);
  expect(module.match(/\bstopBLE\(/g)).toHaveLength(3);
});
