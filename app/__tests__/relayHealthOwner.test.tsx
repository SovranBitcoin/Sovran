/**
 * @jest-environment node
 *
 * The relay status dots read the live client. When the client goes away (an
 * account switch or dispose) they must not keep showing the old account's map.
 */
import { renderHook } from '@testing-library/react-native';

import { useRelayHealth } from '@/shared/hooks/useRelayHealth';

let mockClient: unknown;
jest.mock('@/runtime/nostrClient', () => ({ useNostrClient: () => ({ client: mockClient }) }));

const client = (health: Record<string, string>) => ({
  getRelayHealth: () => health,
  on: () => () => {},
});

it('shows the live client’s relays, and nothing once the client is gone', () => {
  mockClient = client({ 'wss://a.example': 'connected' });
  const { result, rerender } = renderHook(() => useRelayHealth());
  expect(result.current).toEqual({ 'wss://a.example': 'connected' });

  mockClient = undefined;
  rerender({});
  expect(result.current).toEqual({});
});
