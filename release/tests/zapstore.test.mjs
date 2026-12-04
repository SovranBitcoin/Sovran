import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { config, sha256 } from '../core.mjs';
import { zapstoreRelease } from '../publish.mjs';

// A relay, a signer and a zsp that exist only in this process: nothing is sent anywhere.
const { nip19, generateSecretKey, getPublicKey, finalizeEvent } = createRequire(new URL('../../app/package.json', import.meta.url))('nostr-tools');
const secret = generateSecretKey(), pubkey = getPublicKey(secret);
const sourceSha = 'a'.repeat(40), certificate = 'c'.repeat(64);
const apk = Buffer.from('signed apk'), zsp = Buffer.from('fake zsp');
const listing = () => finalizeEvent({ kind: 32267, created_at: 1000, content: 'The description its publisher wrote.', tags: [['d', config.bundleId], ['name', 'Sovran'], ['summary', 'Ecash wallet'], ['image', 'https://cdn.zapstore.dev/shot.png'], ['t', 'bitcoin']] }, secret);

async function release({ earlier, stored, firstListing = false }) {
  const state = {
    version: '0.1.4', sourceSha, builds: { android: { number: '31' } }, apk: { sha256: sha256(apk), certificateSha256: certificate, size: apk.length },
    channels: { githubApk: { version: '0.1.4', url: `https://github.com/${config.repository}/releases/download/v0.1.4/sovran-0.1.4.apk` }, ...(earlier ? { zapstore: { version: '0.1.3' } } : {}) },
  };
  const matches = (event, filter) => filter.kinds.includes(event.kind) && Object.entries(filter).every(([key, values]) => !key.startsWith('#') || event.tags.some((tag) => tag[0] === key.slice(1) && values.includes(tag[1])));
  const relay = { subscribe: ([filter], handlers) => { setImmediate(() => { for (const event of stored.filter((e) => matches(e, filter))) handlers.onevent(event); handlers.oneose(); }); return { close() {} }; } };
  const runs = [];
  const exec = (binary, args) => {
    if (path.basename(binary) === 'apksigner') return `Signer #1 certificate SHA-256 digest: ${certificate}\n`;
    if (path.basename(binary) === 'aapt') return `package: name='${config.bundleId}' versionCode='31' versionName='0.1.4'\n`;
    assert.equal(path.basename(binary), 'zsp'); runs.push(args.includes('--offline') ? 'sign' : 'publish');
    const settings = JSON.parse(readFileSync(args[1], 'utf8'));
    const asset = finalizeEvent({ kind: 3063, created_at: 2000, content: '', tags: [['i', config.bundleId], ['x', state.apk.sha256], ['version', '0.1.4'], ['version_code', '31'], ['size', String(apk.length)], ['apk_certificate_hash', certificate], ['commit', sourceSha], ['url', 'https://cdn.zapstore.dev/apk']] }, secret);
    const version = finalizeEvent({ kind: 30063, created_at: 2000, content: '', tags: [['d', `${config.bundleId}@0.1.4`], ['i', config.bundleId], ['version', '0.1.4'], ['c', 'main'], ['e', asset.id]] }, secret);
    const app = finalizeEvent({ kind: 32267, created_at: 2000, content: settings.description, tags: [['d', config.bundleId], ['name', settings.name], ['summary', settings.summary], ...(settings.images ?? []).map((url) => ['image', url]), ...(settings.tags ?? []).map((tag) => ['t', tag])] }, secret);
    if (args.includes('--offline')) return [app, version, asset].map((event) => JSON.stringify(event)).join('\n');
    // The relay keeps only the newest listing for this app.
    stored.splice(0, stored.length, app, version, asset);
    return '';
  };
  const env = { ZAPSTORE_NPUB: nip19.npubEncode(pubkey), SIGN_WITH: nip19.nsecEncode(secret), ANDROID_CERT_SHA256: certificate, ANDROID_HOME: '/fake-android' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]])), pinned = config.zsp, allowed = config.zapstoreFirstListing;
  Object.assign(process.env, env); config.zsp = { ...pinned, sha256: sha256(zsp) }; config.zapstoreFirstListing = firstListing;
  const network = mock.method(globalThis, 'fetch', async (address) => new Response(new URL(address).pathname.startsWith('/zapstore/zsp/') ? zsp : apk));
  const commands = mock.method(childProcess, 'execFileSync', exec);
  syncBuiltinESMExports();
  let outcome = null;
  try { await zapstoreRelease({ state, save: async () => {} }, { pool: () => ({ ensureRelay: async () => relay, destroy() {} }) }); }
  catch (error) { outcome = error; }
  finally {
    network.mock.restore(); commands.mock.restore(); syncBuiltinESMExports(); config.zsp = pinned; config.zapstoreFirstListing = allowed;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  return { outcome, runs, state, app: stored.find((event) => event.kind === 32267) };
}

test('a relay that returns no listing for an app already on Zapstore stops the release', async () => {
  const { outcome, runs, state } = await release({ earlier: true, stored: [] });
  assert.match(outcome?.message ?? 'published', /Zapstore relay returned no listing/);
  assert.deepEqual(runs, [], 'nothing is signed or published');
  assert.equal(state.channels.zapstore.version, '0.1.3');
});

test('an existing listing keeps its description, images and tags', async () => {
  const { outcome, runs, state, app } = await release({ earlier: true, stored: [listing()] });
  assert.equal(outcome, null);
  assert.deepEqual(runs, ['sign', 'publish']);
  assert.equal(app.content, 'The description its publisher wrote.');
  assert.deepEqual(app.tags.filter((tag) => ['summary', 'image', 't'].includes(tag[0])), [['summary', 'Ecash wallet'], ['image', 'https://cdn.zapstore.dev/shot.png'], ['t', 'bitcoin']]);
  assert.equal(state.channels.zapstore.version, '0.1.4');
});

test('a relay that returns no listing stops the release when no first listing is allowed, whatever the record says', async () => {
  // No Zapstore release on record does not make the listing new: the record can be lost or start late.
  const { outcome, runs, state } = await release({ earlier: false, stored: [] });
  assert.match(outcome?.message ?? 'published', /Zapstore relay returned no listing and a first listing is not allowed/);
  assert.deepEqual(runs, [], 'nothing is signed or published');
  assert.equal(state.channels.zapstore, undefined);
});

test('allowing a first listing never overrides a Zapstore release on record', async () => {
  const { outcome, runs } = await release({ earlier: true, stored: [], firstListing: true });
  assert.match(outcome?.message ?? 'published', /Zapstore relay returned no listing for an app already published there/);
  assert.deepEqual(runs, []);
});

test('a first listing that config allows, with no earlier Zapstore release on record, gets the basic metadata', async () => {
  const { outcome, app, state } = await release({ earlier: false, stored: [], firstListing: true });
  assert.equal(outcome, null);
  assert.equal(app.content, 'Sovran is a Bitcoin and Nostr wallet.');
  assert.equal(state.channels.zapstore.version, '0.1.4');
});
