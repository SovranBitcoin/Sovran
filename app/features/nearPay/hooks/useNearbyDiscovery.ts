import { useWarmNip05Profiles } from '@/shared/hooks/useWarmNip05Profiles';
import { CocoManager } from '@/shared/lib/cashu/manager';
import { NEARBY_PAYMENT_PREFIX, nearbyPayments } from '../lib/nearbyPayments';
import {
  isNearbyRadioHeld,
  isPublicMeshHeld,
  provideWalletCheck,
  subscribeNearbyRadio,
} from '../lib/nearbyRadio';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useBalanceContext, useMints } from '@cashu/coco-react';
import { isTestnutUnit } from 'wallet';
import { useStandingPaymentRequest } from 'wallet/react';
import {
  startBLE,
  stopBLE,
  BLEDeadlineError,
  getBLEPeers,
  addBLEStateListener,
  addBLEPeerListener,
  addBLEPrivateMessageListener,
  startBLEPrivateChat,
  sendBLEPrivateMessage,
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
 * How long Bluetooth outlives the last hold, so moving between two nearby views or a
 * brief `inactive` does not restart the mesh. Going to the background ends it at once.
 */
const RELEASE_GRACE_MS = 400;
/** The wait before a failed start or stop is tried again: 1, 2, 4, then every 10 s. */
const retryMs = (failures: number) => (failures < 3 ? 1_000 * 2 ** failures : 10_000);
/** Failed stops tried again like that; then every minute, in the foreground only. */
const STOP_RETRIES = 8;

// The one place that commands native Bluetooth. A start is issued only when
// nothing is in flight, so it follows from the holds of that moment; a stop is
// issued at once (the module drops a stopped account's messages from then on).
// All of it outlives the mounted owner: a wallet that closed still owes a stop.
const radio = {
  inFlight: 0,
  /** What native may be running: set as a start is issued, cleared only by a stop that succeeded. */
  mesh: null as { publicMesh: boolean; published: boolean } | null,
  /** A public start is with native, which cannot call it off. */
  joiningPublic: false,
  /** The stop that must succeed before anything starts, and how often it has failed. */
  teardown: null as { failures: number; again(): void } | null,
  /** The mounted owner's; run after every command. */
  settle: null as (() => void) | null,
};

function reportRadio(error: unknown): void {
  bitchatLog.debug('bitchat.discovery.retry', {
    error: error instanceof Error ? error.name : 'unknown',
  });
}

function command(action: Promise<void>, onFailed: () => void, onDone?: () => void): void {
  radio.inFlight += 1;
  void action
    .then(onDone, (error: unknown) => {
      reportRadio(error);
      onFailed();
      if (!(error instanceof BLEDeadlineError)) return;
      // Native answered after all, so what it runs now is unknown again.
      void error.landed.then(() => {
        tearDown();
        radio.settle?.();
      }, reportRadio);
    })
    // A callback that threw must not leave the command counted as in flight:
    // nothing would start again before the app is restarted.
    .catch(reportRadio)
    .then(() => {
      radio.inFlight -= 1;
      radio.joiningPublic = false;
      radio.settle?.();
    })
    .catch(reportRadio);
}

/** Stops native, trying until a stop succeeds. Nothing starts before one has. */
function tearDown(): void {
  if (radio.teardown) return radio.teardown.again();
  let pending = false;
  let repeat = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const attempt = () => {
    if (retry) clearTimeout(retry);
    retry = null;
    pending = true;
    repeat = false;
    command(
      stopBLE(),
      () => {
        pending = false;
        teardown.failures += 1;
        const soon = teardown.failures <= STOP_RETRIES;
        if (soon || AppState.currentState !== 'background')
          retry = setTimeout(attempt, soon ? retryMs(teardown.failures - 1) : 60_000);
      },
      () => {
        pending = false;
        if (repeat) return attempt();
        // Free the radio first, so a listener that cannot be removed does not hold it.
        radio.teardown = null;
        radio.mesh = null;
        holds();
        appStates.remove();
      }
    );
  };
  // The stop in flight may have run before what asks for another.
  const again = () => (pending ? void (repeat = true) : attempt());
  const teardown = { failures: 0, again };
  const changed = () => {
    // A finished stop whose listeners could not be removed has nothing to stop.
    if (pending || radio.teardown !== teardown) return;
    teardown.failures = 0;
    attempt();
  };
  const holds = subscribeNearbyRadio(changed);
  const appStates = AppState.addEventListener('change', changed);
  radio.teardown = teardown;
  attempt();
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
        .catch((error: unknown) =>
          // Not taken in: not ours, not for a request or mint we know, or no room.
          bitchatLog.warn('bitchat.payment.ingest_failed', {
            error: error instanceof Error ? error.name : 'unknown',
          })
        );
    });
    const foreground = AppState.addEventListener('change', (state) => {
      if (state === 'active') pump();
    });
    const interval = setInterval(pump, 5_000);
    // Coco waits for its listeners, so these only start the attempt.
    const attempt = ({ operationId }: { operationId: string }) =>
      void payments.sendSettled(operationId, keys.privateKey, nickname).catch(reportRadio);
    const sends = [manager.on('send:pending', attempt), manager.on('send:rolled-back', attempt)];
    pump();
    return () => {
      disposed = true;
      messages.remove();
      foreground.remove();
      clearInterval(interval);
      for (const off of sends) off();
      payments.release();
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
    // Desired state: Bluetooth runs exactly while the radio is held and the app is
    // not in the background, on the public mesh exactly while a hold asks for it.
    let appState: AppStateStatus = AppState.currentState;
    // Views let go when `inactive`; a payment's first delivery does not (ADR 0023).
    const awake = () => appState === 'active' || appState === 'inactive';
    const wanted = () =>
      isNearbyRadioHeld() && awake() && getBitchatProfileScope() === profileScope;
    /** Bluetooth powered on, so native is asked to start again. */
    let startAgain = false;
    /** Ends what runs alongside the mesh: its listeners and the poll. */
    let closeRun: (() => void) | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const cancelGrace = () => {
      if (grace) clearTimeout(grace);
      grace = null;
    };
    const cancelRetry = () => {
      if (retry) clearTimeout(retry);
      retry = null;
    };

    // Everything learned from one mesh. It proves nothing about a device on another.
    const capabilities = new Map<string, VerifiedNearbyCapability>();
    const sent = new Map<string, { at: number; creq: string | null; fingerprint: string }>();
    const handshakes = new Map<string, number>();
    let peerCursor = 0;
    const forgetMesh = (failed?: { startFailed: boolean }) => {
      if (radio.mesh) radio.mesh.published = false;
      capabilities.clear();
      sent.clear();
      handshakes.clear();
      peerCursor = 0;
      useBLEPeerDirectory.setState({ peers: [], session: null, ...failed });
    };
    /** The capability that makes this device, as authenticated now, a verified wallet. */
    const verifiedWallet = (peer: BLEPeer, now: number) => {
      const cap = capabilities.get(peer.peerID);
      return cap && cap.expiresAt > now && cap.fingerprint === peer.authenticatedNoiseFingerprint
        ? cap
        : null;
    };
    const usable = () => wanted() && !!radio.mesh?.published;
    const refresh = () => {
      if (!usable()) return;
      const now = Date.now();
      const raw = filterFreshBLEPeers(getBLEPeers(), now);
      const next: BLEPeer[] = raw.map((peer) => {
        const cap = verifiedWallet(peer, now);
        // Native favorites and announces are self-assertions, not payment identity.
        return {
          ...peer,
          nostrPubkeyHex: cap?.nostrPubkeyHex,
          creq: cap?.creq ?? undefined,
          walletCapabilityExpiresAt: cap?.expiresAt,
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
        if (radio.mesh?.publicMesh && !verifiedWallet(peer, now)) continue;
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
    const openRun = () => {
      const messages = addBLEPrivateMessageListener((event) => {
        if (!usable() || event.isOwn || !event.content.startsWith(CAPABILITY_PREFIX)) return;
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
      const state = addBLEStateListener((event) => {
        if (event.state !== 'poweredOn' || !wanted()) return;
        startAgain = true;
        cancelRetry();
        settle();
      });
      const updates = addBLEPeerListener(refresh);
      const interval = setInterval(refresh, 3_000);
      closeRun = () => {
        closeRun = null;
        for (const listener of [messages, updates, state]) listener.remove();
        clearInterval(interval);
      };
    };
    const stop = () => {
      cancelGrace();
      cancelRetry();
      closeRun?.();
      startAgain = false;
      failures = 0;
      forgetMesh({ startFailed: false });
      if (radio.mesh && !radio.teardown) tearDown();
    };
    const start = (publicMesh: boolean) => {
      startAgain = false;
      // A power-on restart finds the mesh already up and keeps its session.
      const issued = { publicMesh, published: radio.mesh?.published ?? false };
      radio.mesh = issued;
      command(
        startBLE({
          nickname: nickname || 'sovran',
          profileScope,
          identityMaterial,
          creq: null,
          publicMesh: () =>
            (radio.joiningPublic = issued.publicMesh = wanted() && isPublicMeshHeld()),
        }),
        () => {
          // Not running, whatever a failed start or the mesh before it left up.
          if (radio.teardown) return;
          forgetMesh({ startFailed: true });
          tearDown();
          retry = setTimeout(() => {
            cancelRetry();
            settle();
          }, retryMs(failures));
          failures += 1;
        }
      );
    };
    const settle = () => {
      // Nobody wants the public mesh that is coming up: stop it as soon as it is.
      if (radio.joiningPublic && !radio.teardown && !isPublicMeshHeld()) stop();
      if (!wanted()) {
        cancelRetry();
        // Only leaving the radio altogether waits; nothing is started meanwhile.
        if (!closeRun) return;
        if (appState === 'background') stop();
        else if (!grace) grace = setTimeout(stop, RELEASE_GRACE_MS);
        return;
      }
      cancelGrace();
      if (!closeRun) openRun();
      const publicMesh = isPublicMeshHeld();
      // Native restarts the mesh to change its service.
      if (radio.mesh && (radio.teardown || radio.mesh.publicMesh !== publicMesh)) forgetMesh();
      if (radio.teardown?.failures) useBLEPeerDirectory.setState({ startFailed: true });
      if (radio.inFlight > 0 || radio.teardown || retry) return;
      if (startAgain || radio.mesh?.publicMesh !== publicMesh) {
        start(publicMesh);
      } else if (!radio.mesh.published) {
        radio.mesh.published = true;
        failures = 0;
        useBLEPeerDirectory.setState({ session: { publicMesh }, startFailed: false });
        refresh();
      }
    };
    radio.settle = settle;
    provideWalletCheck((peerID, nostrPubkeyHex) => {
      if (!usable() || radio.mesh?.publicMesh) return false;
      const now = Date.now();
      const peer = filterFreshBLEPeers(getBLEPeers(), now).find((one) => one.peerID === peerID);
      return !!peer && verifiedWallet(peer, now)?.nostrPubkeyHex === nostrPubkeyHex;
    });
    const holds = subscribeNearbyRadio(settle);
    const appStates = AppState.addEventListener('change', (next) => {
      appState = next;
      settle();
    });
    settle();
    return () => {
      radio.settle = null;
      holds();
      appStates.remove();
      stop();
    };
  }, [identityMaterial, nickname, profileScope]);
}
