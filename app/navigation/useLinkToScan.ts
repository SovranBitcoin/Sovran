import { useEffect, useState } from 'react';
import * as Linking from 'expo-linking';

/** The links the wallet scanned since the app started. */
const scanned = new Set<string>();

/** Records that the wallet scanned `url`. */
export function linkScanned(url: string): void {
  scanned.add(url);
}

/**
 * The link for the wallet to scan: the one the app was opened with, then
 * each one opened after it. expo-linking's `useURL` reads the launch link
 * again on every mount, so the wallet an account switch mounts would scan
 * it a second time; here it is handed out only until a wallet has scanned
 * it. A link the phone reports as opened is always handed on, scanned
 * before or not: that is the person opening it.
 */
export function useLinkToScan(): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    void Linking.getInitialURL().then((launch) => {
      // A link opened since this mounted is newer than the launch link.
      if (launch && !scanned.has(launch)) setUrl((opened) => opened ?? launch);
    });
    const subscription = Linking.addEventListener('url', (event) => setUrl(event.url));
    return () => subscription.remove();
  }, []);

  return url;
}
