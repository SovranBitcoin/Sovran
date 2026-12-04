/**
 * A failed rebalance step always offers its ways forward, Retry and Skip,
 * whether or not the failure came with words.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { RebalanceChainCard } from '@/features/mint/components/rebalance/RebalanceChainCard';
import { RebalanceStepRow } from '@/features/mint/components/rebalance/RebalanceStepRow';

function mockHost(name: string) {
  const R = jest.requireActual<typeof import('react')>('react');
  return (props: Record<string, unknown>) =>
    R.createElement(name, props, props.children as React.ReactNode);
}

jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: mockHost('Pressable') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: mockHost('HStack') }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: mockHost('VStack') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: mockHost('MintIcon') }));
jest.mock('@/shared/blocks/status', () => ({ LoadingIndicator: mockHost('LoadingIndicator') }));
jest.mock('@/shared/blocks/transfer', () => ({
  TransferCard: mockHost('TransferCard'),
  TransferEntryRow: mockHost('TransferEntryRow'),
  TransferStepChain: mockHost('TransferStepChain'),
  TransferErrorBanner: mockHost('TransferErrorBanner'),
}));
jest.mock('assets/icons', () => mockHost('Icon'));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) =>
    typeof tokens === 'string' ? tokens : tokens.map((token) => token),
}));
jest.mock('@/shared/lib/color', () => ({ withAlpha: (c: string) => c }));
jest.mock('@/shared/lib/logger', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const named: Record<string, unknown> = {
    Log: ({ children }: { children: React.ReactNode }) =>
      R.createElement(R.Fragment, null, children),
  };
  // Every scoped logger is the same quiet one.
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

const A = 'https://a.example';
const MID = 'https://mid.example';
const B = 'https://b.example';

function rendered(element: React.ReactElement) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  const pressables = renderer.root.findAllByType('Pressable' as never);
  const banners = renderer.root.findAllByType('TransferErrorBanner' as never);
  return {
    actions: pressables.map((node) => node.props.accessibilityLabel as string),
    press: (label: string) => {
      const pressable = pressables.find((node) => node.props.accessibilityLabel === label);
      act(() => {
        pressable?.props.onPress();
      });
    },
    banner: banners[0]?.props.message as string | undefined,
  };
}

describe('a middleman chain whose hop failed', () => {
  const hops = [
    { id: 'hop-0', fromMintUrl: A, toMintUrl: MID, amount: 100 },
    { id: 'hop-1', fromMintUrl: MID, toMintUrl: B, amount: 100 },
  ];
  const chain = (errorMessage: string | undefined, isRunning = false) => {
    const onRetry = jest.fn();
    const onSkip = jest.fn();
    const view = rendered(
      <RebalanceChainCard
        group={{ id: 'chain-1', chainId: 'chain-1', items: hops }}
        stepStates={{ 'hop-0': { status: 'done' }, 'hop-1': { status: 'failed', errorMessage } }}
        mintInfoMap={{}}
        unit="sat"
        isRunning={isRunning}
        onRetry={onRetry}
        onSkip={onSkip}
      />
    );
    return { ...view, onRetry, onSkip };
  };

  test('offers Retry and Skip, and says it failed, when the failure came with no words', () => {
    const view = chain(undefined);

    expect(view.actions).toEqual(['Retry', 'Skip']);
    expect(view.banner).toBe('This transfer failed.');
    view.press('Retry');
    view.press('Skip');
    expect(view.onRetry).toHaveBeenCalledWith(hops[1]);
    expect(view.onSkip).toHaveBeenCalledWith(hops[1]);
  });

  test('shows the failure’s own words when it has them', () => {
    const view = chain('No route found.');

    expect(view.actions).toEqual(['Retry', 'Skip']);
    expect(view.banner).toBe('No route found.');
  });

  test('offers neither while the run is going', () => {
    expect(chain(undefined, true).actions).toEqual([]);
  });
});

describe('a single step that failed', () => {
  const row = (errorMessage: string | undefined) =>
    rendered(
      <RebalanceStepRow
        id="step-1"
        fromMintUrl={A}
        toMintUrl={B}
        amount={100}
        unit="sat"
        status="failed"
        errorMessage={errorMessage}
        onRetry={jest.fn()}
        onSkip={jest.fn()}
      />
    );

  test('offers Retry and Skip, and says it failed, when the failure came with no words', () => {
    const view = row(undefined);

    expect(view.actions).toEqual(['Retry', 'Skip']);
    expect(view.banner).toBe('This transfer failed.');
  });

  test('shows the failure’s own words when it has them', () => {
    expect(row('No route found.').banner).toBe('No route found.');
  });
});
