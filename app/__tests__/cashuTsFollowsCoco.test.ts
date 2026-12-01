/**
 * @jest-environment node
 */

/**
 * cashu-ts is whatever the installed Coco was built against.
 *
 * Coco declares one exact cashu-ts version. Sovran also imports cashu-ts
 * directly, patches it and overrides it for every other package, so the version
 * is written in several places here. If one drifts, Coco and the app run
 * different cashu-ts code over the same proofs. This fails until every place
 * names the version Coco declares: upgrading Coco is the only way to move it.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';

const ROOT = resolve(__dirname, '..', '..');
const CASHU_TS = '@cashu/cashu-ts';
const COCO_CORE = '@cashu/coco-core';
const COCO = [COCO_CORE, '@cashu/coco-react', '@cashu/coco-expo-sqlite'];
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'overrides'] as const;
const EXACT = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

type Manifest = { version?: string; patchedDependencies?: Record<string, string> } & Partial<
  Record<(typeof SECTIONS)[number], Record<string, string>>
>;

interface Pins {
  /** Sovran's own manifests by path; `package.json` is the workspace root. */
  workspaces: Record<string, Manifest>;
  /** Installed manifests by package name. */
  installed: Record<string, Manifest>;
  /** File names in `app/patches`. */
  patchFiles: string[];
}

/** Every `[where, version]` a set of manifests gives for a package. */
const named = (manifests: Record<string, Manifest>, name: string) =>
  Object.entries(manifests).flatMap(([where, manifest]) =>
    SECTIONS.flatMap((section) => {
      const version = manifest[section]?.[name];
      return version === undefined ? [] : [[`${where} ${section}`, version] as const];
    })
  );

/** Each place that disagrees with the cashu-ts version Coco declares. */
function pinDrift({ workspaces, installed, patchFiles }: Pins): string[] {
  const want = installed[COCO_CORE]?.dependencies?.[CASHU_TS] ?? '';
  if (!EXACT.test(want)) return [`${COCO_CORE} declares cashu-ts "${want}", not one version`];
  const root = workspaces['package.json'] ?? {};
  // The root names Coco once, as an override, so every workspace resolves one copy.
  const coco = root.overrides?.[COCO_CORE] ?? 'missing from package.json overrides';
  const drift: string[] = [];
  const expectAll = (found: (readonly [string, string])[], version: string | undefined) => {
    for (const [where, actual] of found) {
      if (actual !== version) drift.push(`${where} is ${actual}, expected ${version}`);
    }
  };

  expectAll(named(workspaces, CASHU_TS), want);
  expectAll(named(installed, CASHU_TS), want);
  expectAll([['installed cashu-ts', installed[CASHU_TS]?.version ?? 'missing']], want);
  // Without the override another package's range installs a second copy.
  expectAll([['package.json overrides', root.overrides?.[CASHU_TS] ?? 'missing']], want);
  expectAll(
    Object.keys(root.patchedDependencies ?? {})
      .filter((key) => key.startsWith(`${CASHU_TS}@`))
      .map((key) => ['package.json patchedDependencies', key.slice(CASHU_TS.length + 1)] as const),
    want
  );
  expectAll(
    patchFiles
      .filter((file) => file.startsWith('@cashu+cashu-ts+'))
      .map((file) => ['app/patches', file] as const),
    `@cashu+cashu-ts+${want}.patch`
  );
  for (const name of COCO) {
    expectAll(named(workspaces, name), coco);
    expectAll([[`installed ${name}`, installed[name]?.version ?? 'missing']], coco);
  }
  return drift;
}

const COCO_NOW = '0.0.0-nightly-1';
const pins = (): Pins => ({
  workspaces: {
    'package.json': {
      overrides: { [CASHU_TS]: '5.0.0-rc.4', [COCO_CORE]: COCO_NOW },
      patchedDependencies: { [`${CASHU_TS}@5.0.0-rc.4`]: 'app/patches/x.patch' },
    },
    'wallet/package.json': {
      dependencies: { [CASHU_TS]: '5.0.0-rc.4' },
      peerDependencies: { [COCO_CORE]: COCO_NOW },
    },
  },
  installed: {
    [CASHU_TS]: { version: '5.0.0-rc.4' },
    [COCO_CORE]: { version: COCO_NOW, dependencies: { [CASHU_TS]: '5.0.0-rc.4' } },
    '@cashu/coco-react': { version: COCO_NOW },
    '@cashu/coco-expo-sqlite': {
      version: COCO_NOW,
      peerDependencies: { [CASHU_TS]: '5.0.0-rc.4' },
    },
  },
  patchFiles: ['@cashu+cashu-ts+5.0.0-rc.4.patch', 'README.md'],
});

describe('the pin check', () => {
  it('accepts a tree where every place names the version Coco declares', () => {
    expect(pinDrift(pins())).toEqual([]);
  });

  it.each<[string, (p: Pins) => void, string]>([
    [
      'a workspace on another cashu-ts',
      (p) => (p.workspaces['wallet/package.json']!.dependencies![CASHU_TS] = '5.0.0-rc.15'),
      'wallet/package.json dependencies is 5.0.0-rc.15, expected 5.0.0-rc.4',
    ],
    [
      'a missing override',
      (p) => delete p.workspaces['package.json']!.overrides![CASHU_TS],
      'package.json overrides is missing, expected 5.0.0-rc.4',
    ],
    [
      'a patch registered for another version',
      (p) => (p.workspaces['package.json']!.patchedDependencies = { [`${CASHU_TS}@4.14.1`]: 'x' }),
      'package.json patchedDependencies is 4.14.1, expected 5.0.0-rc.4',
    ],
    [
      'a patch file for another version',
      (p) => p.patchFiles.push('@cashu+cashu-ts+4.14.1.patch'),
      'app/patches is @cashu+cashu-ts+4.14.1.patch, expected @cashu+cashu-ts+5.0.0-rc.4.patch',
    ],
    [
      'an install that was not refreshed',
      (p) => (p.installed[CASHU_TS]!.version = '5.0.0-rc.3'),
      'installed cashu-ts is 5.0.0-rc.3, expected 5.0.0-rc.4',
    ],
    [
      'a Coco upgrade that moved cashu-ts',
      (p) => (p.installed[COCO_CORE]!.dependencies![CASHU_TS] = '5.0.0-rc.13'),
      'package.json overrides is 5.0.0-rc.4, expected 5.0.0-rc.13',
    ],
    [
      'a Coco sibling left on another version',
      (p) => (p.installed['@cashu/coco-react']!.version = '2.0.0'),
      `installed @cashu/coco-react is 2.0.0, expected ${COCO_NOW}`,
    ],
    [
      'a workspace on another Coco',
      (p) => (p.workspaces['wallet/package.json']!.peerDependencies![COCO_CORE] = '2.0.0'),
      `wallet/package.json peerDependencies is 2.0.0, expected ${COCO_NOW}`,
    ],
  ])('reports %s', (_name, breakIt, message) => {
    const broken = pins();
    breakIt(broken);
    expect(pinDrift(broken)).toContain(message);
  });

  it('refuses a Coco that declares a range, because a range names no version', () => {
    const ranged = pins();
    ranged.installed[COCO_CORE]!.dependencies![CASHU_TS] = '^5.0.0';
    expect(pinDrift(ranged)).toEqual([`${COCO_CORE} declares cashu-ts "^5.0.0", not one version`]);
  });
});

describe('this repository', () => {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Manifest;
  // The workspace hoists dependencies, so look in both places an install may put them.
  const installed = (name: string) =>
    [resolve(ROOT, 'node_modules', name), resolve(ROOT, 'app', 'node_modules', name)]
      .map((dir) => resolve(dir, 'package.json'))
      .find((path) => existsSync(path));

  it('names the cashu-ts version Coco declares, and one Coco version, everywhere', () => {
    const workspaces = ['package.json', 'app/package.json', 'wallet/package.json'];
    const packages = [CASHU_TS, ...COCO].map((name) => [name, installed(name)] as const);
    expect(packages.filter(([, path]) => !path)).toEqual([]);
    expect(
      pinDrift({
        workspaces: Object.fromEntries(workspaces.map((path) => [path, read(resolve(ROOT, path))])),
        installed: Object.fromEntries(packages.map(([name, path]) => [name, read(path!)])),
        patchFiles: readdirSync(resolve(ROOT, 'app', 'patches')),
      })
    ).toEqual([]);
  });
});
