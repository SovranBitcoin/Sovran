import { useWarmNip05Profiles } from '@/shared/hooks/useWarmNip05Profiles';
import { CocoManager } from '@/shared/lib/cashu/manager';
import { NEARBY_PAYMENT_PREFIX, nearbyPayments } from '../lib/nearbyPayments';
import { isNearbyRadioHeld, setNearbyRadioSession, subscribeNearbyRadio } from '../lib/nearbyRadio';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useBalanceContext, useMints } from '@cashu/coco-react';
import { isTestnutUnit } from 'wallet';
import { useStandingPaymentRequest } from 'wallet/react';
import {
  startBLE,
  stopBLE,
  getBLEPeers,
  addBLEStateListener,
  addPublicBLEMeshListener,
  addBLEPeerListener,
  addBLEPrivateMessageListener,
  startBLEPrivateChat,
  sendBLEPrivateMessage,
  isPublicBLEMesh,
  type BLEPeer,
} from 'bitchat-module';
import { useBitchatNickname } from '@/features/bitchat/hooks/useBitchatNickname';
import { useBitchatBLEIdentityMaterial } from '@/features/bitchat/hooks/useBitchatBLEIdentityMaterial';
import {
  getBitchatProfileScope,
  useBitchatProfileScope,
} from '@/features/bitchat/lib/profileScope';
import { useBLEPeerDirectory } from '@/features/bitchat/hooks/useBLEPeers';
import {
  areBLEPeerSnapshotsEquivalent,
  filterFreshBLEPeers,
} from '@/features/bitchat/lib/blePeerSnapshots';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';
import { useNostrProfileMetadataMany } from '@/shared/hooks/useNostrProfileMetadata';
import { cashuP2pkPubkeyFromNostrHex, isFixedHex } from '@/shared/lib/protocolIds';
import { amountToNumber } from 'wallet/amount';
import { rankAdvertisedMints } from '@/shared/lib/nutCreq';
import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { useMintStore } from '@/shared/stores/profile/mintStore';
import { standingQuoteIdentityStore } from '@/features/receive/lib/standingQuoteIdentityStore';
import { bitchatLog } from '@/shared/lib/logger';
import {
  CAPABILITY_PREFIX,
  createNearbyCapability,
  nearbyNoiseIdentity,
  verifyNearbyCapability,
  type VerifiedNearbyCapability,
} from '../lib/nearbyCapability';

/**
 * How long Bluetooth outlives the last hold, so moving between two nearby
 * views or a brief `inactive` (control centre, a system dialog) does not
 * restart the mesh. Going to the background ends it at once.
 */
const RELEASE_GRACE_MS = 400;

interface RadioRun {
  request: Parameters<typeof startBLE>[0];
  onStarted: () => void;
}

// The one place that commands native Bluetooth. Stops are issued at once (the
// module drops a stopped account's messages from that moment); a start waits
// until nothing is in flight and then runs only if it is still the one wanted.
const radio = {
  wanted: null as RadioRun | null,
  issued: null as RadioRun | null,
  inFlight: 0,
};

function reportRadio(error: unknown): void {
  bitchatLog.debug('bitchat.discovery.retry', {
    error: error instanceof Error ? error.name : 'unknown',
  });
}

function command(action: Promise<void>): void {
  radio.inFlight += 1;
  void action.catch(reportRadio).finally(() => {
    radio.inFlight -= 1;
    startWanted();
  });
}

function startWanted(): void {
  const next = radio.wanted;
  if (radio.inFlight > 0 || !next || next === radio.issued) return;
  radio.issued = next;
  command(
    startBLE(next.request).then(() => {
      if (radio.wanted === next) next.onStarted();
    })
  );
}

/** Make `next` the desired radio state: a run to start, or null for off. */
function wantRadio(next: RadioRun | null): void {
  radio.wanted = next;
  // A failed start still counts as issued: native may have begun one.
  if (!next && radio.issued) {
    radio.issued = null;
    command(stopBLE());
  }
  startWanted();
}

/**
 * The account's nearby directory. Bluetooth runs only while a view holds the
 * radio (`useNearbyRadio`) and the app is in the foreground; the payment
 * journal is pumped regardless, because it also delivers over Nostr.
 */
export function useNearbyDiscovery(): void {
  const nickname = useBitchatNickname();
  const profileScope = useBitchatProfileScope();
  const identityMaterial = useBitchatBLEIdentityMaterial();
  const { keys } = useNostrKeysContext();
  const { trustedMints } = useMints();
  const { balances } = useBalanceContext();
  const preferredMint = useMintStore((state) => state.selectedMint);
  const isTestnutMint = useIsTestnutMint();
  const testnutAccount = useMintStore((state) => isTestnutUnit(state.activeUnit));
  const mintUrlsKey = useMemo(() => {
    const mints = trustedMints
      .map((m) => m.mintUrl)
      .filter((mintUrl) => isTestnutMint(mintUrl) === testnutAccount);
    const fundedMints = new Set(
      mints.filter((mintUrl) => {
        const sats = balances.byMintAndUnit?.[mintUrl]?.sat;
        return !!sats && amountToNumber(sats.total) > 0;
      })
    );
    return rankAdvertisedMints({ mints, fundedMints, preferredMint }).join(',');
  }, [trustedMints, balances, preferredMint, isTestnutMint, testnutAccount]);

  const identityStore = useMemo(
    () => ({
      ...standingQuoteIdentityStore,
      get: (key: string) => {
        if (getBitchatProfileScope() !== profileScope) throw new Error('Wallet profile changed');
        return standingQuoteIdentityStore.get(key);
      },
      set: (key: string, id: string) => {
        if (getBitchatProfileScope() !== profileScope) throw new Error('Wallet profile changed');
        standingQuoteIdentityStore.set(key, id);
      },
    }),
    [profileScope]
  );
  // Gate the standing nearby payment request until both trusted mints and
  // balances have finished their initial SQLite load (F142). Otherwise the
  // first render ranks mints without balances, creates a request, and 7ms
  // later balances arrive and discard it for a different top-5 mint set.
  const [walletDataReady, setWalletDataReady] = useState(false);
  useEffect(() => {
    setWalletDataReady(false);
    if (!CocoManager.isInitialized()) return;
    let cancelled = false;
    const manager = CocoManager.getInstance();
    void Promise.all([
      manager.mint.getAllTrustedMints().catch(() => []),
      manager.wallet.balances.byMint().catch(() => ({})),
    ]).then(() => {
      if (!cancelled) setWalletDataReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [profileScope]);

  const { request } = useStandingPaymentRequest(
    walletDataReady && identityMaterial && mintUrlsKey
      ? {
          purpose: 'nearby',
          unit: 'sat',
          mints: mintUrlsKey.split(',').slice(0, 5),
          displayMints: mintUrlsKey.split(',').slice(0, 5),
          lockP2pkPubkey: cashuP2pkPubkeyFromNostrHex(identityMaterial.nostrPubkey),
        }
      : null,
    identityStore
  );
  // Withdraw synchronously when the trusted mint set changes; do not advertise
  // an old request during asynchronous regeneration.
  const currentMints = mintUrlsKey.split(',').slice(0, 5);
  const creq =
    request && mintUrlsKey && request.mints.every((mint) => currentMints.includes(mint))
      ? request.encodedRequest
      : null;
  const capabilityInput = useRef({ keys, creq });
  useEffect(() => {
    capabilityInput.current = { keys, creq };
  }, [keys, creq]);
  const peers = useBLEPeerDirectory((state) => state.peers);
  const pubkeys = useMemo(
    () => peers.flatMap((peer) => (peer.nostrPubkeyHex ? [peer.nostrPubkeyHex] : [])).slice(0, 32),
    [peers]
  );
  const { metadata: nearbyMetadata } = useNostrProfileMetadataMany(pubkeys);
  useWarmNip05Profiles(nearbyMetadata);

  useEffect(() => {
    if (!keys || !identityMaterial || !CocoManager.isInitialized()) return;
    const manager = CocoManager.getInstance();
    const payments = nearbyPayments(manager);
    let disposed = false;
    const pump = () => {
      if (!disposed)
        void payments.drain(keys.privateKey, identityMaterial, nickname).catch((error: unknown) =>
          bitchatLog.warn('bitchat.payment.retry', {
            error: error instanceof Error ? error.name : 'unknown',
          })
        );
    };
    const messages = addBLEPrivateMessageListener((event) => {
      if (disposed || event.isOwn || !event.content.startsWith(NEARBY_PAYMENT_PREFIX)) return;
      const peer = useBLEPeerDirectory
        .getState()
        .peers.find((candidate) => candidate.peerID === event.peerID);
      void payments
        .ingest(
          event.content.slice(NEARBY_PAYMENT_PREFIX.length),
          identityMaterial.nostrPubkey,
          peer?.nostrPubkeyHex
        )
        .then(pump)
        .catch(() => undefined);
    });
    const foreground = AppState.addEventListener('change', (state) => {
      if (state === 'active') pump();
    });
    const interval = setInterval(pump, 5_000);
    pump();
    return () => {
      disposed = true;
      messages.remove();
      foreground.remove();
      clearInterval(interval);
    };
  }, [keys, identityMaterial, nickname]);

  useEffect(() => {
    if (!identityMaterial || !profileScope) return;
    // A malformed local Noise key declines nearby discovery instead of
    // throwing out of this effect.
    if (!isFixedHex(identityMaterial.noisePrivateKeyHex, 32)) {
      bitchatLog.warn('bitchat.discovery.identity_unusable');
      return;
    }
    const ourPeerID = nearbyNoiseIdentity(identityMaterial.noisePrivateKeyHex).peerID;
    // Desired state: Bluetooth runs exactly while a view holds the radio and the
    // app is active, on the public mesh exactly while a lease is held. `current`
    // is set while it runs; every run has its own generation, so nothing an
    // earlier run left pending can act for a later one.
    let appState: AppStateStatus = AppState.currentState;
    let generation = 0;
    let current: { joined: boolean; join(publicMesh: boolean): void; stop(): void } | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    const cancelGrace = () => {
      if (grace) clearTimeout(grace);
      grace = null;
    };
    const wanted = () =>
      isNearbyRadioHeld() && appState === 'active' && getBitchatProfileScope() === profileScope;
    const startRun = () => {
      const run = ++generation;
      let started = false;
      let publicMesh = isPublicBLEMesh();
      // Owned by the run: a new native mesh starts from nothing.
      const capabilities = new Map<string, VerifiedNearbyCapability>();
      const sent = new Map<string, { at: number; creq: string | null; fingerprint: string }>();
      const handshakes = new Map<string, number>();
      let peerCursor = 0;
      const live = () => run === generation && wanted();
      const refresh = () => {
        if (!started || !live()) return;
        const now = Date.now();
        const raw = filterFreshBLEPeers(getBLEPeers(), now);
        const next: BLEPeer[] = raw.map((peer) => {
          const cap = capabilities.get(peer.peerID);
          const valid =
            cap && cap.expiresAt > now && cap.fingerprint === peer.authenticatedNoiseFingerprint;
          // Native favorites and announces are self-assertions, not payment identity.
          return {
            ...peer,
            nostrPubkeyHex: valid ? cap.nostrPubkeyHex : undefined,
            creq: valid ? (cap.creq ?? undefined) : undefined,
            walletCapabilityExpiresAt: valid ? cap.expiresAt : undefined,
          };
        });
        if (!areBLEPeerSnapshotsEquivalent(useBLEPeerDirectory.getState().peers, next))
          useBLEPeerDirectory.setState({ peers: next });
        let handshakeBudget = 2;
        // Bound each tick without permanently starving peers beyond the first page.
        const page = [...raw.slice(peerCursor), ...raw.slice(0, peerCursor)].slice(0, 16);
        peerCursor = raw.length ? (peerCursor + page.length) % raw.length : 0;
        for (const peer of page) {
          // Unknown stock clients must never receive wallet control messages.
          if ((publicMesh || isPublicBLEMesh()) && !capabilities.has(peer.peerID)) continue;
          const fingerprint = peer.authenticatedNoiseFingerprint;
          if (!fingerprint) {
            if (
              ourPeerID < peer.peerID &&
              handshakeBudget > 0 &&
              now - (handshakes.get(peer.peerID) ?? 0) > 15_000
            ) {
              handshakes.set(peer.peerID, now);
              handshakeBudget--;
              void startBLEPrivateChat(peer.peerID).catch(reportRadio);
            }
            continue;
          }
          const input = capabilityInput.current;
          if (!input.keys) continue;
          const previous = sent.get(peer.peerID);
          if (
            previous &&
            previous.fingerprint === fingerprint &&
            previous.creq === input.creq &&
            now - previous.at < 30_000
          )
            continue;
          const message = createNearbyCapability(
            input.keys.privateKey,
            identityMaterial.noisePrivateKeyHex,
            input.creq,
            now
          );
          const record = { at: now, creq: input.creq, fingerprint };
          sent.set(peer.peerID, record);
          void sendBLEPrivateMessage({
            peerID: peer.peerID,
            content: message,
            nickname,
            messageID: `cap-${ourPeerID}-${now}`,
          }).catch((error) => {
            if (sent.get(peer.peerID) === record) sent.delete(peer.peerID);
            reportRadio(error);
          });
        }
        // Bound hostile discovery churn as well as work per tick.
        for (const [id, cap] of capabilities)
          if (cap.expiresAt + 120_000 < now) capabilities.delete(id);
        for (const [id, at] of handshakes) if (now - at > 120_000) handshakes.delete(id);
        for (const [id, value] of sent) if (now - value.at > 120_000) sent.delete(id);
      };
      const messages = addBLEPrivateMessageListener((event) => {
        if (!live() || event.isOwn || !event.content.startsWith(CAPABILITY_PREFIX)) return;
        const peer = getBLEPeers().find((candidate) => candidate.peerID === event.peerID);
        const cap = verifyNearbyCapability(event.content, peer?.authenticatedNoiseFingerprint);
        if (
          !cap ||
          (capabilities.get(event.peerID)?.issuedAt ?? 0) > cap.issuedAt ||
          (capabilities.size >= 64 && !capabilities.has(event.peerID))
        )
          return;
        capabilities.set(event.peerID, cap);
        refresh();
      });
      const start = () =>
        wantRadio({
          request: {
            nickname: nickname || 'sovran',
            profileScope,
            identityMaterial,
            creq: null,
            publicMesh,
          },
          onStarted: () => {
            // A power-on restart finds the mesh already up and keeps its session.
            if (!started) setNearbyRadioSession({ publicMesh });
            started = true;
            refresh();
          },
        });
      const state = addBLEStateListener((event) => {
        if (event.state === 'poweredOn' && live()) start();
      });
      const updates = addBLEPeerListener(refresh);
      const interval = setInterval(refresh, 3_000);
      current = {
        get joined() {
          return publicMesh;
        },
        // Native restarts the mesh to change its service: peers and cooldowns
        // belong to the old one. Verified capabilities stay, because on the
        // public mesh only a wallet already verified may be sent one.
        join(next) {
          publicMesh = next;
          started = false;
          sent.clear();
          handshakes.clear();
          setNearbyRadioSession(null);
          useBLEPeerDirectory.setState({ peers: [] });
          start();
        },
        stop() {
          current = null;
          cancelGrace();
          generation += 1;
          messages.remove();
          updates.remove();
          state.remove();
          clearInterval(interval);
          setNearbyRadioSession(null);
          useBLEPeerDirectory.setState({ peers: [] });
          wantRadio(null);
        },
      };
      start();
    };
    const settle = () => {
      const wantedNow = wanted();
      if (wantedNow && !current) startRun();
      if (!current) return;
      const publicNow = isPublicBLEMesh();
      if (wantedNow && publicNow === current.joined) {
        cancelGrace();
      } else if (appState === 'background') {
        current.stop();
      } else if (wantedNow && publicNow) {
        cancelGrace();
        current.join(true);
      } else if (!grace) {
        // Leaving the radio, or only the public mesh, waits out the grace period.
        grace = setTimeout(() => {
          grace = null;
          if (wanted()) current?.join(isPublicBLEMesh());
          else current?.stop();
        }, RELEASE_GRACE_MS);
      }
    };
    const holds = subscribeNearbyRadio(settle);
    const leases = addPublicBLEMeshListener(settle);
    const appStates = AppState.addEventListener('change', (next) => {
      appState = next;
      settle();
    });
    settle();
    return () => {
      holds();
      leases.remove();
      appStates.remove();
      current?.stop();
    };
  }, [identityMaterial, nickname, profileScope]);
}
