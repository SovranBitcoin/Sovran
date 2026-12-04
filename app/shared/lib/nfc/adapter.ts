/**
 * NfcIOAdapter — platform implementation for colada NFC flows.
 *
 * Wraps APDU/NDEF primitives into the adapter interface that the payment
 * machine consumes. Session lifetime is owned by `./session.ts`; this file
 * only orchestrates the read/write APDU sequence and delegates acquire and
 * release to the deep module. A read that fails releases the session it
 * acquired. Once a read succeeds the session is the payment machine's: it
 * releases it when the tap ends, and only while no newer read has taken the
 * session over, so a failed write here leaves it alone.
 */

import type { NfcIOAdapter } from 'wallet';

import { NfcError } from './errors';
import { SELECT_NDEF, readBinary, MAX_CHUNK_SIZE } from './constants';
import { sendApdu, getStatusMessage, selectNdefApp } from './apdu';
import { buildTextNdef, decodeNdefText } from './ndef';
import { isNfcSupported, isNfcEnabled } from './status';
import { writeNdefTextRecord } from './write';
import { acquireSession, releaseSession } from './session';
import { nfcLog } from '../logger';

export function nfcErrorFields(error: unknown): Record<string, unknown> {
  return {
    error: error instanceof Error ? error.message : String(error),
    code: error instanceof NfcError ? error.code : undefined,
    statusWord: error instanceof NfcError ? error.statusWord : undefined,
  };
}

export function createNfcAdapter(): NfcIOAdapter {
  return {
    async readPaymentRequest(): Promise<string> {
      nfcLog.info('nfc.adapter.read_start');
      await acquireSession();

      try {
        await selectNdefApp();

        let r = await sendApdu(readBinary(0, 2), 'READ NLEN');
        if (!r.ok) {
          throw new NfcError(
            `Failed reading NLEN (${getStatusMessage(r.sw)})`,
            'READ_NLEN_FAILED',
            r.sw
          );
        }

        if (r.payload.length !== 2)
          throw new NfcError('Invalid NFC length response.', 'INVALID_RESPONSE');
        const nlen = (r.payload[0] << 8) | r.payload[1];
        nfcLog.debug('nfc.adapter.nlen', { nlen });

        if (nlen === 0) {
          throw new NfcError(
            'NDEF file is empty (NLEN=0). No payment request available.',
            'EMPTY_NDEF'
          );
        }

        let ndefBytes: number[] = [];
        if (nlen <= MAX_CHUNK_SIZE) {
          r = await sendApdu(readBinary(2, nlen), 'READ NDEF');
          if (!r.ok) {
            throw new NfcError(
              `Failed reading NDEF content (${getStatusMessage(r.sw)})`,
              'READ_NDEF_FAILED',
              r.sw
            );
          }
          if (r.payload.length !== nlen)
            throw new NfcError('Incomplete NFC content response.', 'INVALID_RESPONSE');
          ndefBytes = r.payload;
        } else {
          nfcLog.debug('nfc.adapter.read_chunked', { nlen });
          let offset = 2;
          let remaining = nlen;
          while (remaining > 0) {
            const chunkSize = Math.min(remaining, MAX_CHUNK_SIZE);
            r = await sendApdu(readBinary(offset, chunkSize), `READ chunk @${offset}`);
            if (!r.ok) {
              throw new NfcError(
                `Failed reading NDEF chunk at offset ${offset}`,
                'READ_NDEF_CHUNK_FAILED',
                r.sw
              );
            }
            if (r.payload.length !== chunkSize)
              throw new NfcError('Incomplete NFC content response.', 'INVALID_RESPONSE');
            ndefBytes.push(...r.payload);
            offset += chunkSize;
            remaining -= chunkSize;
          }
        }

        const text = decodeNdefText(ndefBytes);
        nfcLog.info('nfc.adapter.read_complete', { chars: text.length });

        if (!text || text.length === 0) {
          throw new NfcError(
            'POS terminal returned empty payment request.',
            'EMPTY_PAYMENT_REQUEST'
          );
        }

        return text;
      } catch (e) {
        nfcLog.warn('nfc.adapter.read_failed', nfcErrorFields(e));
        await releaseSession();
        throw e;
      }
    },

    async writeToken(token: string): Promise<void> {
      nfcLog.info('nfc.adapter.write_start', { tokenLength: token.length });

      try {
        // Throws NDEF_TOO_LARGE before any command is sent.
        buildTextNdef(token);
        const r = await sendApdu(SELECT_NDEF, 'SELECT NDEF (write)');
        if (!r.ok) {
          throw new NfcError(
            `NDEF file not accessible for write (${getStatusMessage(r.sw)})`,
            'NDEF_SELECT_FAILED',
            r.sw
          );
        }

        await writeNdefTextRecord(token);
        nfcLog.info('nfc.adapter.write_success', { tokenLength: token.length });
      } catch (e) {
        nfcLog.warn('nfc.adapter.write_failed', {
          tokenLength: token.length,
          ...nfcErrorFields(e),
        });
        throw e;
      }
    },

    releaseSession,

    async isAvailable(): Promise<boolean> {
      const supported = await isNfcSupported();
      if (!supported) {
        nfcLog.debug('nfc.adapter.availability', { supported, enabled: false });
        return false;
      }
      const enabled = await isNfcEnabled();
      nfcLog.debug('nfc.adapter.availability', { supported, enabled });
      return enabled;
    },
  };
}
