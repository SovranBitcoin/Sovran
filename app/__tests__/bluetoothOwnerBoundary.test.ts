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

/** The ways a file could command Bluetooth, or get hold of something that can. */
const REACHES: readonly [string, RegExp][] = [
  ['names a command', /\b(startBLE|stopBLE)\b/],
  ['indexes a command', /\[\s*(['"`])(startBLE|stopBLE)\1\s*\]/],
  [
    'imports the whole module',
    /\bimport\s*\*\s*as\s+\w+\s+from\s*(['"])[^'"]*bitchat-module(?!\/geohash)/,
  ],
  [
    're-exports the whole module',
    /\bexport\s*\*[^;'"]*\bfrom\s*(['"])[^'"]*bitchat-module(?!\/geohash)/,
  ],
  [
    'loads the module by call',
    /\b(require|import)\s*\(\s*(['"`])[^'"`]*bitchat-module(?!\/geohash)/,
  ],
  ['loads the native module', /\brequire(Optional)?NativeModule\b[^;]*?\(\s*(['"`])BitChat\2/],
];

function reaches(source: string): string[] {
  const code = withoutComments(source);
  return REACHES.filter(([, pattern]) => pattern.test(code)).map(([what]) => what);
}

it('only the discovery owner can command native Bluetooth', () => {
  const commanders = sources(ROOT)
    .map((path) => relative(ROOT, path))
    .filter((path) => !path.startsWith('modules/bitchat-module/'))
    .filter((path) => reaches(readFileSync(join(ROOT, path), 'utf8')).length > 0);

  expect(commanders).toEqual([OWNER]);
  // The owner names its commands, so nobody, the owner included, needs more.
  expect(reaches(readFileSync(join(ROOT, OWNER), 'utf8'))).toEqual(['names a command']);
});

it.each([
  ["import { startBLE } from 'bitchat-module';", 'names a command'],
  ["const start = mesh['startBLE'];", 'indexes a command'],
  ['mesh[ "stopBLE" ]();', 'indexes a command'],
  ["import * as mesh from 'bitchat-module';", 'imports the whole module'],
  [
    "import * as mesh from '../../modules/bitchat-module/src/BitChatModule';",
    'imports the whole module',
  ],
  ["export * from 'bitchat-module';", 're-exports the whole module'],
  ["export * as mesh from 'bitchat-module';", 're-exports the whole module'],
  ["const mesh = require('bitchat-module');", 'loads the module by call'],
  ["await import('bitchat-module');", 'loads the module by call'],
  ["requireNativeModule<Mesh>('BitChat')", 'loads the native module'],
])('%s is caught', (source, what) => {
  expect(reaches(source)).toContain(what);
});

it('a named import, the geohash helpers and a comment are not', () => {
  expect(
    reaches(`
      // startBLE belongs to the owner
      import { getBLEPeers, type BLEPeer } from 'bitchat-module';
      import * as geohash from 'bitchat-module/geohash';
      export { encodeGeohash } from 'bitchat-module/geohash';
    `)
  ).toEqual([]);
});

it('only nearby views hold the radio: Send opens Nut Drop instead of turning it on', () => {
  const holders = sources(ROOT)
    .filter((path) =>
      /\b(useNearbyRadio\(|holdNearbyRadio|holdForDelivery|holdPublicMesh)/.test(
        withoutComments(readFileSync(path, 'utf8'))
      )
    )
    .map((path) => relative(ROOT, path))
    .filter((path) => path !== 'features/nearPay/lib/nearbyRadio.ts');

  expect(holders.sort()).toEqual([
    'features/bitchat/hooks/useBitChat.ts',
    'features/bitchat/screens/NetworkSheet.tsx',
    'features/nearPay/hooks/useNearbySendRadio.ts',
    // The first delivery of a captured payment (owner's decision, 2026-11-29).
    'features/nearPay/lib/nearbyPayments.ts',
    'features/nearPay/screens/NearPayPeerListScreen.tsx',
    'features/nearPay/screens/NearPayScreen.tsx',
  ]);
  // The steps of paying a nearby person (owner's decision, 2026-11-29).
  const paying = sources(ROOT)
    .filter((path) => /\buseNearbySendRadio\(/.test(withoutComments(readFileSync(path, 'utf8'))))
    .map((path) => relative(ROOT, path))
    .filter((path) => path !== 'features/nearPay/hooks/useNearbySendRadio.ts');
  expect(paying.sort()).toEqual([
    'features/mint/screens/MintSelectFlowScreen.tsx',
    'features/send/screens/AmountFlowScreen.tsx',
    'features/send/screens/NotePickerScreen.tsx',
  ]);
  const send = readFileSync(join(ROOT, 'features/send/screens/SendScreen.tsx'), 'utf8');
  expect(send).toContain("router.navigate('/(send-flow)/nearPay')");
});
