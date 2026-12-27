// A browser without Web Bluetooth (Safari): explains Bluefy, and demo mode still works.
const { chromium } = require('playwright');
const fs = require('fs'), http = require('http'), assert = require('assert/strict');
(async () => {
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(fs.readFileSync(__dirname + '/../docs/index.html')); }).listen(0);
  const b = await chromium.launch(), p = await b.newPage({ viewport: { width: 744, height: 1060 } }), errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.addInitScript(() => Object.defineProperty(navigator, 'bluetooth', { value: undefined }));
  await p.goto(`http://localhost:${srv.address().port}/`);
  await p.click('#need'); assert.match(await p.innerText('#dlg'), /Get Bluefy/); await p.click('#dlg [data-close]');
  await p.click('#demo'); await p.click('[data-mode=erg]'); await p.waitForTimeout(13000);
  assert.ok(+(await p.innerText('#main')) > 80);
  await p.click('[data-do=end]'); await p.click('#s'); await p.waitForTimeout(400);
  assert.match(await p.innerText('#view'), /Average power/);
  // Backup and restore
  await p.click('[data-tab=settings]');
  const [d] = await Promise.all([p.waitForEvent('download'), p.click('#bk')]); await d.saveAs('/tmp/it-backup.json');
  await p.evaluate(() => { localStorage.clear(); indexedDB.deleteDatabase('indoor-trainer'); }); await p.reload();
  await p.click('[data-tab=settings]'); await p.setInputFiles('#rf', '/tmp/it-backup.json'); await p.waitForTimeout(500);
  await p.click('[data-tab=history]'); await p.waitForTimeout(300); assert.match(await p.innerText('#view'), /indoor ride/);
  assert.deepEqual(errors, []); console.log('no-bluetooth passed'); await b.close(); srv.close();
})().catch(e => { console.error(e); process.exit(1); });
