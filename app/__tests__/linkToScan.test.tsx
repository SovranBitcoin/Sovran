/**
 * @jest-environment node
 *
 * `useLinkToScan` is where the wallet's deep link comes from. The phone gives
 * a link two ways: the one the app was opened with, which can be read again
 * at any time, and an event each time the person opens one after that. A
 * wallet mounted later (an account switch) must not scan the launch link a
 * second time, and must scan a link the person opens again.
 */

import { act, renderHook } from '@testing-library/react-native';

import { linkScanned, useLinkToScan } from '@/navigation/useLinkToScan';

let mockLaunchLink: string | null = null;
const mockListeners = new Set<(event: { url: string }) => void>();
jest.mock('expo-linking', () => ({
  getInitialURL: async () => mockLaunchLink,
  addEventListener: (_type: string, listener: (event: { url: string }) => void) => {
    mockListeners.add(listener);
    return { remove: () => mockListeners.delete(listener) };
  },
}));

/** The wallet as an account mounts it; `scan` is its provider scanning the link it holds. */
async function wallet() {
  const hook = renderHook(() => useLinkToScan());
  await act(async () => {
    await Promise.resolve();
  });
  return {
    link: () => hook.result.current,
    scan: () => linkScanned(hook.result.current!),
    unmount: () => hook.unmount(),
  };
}

const open = (url: string) =>
  act(async () => mockListeners.forEach((listener) => listener({ url })));

beforeEach(() => {
  mockLaunchLink = null;
});

describe('useLinkToScan', () => {
  it('hands the launch link to the wallet, and not to one mounted after it was scanned', async () => {
    mockLaunchLink = 'cashu:launch-token';
    const first = await wallet();
    expect(first.link()).toBe('cashu:launch-token');
    first.scan();
    first.unmount();

    const second = await wallet();
    expect(second.link()).toBeNull();
  });

  it('hands the launch link on again while no wallet has scanned it', async () => {
    // The first wallet went away before it had keys to scan with.
    mockLaunchLink = 'cashu:unscanned-token';
    const first = await wallet();
    first.unmount();

    const second = await wallet();
    expect(second.link()).toBe('cashu:unscanned-token');
  });

  it('hands on a scanned link the person opens again after switching account', async () => {
    const first = await wallet();
    await open('cashu:reopened-token');
    expect(first.link()).toBe('cashu:reopened-token');
    first.scan();
    first.unmount();

    const second = await wallet();
    expect(second.link()).toBeNull();
    await open('cashu:reopened-token');
    expect(second.link()).toBe('cashu:reopened-token');
  });

  it('hands on the launch link itself when the person opens it again', async () => {
    mockLaunchLink = 'cashu:launch-again-token';
    const first = await wallet();
    first.scan();
    first.unmount();

    const second = await wallet();
    await open('cashu:launch-again-token');
    expect(second.link()).toBe('cashu:launch-again-token');
  });

  it('stops listening when the wallet goes away', async () => {
    const only = await wallet();
    only.unmount();
    expect(mockListeners.size).toBe(0);
  });
});
