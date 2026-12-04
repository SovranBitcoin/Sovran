/**
 * Blossom upload resilience: size cap, transient-failure retry with backoff,
 * no-retry on 4xx, and abort/cancel. The native file-system, auth signing,
 * and logger are mocked so the control flow can be asserted without
 * touching disk or network.
 */
/* eslint-disable import/first */

jest.mock('expo-file-system/legacy', () => {
  const getInfoAsync = jest.fn(async () => ({ exists: true, size: 1024 }));
  const readAsStringAsync = jest.fn(async () => 'AAAA');
  const createUploadTask = jest.fn();
  return {
    __esModule: true,
    getInfoAsync,
    readAsStringAsync,
    createUploadTask,
    uploadAsync: jest.fn(),
    EncodingType: { Base64: 'base64' },
    FileSystemUploadType: { BINARY_CONTENT: 1 },
    __mocks: { getInfoAsync, readAsStringAsync, createUploadTask },
  };
});

jest.mock('@/shared/lib/nostr/media/blossomAuth', () => ({
  __esModule: true,
  buildBlossomAuthEvent: () => ({ kind: 24242, content: '', created_at: 0, tags: [] }),
  encodeAuthHeader: () => 'Nostr xxx',
  sha256Hex: () => 'd'.repeat(64),
}));

jest.mock('@/shared/lib/logger', () => ({
  __esModule: true,
  nostrLog: { info: jest.fn(), warn: jest.fn() },
}));

import { fakeClient, fakeSigner } from './helpers/fakeNostrClient';

import { uploadToBlossom } from '@/shared/lib/nostr/media/blossomClient';

// The account's client only signs the (mocked) auth event.
const clientStub = fakeClient({ signer: fakeSigner('a'.repeat(64)) });

const { getInfoAsync, createUploadTask } = (
  jest.requireMock('expo-file-system/legacy') as {
    __mocks: { getInfoAsync: jest.Mock; createUploadTask: jest.Mock };
  }
).__mocks;

/** The hash of the file as sent (the mocked `sha256Hex`), and another blob's. */
const SENT = 'd'.repeat(64);
const STORED = 'c'.repeat(64);

const okBody = JSON.stringify({ url: 'https://b/abc.jpg', sha256: SENT, size: 10 });

/** Builds a createUploadTask mock whose uploadAsync returns/throws per the queue. */
function queueUploads(outcomes: { status?: number; body?: string; throw?: boolean }[]) {
  let i = 0;
  createUploadTask.mockImplementation(() => ({
    uploadAsync: async () => {
      const o = outcomes[Math.min(i, outcomes.length - 1)];
      i += 1;
      if (o.throw) throw new Error('network');
      return { status: o.status ?? 200, body: o.body ?? okBody };
    },
    cancelAsync: async () => {},
  }));
}

const baseOpts = () => ({
  client: clientStub,
  server: 'https://b',
  fileUri: 'file:///x.jpg',
  mimeType: 'image/jpeg',
});

beforeEach(() => {
  getInfoAsync.mockReset().mockResolvedValue({ exists: true, size: 1024 });
  createUploadTask.mockReset();
});

describe('uploadToBlossom resilience', () => {
  it('rejects oversized files before uploading', async () => {
    getInfoAsync.mockResolvedValueOnce({ exists: true, size: 100 * 1024 * 1024 });
    const result = await uploadToBlossom(baseOpts());

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toEqual({ type: 'too-large', size: 100 * 1024 * 1024 });
    expect(createUploadTask).not.toHaveBeenCalled();
  });

  it('returns the descriptor on a first-try success', async () => {
    queueUploads([{ status: 200 }]);
    const result = await uploadToBlossom(baseOpts());

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().url).toBe('https://b/abc.jpg');
    expect(createUploadTask).toHaveBeenCalledTimes(1);
  });

  // A server that strips photo metadata on upload (blosstr documents it) stores
  // other bytes: its hash is what the link serves and what a delete there names.
  it('takes an upload the server stored under another hash, and records that hash', async () => {
    queueUploads([
      { body: JSON.stringify({ url: 'https://b/abc.jpg', sha256: STORED, size: 10 }) },
    ]);
    const result = await uploadToBlossom(baseOpts());

    expect(result._unsafeUnwrap().sha256).toBe(STORED);
    expect(createUploadTask).toHaveBeenCalledTimes(1);
  });

  it('records the hash in lower case however the server spells it', async () => {
    queueUploads([
      {
        body: JSON.stringify({ url: 'https://b/abc.jpg', sha256: STORED.toUpperCase(), size: 10 }),
      },
    ]);
    const result = await uploadToBlossom(baseOpts());

    expect(result._unsafeUnwrap().sha256).toBe(STORED);
  });

  // The server answered 2xx, so it took the file: sending it again changes nothing.
  it.each([
    ['a hash that is not 64 hex', { url: 'https://b/abc.jpg', sha256: 'zz' }],
    ['a hash of the wrong length', { url: 'https://b/abc.jpg', sha256: `${SENT}00` }],
    ['a link that is not a web address', { url: 'file:///etc/hosts', sha256: SENT }],
  ])('refuses a descriptor with %s, without sending the file again', async (_what, descriptor) => {
    queueUploads([{ body: JSON.stringify({ ...descriptor, size: 10 }) }]);
    const result = await uploadToBlossom(baseOpts());

    expect(result._unsafeUnwrapErr()).toEqual({ type: 'bad-response' });
    expect(createUploadTask).toHaveBeenCalledTimes(1);
  });

  it('retries a transient failure then succeeds', async () => {
    queueUploads([{ throw: true }, { status: 200 }]);
    const result = await uploadToBlossom(baseOpts());

    expect(result.isOk()).toBe(true);
    expect(createUploadTask).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx response', async () => {
    queueUploads([{ status: 400 }]);
    const result = await uploadToBlossom(baseOpts());

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toEqual({ type: 'upload-failed', status: 400 });
    expect(createUploadTask).toHaveBeenCalledTimes(1);
  });

  it('returns canceled for an already-aborted signal without uploading', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await uploadToBlossom({ ...baseOpts(), signal: controller.signal });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toEqual({ type: 'canceled' });
    expect(createUploadTask).not.toHaveBeenCalled();
  });
});
