/** The saved NIP-11 document's tolerant schema (verbatim buzz.cashu.space doc). */
import { RelayInformationSchema } from '@/shared/lib/nostr/nip11';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { useRelayMetadataStore } from '@/shared/stores/global/relayMetadataStore';

// Verbatim wss://buzz.cashu.space NIP-11 document (icon data-URI shortened —
// the real one is a 2.7KB base64 PNG; the scheme is what the schema sees).
const BUZZ_NIP11 = {
  name: 'Buzz Relay',
  description: 'Buzz — private team communication relay',
  icon: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
  pubkey: null,
  contact: null,
  supported_nips: [1, 2, 10, 11, 16, 17, 23, 25, 29, 33, 38, 42, 50, 56],
  supported_extensions: ['nip-er', 'nip-pl'],
  software: 'https://github.com/block/buzz',
  version: '0.2.0',
  limitation: {
    max_message_length: 524288,
    max_subscriptions: 1024,
    max_filters: 10,
    max_limit: 10000,
    max_subid_length: 256,
    min_pow_difficulty: null,
    auth_required: true,
    payment_required: false,
    restricted_writes: true,
    due_delivery_mode: 'push',
  },
  self: '6bfbb0787eb73384085d86b920096fcfa970770f9478340b2760f74de6371c38',
};

describe('RelayInformationSchema', () => {
  it('parses the buzz document, preserving policy fields and explicit nulls', () => {
    const parsed = RelayInformationSchema.parse(BUZZ_NIP11);
    expect(parsed.name).toBe('Buzz Relay');
    expect(parsed.pubkey).toBeNull();
    expect(parsed.software).toBe('https://github.com/block/buzz');
    expect(parsed.supported_extensions).toEqual(['nip-er', 'nip-pl']);
    expect(parsed.limitation?.auth_required).toBe(true);
    expect(parsed.limitation?.restricted_writes).toBe(true);
    expect(parsed.limitation?.payment_required).toBe(false);
    expect(parsed.limitation?.max_message_length).toBe(524288);
  });

  it('drops a malformed field without rejecting the document', () => {
    const parsed = RelayInformationSchema.parse({ ...BUZZ_NIP11, supported_nips: 'nope' });
    expect(parsed.supported_nips).toBeUndefined();
    expect(parsed.name).toBe('Buzz Relay');
  });
});

it('keeps a saved document through the store schema', () => {
  const entry = persistRegistry.find((store) => store.name === 'relay-metadata-store')!;
  const saved = { byRelayUrl: { 'wss://buzz.cashu.space': { info: BUZZ_NIP11, fetchedAt: 1 } } };
  expect(entry.schema.parse(saved)).toMatchObject(saved);
  expect(useRelayMetadataStore.getState()).toEqual({ byRelayUrl: {} });
});
