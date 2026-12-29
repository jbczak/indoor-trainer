import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/core.js';
import * as N from '../src/cloud.js';
const eq = assert.deepEqual, near = (a, b, e = 0.02) => assert.ok(Math.abs(a - b) <= e, `${a} vs ${b}`);
const ride = { id: 7, type: 'VirtualRide', name: 'Threshold', start_date_local: '2026-12-29T00:00:00', workout_doc: { steps: [
  { warmup: true, ramp: true, duration: 600, power: { start: 40, end: 75, units: '%ftp' }, _power: { start: 100, end: 188, units: 'w' } },
  { reps: 3, steps: [{ duration: 600, power: { start: 95, end: 101, units: '%ftp' }, cadence: { value: 90, units: 'rpm' }, text: 'Hold' }, { duration: 300, power: { value: 2, units: 'power_zone' }, _power: { start: 130, end: 150, units: 'w' } }] },
  { duration: 60, freeride: true }, { duration: 300, power: { value: 150, units: 'w' } }, { duration: 300, hr: { start: 70, end: 75, units: '%lthr' }, _hr: { start: 119, end: 128, units: 'bpm' } }] } };
const run = { id: 8, type: 'Run', name: 'Track', workout_doc: { steps: [
  { duration: 600, pace: { start: 330, end: 376, units: 'secs/km' } }, { reps: 2, steps: [{ distance: 1000, pace: { value: 100, units: '%pace' } }, { duration: 120, pace: { units: 'pace_zone', value: 1 }, _pace: { start: 2.5, end: 2.9, units: 'm/s' } }] },
  { duration: 300, hr: { start: 70, end: 80, units: '%hr' }, _hr: { start: 130, end: 148, units: 'bpm' } }, { duration: 60, pace: { value: 8, units: 'mins/mi' } }] } };

test('planned ride', () => {
  const w = C.parseIcuEvent(ride);
  eq([w.id, w.sport, w.date, w.steps.length, C.totalDuration(w)], ['icu-7', 'bike', '2026-12-29', 10, 3960]);
  eq([w.steps[0].kind, w.steps[0].start, w.steps[0].end], ['warmup', { v: .4, u: 'ftp' }, { v: .75, u: 'ftp' }]);
  near(w.steps[1].start.v, .98); eq([w.steps[1].end, w.steps[1].cadence, w.steps[1].cues[0].text], [null, 90, 'Hold']);
  eq([w.steps[2].start, w.steps[7].start, w.steps[8].start, w.steps[9].note], [{ v: 140, u: 'w' }, null, { v: 150, u: 'w' }, 'Heart rate 119 to 128']);
});
test('planned run, by time and by distance', () => {
  const w = C.parseIcuEvent(run);
  eq([w.sport, w.steps.length], ['run', 7]); near(w.steps[0].start.v, 3600 / 353); near(w.steps[2].start.v, 9.72); near(w.steps[6].start.v, 12.07);
  eq([w.steps[1].start, w.steps[1].distanceM, w.steps[5].start, w.steps[5].note], [{ v: 1, u: 'thr' }, 1000, null, 'Heart rate 130 to 148']);
  const p = new C.Player(w, 200, 12); p.advance(600);
  for (let i = 0; i < 100; i++) p.advance(1, 4);
  assert.equal(p.state().index, 1); near(p.state().leftM, 600, 1);
  for (let i = 0; i < 151; i++) p.advance(1, 4);
  assert.equal(p.state().index, 2);
});
test('other events', () => {
  assert.equal(C.parseIcuEvent({ id: 1, type: 'Swim' }), null);
  const t = C.parseIcuEvent({ id: 2, type: 'Run', moving_time: 2400 }); eq([t.plain, C.totalDuration(t)], [true, 2400]);
  const zwo = btoa('<workout_file><workout><SteadyState Duration="60" Power="0.7"/></workout></workout_file>');
  eq(C.parseIcuEvent({ id: 3, type: 'Ride', workout_file_base64: zwo }).steps[0].start, { v: .7, u: 'ftp' });
});

function server(handler) { const log = []; globalThis.fetch = async (url, o = {}) => { log.push([url, o]); const r = await handler(url, o, log); if (r === 'down') throw new TypeError('Load failed'); return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 }); }; return log; }
const file = { bytes: new Uint8Array([1]), filename: 'a.fit', name: 'Ride', externalId: 'x' };
const good = { id: '1', secret: 's', access: 'A', refresh: 'R', expires: Date.now() / 1000 + 9999 };
test('fetching the plan and numbers', async () => {
  const log = server(u => ({ body: u.includes('/events') ? [run, { id: 9, type: 'Swim' }, ride] : { icu_weight: 70, sportSettings: [{ types: ['Ride'], ftp: 260, max_hr: 180 }, { types: ['Run'], threshold_pace: 3.7, max_hr: 188 }] } }));
  eq((await N.fetchPlan('k')).map(w => w.id).sort(), ['icu-7', 'icu-8']);
  assert.equal(log[0][1].headers.Authorization, 'Basic ' + btoa('API_KEY:k')); assert.match(log[0][0], /athlete\/0\/events\?oldest=\d{4}-\d\d-\d\d&newest=/);
  const n = await N.fetchNumbers('k'); eq([n.ftp, n.maxHr, n.weightKg], [260, 188, 70]); near(n.thrKmh, 13.32);
  server(() => ({ status: 401 })); await assert.rejects(N.fetchPlan('bad'), { kind: 'auth' });
  server(() => 'down'); await assert.rejects(N.fetchPlan('k'), { kind: 'offline' });
});
test('Strava upload refreshes, polls and returns the activity', async () => {
  let n = 0, saved, up;
  const log = server((u, o) => u.endsWith('/token') ? { body: { access_token: 'B', refresh_token: 'R2', expires_at: 9e9 } } : o.method === 'POST' ? { body: { id: 5, id_str: '5' } } : { body: ++n < 2 ? { id: 5 } : { id: 5, activity_id: 99 } });
  assert.equal(await N.stravaUpload({ ...good, expires: 0 }, c => { saved = c; }, file, id => { up = id; }, 1), '99');
  eq([saved.access, saved.refresh, up], ['B', 'R2', '5']); assert.equal(log[1][1].headers.Authorization, 'Bearer B');
  assert.equal(log[1][1].body.get('trainer'), '1'); assert.equal(log[1][1].body.get('file').name, 'a.fit');
});
test('Strava upload edge cases', async () => {
  let log = server(() => ({ body: { id: 5, activity_id: 7 } }));
  assert.equal(await N.stravaUpload(good, () => {}, { ...file, uploadId: '5' }, () => assert.fail('sent twice'), 1), '7'); assert.ok(log.every(l => l[1].method !== 'POST'));
  server(() => ({ body: { id: 5, error: "a.fit duplicate of <a href='/activities/42'>x</a>" } })); assert.equal(await N.stravaUpload(good, () => {}, file, () => {}, 1), '42');
  server(() => ({ body: { id: 5, error: 'malformed' } })); await assert.rejects(N.stravaUpload(good, () => {}, file, () => {}, 1), { kind: 'rejected' });
  server(() => 'down'); await assert.rejects(N.stravaUpload(good, () => {}, file, () => {}, 1), { kind: 'offline' });
  let first = true; // a revoked token is refreshed once
  server(u => u.endsWith('/token') ? { body: { access_token: 'B', expires_at: 9e9 } } : first ? (first = false, { status: 401 }) : { body: { id: 5, activity_id: 8 } });
  assert.equal(await N.stravaUpload(good, () => {}, file, () => {}, 1), '8');
});
