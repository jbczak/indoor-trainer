import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as C from '../src/core.js';
const eq = assert.deepEqual, near = (a, b, e = 0.01) => assert.ok(Math.abs(a - b) <= e, `${a} vs ${b}`);
const fx = n => C.importWorkout(fs.readFileSync(new URL('fixtures/' + n, import.meta.url)), n);
const le = (...a) => Uint8Array.from(a);

test('bike data', () => {
  const p = C.parseBike(le(0x44, 0, 0xb2, 0x0c, 0xb4, 0, 0xfa, 0));
  eq([p.speedKmh, p.cadence, p.power], [32.5, 90, 250]);
  // a DataView over part of a buffer, as Web Bluetooth delivers it
  const buf = le(9, 9, 0x44, 0, 0xb2, 0x0c, 0xb4, 0, 0xfa, 0);
  assert.equal(C.parseBike(new DataView(buf.buffer, 2)).power, 250);
  assert.equal(C.parseBike(le(0x44)), null);
  assert.equal(C.parseBike(le(0x44, 0, 0xb2)).speedKmh, null);
});
test('treadmill data with KingSmith steps', () => {
  const f = 1 << 2 | 1 << 7 | 1 << 10 | 1 << 13;
  const t = C.parseTreadmill(le(f & 255, f >> 8, 0x1a, 4, 0xe8, 3, 0, 80, 0, 0, 0, 0, 0x59, 1, 0xd2, 4, 0));
  eq([t.speedKmh, t.distanceM, t.elapsedS, t.steps], [10.5, 1000, 345, 1234]);
});
test('heart rate, power, rsc, walkingpad', () => {
  eq(C.parseHeartRate(le(0x16, 0x48, 0, 4, 0x10, 3)), { bpm: 72, contact: true });
  eq(C.parseHeartRate(le(1, 0x2c, 1)), { bpm: 300, contact: null });
  assert.equal(C.parseHeartRate(le(1, 0x2c)), null);
  eq(C.parseCyclingPower(le(0x20, 0, 0xd2, 0, 0x64, 0, 0, 4)), { power: 210, crankRevs: 100, crankTime: 1024 });
  const c = new C.CadenceCalc();
  c.update(100, 1024); near(c.update(103, 3072), 90);
  c.update(65535, 65000); near(c.update(1, (65000 + 1365) & 0xffff), 90.02, 0.1);
  for (let i = 0; i < 4; i++) c.update(1, (65000 + 1365) & 0xffff);
  assert.equal(c.rpm, 0);
  near(C.parseRSC(le(2, 0, 3, 0xaa)).speedKmh, 10.8);
  assert.equal(C.parseWalkingPad(le(0xf8, 0xa2, 1, 0x3c, 1, 0, 0, 0x7d, 0, 0, 0x25, 0, 2, 0, 0, 0, 0, 0xfd)).speedKmh, 6);
});
test('control commands', () => {
  eq(C.FTMS.setPower(1200), [5, 0xb0, 4]);
  eq(C.FTMS.setGrade(4.5), [0x11, 0, 0, 0xc2, 1, 40, 51]);
  eq(C.FTMS.setGrade(-2), [0x11, 0, 0, 0x38, 0xff, 40, 51]);
  eq(C.WAHOO.setPower(200), [0x42, 0xc8, 0]);
  eq(C.parseControlResponse(le(0x80, 5, 1)), { op: 5, code: 1, ok: true });
  assert.equal(C.parseControlResponse(le(5, 1)), null);
  assert.equal(C.parsePowerRange(le(0, 0, 0xd0, 7, 1, 0)).max, 2000);
});
test('zwo', () => {
  const w = fx('humango_threshold.zwo');
  eq([w.name, w.sport, w.steps.length, C.totalDuration(w)], ['Threshold 3x10', 'bike', 10, 4020]);
  eq([w.steps[1].cadence, w.steps[2].cadence, w.steps[8].start], [90, 85, null]);
  eq([w.steps[9].start.v, w.steps[9].end.v], [0.6, 0.3]);
  eq([w.steps[1].cues[0].text, w.steps[3].cues[0]], ['Settle in', { at: 0, text: 'Rep two' }]);
  const r = fx('run_intervals.zwo');
  assert.equal(r.steps.length, 12);
  const p = new C.Player(r, 250, 15); p.advance(310);
  near(p.state().speedKmh, 15.75); assert.equal(p.state().power, null);
});
test('erg, mrc, fit', () => {
  const m = fx('sweetspot.mrc');
  eq([m.name, m.steps.length, m.steps[1].end, C.totalDuration(m)], ['Sweet Spot 2x15', 4, null, 2400]);
  const e = fx('watts.erg');
  eq([e.name, e.steps.length, e.steps[0].end], ['watts', 2, { v: 200, u: 'w' }]);
  const f = fx('humango_vo2.fit');
  eq([f.name, f.steps.length, C.totalDuration(f)], ['Humango VO2', 11, 2100]);
  eq([f.steps[0].start.v, f.steps[0].end.v, f.steps[1].start], [0.5, 0.7, { v: 310, u: 'w' }]);
  for (const [t, n] of [['', 'x.pdf'], ['garbage', 'a.fit'], ['<workout_file><workout></workout></workout_file>', 'a.zwo']])
    assert.throws(() => C.importWorkout(new TextEncoder().encode(t), n));
});
test('typed workouts', () => {
  const w = C.parseTyped('10m 50-70%, 4x(8m 97%, 4m 55%)\n5 min 150w; 1h30m free', 'x');
  eq([w.steps.length, C.totalDuration(w)], [11, 600 + 4 * 720 + 300 + 5400]);
  eq([w.steps[0].end.v, w.steps[9].start], [0.7, { v: 150, u: 'w' }]);
  assert.equal(C.parseTyped('3x30s 120%', 'x').steps.length, 3);
  near(C.parseTyped('5m 6mph', 'x', 'run').steps[0].start.v, 9.656);
  for (const bad of ['', 'hello', '5m', '2x(5m 50%', '5m 50%)', '0m 50%']) assert.throws(() => C.parseTyped(bad, 'x'), bad);
});
test('player', () => {
  const s = C.step, w = { steps: [s('warmup', 100, { v: .5, u: 'ftp' }, { v: 1, u: 'ftp' }), s('active', 60, { v: 300, u: 'w' }, null, { cues: [{ at: 5, text: 'Go' }] }), s('free', 30, null)] };
  const p = new C.Player(w, 200, 12);
  assert.equal(p.state().power, 100); p.advance(50); assert.equal(p.state().power, 150);
  p.offset = -10; p.intensity = 110; assert.equal(p.state().power, 155); p.offset = 0; p.intensity = 100;
  p.extend(60); eq([p.total, p.state().power, p.state().left], [250, 150, 60]);
  p.advance(60); assert.equal(p.state().power, 150); p.advance(25); assert.equal(p.state().power, 175);
  p.skip(); p.advance(6); eq([p.state().power, p.state().cue, p.state().left], [300, 'Go', 54]);
  p.extend(60); eq([p.state().left, p.total], [114, 310]);
  p.back(); p.back(); assert.ok(p.elapsed < 160);
  p.elapsed = 285; assert.equal(p.state().power, null); assert.ok(!p.state().done);
  p.advance(100); assert.ok(p.state().done);
  p.offset = -999; p.elapsed = 0; assert.equal(p.state().power, 0);
});
test('throttle and metrics', () => {
  const t = new C.ErgThrottle();
  eq([[200, 0], [201, 1], [202, 2], [202, 5], [202, 12], [null, 14], [202, 15]].map(a => t.shouldSend(...a)), [true, false, true, false, true, false, true]);
  const m = new C.Metrics();
  m.set('hr', 150, 0, C.SRC.strap); m.set('hr', 90, 1, C.SRC.trainer); assert.equal(m.get('hr', 1), 150);
  m.set('hr', 95, 7, C.SRC.trainer); assert.equal(m.get('hr', 7), 95); assert.equal(m.get('hr', 20), null);
});
function ride(sport = 'bike', n = 600) {
  const s = C.newSession(sport, 'Test', 1765600000000, { ftp: 250, weightKg: 75 }), m = new C.Metrics();
  for (let i = 1; i <= n; i++) {
    if (sport === 'bike') { m.set('power', 200, i, 1); m.set('cadence', 90, i, 1); } else m.set('speedKmh', 10, i, 2);
    m.set('hr', 140 + i % 10, i, 4);
    C.recordSample(s, m, i, s.start + i * 1000 + (i > n / 2 ? 60000 : 0), 200);
    if (i === n / 2) C.markLap(s, 'Interval');
  }
  return s;
}
test('summary', () => {
  const r = ride(), s = C.summarize(r);
  eq([s.avgPower, s.np, s.timer, s.avgCad, s.kcal, s.maxHr], [200, 200, 600, 90, 120, 149]); near(s.tss, 10.667);
  assert.ok(s.avgSpeed * 3.6 > 30 && s.avgSpeed * 3.6 < 38);
  eq(C.lapRanges(r).length, 2); near(C.summarize(ride('run', 360)).dist, 1000, 0.5); assert.equal(C.bestPower(r, 60), 200);
  assert.equal(C.paceFromKmh(12), '5:00'); near(C.kmhFromPace('8:00', true), 12.07); assert.equal(C.clock(3725), '1:02:05'); assert.equal(C.zone(1.04), 4);
});
test('fit export', async () => {
  for (const sport of ['bike', 'run']) {
    const f = C.exportFit(ride(sport)), m = C.fitDecode(f);
    assert.equal(C.fitCrc(f), 0);
    assert.equal(m.filter(x => x.global === 20).length, 600);
    assert.equal(m.filter(x => x.global === 19).length, 2);
    const s = m.find(x => x.global === 18).v;
    eq([s[5], s[6], s[8], s[7]], [sport === 'bike' ? 2 : 1, sport === 'bike' ? 6 : 1, 600000, 660000]);
    if (process.env.FIT_SDK) {
      const { Decoder, Stream } = await import(process.env.FIT_SDK);
      const d = new Decoder(Stream.fromByteArray(f));
      assert.ok(d.isFIT() && d.checkIntegrity());
      const { messages, errors } = d.read();
      assert.equal(errors.length, 0);
      console.log(messages.sessionMesgs[0]);
      eq([messages.recordMesgs.length, messages.lapMesgs.length], [600, 2]);
    }
  }
});
test('built-ins', () => { const t = C.estimatedTSS(C.BUILT_INS[0], 250); assert.ok(t > 60 && t < 110); assert.equal(C.estimatedTSS(C.BUILT_INS[3], 250), null); });
