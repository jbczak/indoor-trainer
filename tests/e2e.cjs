// Drives the built page in Chromium at iPad mini size against the simulated devices.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');
const root = path.join(__dirname, '..'), shots = process.env.SHOTS;
(async () => {
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(fs.readFileSync(root + '/docs/index.html')); }).listen(0);
  const url = `http://localhost:${srv.address().port}/`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1133, height: 690 }, deviceScaleFactor: 2, hasTouch: true, locale: 'en-US', acceptDownloads: true });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript({ path: __dirname + '/fake-bluetooth.js' });
  await page.goto(url);
  const shot = async n => shots && page.screenshot({ path: `${shots}/${n}.png` });
  const text = s => page.locator(s).innerText(), wait = ms => page.waitForTimeout(ms), F = f => page.evaluate(f);
  const fits = async n => { const o = await F(() => { const e = document.querySelector('#live'); return [...e.querySelectorAll('.huge,.big,small,b,button,.msg')].filter(x => x.offsetParent && (x.scrollWidth > x.clientWidth + 1 || x.getBoundingClientRect().bottom > innerHeight + 1) && x.id !== 'msg' && getComputedStyle(x).display !== 'inline').map(x => x.id || x.textContent); }); assert.deepEqual(o, [], n + ' overflow'); };

  // Settings
  await page.click('#setup'); await page.fill('#ftp', '250'); await page.fill('#thr', '7:45'); await page.click('#save');
  await shot('settings');
  await page.click('[data-tab=train]');

  // Picker refusal with a bare number, as Bluefy does, then all three devices
  await F(() => { fake.refuse = true; }); await page.click('[data-con=trainer]'); await page.click('#again');
  await page.click('[data-con=treadmill]'); await page.click('[data-con=hr]'); await wait(1500);
  assert.match(await text('#devs'), /KICKR CORE 2 1A2B, FTMS/); assert.match(await text('#devs'), /battery 87%/); assert.match(await text('[data-val=hr]'), /120 bpm/);

  // Import from files
  await page.setInputFiles('#file', ['humango_threshold.zwo', 'humango_vo2.fit', 'sweetspot.mrc'].map(f => __dirname + '/fixtures/' + f)); await wait(300);
  assert.match(await text('#wks'), /Threshold 3x10/); await shot('train');
  await page.click('.wk >> nth=0'); await shot('workout'); await page.click('#dlg [data-close]');

  // A short ERG workout from start to finish
  await page.click('#type'); await page.fill('#n', 'Mini'); await page.fill('#t', '8s 50%, 8s 100%, 60s 60%'); await page.click('#ok'); await page.click('#go');
  await wait(4000);
  assert.equal(await F(() => fake.target), 125); assert.equal(await text('#tgt'), '125');
  await page.click('[data-adj="1"]'); await page.click('[data-adj="1"]'); await wait(300);
  assert.equal(await F(() => fake.target), 135); assert.match(await text('#reset'), /\+10 W/);
  await wait(6000);
  assert.equal(await F(() => fake.target), 260, 'offset carries into the next interval'); await shot('live-erg'); await fits('live landscape');
  await page.setViewportSize({ width: 744, height: 1060 }); await wait(400); await shot('live-portrait'); await fits('live portrait'); await page.setViewportSize({ width: 1133, height: 690 });
  await page.click('#reset'); await wait(8000);
  assert.equal(await F(() => fake.target), 150);

  // Dropout: reconnects by itself (after one failed try) and restores ERG
  await F(() => { fake.failConnects = 1; fake.kickr.drop(); }); await wait(3500);
  assert.equal(await F(() => fake.target), 150, 'ERG restored after dropout');
  // Another app steals control
  await F(() => fake.steal()); await F(() => { fake.target = 0; }); await wait(2500);
  assert.equal(await F(() => fake.target), 150, 'ERG restored after losing control');
  // Auto-pause
  await F(() => { fake.cadence = 0; }); await wait(4500); const t1 = await text('#clk'); await wait(2000); assert.equal(await text('#clk'), t1); assert.match(await text('#msg'), /Start pedalling/);
  await F(() => { fake.cadence = 90; }); await wait(2000); assert.notEqual(await text('#clk'), t1);
  // +1 min, intensity, skip to the end
  await page.click('[data-int="1"]'); await wait(300); assert.equal(await F(() => fake.target), 152); // 150 x 1.01, rounded
  await page.click('[data-do=skip]'); await wait(1500); assert.match(await text('#msg'), /Workout done/); assert.equal(await text('#tgt'), '125');
  await page.click('[data-do=end]'); await page.click('#s'); await wait(500);
  await shot('summary'); assert.match(await text('#view'), /Send to Strava/);
  assert.deepEqual((await F(() => fake.writes)).at(-1), [1], 'control released');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]); const fit = path.join(shots || '/tmp', 'e2e.fit'); await dl.saveAs(fit);
  assert.match(dl.suggestedFilename(), /IndoorRide\.fit$/);
  const { fitDecode } = await import(root + '/src/core.js'); const m = fitDecode(new Uint8Array(fs.readFileSync(fit)));
  assert.ok(m.filter(x => x.global === 20).length > 20); assert.ok(m.find(x => x.global === 20).v[3] === 120);

  // Treadmill run, then a crash mid-session
  await page.click('[data-tab=train]'); await page.click('[data-mode=run]'); await wait(13000);
  assert.equal(await text('#main'), '5.6'); await shot('live-run'); await fits('run');
  await page.reload(); await wait(1500);
  assert.match(await text('#devs'), /KICKR CORE 2 1A2B, FTMS/, 'known devices reconnect on load');
  await page.click('[data-tab=history]'); await wait(300); assert.match(await text('#view'), /indoor run/); assert.match(await text('#view'), /Mini/); await shot('history');

  // Free ride by gradient, and a run with no treadmill where speed is typed in
  await page.click('[data-tab=train]'); await page.click('[data-mode=hill]'); await wait(500); await page.click('[data-adj="1"]'); await wait(400);
  assert.deepEqual((await F(() => fake.writes)).at(-1), [0x11, 0, 0, 150, 0, 40, 51]); await page.click('[data-do=end]'); await page.click('#d');
  await page.click('[data-off=treadmill]'); await page.click('[data-mode=run]'); await page.click('#f'); await wait(2500);
  assert.match(await text('#mainSub'), /entered by you/); await page.click('[data-adj="1"]'); await wait(1300); assert.equal(await text('#main'), '5.1'); await page.click('[data-do=end]'); await page.click('#d');
  assert.deepEqual(await F(() => fake.violations.filter(v => v === 'overlap')), []);

  assert.deepEqual(errors, []);
  console.log('e2e passed'); await browser.close(); srv.close();
})().catch(e => { console.error(e); process.exit(1); });
