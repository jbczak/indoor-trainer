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
  // Stand-ins for intervals.icu and Strava
  const cloud = { icuDown: false, stravaDown: true, uploads: 0, polls: 0, tokens: 0, reject: false };
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  const day = n => { const d = new Date(Date.now() + n * 864e5); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };
  const w = d => ({ value: d, units: 'w' }), ms = d => ({ value: d, units: 'm/s' });
  await ctx.route('https://intervals.icu/**', r => {
    if (cloud.icuDown) return r.abort();
    if (r.request().headers().authorization !== 'Basic ' + Buffer.from('API_KEY:goodkey123456').toString('base64')) return json(r, { error: 'Unauthorized' }, 401);
    if (!r.request().url().includes('/events')) return json(r, { icu_weight: 70, sportSettings: [{ types: ['Ride', 'VirtualRide'], ftp: 260, max_hr: 180 }, { types: ['Run', 'TrailRun'], threshold_pace: 3.6, max_hr: 184 }] });
    const zwo = '<workout_file><name>x</name><sportType>bike</sportType><workout><Warmup Duration="600" PowerLow="0.5" PowerHigh="0.75"/><IntervalsT Repeat="3" OnDuration="600" OffDuration="300" OnPower="0.98" OffPower="0.55"/><Cooldown Duration="420" PowerLow="0.6" PowerHigh="0.4"/></workout></workout_file>';
    json(r, [
      { id: 11, category: 'WORKOUT', type: 'Ride', name: 'Threshold 3 x 10', start_date_local: day(0) + 'T00:00:00', workout_file_base64: Buffer.from(zwo).toString('base64'), workout_filename: 'a.zwo' },
      { id: 12, category: 'WORKOUT', type: 'Run', name: 'Tempo run', start_date_local: day(1) + 'T00:00:00', workout_doc: { steps: [{ duration: 300, warmup: true, _pace: ms(2.5) }, { reps: 2, steps: [{ duration: 480, _pace: ms(3.4) }, { duration: 120, _pace: ms(2.3) }] }] } },
      { id: 13, category: 'WORKOUT', type: 'WeightTraining', name: 'Gym', start_date_local: day(0) + 'T00:00:00' }]);
  });
  await ctx.route('https://www.strava.com/**', r => {
    const q = r.request(), u = new URL(q.url());
    if (u.pathname === '/oauth/authorize') return r.fulfill({ contentType: 'text/html', body: `<script>location.href=${JSON.stringify(u.searchParams.get('redirect_uri') + '?state=' + u.searchParams.get('state') + '&code=abc&scope=read,activity:write')}</script>` });
    if (u.pathname.endsWith('/oauth/token')) { cloud.tokens++; return json(r, { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() / 1000 + 21600, athlete: { firstname: 'T' } }); }
    if (cloud.stravaDown) return r.abort();
    if (q.method() === 'POST') { cloud.uploads++; return json(r, { id: 5, id_str: '5', error: null, activity_id: null }, 201); }
    cloud.polls++; json(r, cloud.reject ? { id: 5, error: 'The file is malformed.' } : { id: 5, error: null, activity_id: 987 });
  });
  await page.goto(url);
  const shot = async n => shots && page.screenshot({ path: `${shots}/${n}.png` });
  const text = s => page.locator(s).innerText(), wait = ms => page.waitForTimeout(ms), F = f => page.evaluate(f);
  const fits = async n => { const o = await F(() => { const R = e => e.getBoundingClientRect(), L = document.querySelector('#live'), out = []; if (!L.offsetWidth) return ['not live'];
    const vis = [...L.querySelectorAll('h1,b,p,button,.huge,.big,section,#lights span,#main')].filter(e => e.offsetParent && e.id !== 'note');
    for (const e of vis) { const r = R(e), box = e.closest('section') && e.closest('section') !== e ? R(e.closest('section')) : { left: 0, top: 0, right: innerWidth, bottom: innerHeight }; if (r.left < box.left - 1 || r.right > box.right + 1 || r.bottom > box.bottom + 6 || r.top < box.top - 1) out.push('out: ' + (e.id || e.className || e.tagName) + ' ' + e.textContent.slice(0, 30)); }
    const apart = [['#hr', '#guard'], ['#msg', '#clk'], ['#clk', '#clkSub'], ['#totals', '#lights'], ['#beltV', '#tgt'], ['#main', '#tgt'], ['#tgtBox', '[data-adj="1"]'], ['#belt', '[data-adj="-1"]']];
    for (const [a, b] of apart) { const x = L.querySelector(a), y = L.querySelector(b); if (!x?.offsetParent || !y?.offsetParent) continue; const p = R(x), q = R(y); if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 8) out.push('overlap: ' + a + ' ' + b); }
    return out; }); assert.deepEqual(o, [], n); };

  // Settings
  await page.click('#setup'); await page.fill('#ftp', '250'); await page.fill('#thr', '7:45'); await page.press('#thr', 'Tab'); assert.equal(await text('#toast'), 'Saved'); assert.equal(await F(() => JSON.parse(localStorage['it.settings']).ftp), 250);
  await shot('settings');
  // Strava: sign in, and come back to a clean address
  await page.click('#son'); await page.fill('#cid', '123'); await page.fill('#sec', 'a'.repeat(40)); await shot('strava-connect'); await page.click('#ok');
  await page.waitForSelector('#soff'); assert.equal(page.url(), url); assert.equal(cloud.tokens, 1);
  // intervals.icu: a wrong key is refused, the right one fetches the plan and offers the numbers
  await page.click('#ion'); await page.fill('#key', 'wrongkey1234'); await page.click('#ok'); await page.waitForFunction(() => /refused that key/.test(document.querySelector('#err').textContent));
  await page.fill('#key', 'goodkey123456'); await page.click('#ok'); await page.waitForSelector('#use'); await shot('icu-numbers'); assert.match(await text('#dlg'), /260 W/); await page.click('#dlg [data-close]');
  await shot('settings-connected');
  await page.click('[data-tab=train]'); await wait(300);
  assert.match(await text('.next'), /Today, from intervals\.icu\s+Threshold 3 x 10/); assert.match(await text('.next'), /1 h 2 min/);
  await page.click('#lib'); assert.match(await text('#view'), /Tomorrow\s+Tempo run/); assert.doesNotMatch(await text('#view'), /Gym/); await shot('workouts');
  await page.click('.wk >> nth=1'); await shot('run-plan'); await page.click('#dlg [data-close]'); await page.click('[data-tab=train]'); await wait(200);

  // Picker refusal with a bare number, as Bluefy does, then all three devices
  await F(() => { fake.refuse = true; }); await page.click('[data-dev=trainer]'); await page.click('#again');
  await page.click('[data-dev=treadmill]'); await page.click('[data-dev=hr]'); await wait(1500);
  assert.match(await text('#devs'), /KICKR CORE 2 1A2B/); assert.match(await text('[data-val=hr]'), /120 bpm/);
  await page.click('[data-dev=trainer]'); assert.match(await text('#dlg'), /over FTMS/); await page.click('#dlg [data-close]'); await page.click('[data-dev=hr]'); assert.match(await text('#dlg'), /battery 87%/); await page.click('#dlg [data-close]');
  await shot('train'); await page.setViewportSize({ width: 744, height: 1060 }); await wait(400); await shot('train-portrait'); await page.setViewportSize({ width: 1133, height: 690 }); await wait(400);
  await page.click('#lib');

  // Import from files
  await page.setInputFiles('#file', ['humango_threshold.zwo', 'humango_vo2.fit', 'sweetspot.mrc'].map(f => __dirname + '/fixtures/' + f)); await wait(300);
  assert.match(await text('#view'), /Threshold 3x10/);
  await page.click('.wk >> nth=2'); await shot('workout'); await page.click('#dlg [data-close]');

  // A short ERG workout from start to finish
  await page.click('#type'); await page.fill('#n', 'Mini'); await page.fill('#t', '8s 50%, 8s 100%, 60s 60%'); await page.click('#ok'); await page.click('#go');
  await wait(4000);
  assert.equal(await F(() => fake.target), 125); assert.equal(await text('#tgt'), '125'); assert.equal(await F(() => fake.awake), true, 'screen kept on');
  await page.click('[data-adj="1"]'); await page.click('[data-adj="1"]'); await wait(300);
  assert.equal(await F(() => fake.target), 135); assert.match(await text('#tgtSub'), /\+10 W from plan/);
  await wait(6000);
  assert.equal(await F(() => fake.target), 260, 'offset carries into the next interval'); await shot('live-erg'); await fits('live landscape');
  await page.setViewportSize({ width: 744, height: 1060 }); await wait(400); await shot('live-portrait'); await fits('live portrait'); for (const [w, h] of [[1133, 620], [1133, 744], [1366, 950], [1024, 680]]) { await page.setViewportSize({ width: w, height: h }); await wait(150); await fits(`live ${w}x${h}`); } await page.setViewportSize({ width: 1133, height: 690 });
  await page.click('#tgtBox'); await page.click('#reset'); await page.click('#dlg [data-close]'); await wait(8000);
  assert.equal(await F(() => fake.target), 150);

  // Dropout: reconnects by itself (after one failed try) and restores ERG
  await F(() => { fake.failConnects = 1; fake.kickr.drop(); }); await wait(3500);
  assert.equal(await F(() => fake.target), 150, 'ERG restored after dropout');
  // Another app steals control
  await F(() => fake.steal()); await F(() => { fake.target = 0; }); await wait(2500);
  assert.equal(await F(() => fake.target), 150, 'ERG restored after losing control');
  // Auto-pause
  await F(() => { fake.cadence = 0; }); await wait(4500); const t1 = await text('#clk'); await wait(2000); assert.equal(await text('#clk'), t1); assert.match(await text('#note'), /Start pedalling/);
  await shot('live-note');
  await F(() => { fake.cadence = 90; }); await wait(2000); assert.notEqual(await text('#clk'), t1);
  // +1 min, intensity, skip to the end
  await page.click('#tgtBox'); await page.click('[data-int="1"]'); await shot('adjust'); await page.click('#dlg [data-close]'); await wait(300); assert.equal(await F(() => fake.target), 152); // 150 x 1.01, rounded
  await page.click('[data-do=skip]'); await wait(1500); assert.match(await text('#msg'), /Workout done/); assert.equal(await text('#tgt'), '125');
  // Two minutes is the least that uploads, so make this ride long enough
  await F(() => { const p = performance.now.bind(performance); window.__skew = 0; performance.now = () => p() + window.__skew; });
  for (let i = 0; i < 40; i++) { await F(() => { window.__skew += 3000; }); await wait(230); }
  await page.click('[data-do=end]'); await page.click('#s'); await wait(500);
  await shot('summary'); // Strava is unreachable: the ride waits, and goes by itself when the connection returns, once
  await page.waitForFunction(() => /Waiting for Strava/.test(document.querySelector('#sv').textContent)); assert.equal(cloud.uploads, 0);
  cloud.stravaDown = false; await F(() => dispatchEvent(new Event('online'))); await page.waitForSelector('#sv.done'); await shot('summary-uploaded');
  assert.equal(await page.getAttribute('#sv a', 'href'), 'https://www.strava.com/activities/987'); assert.equal(cloud.uploads, 1);
  await F(() => dispatchEvent(new Event('online'))); await wait(500); assert.equal(cloud.uploads, 1, 'never uploaded twice');
  const nums = await F(() => [...document.querySelectorAll('.stats b')].every(b => b.scrollWidth <= b.clientWidth + 1)); assert.ok(nums);
  assert.deepEqual((await F(() => fake.writes)).at(-1), [1], 'control released'); assert.equal(await F(() => fake.awake), false, 'screen may sleep again');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]); const fit = path.join(shots || '/tmp', 'e2e.fit'); await dl.saveAs(fit);
  assert.match(dl.suggestedFilename(), /IndoorRide\.fit$/);
  const { fitDecode } = await import(root + '/src/core.js'); const m = fitDecode(new Uint8Array(fs.readFileSync(fit)));
  assert.ok(m.filter(x => x.global === 20).length > 20); assert.ok(m.find(x => x.global === 20).v[3] === 120);

  // Treadmill run, then a crash mid-session
  await page.click('[data-tab=train]'); await page.click('[data-mode=run]'); await wait(13000);
  assert.equal(await text('#beltV'), '5.6'); await shot('live-run'); await fits('run');
  await page.reload(); await wait(1500);
  assert.match(await text('#devs'), /KICKR CORE 2 1A2B/, 'known devices reconnect on load');
  await page.click('[data-tab=history]'); await wait(300); assert.match(await text('#view'), /indoor run/); assert.match(await text('#view'), /Mini/); await shot('history');

  // Free ride by gradient, and a run with no treadmill where speed is typed in
  await page.click('[data-tab=train]'); await page.click('[data-mode=hill]'); await wait(500); await page.click('[data-adj="1"]'); await wait(400);
  assert.deepEqual((await F(() => fake.writes)).at(-1), [0x11, 0, 0, 150, 0, 40, 51]); await page.click('[data-do=end]'); await page.click('#d');
  await page.click('[data-dev=treadmill]'); await page.click('#off'); await page.click('[data-mode=run]'); await page.click('#f'); await wait(2500);
  // Nothing paired: no invented speed, but the clock runs
  assert.equal(await text('#beltV'), '--'); assert.equal(await text('#main'), '--'); assert.notEqual(await text('#clk'), '0:00'); assert.equal(await text('#second'), '0.00'); await shot('live-run-manual'); await fits('manual run');
  await page.click('[data-adj="1"]'); await wait(300); assert.equal(await text('#beltV'), '3.0'); await page.click('[data-adj="1"]'); await wait(1300); assert.equal(await text('#beltV'), '3.1'); await page.click('[data-do=end]'); await page.click('#d');
  assert.deepEqual(await F(() => fake.violations.filter(v => v === 'overlap')), []);

  // A planned run from the calendar, with intervals.icu unreachable: the stored plan still works
  cloud.icuDown = true; await page.click('[data-tab=train]'); await page.click('#lib'); await page.click('#sync'); await wait(400); await page.click('.wk >> nth=1'); await page.click('#go'); await page.click('#f'); await wait(3500);
  assert.match(await text('#tgt'), /5\.6 mph/); assert.equal(await text('#main'), '--'); assert.equal(await text('#mainSub'), ''); await shot('live-run-blind'); await page.click('[data-adj="1"]'); await wait(300); assert.match(await text('#mainSub'), /On target/); await shot('live-run-plan'); await fits('planned run');
  await page.setViewportSize({ width: 744, height: 1060 }); await wait(400); await shot('live-run-portrait'); await fits('run portrait'); await page.setViewportSize({ width: 1133, height: 690 });
  await page.click('[data-do=end]'); await page.click('#d');
  // Nothing secret in the backup or the log
  await page.click('[data-tab=settings]'); await page.click('#log'); assert.doesNotMatch(await page.inputValue('#dlg textarea'), /goodkey|aaaaaaaa|tok/); await page.click('#dlg [data-close]');
  const [bk] = await Promise.all([page.waitForEvent('download'), page.click('#bk')]); await bk.saveAs('/tmp/it-bk.json'); assert.doesNotMatch(fs.readFileSync('/tmp/it-bk.json', 'utf8'), /goodkey|aaaaaaaa|"tok"|"ref"/);
  await wait(200); await shot('settings-end');

  assert.deepEqual(errors.filter(x => !/Failed to load resource/.test(x)), []);
  console.log('e2e passed'); await browser.close(); srv.close();
})().catch(e => { console.error(e); process.exit(1); });
