/**
 * @jest-environment node
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { PaymentRequestScreen } from '@/features/send/screens/PaymentRequestScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockUseScreenActions = jest.fn();

jest.mock('wallet', () => ({
  decodePaymentRequestEntryPhase: (entry: {
    metadata?: { phase?: string };
    operationId?: string;
  }) => ({
    kind: entry.metadata?.phase === 'preview' && !entry.operationId ? 'preview' : 'delivered',
  }),
}));
jest.mock('wallet/react', () => ({
  useScreenActions: (...args: unknown[]) => mockUseScreenActions(...args),
}));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => (
    <>
      {children}
      {footer}
    </>
  ),
}));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({
  VStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@/shared/ui/composed/ButtonHandler', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    ButtonHandler: ({
      buttons,
    }: {
      buttons: { testID: string; text: string; condition?: boolean; onPress: () => void }[];
    }) =>
      ReactActual.createElement(
        ReactActual.Fragment,
        null,
        ...buttons
          .filter((button) => button.condition !== false)
          .map((button) =>
            ReactActual.createElement(
              'MockButton',
              { key: button.testID, testID: button.testID, onPress: button.onPress },
              button.text
            )
          )
      ),
  };
});
jest.mock('@/features/wallet', () => ({ MintSelector: () => null }));
jest.mock('@/features/transactions', () => ({
  entryDetailItems: () => [],
  HistoryEntryHeader: () => null,
  HistoryEntryRefresh: () => null,
  HistoryEntryTimeline: () => null,
  useBip321Info: jest.fn(() => ({ isBip321: false, optionKinds: null })),
  transactionLeadDetailItems: ({
    source,
    bip321,
    usedKind,
    createdAt,
  }: {
    source?: string | null;
    bip321: { isBip321: boolean; optionKinds: string[] | null };
    usedKind: string;
    createdAt: string;
  }) => [
    source ? { title: 'Source', value: source } : null,
    bip321.isBip321 ? { title: 'Format', value: 'BIP 321' } : null,
    bip321.optionKinds ? { title: 'Payment Methods', value: usedKind } : null,
    { title: 'Date', value: createdAt },
  ],
  amountDetailItem: ({ amount, unit }: { amount: unknown; unit: string }) => ({
    title: 'Amount',
    value: `${String(amount)} ${unit}`,
  }),
  mintDetailItem: (mintUrl?: string | null) => (mintUrl ? { title: 'Mint', value: mintUrl } : null),
}));
jest.mock('@/shared/lib/logger', () => ({
  log: { debug: jest.fn(), warn: jest.fn() },
  useLifecycleLogger: jest.fn(),
}));
jest.mock('@/shared/ui/composed/DetailsSection', () => ({ DetailsSection: () => null }));
jest.mock('@/shared/ui/composed/ScreenStates', () => ({
  ScreenErrorState: () => null,
}));
jest.mock('@/shared/hooks/useMintInfo', () => ({ useMintInfo: jest.fn(() => null) }));

function screenActions(entry: Record<string, unknown>) {
  return {
    entry,
    error: null,
    source: 'Clipboard',
    mintUrl: entry.mintUrl,
    actions: {
      confirm: { available: true, loading: false, execute: jest.fn() },
      cancel: { available: true, loading: false, execute: jest.fn() },
      back: { available: true, loading: false, execute: jest.fn() },
    },
  };
}

describe('PaymentRequestScreen actions', () => {
  beforeEach(() => {
    mockUseScreenActions.mockReset();
  });

  it('offers confirmation before the request has been sent', async () => {
    mockUseScreenActions.mockReturnValue(
      screenActions({
        id: 'pr-preview-1',
        type: 'send',
        state: 'prepared',
        amount: 30,
        unit: 'sat',
        mintUrl: 'https://mint.sovran.money',
        createdAt: { datetime: '13 July 2026' },
        metadata: { phase: 'preview' },
      })
    );
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PaymentRequestScreen paymentRequestEntry="encoded-request" onCancel={jest.fn()} />
      );
    });

    const root = renderer!.root;
    expect(root.findByProps({ testID: 'payment-request-confirm' }).children).toEqual(['Confirm']);
    expect(root.findAllByProps({ testID: 'payment-request-close' })).toHaveLength(0);
    act(() => renderer!.unmount());
  });

  it('offers a close action after rollback', async () => {
    mockUseScreenActions.mockReturnValue(
      screenActions({
        id: 'send-operation-1',
        type: 'send',
        state: 'rolledBack',
        operationId: 'send-operation-1',
        amount: 30,
        unit: 'sat',
        mintUrl: 'https://mint.sovran.money',
        createdAt: { datetime: '13 July 2026' },
        metadata: { phase: 'rolledBack' },
      })
    );
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PaymentRequestScreen paymentRequestEntry="encoded-request" onCancel={jest.fn()} />
      );
    });

    expect(renderer!.root.findByProps({ testID: 'payment-request-close' }).children).toEqual([
      'Close',
    ]);
    act(() => renderer!.unmount());
  });
});
