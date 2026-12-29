// Pure logic with no browser or Bluetooth dependency: packet parsers, workout importers,
// the workout player, recording maths and the FIT codec. Tested in Node (tests/core.test.mjs).

// ---------- Bytes ----------

/** Little-endian reader. Reads past the end return null, because devices do send short packets. */
export class Reader {
  constructor(data) {
    this.b = data instanceof DataView ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : data instanceof Uint8Array ? data : new Uint8Array(data);
    this.i = 0;
  }
  uint(n) {
    if (this.b.length - this.i < n) return null;
    let v = 0;
    for (let k = 0; k < n; k++) v += this.b[this.i + k] * 2 ** (8 * k);
    this.i += n;
    return v;
  }
  u8() { return this.uint(1); }
  u16() { return this.uint(2); }
  u24() { return this.uint(3); }
  u32() { return this.uint(4); }
  s16() { const v = this.uint(2); return v === null ? null : v > 32767 ? v - 65536 : v; }
}
const scale = (v, d) => (v === null ? null : v / d);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const le16 = v => [v & 0xff, (v >> 8) & 0xff];

// ---------- Bluetooth packets ----------

/** FTMS Indoor Bike Data (0x2AD2). */
export function parseBike(data) {
  const r = new Reader(data), f = r.u16();
  if (f === null) return null;
  const has = b => (f & (1 << b)) !== 0, o = {};
  if (!has(0)) o.speedKmh = scale(r.u16(), 100); // bit 0 is "more data": 0 means speed is present
  if (has(1)) r.u16();
  if (has(2)) o.cadence = scale(r.u16(), 2);
  if (has(3)) r.u16();
  if (has(4)) o.distanceM = r.u24();
  if (has(5)) o.resistance = r.s16();
  if (has(6)) o.power = r.s16();
  if (has(7)) r.s16();
  if (has(8)) { r.u16(); r.u16(); r.u8(); }
  if (has(9)) o.hr = r.u8() || null;
  return o;
}

/** FTMS Treadmill Data (0x2ACD). Bit 13 is KingSmith's step-count extension. */
export function parseTreadmill(data) {
  const r = new Reader(data), f = r.u16();
  if (f === null) return null;
  const has = b => (f & (1 << b)) !== 0, o = {};
  if (!has(0)) o.speedKmh = scale(r.u16(), 100);
  if (has(1)) r.u16();
  if (has(2)) o.distanceM = r.u24();
  if (has(3)) { o.incline = scale(r.s16(), 10); r.s16(); }
  if (has(4)) { r.u16(); r.u16(); }
  if (has(5)) r.u8();
  if (has(6)) r.u8();
  if (has(7)) { r.u16(); r.u16(); r.u8(); }
  if (has(8)) o.hr = r.u8() || null;
  if (has(9)) r.u8();
  if (has(10)) o.elapsedS = r.u16();
  if (has(11)) r.u16();
  if (has(12)) { r.s16(); r.s16(); }
  if (has(13)) o.steps = r.u16();
  return o;
}

/** Heart Rate Measurement (0x2A37): Polar H10, COROS and every other standard strap. */
export function parseHeartRate(data) {
  const r = new Reader(data), f = r.u8();
  if (f === null) return null;
  const bpm = f & 1 ? r.u16() : r.u8();
  if (bpm === null) return null;
  return { bpm, contact: f & 4 ? (f & 2) !== 0 : null };
}

/** Cycling Power Measurement (0x2A63). */
export function parseCyclingPower(data) {
  const r = new Reader(data), f = r.u16(), power = r.s16();
  if (f === null || power === null) return null;
  const has = b => (f & (1 << b)) !== 0, o = { power };
  if (has(0)) r.u8();
  if (has(2)) r.u16();
  if (has(4)) { r.u32(); r.u16(); }
  if (has(5)) { o.crankRevs = r.u16(); o.crankTime = r.u16(); }
  return o;
}

/** Running Speed and Cadence (0x2A53). */
export function parseRSC(data) {
  const r = new Reader(data);
  r.u8();
  const s = r.u16(), c = r.u8();
  return s === null ? null : { speedKmh: (s / 256) * 3.6, cadence: c };
}

/** Turns cumulative crank counters into rpm, with 16-bit wraparound. */
export class CadenceCalc {
  constructor() { this.revs = null; this.time = null; this.stale = 0; this.rpm = 0; }
  update(revs, time) {
    const pr = this.revs, pt = this.time;
    this.revs = revs; this.time = time;
    if (pr === null) return this.rpm;
    const dr = (revs - pr) & 0xffff, dt = (time - pt) & 0xffff;
    if (!dr || !dt) {
      if (++this.stale >= 4) this.rpm = 0; // about 2 to 4 s without a pedal stroke
      return this.rpm;
    }
    this.stale = 0;
    const rpm = (dr * 60 * 1024) / dt;
    if (rpm < 250) this.rpm = rpm;
    return this.rpm;
  }
}

/** FTMS control point (0x2AD9) commands. */
export const FTMS = {
  requestControl: () => [0x00],
  reset: () => [0x01],
  setPower: w => [0x05, ...le16(clamp(Math.round(w), 0, 32767))],
  start: () => [0x07],
  setGrade: pct => [0x11, 0, 0, ...le16(Math.round(clamp(pct, -40, 40) * 100)), 40, 51],
};
export const FTMS_RESULT = { 1: 'ok', 2: 'not supported', 3: 'invalid value', 4: 'failed', 5: 'control not permitted' };
export function parseControlResponse(data) {
  const r = new Reader(data);
  if (r.u8() !== 0x80) return null;
  const op = r.u8(), code = r.u8();
  return code === null ? null : { op, code, ok: code === 1 };
}
export function parsePowerRange(data) {
  const r = new Reader(data), min = r.s16(), max = r.s16(), step = r.u16();
  return step === null ? null : { min, max, step };
}

/** Wahoo's own control characteristic, used only if the trainer hides FTMS. */
export const WAHOO = {
  unlock: () => [0x20, 0xee, 0xfc],
  setPower: w => [0x42, ...le16(clamp(Math.round(w), 0, 65535))],
  simMode: kg => [0x43, ...le16(Math.round(kg * 100)), ...le16(40), ...le16(510)],
  setGrade: pct => [0x46, ...le16(Math.round(((clamp(pct / 100, -1, 1) + 1) * 65535) / 2))],
};

/** KingSmith's older WalkingPad protocol (service 0xFE00). It answers only when asked. */
export const WALKINGPAD_STATUS_REQUEST = [0xf7, 0xa2, 0x00, 0x00, 0xa2, 0xfd];
export function parseWalkingPad(data) {
  const b = new Reader(data).b;
  if (b.length < 15 || b[0] !== 0xf8 || b[1] !== 0xa2 || b[b.length - 1] !== 0xfd) return null;
  return { speedKmh: b[3] / 10 };
}

// ---------- Workouts ----------
// A workout is { id, name, description, sport: 'bike'|'run', steps, builtIn? }.
// A step is { kind, duration, start, end, cadence, cues }. start === null means free ride.
// A target is { v, u } with u one of: ftp (fraction), w (watts), thr (fraction of threshold speed), kmh.

let idSeq = 0;
export const newId = () => Date.now().toString(36) + '-' + (idSeq++).toString(36) + Math.random().toString(36).slice(2, 6);
const T = (v, u) => ({ v, u });
export function step(kind, duration, start, end = null, extra = {}) {
  return { kind, duration, start, end, cadence: null, cues: [], ...extra };
}
export function resolveTarget(t, ftp, thrKmh) {
  return t.u === 'ftp' ? t.v * ftp : t.u === 'thr' ? t.v * thrKmh : t.v;
}
export function stepValue(s, t, ftp, thrKmh) {
  if (!s.start) return null;
  const a = resolveTarget(s.start, ftp, thrKmh);
  if (!s.end || !(s.duration > 0)) return a;
  return a + (resolveTarget(s.end, ftp, thrKmh) - a) * clamp(t / s.duration, 0, 1);
}
/** Intensity relative to threshold (1 = FTP or threshold speed), for colours and profiles. */
export function stepIntensity(s, t, ftp, thrKmh) {
  const v = stepValue(s, t, ftp, thrKmh);
  if (v === null) return null;
  return s.start.u === 'thr' || s.start.u === 'kmh' ? v / thrKmh : v / ftp;
}
export const totalDuration = w => w.steps.reduce((a, s) => a + s.duration, 0);

export function estimatedTSS(w, ftp) {
  if (w.sport !== 'bike' || !(ftp > 0)) return null;
  const p = [];
  for (const s of w.steps) for (let i = 0; i < Math.round(s.duration); i++) p.push(stepValue(s, i, ftp, 1) ?? 0.55 * ftp);
  return p.length ? tss(p.length, normalizedPower(p), ftp) : 0;
}

export function importWorkout(bytes, filename) {
  const ext = (filename.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  const base = filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || 'Workout';
  const b = new Uint8Array(bytes);
  const text = () => new TextDecoder().decode(b);
  // Trust the content before the extension: iPad downloads are sometimes renamed.
  if (b.length > 12 && String.fromCharCode(...b.subarray(8, 12)) === '.FIT') return parseFitWorkout(b, base);
  if (ext === 'fit') throw new Error('This is not a valid .fit file.');
  const t = text();
  if (/<workout_file/i.test(t)) return parseZwo(t, base);
  if (/\[course data\]/i.test(t)) return parseErg(t, base);
  if (['zwo', 'xml', 'erg', 'mrc'].includes(ext)) throw new Error(`The .${ext} file has no workout in it.`);
  throw new Error('Unsupported file. Use a .zwo, .fit, .erg or .mrc workout.');
}

const unescapeXml = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Zwift .zwo. */
export function parseZwo(xml, fallback = 'Workout') {
  xml = xml.replace(/<!--[\s\S]*?-->/g, '');
  const wm = xml.match(/<workout(?:\s[^>]*)?>([\s\S]*?)<\/workout>/i);
  if (!wm) throw new Error('The workout file has no steps.');
  const head = xml.slice(0, wm.index) + xml.slice(wm.index + wm[0].length);
  const field = n => unescapeXml(head.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i'))?.[1] ?? '').trim();
  const sport = field('sportType').toLowerCase() === 'run' ? 'run' : 'bike';
  const target = v => v === null ? null
    : sport === 'run' ? T(v, v > 3 ? 'kmh' : 'thr') : T(v, v > 3 ? 'w' : 'ftp');
  const steps = [];
  let range = null;
  const tagRe = /<([a-z_]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/gi;
  for (let m; (m = tagRe.exec(wm[1]));) {
    const a = {};
    for (const x of m[2].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[x[1].toLowerCase()] = unescapeXml(x[2] ?? x[3]);
    const num = (...ks) => {
      for (const k of ks) { const v = a[k]; if (v !== undefined && v.trim() !== '' && Number.isFinite(+v)) return +v; }
      return null;
    };
    const dur = num('duration') ?? 0;
    const cad = num('cadence');
    const at = steps.length;
    const add = (kind, d, s, e, c = cad) => { if (d > 0) steps.push(step(kind, d, s, e, { cadence: c })); };
    switch (m[1].toLowerCase()) {
      case 'warmup': {
        const lo = num('powerlow', 'power') ?? 0.5;
        add('warmup', dur, target(lo), target(num('powerhigh', 'power') ?? lo)); break;
      }
      case 'cooldown': { // tools disagree on low/high order; a cooldown always descends
        const x = num('powerlow', 'power') ?? 0.5, y = num('powerhigh', 'power') ?? x;
        add('cooldown', dur, target(Math.max(x, y)), target(Math.min(x, y))); break;
      }
      case 'ramp': {
        const lo = num('powerlow') ?? 0.5, hi = num('powerhigh') ?? lo;
        add(lo <= hi ? 'active' : 'recovery', dur, target(lo), target(hi)); break;
      }
      case 'steadystate': case 'solidstate': {
        const p = num('power', 'powerlow') ?? 0.6;
        add(p > 3 ? 'steady' : p >= 0.85 ? 'active' : p < 0.6 ? 'recovery' : 'steady', dur, target(p), null); break;
      }
      case 'intervalst': {
        const n = Math.max(Math.trunc(num('repeat') ?? 1), 1);
        const on = target(num('onpower', 'poweronhigh', 'poweronlow') ?? 1);
        const off = target(num('offpower', 'powerofflow', 'poweroffhigh') ?? 0.5);
        for (let i = 0; i < n; i++) {
          add('active', num('onduration') ?? 60, on, null);
          add('recovery', num('offduration') ?? 60, off, null, num('cadenceresting'));
        }
        break;
      }
      case 'freeride': case 'maxeffort': add('free', dur, null, null); break;
      case 'textevent': case 'textnotification': {
        // Offsets are relative to the enclosing element, which may have become several steps.
        let t = num('timeoffset') ?? 0;
        if (a.message && range) for (let i = range[0]; i < range[1]; i++) {
          if (t < steps[i].duration || i === range[1] - 1) { steps[i].cues.push({ at: t, text: a.message }); break; }
          t -= steps[i].duration;
        }
        continue;
      }
      default: continue;
    }
    range = steps.length > at ? [at, steps.length] : null;
  }
  if (!steps.length) throw new Error('The workout file has no steps.');
  return { id: newId(), name: field('name') || fallback, description: field('description'), sport, steps };
}

/** .erg (minutes, watts) and .mrc (minutes, % FTP). */
export function parseErg(text, fallback = 'Workout') {
  let name = fallback, description = '', pct = false, inData = false;
  const pts = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(), up = line.toUpperCase();
    if (!line) continue;
    if (up.startsWith('[')) { inData = up.startsWith('[COURSE DATA]'); continue; }
    if (inData) {
      const p = line.split(/[\s,]+/).map(Number);
      if (p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) pts.push(p);
    } else if (up.startsWith('FILE NAME')) name = line.split('=').slice(1).join('=').trim() || name;
    else if (up.startsWith('DESCRIPTION')) description = line.split('=').slice(1).join('=').trim();
    else if (up.includes('PERCENT')) pct = true;
  }
  const target = v => (pct ? T(v / 100, 'ftp') : T(v, 'w'));
  const steps = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const d = (pts[i + 1][0] - pts[i][0]) * 60;
    if (d > 0.5) steps.push(step('steady', d, target(pts[i][1]), Math.abs(pts[i + 1][1] - pts[i][1]) < 0.01 ? null : target(pts[i + 1][1])));
  }
  if (!steps.length) throw new Error('The workout file has no steps.');
  return { id: newId(), name, description, sport: 'bike', steps };
}

/** Structured workout .fit files, as sent to Garmin head units. */
export function parseFitWorkout(bytes, fallback = 'Workout') {
  const msgs = fitDecode(bytes);
  let name = fallback, sport = 'bike';
  const raw = [];
  for (const m of msgs) {
    if (m.global === 26) {
      if (m.s[8]) name = m.s[8];
      if (m.v[4] !== undefined) sport = m.v[4] === 1 || m.v[4] === 11 ? 'run' : 'bike';
    } else if (m.global === 27) raw.push({ index: m.v[254] ?? raw.length, name: m.s[0] || m.s[8], dt: m.v[1], dv: m.v[2], tt: m.v[3], tv: m.v[4], lo: m.v[5], hi: m.v[6], int: m.v[7] });
  }
  if (!raw.length) throw new Error(msgs.some(m => m.global === 20)
    ? 'This .fit is a recorded activity, not a planned workout.' : 'The workout file has no steps.');
  raw.sort((a, b) => a.index - b.index);
  const steps = [], pos = {};
  for (const r of raw) {
    if (r.dt === 6) { // repeat until steps complete: dv = first step, tv = total repetitions
      const from = pos[r.dv ?? 0];
      if (from === undefined || !(r.tv > 1)) continue;
      const block = steps.slice(from);
      for (let i = 1; i < Math.min(r.tv, 200); i++) steps.push(...block.map(s => ({ ...s })));
      continue;
    }
    pos[r.index] = steps.length;
    const s = fitStep(r, sport);
    if (s.duration > 0) steps.push(s);
  }
  if (!steps.length) throw new Error('The workout file has no steps.');
  return { id: newId(), name, description: '', sport, steps };
}
function fitStep(r, sport) {
  const kind = { 1: 'recovery', 4: 'recovery', 2: 'warmup', 3: 'cooldown' }[r.int] || 'active';
  // Steps that end on a lap press, distance or heart rate have no fixed time, so use an estimate.
  let duration = 300, approx = true, distanceM = null;
  if ((r.dt === 0 || r.dt === undefined) && r.dv !== undefined) { duration = r.dv / 1000; approx = false; }
  if (r.dt === 1 && r.dv > 0) {
    duration = Math.round((r.dv / 100 / 1000) * (sport === 'run' ? 330 : 110));
    if (sport === 'run') { distanceM = r.dv / 100; approx = false; }
  }
  let start = null, end = null;
  const { lo, hi } = r;
  if (r.tt === 4) {
    if (lo > 0 || hi > 0) {
      const a = lo ?? hi, b = hi ?? lo;
      const t = v => (v > 1000 ? T(v - 1000, 'w') : T(v / 100, sport === 'run' ? 'thr' : 'ftp'));
      const same = a > 1000 === b > 1000;
      start = same ? t(Math.round((a + b) / 2)) : t(a);
      if ((kind === 'warmup' || kind === 'cooldown') && a > 0 && b > 0 && a !== b && same) {
        const up = kind === 'warmup';
        start = t(up ? Math.min(a, b) : Math.max(a, b));
        end = t(up ? Math.max(a, b) : Math.min(a, b));
      }
    } else if (r.tv > 0) start = T([0, 0.5, 0.65, 0.83, 0.98, 1.13, 1.3, 1.5][Math.min(r.tv, 7)], sport === 'run' ? 'thr' : 'ftp');
  } else if (r.tt === 0 && (lo > 0 || hi > 0)) start = T((((lo ?? hi) + (hi ?? lo)) / 2 / 1000) * 3.6, 'kmh');
  if (sport === 'run' && start?.u === 'w') { start = null; end = null; } // running power has no speed equivalent
  if (sport === 'bike' && (!start || start.u === 'kmh')) start = T(kind === 'active' ? 0.75 : 0.55, 'ftp');
  const cues = r.name ? [{ at: 0, text: r.name }] : [];
  if (approx) cues.push({ at: cues.length ? 10 : 0, text: 'No fixed time in the plan. Use Skip or +1 min.' });
  return step(kind, duration, start, end, distanceM ? { cues, distanceM } : { cues });
}

// ---------- intervals.icu ----------

const mid = t => (t.value ?? ((t.start ?? t.end) + (t.end ?? t.start)) / 2);
const icuUnits = t => String(t.units || '').toLowerCase();
/** An intervals.icu pace as speed. Units vary, so each is converted; percentages are of threshold speed. */
function icuSpeed(v, units) {
  if (!(v > 0)) return null;
  if (units.includes('zone')) return null;
  if (units.includes('%')) return T(v / 100, 'thr');
  if (units.includes('km/h') || units === 'kph') return T(v, 'kmh');
  if (units.includes('mph')) return T(v * KM_PER_MI, 'kmh');
  if (units === 'm/s' || (!units && v < 12)) return T(v * 3.6, 'kmh');
  const per = /100m|100y|500m/.test(units) ? null : /mi/.test(units.split('/')[1] || '') ? KM_PER_MI : 1;
  if (!per) return null;
  return T((per * 3600) / (units.startsWith('min') ? v * 60 : v), 'kmh');
}
function icuPower(v, units) {
  if (!(v > 0) || units.includes('zone') || units.includes('mmp')) return null;
  return units.includes('%') ? T(v / 100, 'ftp') : T(v, 'w');
}
export const icuSport = type => (/run/i.test(type || '') ? 'run' : /ride|cycl|bike|velomobile/i.test(type || '') ? 'bike' : null);

/** A planned workout from an intervals.icu calendar event, or null for sports this app does not play. */
export function parseIcuEvent(ev) {
  const sport = icuSport(ev.type);
  if (!sport || !ev.id) return null;
  const doc = ev.workout_doc || {}, convert = sport === 'run' ? icuSpeed : icuPower;
  const steps = [];
  const range = t => (t.value != null ? `${Math.round(t.value)}` : `${Math.round(Math.min(t.start, t.end))} to ${Math.round(Math.max(t.start, t.end))}`);
  const add = s => {
    if (Array.isArray(s.steps) && s.steps.length) {
      const n = Math.min(Math.max(Math.trunc(s.reps || 1), 1), 200);
      for (let i = 0; i < n && steps.length < 1000; i++) s.steps.forEach(add);
      return;
    }
    // The plan's own percentages come first, so they follow the FTP and threshold pace set in this app.
    // Zones have no number of their own, so those use the values intervals.icu worked out.
    let start = null, end = null;
    for (const t of sport === 'run' ? [s.pace, s._pace] : [s.power, s._power]) {
      if (!t || start) continue;
      const u = icuUnits(t);
      start = convert(mid(t), u);
      if (start && s.ramp && t.start > 0 && t.end > 0) { start = convert(t.start, u); end = convert(t.end, u); }
    }
    const hr = s._hr || s.hr, hrBpm = hr && (s._hr || icuUnits(hr) === 'bpm') ? `Heart rate ${range(hr)}` : null;
    let note = !start && hrBpm ? hrBpm : null;
    if (!start && sport === 'bike' && !s.freeride && !s.maxeffort) start = T(0.65, 'ftp');
    if (s.freeride || s.maxeffort) { start = null; end = null; if (s.maxeffort) note = 'Maximum effort'; }
    const metres = s.distance > 0 ? s.distance : null;
    const kmh = start && sport === 'run' ? (start.u === 'kmh' ? start.v : null) : null;
    let duration = s.duration > 0 ? s.duration : metres ? metres / ((kmh || (sport === 'run' ? 11 : 32)) / 3.6) : 0;
    if (!(duration > 0)) { if (!s.until_lap_press) return; duration = 300; }
    if (s.until_lap_press) note = [note, 'Skip when ready'].filter(Boolean).join('. ');
    const f = start && start.u === 'ftp' ? start.v : start && start.u === 'thr' ? start.v : null;
    const kind = s.warmup ? 'warmup' : s.cooldown ? 'cooldown' : !start ? 'free' : s.intensity === 'recovery' || s.intensity === 'rest' ? 'recovery' : f === null ? 'steady' : f >= 0.85 ? 'active' : f < 0.6 ? 'recovery' : 'steady';
    const cad = s.cadence ? Math.round(mid(s.cadence)) : null;
    const o = { cadence: cad || null, cues: s.text ? [{ at: 0, text: String(s.text) }] : [] };
    if (note) o.note = note;
    if (hrBpm) o.hrMax = Math.max(hr.value ?? 0, hr.start ?? 0, hr.end ?? 0);
    if (metres && !(s.duration > 0) && sport === 'run') o.distanceM = metres;
    steps.push(step(kind, duration, start, end, o));
  };
  (doc.steps || []).forEach(add);
  if (!steps.length && ev.workout_file_base64) { // no native steps: use the .zwo that came with the event
    try { steps.push(...parseZwo(new TextDecoder().decode(Uint8Array.from(atob(ev.workout_file_base64), c => c.charCodeAt(0)))).steps); } catch { /* text only */ }
  }
  const plain = !steps.length;
  if (plain) steps.push(step('free', ev.moving_time > 0 ? ev.moving_time : 1800, null, null, { note: 'No steps in the plan' }));
  return { id: 'icu-' + ev.id, name: String(ev.name || (sport === 'run' ? 'Planned run' : 'Planned ride')), description: String(ev.description || doc.description || ''), sport, steps, date: String(ev.start_date_local || '').slice(0, 10), plain };
}

/** Typed workouts, e.g. "10m 50-70%, 4x(8m 97%, 4m 55%), 5m 150w". */
export function parseTyped(text, name, sport = 'bike') {
  const src = text.replace(/[×*]/g, 'x').replace(/[–—]/g, '-').replace(/\n/g, ',').toLowerCase();
  let i = 0;
  const ws = () => { while (/[\s,;+]/.test(src[i] || '')) i++; };
  const eat = re => { re.lastIndex = i; const m = re.exec(src); if (m) i = re.lastIndex; return m; };
  const fail = () => { throw new Error(`I couldn't read “${src.slice(i, i + 24).trim() || 'the end'}”.`); };
  function block(nested) {
    const out = [];
    for (;;) {
      ws();
      if (i >= src.length) { if (nested) throw new Error('A bracket is not closed.'); return out; }
      if (src[i] === ')') { if (!nested) fail(); i++; return out; }
      const rep = eat(/(\d+)\s*x\s*/y);
      if (rep) {
        const n = +rep[1];
        if (n < 1 || n > 100) throw new Error('Repeats must be between 1 and 100.');
        const inner = src[i] === '(' ? (i++, block(true)) : [one()];
        for (let k = 0; k < n; k++) out.push(...inner.map(s => ({ ...s })));
      } else out.push(one());
      if (out.length > 500) throw new Error('That is more than 500 steps.');
    }
  }
  function one() {
    let sec = 0, any = false;
    for (let m; (m = eat(/\s*(\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/y));) {
      any = true; sec += +m[1] * (m[2][0] === 'h' ? 3600 : m[2][0] === 'm' ? 60 : 1);
    }
    if (!any || !(sec > 0)) fail();
    ws(); eat(/(?:at|@)\s*/y);
    if (eat(/free(?:\s*ride)?/y)) return step('free', sec, null);
    const m = eat(/(\d+(?:\.\d+)?)\s*(%|w|km\/?h|kph|mph)?\s*(?:(?:-|to)\s*(\d+(?:\.\d+)?)\s*)?(%|watts|w|km\/?h|kph|mph)(?![a-z])/y);
    if (!m) fail();
    const unit = m[4];
    if (sport === 'bike' && /k|mph/.test(unit)) throw new Error('Use % or w for bike workouts.');
    if (sport === 'run' && unit[0] === 'w') throw new Error('Use %, km/h or mph for run workouts.');
    const t = v => unit === '%' ? T(v / 100, sport === 'run' ? 'thr' : 'ftp') : unit[0] === 'w' ? T(v, 'w') : T(unit === 'mph' ? v * KM_PER_MI : v, 'kmh');
    const a = +m[1], b = m[3] === undefined ? null : +m[3];
    const pct = unit === '%' ? a : null;
    const kind = b !== null ? (b >= a ? 'warmup' : 'cooldown') : pct === null ? 'steady' : pct >= 85 ? 'active' : pct < 60 ? 'recovery' : 'steady';
    return step(kind, sec, t(a), b === null ? null : t(b));
  }
  const steps = block(false);
  if (!steps.length) throw new Error('Type at least one step.');
  return { id: newId(), name: name || 'My workout', description: '', sport, steps };
}

export const BUILT_INS = (() => {
  const f = v => T(v, 'ftp'), r = v => T(v, 'thr');
  const rep = (n, a, b) => Array.from({ length: n }, (_, i) => (i < n - 1 ? [a, b] : [a])).flat();
  const make = (id, name, description, sport, steps) => ({ id, name, description, sport, steps: steps.map(s => ({ ...s })), builtIn: true });
  const vo2 = () => Array.from({ length: 8 }, () => [step('active', 30, f(1.2)), step('recovery', 30, f(0.5))]).flat();
  return [
    make('b-ftp', 'FTP builder 4 x 8', '4 x 8 min at 97% FTP with 4 min recoveries.', 'bike', [
      step('warmup', 600, f(0.45), f(0.7)), ...rep(4, step('active', 480, f(0.97)), step('recovery', 240, f(0.55))), step('cooldown', 480, f(0.6), f(0.4))]),
    make('b-vo2', 'VO2 30/30s', '3 sets of 8 x 30 s at 120%, 30 s at 50%.', 'bike', [
      step('warmup', 720, f(0.45), f(0.75)), ...vo2(), step('recovery', 300, f(0.5)), ...vo2(), step('recovery', 300, f(0.5)), ...vo2(), step('cooldown', 600, f(0.6), f(0.4))]),
    make('b-end', 'Endurance 60', 'Steady zone 2 with two cadence lifts.', 'bike', [
      step('warmup', 600, f(0.45), f(0.65)), step('steady', 900, f(0.68)), step('steady', 300, f(0.7), null, { cadence: 100 }),
      step('steady', 900, f(0.68)), step('steady', 300, f(0.7), null, { cadence: 100 }), step('cooldown', 600, f(0.6), f(0.4))]),
    make('b-run', 'Treadmill tempo', '3 x 8 min at 90% of threshold speed.', 'run', [
      step('warmup', 600, r(0.65), r(0.78)), ...rep(3, step('active', 480, r(0.9)), step('recovery', 120, r(0.65))), step('cooldown', 300, r(0.65))]),
  ];
})();

/** Plays a workout against a clock. advance(1) is called once per moving second. */
export class Player {
  constructor(workout, ftp, thrKmh) {
    Object.assign(this, { workout, ftp, thrKmh, elapsed: 0, offset: 0, intensity: 100 });
    let t = 0;
    this.starts = workout.steps.map(s => { const x = t; t += s.duration; return x; });
    this.total = t;
  }
  indexAt(t) { let i = this.starts.length - 1; while (i > 0 && this.starts[i] > t) i--; return i; }
  /** Steps set by distance move forward with the metres covered, not with time. */
  advance(dt, metres = 0) {
    const i = this.indexAt(this.elapsed), s = this.workout.steps[i];
    if (s.distanceM > 0) dt = Math.min((metres / s.distanceM) * s.duration, Math.max(0, this.starts[i] + s.duration - this.elapsed));
    this.elapsed = Math.min(this.elapsed + dt, this.total);
  }
  skip() { const i = this.indexAt(this.elapsed); this.elapsed = i + 1 < this.starts.length ? this.starts[i + 1] : this.total; }
  back() {
    const i = this.indexAt(this.elapsed);
    this.elapsed = this.elapsed - this.starts[i] < 3 && i > 0 ? this.starts[i - 1] : this.starts[i];
  }
  /** Adds time to the current step only, so later steps keep their planned length. */
  extend(sec) {
    const i = this.indexAt(this.elapsed), s = this.workout.steps[i], into = this.elapsed - this.starts[i];
    // Split at this moment: the played part stays, an extra block is inserted at the current target.
    const v = stepValue(s, into, this.ftp, this.thrKmh);
    const held = v === null ? null : T(v, s.start.u === 'thr' || s.start.u === 'kmh' ? 'kmh' : 'w');
    let steps;
    if (s.distanceM > 0) steps = [{ ...s, duration: s.duration + sec, distanceM: (s.distanceM * (s.duration + sec)) / s.duration }];
    else if (!s.end) steps = [{ ...s, duration: s.duration + sec }];
    else {
      const parts = [];
      if (into > 0) parts.push({ ...s, duration: into, end: held });
      parts.push({ ...s, duration: sec, start: held, end: null, cues: [] });
      if (s.duration - into > 0) parts.push({ ...s, duration: s.duration - into, start: held, cues: [] });
      steps = parts;
    }
    const all = [...this.workout.steps];
    all.splice(i, 1, ...steps);
    this.workout = { ...this.workout, steps: all };
    let t = 0;
    this.starts = all.map(x => { const y = t; t += x.duration; return y; });
    this.total = t;
  }
  state() {
    const done = this.elapsed >= this.total, steps = this.workout.steps;
    const i = done ? steps.length - 1 : this.indexAt(this.elapsed), s = steps[i];
    const into = done ? s.duration : this.elapsed - this.starts[i];
    const raw = done ? null : stepValue(s, into, this.ftp, this.thrKmh);
    const isSpeed = s.start && (s.start.u === 'thr' || s.start.u === 'kmh');
    return {
      index: i, step: s, next: steps[i + 1] || null, into, left: Math.max(0, s.duration - into),
      leftM: s.distanceM > 0 ? s.distanceM * Math.max(0, 1 - into / s.duration) : null,
      totalLeft: Math.max(0, this.total - this.elapsed), done,
      planned: raw !== null && !isSpeed ? Math.round(raw) : null,
      power: raw !== null && !isSpeed ? Math.max(0, Math.round((raw * this.intensity) / 100) + this.offset) : null,
      speedKmh: raw !== null && isSpeed ? (raw * this.intensity) / 100 : null,
      cue: s.cues.filter(c => into >= c.at && into < c.at + 10).pop()?.text || null,
    };
  }
}

/** Sends an ERG target when it moves by 2 W or more, or every 10 s as a keep-alive. */
export class ErgThrottle {
  constructor() { this.reset(); }
  reset() { this.last = null; this.at = -Infinity; }
  shouldSend(target, now, force = false) {
    if (target === null) { this.reset(); return false; }
    if (!force && this.last !== null && Math.abs(target - this.last) < 2 && now - this.at < 10) return false;
    this.last = target; this.at = now;
    return true;
  }
}

// ---------- Metrics and maths ----------

export const SRC = { trainer: 1, treadmill: 2, strap: 4 };
/** Latest readings. Better sources win while fresh; anything older than 5 s is dropped. */
export class Metrics {
  constructor() { this.r = {}; this.stale = 5; }
  set(key, v, now, src) {
    if (v === null || v === undefined || !Number.isFinite(v)) return;
    const c = this.r[key];
    if (!c || src >= c.src || now - c.at > this.stale) this.r[key] = { v, at: now, src };
  }
  get(key, now) { const c = this.r[key]; return c && now - c.at <= this.stale ? c.v : null; }
}

export function normalizedPower(w) {
  if (!w.length) return 0;
  if (w.length < 30) return w.reduce((a, b) => a + b, 0) / w.length;
  let sum = 0, acc = 0, n = 0;
  for (let i = 0; i < w.length; i++) {
    sum += w[i];
    if (i >= 30) sum -= w[i - 30];
    if (i >= 29) { acc += (sum / 30) ** 4; n++; }
  }
  return (acc / n) ** 0.25;
}
export const tss = (sec, np, ftp) => (ftp > 0 ? ((sec * np * (np / ftp)) / (ftp * 3600)) * 100 : 0);

/** Flat-road speed (m/s) for a power. A trainer's own speed is flywheel speed, meaningless in ERG. */
export function virtualSpeed(power, massKg) {
  if (!(power > 0)) return 0;
  const roll = 0.004 * massKg * 9.81, aero = 0.5 * 1.225 * 0.32;
  let v = 8;
  for (let i = 0; i < 30; i++) {
    const nv = v - (aero * v ** 3 + roll * v - power) / (3 * aero * v * v + roll);
    if (Math.abs(nv - v) < 1e-6) return nv;
    v = Math.max(nv, 0.1);
  }
  return v;
}
/** Zone 1 to 7 from a fraction of FTP (Coggan). */
/** Zone 1 to 7 from a fraction of FTP, or of threshold speed for runs, where the easy zones sit much closer to threshold. */
export const zone = (f, sport = 'bike') => (sport === 'run' ? [0.775, 0.877, 0.943, 1.0, 1.034, 1.115] : [0.56, 0.76, 0.91, 1.06, 1.21, 1.51]).filter(x => f >= x).length + 1;

// ---------- Heart rate guard ----------
/** True when a step belongs to at least five unbroken minutes of zone 2. Short recoveries between intervals never count. */
export function zone2Step(w, i, ftp, thrKmh, limit) {
  const easy = s => {
    if (!s.start) return w.sport === 'run' && s.hrMax > 0 && s.hrMax <= limit + 5; // a run set by heart rate only
    const m = (stepIntensity(s, 0, ftp, thrKmh) + stepIntensity(s, s.duration, ftp, thrKmh)) / 2;
    return zone(m, w.sport) === 2;
  };
  if (!w.steps[i] || !easy(w.steps[i])) return false;
  let a = i, b = i, sum = w.steps[i].duration;
  while (a > 0 && easy(w.steps[a - 1])) sum += w.steps[--a].duration;
  while (b + 1 < w.steps.length && easy(w.steps[b + 1])) sum += w.steps[++b].duration;
  return sum >= 300;
}
/**
 * Lowers the target while heart rate is over the limit, and gives it back slowly once it is well under.
 * Heart rate answers effort after about a minute, so it works on a 15 s average with a wait between changes.
 */
export class HrGuard {
  constructor(sport) { Object.assign(this, { sport, on: false, cut: 0, in: 0, wait: 0, hr: [] }); }
  set(on) { Object.assign(this, { on, cut: 0, in: 0, wait: 0, hr: [] }); }
  /** Once a second. active: in zone 2 work. followed: the runner has set the belt to the last suggestion. Returns -1, 1 or 0. */
  update(hr, limit, active, followed = true) {
    if (!this.on || !active) { this.in = 0; this.hr = []; return 0; }
    this.in++; if (this.wait > 0) this.wait--;
    if (!(hr > 0)) { this.hr = []; return 0; } // no reading: hold what is set
    this.hr.push(hr); if (this.hr.length > 15) this.hr.shift();
    if (this.hr.length < 15 || this.in < 60 || this.wait > 0) return 0;
    const avg = this.hr.reduce((a, b) => a + b, 0) / 15, was = this.cut;
    if (avg > limit && !followed) return 0;
    if (avg > limit) { this.cut = Math.min(this.cut + (avg >= limit + 5 ? 0.05 : 0.03), 0.3); this.wait = this.sport === 'run' ? 60 : 40; }
    else if (avg < limit - 5 && this.cut > 0) { this.cut = Math.max(this.cut - 0.02, 0); this.wait = 60; }
    return Math.sign(was - this.cut);
  }
  get atFloor() { return this.cut >= 0.3 - 1e-9; }
}

// ---------- Fitness trends ----------
/**
 * Steady minutes of one session: { x: watts or km/h, h: heart rate }. The first ten minutes are left out because
 * heart rate is still climbing, and so is any minute whose effort moved or that follows a different effort.
 */
export function steadyMinutes(ses) {
  const out = [], sm = ses.samples, get = q => (ses.sport === 'bike' ? q.p : q.v === null ? null : q.v * 3.6);
  let before = null;
  for (let i = 0; i + 60 <= sm.length; i += 60) {
    const m = sm.slice(i, i + 60), x = m.map(get), h = m.map(q => q.h);
    if (x.some(v => v === null) || h.some(v => !(v > 0))) { before = null; continue; }
    const mean = a => a.reduce((p, q) => p + q, 0) / a.length, X = mean(x), halves = Math.abs(mean(x.slice(0, 30)) - mean(x.slice(30)));
    if (i >= 600 && X > 0 && halves <= X * 0.06 && before !== null && Math.abs(before - X) <= X * 0.08) out.push({ x: X, h: mean(h) });
    before = X;
  }
  return out;
}
/**
 * Heart rate at one easy effort, per session, over time. The effort is the middle of the athlete's own zone 2 minutes.
 * A session needs five minutes within 10% of it. Small differences in effort are evened out by assuming that
 * heart rate changes about half as much, in percent, as effort does.
 */
export function heartTrend(sessions, sport, ftp, thrKmh, now = Date.now()) {
  const thr = sport === 'bike' ? ftp : thrKmh, all = [];
  for (const s of sessions) {
    if (s.sport !== sport || s.demo || !s.sum || s.start < now - 84 * 864e5) continue;
    const m = steadyMinutes(s).filter(q => zone(q.x / thr, sport) === 2);
    if (m.length >= 5) all.push({ s, m });
  }
  if (!all.length) return { ref: null, points: [], change: null };
  const xs = all.flatMap(a => a.m.map(q => q.x)).sort((a, b) => a - b), mid = xs[xs.length >> 1];
  const ref = sport === 'bike' ? Math.round(mid / 5) * 5 : mid, points = [];
  for (const { s, m } of all) {
    const near = m.filter(q => Math.abs(q.x / ref - 1) <= 0.1);
    if (near.length >= 5) points.push({ at: s.start, id: s.id, hr: near.reduce((a, q) => a + q.h * (1 + 0.5 * (ref / q.x - 1)), 0) / near.length, minutes: near.length });
  }
  points.sort((a, b) => a.at - b.at);
  // Three latest weeks against everything before them, with at least two sessions on each side.
  const cutAt = now - 21 * 864e5, late = points.filter(p => p.at >= cutAt), early = points.filter(p => p.at < cutAt), mean = a => a.reduce((q, p) => q + p.hr, 0) / a.length;
  return { ref, points, change: late.length > 1 && early.length > 1 ? mean(late) - mean(early) : null };
}
/** Recorded seconds in each of the last n weeks, Monday first, oldest week first. */
export function weeklyTime(sessions, n = 12, now = Date.now()) {
  const d = new Date(now), week = k => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) - 7 * k).getTime();
  const out = Array.from({ length: n }, (_, i) => ({ start: week(n - 1 - i), end: week(n - 2 - i), bike: 0, run: 0 }));
  for (const s of sessions) { const w = !s.demo && s.sum && out.find(k => s.start >= k.start && s.start < k.end); if (w) w[s.sport] += s.sum.timer; }
  return out;
}
/** Zone 1 to 5 from a fraction of maximum heart rate. */
export const hrZone = f => [0.6, 0.7, 0.8, 0.9].filter(x => f >= x).length + 1;

export const KM_PER_MI = 1.609344;
export const clock = t => {
  const s = Math.max(0, Math.floor(t + 1e-6)), h = Math.floor(s / 3600), p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`;
};
export const paceFromKmh = (kmh, miles = false) => (kmh > 0.5 ? clock(Math.round((miles ? KM_PER_MI : 1) * 3600 / kmh)) : '--:--');
export const kmhFromPace = (s, miles = false) => {
  const m = String(s).trim().match(/^(\d{1,2}):([0-5]\d)$/), sec = m ? +m[1] * 60 + +m[2] : 0;
  return sec > 0 ? ((miles ? KM_PER_MI : 1) * 3600) / sec : null;
};

// ---------- Recording ----------
// A session is { id, sport, name, start (ms), samples, laps:[{i,name}], ftp, weightKg, workoutName }.
// A sample is { t (ms), s (timer seconds), p, c, h, v (m/s), d (metres), g (target watts) }.

export const newSession = (sport, name, start, settings, workoutName = null) => ({
  id: newId(), sport, name, start, samples: [], laps: [{ i: 0, name: null }], ftp: settings.ftp, weightKg: settings.weightKg, workoutName,
});
export function recordSample(ses, m, now, dateMs, targetPower = null) {
  const last = ses.samples[ses.samples.length - 1];
  const p = m.get('power', now), kmh = m.get('speedKmh', now), c = m.get('cadence', now);
  let v = null;
  if (ses.sport === 'bike') { if (p !== null) v = virtualSpeed(p, ses.weightKg + 9); } else if (kmh !== null) v = kmh / 3.6;
  const smp = {
    t: dateMs, s: (last?.s ?? 0) + 1, p: ses.sport === 'bike' && p !== null ? Math.max(0, Math.round(p)) : null,
    c: c === null ? null : Math.round(c), h: m.get('hr', now), v, d: (last?.d ?? 0) + (v ?? 0), g: targetPower,
  };
  ses.samples.push(smp);
  return smp;
}
export function markLap(ses, name) {
  const last = ses.laps[ses.laps.length - 1];
  if (last.i >= ses.samples.length) last.name = name ?? last.name; // no zero-length laps
  else ses.laps.push({ i: ses.samples.length, name });
}
export function lapRanges(ses) {
  return ses.laps.map((l, k) => ({ from: l.i, to: ses.laps[k + 1]?.i ?? ses.samples.length, name: l.name })).filter(r => r.to > r.from);
}
export function summarize(ses, from = 0, to = ses.samples.length) {
  const x = ses.samples.slice(from, to), first = x[0], last = x[x.length - 1], prev = ses.samples[from - 1];
  const nums = k => x.map(s => s[k]).filter(v => v !== null && v !== undefined);
  const avg = a => (a.length ? a.reduce((p, q) => p + q, 0) / a.length : null), max = a => a.reduce((p, q) => Math.max(p, q), 0);
  const timer = (last?.s ?? 0) - (prev?.s ?? 0), dist = Math.max(0, (last?.d ?? 0) - (prev?.d ?? 0));
  const p = nums('p'), h = nums('h').filter(v => v > 0), c = nums('c').filter(v => v > 0), v = nums('v');
  const o = {
    start: first ? first.t - 1000 : ses.start, end: last?.t ?? ses.start, timer, dist,
    avgPower: null, maxPower: null, np: null, ifac: null, tss: null, kj: null,
    avgHr: h.length ? Math.round(avg(h)) : null, maxHr: h.length ? max(h) : null, avgCad: c.length ? Math.round(avg(c)) : null,
    avgSpeed: timer > 0 ? dist / timer : 0, maxSpeed: max(v),
  };
  if (p.some(w => w > 0)) {
    const np = normalizedPower(p);
    Object.assign(o, { avgPower: Math.round(avg(p)), maxPower: max(p), np: Math.round(np), kj: p.reduce((a, b) => a + b, 0) / 1000 });
    if (ses.ftp > 0) { o.ifac = np / ses.ftp; o.tss = tss(p.length, np, ses.ftp); }
  }
  // Cycling: kcal is close to kJ of work. Running: about 1 kcal per kg per km.
  o.kcal = Math.round(ses.sport === 'bike' ? o.kj ?? 0 : (ses.weightKg * dist) / 1000);
  return o;
}
export function bestPower(ses, sec) {
  const p = ses.samples.map(s => s.p ?? 0);
  if (p.length < sec) return null;
  let sum = 0, best = 0;
  p.forEach((w, i) => { sum += w - (i >= sec ? p[i - sec] : 0); if (i >= sec - 1) best = Math.max(best, sum); });
  return Math.round(best / sec);
}

// ---------- FIT ----------

export const FIT_EPOCH = 631065600;
const CRC = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];
export function fitCrc(bytes) {
  let crc = 0;
  for (const b of bytes) {
    let t = CRC[crc & 15]; crc = ((crc >> 4) & 0xfff) ^ t ^ CRC[b & 15];
    t = CRC[crc & 15]; crc = ((crc >> 4) & 0xfff) ^ t ^ CRC[(b >> 4) & 15];
  }
  return crc;
}
const FT = { enum: [0x00, 1, 0xff], u8: [0x02, 1, 0xff], u16: [0x84, 2, 0xffff], u32: [0x86, 4, 0xffffffff], u32z: [0x8c, 4, 0] };

export function exportFit(ses) {
  const out = [], defs = {};
  const define = (local, global, fields) => {
    out.push(0x40 | local, 0, 0, ...le16(global), fields.length);
    for (const [n, t] of fields) out.push(n, FT[t][1], FT[t][0]);
    defs[local] = fields;
  };
  const write = (local, vals) => {
    if (vals.length !== defs[local].length) throw new Error('FIT field count mismatch');
    out.push(local);
    defs[local].forEach(([, t], k) => {
      const [, size, invalid] = FT[t], v = vals[k];
      let n = v === null || v === undefined || !Number.isFinite(v) ? invalid : clamp(Math.round(v), 0, t === 'u32z' ? 0xffffffff : invalid - 1);
      for (let j = 0; j < size; j++) { out.push(n % 256); n = Math.floor(n / 256); }
    });
  };
  const ts = ms => Math.floor(ms / 1000) - FIT_EPOCH;
  const { samples } = ses, total = summarize(ses), start = ts(total.start), end = ts(total.end);
  const sport = ses.sport === 'bike' ? 2 : 1, sub = ses.sport === 'bike' ? 6 : 1; // indoor cycling, treadmill

  define(0, 0, [[0, 'enum'], [1, 'u16'], [2, 'u16'], [3, 'u32z'], [4, 'u32']]);
  write(0, [4, 255, 1, Math.floor(ses.start / 1000) % 0x7fffffff, start]);
  define(1, 21, [[253, 'u32'], [0, 'enum'], [1, 'enum']]);
  write(1, [start, 0, 0]);
  define(2, 20, [[253, 'u32'], [3, 'u8'], [4, 'u8'], [5, 'u32'], [6, 'u16'], [7, 'u16']]);
  let prev = null;
  for (const s of samples) {
    const t = ts(s.t);
    if (prev !== null && t <= prev) continue; // one record per second
    if (prev !== null && t - prev > 3) { write(1, [prev, 0, 4]); write(1, [t - 1, 0, 0]); } // paused
    prev = t;
    write(2, [t, s.h, s.c, s.d * 100, s.v === null ? null : s.v * 1000, s.p]);
  }
  write(1, [end, 0, 4]);

  define(3, 19, [[254, 'u16'], [253, 'u32'], [2, 'u32'], [7, 'u32'], [8, 'u32'], [9, 'u32'], [0, 'enum'], [1, 'enum'], [25, 'enum'], [39, 'enum'],
    [15, 'u8'], [16, 'u8'], [19, 'u16'], [20, 'u16'], [11, 'u16'], [17, 'u8'], [13, 'u16']]);
  const laps = lapRanges(ses);
  laps.forEach((r, i) => {
    const s = summarize(ses, r.from, r.to);
    write(3, [i, ts(s.end), ts(s.start), s.end - s.start, s.timer * 1000, s.dist * 100, 9, 1, sport, sub,
      s.avgHr, s.maxHr, s.avgPower, s.maxPower, s.kcal, s.avgCad, s.avgSpeed * 1000]);
  });
  define(4, 18, [[254, 'u16'], [253, 'u32'], [2, 'u32'], [7, 'u32'], [8, 'u32'], [9, 'u32'], [5, 'enum'], [6, 'enum'], [11, 'u16'], [16, 'u8'],
    [17, 'u8'], [18, 'u8'], [20, 'u16'], [21, 'u16'], [25, 'u16'], [26, 'u16'], [0, 'enum'], [1, 'enum'], [28, 'enum'], [34, 'u16'],
    [35, 'u16'], [36, 'u16'], [45, 'u16'], [14, 'u16'], [15, 'u16']]);
  write(4, [0, end, start, total.end - total.start, total.timer * 1000, total.dist * 100, sport, sub, total.kcal, total.avgHr,
    total.maxHr, total.avgCad, total.avgPower, total.maxPower, 0, laps.length, 8, 1, 0, total.np,
    total.tss === null ? null : total.tss * 10, total.ifac === null ? null : total.ifac * 1000,
    ses.sport === 'bike' && ses.ftp > 0 ? ses.ftp : null, total.avgSpeed * 1000, total.maxSpeed * 1000]);
  define(5, 34, [[253, 'u32'], [0, 'u32'], [1, 'u16'], [2, 'enum'], [3, 'enum'], [4, 'enum'], [5, 'u32']]);
  write(5, [end, total.timer * 1000, 1, 0, 26, 1, end - new Date(total.end).getTimezoneOffset() * 60]);

  const n = out.length;
  const head = [14, 0x20, ...le16(2132), n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255, 0x2e, 0x46, 0x49, 0x54];
  const file = Uint8Array.from([...head, ...le16(fitCrc(head))].concat(out, [0, 0]));
  const crc = fitCrc(file.subarray(0, file.length - 2));
  file.set(le16(crc), file.length - 2);
  return file;
}
export function fitName(ses) {
  const d = new Date(ses.start), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}-Indoor${ses.sport === 'bike' ? 'Ride' : 'Run'}.fit`;
}

const FSIZE = { 0x00: 1, 0x01: 1, 0x02: 1, 0x0a: 1, 0x0d: 1, 0x83: 2, 0x84: 2, 0x8b: 2, 0x85: 4, 0x86: 4, 0x8c: 4, 0x88: 4 };
const FINVALID = { 0x00: 0xff, 0x01: 0x7f, 0x02: 0xff, 0x83: 0x7fff, 0x84: 0xffff, 0x85: 0x7fffffff, 0x86: 0xffffffff };
/** Decodes data messages into { global, v: numbers by field, s: strings by field }. */
export function fitDecode(b) {
  if (b.length < 14 || String.fromCharCode(...b.subarray(8, 12)) !== '.FIT') throw new Error('This is not a valid .fit file.');
  const cut = () => { throw new Error('The .fit file is cut short.'); };
  let i = b[0];
  const end = Math.min(i + b[4] + b[5] * 256 + b[6] * 65536 + b[7] * 16777216, b.length), defs = {}, out = [];
  while (i < end) {
    const h = b[i++], compressed = (h & 0x80) !== 0, local = compressed ? (h >> 5) & 3 : h & 15;
    if (!compressed && h & 0x40) {
      if (i + 5 > end) cut();
      const big = b[i + 1] === 1, global = big ? b[i + 2] * 256 + b[i + 3] : b[i + 2] + b[i + 3] * 256, n = b[i + 4], fields = [];
      i += 5;
      for (let k = 0; k < n; k++, i += 3) { if (i + 3 > end) cut(); fields.push([b[i], b[i + 1], b[i + 2]]); }
      let dev = 0;
      if (h & 0x20) { const nd = b[i++]; for (let k = 0; k < nd; k++, i += 3) { if (i + 3 > end) cut(); dev += b[i + 1]; } }
      defs[local] = { global, big, fields, dev };
      continue;
    }
    const d = defs[local];
    if (!d) throw new Error('The .fit file is damaged.');
    const m = { global: d.global, v: {}, s: {} };
    for (const [num, size, type] of d.fields) {
      if (i + size > b.length) cut();
      const x = b.subarray(i, i + size);
      i += size;
      if ((type & 31) === 7) { const z = x.indexOf(0), s = new TextDecoder().decode(z < 0 ? x : x.subarray(0, z)); if (s) m.s[num] = s; continue; }
      const n = FSIZE[type];
      if (!n || size < n) continue;
      let v = 0;
      for (let k = 0; k < n; k++) v += x[d.big ? n - 1 - k : k] * 2 ** (8 * k);
      if (v !== FINVALID[type]) m.v[num] = v;
    }
    i += d.dev;
    out.push(m);
  }
  return out;
}
