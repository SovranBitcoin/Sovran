/**
 * @fileoverview Blossom upload client (BUD-02).
 *
 * Uploads a local file to a Blossom server: hashes the bytes (the content
 * address), signs a `kind:24242` authorization event with the active key,
 * and PUTs the file via `expo-file-system` with the `Authorization: Nostr …`
 * header. Returns the blob descriptor used to build the post's `imeta` tag.
 */
import type { NostrClient } from 'nostr/client';
import * as FileSystem from 'expo-file-system/legacy';
import { base64 } from '@scure/base';
import { ResultAsync, err, ok, type Result } from 'neverthrow';

import { nostrLog } from '@/shared/lib/logger';
import {
  buildBlossomAuthEvent,
  encodeAuthHeader,
  sha256Hex,
} from '@/shared/lib/nostr/media/blossomAuth';
import type { BlobDescriptor } from '@/shared/lib/nostr/media/types';
import { isFixedHex } from '@/shared/lib/protocolIds';

export type BlossomError =
  | { type: 'read-failed' }
  | { type: 'sign-failed' }
  | { type: 'upload-failed'; status?: number }
  | { type: 'bad-response' }
  | { type: 'too-large'; size: number }
  | { type: 'canceled' };

/** Hard ceiling on upload size; photos are re-encoded well under this. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Per-attempt upload timeout. */
const UPLOAD_TIMEOUT_MS = 60_000;
/** Total attempts (1 initial + retries) for transient network failures. */
const MAX_ATTEMPTS = 3;

/**
 * The server's descriptor, or null when it is not one: the hash 64 hex, the
 * link a web address. The hash kept is the server's, not the one computed
 * here: a server that strips photo metadata on upload stores other bytes, and
 * its hash is what the link serves and what a delete on that server names.
 */
function parseDescriptor(body: string): BlobDescriptor | null {
  try {
    const raw = JSON.parse(body) as Record<string, unknown>;
    if (typeof raw.url !== 'string' || !isFixedHex(raw.sha256, 32)) return null;
    const { protocol } = new URL(raw.url);
    if (protocol !== 'https:' && protocol !== 'http:') return null;
    return {
      url: raw.url,
      sha256: raw.sha256.toLowerCase(),
      size: typeof raw.size === 'number' ? raw.size : 0,
      type: typeof raw.type === 'string' ? raw.type : undefined,
      uploaded: typeof raw.uploaded === 'number' ? raw.uploaded : undefined,
    };
  } catch {
    return null;
  }
}

interface UploadOptions {
  client: NostrClient;
  server: string;
  fileUri: string;
  mimeType: string;
  /** Receives upload progress as a 0–1 fraction. */
  onProgress?: (fraction: number) => void;
  /** Aborts the upload (e.g. when the user removes the media block). */
  signal?: AbortSignal;
}

/** Uploads `fileUri` to `server` and returns the blob descriptor. */
export function uploadToBlossom(opts: UploadOptions): ResultAsync<BlobDescriptor, BlossomError> {
  return new ResultAsync(run(opts));
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function run(opts: UploadOptions): Promise<Result<BlobDescriptor, BlossomError>> {
  if (opts.signal?.aborted) return err({ type: 'canceled' });

  // 1. Reject oversized files before reading them into memory. Fail closed: if
  //    we can't read the size, refuse rather than load an unbounded blob.
  try {
    const info = await FileSystem.getInfoAsync(opts.fileUri);
    if (!info.exists || typeof info.size !== 'number') {
      nostrLog.warn('nostr.media.read_failed');
      return err({ type: 'read-failed' });
    }
    if (info.size > MAX_UPLOAD_BYTES) {
      nostrLog.warn('nostr.media.too_large', { size: info.size });
      return err({ type: 'too-large', size: info.size });
    }
  } catch {
    nostrLog.warn('nostr.media.read_failed');
    return err({ type: 'read-failed' });
  }

  // 2. Hash the bytes: the authorization event names what is being sent.
  let sha256: string;
  try {
    const encoded = await FileSystem.readAsStringAsync(opts.fileUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    sha256 = sha256Hex(base64.decode(encoded));
  } catch {
    nostrLog.warn('nostr.media.read_failed');
    return err({ type: 'read-failed' });
  }
  if (opts.signal?.aborted) return err({ type: 'canceled' });

  // 3. Sign the kind:24242 authorization event.
  let authHeader: string;
  try {
    authHeader = await signAuthHeader(opts.client, 'upload', sha256);
  } catch {
    nostrLog.warn('nostr.media.auth_sign_failed');
    return err({ type: 'sign-failed' });
  }

  // 4. PUT the file, retrying transient failures with backoff.
  let last: Result<BlobDescriptor, BlossomError> = err({ type: 'upload-failed' });
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (opts.signal?.aborted) return err({ type: 'canceled' });
    last = await putOnce(opts, authHeader);
    if (last.isOk()) return last;

    const e = last.error;
    // Don't retry cancellation, oversize, client (4xx) responses, or a 2xx
    // answer that is no descriptor: the server took the file.
    if (e.type === 'canceled' || e.type === 'too-large' || e.type === 'bad-response') return last;
    if (e.type === 'upload-failed' && e.status && e.status >= 400 && e.status < 500) return last;
    if (attempt < MAX_ATTEMPTS) await delay(500 * 2 ** (attempt - 1));
  }
  return last;
}

/** Signs a `kind:24242` authorization event and encodes the `Authorization: Nostr …` header. */
async function signAuthHeader(
  client: NostrClient,
  action: 'upload' | 'delete',
  sha256: string
): Promise<string> {
  const unsigned = buildBlossomAuthEvent({
    action,
    sha256,
    createdAtSec: Math.floor(Date.now() / 1000),
  });
  return encodeAuthHeader(JSON.stringify(client.signEvent(unsigned)));
}

/** One PUT attempt: progress callbacks, timeout, and abort all wired to the task. */
async function putOnce(
  opts: UploadOptions,
  authHeader: string
): Promise<Result<BlobDescriptor, BlossomError>> {
  const task = FileSystem.createUploadTask(
    `${opts.server}/upload`,
    opts.fileUri,
    {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { Authorization: authHeader, 'Content-Type': opts.mimeType },
    },
    (data) => {
      if (opts.onProgress && data.totalBytesExpectedToSend > 0) {
        opts.onProgress(data.totalBytesSent / data.totalBytesExpectedToSend);
      }
    }
  );

  const onAbort = (): void => void task.cancelAsync();
  opts.signal?.addEventListener('abort', onAbort);
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const response = await Promise.race([
      task.uploadAsync(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          void task.cancelAsync();
          resolve(undefined);
        }, UPLOAD_TIMEOUT_MS);
      }),
    ]);

    // cancelAsync resolves uploadAsync to null/undefined (abort or timeout).
    if (!response)
      return err(opts.signal?.aborted ? { type: 'canceled' } : { type: 'upload-failed' });
    if (response.status < 200 || response.status >= 300) {
      nostrLog.warn('nostr.media.upload_failed', { status: response.status });
      return err({ type: 'upload-failed', status: response.status });
    }
    const descriptor = parseDescriptor(response.body);
    if (!descriptor) return err({ type: 'bad-response' });
    nostrLog.info('nostr.media.uploaded', { size: descriptor.size });
    return ok(descriptor);
  } catch {
    if (opts.signal?.aborted) return err({ type: 'canceled' });
    nostrLog.warn('nostr.media.upload_failed', {});
    return err({ type: 'upload-failed' });
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
