import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ownerEmail = 'synthetic-owner@example.invalid';
const projectId = 'enoch-command-center-test-2';
const blockedRequests = [];
const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json' };
let candidateSource = await readFile(path.join(root, 'candidate/cloud-sync.js'), 'utf8');
const configPattern = /const firebaseConfig = \{[\s\S]*?\n\};/;
assert.match(candidateSource, configPattern, 'candidate config injection point must still exist');
candidateSource = candidateSource.replace(configPattern, `const firebaseConfig = {
  apiKey: 'synthetic-emulator-key',
  authDomain: '${projectId}.firebaseapp.com',
  projectId: '${projectId}',
  appId: '1:000000000000:web:synthetic-e2e',
  deploymentMode: 'staging'
};`);
const ownerPattern = /const OWNER_EMAIL\s*=\s*['"][^'"]+['"];?/;
assert.match(candidateSource, ownerPattern, 'candidate owner guard injection point must still exist');
candidateSource = candidateSource.replace(ownerPattern, `const OWNER_EMAIL = '${ownerEmail}';`);
for (const service of ['app', 'auth', 'firestore']) {
  const remoteSdkUrl = `https://www.gstatic.com/firebasejs/10.14.1/firebase-${service}.js`;
  assert.ok(candidateSource.includes(remoteSdkUrl), `expected candidate Firebase SDK import ${service}`);
  candidateSource = candidateSource.replaceAll(remoteSdkUrl, '/real-firebase/firebase-sdk.bundle.mjs');
}
assert.equal(candidateSource.includes('https://'), false, 'runtime candidate copy must not call any external URL');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname === '/' ? '/real-firebase/harness.html' : url.pathname);
    const file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(403); res.end('blocked path'); return;
    }
    if (url.pathname === '/real-firebase/candidate/cloud-sync.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      res.end(candidateSource); return;
    }
    const bytes = await readFile(file);
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(bytes);
  } catch (error) {
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end(error.message);
  }
});

async function waitForStatus(page, pattern) {
  try {
    await page.waitForFunction(source => new RegExp(source).test(document.querySelector('#cloud-status')?.textContent || ''),
      pattern.source, { timeout: 20000 });
  } catch (error) {
    const status = await page.locator('#cloud-status').textContent();
    throw new Error(`Timed out waiting for ${pattern}: current status=${JSON.stringify(status)}; ${error.message}`);
  }
}
async function signInOwner(page) {
  // Candidate button uses its normal auth entry point; the test-only adapter
  // fulfils it with a mock Google ID token via the actual Web SDK and emulator.
  await page.locator('#cloud-sign-in').click();
  await page.waitForFunction(expected => window.__testAuthInfo()?.email === expected, ownerEmail, { timeout: 20000 });
  const info = await page.evaluate(() => window.__testAuthInfo());
  assert.deepEqual(info && {
    email: info.email,
    emailVerified: info.emailVerified,
    providerId: info.providerId
  }, { email: ownerEmail, emailVerified: true, providerId: 'google.com' });
  assert.ok(info.uid, 'Auth Emulator must issue a real SDK user UID');
}
async function readCloud(page) { return page.evaluate(() => window.__testReadCloud()); }


test('actual candidate modules use Firebase Web SDK against Auth/Firestore emulators', async t => {
  assert.equal(process.env.GCLOUD_PROJECT, projectId, 'emulator job must target only the isolated test project id');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  async function context() {
    const c = await browser.newContext({ acceptDownloads: true });
    await c.route('**/*', route => {
      const url = new URL(route.request().url());
      const local = ['127.0.0.1', 'localhost'].includes(url.hostname) && [server.address().port, 8080, 9099].includes(Number(url.port));
      if (local) return route.continue();
      blockedRequests.push(url.href);
      return route.abort();
    });
    return c;
  }
  let a, b;
  try {
    a = await context();
    const p1 = await a.newPage();
    await p1.goto(`${origin}/real-firebase/harness.html`);
    await signInOwner(p1);
    const firstAuth = await p1.evaluate(() => window.__testAuthInfo());
    await p1.getByRole('dialog').waitFor({ state: 'visible' });
    assert.match(await p1.locator('#cloud-dialog-title').textContent(), /No cloud copy yet/);
    await p1.getByRole('button', { name: 'Enable sync' }).click();
    await waitForStatus(p1, /Synced · revision 1/);
    let cloud = await readCloud(p1);
    assert.equal(cloud.revision, 1);
    assert.equal(cloud.data.tasks[0].title, 'Synthetic seed task');

    // A second independent browser profile signs into the same synthetic owner.
    b = await context();
    const p2 = await b.newPage();
    await p2.goto(`${origin}/real-firebase/harness.html`);
    await signInOwner(p2);
    const secondAuth = await p2.evaluate(() => window.__testAuthInfo());
    assert.equal(secondAuth.uid, firstAuth.uid, 'separate contexts must authenticate the same synthetic emulator user');
    await waitForStatus(p2, /Synced · revision 1/);
    assert.equal((await readCloud(p2)).revision, 1);
    assert.equal(await p2.evaluate(() => JSON.parse(localStorage.getItem('enoch-cc-data')).tasks[0].title), 'Synthetic seed task');

    // Offline edits stay local, then the real SDK transaction reaches Firestore
    // after recovery. The other session detects a newer remote revision.
    await a.setOffline(true);
    await waitForStatus(p1, /Offline/);
    await p1.locator('#edit-local').click();
    await p1.waitForFunction(() => document.querySelector('#local-json').textContent.includes('local edit'));
    assert.equal((await readCloud(p2)).revision, 1);
    await a.setOffline(false);
    await waitForStatus(p1, /Synced · revision 2/);
    await waitForStatus(p2, /Cloud changed on another device/);

    // Explicit restore choice keeps a recovery backup before replacing device data.
    await p2.locator('#cloud-review').click();
    await p2.getByRole('dialog').waitFor({ state: 'visible' });
    assert.match(await p2.locator('#cloud-dialog-title').textContent(), /Choose which data to keep/);
    const downloadPromise = p2.waitForEvent('download', { timeout: 10000 });
    await p2.getByRole('button', { name: 'Restore cloud here' }).click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /before-cloud-restore/);
    await waitForStatus(p2, /Synced · revision 2/);
    const backup = await p2.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith('enoch-cc-data::backup::before-cloud-restore::'));
      return key ? JSON.parse(localStorage.getItem(key)) : null;
    });
    assert.ok(backup, 'restore must preserve the pre-restore local snapshot');
    assert.equal(backup.tasks[0].title, 'Synthetic seed task');
    assert.match(await p2.locator('#local-json').textContent(), /local edit/);

    // A competing revision pauses stale writes; "Not now" leaves local edits intact.
    await p2.locator('#edit-local').click();
    await waitForStatus(p2, /Synced · revision 3/);
    await waitForStatus(p1, /Cloud changed on another device/);
    await p1.locator('#edit-local').click();
    const staleLocal = await p1.locator('#local-json').textContent();
    assert.match(staleLocal, /local edit/);
    assert.equal((await readCloud(p1)).revision, 3, 'conflicted stale client must not overwrite Firestore');
    await p1.locator('#cloud-review').click();
    await p1.getByRole('dialog').waitFor({ state: 'visible' });
    await p1.getByRole('button', { name: 'Not now' }).click();
    await waitForStatus(p1, /cloud sync is not enabled|Local only/);
    assert.equal(await p1.locator('#local-json').textContent(), staleLocal, 'cancel must preserve local data byte-for-byte');
    cloud = await readCloud(p2);
    assert.equal(cloud.revision, 3);
    assert.equal(blockedRequests.length, 0, `non-emulator requests were blocked: ${blockedRequests.join(', ')}`);
  } catch (error) {
    t.diagnostic(`Blocked non-local requests: ${blockedRequests.join(', ') || '(none)'}`);
    throw error;
  } finally {
    await b?.close();
    await a?.close();
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
