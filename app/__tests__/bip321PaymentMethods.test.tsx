/**
 * @jest-environment node
 *
 * The rails a BIP 321 payment offered, on the transaction row and the detail
 * screen. Both used to group kinds with hand-written lists that missed
 * `bolt12Offer`, and the detail copied raw kind names to the clipboard.
 */
import type { HistoryEntry } from '@cashu/coco-core';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { METHOD_PRESENTATION } from '@/features/send/lib/paymentMethodPresentation';
import { bip321Rails, bip321RailsCopyText } from '@/features/transactions/lib/bip321Methods';
import { transactionLeadDetailItems } from '@/features/transactions/components/detail/TransactionSourceSection';
import { Transaction } from '@/features/transactions/components/Transaction';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stub = (name: string) => (props: Record<string, unknown>) => {
  const R = jest.requireActual<typeof import('react')>('react');
  return R.createElement(name, props, props.children as React.ReactNode);
};

jest.mock('react-native-reanimated', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  const View = (props: Record<string, unknown>) =>
    R.createElement('Animated.View', props, props.children as React.ReactNode);
  return {
    __esModule: true,
    default: { View },
    Easing: { linear: 'linear' },
    useSharedValue: (initial: number) => ({ get: () => initial, set: () => {} }),
    useAnimatedStyle: (worklet: () => Record<string, unknown>) => worklet(),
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
let mockOptionKinds: string[] = [];
jest.mock('wallet/react', () => ({
  useColadaTransactionAnnotation: () => ({
    scan: { method: 'qr', container: 'bip321', optionKinds: mockOptionKinds },
  }),
}));
jest.mock('@/shared/stores/runtime/rollbackStore', () => ({
  COLLAPSE_DURATION_MS: 260,
  useIsCollapsing: () => false,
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

const kinds = Object.keys(METHOD_PRESENTATION) as (keyof typeof METHOD_PRESENTATION)[];
const LIGHTNING = METHOD_PRESENTATION.lightningInvoice.icon;
const ONCHAIN = METHOD_PRESENTATION.onchainAddress.icon;

function icons(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root
    .findAllByType('Icon' as never)
    .map((icon) => ({ name: icon.props.name, size: icon.props.size }));
}

function paymentMethodsRow(optionKinds: string[], usedKind: 'lightning' | 'ecash' | 'onchain') {
  const row = transactionLeadDetailItems({
    source: null,
    bip321: { isBip321: true, optionKinds },
    usedKind,
    createdAt: 'today',
  }).find((item) => item?.title === 'Payment Methods');
  if (!row || !('copyText' in row)) throw new Error('no Payment Methods row');
  return row;
}

describe('BIP 321 payment method rails', () => {
  it.each(kinds)('takes the rail and icon of %s from METHOD_PRESENTATION', (kind) => {
    expect(bip321Rails([kind])).toEqual([
      { label: METHOD_PRESENTATION[kind].label, icon: METHOD_PRESENTATION[kind].icon, used: false },
    ]);
  });

  it('shows one entry per rail, the used rail first', () => {
    expect(
      bip321Rails(['lightningInvoice', 'bolt12Offer', 'onchainAddress', 'ecashToken'], 'onchain')
    ).toEqual([
      { label: 'Onchain', icon: ONCHAIN, used: true },
      { label: 'Lightning', icon: LIGHTNING, used: false },
      { label: 'Cashu', icon: METHOD_PRESENTATION.ecashToken.icon, used: false },
    ]);
  });

  it('skips a saved kind this build does not know', () => {
    expect(bip321Rails(['somethingNew', 'onchainAddress', 'toString'])).toEqual([
      { label: 'Onchain', icon: ONCHAIN, used: false },
    ]);
  });

  it('copies plain rail names', () => {
    expect(bip321RailsCopyText(['lightningInvoice', 'onchainAddress'], 'lightning')).toBe(
      'Lightning, Onchain (used: Lightning)'
    );
    expect(bip321RailsCopyText(['bolt12Offer'], 'ecash')).toBe('Lightning');
  });
});

describe('transaction detail Payment Methods row', () => {
  it('shows the Lightning icon for a BOLT-12 offer', () => {
    const row = paymentMethodsRow(['bolt12Offer', 'onchainAddress'], 'onchain');
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(row.value as React.ReactElement);
    });
    expect(icons(renderer).map((icon) => icon.name)).toEqual([ONCHAIN, LIGHTNING]);
  });

  it('copies rail names, not internal kind names', () => {
    expect(paymentMethodsRow(['lightningInvoice', 'onchainAddress'], 'lightning').copyText).toBe(
      'Lightning, Onchain (used: Lightning)'
    );
  });

  it('has no row when every saved kind is unknown to this build', () => {
    const titles = transactionLeadDetailItems({
      source: null,
      bip321: { isBip321: true, optionKinds: ['somethingNew', 'toString'] },
      usedKind: 'lightning',
      createdAt: 'today',
    }).map((item) => item?.title);
    expect(titles).toEqual([undefined, 'Format', undefined, 'Date']);
  });
});

describe('transaction row method icons', () => {
  it('shows the Lightning icon for a BOLT-12 offer, small', () => {
    mockOptionKinds = ['bolt12Offer'];
    const entry = {
      id: 'e-1',
      type: 'melt',
      state: 'PAID',
      amount: 100,
      unit: 'sat',
      createdAt: 1,
    } as unknown as HistoryEntry;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<Transaction historyEntry={entry} />);
    });
    expect(icons(renderer)).toContainEqual({ name: LIGHTNING, size: 10 });
  });
});
