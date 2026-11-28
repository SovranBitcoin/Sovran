import { Linking, Platform } from 'react-native';
import { requireNativeModule, type EventSubscription } from 'expo-modules-core';
import type {
  BLEDeliveryStatusEvent,
  BLEMessageEvent,
  BLEPeer,
  BLEPeerEvent,
  BLEPrivateMessageEvent,
  BitchatBLEIdentityMaterial,
  NostrMessageEvent,
  NostrPrivateMessageEvent,
} from './types';
import {
  readBLEDeliveryStatus,
  readBLEMessage,
  readBLEPeerUpdate,
  readBLEPrivateMessage,
  readBLEState,
  readNostrMessage,
  readNostrPrivateMessage,
} from './nativeEvents';

type BitChatEventName =
  | 'onBLEMessage'
  | 'onBLEPrivateMessage'
  | 'onBLEDeliveryStatus'
  | 'onBLEPeerUpdate'
  | 'onBLEStateChanged'
  | 'onNostrMessage'
  | 'onNostrPrivateMessage';

interface BitChatNativeModule {
  // BLE
  startBLE(
    nickname: string,
    profileScope: string,
    noisePrivateKeyHex: string,
    signingPrivateKeyHex: string,
    p2pkPubkeyHex: string,
    creq: string | null,
    walletDiscovery: boolean
  ): Promise<void>;
  stopBLE(): Promise<void>;
  sendBLEMessage(content: string): Promise<void>;
  startBLEPrivateChat(peerID: string): Promise<void>;
  sendBLEPrivateMessage(
    peerID: string,
    content: string,
    nickname: string,
    messageID: string
  ): Promise<string>;
  getBLEPeers(): BLEPeer[];
  getBLEState(): string;
  beginBLEBackgroundTask(name: string): Promise<number>;
  endBLEBackgroundTask(handle: number): Promise<void>;
  // Bluetooth helpers — implemented natively on Android only; the JS wrappers
  // below provide the iOS fallbacks.
  requestEnableBluetooth?(): Promise<boolean>;
  openBluetoothSettings?(): Promise<void>;
  // Nostr (native — wraps upstream bitchat's NostrRelayManager + GeoRelayDirectory)
  startNostr(profileScope: string): Promise<void>;
  joinGeohash(hash: string): Promise<void>;
  sendGeohashMessage(content: string, nickname: string): Promise<void>;
  sendGeohashPrivateMessage(recipientNostrPubkeyHex: string, content: string): Promise<void>;
  // Events. A payload is whatever the native side sent: it is `unknown` here
  // and only reaches app code through a reader in `nativeEvents.ts`.
  addListener(eventName: BitChatEventName, listener: (event: unknown) => void): EventSubscription;
  removeListeners(count: number): void;
}

// Native implementations exist for both apple and android
// (expo-module.config.json platforms). Other platforms (web) resolve to
// `null` and every export degrades gracefully.
const NativeModule: BitChatNativeModule | null =
  Platform.OS === 'ios' || Platform.OS === 'android'
    ? requireNativeModule<BitChatNativeModule>('BitChat')
    : null;

class BitChatUnavailableError extends Error {
  constructor() {
    super('BitChat native module is unavailable on this platform');
    this.name = 'BitChatUnavailableError';
  }
}

const NOOP_SUBSCRIPTION: EventSubscription = { remove: () => {} };

/** Subscribe to a native event; a payload its reader turns down is dropped. */
function listen<T>(
  eventName: BitChatEventName,
  read: (raw: unknown) => T | null,
  listener: (event: T) => void
): EventSubscription {
  if (!NativeModule) return NOOP_SUBSCRIPTION;
  return NativeModule.addListener(eventName, (raw) => {
    const event = read(raw);
    if (event !== null) listener(event);
  });
}

function unavailable(): Promise<never> {
  return Promise.reject(new BitChatUnavailableError());
}

// --- BLE Mesh ---

const KEY_HEX_RE = /^[0-9a-f]{64}$/;

function validateBLEIdentityMaterial(
  identityMaterial: BitchatBLEIdentityMaterial | null | undefined
): void {
  if (!identityMaterial) {
    throw new Error('BitChat identity material unavailable');
  }
  if (identityMaterial.version !== 'sovran-bitchat-ble-v1') {
    throw new Error('BitChat identity material has an unsupported version');
  }
  if (!KEY_HEX_RE.test(identityMaterial.nostrPubkey)) {
    throw new Error('BitChat Nostr identity material is invalid');
  }
  if (!KEY_HEX_RE.test(identityMaterial.noisePrivateKeyHex)) {
    throw new Error('BitChat noise identity material is invalid');
  }
  if (!KEY_HEX_RE.test(identityMaterial.signingPrivateKeyHex)) {
    throw new Error('BitChat signing identity material is invalid');
  }
}

/** What a BLE start needs. Named, so a nickname, a scope and a request cannot be swapped. */
interface StartBLERequest {
  nickname: string;
  profileScope: string;
  identityMaterial: BitchatBLEIdentityMaterial;
  /** Our standing NUT-18 payment request; null or absent until mints load. */
  creq?: string | null;
  /** Join the public Bitchat mesh; otherwise only the wallet discovery service. */
  publicMesh: boolean;
}

function startNativeBLE({
  nickname,
  profileScope,
  identityMaterial,
  creq,
  publicMesh,
}: StartBLERequest): Promise<void> {
  try {
    validateBLEIdentityMaterial(identityMaterial);
  } catch (err) {
    return Promise.reject(err);
  }
  return NativeModule
    ? NativeModule.startBLE(
        nickname,
        profileScope,
        identityMaterial.noisePrivateKeyHex,
        identityMaterial.signingPrivateKeyHex,
        // Native favorite identity supports explicit chat interaction only.
        // Payment eligibility is proved by signed capabilities in JS.
        `02${identityMaterial.nostrPubkey}`,
        // Our standing NUT-18 payment request (accepted mints + P2PK lock key),
        // built in JS from the user's trusted mints. null until mints load.
        creq ?? null,
        !publicMesh
      )
    : unavailable();
}

// Serialize ownership changes. A profile teardown cannot stop a newer start.
let lifecycle: Promise<void> = Promise.resolve();
let currentStart: StartBLERequest | null = null;
const publicMeshLeases = new Set<symbol>();
const publicMeshListeners = new Set<() => void>();
function notifyPublicMesh(): void {
  for (const listener of publicMeshListeners) listener();
}
function enqueueLifecycle(action: () => Promise<void>): Promise<void> {
  const next = lifecycle.catch(() => undefined).then(action);
  lifecycle = next;
  return next;
}
export function startBLE(request: StartBLERequest): Promise<void> {
  currentStart = request;
  return enqueueLifecycle(() => startNativeBLE(request));
}
export function stopBLE(): Promise<void> {
  currentStart = null;
  return enqueueLifecycle(() => NativeModule?.stopBLE() ?? Promise.resolve());
}
export function isPublicBLEMesh(): boolean {
  return publicMeshLeases.size > 0;
}
/**
 * Public chat is an explicit lease; ordinary wallet discovery never joins it.
 * A lease starts nothing: the discovery owner restarts the mesh when the need
 * changes (`addPublicBLEMeshListener`).
 */
export function acquirePublicBLEMesh(): () => void {
  const lease = Symbol('public mesh');
  publicMeshLeases.add(lease);
  if (publicMeshLeases.size === 1) notifyPublicMesh();
  return () => {
    if (publicMeshLeases.delete(lease) && publicMeshLeases.size === 0) notifyPublicMesh();
  };
}
/** Tells the discovery owner when the first lease is taken and the last released. */
export function addPublicBLEMeshListener(listener: () => void): { remove(): void } {
  publicMeshListeners.add(listener);
  return { remove: () => void publicMeshListeners.delete(listener) };
}

export function sendBLEMessage(content: string): Promise<void> {
  return NativeModule ? NativeModule.sendBLEMessage(content) : unavailable();
}

/**
 * Prepare a BLE private chat. Triggers the Noise XX handshake if no session
 * exists yet. Safe to call repeatedly — no-op once a session is established.
 */
export function startBLEPrivateChat(peerID: string): Promise<void> {
  return NativeModule ? NativeModule.startBLEPrivateChat(peerID) : unavailable();
}

/**
 * Send a Noise-encrypted 1:1 message over BLE mesh. If no session exists,
 * upstream bitchat queues the message and triggers a handshake automatically.
 * `nickname` is OUR nickname — upstream stamps it into the message for the
 * recipient's display. `messageID` is generated by the caller so the
 * optimistic chat bubble and later `onBLEDeliveryStatus` events
 * (sending / sent / delivered / failed) can be correlated on a single key.
 * Returns the same messageID for ergonomic chaining.
 */
export function sendBLEPrivateMessage({
  peerID,
  content,
  nickname,
  messageID,
}: {
  peerID: string;
  content: string;
  nickname: string;
  messageID: string;
}): Promise<string> {
  return NativeModule
    ? NativeModule.sendBLEPrivateMessage(peerID, content, nickname, messageID)
    : unavailable();
}

export function addBLEPrivateMessageListener(
  listener: (event: BLEPrivateMessageEvent) => void
): EventSubscription {
  return listen('onBLEPrivateMessage', readBLEPrivateMessage, (event) => {
    if (event.profileScope && event.profileScope === currentStart?.profileScope) listener(event);
  });
}

/**
 * Subscribe to delivery-status transitions for outbound BLE DMs. Each event
 * carries the same `messageID` originally passed to `sendBLEPrivateMessage`.
 * Subscribe once at app-level so events aren't lost while the DM screen
 * isn't mounted.
 */
export function addBLEDeliveryStatusListener(
  listener: (event: BLEDeliveryStatusEvent) => void
): EventSubscription {
  return listen('onBLEDeliveryStatus', readBLEDeliveryStatus, listener);
}

export function getBLEPeers(): BLEPeer[] {
  return NativeModule ? NativeModule.getBLEPeers() : [];
}

export function getBLEState(): string {
  return NativeModule ? NativeModule.getBLEState() : 'unavailable';
}

export function addBLEMessageListener(
  listener: (event: BLEMessageEvent) => void
): EventSubscription {
  return listen('onBLEMessage', readBLEMessage, listener);
}

export function addBLEPeerListener(listener: (event: BLEPeerEvent) => void): EventSubscription {
  return listen('onBLEPeerUpdate', readBLEPeerUpdate, listener);
}

export function addBLEStateListener(
  listener: (event: { state: string }) => void
): EventSubscription {
  return listen('onBLEStateChanged', readBLEState, listener);
}

// --- Background execution ---

/**
 * Begin an iOS background-task assertion so a network call (e.g. the Nut
 * Drop auto-redeem mint swap) can finish after a BLE background wake (~30s
 * budget). Returns an opaque handle, or -1 when unavailable (Android — the
 * mesh foreground service already keeps the process alive — or refused by
 * the system). Always pair with `endBLEBackgroundTask` in a `finally`.
 */
export function beginBLEBackgroundTask(name: string): Promise<number> {
  return NativeModule ? NativeModule.beginBLEBackgroundTask(name) : Promise.resolve(-1);
}

export function endBLEBackgroundTask(handle: number): Promise<void> {
  if (!NativeModule || handle < 0) return Promise.resolve();
  return NativeModule.endBLEBackgroundTask(handle);
}

// --- Bluetooth helpers ---

/**
 * Ask the OS to enable Bluetooth. Android shows the system
 * "Allow Sovran to turn on Bluetooth?" dialog (ACTION_REQUEST_ENABLE) and
 * resolves with whether the adapter ended up enabled. iOS has no such
 * affordance — resolves `false` so callers fall back to `openBluetoothSettings`.
 */
export function requestEnableBluetooth(): Promise<boolean> {
  if (NativeModule?.requestEnableBluetooth) {
    return NativeModule.requestEnableBluetooth();
  }
  return Promise.resolve(false);
}

/**
 * Open the closest thing to Bluetooth settings the platform allows:
 * Android jumps straight to the system Bluetooth settings screen; iOS has no
 * public deep link to Bluetooth settings, so it opens the app's settings page
 * (the legal target), where the Bluetooth permission toggle lives.
 */
export function openBluetoothSettings(): Promise<void> {
  if (NativeModule?.openBluetoothSettings) {
    return NativeModule.openBluetoothSettings();
  }
  return Linking.openSettings();
}

// --- Nostr ---

export function startNostr(profileScope: string): Promise<void> {
  return NativeModule ? NativeModule.startNostr(profileScope) : unavailable();
}

export function joinGeohash(hash: string): Promise<void> {
  return NativeModule ? NativeModule.joinGeohash(hash) : unavailable();
}

export function sendGeohashMessage(content: string, nickname: string): Promise<void> {
  return NativeModule ? NativeModule.sendGeohashMessage(content, nickname) : unavailable();
}

/**
 * Send a NIP-17 gift-wrapped DM to another participant in the currently-
 * joined geohash. The recipient is addressed by the Nostr hex pubkey
 * observed on their public geohash messages (`senderPubkey` from
 * `onNostrMessage` events).
 */
export function sendGeohashPrivateMessage(
  recipientNostrPubkeyHex: string,
  content: string
): Promise<void> {
  return NativeModule
    ? NativeModule.sendGeohashPrivateMessage(recipientNostrPubkeyHex, content)
    : unavailable();
}

export function addNostrMessageListener(
  listener: (event: NostrMessageEvent) => void
): EventSubscription {
  return listen('onNostrMessage', readNostrMessage, listener);
}

export function addNostrPrivateMessageListener(
  listener: (event: NostrPrivateMessageEvent) => void
): EventSubscription {
  return listen('onNostrPrivateMessage', readNostrPrivateMessage, listener);
}
