import * as C from './core.js';
import { Device, pick, hasBluetooth } from './ble.js';

const AWAKE_VIDEO = '/*AWAKE*/';
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const now = () => performance.now() / 1000;
const ROLES = { trainer: 'Trainer', treadmill: 'Treadmill', hr: 'Heart rate' };
const ZONES = ['z1', 'z2', 'z3', 'z4', 'z5', 'z6', 'z7'].map(z => getComputedStyle(document.documentElement).getPropertyValue('--' + z).trim());

// ---------- Storage ----------
// Settings and workouts are small, so localStorage. Sessions go to IndexedDB.
const local = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('it.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('it.' + k, JSON.stringify(v)); return true; } catch { return false; } },
};
const DEFAULTS = { ftp: 200, weightKg: 75, maxHr: 185, thrKmh: 12, step: 5, miles: /-US$/.test(navigator.language), sound: true, autoPause: true, saved: false };
const settings = { ...DEFAULTS, ...local.get('settings', {}) };
let workouts = local.get('workouts', []);
let remembered = local.get('devices', {});
const memory = new Map(); // used only if IndexedDB is refused
let dbp;
function db() {
  return dbp ??= new Promise(res => {
    try {
      const r = indexedDB.open('indoor-trainer', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('sessions', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = r.onblocked = () => res(null);
    } catch { res(null); }
  });
}
async function idb(mode, fn) {
  const d = await db();
  if (!d) return undefined;
  return new Promise((res, rej) => {
    const tx = d.transaction('sessions', mode), rq = fn(tx.objectStore('sessions'));
    tx.oncomplete = () => res(rq?.result);
    tx.onerror = tx.onabort = () => rej(tx.error || new Error('Storage failed'));
  });
}
const store = {
  async put(s) { if (await db()) await idb('readwrite', o => o.put(s)); else memory.set(s.id, structuredClone(s)); },
  async all() { const l = (await db()) ? await idb('readonly', o => o.getAll()) : [...memory.values()]; return l.sort((a, b) => b.start - a.start); },
  async get(id) { return (await db()) ? idb('readonly', o => o.get(id)) : memory.get(id); },
  async del(id) { if (await db()) await idb('readwrite', o => o.delete(id)); else memory.delete(id); },
};

// ---------- Small UI helpers ----------
let toastTimer;
function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => e.classList.remove('on'), 4200); }
function dialog(html, bind) {
  const d = $('#dlg');
  d.innerHTML = html;
  d.onclick = e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); };
  bind?.(d);
  if (!d.open) d.showModal();
  return d;
}
const closeDialog = () => $('#dlg').close();
let audio;
function unlockAudio() { try { audio ??= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch { /* no sound */ } }
function beep(freq = 880, ms = 120, delay = 0) {
  if (!settings.sound || !audio) return;
  const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + delay;
  o.frequency.value = freq; g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + ms / 1000);
  o.connect(g).connect(audio.destination); o.start(t); o.stop(t + ms / 1000);
}
const speedUnit = () => (settings.miles ? 'mph' : 'km/h');
const distUnit = () => (settings.miles ? 'mi' : 'km');
const spd = kmh => (settings.miles ? kmh / C.KM_PER_MI : kmh).toFixed(1);
const dst = m => (m / 1000 / (settings.miles ? C.KM_PER_MI : 1)).toFixed(2);
const pace = kmh => C.paceFromKmh(kmh, settings.miles);
const mins = s => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.round(s / 60)} min`);

// ---------- Keeping the iPad awake ----------
// Bluefy refuses the standard wake lock, so try every known route. Auto-Lock "Never" is the sure one.
let wakeLock;
async function keepAwake(on) {
  try { navigator.bluetooth?.setScreenDimEnabled?.(!on); } catch { /* Bluefy only */ }
  const v = $('#awake');
  if (!on) { wakeLock?.release?.().catch(() => {}); wakeLock = null; v.pause(); return; }
  try { wakeLock = await navigator.wakeLock.request('screen'); return; } catch { /* fall through */ }
  try { v.hidden = false; v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:.01;bottom:0;right:0'; v.muted = true; v.src ||= AWAKE_VIDEO; await v.play(); } catch { /* fall through */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && live) keepAwake(true); });

// ---------- Devices ----------
const devices = {}; // role -> Device
const metrics = new C.Metrics();
const logs = [];
let sim = null;
const connected = role => (sim ? true : devices[role]?.state === 'connected');

function onDevice(role, type, v) {
  const t = now();
  if (type === 'bike') {
    metrics.set('power', v.power, t, C.SRC.trainer); metrics.set('cadence', v.cadence, t, C.SRC.trainer); metrics.set('hr', v.hr, t, C.SRC.trainer);
  } else if (type === 'treadmill') {
    metrics.set('speedKmh', v.speedKmh, t, C.SRC.treadmill); metrics.set('hr', v.hr, t, C.SRC.treadmill);
    if (v.speedKmh != null && live) live.beltSeen = true;
  } else if (type === 'hr') { if (v.bpm > 0) metrics.set('hr', v.bpm, t, C.SRC.strap); }
  else if (type === 'ready') { if (live && role === 'trainer' && live.sport === 'bike') { devices.trainer.send('start'); sendControl(true); } }
  else if (type === 'control-lost') { if (live) { banner('Another app took over the trainer. Close Zwift and the Wahoo app.'); setTimeout(() => sendControl(true), 1500); } }
  else if (type === 'log') { logs.push(`${new Date().toLocaleTimeString()} ${v}`); if (logs.length > 300) logs.shift(); }
  else if (type === 'state') {
    if (live) {
      if (v === 'connecting' && !devices[role].error) { banner(`${ROLES[role]} dropped. Reconnecting…`); beep(330, 300); }
      if (v === 'connected') banner(`${ROLES[role]} connected`);
    }
  }
  if (type === 'state' || type === 'battery') renderDevices();
}
function attach(role, raw) {
  devices[role]?.forget();
  const d = devices[role] = new Device(role, raw, (type, v) => { if (devices[role] === d) onDevice(role, type, v); });
  remembered[role] = { id: raw.id, name: d.name };
  local.set('devices', remembered);
  renderDevices();
  d.run();
}
async function connect(role, showAll) {
  if (!hasBluetooth()) return needBluefy();
  try {
    // Called directly from the tap, or the browser refuses to open the picker.
    const raw = await pick(role, showAll);
    closeDialog();
    attach(role, raw);
  } catch (e) {
    const m = String(e?.message || e);
    logs.push(`Picker for ${role}: ${m}`);
    dialog(`<h2>No ${ROLES[role].toLowerCase()} chosen</h2>
      <p class="dim">${role === 'trainer' ? 'Pedal for a few seconds to wake the trainer, and close Zwift and the Wahoo app.' : role === 'treadmill' ? 'Turn the treadmill on, and close Zwift and the KS Fit app.' : 'Wear the strap with damp electrodes, and disconnect it from your watch or bike computer if it still hides.'} If the list never opened, check that Bluetooth is allowed for this browser in iPad Settings.</p>
      <div class="acts"><button class="go" id="again">Try again</button><button id="all">Show every device</button><button data-close>Close</button></div>`, d => {
      $('#again', d).onclick = () => connect(role); $('#all', d).onclick = () => connect(role, true);
    });
  }
}
/** Reconnects known devices without a picker, where the browser allows it. */
async function restore() {
  if (!navigator.bluetooth?.getDevices) return;
  try {
    const known = await navigator.bluetooth.getDevices();
    for (const role of Object.keys(ROLES)) {
      const raw = known.find(d => d.id === remembered[role]?.id);
      if (raw && !devices[role]) attach(role, raw);
    }
  } catch (e) { logs.push(`Could not restore devices: ${e?.message || e}`); }
}
function needBluefy() {
  dialog(`<h2>Open this page in Bluefy</h2><p>Safari on iPad cannot use Bluetooth. Bluefy is a free browser that can.</p>
    <p class="dim">Install it, open it, and enter this page's address there:</p><p style="overflow-wrap:anywhere"><b>${esc(location.href.split(/[?#]/)[0])}</b></p>
    <div class="acts"><a class="btn go" href="https://apps.apple.com/us/app/bluefy-web-ble-browser/id1492822055">Get Bluefy</a><button data-close>Close</button></div>`);
}
function startDemo() {
  // Simulated rider: follows the ERG target with some noise, so every screen can be tried.
  Object.values(devices).forEach(d => d.forget());
  let p = 0, hr = 95, cad = 0;
  sim = { target: 120, timer: setInterval(() => {
    const t = now(), goal = sim.target;
    p += (goal - p) * 0.35; cad += (88 - cad) * 0.4; hr += (90 + (p / settings.ftp) * 75 - hr) * 0.03;
    metrics.set('power', p + (Math.random() - 0.5) * 12, t, 1); metrics.set('cadence', cad + (Math.random() - 0.5) * 3, t, 1); metrics.set('hr', Math.round(hr), t, 4);
    metrics.set('speedKmh', live?.state?.speedKmh ?? 9, t, 2);
    if (live) live.beltSeen = true;
    paintDevices();
  }, 500) };
  toast('Demo devices on. Nothing here is real data.'); render();
}
function stopDemo() { clearInterval(sim.timer); sim = null; metrics.r = {}; render(); }

// ---------- Session ----------
let live = null;
function banner(t) { if (live) { live.banner = t; live.bannerUntil = now() + 6; } }

/** mode: 'workout' | 'erg' | 'hill' | 'run' */
function begin(mode, workout, force = false) {
  const sport = workout?.sport ?? (mode === 'run' ? 'run' : 'bike'), role = sport === 'bike' ? 'trainer' : 'treadmill';
  if (!connected(role) && !force) {
    return dialog(`<h2>${ROLES[role]} not connected</h2><p class="dim">${sport === 'bike' ? 'Without it there is no power reading and ERG cannot set the resistance.' : 'You can still run: enter the belt speed yourself with the + and − buttons.'}</p>
      <div class="acts"><button class="go" id="c">Connect ${ROLES[role].toLowerCase()}</button><button id="f">Start anyway</button><button data-close>Cancel</button></div>`, d => {
      $('#c', d).onclick = () => connect(role); $('#f', d).onclick = () => { closeDialog(); begin(mode, workout, true); };
    });
  }
  closeDialog(); unlockAudio(); keepAwake(true);
  const h = new Date().getHours(), part = h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening';
  const name = `${part} indoor ${sport === 'bike' ? 'ride' : 'run'}${workout ? ': ' + workout.name : ''}`;
  live = {
    mode, sport, workout, player: workout ? new C.Player(workout, settings.ftp, settings.thrKmh) : null, state: null,
    ses: C.newSession(sport, name, Date.now(), settings, workout?.name ?? null), throttle: new C.ErgThrottle(),
    erg: Math.round((settings.ftp * 0.6) / 5) * 5, grade: 1, belt: 8, beltSeen: sport === 'run' && connected('treadmill'), sentGrade: null, still: settings.autoPause ? 3 : 0, paused: false, auto: false,
    step: -1, finished: false, banner: null, bannerUntil: 0, p3: [], next: now() + 1, saving: false,
  };
  live.state = live.player?.state() ?? null;
  buildLive();
  if (sport === 'bike') { devices.trainer?.send('start'); sendControl(true); }
  live.timer = setInterval(loop, 200);
  paintLive();
}
const planning = () => live.player && !live.finished;
/** What the trainer should do now: { power } for ERG, { grade } for free riding, or null. */
function control() {
  if (live.sport !== 'bike') return null;
  if (planning()) return live.state.power !== null ? { power: live.state.power } : { grade: live.grade };
  return live.mode === 'hill' ? { grade: live.grade } : { power: live.erg };
}
function sendControl(force = false) {
  const c = live && control();
  if (!c) return;
  if (sim) sim.target = c.power ?? 150 + c.grade * 20;
  const d = devices.trainer;
  if (d?.state !== 'connected') { live.throttle.reset(); live.sentGrade = null; return; }
  if (c.power !== undefined) { live.sentGrade = null; if (live.throttle.shouldSend(c.power, now(), force)) d.send('power', c.power); }
  else { live.throttle.reset(); if (force || live.sentGrade !== c.grade) { live.sentGrade = c.grade; d.send('grade', c.grade); } }
}
function adjust(dir) {
  if (!live) return;
  if (live.sport === 'run') { if (!live.beltSeen) live.belt = Math.min(Math.max(Math.round((live.belt + dir * 0.1 * (settings.miles ? C.KM_PER_MI : 1)) * 1000) / 1000, 0), 25); }
  else {
    const c = control(), w = dir * settings.step;
    if (c.grade !== undefined) live.grade = Math.min(Math.max(live.grade + dir * 0.5, -5), 15);
    else if (planning()) { if (c.power + w >= 0) live.player.offset += w; live.state = live.player.state(); }
    else live.erg = Math.min(Math.max(live.erg + w, 0), 2000);
    sendControl(true);
  }
  paintLive();
}
function loop() {
  if (!live) return;
  const t = now(), late = t - live.next;
  if (late > 4) { live.next = t + 1; banner('The app was asleep, so that time was not recorded.'); sendControl(true); paintLive(); return; }
  let n = 0;
  while (live && t >= live.next) { tick(Date.now() - (t - live.next) * 1000); live.next += 1; n++; }
  if (n && live) paintLive();
}
function tick(dateMs) {
  const t = now(), L = live;
  if (L.sport === 'run' && !L.beltSeen) metrics.set('speedKmh', L.belt, t, C.SRC.trainer);
  const p = metrics.get('power', t), cad = metrics.get('cadence', t);
  L.p3.push(p ?? 0); if (L.p3.length > 3) L.p3.shift();
  const moving = L.sport === 'bike' ? cad > 0 || p > 0 : metrics.get('speedKmh', t) > 0.3;
  L.still = moving ? 0 : L.still + 1;
  L.auto = settings.autoPause && L.still >= 3;
  if (L.paused || L.auto) { sendControl(); return; }
  if (planning()) {
    L.player.advance(1);
    const s = L.state = L.player.state();
    if (s.done) {
      L.finished = true; L.erg = Math.round(settings.ftp * 0.5); C.markLap(L.ses, 'After workout');
      banner(L.sport === 'bike' ? `Workout done. Holding ${L.erg} W until you end.` : 'Workout done. End when you are ready.');
      [660, 880, 1175].forEach((f, i) => beep(f, 220, i * 0.18));
    } else if (s.index !== L.step) {
      const label = stepName(s.step);
      if (L.step >= 0) { C.markLap(L.ses, label); beep(1175, 350); } else L.ses.laps[0].name = label;
      L.step = s.index;
    } else if (s.next && s.left <= 3 && s.left > 0) beep(700, 90);
  }
  sendControl();
  C.recordSample(L.ses, metrics, t, dateMs, control()?.power ?? null);
  if (L.ses.samples.length % 10 === 0) store.put({ ...L.ses, active: true }).catch(e => { logs.push(`Autosave failed: ${e?.message}`); });
}
const stepName = s => ({ warmup: 'Warm up', cooldown: 'Cool down', recovery: 'Recovery', active: 'Interval', steady: 'Steady', free: 'Free ride' })[s.kind];
function stopLive() {
  clearInterval(live.timer);
  if (live.sport === 'bike') devices.trainer?.send('reset');
  keepAwake(false); live = null;
  $('#live').hidden = true; $('#live').innerHTML = ''; $('#shell').hidden = false;
}
async function endLive(save) {
  if (!live || live.saving) return;
  const { ses } = live;
  live.saving = true;
  closeDialog();
  if (save && ses.samples.length >= 10) {
    ses.sum = C.summarize(ses);
    try { await store.put(ses); } catch (e) {
      live.saving = false; // keep the session on screen rather than lose it
      return dialog(`<h2>The session could not be saved</h2><p>${esc(e?.message)}</p><p>It is still open. Send the .fit file somewhere safe before you discard it.</p><div class="acts"><button class="go" id="s">Share .fit file</button><button data-close>Back</button></div>`, d => { $('#s', d).onclick = () => shareFit(ses); });
    }
    stopLive(); showSession(ses.id);
  } else {
    stopLive(); await store.del(ses.id).catch(() => {}); render();
    if (save) toast('Shorter than 10 seconds, so not saved.');
  }
}

// ---------- Live screen ----------
function buildLive() {
  const bike = live.sport === 'bike', wk = !!live.player;
  $('#shell').hidden = true;
  const el = $('#live');
  el.hidden = false;
  el.innerHTML = `<div class="top"><div class="msg" id="msg"></div><div class="lights" id="lights"></div></div>
  <div class="hero">
    <div id="powerBox"><small id="mainLabel"></small><div class="huge" id="main">--</div><small id="mainSub"></small></div>
    <div class="ctl"><button data-adj="-1" aria-label="Decrease">−</button><div class="mid"><small id="tgtLabel"></small><div class="big" id="tgt">--</div><small id="tgtSub"></small><button id="reset" hidden></button></div><button data-adj="1" aria-label="Increase">+</button></div>
    <div><small id="clkLabel"></small><div class="big" id="clk">0:00</div><small id="clkSub"></small></div>
  </div>
  <div class="tiles"><div><small>Heart rate</small><b id="hr">--</b></div><div><small>${bike ? 'Cadence' : 'Pace /' + distUnit()}</small><b id="cad">--</b></div>
    <div><small>${bike ? 'Speed ' + speedUnit() : 'Calories'}</small><b id="spd">--</b></div><div><small>Distance ${distUnit()}</small><b id="dist">0.00</b></div><div><small>Total time</small><b id="tot">0:00</b></div></div>
  <canvas id="chart" aria-label="Session chart"></canvas>
  <div class="bar">${wk ? `<button data-do="back">Back</button><button data-do="more">+1 min</button><button data-do="skip">Skip</button>
    <div class="stepper"><button data-int="-1" aria-label="Lower intensity">−</button><span id="int">100%</span><button data-int="1" aria-label="Raise intensity">+</button></div>` : ''}
    <button data-do="lap">Lap</button><button data-do="pause" id="pause">Pause</button><button data-do="end">End</button></div>`;
  const act = {
    back: () => live.player.back(), skip: () => live.player.skip(), more: () => live.player.extend(60),
    lap: () => { C.markLap(live.ses, 'Lap'); banner('Lap'); }, pause: () => { live.paused = !live.paused; }, end: askEnd,
  };
  el.onclick = e => {
    const b = e.target.closest('button');
    if (!b || !live) return;
    const k = b.dataset.do;
    if (k) {
      act[k]();
      if (live && planning() && ['back', 'skip', 'more'].includes(k)) {
        live.state = live.player.state();
        if (live.state.done) live.player.elapsed = live.player.total - 0.5; // let the next tick finish it
        sendControl(true);
      }
    }
    if (b.id === 'reset') { live.player.offset = 0; live.state = live.player.state(); sendControl(true); }
    if (live) paintLive();
  };
  hold(el, '[data-adj]', b => adjust(+b.dataset.adj));
  hold(el, '[data-int]', b => {
    if (!planning()) return;
    live.player.intensity = Math.min(Math.max(live.player.intensity + +b.dataset.int, 50), 150);
    live.state = live.player.state(); sendControl(true); paintLive();
  });
}
/** Acts on press, then repeats while held. Keyboard and assistive taps arrive as click with detail 0. */
function hold(root, sel, fn) {
  root.querySelectorAll(sel).forEach(b => {
    let t;
    const stop = () => { clearTimeout(t); clearInterval(t); };
    b.addEventListener('pointerdown', e => { e.preventDefault(); stop(); fn(b); t = setTimeout(() => { t = setInterval(() => (live && b.isConnected ? fn(b) : stop()), 160); }, 450); });
    for (const x of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(x, stop);
    b.addEventListener('click', e => { if (e.detail === 0) fn(b); });
    b.addEventListener('contextmenu', e => e.preventDefault());
  });
}
function askEnd() {
  const n = live.ses.samples.length;
  dialog(`<h2>End this session?</h2><p class="dim">${C.clock(n)} recorded.</p><div class="acts"><button class="go" id="s">Save</button><button id="d">Discard</button><button data-close>Keep going</button></div>`, d => {
    $('#s', d).onclick = () => endLive(true);
    $('#d', d).onclick = e => { if (n < 60 || e.target.dataset.sure) endLive(false); else { e.target.dataset.sure = 1; e.target.textContent = 'Tap again to discard'; } };
  });
}
const targetText = s => {
  if (!s.start) return 'free ride';
  const v = C.stepValue(s, 0, settings.ftp, settings.thrKmh), e = s.end ? C.stepValue(s, s.duration, settings.ftp, settings.thrKmh) : null;
  const run = s.start.u === 'thr' || s.start.u === 'kmh', f = x => (run ? spd(x) : Math.round(x));
  return `${f(v)}${e !== null ? ' to ' + f(e) : ''} ${run ? speedUnit() : 'W'}`;
};
function paintLive() {
  const L = live, t = now(), bike = L.sport === 'bike', set = (id, v) => { const e = $('#' + id); if (e && e.textContent !== String(v)) e.textContent = v; };
  const s = planning() ? L.state : null, sm = L.ses.samples, last = sm[sm.length - 1];
  const p = metrics.get('power', t), hr = metrics.get('hr', t), cad = metrics.get('cadence', t), kmh = metrics.get('speedKmh', t);
  const stopped = L.paused || L.auto;
  $('#live').classList.toggle('paused', stopped);
  set('msg', L.paused ? 'Paused' : t < L.bannerUntil ? L.banner : L.auto ? (bike ? 'Start pedalling to begin the clock' : 'Start the belt to begin the clock') : s?.cue || (s ? stepName(s.step) + (s.step.cadence ? ` at ${s.step.cadence} rpm` : '') : L.workout?.name || (bike ? 'Ride as you like' : 'Run as you like')));
  $('#lights').innerHTML = [bike ? 'trainer' : 'treadmill', 'hr'].map(r => `<span><i class="dot ${sim ? 'connected' : devices[r]?.state || ''}"></i>${sim ? 'Demo' : ROLES[r]}</span>`).join('');
  const c = control();
  if (bike) {
    const avg = p === null ? null : Math.round(L.p3.reduce((a, b) => a + b, 0) / Math.max(L.p3.length, 1));
    set('mainLabel', 'Power'); set('main', avg ?? '--');
    const z = avg ? C.zone(avg / settings.ftp) : 0;
    $('#powerBox').style.background = z ? `color-mix(in srgb, ${ZONES[z - 1]} 48%, #14181a)` : '';
    set('mainSub', z ? `Zone ${z}, ${Math.round((avg / settings.ftp) * 100)}% FTP` : 'watts');
    if (c.power !== undefined) {
      set('tgtLabel', 'ERG target'); set('tgt', c.power); set('tgtSub', s ? `Plan ${s.planned} W` : 'watts');
    } else { set('tgtLabel', 'Free ride'); set('tgt', `${c.grade.toFixed(1)}%`); set('tgtSub', 'hill gradient'); }
    set('cad', cad === null ? '--' : Math.round(cad)); set('spd', last?.v != null ? spd(last.v * 3.6) : '--');
  } else {
    set('mainLabel', 'Belt speed'); set('main', kmh === null ? '--' : spd(kmh)); set('mainSub', L.beltSeen ? speedUnit() : `${speedUnit()}, entered by you`);
    const goal = s?.speedKmh;
    set('tgtLabel', goal ? 'Set the belt to' : L.beltSeen ? 'Average pace' : 'Enter belt speed'); set('tgt', goal ? spd(goal) : L.beltSeen ? (sm.length ? pace((last.d / sm.length) * 3.6) : '--') : spd(L.belt));
    set('tgtSub', goal ? `${pace(goal)} /${distUnit()}` : L.beltSeen ? `per ${distUnit()}` : speedUnit());
    document.querySelectorAll('[data-adj]').forEach(b => { b.style.visibility = L.beltSeen ? 'hidden' : ''; });
    set('cad', kmh === null ? '--' : pace(kmh)); set('spd', Math.round((settings.weightKg * (last?.d ?? 0)) / 1000));
  }
  const off = $('#reset'), o = s && bike ? L.player.offset : 0;
  off.hidden = !o; if (o) off.textContent = `${o > 0 ? '+' : ''}${o} W, reset`;
  if (s) {
    set('clkLabel', `Step ${s.index + 1} of ${L.player.workout.steps.length}`); set('clk', C.clock(s.left));
    set('clkSub', s.next ? `Next: ${mins2(s.next.duration)} ${targetText(s.next)}` : 'Last step');
    set('tot', C.clock(s.totalLeft)); $('#tot').previousElementSibling.textContent = 'Time left';
  } else {
    const lap = L.ses.laps[L.ses.laps.length - 1];
    set('clkLabel', 'Time'); set('clk', C.clock(sm.length)); set('clkSub', `Lap ${L.ses.laps.length}: ${C.clock(sm.length - lap.i)}`);
    set('tot', C.clock(sm.length)); $('#tot').previousElementSibling.textContent = 'Total time';
  }
  if (L.player) set('int', L.player.intensity + '%');
  set('hr', hr ?? '--');
  $('#hr').style.color = hr ? ZONES[[0, 1, 2, 3, 5][C.hrZone(hr / settings.maxHr) - 1]] : '';
  set('dist', dst(last?.d ?? 0)); set('pause', L.paused ? 'Resume' : 'Pause');
  drawLive();
}
const mins2 = s => (s < 60 ? `${Math.round(s)} s` : s % 60 ? C.clock(s) : `${s / 60} min`);

// ---------- Charts ----------
function canvas(el) {
  const r = Math.min(window.devicePixelRatio || 1, 2), w = el.clientWidth, h = el.clientHeight;
  if (el.width !== Math.round(w * r)) el.width = Math.round(w * r);
  if (el.height !== Math.round(h * r)) el.height = Math.round(h * r);
  const g = el.getContext('2d');
  g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, w, h);
  return [g, w, h];
}
function profile(g, w, h, wk, max, dimAfter = null) {
  const total = C.totalDuration(wk);
  let t = 0;
  for (const s of wk.steps) {
    const at = x => C.stepIntensity(s, x, settings.ftp, settings.thrKmh) ?? 0.5;
    const a = at(0), b = at(s.duration), x0 = (t / total) * w, x1 = ((t + s.duration) / total) * w, y = v => h - (Math.min(v, max) / max) * (h - 4);
    g.fillStyle = s.start ? ZONES[C.zone((a + b) / 2) - 1] : '#59645f';
    g.globalAlpha = dimAfter !== null && t >= dimAfter ? 0.55 : 1;
    g.beginPath(); g.moveTo(x0, h); g.lineTo(x0, y(a)); g.lineTo(Math.max(x1 - 1, x0 + 0.5), y(b)); g.lineTo(Math.max(x1 - 1, x0 + 0.5), h); g.fill();
    t += s.duration;
  }
  g.globalAlpha = 1;
}
const topOf = wk => Math.max(1.1, ...wk.steps.flatMap(s => [0, s.duration].map(x => C.stepIntensity(s, x, settings.ftp, settings.thrKmh) ?? 0))) * 1.12;
function drawProfile(el, wk) { const [g, w, h] = canvas(el); profile(g, w, h, wk, topOf(wk)); }
function line(g, pts, color, width = 2) {
  g.strokeStyle = color; g.lineWidth = width; g.lineJoin = 'round'; g.beginPath();
  let on = false;
  for (const p of pts) { if (!p) { on = false; continue; } if (on) g.lineTo(...p); else g.moveTo(...p); on = true; }
  g.stroke();
}
function drawLive() {
  const el = $('#chart');
  if (!el) return;
  const [g, w, h] = canvas(el), L = live, sm = L.ses.samples;
  const val = s => (L.sport === 'bike' ? (s.p === null ? null : s.p / settings.ftp) : s.v === null ? null : (s.v * 3.6) / settings.thrKmh);
  if (planning()) {
    const max = topOf(L.player.workout), x = (L.player.elapsed / L.player.total) * w;
    profile(g, w, h, L.player.workout, max, L.player.elapsed);
    L.trace ??= [];
    const v = sm.length ? val(sm[sm.length - 1]) : null;
    if (L.traceN !== sm.length) { L.trace.push([L.player.elapsed, v]); L.traceN = sm.length; }
    let prev = -1;
    line(g, L.trace.map(([t, y]) => { const jump = t < prev; prev = t; return y === null || jump ? null : [(t / L.player.total) * w, h - (Math.min(y, max) / max) * (h - 4)]; }), '#fff', 1.5);
    g.fillStyle = '#fff'; g.fillRect(x - 1, 0, 2.5, h);
  } else history(g, w, h, sm.slice(-600), 600);
}
function history(g, w, h, sm, span) {
  const bike = sm.some(s => s.p !== null), get = s => (bike ? s.p : s.v), n = Math.ceil(sm.length / Math.max(w, 1)), pts = [];
  for (let i = 0; i < sm.length; i += n) pts.push(sm[i]);
  const max = sm.reduce((a, s) => Math.max(a, get(s) ?? 0), bike ? settings.ftp : 3) * 1.08, hrs = sm.map(s => s.h).filter(Boolean);
  const X = i => ((i * n) / Math.max(span - 1, 1)) * w;
  line(g, pts.map((s, i) => { const v = get(s); return v === null ? null : [X(i), h - (v / max) * (h - 6)]; }), ZONES[3], 1.6);
  if (hrs.length) { const lo = 60, hi = Math.max(settings.maxHr, ...hrs.slice(0, 1)); line(g, pts.map((s, i) => (s.h ? [X(i), h - ((s.h - lo) / (hi - lo)) * (h - 6)] : null)), '#ff6b6b', 1.6); }
}

// ---------- Screens ----------
let tab = 'train';
function render() {
  document.querySelectorAll('nav button').forEach(b => (b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  ({ train: viewTrain, history: viewHistory, settings: viewSettings })[tab]();
}
$('nav').onclick = e => { const t = e.target.dataset.tab; if (t) { tab = t; render(); $('#view').scrollTop = 0; } };

function viewTrain() {
  const list = [...workouts, ...C.BUILT_INS];
  $('#view').innerHTML = `
  ${!hasBluetooth() && !sim ? '<div class="note"><h2>This browser cannot use Bluetooth</h2><p>On the iPad, open this page in the free Bluefy browser.</p><div class="row" style="margin-top:12px"><button class="go" id="need">Show me how</button><button id="demo">Look around in demo mode</button></div></div>' : ''}
  ${!settings.saved ? '<div class="note row spread"><p style="flex:1 1 300px"><b>Set your FTP and threshold pace first.</b> Workouts scale from them.</p><button class="go" id="setup">Open settings</button></div>' : ''}
  <div class="grid" id="devs"></div>
  <div class="grid"><button class="start" data-mode="erg">ERG ride<span>Hold a set wattage</span></button><button class="start" data-mode="hill">Free ride<span>Set a hill gradient</span></button><button class="start" data-mode="run">Treadmill run<span>Speed, distance and heart rate</span></button></div>
  <div class="row spread"><h1>Workouts</h1><div class="row"><button class="go" id="imp">Import files</button><button id="type">Write one</button><input type="file" id="file" multiple hidden></div></div>
  <div class="grid two" id="wks">${list.map((w, i) => `<button class="wk" data-i="${i}"><h3>${esc(w.name)}</h3><span class="dim small">${w.sport === 'bike' ? 'Bike' : 'Run'}, ${mins(C.totalDuration(w))}${tssText(w)}${w.builtIn ? ', sample' : ''}</span><canvas></canvas></button>`).join('')}</div>`;
  renderDevices();
  document.querySelectorAll('.wk').forEach(b => { drawProfile($('canvas', b), list[b.dataset.i]); b.onclick = () => showWorkout(list[b.dataset.i]); });
  document.querySelectorAll('[data-mode]').forEach(b => { b.onclick = () => begin(b.dataset.mode); });
  const on = (s, f) => { const e = $(s); if (e) e.onclick = f; };
  on('#need', needBluefy); on('#demo', startDemo); on('#setup', () => { tab = 'settings'; render(); });
  on('#imp', () => $('#file').click()); on('#type', typeWorkout);
  $('#file').onchange = async e => { await importFiles([...e.target.files]); };
}
const tssText = w => { const t = C.estimatedTSS(w, settings.ftp); return t === null ? '' : `, ${Math.round(t)} TSS`; };
function deviceValue(role) {
  const t = now(), v = metrics.get({ trainer: 'power', treadmill: 'speedKmh', hr: 'hr' }[role], t);
  return v === null ? '--' : role === 'treadmill' ? `${spd(v)} ${speedUnit()}` : `${Math.round(v)} ${role === 'hr' ? 'bpm' : 'W'}`;
}
function renderDevices() {
  const el = $('#devs');
  if (!el) return;
  el.innerHTML = Object.entries(ROLES).map(([r, label]) => {
    const d = devices[r], st = sim ? 'connected' : d?.state || 'off', known = remembered[r]?.name;
    const info = sim ? 'Demo' : d ? (st === 'connected' ? `${d.name}, ${d.protocol}${d.battery !== null ? `, battery ${d.battery}%` : ''}` : `Looking for ${d.name}…`) : known ? `Last used: ${known}` : 'Not connected';
    return `<div class="card dev"><h3><i class="dot ${st}"></i>${label}</h3><div class="val" data-val="${r}">${deviceValue(r)}</div><span class="dim small">${esc(info)}</span>${d?.error && !sim ? `<span class="bad small">${esc(d.error)}</span>` : ''}${sim ? '' : d ? `<button data-off="${r}">Disconnect</button>` : `<button data-con="${r}">Connect</button>`}</div>`;
  }).join('');
  el.onclick = e => {
    const { con, off } = e.target.dataset;
    if (con) connect(con);
    if (off) { devices[off].forget(); delete devices[off]; delete metrics.r[{ trainer: 'power', treadmill: 'speedKmh', hr: 'hr' }[off]]; renderDevices(); }
  };
}
function paintDevices() { document.querySelectorAll('[data-val]').forEach(e => { e.textContent = deviceValue(e.dataset.val); }); }
setInterval(() => { if (!live) paintDevices(); }, 1000);

function saveWorkouts() { if (!local.set('workouts', workouts)) toast('This browser refused to store the workout. It is kept until you close the page.'); }
async function importFiles(files) {
  const good = [], bad = [];
  for (const f of files) {
    try { good.push(C.importWorkout(await f.arrayBuffer(), f.name)); } catch (e) { bad.push(`${f.name}: ${e.message}`); }
  }
  workouts = [...good, ...workouts];
  if (good.length) saveWorkouts();
  render();
  if (bad.length) dialog(`<h2>${good.length ? `${good.length} imported, ${bad.length} not` : 'Nothing imported'}</h2>${bad.map(b => `<p>${esc(b)}</p>`).join('')}<button data-close>Close</button>`);
  else if (good.length === 1) showWorkout(good[0]);
  else if (good.length) toast(`${good.length} workouts imported`);
}
function showWorkout(w) {
  // Collapse repeats so a 30/30 session does not list 50 rows.
  const rows = [];
  const text = s => `${mins2(s.duration)} ${targetText(s)}${s.cadence ? `, ${s.cadence} rpm` : ''}`;
  for (let i = 0; i < w.steps.length;) {
    const a = text(w.steps[i]), b = w.steps[i + 1] && text(w.steps[i + 1]);
    let n = 1;
    while (b && b !== a && w.steps[i + 2 * n + 1] && text(w.steps[i + 2 * n]) === a && text(w.steps[i + 2 * n + 1]) === b) n++;
    if (n > 1) { rows.push(`${n} x (${a}, then ${b})`); i += 2 * n; } else { rows.push(a); i++; }
  }
  dialog(`<h2>${esc(w.name)}</h2><p class="dim">${mins(C.totalDuration(w))}${tssText(w)}</p>${w.description ? `<p>${esc(w.description)}</p>` : ''}<canvas></canvas>
    <div>${rows.map(r => `<p style="padding:5px 0;border-bottom:1px solid var(--line)">${esc(r)}</p>`).join('')}</div>
    <div class="acts"><button class="go" id="go">Start</button>${w.builtIn ? '' : '<button id="del">Delete</button>'}<button data-close>Close</button></div>`, d => {
    $('#go', d).onclick = () => begin('workout', w);
    const x = $('#del', d);
    if (x) x.onclick = () => { if (!x.dataset.sure) { x.dataset.sure = 1; x.textContent = 'Tap again to delete'; return; } workouts = workouts.filter(k => k.id !== w.id); saveWorkouts(); d.close(); render(); };
  });
  drawProfile($('#dlg canvas'), w);
}
function typeWorkout() {
  dialog(`<h2>Write a workout</h2><label>Name<input id="n" placeholder="Threshold 4 x 8"></label><label>Sport<select id="s"><option value="bike">Bike</option><option value="run">Run</option></select></label>
    <label>Steps<textarea id="t" autocapitalize="off" autocorrect="off" spellcheck="false">10m 50-70%, 4x(8m 97%, 4m 55%), 5m 50%</textarea></label>
    <p class="dim small">Use % of FTP or watts on the bike (200w), and % of threshold speed, mph or km/h for runs. Ranges such as 50-70% become ramps. “10m free” is a free ride.</p><p class="bad" id="err"></p>
    <div class="acts"><button class="go" id="ok">Save</button><button data-close>Cancel</button></div>`, d => {
    $('#ok', d).onclick = () => {
      try { const w = C.parseTyped($('#t', d).value, $('#n', d).value.trim(), $('#s', d).value); workouts.unshift(w); saveWorkouts(); render(); showWorkout(w); } catch (e) { $('#err', d).textContent = e.message; }
    };
  });
}

async function viewHistory() {
  const v = $('#view');
  let all = [];
  try { all = (await store.all()).filter(s => !s.active || s.id !== live?.ses.id); } catch (e) { toast(`History could not be read: ${e?.message}`); }
  if (tab !== 'history') return;
  v.innerHTML = `<h1>History</h1>${all.length ? all.map(s => `<button class="wk" data-id="${esc(s.id)}"><h3>${esc(s.name)}</h3><span class="dim">${new Date(s.start).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · ${C.clock(s.sum.timer)} · ${dst(s.sum.dist)} ${distUnit()}${s.sum.avgPower ? ` · ${s.sum.avgPower} W` : ''}${s.sum.avgHr ? ` · ${s.sum.avgHr} bpm` : ''}</span></button>`).join('') : '<p class="dim">Finished rides and runs appear here.</p>'}`;
  v.querySelectorAll('[data-id]').forEach(b => { b.onclick = () => showSession(b.dataset.id); });
}
async function showSession(id) {
  const s = await store.get(id);
  if (!s) return render();
  tab = 'history';
  document.querySelectorAll('nav button').forEach(b => (b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  const x = s.sum, bike = s.sport === 'bike';
  const st = [['Time', C.clock(x.timer)], [`Distance, ${distUnit()}`, dst(x.dist)], ...(bike ? [['Average power, W', x.avgPower], ['Normalized power, W', x.np], ['TSS', x.tss && Math.round(x.tss)], ['Best 5 min, W', C.bestPower(s, 300)]] : [[`Average pace, /${distUnit()}`, pace(x.avgSpeed * 3.6)]]), ['Average heart rate', x.avgHr], ['Max heart rate', x.maxHr], ['Average cadence', x.avgCad], ['Calories', x.kcal]].filter(a => a[1] !== null && a[1] !== 0);
  $('#view').innerHTML = `<div class="row spread"><h1 style="flex:1 1 300px">${esc(s.name)}</h1><button id="all">All sessions</button></div>
    <div class="card"><h2>Send to Strava</h2><p class="dim" style="margin:6px 0 12px">Save the .fit file to Files, then choose it on Strava's upload page.</p><div class="acts"><button class="go" id="share">1. Save .fit file</button><a class="btn" target="_blank" rel="noopener" href="https://www.strava.com/upload/select">2. Open Strava upload</a></div><button class="quiet" id="dl">Nothing happened? Try a plain download</button></div>
    <div class="grid stats">${st.map(a => `<div class="stat"><span class="dim small">${a[0]}</span><b>${a[1]}</b></div>`).join('')}</div>
    <div class="card"><p class="small" style="margin-bottom:8px"><b style="color:var(--z4)">${bike ? 'Power' : 'Speed'}</b>${x.avgHr ? ' and <b style="color:#ff6b6b">heart rate</b>' : ''}</p><canvas id="hc" style="width:100%;height:170px;display:block"></canvas></div>
    <table><thead><tr><th>Lap</th><th>Time</th><th>${bike ? 'Power' : 'Pace'}</th><th>Heart rate</th><th>${distUnit()}</th></tr></thead><tbody>${C.lapRanges(s).map((r, i) => { const l = C.summarize(s, r.from, r.to); return `<tr><td>${i + 1}. ${esc(r.name || 'Lap')}</td><td>${C.clock(l.timer)}</td><td>${bike ? l.avgPower ?? '--' : pace(l.avgSpeed * 3.6)}</td><td>${l.avgHr ?? '--'}</td><td>${dst(l.dist)}</td></tr>`; }).join('')}</tbody></table>
    <button class="quiet" id="del">Delete session</button>`;
  $('#view').scrollTop = 0;
  const [g, w, h] = canvas($('#hc'));
  history(g, w, h, s.samples, s.samples.length);
  $('#all').onclick = render; $('#share').onclick = () => shareFit(s); $('#dl').onclick = () => download(C.exportFit(s), C.fitName(s));
  $('#del').onclick = async e => { if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = 'Tap again to delete'; return; } await store.del(id); render(); };
}
function download(bytes, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
/** The iPad share sheet is the reliable way to get a file out of a page; a plain download is the fallback. */
async function share(bytes, name) {
  const file = new File([bytes], name, { type: 'application/octet-stream' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e?.name === 'AbortError') return; logs.push(`Share failed: ${e?.message}`); }
  }
  download(bytes, name);
}
const shareFit = s => share(C.exportFit(s), C.fitName(s));

function viewSettings() {
  const s = settings, lb = 2.2046226;
  const num = (id, label, v, extra = '') => `<label>${label}<input id="${id}" inputmode="decimal" value="${v}" ${extra}></label>`;
  $('#view').innerHTML = `<h1>Settings</h1><div class="grid two">
    ${num('ftp', 'Bike FTP, watts', s.ftp)}${num('thr', `Threshold run pace, min:sec per ${distUnit()}`, pace(s.thrKmh), 'inputmode="text"')}
    ${num('wt', `Weight, ${s.miles ? 'lb' : 'kg'}`, s.miles ? Math.round(s.weightKg * lb) : s.weightKg)}${num('mhr', 'Maximum heart rate', s.maxHr)}
    <label>Watts per + or − tap<select id="step">${[1, 5, 10, 20].map(n => `<option ${n === s.step ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <label>Units<select id="mi"><option value="1" ${s.miles ? 'selected' : ''}>Miles</option><option value="" ${s.miles ? '' : 'selected'}>Kilometres</option></select></label></div>
    <div><label class="check"><input type="checkbox" id="ap" ${s.autoPause ? 'checked' : ''}>Pause when I stop pedalling or the belt stops</label><label class="check"><input type="checkbox" id="snd" ${s.sound ? 'checked' : ''}>Beeps before each interval</label></div>
    <p class="bad" id="serr"></p><div><button class="go" id="save">Save settings</button></div>
    <div class="card"><h2>Keep the screen on</h2><p class="dim">Bluetooth stops if the iPad locks. Before training, set iPad Settings › Display & Brightness › Auto-Lock to Never.</p></div>
    <div class="card"><h2>Backup</h2><p class="dim" style="margin-bottom:12px">Everything is stored only in this browser. Clearing its data deletes your history.</p><div class="row"><button id="bk">Save a backup</button><button id="rs">Restore a backup</button><input type="file" id="rf" hidden></div></div>
    <div class="card"><h2>Something wrong?</h2><div class="row" style="margin-top:12px"><button id="log">Connection log</button><button id="demo">${sim ? 'Turn demo off' : 'Demo without devices'}</button></div></div>`;
  $('#save').onclick = () => {
    const v = id => +$('#' + id).value.replace(',', '.'), miles = !!$('#mi').value, thr = C.kmhFromPace($('#thr').value, s.miles);
    const kg = s.miles ? v('wt') / lb : v('wt');
    const err = !(v('ftp') >= 50 && v('ftp') <= 600) ? 'FTP must be between 50 and 600 watts.' : !thr || thr < 4 || thr > 25 ? 'Enter threshold pace like 7:45.' : !(kg >= 30 && kg <= 200) ? 'Check the weight.' : !(v('mhr') >= 100 && v('mhr') <= 230) ? 'Maximum heart rate must be between 100 and 230.' : '';
    $('#serr').textContent = err;
    if (err) return;
    Object.assign(s, { ftp: Math.round(v('ftp')), thrKmh: thr, weightKg: Math.round(kg * 10) / 10, maxHr: Math.round(v('mhr')), step: +$('#step').value, miles, autoPause: $('#ap').checked, sound: $('#snd').checked, saved: true });
    toast(local.set('settings', s) ? 'Settings saved' : 'This browser refused to store settings.');
    viewSettings();
  };
  $('#bk').onclick = async () => {
    const data = { app: 'indoor-trainer', version: 1, settings, workouts, sessions: await store.all() };
    share(new TextEncoder().encode(JSON.stringify(data)), `indoor-trainer-backup-${new Date().toLocaleDateString('en-CA')}.json`);
  };
  $('#rs').onclick = () => $('#rf').click();
  $('#rf').onchange = async e => {
    try {
      const d = JSON.parse(await e.target.files[0].text());
      if (d.app !== 'indoor-trainer' || !Array.isArray(d.sessions) || !Array.isArray(d.workouts)) throw new Error('not a backup from this app');
      Object.assign(settings, d.settings); local.set('settings', settings);
      const have = new Set(workouts.map(w => w.id));
      workouts = [...workouts, ...d.workouts.filter(w => !have.has(w.id))]; saveWorkouts();
      for (const x of d.sessions) await store.put(x);
      render(); toast('Backup restored');
    } catch (x) { toast(`That file could not be restored: ${x.message}`); }
  };
  $('#demo').onclick = () => { if (sim) stopDemo(); else { tab = 'train'; startDemo(); } };
  $('#log').onclick = () => dialog(`<h2>Connection log</h2><textarea readonly style="height:46vh;font-size:14px">${esc([navigator.userAgent, ...logs].join('\n'))}</textarea><div class="acts"><button class="go" id="cp">Copy</button><button data-close>Close</button></div>`, d => {
    $('#cp', d).onclick = async () => { const t = $('textarea', d); t.select(); try { await navigator.clipboard.writeText(t.value); } catch { document.execCommand('copy'); } toast('Copied'); };
  });
}

// ---------- Start ----------
window.addEventListener('resize', () => { if (live) paintLive(); else if (tab === 'train') render(); });
window.addEventListener('beforeunload', e => { if (live) e.preventDefault(); });
window.addEventListener('error', e => logs.push(`Error: ${e.message}`));
window.addEventListener('unhandledrejection', e => logs.push(`Error: ${e.reason?.message || e.reason}`));
(async () => {
  render();
  navigator.storage?.persist?.().catch(() => {});
  try { // a session cut off by a crash or a closed tab is kept
    for (const s of (await store.all()).filter(x => x.active)) {
      delete s.active; s.sum = C.summarize(s); await store.put(s);
      toast('Your last session was interrupted. It is saved in History.');
    }
  } catch (e) { logs.push(`Recovery failed: ${e?.message}`); }
  restore();
})();
