/**
 * @jest-environment node
 *
 * What a row costs to bind. Only a send can collapse away after a cancel, so
 * only a send row needs the shared values and animated style that drive it.
 */
import type { HistoryEntry } from '@cashu/coco-core';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { Transaction } from '@/features/transactions/components/Transaction';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stub = (name: string) => (props: Record<string, unknown>) => {
  const R = jest.requireActual<typeof import('react')>('react');
  return R.createElement(name, props, props.children as React.ReactNode);
};

// Shared values are plain boxes and the animated style is evaluated on every
// render, so a test drives the animation by re-rendering after each step.
const mockSharedValue = jest.fn();
const mockAnimatedStyle = jest.fn();
jest.mock('react-native-reanimated', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  const View = (props: Record<string, unknown>) =>
    R.createElement('Animated.View', props, props.children as React.ReactNode);
  return {
    __esModule: true,
    default: { View },
    Easing: { linear: 'linear' },
    useSharedValue: (initial: number) => {
      mockSharedValue();
      const box = R.useRef({ value: initial });
      return {
        get: () => box.current.value,
        set: (next: number) => {
          box.current.value = next;
        },
      };
    },
    useAnimatedStyle: (worklet: () => Record<string, unknown>) => {
      mockAnimatedStyle();
      return worklet();
    },
    withTiming: (target: number) => target,
  };
});
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string | readonly string[]) =>
    typeof token === 'string' ? 'c' : token.map(() => 'c'),
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (c: string) => c,
}));
jest.mock('@/shared/lib/date', () => ({ formatDate: () => 'today' }));
jest.mock('@/shared/lib/currency', () => ({
  formatAmount: ({ amount }: { amount: number }) => `$${amount}`,
}));
jest.mock('@/shared/lib/logger', () => {
  const noop = jest.fn();
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  return {
    log: logger,
    cashuLog: logger,
    paymentLog: logger,
    storeLog: logger,
    walletLog: logger,
    redactError: (e: unknown) => e,
    Log: ({ children }: { children: React.ReactNode }) => children,
  };
});
jest.mock('@/shared/lib/nav/transactionDetailRoutes', () => ({
  navigateToTransactionDetail: jest.fn(),
}));
jest.mock('wallet/react', () => ({ useColadaTransactionAnnotation: () => ({}) }));

let mockCollapsing = false;
jest.mock('@/shared/stores/runtime/rollbackStore', () => ({
  COLLAPSE_DURATION_MS: 260,
  useIsCollapsing: () => mockCollapsing,
  useIsReclaiming: () => false,
}));
jest.mock('@/features/transactions/components/TransactionIcon', () => ({
  __esModule: true,
  default: stub('TransactionIcon'),
}));
jest.mock('@/features/transactions/components/SwipeableRow', () => ({
  SwipeableRow: (props: Record<string, unknown>) => props.children,
}));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({
  AmountFormatter: stub('AmountFormatter'),
}));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: stub('Pressable') }));
jest.mock('@/shared/ui/primitives/Text', () => ({ UntranslatedText: stub('Text') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: stub('HStack') }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: stub('VStack') }));
jest.mock('assets/icons', () => ({ __esModule: true, default: stub('Icon') }));

const entry = (fields: Record<string, unknown>) =>
  ({
    id: 'e-1',
    state: 'done',
    amount: 100,
    unit: 'sat',
    createdAt: 1,
    ...fields,
  }) as unknown as HistoryEntry;

function renderRow(historyEntry: HistoryEntry) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<Transaction historyEntry={historyEntry} />);
  });
  return renderer;
}

beforeEach(() => {
  mockCollapsing = false;
  mockSharedValue.mockClear();
  mockAnimatedStyle.mockClear();
});

describe('Transaction row binding', () => {
  it.each(['receive', 'mint', 'melt'])('draws a %s row as one pressable', (type) => {
    const renderer = renderRow(entry({ type }));
    const row = renderer.root.findByType('Pressable' as never);
    expect(row.props.testID).toBe(`transaction-${type}-e-1`);
  });

  it('keeps the collapse machinery on a send row', () => {
    renderRow(entry({ type: 'send', operationId: 'op-1', state: 'pending' }));
    expect(mockSharedValue).toHaveBeenCalledTimes(2);
    expect(mockAnimatedStyle).toHaveBeenCalledTimes(1);
  });

  it.each(['receive', 'mint', 'melt'])(
    'gives a %s row no shared values or animated style',
    (type) => {
      renderRow(entry({ type }));
      expect(mockSharedValue).not.toHaveBeenCalled();
      expect(mockAnimatedStyle).not.toHaveBeenCalled();
    }
  );
});
