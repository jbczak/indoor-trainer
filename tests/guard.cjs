// Heart rate guard on a ride and a run, and the fitness screen, against simulated devices and sessions.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');
(async () => {
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(fs.readFileSync(path.join(__dirname, '../docs/index.html'))); }).listen(0);
  const b = await chromium.launch(), p = await b.newPage({ viewport: { width: 1133, height: 690 }, deviceScaleFactor: 2, locale: 'en-US' }), errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.addInitScript({ path: __dirname + '/fake-bluetooth.js' });
  await p.addInitScript(() => { const f = performance.now.bind(performance); window.__skew = 0; performance.now = () => f() + window.__skew; localStorage['it.settings'] ??= JSON.stringify({ ftp: 200, thrKmh: 12.46, maxHr: 185, miles: true, saved: true }); });
  await p.goto(`http://localhost:${srv.address().port}/`);
  const shot = n => process.env.SHOTS && p.screenshot({ path: `${process.env.SHOTS}/${n}.png` }), text = s => p.locator(s).innerText(), wait = ms => p.waitForTimeout(ms), F = (f, a) => p.evaluate(f, a);
  const go = async secs => { for (let i = 0; i < secs / 3; i++) { await F(() => { window.__skew += 2800; }); await wait(210); } };
  const write = async (n, t, s) => { await p.click('[data-tab=train]'); await p.click('#lib'); await p.click('#type'); await p.fill('#n', n); await p.fill('#t', t); await p.selectOption('#s', s); await p.click('#ok'); await p.click('#go'); await wait(700); };
  const quit = async () => { await p.click('[data-do=end]'); await p.click('#d'); if (await p.isVisible('#d')) await p.click('#d'); await p.waitForSelector('#shell:not([hidden])'); };
  const fits = async n => { const o = await F(() => { const R = e => e.getBoundingClientRect(), L = document.querySelector('#live'), out = []; if (!L.offsetWidth) return ['not live'];
    const vis = [...L.querySelectorAll('h1,b,p,button,.huge,.big,section,#lights span,#main')].filter(e => e.offsetParent && e.id !== 'note');
    for (const e of vis) { const r = R(e), box = e.closest('section') && e.closest('section') !== e ? R(e.closest('section')) : { left: 0, top: 0, right: innerWidth, bottom: innerHeight }; if (r.left < box.left - 1 || r.right > box.right + 1 || r.bottom > box.bottom + 6 || r.top < box.top - 1) out.push('out: ' + (e.id || e.className || e.tagName) + ' ' + e.textContent.slice(0, 30)); }
    const apart = [['#hr', '#guard'], ['#msg', '#clk'], ['#clk', '#clkSub'], ['#totals', '#lights'], ['#beltV', '#tgt'], ['#main', '#tgt'], ['#tgtBox', '[data-adj="1"]'], ['#belt', '[data-adj="-1"]']];
    for (const [a, b] of apart) { const x = L.querySelector(a), y = L.querySelector(b); if (!x?.offsetParent || !y?.offsetParent) continue; const p = R(x), q = R(y); if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 8) out.push('overlap: ' + a + ' ' + b); }
    return out; }); assert.deepEqual(o, [], n); };
  // A run started before pairing: pair from the workout screen, and the belt's own speed takes over
  await p.click('[data-mode=run]'); await p.click('#f'); await wait(1200); assert.equal(await text('#beltV'), '--'); await shot('pair-live'); await fits('pair buttons');
  await F(() => { fake.belt = 8.05; fake.pad.deaf = 1; }); await p.click('[data-pair=treadmill]'); await wait(1500);
  assert.equal(await text('#beltL'), 'Enter belt speed'); // the treadmill ignored the first subscription
  await p.waitForFunction(() => document.querySelector('#beltV').textContent === '5.0', null, { timeout: 9000 }); assert.equal(await text('#beltL'), 'Belt speed'); assert.ok(await p.isHidden('[data-adj="1"]'));
  await F(() => { fake.belt = 11.27; }); await p.waitForFunction(() => document.querySelector('#beltV').textContent === '7.0'); assert.equal(await text('#main'), '8:34');
  await quit(); await p.click('[data-dev=treadmill]'); await p.click('#off');
  // Deaf to every retry: it reconnects from scratch
  await F(() => { fake.pad.deaf = 3; fake.belt = 9; }); await p.click('[data-dev=treadmill]'); await p.waitForFunction(() => /5\.6 mph/.test(document.querySelector('#devs').textContent), null, { timeout: 25000 });
  await p.click('[data-dev=treadmill]'); await p.click('#off');
  for (const r of ['trainer', 'treadmill', 'hr']) await p.click(`[data-dev=${r}]`);
  await wait(1200);

  // Ride: hidden in hard work, offered in zone 2, eases the ERG target, and gives it back when switched off
  await write('Mixed', '6m 100%, 30m 65%', 'bike');
  assert.ok(await p.isHidden('#guard')); await p.click('[data-do=skip]'); await wait(400);
  assert.ok(await p.isVisible('#guard')); assert.match(await text('#guard'), /guard 139/i); assert.equal(await p.getAttribute('#guard', 'aria-checked'), 'false');
  await F(() => { fake.hr = 150; }); await go(75); assert.equal(await F(() => fake.target), 130, 'off means off');
  await p.click('#guard'); await go(75); await wait(300);
  const low = await F(() => fake.target); assert.ok(low === 124 || low === 117, `eased to ${low}`); assert.match(await text('#tgtSub'), /Lowered for heart rate/); await shot('guard-ride'); await fits('ride');
  await p.setViewportSize({ width: 744, height: 1060 }); await wait(300); await shot('guard-ride-portrait'); await fits('ride portrait'); await p.setViewportSize({ width: 1133, height: 690 });
  await p.click('#guard'); await wait(500); assert.equal(await F(() => fake.target), 130, 'full target back'); assert.match(await text('#tgtSub'), /As planned/);
  await quit();

  // Run with a plan: the suggested belt speed drops, once, until the runner follows it
  await F(() => { fake.belt = 10; }); await write('Easy run', '40m 80%', 'run');
  assert.match(await text('#tgt'), /6\.2 mph/); await p.click('#guard'); await go(75); await wait(300);
  assert.match(await text('#tgt'), /5\.9 mph/); assert.match(await text('#mainSub'), /Slow down/); await shot('guard-run'); await fits('run'); await p.setViewportSize({ width: 1133, height: 620 }); await wait(200); await fits('run 620'); await p.setViewportSize({ width: 1133, height: 690 }); await wait(200); assert.match(await text('#tgt'), /5\.9 mph/, 'turning keeps the run');
  await go(90); assert.match(await text('#tgt'), /5\.9 mph/, 'waits for the belt');
  await F(() => { fake.belt = 9.5; }); await go(20); assert.match(await text('#tgt'), /5\.6 mph/);
  await F(() => { fake.hr = 120; }); await go(75); assert.match(await text('#tgt'), /5\.7 mph/, 'given back slowly');
  await quit();
  // Run without a plan
  await F(() => { fake.belt = 9; fake.hr = 150; }); await p.click('[data-tab=train]'); await p.click('[data-mode=run]'); await wait(400); await p.click('#guard'); await go(75);
  assert.match(await text('#tgtLabel'), /Set the belt to/); assert.match(await text('#tgt'), /5\.3 mph/); await quit();
  // Free ride by hill has no watts to lower
  await p.click('[data-mode=hill]'); await wait(300); assert.ok(await p.isHidden('#guard')); await quit();

  // Fitness: empty first, then with weeks of sessions
  await p.click('[data-tab=fitness]'); await wait(300); assert.match(await text('#view'), /Appears after a zone 2 ride/); await shot('fitness-empty');
  await F(async () => {
    const d = await new Promise(r => { const q = indexedDB.open('indoor-trainer', 1); q.onsuccess = () => r(q.result); }), o = d.transaction('sessions', 'readwrite').objectStore('sessions');
    [80, 72, 65, 58, 50, 43, 37, 30, 24, 17, 10, 4].forEach((day, i) => { for (const sport of ['bike', 'run']) {
      const n = 1800 + i * 90; let dist = 0;
      o.put({ id: `s${day}${sport}`, sport, name: 'x', start: Date.now() - (day - (sport === 'run' ? 1 : 0)) * 864e5, laps: [{ i: 0 }], sum: { timer: n, dist: 5000 }, samples: Array.from({ length: n }, (_, k) => ({ t: 0, s: k, p: sport === 'bike' ? 130 : null, v: sport === 'run' ? 2.77 : 8, d: dist += 2.7, c: 90, h: Math.round((sport === 'bike' ? 144 : 151) - i * 0.8 + (i % 3)) })) });
    } });
  });
  await p.click('[data-tab=train]'); const t = Date.now(); await p.click('[data-tab=fitness]'); await p.waitForSelector('[data-t=run]'); console.log('fitness screen', Date.now() - t, 'ms'); await wait(200);
  assert.match(await text('#view'), /Ride heart rate at 130 W/); assert.match(await text('#view'), /bpm lower than before/); assert.match(await text('#view'), /Run heart rate at 9:41 per mi/); await shot('fitness');
  // Home and summary fit without scrolling when lying down
  const whole = async (n, sel) => assert.ok(await F(q => { const v = document.querySelector('#view'), r = document.querySelector(q).getBoundingClientRect(); return r.bottom <= innerHeight + 1 && v.scrollWidth <= v.clientWidth; }, sel), n);
  await p.click('[data-tab=train]'); await wait(400); await shot('home-wide'); await whole('home', '.home');
  await p.click('#last'); await p.waitForSelector('.after'); await wait(200); await shot('after-wide'); await whole('summary', '.after');
  await p.setViewportSize({ width: 744, height: 1060 }); await wait(500); assert.ok(await p.isVisible('.duo.even'), 'summary redrawn upright'); await shot('after-portrait'); await p.setViewportSize({ width: 1133, height: 690 }); await wait(400);
  await p.click('[data-tab=fitness]'); await wait(300);
  await p.setViewportSize({ width: 744, height: 1060 }); await wait(500); await shot('fitness-portrait'); await p.setViewportSize({ width: 1133, height: 690 });
  // The limit is set in Settings
  await p.click('[data-tab=settings]'); await p.fill('#gr', '148'); await p.press('#gr', 'Tab'); assert.equal(await F(() => JSON.parse(localStorage['it.settings']).guardRun), 148); assert.equal(await F(() => JSON.parse(localStorage['it.settings']).guardBike), undefined);
  await p.locator('#gr').scrollIntoViewIfNeeded(); await shot('guard-settings');
  // The backup for keeping the screen on: a playing video that WebKit counts (not muted, not looping)
  await p.click('#av'); await p.click('[data-tab=train]'); await p.click('[data-mode=erg]'); await wait(5000);
  assert.deepEqual(await F(() => { const v = document.querySelector('#awake'); return [v.paused, v.muted, v.loop, v.ended, v.offsetWidth > 0]; }), [false, false, false, false, true]);
  await quit(); assert.ok(await F(() => document.querySelector('#awake').paused));
  assert.deepEqual(errors, []); console.log('guard passed'); await b.close(); srv.close();
})().catch(e => { console.error(e); process.exit(1); });
