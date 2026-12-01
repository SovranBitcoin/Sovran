/**
 * Every store file under the store directories that creates a store at module
 * scope must be loaded by registerStartupStores, so it registers and hydrates at
 * start, unless it is listed here as a reviewed exclusion.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const APP_ROOT = join(__dirname, '..');

// Source-parsed rather than imported: importing it would drag every store
// module (and their native transitive deps) into jest.
function manifestKeys(): Set<string> {
  const source = readFileSync(join(APP_ROOT, 'runtime/registerStartupStores.ts'), 'utf8');
  const loaded = Array.from(source.matchAll(/^import '@\/(.+)';$/gm), (m) => m[1]);
  return new Set(
    loaded.map((file) => {
      const scope = Object.keys(STORE_DIRS).find((key) => file.startsWith(STORE_DIRS[key]));
      return `${scope}/${file.split('/').pop()}`;
    })
  );
}

const STORE_DIRS: Record<string, string> = {
  global: 'shared/stores/global',
  profile: 'shared/stores/profile',
  runtime: 'shared/stores/runtime',
  bitchat: 'features/bitchat/stores',
};

/** Files intentionally not loaded at start. Every exclusion needs a durable
 * reason: either there is no enumerable store instance, the state contains
 * plaintext secrets that must never enter debug artifacts, or the store is
 * inert and loading it would only rewrite saved data nobody reads. */
const EXCLUDED: ReadonlySet<string> = new Set([
  'runtime/clearPaymentContext',
  'runtime/legProgress', // factory: instances are created per call, not enumerable
  'profile/vertexBudgetStore', // factory: one zustand/vanilla store per owner pubkey, not enumerable
  'profile/nip46ActivityStore', // inert since Remote Login's removal (ADR 0035); never loaded
  'profile/nip46ConnectionsStore', // inert since Remote Login's removal (ADR 0035); never loaded
]);

function storeFiles(): string[] {
  const found: string[] = [];
  for (const [scope, rel] of Object.entries(STORE_DIRS)) {
    for (const file of readdirSync(join(APP_ROOT, rel))) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue;
      if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
      const source = readFileSync(join(APP_ROOT, rel, file), 'utf8');
      // Module-level zustand hook: plain `create<...>(`/`create()(`, or a
      // module-level singleton built from the legProgress store factory.
      if (!/=\s*create(?:LegProgressStore)?[<(]/.test(source)) continue;
      found.push(`${scope}/${file.replace(/\.tsx?$/, '')}`);
    }
  }
  return found.sort();
}

describe('stores loaded at start', () => {
  it('loads the registration module as a side-effect import of AppRoot', () => {
    const source = readFileSync(join(APP_ROOT, 'runtime/AppRoot.tsx'), 'utf8');
    expect(source).toMatch(/^import '\.\/registerStartupStores';$/m);
  });

  it('registers every zustand store file (or lists it as an explicit exclusion)', () => {
    const keys = manifestKeys();
    expect(keys.size).toBeGreaterThan(30); // parse sanity: the regex found the literal
    const missing = storeFiles().filter((key) => !EXCLUDED.has(key) && !keys.has(key));
    expect(missing).toEqual([]);
  });

  it('has no stale manifest entries pointing at deleted stores', () => {
    const present = new Set(storeFiles());
    const stale = Array.from(manifestKeys()).filter((key) => !present.has(key));
    expect(stale).toEqual([]);
  });

  it('keeps every reviewed helper, factory, or sensitive store exclusion out', () => {
    const keys = manifestKeys();
    for (const key of EXCLUDED) expect(keys.has(key)).toBe(false);
  });
});
