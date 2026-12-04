/**
 * The "detected destination" row shown above Recent on the Send screen. colada's
 * `describeDestination` decides what to display (kind, amount, label, icon,
 * action); this renders it and routes the tap to the existing seams — no app-side
 * parsing or new routing.
 *
 * Protocol kinds (invoice / ecash / payment request / lnurlp / onchain / mint /
 * lockKey) render an icon-circle row whose colada-resolved label already carries
 * the amount, and tap → `onExecute` (the same canonical `machine.scan` the Paste
 * button and input submit use). Person kinds (npub / lightning address) resolve
 * the Nostr identity (name + pfp). An npub taps → `onStartContactSend`,
 * mirroring selecting a contact. A lightning address taps → `onExecute` and
 * pays by Lightning only: the key its domain's NIP-05 names dresses the row and
 * is never handed to the contact send, which offers that key ecash by message.
 * A domain lookup must not choose where ecash goes (ADR 0024).
 *
 * `lockKey` — a wallet's raw compressed P2PK receive key — deliberately stays on
 * the protocol side: there is no profile behind it, so hydrating a name or
 * opening a NIP-17 contact send would attribute it to an identity nobody
 * claimed. `machine.scan` takes it straight to amount entry with a required lock.
 */
import { useEffect, useState } from 'react';
import { fetchNip05Pubkey, type DestinationDescriptor, type DestinationIcon } from 'wallet';
import * as nip19 from 'nostr-tools/nip19';

import { useNostrProfileMetadata } from '@/shared/hooks/useNostrProfileMetadata';
import { truncateMiddle } from '@/shared/lib/strings';
import { prefetchNutzapProfile } from '@/shared/lib/nostr/nutzapProfileDiscovery';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { resolveIdentityName } from '@/shared/lib/identity';
import { paymentLog, redactError } from '@/shared/lib/logger';
import { ListRow } from '@/shared/ui/composed/ListRow';
import type { ContactSendTarget } from '@/features/send/lib/startContactSend';

const ROW_ICON = 52;

/**
 * semantic colada icon token → app glyph (all in the Monicon registry).
 * `person` (avatar path) and `unknown` (no row) never actually render.
 */
const ICON: Record<DestinationIcon, string> = {
  lightning: 'mdi:lightning-bolt',
  ecash: 'mdi:cash-multiple',
  paymentRequest: 'mdi:receipt-text-outline',
  onchain: 'mdi:bitcoin',
  person: 'mdi:account-multiple',
  mint: 'mdi:store',
  unknown: 'mdi:help-circle',
};

/** npub → hex pubkey; undefined for anything that doesn't decode as an npub. */
function decodeNpubHex(value: string): string | undefined {
  try {
    const decoded = nip19.decode(value);
    return decoded.type === 'npub' ? (decoded.data as string) : undefined;
  } catch {
    return undefined;
  }
}

interface DetectedActionRowProps {
  descriptor: DestinationDescriptor;
  /** Route protocol kinds through `machine.scan(raw)` (same as input submit). */
  onExecute: () => void;
  /** Route a resolved payable identity through the existing contact-send seam. */
  onStartContactSend: (target: ContactSendTarget) => void;
  /** e2e id prefix; the row's id is `<prefix>-<kind>`. */
  testIDPrefix?: string;
}

export function DetectedActionRow({
  descriptor,
  onExecute,
  onStartContactSend,
  testIDPrefix = 'send-detected',
}: DetectedActionRowProps) {
  const iconColor = useThemeColor('foreground');
  const ref = descriptor.recipient?.ref;
  const isPerson = descriptor.kind === 'person';

  // npub → hex (synchronous). A pubkey-ref (creq P2PK lock) is carried but not
  // hydrated in v1.
  const npubHex = ref?.type === 'npub' ? decodeNpubHex(ref.value) : undefined;

  // lightning address → hex via NIP-05 (async, cancellable; mirrors AmountFlowScreen).
  const [resolvedAddress, setResolvedAddress] = useState<{
    address: string;
    pubkey: string | null;
  } | null>(null);
  const lightningAddress = ref?.type === 'lightningAddress' ? ref.value : undefined;
  useEffect(() => {
    setResolvedAddress(null);
    if (!lightningAddress) return;
    const controller = new AbortController();
    void fetchNip05Pubkey(lightningAddress, { signal: controller.signal })
      .then((pubkey) => {
        if (!controller.signal.aborted) setResolvedAddress({ address: lightningAddress, pubkey });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          paymentLog.debug('send.detected.nip05.failed', { error: redactError(error) });
      });
    return () => controller.abort();
  }, [lightningAddress]);

  const lnaddrHex =
    resolvedAddress?.address === lightningAddress ? resolvedAddress?.pubkey : undefined;
  // Whose name and picture the row shows. Only `npubHex` is ever paid as a contact.
  const personPubkey = npubHex ?? lnaddrHex ?? undefined;
  // Warm the kind:10019 lookup the amount screen's lock option depends on, the
  // moment the identity is known — not when the user reaches the menu and has
  // to watch it say "Checking how they receive ecash…".
  useEffect(() => {
    prefetchNutzapProfile(npubHex);
  }, [npubHex]);
  // Always called (tolerates undefined → no-op for non-person kinds) so hooks
  // stay unconditional.
  const { metadata } = useNostrProfileMetadata(personPubkey);

  const resolvedName = metadata
    ? resolveIdentityName({ pubkey: personPubkey ?? '', nostrProfile: metadata })
    : null;

  if (isPerson) {
    const fallback = ref ? truncateMiddle(ref.value) : '';
    const title = `${descriptor.label} ${resolvedName ?? fallback}`.trim();
    // Once the name resolves, surface the pasted identity on the secondary line
    // (mirrors the contact rows). While unresolved the title already shows it.
    const subtitle = resolvedName && ref ? truncateMiddle(ref.value) : undefined;
    return (
      <ListRow
        avatar={{
          picture: metadata?.picture,
          seed: personPubkey ?? ref?.value,
          name: resolvedName ?? undefined,
          size: ROW_ICON,
        }}
        title={title}
        subtitle={subtitle}
        accessibilityLabel={title}
        testID={`${testIDPrefix}-${descriptor.kind}`}
        onPress={() => {
          if (npubHex) {
            paymentLog.info('send.detected.contact', { kind: descriptor.kind });
            onStartContactSend({
              pubkey: npubHex,
              displayName: resolvedName,
              picture: metadata?.picture ?? null,
              nip05: metadata?.nip05 ?? null,
              lud16: metadata?.lud16 ?? null,
            });
          } else {
            // A pasted address is the destination, paid over Lightning by the
            // generic route whether or not its NIP-05 key resolved.
            onExecute();
          }
        }}
      />
    );
  }

  return (
    <ListRow
      iconCircle={{ icon: ICON[descriptor.icon], color: iconColor, size: ROW_ICON }}
      title={descriptor.label}
      subtitle={truncateMiddle(descriptor.raw)}
      accessibilityLabel={descriptor.label}
      testID={`${testIDPrefix}-${descriptor.kind}`}
      onPress={onExecute}
    />
  );
}
