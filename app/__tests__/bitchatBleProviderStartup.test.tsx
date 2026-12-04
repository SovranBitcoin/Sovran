import React from 'react';
import { useNearbyDiscovery } from '@/features/nearPay/hooks/useNearbyDiscovery';
import TestRenderer, { act } from 'react-test-renderer';
import {
  startBLE,
  addBLEDeliveryStatusListener,
  addBLEPrivateMessageListener,
} from 'bitchat-module';

import { useBitchatAccountServices } from '@/features/bitchat/hooks/useBitchatAccountServices';

/** The account scope's BitChat services, around its children. */
function BitchatBLEProvider({ children }: { children?: React.ReactNode }) {
  useBitchatAccountServices();
  return <>{children}</>;
}
jest.mock('@/features/nearPay/hooks/useNearbyDiscovery', () => ({ useNearbyDiscovery: jest.fn() }));
jest.mock('@/features/nearPay/lib/nearbyPayments', () => ({
  NEARBY_PAYMENT_PREFIX: 'sovran:payment:1:',
}));

jest.mock('bitchat-module', () => ({
  startBLE: jest.fn(),
  addBLEDeliveryStatusListener: jest.fn(() => ({ remove: jest.fn() })),
  addBLEPrivateMessageListener: jest.fn(() => ({ remove: jest.fn() })),
}));

// The auto-redeem hook pulls in the popup engine, coco manager, and Nostr
// keys context — all out of scope for this startup test (covered by
// nutDropAutoRedeem.test.ts).
jest.mock('@/features/nearPay/hooks/useNutDropAutoRedeem', () => ({
  useNutDropAutoRedeem: jest.fn(),
}));

// Which token-only DMs the chat hides is covered by
// bitchatTokenDmQueuedOrShown.test.tsx; its key and queue are out of scope here.
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: null }),
}));
jest.mock('@/features/nearPay/lib/nutDropDm', () => ({ readNutDropDm: () => null }));
const mockAppendIncoming = jest.fn();
const mockApplyDeliveryStatus = jest.fn();

jest.mock('@/features/bitchat/stores/bitchatDmMessages', () => ({
  useBitchatDmMessagesStore: {
    getState: jest.fn(() => ({
      appendIncoming: mockAppendIncoming,
      applyDeliveryStatus: mockApplyDeliveryStatus,
    })),
  },
}));

jest.mock('@/shared/lib/logger', () => ({
  bitchatLog: {
    info: jest.fn(),
    error: jest.fn(),
  },
  initLog: jest.fn(),
  useInitMount: jest.fn(),
}));

describe('BitchatBLEProvider startup', () => {
  it('mounts the account discovery owner and DM listeners', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;

    await act(async () => {
      renderer = TestRenderer.create(
        <BitchatBLEProvider>
          <></>
        </BitchatBLEProvider>
      );
    });

    expect(useNearbyDiscovery).toHaveBeenCalledTimes(1);
    expect(startBLE).not.toHaveBeenCalled();
    expect(addBLEPrivateMessageListener).toHaveBeenCalledTimes(1);
    expect(addBLEDeliveryStatusListener).toHaveBeenCalledTimes(1);

    renderer?.unmount();
  });
});
