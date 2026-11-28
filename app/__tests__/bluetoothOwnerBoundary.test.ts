import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Bluetooth runs if and only if a nearby view holds the radio and the app is
// active (ADR 0023). That holds because one file commands it; anything else
// takes a hold (`useNearbyRadio`, `holdPublicMesh`).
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

it('only nearby views hold the radio: Send opens Nut Drop instead of turning it on', () => {
  const holders = sources(ROOT)
    .filter((path) =>
      /\b(useNearbyRadio\(|holdNearbyRadio|holdPublicMesh)/.test(
        withoutComments(readFileSync(path, 'utf8'))
      )
    )
    .map((path) => relative(ROOT, path))
    .filter((path) => path !== 'features/nearPay/lib/nearbyRadio.ts');

  expect(holders.sort()).toEqual([
    'features/bitchat/hooks/useBitChat.ts',
    'features/bitchat/screens/NetworkSheet.tsx',
    'features/nearPay/screens/NearPayPeerListScreen.tsx',
    'features/nearPay/screens/NearPayScreen.tsx',
  ]);
  const send = readFileSync(join(ROOT, 'features/send/screens/SendScreen.tsx'), 'utf8');
  expect(send).toContain("router.navigate('/(send-flow)/nearPay')");
});
