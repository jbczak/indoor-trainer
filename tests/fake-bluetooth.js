// Simulated KICKR, WalkingPad and Polar H10 behind the Web Bluetooth API, sending real packets.
// It is stricter than most devices: overlapping writes and commands without control are rejected.
(() => {
  const full = x => `0000${x}-0000-1000-8000-00805f9b34fb`, le = v => [v & 255, (v >> 8) & 255];
  const W = window.fake = { writes: [], violations: [], power: 0, target: 0, cadence: 90, hr: 120, belt: 9, live: [], failConnects: 0 };
  class Char extends EventTarget {
    constructor(dev, uuid, o = {}) { super(); Object.assign(this, { dev, uuid, o, on: false }); }
    async readValue() { return new DataView(Uint8Array.from(this.o.read).buffer); }
    async stopNotifications() { this.on = false; }
    async startNotifications() { if (this.dev.deaf > 0) { this.dev.deaf--; return this; } this.on = true; this.dev.notifying.add(this); return this; }
    push(bytes) { if (!this.on || !this.dev.gatt.connected) return; const pad = Uint8Array.from([0, ...bytes]); this.value = new DataView(pad.buffer, 1); this.dispatchEvent(new Event('characteristicvaluechanged')); }
    async writeValue(b) {
      if (this.dev.busy) { W.violations.push('overlap'); throw new Error('GATT operation already in progress'); }
      this.dev.busy = true; await new Promise(r => setTimeout(r, 30)); this.dev.busy = false;
      this.o.write?.([...b], this);
    }
  }
  class Dev extends EventTarget {
    constructor(id, name, build) {
      super(); this.id = id; this.name = name; this.notifying = new Set(); const dev = this;
      this.gatt = { connected: false,
        async connect() { await new Promise(r => setTimeout(r, 50)); if (W.failConnects > 0) { W.failConnects--; throw new Error('Out of range'); }
          dev.svcs = build(dev); dev.notifying.clear(); this.connected = true;
          return { getPrimaryService: async u => { const s = dev.svcs[u]; if (!s) throw new Error('No service'); return { getCharacteristic: async c => { const x = s.find(k => k.uuid === c); if (!x) throw new Error('No characteristic'); return x; } }; } }; },
        disconnect() { if (this.connected) { this.connected = false; dev.dispatchEvent(new Event('gattserverdisconnected')); } } };
    }
    drop() { this.gatt.disconnect(); }
    char(u) { return Object.values(this.svcs || {}).flat().find(c => c.uuid === u); }
  }
  let control = false;
  const kickr = new Dev('k', 'KICKR CORE 2 1A2B', d => { control = false; W.target = 0; return {
    [full('1826')]: [new Char(d, full('2ad8'), { read: [0, 0, ...le(1500), 1, 0] }), new Char(d, full('2ad2')), new Char(d, full('2ada')),
      new Char(d, full('2ad9'), { write: (b, c) => {
        W.writes.push(b); let code = 1;
        if (b[0] === 0) control = true; else if (!control) { code = 5; W.violations.push('no control'); }
        else if (b[0] === 5) W.target = b[1] + b[2] * 256; else if (b[0] === 1) control = false;
        setTimeout(() => c.push([0x80, b[0], code]), 20);
      } })],
    [full('1818')]: [new Char(d, full('2a63'))] }; });
  const pad = new Dev('w', 'KS-X25', d => ({ [full('1826')]: [new Char(d, full('2acd'))] }));
  const polar = new Dev('p', 'Polar H10', d => ({ [full('180d')]: [new Char(d, full('2a37'))], [full('180f')]: [new Char(d, full('2a19'), { read: [87] })] }));
  Object.assign(W, { kickr, pad, polar, steal() { control = false; kickr.char(full('2ada')).push([0xff]); } });
  setInterval(() => {
    W.power += (W.target - W.power) * 0.6;
    const p = W.cadence ? Math.round(W.power) : 0;
    kickr.char(full('2ad2'))?.push([0x44, 0, ...le(3000), ...le(W.cadence * 2), ...le(p)]);
    kickr.char(full('2a63'))?.push([0, 0, ...le(p + 40)]);
    pad.char(full('2acd'))?.push([4, 0, ...le(Math.round(W.belt * 100)), 0, 0, 0]);
    polar.char(full('2a37'))?.push([0x16, W.hr, 0, 4]);
  }, 250);
  const pickFor = o => { const s = JSON.stringify(o.filters || ''); return s.includes('KICKR') ? kickr : s.includes('WalkingPad') ? pad : polar; };
  // As Bluefy: the standard wake lock is refused, and true means the screen stays on
  Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => { throw new Error('Permission was denied'); } } });
  Object.defineProperty(navigator, 'bluetooth', { value: {
    setScreenDimEnabled: on => { W.awake = on; },
    requestDevice: async o => { if (W.refuse) { W.refuse = false; throw 2; } return pickFor(o); },
    getDevices: async () => (localStorage.getItem('it.devices') ? [kickr, pad, polar] : []),
  } });
})();
