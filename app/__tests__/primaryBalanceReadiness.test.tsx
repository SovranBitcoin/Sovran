import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { Amount } from '@cashu/coco-core';

import { PrimaryBalance } from '@/features/wallet/components/PrimaryBalance';

jest.mock('wallet/react', () => jest.requireActual('../../wallet/src/react/useColadaBalance'));
jest.mock('../../wallet/src/react/ColadaProvider', () => ({
  useColadaManager: () => mockManager,
}));
jest.mock('@/features/transactions/components/TransactionsFilterContext', () => ({}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ useGuardedRouter: () => ({}) }));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: () => jest.requireActual('@/shared/lib/brandColors').BITCOIN_ACCENT,
}));
jest.mock('@/shared/lib/cashu/manager', () => ({}));
jest.mock('@/shared/lib/popup', () => ({}));
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: React.PropsWithChildren) => children,
  walletLog: { debug: jest.fn() },
}));
jest.mock('@/shared/stores/global/pricelistStore', () => ({ useBtcPrice: () => 100_000 }));
jest.mock('@/shared/stores/global/mintTestnutStore', () => {
  const isTestnut = () => false;
  return { useIsTestnutMint: () => isTestnut };
});
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({ displayCurrency: 'usd' }),
}));
jest.mock('@/shared/stores/runtime/mockDataStore', () => ({
  useMockDataStore: () => 0,
  getMockFiatBalance: () => null,
}));
jest.mock('@/shared/styles/appStyle', () => ({
  useStylePaint: () => ({ style: { surface: 'glass' }, text: {} }),
}));
jest.mock('@/shared/ui/primitives/Haptics', () => ({}));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: 'Pressable' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'View' }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: 'View' }));
jest.mock('@/shared/ui/composed/CapsuleButton', () => ({ CapsuleButton: 'CapsuleButton' }));
jest.mock('@/features/wallet/components/UnitSwitcherPill', () => ({ UnitSwitcherPill: 'Unit' }));
jest.mock('@/features/wallet/components/FiatCurrencyPill', () => ({ FiatCurrencyPill: 'Fiat' }));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({
  AmountFormatter: ({ amount }: { amount: number }) =>
    jest.requireActual('react').createElement('Text', {}, String(amount)),
}));

const mockManager = {
  wallet: { balances: { byMint: jest.fn() } },
  history: { getPaginatedHistory: async () => [] },
  ops: {
    send: {
      listPrepared: async () => [],
      listInFlight: jest.fn(async (): Promise<object[]> => []),
    },
    receive: { listInFlight: async () => [] },
  },
  on: jest.fn(),
  off: jest.fn(),
};

test('the wallet shows its first amount only after Coco answers for the selected currency', async () => {
  let settle!: (balance: object) => void;
  mockManager.wallet.balances.byMint.mockImplementation(
    () =>
      new Promise((r) => {
        settle = r;
      })
  );
  const view = render(<PrimaryBalance account={{ unit: 'sat' }} />);
  const label = (unit: string) =>
    view.getByTestId(`wallet-balance-toggle-${unit}`).props.accessibilityLabel;
  expect(label('sat')).toBe('Loading balance');
  expect(view.queryByText('0')).toBeNull();
  expect(view.getByTestId('wallet-fiat-pill').props.displayText).toBe('—');
  await act(async () =>
    settle({
      mint: {
        total: Amount.from(21),
        spendable: Amount.from(21),
        reserved: Amount.zero(),
        unit: 'sat',
      },
    })
  );
  expect(view.getByText('21')).toBeTruthy();
  expect(label('sat')).toContain('21');
  view.rerender(<PrimaryBalance account={{ unit: 'usd' }} />);
  expect(label('usd')).toBe('Loading balance');
  expect(view.queryByText('21')).toBeNull();
  await act(async () => settle({}));
  expect(label('usd')).toContain('Balance, 0');
  expect(view.getByText('0')).toBeTruthy();
});

test('a failed first read offers retry and only a successful empty read shows zero', async () => {
  mockManager.wallet.balances.byMint
    .mockRejectedValueOnce(new Error('database busy'))
    .mockResolvedValueOnce({});
  const view = render(<PrimaryBalance account={{ unit: 'sat' }} />);
  await act(async () => {});
  expect(view.queryByText('0')).toBeNull();
  expect(view.getByText('Balance unavailable · Retry')).toBeTruthy();
  await act(async () => fireEvent.press(view.getByLabelText('Balance unavailable')));
  expect(view.getByText('0')).toBeTruthy();
});

test('a failed pending read leaves the balance showing, with a pill that reads it again', async () => {
  mockManager.wallet.balances.byMint.mockResolvedValue({
    mint: {
      total: Amount.from(21),
      spendable: Amount.from(21),
      reserved: Amount.zero(),
      unit: 'sat',
    },
  });
  mockManager.ops.send.listInFlight
    .mockRejectedValueOnce(new Error('database busy'))
    .mockResolvedValueOnce([
      { state: 'pending', amount: Amount.from(5), unit: 'sat', mintUrl: 'mint' },
    ]);
  const view = render(<PrimaryBalance account={{ unit: 'sat' }} />);
  await act(async () => {});
  expect(view.getByText('21')).toBeTruthy();
  const pill = () => view.getByTestId('wallet-pending-pill-sat');
  expect(pill().props.label).toBe('PENDING UNAVAILABLE · RETRY');
  await act(async () => pill().props.onPress());
  expect(pill().props.label).toBe('PENDING: 5 SAT');
});
