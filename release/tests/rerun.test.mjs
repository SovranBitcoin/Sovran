import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { config, Ledger, sha256 } from '../core.mjs';
import { hostApple } from '../hosting.mjs';
import { githubRelease } from '../publish.mjs';

// Each test leaves a release half done the way a failed run does, then runs it again.
const sourceSha = 'a'.repeat(40);
const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
async function withFakes({ env, fetch, exec }, run) {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const network = mock.method(globalThis, 'fetch', fetch);
  const commands = mock.method(childProcess, 'execFileSync', exec);
  syncBuiltinESMExports();
  try { return await run(); }
  finally {
    network.mock.restore(); commands.mock.restore(); syncBuiltinESMExports();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test('an intent whose write-ahead save failed is not carried into a later save', async () => {
  let saved; let failing = true;
  const gh = {
    file: async () => ({ sha: 'one', bytes: saved }),
    put: async (_file, bytes) => { if (failing) throw new Error('connection reset'); saved = Buffer.from(bytes); return { content: { sha: 'one' } }; },
  };
  const ledger = new Ledger(gh);
  ledger.state = { schema: 1, version: '1.0.0', sourceSha, intents: {} };
  await assert.rejects(ledger.intent('build-ios'));
  failing = false;
  // The Android build is reconciled in the same run and its save goes through.
  assert.equal(await ledger.intent('build-android'), true);
  assert.deepEqual(Object.keys(JSON.parse(saved).intents), ['build-android']);
  const rerun = new Ledger(gh); await rerun.load();
  assert.equal(await rerun.intent('build-ios'), true, 'the iOS build was never requested, so the rerun may request it');
});

test('a write-ahead save that landed although its reply was lost lets the request go ahead once', async () => {
  let saved; let version = 0; const previous = [];
  const gh = {
    file: async () => (saved ? { sha: `sha-${version}`, bytes: saved } : null),
    // The first write reaches the ledger and the connection resets before the reply.
    put: async (_file, bytes, _branch, previousSha) => { previous.push(previousSha); saved = Buffer.from(bytes); version++; if (version === 1) throw new Error('connection reset'); return { content: { sha: `sha-${version}` } }; },
  };
  const ledger = new Ledger(gh);
  ledger.state = { schema: 1, version: '1.0.0', sourceSha, intents: {}, builds: {} };
  assert.equal(await ledger.intent('build-ios'), true, 'the stored ledger holds this intent, so the build is requested now');
  // The next checkpoint in this run is written over the save that was read back.
  ledger.state.builds.ios = { id: 'requested' }; await ledger.save();
  assert.deepEqual(previous, [undefined, 'sha-1']);
  const rerun = new Ledger(gh); await rerun.load();
  assert.equal(rerun.state.builds.ios.id, 'requested');
  assert.equal(await rerun.intent('build-ios'), false, 'and it is never requested a second time');
});

test('a failed save that the stored ledger does not confirm still stops the run', async () => {
  for (const file of [async () => ({ sha: 'other', bytes: Buffer.from('{"someone":"else"}\n') }), async () => { throw new Error('connection reset'); }]) {
    const ledger = new Ledger({ file, put: async () => { throw new Error('rejected'); } });
    ledger.state = { schema: 1, version: '1.0.0', sourceSha, intents: {} };
    await assert.rejects(ledger.intent('build-ios'), /rejected/);
    assert.deepEqual(ledger.state.intents, {});
  }
});

const certificate = 'c'.repeat(64);
async function githubRerun({ draft, apkAsset, strays = [] }) {
  const apk = Buffer.from('signed apk'), name = 'sovran-0.1.4.apk';
  const state = { version: '0.1.4', sourceSha, builds: { android: { number: '31' } }, apk: { sha256: sha256(apk), certificateSha256: certificate, size: apk.length }, channels: {} };
  const release = { id: 9, draft, prerelease: false, tag_name: 'v0.1.4', target_commitish: sourceSha };
  const releases = [{ id: 3, draft: false, prerelease: false, tag_name: 'v0.1.3', target_commitish: 'b'.repeat(40) }, release, ...strays];
  const assets = { 9: [{ id: 1, name, state: 'uploaded', digest: `sha256:${sha256(apk)}`, ...apkAsset }] };
  const requests = [];
  const tagRef = { object: { type: 'commit', sha: sourceSha } };
  const gh = {
    token: 'fake-canary',
    // As GitHub documents it: the tag lookup answers for a published release only, the list also holds drafts.
    optional: async (route) => (route === 'releases/tags/v0.1.4' ? releases.find((item) => !item.draft && item.tag_name === 'v0.1.4') ?? null : release.draft ? null : tagRef),
    pages: async (route) => (route === 'releases' ? releases.map((item) => ({ ...item })) : (assets[route.match(/^releases\/(\d+)\/assets$/)[1]] ?? []).map((asset) => ({ ...asset }))),
    api: async (route, { method = 'GET' } = {}) => {
      requests.push(`${method} ${route}`);
      if (method === 'DELETE') { assets[9].splice(assets[9].findIndex((asset) => `releases/assets/${asset.id}` === route), 1); return null; }
      if (method === 'PATCH') { assert.equal(route, 'releases/9'); release.draft = false; return release; }
      assert.equal(route, 'git/ref/tags/v0.1.4'); return tagRef;
    },
  };
  const fetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'uploads.github.com') {
      const asset = url.searchParams.get('name');
      assert.equal(url.pathname, `/repos/${config.repository}/releases/9/assets`);
      // GitHub refuses a name that any asset already holds, uploaded or not.
      if (assets[9].some((existing) => existing.name === asset)) return Response.json({ message: 'Validation Failed' }, { status: 422 });
      requests.push(`UPLOAD ${asset}`);
      assets[9].push({ id: assets[9].length + 10, name: asset, state: 'uploaded', digest: `sha256:${sha256(Buffer.from(options.body))}` });
      return Response.json({});
    }
    if (url.hostname === 'androidpublisher.googleapis.com' && url.pathname.endsWith('/generatedApks/31')) return Response.json({ generatedApks: [{ certificateSha256Hash: certificate, generatedUniversalApk: { downloadId: 'universal' } }] });
    return new Response(apk);
  };
  const exec = (binary) => (path.basename(binary) === 'apksigner' ? `Signer #1 certificate SHA-256 digest: ${certificate}\n` : `package: name='${config.bundleId}' versionCode='31' versionName='0.1.4'\n`);
  const env = { GOOGLE_ACCESS_TOKEN: 'fake-canary', ANDROID_CERT_SHA256: certificate, ANDROID_HOME: '/fake-android' };
  const outcome = await withFakes({ env, fetch, exec }, () => githubRelease({ state, gh, save: async () => {} }).then(() => null, (error) => error));
  return { outcome, requests, release, state };
}

test('a draft GitHub release whose APK upload died is found and repaired on the rerun', async () => {
  // A draft of the same tag for another commit is not this release's draft and is left alone.
  const strays = [{ id: 8, draft: true, prerelease: false, tag_name: 'v0.1.4', target_commitish: 'b'.repeat(40) }];
  const { outcome, requests, release, state } = await githubRerun({ draft: true, apkAsset: { state: 'starter', digest: null }, strays });
  assert.equal(outcome, null);
  assert.deepEqual(requests, ['DELETE releases/assets/1', 'UPLOAD sovran-0.1.4.apk', 'UPLOAD SHA256SUMS', 'PATCH releases/9', 'GET git/ref/tags/v0.1.4']);
  assert.equal(release.draft, false);
  assert.equal(state.channels.githubApk.version, '0.1.4');
});

test('two drafts for the same release stop the run before anything is created or uploaded', async () => {
  const strays = [{ id: 10, draft: true, prerelease: false, tag_name: 'v0.1.4', target_commitish: sourceSha }];
  const { outcome, requests } = await githubRerun({ draft: true, apkAsset: {}, strays });
  assert.match(outcome.message, /Several draft GitHub releases/);
  assert.deepEqual(requests, []);
});

test('a published release, or an uploaded asset with other bytes, is never repaired', async () => {
  for (const scenario of [{ draft: false, apkAsset: { state: 'starter', digest: null } }, { draft: true, apkAsset: { digest: `sha256:${'f'.repeat(64)}` } }]) {
    const { outcome, requests } = await githubRerun(scenario);
    assert.match(outcome.message, /hash differs or upload is incomplete/);
    assert.deepEqual(requests, []);
  }
});

const adpId = '11111111-2222-3333-4444-555555555555';
const png = (label) => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(label)]);
function fakeSite() {
  const files = new Map(), blobs = new Map(); let staged;
  return {
    files,
    file: async (file) => (files.has(file) ? { sha: blobId(files.get(file)), bytes: files.get(file) } : null),
    api: async (route, options) => {
      if (route === 'git/ref/heads/main') return { object: { sha: 'head' } };
      if (route === 'git/commits/head') return { tree: { sha: 'tree' } };
      if (route === 'git/trees/tree?recursive=1') return { tree: [...files].map(([file, bytes]) => ({ path: file, sha: blobId(bytes) })) };
      if (route === 'git/blobs') { const bytes = Buffer.from(options.body.content, 'base64'); blobs.set(blobId(bytes), bytes); return { sha: blobId(bytes) }; }
      if (route === 'git/trees') { staged = options.body.tree; return { sha: 'next-tree' }; }
      if (route === 'git/commits') return { sha: 'next' };
      assert.equal(route, 'git/refs/heads/main');
      for (const entry of staged) files.set(entry.path, blobs.get(entry.sha));
      return {};
    },
  };
}
async function hostRun(site, ledgerClient, screenshot) {
  const manifest = Buffer.from(JSON.stringify({ bundleId: config.bundleId, appleItemId: config.appleAppId, shortVersionString: '0.1.4', bundleVersion: '171', minimumSystemVersions: { ios: '16.4' } }));
  const packaged = { 'manifest.json': manifest, 'variant/app.ipa': Buffer.from('signed package') };
  const ledger = new Ledger(ledgerClient);
  ledger.state = { schema: 1, version: '0.1.4', sourceSha, adpId, appleVersionId: 'version', builds: { ios: { number: '171' } }, steps: {}, intents: {}, channels: {} };
  const apple = { list: async (route) => {
    if (route.endsWith('/appStoreVersionLocalizations')) return [{ id: 'locale', attributes: { locale: config.appleLocale } }];
    if (route.endsWith('/appScreenshotSets')) return [{ id: 'set', attributes: { screenshotDisplayType: config.appleScreenshotSet } }];
    return [{ attributes: { assetDeliveryState: { state: 'COMPLETE' }, imageAsset: { templateUrl: 'https://is1-ssl.mzstatic.com/shot/{w}x{h}.{f}', width: 1, height: 1 } } }];
  } };
  const fetch = async (address) => {
    const url = new URL(address);
    if (url.hostname === 'api.altstore.io') return Response.json({ status: 'success', downloadURL: 'https://packages.example.com/adp.zip' });
    if (url.hostname === 'is1-ssl.mzstatic.com') return new Response(screenshot);
    if (url.hostname === 'sovran.money') { const bytes = site.files.get(`public${url.pathname}`); return bytes ? new Response(bytes) : new Response(null, { status: 404 }); }
    return new Response('archive');
  };
  const exec = (binary, args) => {
    assert.equal(binary, 'python3');
    mkdirSync(path.join(args.at(-1), 'variant'), { recursive: true });
    return JSON.stringify(Object.entries(packaged).map(([file, bytes]) => { writeFileSync(path.join(args.at(-1), file), bytes); return { path: file, size: bytes.length, sha256: sha256(bytes) }; }));
  };
  const outcome = await withFakes({ env: { ARTIFACT_DOWNLOAD_HOSTS: 'packages.example.com' }, fetch, exec }, () => hostApple(ledger, { apple: () => apple, site: () => site }).then(() => null, (error) => error));
  return { outcome, state: ledger.state };
}

test('iOS assets committed to the site before a lost checkpoint are adopted on the rerun', async () => {
  const site = fakeSite();
  const first = await hostRun(site, { put: async () => { throw new Error('connection reset'); } }, png('first render'));
  assert.match(first.outcome.message, /connection reset/);
  const committed = new Map(site.files);
  assert.ok(committed.has('public/releases/0.1.4-ios.json'));

  // The checkpoint never recorded the inventory, and Apple now serves the same screenshot as other bytes.
  let checkpoint;
  const second = await hostRun(site, { put: async (_file, bytes) => { checkpoint = JSON.parse(bytes); return { content: { sha: 'one' } }; } }, png('second render'));
  assert.equal(second.outcome, null);
  assert.deepEqual([...site.files], [...committed], 'the rerun publishes nothing new');
  assert.deepEqual(second.state.inventory, JSON.parse(committed.get('public/releases/0.1.4-ios.json')));
  assert.deepEqual(second.state.screenshots, [`${config.website}/ios/media/${sha256(png('first render'))}.png`]);
  assert.equal(checkpoint.steps.assetsHosted, true);
});

test('a site inventory for another package is not adopted', async () => {
  const site = fakeSite();
  site.files.set('public/releases/0.1.4-ios.json', Buffer.from(JSON.stringify([{ path: `ios/releases/${adpId}/manifest.json`, size: 1, sha256: 'f'.repeat(64) }])));
  const { outcome } = await hostRun(site, { put: async () => ({ content: { sha: 'one' } }) }, png('first render'));
  assert.match(outcome.message, /Refusing to overwrite immutable release asset/);
});
