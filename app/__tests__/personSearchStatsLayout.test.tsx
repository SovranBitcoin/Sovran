/** @jest-environment node */
import type { PropsWithChildren } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { PersonSearchStats, STAT_ICONS, type RowStat } from '@/shared/ui/composed/RowStatsAccent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockFontScale = 1;
jest.mock('react-native-web/dist/exports/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ fontScale: mockFontScale }),
}));
// The Jest preset compiles `react-native` to react-native-web, whose View rewrites
// `className`. A string host shows the classes the line is laid out with.
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'mock-theme-color' }));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: (props: PropsWithChildren<Record<string, unknown>>) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement('text', props, props.children),
}));
jest.mock('@/assets/icons', () => ({
  __esModule: true,
  default: (props: { name: string }) =>
    jest.requireActual<typeof import('react')>('react').createElement('icon', props),
}));
jest.mock('@/shared/ui/composed/Nip05Identity', () => ({
  Nip05Identity: 'nip05',
  Nip05Status: 'nip05',
}));

type Json = TestRenderer.ReactTestRendererJSON;

const SHIELD: RowStat = { icon: STAT_ICONS.reputation, value: '12', color: 'blue' };
const FOLLOWERS: RowStat = { icon: STAT_ICONS.followers, value: '1.2k', color: 'blue' };
const NIP05 = { handle: 'alice@example.com', pubkey: 'a'.repeat(64) };

function line(stats: RowStat[], nip05: typeof NIP05 | null = NIP05): Json {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <PersonSearchStats stats={stats} nip05={nip05 ?? undefined} loading={false} />
    );
  });
  const tree = renderer.toJSON() as Json;
  // At large text the domain has its own line and the stats line is the last child.
  return mockFontScale >= 1.35 ? ((tree.children ?? []).at(-1) as Json) : tree;
}

/** What each item on the line holds: the domain, or the icon of a stat. */
const items = (node: Json) =>
  ((node.children ?? []) as Json[]).map((child) => {
    const text = JSON.stringify(child);
    return text.includes('"nip05"')
      ? 'domain'
      : (Object.values(STAT_ICONS).find((icon) => text.includes(icon)) ?? 'empty');
  });
const classes = (node: Json) =>
  ((node.children ?? []) as Json[]).map((child) => String(child.props.className ?? ''));

beforeEach(() => {
  mockFontScale = 1;
});

describe('a person’s stats line', () => {
  it('reads left to right: the domain, the shield, then followers', () => {
    expect(items(line([FOLLOWERS, SHIELD]))).toEqual([
      'domain',
      STAT_ICONS.reputation,
      STAT_ICONS.followers,
    ]);
  });

  it('packs its items from the left with one gap, instead of spreading them over the row', () => {
    const node = line([SHIELD, FOLLOWERS]);
    expect(String(node.props.className)).toContain('gap-3');
    for (const className of classes(node)) {
      expect(className).not.toMatch(/\bflex-1\b|\bw-1\/5\b/);
    }
  });

  it('lets a long domain give way, never the numbers', () => {
    const [domain, ...stats] = classes(line([SHIELD, FOLLOWERS]));
    expect(domain).toMatch(/\bshrink\b/);
    expect(domain).toMatch(/\bmin-w-0\b/);
    for (const stat of stats) expect(stat).toMatch(/\bshrink-0\b/);
  });

  it('leaves no empty slot for a stat the person does not have', () => {
    expect(items(line([FOLLOWERS]))).toEqual(['domain', STAT_ICONS.followers]);
    expect(items(line([SHIELD], null))).toEqual([STAT_ICONS.reputation]);
  });

  it('packs the stats the same way when large text gives the domain its own line', () => {
    mockFontScale = 1.4;
    const node = line([SHIELD, FOLLOWERS]);
    expect(items(node)).toEqual([STAT_ICONS.reputation, STAT_ICONS.followers]);
    for (const className of classes(node)) expect(className).not.toMatch(/\bflex-1\b/);
  });
});
