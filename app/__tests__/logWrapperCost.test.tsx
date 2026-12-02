/** @jest-environment node */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import TestRenderer, { act } from 'react-test-renderer';

import { CapabilityProvider } from '@/shared/ui/capability';
import { defineVariants } from '@/shared/ui/capability/defineVariants';
import { detectCapabilities } from '@/shared/ui/capability/detect';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: () => false,
}));

function Flat({ label }: { label: string }) {
  return <>{label}</>;
}

describe('defineVariants', () => {
  it('draws the picked variant with the caller’s props', () => {
    const Variants = defineVariants<{ label: string }>('Probe', { flat: Flat });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <CapabilityProvider value={detectCapabilities({ mockNoGlass: true })}>
          <Variants label="hi" />
        </CapabilityProvider>
      );
    });
    expect(renderer.toJSON()).toBe('hi');
    expect(renderer.root.findByType(Flat).props).toEqual({ label: 'hi' });
  });

  it('is one component over the picked variant', () => {
    const Variants = defineVariants<{ label: string }>('Probe', { flat: Flat });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <CapabilityProvider value={detectCapabilities({ mockNoGlass: true })}>
          <Variants label="hi" />
        </CapabilityProvider>
      );
    });
    const names = renderer.root
      .findAll((node) => typeof node.type === 'function')
      .map((node) => {
        const type = node.type as { displayName?: string; name: string };
        return type.displayName ?? type.name;
      });
    expect(names).toEqual(['CapabilityProvider', 'Variants(Probe)', 'Flat']);
  });
});

/**
 * `<Log name="X">` draws nothing but a fragment unless the name ends in `Screen` or a
 * `style` is given, so on a component rendered many times per screen it is a wasted layer.
 */
describe('Log wrappers in shared UI', () => {
  const root = join(__dirname, '..', 'shared');
  const sources = (execSync(`find ${root}/ui ${root}/blocks -name '*.tsx'`) as Buffer)
    .toString()
    .trim()
    .split('\n');

  it('are kept only where they draw a view', () => {
    const wasted = sources.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return [...text.matchAll(/<Log\s+name=("[^"]*"|\{[^}]*\})([^>]*)>/g)]
        .filter(([, name, rest]) => !/Screen"$/.test(name!) && !/\bstyle=/.test(rest!))
        .map(([tag]) => `${file.slice(root.length)}: ${tag}`);
    });
    expect(wasted).toEqual([]);
  });
});
