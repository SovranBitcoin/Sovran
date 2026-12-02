/**
 * @jest-environment node
 */

import TestRenderer, { act } from 'react-test-renderer';

import { DetectedActionRow } from '@/features/send/components/DetectedActionRow';
import type { DestinationDescriptor } from 'wallet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Mutable per-test mock state.
let mockMetadata: Record<string, unknown> | undefined;
let mockIsLoading = false;
let mockNip05Result: string | null | Promise<string | null> = null;
const mockProfileKeys: (string | undefined)[] = [];

jest.mock('@/shared/hooks/useNostrProfileMetadata', () => ({
  useNostrProfileMetadata: (pubkey?: string) => {
    mockProfileKeys.push(pubkey);
    return { metadata: pubkey ? mockMetadata : undefined, isLoading: mockIsLoading };
  },
}));

jest.mock('wallet', () => ({
  fetchNip05Pubkey: async () => mockNip05Result,
}));

jest.mock('nostr-tools/nip19', () => ({
  decode: (v: string) => {
    if (v.startsWith('npub1')) return { type: 'npub', data: 'npubhex' };
    throw new Error('bad bech32');
  },
}));

jest.mock('@/shared/lib/identity', () => ({
  resolveIdentityName: ({ nostrProfile }: { nostrProfile?: { displayName?: string } }) =>
    nostrProfile?.displayName ?? 'Unknown',
}));

jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { info: jest.fn(), debug: jest.fn() },
  redactError: (e: unknown) => e,
}));

jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));

jest.mock('@/shared/ui/composed/ListRow', () => ({
  ListRow: (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement('ListRow', props, typeof props.title === 'string' ? props.title : null);
  },
}));

function findRow(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find((n) => (n.type as string) === 'ListRow');
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const baseDescriptor = (
  over: Partial<DestinationDescriptor> & Pick<DestinationDescriptor, 'kind'>
): DestinationDescriptor => ({
  label: '',
  amount: null,
  icon: 'unknown',
  action: 'none',
  hasAlternatives: false,
  raw: 'RAW',
  ...over,
});

describe('DetectedActionRow', () => {
  beforeEach(() => {
    mockProfileKeys.length = 0;
    mockMetadata = undefined;
    mockIsLoading = false;
    mockNip05Result = null;
  });

  const protocolCases: { name: string; descriptor: DestinationDescriptor }[] = [
    {
      name: 'lightning invoice',
      descriptor: baseDescriptor({
        kind: 'lightningInvoice',
        label: 'Pay 100 sats',
        icon: 'lightning',
        action: 'meltInvoice',
      }),
    },
    {
      name: 'ecash token',
      descriptor: baseDescriptor({
        kind: 'ecash',
        label: 'Redeem 500 sats',
        icon: 'ecash',
        action: 'receiveToken',
      }),
    },
    {
      name: 'payment request',
      descriptor: baseDescriptor({
        kind: 'paymentRequest',
        label: 'Pay 500 sats',
        icon: 'paymentRequest',
        action: 'sendPaymentRequest',
      }),
    },
    {
      name: 'onchain',
      descriptor: baseDescriptor({
        kind: 'onchain',
        label: 'Send onchain',
        icon: 'onchain',
        action: 'meltOnchain',
      }),
    },
  ];

  protocolCases.forEach(({ name, descriptor }) => {
    it(`renders ${name} label and routes the tap through onExecute`, async () => {
      const onExecute = jest.fn();
      const onStartContactSend = jest.fn();
      let renderer: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <DetectedActionRow
            descriptor={descriptor}
            onExecute={onExecute}
            onStartContactSend={onStartContactSend}
          />
        );
      });
      const row = findRow(renderer!);
      expect(row.props.title).toBe(descriptor.label);
      expect(row.props.subtitle).toBe(descriptor.raw); // pasted value on the subline
      expect(row.props.testID).toBe(`send-detected-${descriptor.kind}`);
      await act(async () => {
        row.props.onPress();
      });
      expect(onExecute).toHaveBeenCalledTimes(1);
      expect(onStartContactSend).not.toHaveBeenCalled();
    });
  });

  it('middle-truncates a long pasted value on the subline', async () => {
    const raw = `lnbc2500u1pvjluez${'q'.repeat(60)}fj9srp`;
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'lightningInvoice',
            label: 'Pay 250000 sats',
            icon: 'lightning',
            action: 'meltInvoice',
            raw,
          })}
          onExecute={jest.fn()}
          onStartContactSend={jest.fn()}
        />
      );
    });
    const subtitle = findRow(renderer!).props.subtitle as string;
    expect(subtitle).toContain('…');
    expect(subtitle.startsWith('lnbc2500')).toBe(true);
    expect(subtitle.endsWith('fj9srp')).toBe(true);
    expect(subtitle.length).toBeLessThan(raw.length);
  });

  it('hydrates an npub person to "Pay <name>" and contact-sends with lud16', async () => {
    mockMetadata = { displayName: 'Calle', picture: 'pic', lud16: 'calle@d.com', nip05: null };
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'person',
            label: 'Pay',
            icon: 'person',
            action: 'startContactSend',
            recipient: { ref: { type: 'npub', value: 'npub1xxx' }, pending: true },
          })}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    await flush();
    expect(findRow(renderer!).props.title).toBe('Pay Calle');
    expect(findRow(renderer!).props.subtitle).toBe('npub1xxx'); // pasted identity on the subline
    await act(async () => {
      findRow(renderer!).props.onPress();
    });
    expect(onStartContactSend).toHaveBeenCalledWith({
      pubkey: 'npubhex',
      displayName: 'Calle',
      picture: 'pic',
      nip05: null,
      lud16: 'calle@d.com',
    });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('resolves a lightning address via NIP-05 and pays it when the profile publishes none', async () => {
    mockNip05Result = 'lnhex';
    mockMetadata = { displayName: 'Calle', picture: 'pic', lud16: null, nip05: null };
    const onStartContactSend = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'person',
            label: 'Pay',
            icon: 'person',
            action: 'startContactSend',
            recipient: {
              ref: { type: 'lightningAddress', value: 'calle@domain.com' },
              pending: true,
            },
          })}
          onExecute={jest.fn()}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    await flush();
    expect(findRow(renderer!).props.title).toBe('Pay Calle');
    await act(async () => {
      findRow(renderer!).props.onPress();
    });
    expect(onStartContactSend).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: 'lnhex', lud16: 'calle@domain.com' })
    );
  });

  // The pasted address is the destination the person chose. The profile its
  // NIP-05 resolves to only dresses the row (ADR 0024): an address that
  // profile publishes, such as one left over from an old wallet, must not be
  // paid in its place.
  it('pays the pasted lightning address, not a different one its profile publishes', async () => {
    mockNip05Result = 'alicehex';
    mockMetadata = {
      displayName: 'Alice',
      picture: 'pic',
      lud16: 'bob@b.com',
      nip05: 'alice@a.com',
    };
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'person',
            label: 'Pay',
            icon: 'person',
            action: 'startContactSend',
            recipient: { ref: { type: 'lightningAddress', value: 'alice@a.com' }, pending: true },
          })}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    await flush();
    expect(findRow(renderer!).props.title).toBe('Pay Alice');
    expect(findRow(renderer!).props.subtitle).toBe('alice@a.com');
    await act(async () => {
      findRow(renderer!).props.onPress();
    });
    expect(onStartContactSend).toHaveBeenCalledWith({
      pubkey: 'alicehex',
      displayName: 'Alice',
      picture: 'pic',
      nip05: 'alice@a.com',
      lud16: 'alice@a.com',
    });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('shows the known identifier without a skeleton while a person is unresolved', async () => {
    mockMetadata = undefined;
    mockIsLoading = true;
    const onStartContactSend = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'person',
            label: 'Pay',
            icon: 'person',
            action: 'startContactSend',
            recipient: {
              ref: { type: 'npub', value: 'npub1abcdefghijklmnopqrstuvwxyz' },
              pending: true,
            },
          })}
          onExecute={jest.fn()}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    const row = findRow(renderer!);
    expect(row.props.loading).not.toBe(true);
    expect(row.props.title).toContain('…'); // middle-truncated raw npub
    await act(async () => {
      row.props.onPress();
    });
    expect(onStartContactSend).toHaveBeenCalledTimes(1); // pubkey decoded synchronously
  });

  it('falls back to onExecute when a lightning address has not resolved', async () => {
    mockNip05Result = null; // NIP-05 lookup yields nothing
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'person',
            label: 'Pay',
            icon: 'person',
            action: 'startContactSend',
            recipient: {
              ref: { type: 'lightningAddress', value: 'ghost@nowhere.com' },
              pending: true,
            },
          })}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    await flush();
    await act(async () => {
      findRow(renderer!).props.onPress();
    });
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onStartContactSend).not.toHaveBeenCalled();
  });
  it('never renders a previous address key for a new pasted address', async () => {
    mockNip05Result = 'alice-key';
    const descriptor = (value: string) =>
      baseDescriptor({
        kind: 'person',
        label: 'Pay',
        icon: 'person',
        action: 'startContactSend',
        recipient: { ref: { type: 'lightningAddress', value }, pending: true },
      });
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={descriptor('alice@example.com')}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    expect(mockProfileKeys.at(-1)).toBe('alice-key');
    mockProfileKeys.length = 0;
    mockNip05Result = null;
    await act(async () => {
      renderer.update(
        <DetectedActionRow
          descriptor={descriptor('bob@example.com')}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    expect(mockProfileKeys[0]).toBeUndefined();
    await act(async () => {
      findRow(renderer).props.onPress();
    });
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onStartContactSend).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('does not revive a previous key when returning to an address before another lookup finishes', async () => {
    const row = (value: string) => (
      <DetectedActionRow
        descriptor={baseDescriptor({
          kind: 'person',
          label: 'Pay',
          icon: 'person',
          action: 'startContactSend',
          recipient: { ref: { type: 'lightningAddress', value }, pending: true },
        })}
        onExecute={onExecute}
        onStartContactSend={onStartContactSend}
      />
    );
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    mockNip05Result = 'old-alice-key';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(row('alice@example.com'));
    });
    let finishBob!: (value: string) => void;
    mockNip05Result = new Promise((resolve) => {
      finishBob = resolve;
    });
    await act(async () => renderer.update(row('bob@example.com')));
    let finishAlice!: (value: string) => void;
    mockNip05Result = new Promise((resolve) => {
      finishAlice = resolve;
    });
    await act(async () => renderer.update(row('alice@example.com')));
    await act(async () => {
      findRow(renderer).props.onPress();
    });
    expect(onStartContactSend).not.toHaveBeenCalled();
    expect(onExecute).toHaveBeenCalledTimes(1);
    await act(async () => finishBob('bob-key'));
    expect(mockProfileKeys.at(-1)).toBeUndefined();
    await act(async () => finishAlice('new-alice-key'));
    await act(async () => {
      findRow(renderer).props.onPress();
    });
    expect(onStartContactSend).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: 'new-alice-key' })
    );
    act(() => renderer.unmount());
  });

  // A wallet's P2PK receive key affords one thing: locking ecash to it. It
  // must not borrow the person row — no avatar, no name lookup, no NIP-17
  // contact send to an identity nobody claimed.
  it('routes a scanned P2PK receive key straight through onExecute, never contact send', async () => {
    mockMetadata = { displayName: 'Calle', picture: 'pic', lud16: 'calle@d.com', nip05: null };
    const onExecute = jest.fn();
    const onStartContactSend = jest.fn();
    const key = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <DetectedActionRow
          descriptor={baseDescriptor({
            kind: 'lockKey',
            label: 'Lock ecash to',
            icon: 'ecash',
            action: 'lockEcash',
            raw: key,
            recipient: { ref: { type: 'pubkey', value: key }, pending: false, lockKey: key },
          })}
          onExecute={onExecute}
          onStartContactSend={onStartContactSend}
        />
      );
    });
    await flush();
    const row = findRow(renderer!);
    expect(row.props.title).toBe('Lock ecash to');
    expect(row.props.avatar).toBeUndefined();
    expect(row.props.subtitle).toContain('\u2026');
    await act(async () => {
      row.props.onPress();
    });
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onStartContactSend).not.toHaveBeenCalled();
  });
});
