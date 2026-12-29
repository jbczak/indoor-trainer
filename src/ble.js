// Web Bluetooth layer. One Device per role (trainer, treadmill, heart rate), each with its own
// reconnect loop. Written for Bluefy on iPad, and also works in Chrome on a computer or Android.
import {
  parseBike, parseTreadmill, parseHeartRate, parseCyclingPower, parseRSC, parseWalkingPad, CadenceCalc,
  FTMS, FTMS_RESULT, WAHOO, WALKINGPAD_STATUS_REQUEST, parseControlResponse, parsePowerRange,
} from './core.js';

const uuid = x => `0000${x}-0000-1000-8000-00805f9b34fb`;
const S = { ftms: uuid('1826'), power: uuid('1818'), hr: uuid('180d'), rsc: uuid('1814'), battery: uuid('180f'), pad: uuid('fe00') };
const C = {
  bike: uuid('2ad2'), treadmill: uuid('2acd'), control: uuid('2ad9'), status: uuid('2ada'), powerRange: uuid('2ad8'),
  power: uuid('2a63'), wahoo: 'a026e005-0a7d-4ab3-97fa-f1500f9feb8b', hr: uuid('2a37'), rsc: uuid('2a53'), battery: uuid('2a19'),
  padNotify: uuid('fe01'), padWrite: uuid('fe02'),
};
/** Services worth opening for each role, with the characteristics used in each. */
const PLAN = {
  trainer: [[S.ftms, [C.powerRange, C.bike, C.status, C.control]], [S.power, [C.power, C.wahoo]]],
  treadmill: [[S.ftms, [C.treadmill]], [S.rsc, [C.rsc]], [S.pad, [C.padNotify, C.padWrite]]],
  hr: [[S.hr, [C.hr]], [S.battery, [C.battery]]],
};
const FILTERS = {
  trainer: [{ services: [S.ftms] }, { services: [S.power] }, { namePrefix: 'KICKR' }, { namePrefix: 'Wahoo' }],
  treadmill: [{ services: [S.ftms] }, { services: [S.pad] }, { services: [S.rsc] }, { namePrefix: 'WalkingPad' }, { namePrefix: 'KS-' }, { namePrefix: 'KingSmith' }, { namePrefix: 'KINGSMITH' }],
  hr: [{ services: [S.hr] }, { namePrefix: 'Polar' }, { namePrefix: 'COROS' }],
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const timeout = (p, ms, what) => Promise.race([p, wait(ms).then(() => { throw new Error(`${what} timed out`); })]);

export const hasBluetooth = () => typeof navigator !== 'undefined' && !!navigator.bluetooth?.requestDevice;

/** Opens the system device picker. Must be called straight from a tap. */
export function pick(role, showAll = false) {
  const optionalServices = Object.values(S);
  return navigator.bluetooth.requestDevice(showAll ? { acceptAllDevices: true, optionalServices } : { filters: FILTERS[role], optionalServices });
}

export class Device {
  /** onEvent(type, value) types: state, bike, treadmill, hr, battery, ready, control-lost, log. */
  constructor(role, raw, onEvent) {
    Object.assign(this, { role, raw, onEvent, state: 'connecting', wanted: true, chars: {}, chain: Promise.resolve(), battery: null, range: null, error: null, gen: 0 });
    this.resetLink();
    this.onDrop = () => { if (this.wanted && this.state === 'connected') { this.log('Connection dropped'); this.run(); } };
    raw.addEventListener('gattserverdisconnected', this.onDrop);
  }
  get name() { return this.raw.name || { trainer: 'Trainer', treadmill: 'Treadmill', hr: 'Heart rate strap' }[this.role]; }
  get protocol() { return this.chars[C.control] ? 'FTMS' : this.chars[C.wahoo] ? 'Wahoo' : this.chars[C.treadmill] ? 'FTMS' : this.chars[C.padNotify] ? 'WalkingPad' : 'Bluetooth'; }
  get canControl() { return !!(this.chars[C.control] || this.chars[C.wahoo]); }
  log(m) { this.onEvent('log', `${this.name}: ${m}`); }
  setState(s) { if (this.state !== s) { this.state = s; this.onEvent('state', s); } }
  resetLink() {
    clearInterval(this.poll); clearTimeout(this.watch);
    this.settle?.(null);
    this.chars = {}; this.chain = Promise.resolve(); this.queue = []; this.pumping = false; this.hasControl = false;
    this.cadence = new CadenceCalc(); this.ftmsPower = false; this.ftmsCadence = false; this.ftmsSpeed = false; this.heard = false; this.seen = {}; this.simReady = false;
  }

  /** Connects, and keeps retrying with a growing delay until forget() is called. */
  async run() {
    const gen = ++this.gen, live = () => this.wanted && gen === this.gen;
    this.resetLink();
    this.setState('connecting');
    for (let n = 0; live(); n++) {
      try {
        await this.open(live);
        if (!live()) return;
        this.error = null;
        this.setState('connected');
        this.log(`Connected over ${this.protocol}`);
        if (this.role === 'treadmill') this.watchBelt();
        if (this.role === 'trainer') await this.takeControl();
        if (live()) this.onEvent('ready');
        return;
      } catch (e) {
        if (!live()) return;
        this.error = String(e?.message || e);
        this.log(`Connect attempt ${n + 1} failed: ${this.error}`);
        try { this.raw.gatt.disconnect(); } catch { /* already closed */ }
        this.resetLink();
        this.onEvent('state', this.state);
        await wait(Math.min(1000 * 2 ** n, 15000));
      }
    }
  }
  async open(live) {
    const server = await timeout(this.raw.gatt.connect(), 20000, 'Connecting');
    let usable = 0;
    if (this.role === 'treadmill') await wait(400); // KingSmith belts ignore subscriptions that come too soon
    for (const [su, cus] of PLAN[this.role]) {
      let svc;
      try { svc = await timeout(server.getPrimaryService(su), 8000, 'Reading the device'); } catch { continue; }
      for (const cu of cus) {
        if (!live()) return;
        let c;
        try { c = await timeout(svc.getCharacteristic(cu), 8000, 'Reading the device'); } catch { continue; }
        try {
          if (cu === C.powerRange) { this.range = parsePowerRange(await timeout(c.readValue(), 5000, 'Reading')); continue; }
          if (cu === C.battery) { this.battery = (await timeout(c.readValue(), 5000, 'Reading')).getUint8(0); this.onEvent('battery', this.battery); continue; }
          if (cu !== C.padWrite) {
            c.addEventListener('characteristicvaluechanged', e => { if (live()) this.data(cu, e.target.value); });
            await timeout(c.startNotifications(), 8000, 'Subscribing');
            if (this.role === 'treadmill') await wait(200);
          }
          this.chars[cu] = c;
          if ([C.bike, C.power, C.treadmill, C.rsc, C.padNotify, C.hr].includes(cu)) usable++;
        } catch (e) { this.log(`Skipped ${cu.slice(4, 8)}: ${e?.message || e}`); }
      }
    }
    if (!this.raw.gatt.connected) throw new Error('The device disconnected');
    if (!usable) throw new Error({ trainer: 'No trainer data found on this device', treadmill: 'No treadmill data found on this device', hr: 'No heart rate data found on this device' }[this.role]);
    const pad = this.chars[C.padWrite];
    if (pad && !this.chars[C.treadmill]) this.poll = setInterval(() => this.write(pad, WALKINGPAD_STATUS_REQUEST, true).catch(() => {}), 1000);
  }

  /**
   * KingSmith belts sometimes accept a subscription and then send nothing. Subscribe again after 4 s of silence,
   * and start the connection over if that does not help either.
   */
  watchBelt(tries = 0) {
    const gen = this.gen;
    clearTimeout(this.watch);
    this.watch = setTimeout(async () => {
      if (!this.wanted || gen !== this.gen || this.state !== 'connected') return;
      if (this.heard) { this.heard = false; this.redials = 0; return this.watchBelt(); }
      const chars = [C.treadmill, C.rsc, C.padNotify].map(u => this.chars[u]).filter(Boolean);
      const redial = tries >= 2 && (this.redials || 0) < 2; // a belt that is silent while it stands still must not be redialled forever
      if (tries < 3) this.log(`No belt data, ${redial ? 'reconnecting' : 'subscribing again'}`);
      if (redial) { this.redials = (this.redials || 0) + 1; this.gen++; try { this.raw.gatt.disconnect(); } catch { /* closed */ } this.resetLink(); this.setState('connecting'); await wait(1000); if (this.wanted && this.state === 'connecting') this.run(); return; }
      for (const c of chars) {
        try { await timeout(c.stopNotifications(), 4000, 'Unsubscribing'); } catch { /* it may not have been on */ }
        await wait(300);
        try { await timeout(c.startNotifications(), 8000, 'Subscribing'); } catch (e) { this.log(`Subscribing failed: ${e?.message || e}`); }
      }
      if (gen === this.gen) this.watchBelt(tries + 1);
    }, tries < 3 ? 4000 : 10000);
  }

  data(cu, v) {
    if (!v) return;
    if (this.role === 'treadmill') {
      this.heard = true;
      if ((this.seen[cu] = (this.seen[cu] || 0) + 1) <= 2) this.log(`${cu.slice(4, 8)} says ${[...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)].map(b => b.toString(16).padStart(2, '0')).join(' ')}`);
    }
    const emit = (t, x) => x && this.onEvent(t, x);
    if (cu === C.bike) {
      const d = parseBike(v);
      if (d?.power != null) this.ftmsPower = true;
      if (d?.cadence != null) this.ftmsCadence = true;
      emit('bike', d);
    } else if (cu === C.power) {
      const m = parseCyclingPower(v);
      if (!m) return;
      const o = {};
      if (!this.ftmsPower) o.power = m.power; // one source only, or the number flickers
      if (m.crankRevs != null && m.crankTime != null && !this.ftmsCadence) o.cadence = this.cadence.update(m.crankRevs, m.crankTime);
      emit('bike', o);
    } else if (cu === C.treadmill) { const d = parseTreadmill(v); if (d?.speedKmh != null) this.ftmsSpeed = true; emit('treadmill', d); }
    else if (cu === C.padNotify) { if (!this.ftmsSpeed) emit('treadmill', parseWalkingPad(v)); }
    else if (cu === C.rsc) { if (!this.ftmsSpeed) emit('treadmill', parseRSC(v)); }
    else if (cu === C.hr) emit('hr', parseHeartRate(v));
    else if (cu === C.control) { const r = parseControlResponse(v); if (r) this.settle?.(r); }
    else if (cu === C.status) {
      const op = v.getUint8(0);
      if (op === 0xff) { this.hasControl = false; this.onEvent('control-lost'); } // another app took over
    }
  }

  /** Every write on one device waits for the previous one: overlapping writes are rejected. */
  write(c, bytes, noResponse = false) {
    const go = () => {
      const b = Uint8Array.from(bytes);
      const p = noResponse && c.writeValueWithoutResponse ? c.writeValueWithoutResponse(b)
        : c.writeValueWithResponse ? c.writeValueWithResponse(b) : c.writeValue(b);
      return timeout(p, 5000, 'Writing');
    };
    const p = this.chain.then(go, go);
    this.chain = p.catch(() => {});
    return p;
  }
  /** One FTMS command and its answer. FTMS allows a single command in flight. */
  async command(bytes) {
    const answer = new Promise(res => { this.settle = res; });
    try {
      await this.write(this.chars[C.control], bytes);
      const r = await Promise.race([answer, wait(2500).then(() => null)]); // some firmware never answers
      return r && r.op === bytes[0] ? r : null;
    } finally { this.settle = null; }
  }
  async takeControl() {
    if (this.chars[C.control]) {
      const r = await this.command(FTMS.requestControl());
      this.hasControl = !r || r.ok;
      if (!this.hasControl) this.controlError(r);
      return this.hasControl;
    }
    if (this.chars[C.wahoo]) await this.write(this.chars[C.wahoo], WAHOO.unlock());
    return true;
  }
  controlError(r) { this.error = `Trainer said: ${FTMS_RESULT[r.code] || r.code}`; this.log(this.error); this.onEvent('state', this.state); }

  /** Queues a trainer command. A newer target replaces an unsent older one. */
  send(kind, value) {
    if (!this.canControl || this.state !== 'connected') return;
    if (kind === 'power' || kind === 'grade') this.queue = this.queue.filter(q => q.kind !== 'power' && q.kind !== 'grade');
    this.queue.push({ kind, value });
    this.pump();
  }
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this.gen;
    try {
      while (this.queue.length && gen === this.gen) {
        const { kind, value } = this.queue.shift();
        if (this.chars[C.control]) {
          const bytes = { power: () => FTMS.setPower(this.limit(value)), grade: () => FTMS.setGrade(value), start: FTMS.start, reset: FTMS.reset }[kind]();
          for (let attempt = 0; attempt < 2; attempt++) {
            if (!this.hasControl && !(await this.takeControl())) break;
            const r = await this.command(bytes);
            if (gen !== this.gen) return;
            if (!r || r.ok) { if (r && this.error) { this.error = null; this.onEvent('state', this.state); } break; }
            if (r.code === 5) this.hasControl = false; // take control back, then try once more
            else { if (kind !== 'start') this.controlError(r); break; }
          }
          if (kind === 'reset') this.hasControl = false;
        } else {
          const w = this.chars[C.wahoo];
          if (kind === 'power') { this.simReady = false; await this.write(w, WAHOO.setPower(this.limit(value))); }
          if (kind === 'grade' || kind === 'reset') {
            if (!this.simReady) { await this.write(w, WAHOO.simMode(80)); this.simReady = true; }
            await this.write(w, WAHOO.setGrade(kind === 'reset' ? 0 : value));
          }
        }
      }
    } catch (e) { this.log(`Command failed: ${e?.message || e}`); } finally { if (gen === this.gen) this.pumping = false; }
  }
  limit(w) { return this.range?.max > 0 ? Math.min(Math.max(w, this.range.min, 0), this.range.max) : Math.min(Math.max(w, 0), 2000); }

  forget() {
    this.wanted = false; this.gen++;
    this.resetLink();
    this.raw.removeEventListener('gattserverdisconnected', this.onDrop);
    try { this.raw.gatt.disconnect(); } catch { /* already closed */ }
    this.setState('off');
  }
}
