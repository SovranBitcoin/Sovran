import { defineStore as create } from '@/shared/lib/persist/defineStore';
import type { BLEPeer } from 'bitchat-module';

/** Filled by the account's discovery owner while a view holds the nearby radio. */
export const useBLEPeerDirectory = create<{
  peers: BLEPeer[];
  /** The native mesh that is up, a new object for every restart, or null. */
  session: { readonly publicMesh: boolean } | null;
  /** Native refused the last start; the owner is trying again. */
  startFailed: boolean;
}>({
  name: 'useBLEPeerDirectory',
  scope: 'session',
})(() => ({ peers: [], session: null, startFailed: false }));
export function useBLEPeers() {
  const peers = useBLEPeerDirectory((state) => state.peers);
  return { peers, connectedCount: peers.filter((peer) => peer.isConnected).length };
}
