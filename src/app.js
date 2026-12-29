import * as C from './core.js';
import { Device, pick, hasBluetooth } from './ble.js';
import { fetchPlan, fetchNumbers, stravaAuthUrl, stravaExchange, stravaUpload, today } from './cloud.js';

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
const DEFAULTS = { ftp: 200, weightKg: 75, maxHr: 185, thrKmh: 12, step: 5, miles: /-US$/.test(navigator.language), sound: true, autoPause: true, autoUpload: true, saved: false };
const settings = { ...DEFAULTS, ...local.get('settings', {}) };
const guardLimit = sport => (sport === 'bike' ? settings.guardBike : settings.guardRun) || Math.round(settings.maxHr * 0.75);
let workouts = local.get('workouts', []);
let remembered = local.get('devices', {});
let plan = local.get('plan', { at: 0, list: [] }); // last calendar fetched from intervals.icu, kept for offline use
let icu = local.get('icu', null), strava = local.get('strava', null); // sign-ins, never part of a backup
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
// Bluefy refuses the standard wake lock and has its own switch, whose name reads backwards: apps used on real
// devices report that setScreenDimEnabled(true) is what stops the iPad from sleeping. The backup is a silent video.
// WebKit keeps the screen on for one only if it is visible, has an unmuted sound track and does not use `loop`.
let wakeLock;
function keepAwake(on) {
  const v = $('#awake'), bluefy = navigator.bluetooth?.setScreenDimEnabled, note = (how, e) => logs.push(`Screen on, ${how}: ${e?.message || e || 'ok'}`);
  if (bluefy) { try { Promise.resolve(navigator.bluetooth.setScreenDimEnabled(on)).catch(e => note('Bluefy', e)); } catch (e) { note('Bluefy', e); } }
  if (!on) { wakeLock?.release?.().catch(() => {}); wakeLock = null; v.pause(); v.hidden = true; return; }
  const video = () => { // must start directly from a tap
    try { if (navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch { /* music may pause */ }
    v.hidden = false; v.src ||= AWAKE_VIDEO; v.ontimeupdate = () => { if (v.currentTime > 2) v.currentTime = 0.1; };
    if (v.paused) v.play().catch(e => note('video', e));
  };
  if (settings.awakeVideo || (!bluefy && !navigator.wakeLock)) video();
  if (navigator.wakeLock && (!wakeLock || wakeLock.released)) navigator.wakeLock.request('screen').then(w => { if (live) wakeLock = w; else w.release(); }, e => { if (!bluefy) note('wake lock', e); });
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
  for (const k of Object.keys(devices)) { devices[k].forget(); delete devices[k]; }
  let p = 0, hr = 95, cad = 0;
  sim = { target: 120, timer: setInterval(() => {
    const t = now(), goal = sim.target;
    p += (goal - p) * 0.35; cad += (88 - cad) * 0.4; hr += (90 + (p / settings.ftp) * 75 - hr) * 0.03;
    metrics.set('power', p + (Math.random() - 0.5) * 12, t, 1); metrics.set('cadence', cad + (Math.random() - 0.5) * 3, t, 1); metrics.set('hr', Math.round(hr), t, 4);
    metrics.set('speedKmh', (live?.sport === 'run' && runGoal()) || 9, t, 2);
    if (live) live.beltSeen = true;
    paintDevices();
  }, 500) };
  toast('Demo devices on. Nothing here is real, and nothing is uploaded.'); render();
}
function stopDemo() { clearInterval(sim.timer); sim = null; metrics.r = {}; render(); }

// ---------- Session ----------
let live = null;
function banner(t) { if (live) { live.banner = t; live.bannerUntil = now() + 6; } }

/** mode: 'workout' | 'erg' | 'hill' | 'run' */
function begin(mode, workout, force = false) {
  const sport = workout?.sport ?? (mode === 'run' ? 'run' : 'bike'), role = sport === 'bike' ? 'trainer' : 'treadmill';
  if (!connected(role) && !force) {
    return dialog(`<h2>${ROLES[role]} not connected</h2><p class="dim">${sport === 'bike' ? 'Without it there is no power reading and ERG cannot set the resistance.' : 'Connect it and the app shows the belt speed the treadmill sends. Turn it on first, and close Zwift and the KS Fit app. Without it there is no speed or distance unless you enter the speed yourself.'}</p>
      <div class="acts"><button class="go" id="c">Connect ${ROLES[role].toLowerCase()}</button><button id="f">Start anyway</button><button data-close>Cancel</button></div>`, d => {
      $('#c', d).onclick = () => connect(role); $('#f', d).onclick = () => { closeDialog(); begin(mode, workout, true); };
    });
  }
  closeDialog(); unlockAudio(); keepAwake(true);
  if (sport === 'run' && !connected('treadmill')) delete metrics.r.speedKmh; // nothing left over from an earlier run
  const h = new Date().getHours(), part = h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening';
  const name = `${part} indoor ${sport === 'bike' ? 'ride' : 'run'}${workout ? ': ' + workout.name : ''}`;
  live = {
    mode, sport, workout, player: workout ? new C.Player(workout, settings.ftp, settings.thrKmh) : null, state: null,
    ses: { ...C.newSession(sport, name, Date.now(), settings, workout?.name ?? null), workoutId: workout?.id ?? null, demo: !!sim }, throttle: new C.ErgThrottle(), guard: new C.HrGuard(sport), freeBase: null,
    erg: Math.round((settings.ftp * 0.6) / 5) * 5, grade: 1, belt: null, beltSeen: sport === 'run' && connected('treadmill'), sentGrade: null, still: settings.autoPause ? 3 : 0, paused: false, auto: false,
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
  const held = w => ({ power: Math.round(w * (1 - guardCut())) });
  if (planning()) return live.state.power !== null ? held(live.state.power) : { grade: live.grade };
  return live.mode === 'hill' ? { grade: live.grade } : held(live.erg);
}
/** The heart rate guard is offered only in zone 2 work. A treadmill run without a plan counts, because only the runner knows it is easy. */
function guardable() {
  const L = live;
  if (planning()) return !(L.sport === 'bike' && L.state.power === null) && C.zone2Step(L.player.workout, L.state.index, settings.ftp, settings.thrKmh, guardLimit(L.sport));
  return L.sport === 'run' ? !L.player : L.mode !== 'hill' && C.zone(L.erg / settings.ftp) === 2;
}
const guardCut = () => (live.guard.on && live.guard.cut && guardable() ? live.guard.cut : 0);
/** Belt speed to run at, in km/h: the plan's, lowered by the guard. Without a plan there is one only while the guard holds back. */
function runGoal() {
  const base = (planning() && live.state.speedKmh) || (guardCut() ? live.freeBase : null);
  return base ? base * (1 - guardCut()) : null;
}
function runGuard(t) {
  const L = live, g = L.guard, hr = metrics.get('hr', t), kmh = metrics.get('speedKmh', t), goal = L.sport === 'run' ? runGoal() : null;
  if (!g.cut) L.freeBase = kmh;
  const change = g.update(hr, guardLimit(L.sport), guardable(), !goal || !g.cut || kmh <= goal + 0.25);
  if (!change) return;
  const to = L.sport === 'bike' ? `${control().power} W` : `${spd(runGoal() ?? L.freeBase ?? 0)} ${speedUnit()}`;
  banner(L.sport === 'bike' ? `Heart rate ${hr}: ${change < 0 ? 'easing' : 'back up'} to ${to}` : goal || L.freeBase ? `Heart rate ${hr}: set the belt to ${to}` : `Heart rate ${hr}: ${change < 0 ? 'slow down a little' : 'you can speed up a little'}`);
  beep(change < 0 ? 440 : 620, 180); if (L.sport === 'run') beep(change < 0 ? 440 : 620, 180, 0.25);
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
  if (live.sport === 'run') { if (live.beltSeen) return; live.belt = live.belt === null ? runGoal() ?? (settings.miles ? 3 * C.KM_PER_MI : 5) : Math.min(Math.max(Math.round((live.belt + dir * 0.1 * (settings.miles ? C.KM_PER_MI : 1)) * 1000) / 1000, 0), 25); metrics.set('speedKmh', live.belt, now(), C.SRC.trainer); }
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
  if (t - (live.awakeAt ?? t) > 30) { keepAwake(true); live.awakeAt = t; } live.awakeAt ??= t; // in case something else switched it off
  let n = 0;
  while (live && t >= live.next) { tick(Date.now() - (t - live.next) * 1000); live.next += 1; n++; }
  if (n && live) paintLive();
}
function tick(dateMs) {
  const t = now(), L = live;
  const blind = L.sport === 'run' && !L.beltSeen && L.belt === null; // no treadmill, and no speed entered
  if (L.sport === 'run' && !L.beltSeen && !blind) metrics.set('speedKmh', L.belt, t, C.SRC.trainer);
  const p = metrics.get('power', t), cad = metrics.get('cadence', t);
  L.p3.push(p ?? 0); if (L.p3.length > 3) L.p3.shift();
  const moving = L.sport === 'bike' ? cad > 0 || p > 0 : blind || metrics.get('speedKmh', t) > 0.3;
  L.still = moving ? 0 : L.still + 1;
  L.auto = settings.autoPause && L.still >= 3;
  if (L.paused || L.auto) { sendControl(); return; }
  if (planning()) {
    const st = L.state.step; // without a speed, steps set by distance run for their planned time
    L.player.advance(1, blind ? (st.distanceM || 0) / st.duration : (metrics.get('speedKmh', t) ?? 0) / 3.6);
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
  runGuard(t);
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
    if (shouldUpload(ses)) ses.strava = { state: 'waiting' };
    try { await store.put(ses); } catch (e) {
      live.saving = false; // keep the session on screen rather than lose it
      return dialog(`<h2>The session could not be saved</h2><p>${esc(e?.message)}</p><p>It is still open. Send the .fit file somewhere safe before you discard it.</p><div class="acts"><button class="go" id="s">Share .fit file</button><button data-close>Back</button></div>`, d => { $('#s', d).onclick = () => shareFit(ses); });
    }
    stopLive(); showSession(ses.id); syncStrava();
  } else {
    stopLive(); await store.del(ses.id).catch(() => {}); render();
    if (save) toast('Shorter than 10 seconds, so not saved.');
  }
}

// ---------- Live screen ----------
/** The iPad is mostly used lying down, so that layout has its own markup. Upright keeps the stacked one. */
const wide = () => innerWidth > innerHeight && innerWidth >= 900;
const ICON = { pause: '<path d="M8 5v14M16 5v14"/>', skip: '<path d="M5 5l9 7-9 7zM19 5v14"/>', back: '<path d="M19 5l-9 7 9 7zM5 5v14"/>', more: '<path d="M12 5v14M5 12h14"/>', lap: '<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>' };
const icon = k => `<svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>`;
function buildLive() {
  const bike = live.sport === 'bike', wk = !!live.player;
  $('#shell').hidden = true;
  const el = $('#live');
  el.hidden = false; el.className = `${live.sport}${wk ? ' plan' : ''}`;
  live.lights = null; live.wide = wide(); // both are redrawn when the iPad is turned
  el.classList.toggle('wide', live.wide);
  const guard = '<button id="guard" role="switch" hidden><span></span><i></i></button>', second = bike ? 'Cadence' : settings.miles ? 'Miles' : 'Kilometres';
  const effort = `<section id="effort"><div class="ends"><span id="mainLabel"></span><span id="mainSub"></span></div><div class="huge"><span id="main">--</span>${bike ? '<small>W</small>' : ''}</div>
      <div class="ctl"><button data-adj="-1" aria-label="Decrease">−</button><div class="side" id="belt"><span id="beltL">Belt speed</span><b id="beltV">--</b><span id="beltSub"></span></div>
        <button id="tgtBox"><span id="tgtLabel"></span><b id="tgt">--</b><span id="tgtSub"></span></button><button data-adj="1" aria-label="Increase">+</button></div></section>`;
  const b = (k, t, id = '') => `<button data-do="${k}" ${id}>${live.wide && ICON[k] ? icon(k) : ''}<span>${t}</span></button>`;
  const steps = wk ? b('back', 'Back') + b('more', '+1 min') + b('skip', 'Skip') : b('lap', 'Lap'), end = '<button data-do="end" class="end">End</button>', pause = b('pause', '<span id="pause">Pause</span>', 'class="pause"');
  el.innerHTML = live.wide ? `<div class="hero">${effort}<div class="col"><section class="card clk"><h1 id="msg"></h1><div class="big" id="clk">0:00</div><p id="clkSub"></p></section>
      <section class="card line"><div><p class="dim">Heart rate</p>${guard}</div><b id="hr">--</b></section><section class="card line"><p class="dim">${second}</p><b id="second">--</b></section></div></div>
    <section class="strip"><div class="ends"><p id="totals"></p><p id="lights"></p></div><canvas id="chart" aria-label="Session chart"></canvas></section>
    <div class="pad">${pause}${wk ? b('skip', 'Skip') + b('back', 'Back') + b('more', '+1 min') : steps}${end}</div><p id="note" role="status" hidden></p>`
  : `<header class="top"><h1 id="msg"></h1>${guard}<p id="lights"></p></header>
    <div class="hero">${effort}<div class="col"><section class="card clk"><p class="dim" id="clkLabel"></p><div class="big" id="clk">0:00</div><p id="clkSub"></p></section>
      <div class="pair"><section class="card"><p class="dim">Heart rate</p><b id="hr">--</b></section><section class="card"><p class="dim">${second}</p><b id="second">--</b></section></div></div></div>
    <canvas id="chart" aria-label="Session chart"></canvas>
    <div class="bar"><p id="totals"></p>${steps}${pause}${end}</div>`;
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
    if (b.dataset.pair) return connect(b.dataset.pair); // straight from the tap, as the picker requires
    if (b.id === 'guard') { live.guard.set(!live.guard.on); sendControl(true); banner(live.guard.on ? `Guard on. ${live.sport === 'bike' ? 'Watts ease' : 'You get a lower belt speed'} when heart rate stays over ${guardLimit(live.sport)}.` : 'Guard off'); }
    if (b.id === 'tgtBox' && planning()) adjustWhole();
    if (live) paintLive();
  };
  hold(el, '[data-adj]', b => adjust(+b.dataset.adj));
}
/** Scales the whole workout, and undoes earlier + and − taps. */
function adjustWhole() {
  dialog(`<h2>Adjust the whole workout</h2><div class="stepper"><button data-int="-1" aria-label="Easier">−</button><b id="int"></b><button data-int="1" aria-label="Harder">+</button></div>
    <div class="acts"><button id="reset">Back to the plan</button><button data-close class="go">Done</button></div>`, d => {
    const show = () => { $('#int', d).textContent = live.player.intensity + '%'; };
    const apply = () => { live.state = live.player.state(); sendControl(true); show(); paintLive(); };
    hold(d, '[data-int]', b => { if (!live || !planning()) return; live.player.intensity = Math.min(Math.max(live.player.intensity + +b.dataset.int, 50), 150); apply(); });
    $('#reset', d).onclick = () => { if (live && planning()) { live.player.intensity = 100; live.player.offset = 0; apply(); } };
    show();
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
  if (!s.start) return s.note || (s.kind === 'free' ? 'free' : 'no target');
  const v = C.stepValue(s, 0, settings.ftp, settings.thrKmh), e = s.end ? C.stepValue(s, s.duration, settings.ftp, settings.thrKmh) : null;
  const run = s.start.u === 'thr' || s.start.u === 'kmh', f = x => (run ? spd(x) : Math.round(x));
  return `${f(v)}${e !== null ? ' to ' + f(e) : ''} ${run ? speedUnit() : 'W'}${s.note ? `, ${s.note.toLowerCase()}` : ''}`;
};
const lengthText = s => (s.distanceM ? metresText(s.distanceM) : mins2(s.duration));
const metresText = m => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m % 1000 ? 2 : 0)} km`);
function paintLive() {
  const L = live, t = now(), bike = L.sport === 'bike', set = (id, v) => { const e = $('#' + id); if (e && e.textContent !== String(v)) e.textContent = v; };
  const s = planning() ? L.state : null, sm = L.ses.samples, last = sm[sm.length - 1];
  const p = metrics.get('power', t), hr = metrics.get('hr', t), cad = metrics.get('cadence', t), kmh = metrics.get('speedKmh', t);
  $('#live').classList.toggle('paused', L.paused || L.auto);
  if (s && L.numbered !== L.player.workout) { L.numbered = L.player.workout; L.hard = L.numbered.steps.map((x, i) => (x.kind === 'active' ? i : -1)).filter(i => i >= 0); }
  const nth = s && L.hard.length > 1 && L.hard.includes(s.index) ? ` ${L.hard.indexOf(s.index) + 1} of ${L.hard.length}` : '';
  const doing = s ? s.step.note || stepName(s.step) + nth + (s.step.cadence ? ` at ${s.step.cadence} rpm` : '') : L.finished ? 'Workout done' : L.mode === 'erg' ? 'ERG ride' : L.mode === 'hill' ? 'Free ride' : 'Treadmill run';
  const say = L.paused ? 'Paused' : t < L.bannerUntil ? L.banner : L.auto ? (bike ? 'Start pedalling to begin the clock' : connected('treadmill') && metrics.get('speedKmh', t) === null ? 'Waiting for the treadmill to send its speed' : 'Start the belt to begin the clock') : s?.cue || '';
  set('msg', L.wide ? doing : say || doing);
  if (L.wide) { set('note', say); $('#note').hidden = !say; }
const lights = [bike ? 'trainer' : 'treadmill', 'hr'].map(r => (sim || devices[r] ? `<span><i class="dot ${sim ? 'connected' : devices[r].state}"></i>${sim ? 'Demo' : ROLES[r]}</span>` : `<button data-pair="${r}">Pair ${ROLES[r].toLowerCase()}</button>`)).join('');
  if (L.lights !== lights) { L.lights = lights; $('#lights').innerHTML = lights; } // redrawn only on change, so that a tap is never lost
  const c = control(), panel = f => { const z = f > 0 ? C.zone(f, L.sport) : 0, e = $('#effort'); e.style.background = z ? ZONES[z - 1] : ''; e.classList.toggle('lit', !!z); return z; };
  const gd = guardable(), cut = guardCut(), gb = $('#guard');
  gb.hidden = !gd; gb.setAttribute('aria-checked', L.guard.on); $('span', gb).textContent = `${L.wide ? 'Guard' : 'Heart rate guard'} ${guardLimit(L.sport)}`;
  const why = cut ? (L.guard.atFloor ? 'Lowest the guard goes' : hr === null ? 'Held, no heart rate' : 'Lowered for heart rate') : '';
  if (bike) {
    const avg = p === null ? null : Math.round(L.p3.reduce((a, b) => a + b, 0) / Math.max(L.p3.length, 1));
    const z = panel(avg / settings.ftp);
    set('mainLabel', 'Power'); set('main', avg ?? '--');
    set('mainSub', z ? `Zone ${z}, ${['easy', 'endurance', 'tempo', 'threshold', 'VO2 max', 'anaerobic', 'sprint'][z - 1]}` : '');
    if (c.power !== undefined) {
      const o = s ? s.power - s.planned : 0;
      set('tgtLabel', 'ERG target'); set('tgt', c.power); set('tgtSub', why || (!s ? 'Watts' : o ? `${o > 0 ? '+' : '−'}${Math.abs(o)} W from plan` : 'As planned'));
    } else { set('tgtLabel', 'Hill'); set('tgt', `${c.grade.toFixed(1)}%`); set('tgtSub', 'Gradient'); }
    set('second', cad === null ? '--' : Math.round(cad));
  } else {
    const goal = runGoal(), off = goal && kmh !== null ? kmh - goal : null;
    panel(kmh === null ? 0 : kmh / settings.thrKmh);
    set('mainLabel', `Pace per ${settings.miles ? 'mile' : 'km'}`); set('main', kmh === null ? '--' : pace(kmh));
    set('mainSub', off === null ? '' : Math.abs(off) <= 0.3 ? 'On target' : `${off < 0 ? 'Speed up' : 'Slow down'} by ${spd(Math.abs(off))} ${speedUnit()}`);
    set('beltV', kmh === null ? '--' : spd(L.beltSeen ? kmh : L.belt)); set('beltL', L.beltSeen ? (kmh === null ? 'Waiting for treadmill' : 'Belt speed') : L.belt !== null ? 'Speed you entered' : 'Enter belt speed');
    set('beltSub', L.beltSeen && kmh !== null ? 'From the treadmill' : '');
    set('tgtLabel', goal ? 'Set the belt to' : 'Average pace'); set('tgt', goal ? `${spd(goal)} ${speedUnit()}` : sm.length ? pace((last.d / sm.length) * 3.6) : '--'); set('tgtSub', goal ? why : '');
    document.querySelectorAll('[data-adj]').forEach(b => { b.hidden = L.beltSeen; });
    set('second', dst(last?.d ?? 0));
  }
  $('#belt').hidden = bike;
  if (s) {
    set('clkLabel', `${s.leftM === null ? 'Left' : 'Metres left'} in step ${s.index + 1} of ${L.player.workout.steps.length}`);
    set('clk', s.leftM === null ? C.clock(s.left) : Math.ceil(s.leftM));
    set('clkSub', `${s.leftM !== null && L.wide ? 'Metres left. ' : ''}${s.next ? `Next: ${lengthText(s.next)}, ${targetText(s.next)}` : 'Last step'}`);
  } else {
    const lap = L.ses.laps[L.ses.laps.length - 1];
    set('clkLabel', 'Time'); set('clk', C.clock(sm.length)); set('clkSub', `Lap ${L.ses.laps.length}: ${C.clock(sm.length - lap.i)}`);
  }
  const bits = [[C.clock(sm.length), 'done'], ...(s ? [[C.clock(s.totalLeft), 'left']] : []), ...(bike ? [[dst(last?.d ?? 0), distUnit()]] : [])];
  for (const [id, n] of [['main', bike ? 3 : 4], ['clk', L.wide ? 4 : 5], ['second', 3]]) { const e = $('#' + id); e.classList.toggle('long', e.textContent.length > n); }
  $('#totals').innerHTML = bits.map(b => `<span><b>${b[0]}</b> ${b[1]}</span>`).join('');
  set('hr', hr ?? '--'); set('pause', L.paused ? 'Resume' : 'Pause');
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
function profile(g, w, h, wk, max) {
  const total = C.totalDuration(wk);
  let t = 0;
  for (const s of wk.steps) {
    const at = x => C.stepIntensity(s, x, settings.ftp, settings.thrKmh) ?? 0.5;
    const a = at(0), b = at(s.duration), x0 = (t / total) * w, x1 = ((t + s.duration) / total) * w, y = v => h - (Math.min(v, max) / max) * (h - 4);
    g.fillStyle = s.start ? ZONES[C.zone((a + b) / 2, wk.sport) - 1] : '#4A5158';
    g.beginPath(); g.moveTo(x0, h); g.lineTo(x0, y(a)); g.lineTo(Math.max(x1 - 1, x0 + 0.5), y(b)); g.lineTo(Math.max(x1 - 1, x0 + 0.5), h); g.fill();
    t += s.duration;
  }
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
    profile(g, w, h, L.player.workout, max);
    g.fillStyle = 'rgba(20,23,26,.58)'; g.fillRect(x, 0, w - x, h); // what is still to come is dimmed
    L.trace ??= [];
    const v = sm.length ? val(sm[sm.length - 1]) : null;
    if (L.traceN !== sm.length) { L.trace.push([L.player.elapsed, v]); L.traceN = sm.length; }
    let prev = -1;
    line(g, L.trace.map(([t, y]) => { const jump = t < prev; prev = t; return y === null || jump ? null : [(t / L.player.total) * w, h - (Math.min(y, max) / max) * (h - 4)]; }), '#fff', 1.5);
    g.fillStyle = '#fff'; g.fillRect(x - 2, 0, 4, h);
  } else history(g, w, h, sm.slice(-600), 600);
}
function history(g, w, h, sm, span) {
  const bike = sm.some(s => s.p !== null), thr = bike ? settings.ftp : settings.thrKmh, get = s => (bike ? s.p : s.v === null ? null : s.v * 3.6);
  const n = Math.max(1, Math.ceil(span / Math.max(w / 3, 1))), bins = [];
  for (let i = 0; i < sm.length; i += n) {
    const x = sm.slice(i, i + n), mean = a => (a.length ? a.reduce((p, q) => p + q, 0) / a.length : null);
    bins.push({ e: mean(x.map(get).filter(v => v !== null)), h: mean(x.map(s => s.h).filter(Boolean)) });
  }
  const max = Math.max(thr * 1.1, ...bins.map(b => b.e ?? 0)) * 1.05, X = i => ((i * n) / Math.max(span, 1)) * w, sport = bike ? 'bike' : 'run';
  bins.forEach((b, i) => { if (b.e > 0) { const y = (b.e / max) * (h - 6); g.fillStyle = ZONES[C.zone(b.e / thr, sport) - 1]; g.fillRect(X(i), h - y, X(i + 1) - X(i) + 0.4, y); } });
  const hrs = bins.map(b => b.h).filter(Boolean);
  if (hrs.length) {
    const lo = 60, hi = Math.max(settings.maxHr, ...hrs), pts = bins.map((b, i) => (b.h ? [X(i + 0.5), h - ((b.h - lo) / (hi - lo)) * (h - 10) - 2] : null));
    line(g, pts, '#0E1012', 6); line(g, pts, '#FF8A66', 2.6);
  }
}

// ---------- Screens ----------
let tab = 'train';
const setTab = t => { tab = t; document.querySelectorAll('nav button').forEach(b => ((b.dataset.tab === t || (t === 'workouts' && b.dataset.tab === 'train')) ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'))); };
function render() { shown = null; setTab(tab); ({ train: viewTrain, workouts: viewWorkouts, history: viewHistory, fitness: viewFitness, settings: viewSettings })[tab](); }
$('nav').onclick = e => { const t = e.target.closest('button')?.dataset.tab; if (t) { tab = t; render(); $('#view').scrollTop = 0; } };

const TICK = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>';
const dateLabel = d => (d === today() ? 'Today' : d === today(1) ? 'Tomorrow' : new Date(d + 'T12:00').toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' }));
const tssText = w => { const t = C.estimatedTSS(w, settings.ftp); return t === null ? '' : `${Math.round(t)} TSS`; };
const facts = w => [w.sport === 'bike' ? 'Bike' : 'Run', mins(C.totalDuration(w)), w.plain ? 'No steps' : tssText(w)].filter(Boolean).join(', ');
let doneSecs = {}; // recorded time per planned workout; half of it or more counts as done
const upcoming = () => plan.list.filter(w => w.date >= today() && !(doneSecs[w.id] >= C.totalDuration(w) / 2));

let homeSeq = 0;
async function viewTrain() {
  const seq = ++homeSeq;
  let all = [];
  try { all = (await store.all()).filter(s => s.sum && !s.active); } catch { /* shown empty */ }
  doneSecs = {};
  for (const s of all) if (s.workoutId && !s.demo) doneSecs[s.workoutId] = (doneSecs[s.workoutId] || 0) + s.sum.timer;
  if (tab !== 'train' || live || seq !== homeSeq) return;
  const next = upcoming(), hero = next[0] || workouts[0] || C.BUILT_INS[0], others = next.slice(1).filter(w => w.date === hero.date);
  const d0 = new Date(), monday = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - ((d0.getDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => ({ d: new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i).toDateString(), bike: 0, run: 0 }));
  for (const s of all) { const x = !s.demo && days.find(k => k.d === new Date(s.start).toDateString()); if (x) x[s.sport] += s.sum.timer; }
  const sum = k => days.reduce((a, x) => a + x[k], 0), top = Math.max(3600, ...days.map(x => x.bike + x.run)), hm = t => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`, last = all[0];
  const notes = `${!hasBluetooth() && !sim ? '<div class="note"><h2>This browser cannot use Bluetooth</h2><p>On the iPad, open this page in the free Bluefy browser.</p><div class="acts"><button class="go" id="need">Show me how</button><button id="demo">Look around in demo mode</button></div></div>' : ''}
  ${!settings.saved ? '<div class="note ends"><p><b>Set your FTP and threshold pace first.</b> Workouts scale from them.</p><button class="go" id="setup">Open settings</button></div>' : ''}`;
  const syncErr = icu && plan.error ? `<p class="small bad">${esc(plan.error + (plan.at ? ' Showing the last calendar it fetched.' : ''))}</p>` : '', on = (q, f) => { const e = $(q); if (e) e.onclick = f; };
  const lastCard = last ? `<button class="card last" id="last"><span class="dim">Last session</span><b>${esc(last.workoutName || last.name)}</b><span class="dim">${mins(last.sum.timer)}, ${dst(last.sum.dist)} ${distUnit()}</span>${stravaLine(last)}</button>` : '<section class="card last"><span class="dim">Last session</span><b>None yet</b><span class="dim">Your rides and runs appear here.</span></section>';
  const quick = `<div class="quick"><button data-mode="erg"><b>ERG ride</b>Hold a wattage</button><button data-mode="hill"><b>Free ride</b>Set a hill</button><button data-mode="run"><b>Treadmill</b>Just run</button><button id="lib"><b>Workouts</b>${wide() ? 'Library' : icu ? 'Calendar and library' : 'Import or write'}</button></div>`;
  const top3 = next.slice(1, 4), short = d => (d === today() ? 'Today' : new Date(d + 'T12:00').toLocaleDateString([], { weekday: 'short' })), tint = w => ZONES[C.zone(Math.max(...w.steps.map(s => (C.stepIntensity(s, 0, settings.ftp, settings.thrKmh) ?? 0.6))), w.sport) - 1];
  $('#view').innerHTML = wide() ? `${notes}<div class="home"><div class="left">
    <section class="next"><div class="ends"><div><p class="dim">${next.length ? `${dateLabel(hero.date)}, from intervals.icu` : hero.builtIn ? 'Sample workout' : 'Latest workout'}</p><h1>${esc(hero.name)}</h1><p class="lead">${facts(hero)}</p></div><button class="go start" id="go">Start</button></div><button class="art" id="peek" aria-label="See the steps"><canvas></canvas></button></section>${quick}</div>
    <div class="right"><div class="card devs" id="devs"></div>
    ${top3.length ? `<section class="card soon"><h2>Coming up</h2>${syncErr}${top3.map((w, i) => `<button data-also="${i}"><span class="dim">${short(w.date)}</span><i style="background:${tint(w)}"></i><span><b>${esc(w.name)}</b><span class="dim small">${facts(w)}</span></span></button>`).join('')}</section>${top3.length < 3 ? lastCard : ''}` : `<section class="card soon"><h2>Coming up</h2>${syncErr || (icu ? '<p class="dim">Nothing more on your intervals.icu calendar this week.</p>' : '<p class="dim">Connect intervals.icu to see your planned rides and runs here.</p><button id="conn" class="go">Connect</button>')}</section>${lastCard}`}
    <section class="card sum"><div><h2>This week</h2><p class="small"><span class="bk">Bike ${hm(sum('bike'))}</span> <span class="rn">Run ${hm(sum('run'))}</span></p></div><b class="num">${hm(sum('bike') + sum('run'))}</b></section></div></div>`
  : `${notes}
  <div class="devs" id="devs"></div>
  <section class="next"><div class="ends"><div><p class="dim">${next.length ? `${dateLabel(hero.date)}, from intervals.icu` : hero.builtIn ? 'Sample workout' : 'Latest workout'}</p><h1>${esc(hero.name)}</h1><p class="lead">${facts(hero)}</p></div><button class="go start" id="go">Start</button></div>
    ${others.length ? `<div class="also">${others.map((w, i) => `<button data-also="${i}">Also ${dateLabel(w.date).toLowerCase()}: ${esc(w.name)}</button>`).join('')}</div>` : ''}<button class="art" id="peek" aria-label="See the steps"><canvas></canvas></button></section>
  ${icu ? `<p class="small sync ${plan.error ? 'bad' : 'dim'}">${esc(plan.error ? plan.error + (plan.at ? ' Showing the last calendar it fetched.' : '') : !next.length ? 'Nothing left on your intervals.icu calendar this week.' : '')}</p>` : ''}
  <div class="duo"><section class="card week"><div><h2>This week</h2><b class="num">${hm(sum('bike') + sum('run'))}</b><p class="small"><span class="bk">Bike ${hm(sum('bike'))}</span> <span class="rn">Run ${hm(sum('run'))}</span></p></div>
      <div class="bars" aria-hidden="true">${days.map((x, i) => `<div><i class="r" style="height:${(x.run / top) * 78}px"></i><i class="b" style="height:${(x.bike / top) * 78}px"></i>${x.run + x.bike ? '' : '<i></i>'}<span>${'MTWTFSS'[i]}</span></div>`).join('')}</div></section>
    ${lastCard}</div>
  ${quick}`;
  renderDevices();
  drawProfile($('.next canvas'), hero);
  on('#conn', connectIcu); on('#go', () => begin('workout', hero)); on('#peek', () => showWorkout(hero)); on('#last', last && (() => showSession(last.id))); on('#lib', () => { tab = 'workouts'; render(); $('#view').scrollTop = 0; });
  document.querySelectorAll('[data-also]').forEach(b => { b.onclick = () => showWorkout((wide() ? top3 : others)[b.dataset.also]); });
  document.querySelectorAll('[data-mode]').forEach(b => { b.onclick = () => begin(b.dataset.mode); });
  on('#need', needBluefy); on('#demo', startDemo); on('#setup', () => { tab = 'settings'; render(); });
}
function viewWorkouts() {
  const next = upcoming(), list = [...next, ...workouts, ...C.BUILT_INS];
  const cards = (l, from) => `<div class="cards">${l.map((w, i) => `<button class="wk" data-i="${from + i}">${w.date ? `<span class="dim small">${dateLabel(w.date)}</span>` : ''}<h3>${esc(w.name)}</h3><span class="dim small">${facts(w)}</span><canvas></canvas></button>`).join('')}</div>`;
  $('#view').innerHTML = `<div class="ends"><h1>Workouts</h1><div class="acts"><button class="go" id="imp">Import files</button><button id="type">Write one</button><input type="file" id="file" multiple hidden></div></div>
    <div class="ends"><h2>intervals.icu</h2>${icu ? '<button id="sync">Refresh</button>' : ''}</div>
    ${!icu ? '<div class="card ends"><p>Connect once, and your planned rides and runs appear here by themselves.</p><button class="go" id="conn">Connect</button></div>' : next.length ? cards(next, 0) : `<p class="${plan.error ? 'bad' : 'dim'}">${esc(plan.error || 'No rides or runs left on your calendar for the next seven days.')}</p>`}
    ${workouts.length ? `<h2>Your library</h2>${cards(workouts, next.length)}` : ''}<h2>Samples</h2>${cards(C.BUILT_INS, next.length + workouts.length)}`;
  document.querySelectorAll('.wk').forEach(b => { drawProfile($('canvas', b), list[b.dataset.i]); b.onclick = () => showWorkout(list[b.dataset.i]); });
  $('#imp').onclick = () => $('#file').click(); $('#type').onclick = typeWorkout; $('#file').onchange = e => importFiles([...e.target.files]);
  if (icu) $('#sync').onclick = async e => { e.target.disabled = true; await syncPlan(); toast(plan.error || 'Calendar is up to date'); }; else $('#conn').onclick = connectIcu;
}
function deviceValue(role) {
  const v = metrics.get({ trainer: 'power', treadmill: 'speedKmh', hr: 'hr' }[role], now());
  return v === null ? '--' : role === 'treadmill' ? `${spd(v)} ${speedUnit()}` : `${Math.round(v)} ${role === 'hr' ? 'bpm' : 'W'}`;
}
function renderDevices() {
  const el = $('#devs');
  if (!el) return;
  el.innerHTML = Object.entries(ROLES).map(([r, label]) => {
    const d = devices[r], st = sim ? 'connected' : d?.state || 'off', on = st === 'connected';
    return `<button class="dev" data-dev="${r}"><span class="${on ? '' : 'dim'}"><i class="dot ${st}"></i>${esc(sim ? label : d?.name || label)}</span>${on ? `<b data-val="${r}">${deviceValue(r)}</b>` : `<b class="${d ? 'dim' : 'hot'}">${d ? 'Looking…' : 'Connect'}</b>`}</button>`;
  }).join('');
  el.onclick = e => {
    const r = e.target.closest('[data-dev]')?.dataset.dev;
    if (!r || sim) return;
    if (!devices[r]) return connect(r); // straight from the tap, as the picker requires
    showDevice(r);
  };
}
function showDevice(r) {
  const d = devices[r], on = d.state === 'connected';
  dialog(`<h2>${esc(d.name)}</h2><p class="dim">${on ? `Connected over ${d.protocol}${d.battery !== null ? `, battery ${d.battery}%` : ''}` : 'Not found yet. It connects by itself when it is awake and near.'}</p>${d.error ? `<p class="bad">${esc(d.error)}</p>` : ''}
    <div class="acts"><button id="off">${on ? 'Disconnect' : 'Stop looking'}</button><button id="other">Choose another</button><button data-close class="go">Done</button></div>`, x => {
    $('#off', x).onclick = () => { d.forget(); delete devices[r]; delete metrics.r[{ trainer: 'power', treadmill: 'speedKmh', hr: 'hr' }[r]]; x.close(); renderDevices(); };
    $('#other', x).onclick = () => connect(r);
  });
}
function paintDevices() { document.querySelectorAll('[data-val]').forEach(e => { e.textContent = deviceValue(e.dataset.val); }); }
setInterval(() => { if (!live) paintDevices(); }, 1000);

// ---------- intervals.icu and Strava ----------
let planBusy = null;
/** Fetches the calendar. Failures keep the last one, so a workout is still there without internet. */
function syncPlan() {
  if (!icu) return Promise.resolve();
  return planBusy ??= (async () => {
    const key = icu.key;
    try { const list = await fetchPlan(key); if (icu?.key === key) plan = { at: Date.now(), list, error: null }; } catch (e) {
      logs.push(`Calendar: ${e.message}`);
      if (icu?.key === key) plan = { ...plan, error: e.kind === 'auth' ? 'intervals.icu refused the key. Enter it again in Settings.' : e.message };
    } finally { planBusy = null; }
    if (icu) local.set('plan', plan);
    if (!live && !$('#dlg').open && (tab === 'train' || tab === 'workouts')) render();
  })();
}
function connectIcu() {
  dialog(`<h2>Connect intervals.icu</h2><p>Your key is on <a href="https://intervals.icu/settings" target="_blank" rel="noopener">intervals.icu Settings</a>, near the bottom under Developer Settings.</p>
    <label>API key<input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label><p class="dim small">It stays in this browser and is sent only to intervals.icu.</p><p class="bad" id="err"></p>
    <div class="acts"><button class="go" id="ok">Connect</button><button data-close>Cancel</button></div>`, d => {
    $('#ok', d).onclick = async e => {
      const key = $('#key', d).value.trim(), err = t => { $('#err', d).textContent = t; };
      if (!/^[\x21-\x7e]{8,}$/.test(key)) return err('Paste the whole key.');
      e.target.disabled = true; err('');
      try {
        const list = await fetchPlan(key);
        icu = { key }; plan = { at: Date.now(), list, error: null };
        if (!local.set('icu', icu)) toast('This browser refused to store the key, so you will need it again next time.');
        local.set('plan', plan); d.close(); render(); offerNumbers();
      } catch (x) { err(x.kind === 'auth' ? 'intervals.icu refused that key. Check that it is complete.' : x.message); e.target.disabled = false; }
    };
  });
}
async function offerNumbers() {
  let n = {};
  try { n = await fetchNumbers(icu.key); } catch (e) { logs.push(`Numbers: ${e.message}`); }
  const rows = [['ftp', 'Bike FTP', v => `${v} W`], ['thrKmh', 'Threshold pace', v => `${pace(v)} per ${distUnit()}`], ['maxHr', 'Maximum heart rate', v => v], ['guardBike', 'Heart rate guard, rides', v => v], ['guardRun', 'Heart rate guard, runs', v => v], ['weightKg', 'Weight', v => (settings.miles ? `${Math.round(v * 2.2046226)} lb` : `${v} kg`)]].filter(([k]) => n[k] && Math.abs(n[k] - (k === 'guardBike' ? guardLimit('bike') : k === 'guardRun' ? guardLimit('run') : settings[k])) > (k === 'weightKg' ? 0.5 : 0.05));
  if (!rows.length || live) return toast(`Connected. ${plan.list.length} planned ${plan.list.length === 1 ? 'workout' : 'workouts'} found.`);
  dialog(`<h2>Connected. Use your intervals.icu numbers?</h2><p class="dim">They differ from the ones in this app, which set how hard your workouts are.</p><table><thead><tr><th></th><th>This app</th><th>intervals.icu</th></tr></thead><tbody>${rows.map(([k, l, f]) => `<tr><td>${l}</td><td>${f(k === 'guardBike' ? guardLimit('bike') : k === 'guardRun' ? guardLimit('run') : settings[k])}</td><td>${f(n[k])}</td></tr>`).join('')}</tbody></table>
    <div class="acts"><button class="go" id="use">Use intervals.icu numbers</button><button data-close>Keep mine</button></div>`, d => {
    $('#use', d).onclick = () => { for (const [k] of rows) settings[k] = n[k]; settings.saved = true; local.set('settings', settings); d.close(); render(); };
  });
}

const redirectUri = () => location.origin + location.pathname;
function connectStrava() {
  dialog(`<h2>Connect Strava</h2><ol><li>Open <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener">Strava's API page</a> and create an app. Any name and website will do.</li><li>Set <b>Authorization Callback Domain</b> to <b>${esc(location.hostname)}</b></li><li>Copy its Client ID and Client Secret here, then approve access.</li></ol>
    <div class="cards"><label>Client ID<input id="cid" inputmode="numeric" autocomplete="off" value="${esc(strava?.id || '')}"></label><label>Client Secret<input id="sec" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label></div>
    <p class="dim small">Both stay in this browser and are sent only to Strava.</p><p class="bad" id="err"></p><div class="acts"><button class="go" id="ok">Continue to Strava</button><button data-close>Cancel</button></div>`, d => {
    $('#ok', d).onclick = () => {
      const id = $('#cid', d).value.trim(), secret = $('#sec', d).value.trim();
      if (!/^\d+$/.test(id) || !/^[0-9a-f]{30,}$/i.test(secret)) { $('#err', d).textContent = 'The ID is a number, and the secret is a long code of letters and digits.'; return; }
      const state = C.newId();
      if (!local.set('stravaPending', { id, secret, state })) { $('#err', d).textContent = 'This browser refused to store the sign-in.'; return; }
      location.href = stravaAuthUrl(id, redirectUri(), state);
    };
  });
}
/** Handles the return from Strava's approval page. */
async function finishStrava() {
  const q = new URLSearchParams(location.search);
  if (!q.has('state') || !(q.has('code') || q.has('error'))) return;
  window.history.replaceState(null, '', location.pathname); // the code must not stay in the address bar or bookmarks
  const p = local.get('stravaPending', null);
  local.set('stravaPending', null);
  if (!p || p.state !== q.get('state')) return toast('That Strava sign-in had expired. Please connect again.');
  tab = 'settings'; render();
  const fail = m => dialog(`<h2>Strava is not connected</h2><p>${esc(m)}</p><div class="acts"><button class="go" id="again">Try again</button><button data-close>Close</button></div>`, d => { $('#again', d).onclick = connectStrava; });
  if (q.has('error')) return fail('You did not approve access.');
  if (!(q.get('scope') || '').includes('activity:write')) return fail('Leave “Upload your activities” ticked on the approval page.');
  try {
    strava = await stravaExchange({ id: p.id, secret: p.secret }, q.get('code'));
    local.set('strava', strava); render(); toast('Strava is connected'); syncStrava();
  } catch (e) { logs.push(`Strava sign-in: ${e.message}`); fail(e.kind === 'offline' ? 'Strava could not be reached from this browser. If your internet works, send Claude this message: “Strava sign-in blocked”.' : e.message + ' Check the ID and secret.'); }
}
const MIN_UPLOAD = 120; // seconds; shorter sessions are usually tests
const shouldUpload = s => !!strava && settings.autoUpload && !s.demo && s.sum.timer >= MIN_UPLOAD;
let uploading = null;
/** Sends every waiting session, one at a time. Runs after a session, at start and when internet returns. */
function syncStrava() {
  if (!strava) return Promise.resolve();
  return uploading ??= (async () => {
    try {
      for (const { id } of (await store.all()).filter(s => s.strava?.state === 'waiting').reverse()) {
        const s = await store.get(id);
        if (!s || !strava) continue;
        const put = async x => { if (await store.get(id)) { s.strava = x; await store.put(s); showUpload(s); } };
        try {
          showUpload(s, true);
          const act = await stravaUpload(strava, c => { strava = c; local.set('strava', c); }, { bytes: C.exportFit(s), filename: C.fitName(s), name: s.name, externalId: s.id, uploadId: s.strava.uploadId }, up => put({ state: 'waiting', uploadId: up }));
          await put({ state: 'done', activity: act });
        } catch (e) {
          logs.push(`Strava upload: ${e.message}`);
          await put({ ...s.strava, state: e.kind === 'rejected' ? 'failed' : 'waiting', error: e.kind === 'auth' ? 'Strava needs you to connect again in Settings.' : e.message });
          if (e.kind !== 'rejected') break; // the rest would fail in the same way
        }
      }
    } catch (e) { logs.push(`Strava queue: ${e?.message}`); } finally { uploading = null; }
  })();
}
function stravaLine(s) {
  const x = s.strava;
  if (x?.state === 'done') return `<span class="ok">${TICK}On Strava</span>`;
  if (x?.state === 'waiting') return '<span class="wait">Waiting for Strava</span>';
  return x?.state === 'failed' ? '<span class="bad">Strava upload failed</span>' : '';
}
function showUpload(s, busy = false) {
  const el = $('#sv');
  if (el && el.dataset.id === s.id) paintStrava(el, s, busy); else if (tab === 'train' && !busy && !live && !$('#dlg').open) render();
}
function paintStrava(el, s, busy = false) {
  const x = s.strava || {}, st = busy ? 'busy' : x.state || 'none';
  el.className = `strava ${st}`;
  el.innerHTML = `<p>${st === 'done' ? TICK + 'Uploaded to Strava' : st === 'busy' ? 'Uploading to Strava…' : st === 'waiting' ? `Waiting for Strava. ${esc(x.error || '')} It tries again when you open the app.` : st === 'failed' ? esc(x.error) : s.demo ? 'Demo session, not uploaded' : strava ? 'Not on Strava' : 'Connect Strava once, and sessions upload by themselves'}</p>
    ${st === 'done' ? (/^\d+$/.test(x.activity) ? `<a class="btn" target="_blank" rel="noopener" href="https://www.strava.com/activities/${x.activity}">View on Strava</a>` : '') : st === 'busy' || s.demo ? '' : `<button id="send">${strava ? (st === 'none' ? 'Upload now' : 'Try again') : 'Connect'}</button>`}`;
  const b = $('#send', el);
  if (b) b.onclick = async () => { if (!strava) return connectStrava(); b.disabled = true; const f = await store.get(s.id); f.strava = { ...(f.strava?.state === 'waiting' ? f.strava : {}), state: 'waiting' }; await store.put(f); await uploading; syncStrava(); };
}

function saveWorkouts() { if (!local.set('workouts', workouts)) toast('This browser refused to store the workout. It is kept until you close the page.'); }
async function importFiles(files) {
  const good = [], bad = [];
  for (const f of files) {
    try { good.push(C.importWorkout(await f.arrayBuffer(), f.name)); } catch (e) { bad.push(`${f.name}: ${e.message}`); }
  }
  workouts = [...good, ...workouts];
  if (good.length) saveWorkouts();
  tab = 'workouts'; render();
  if (bad.length) dialog(`<h2>${good.length ? `${good.length} imported, ${bad.length} not` : 'Nothing imported'}</h2>${bad.map(b => `<p>${esc(b)}</p>`).join('')}<button data-close>Close</button>`);
  else if (good.length === 1) showWorkout(good[0]);
  else if (good.length) toast(`${good.length} workouts imported`);
}
function showWorkout(w) {
  // Collapse repeats so a 30/30 session does not list 50 rows.
  const rows = [];
  const text = s => `${lengthText(s)}, ${targetText(s)}${s.cadence ? `, ${s.cadence} rpm` : ''}`;
  for (let i = 0; i < w.steps.length;) {
    const a = text(w.steps[i]), b = w.steps[i + 1] && text(w.steps[i + 1]);
    let n = 1;
    while (b && b !== a && w.steps[i + 2 * n + 1] && text(w.steps[i + 2 * n]) === a && text(w.steps[i + 2 * n + 1]) === b) n++;
    if (n > 1) { rows.push(`${n} x (${a}, then ${b})`); i += 2 * n; } else { rows.push(a); i++; }
  }
  dialog(`<h2>${esc(w.name)}</h2><p class="dim">${facts(w)}</p>${w.description ? `<p>${esc(w.description)}</p>` : ''}<canvas></canvas>
    <div class="steps">${rows.map(r => `<p>${esc(r)}</p>`).join('')}</div>
    <div class="acts"><button class="go" id="go">Start</button>${w.builtIn || w.date ? '' : '<button id="del">Delete</button>'}<button data-close>Close</button></div>`, d => {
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
  let all = [];
  try { all = (await store.all()).filter(s => s.sum && !s.active); } catch (e) { toast(`History could not be read: ${e?.message}`); }
  if (tab !== 'history') return;
  const v = $('#view');
  v.innerHTML = `<h1>History</h1>${all.length ? `<div class="list">${all.map(s => `<button class="wk ends" data-id="${esc(s.id)}"><span><h3>${esc(s.name)}</h3><span class="dim">${new Date(s.start).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}, ${C.clock(s.sum.timer)}, ${dst(s.sum.dist)} ${distUnit()}${s.sum.avgPower ? `, ${s.sum.avgPower} W` : ''}${s.sum.avgHr ? `, ${s.sum.avgHr} bpm` : ''}</span></span>${stravaLine(s)}</button>`).join('')}</div>` : '<p class="dim">Finished rides and runs appear here.</p>'}`;
  v.querySelectorAll('[data-id]').forEach(b => { b.onclick = () => showSession(b.dataset.id); });
}
async function viewFitness() {
  let all = [];
  try { all = (await store.all()).filter(s => s.sum && !s.active); } catch (e) { toast(`History could not be read: ${e?.message}`); }
  if (tab !== 'fitness') return;
  const T = { bike: C.heartTrend(all, 'bike', settings.ftp, settings.thrKmh), run: C.heartTrend(all, 'run', settings.ftp, settings.thrKmh) };
  const weeks = C.weeklyTime(all), top = Math.max(3600, ...weeks.map(w => w.bike + w.run)), hm = t => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;
  const card = k => {
    const { ref, points, change } = T[k], n = Math.round(Math.abs(change ?? 0)), last = points[points.length - 1];
    if (!points.length) return `<section class="card"><h2>${k === 'bike' ? 'Ride' : 'Run'} heart rate</h2><p class="dim">Appears after a zone 2 ${k === 'bike' ? 'ride' : 'run'} with a heart rate strap. It needs a 10 minute warm-up and then at least 5 steady minutes.</p></section>`;
    const say = change === null ? 'A trend needs two sessions in the last three weeks and two before them.' : n < 2 ? 'About the same as before the last three weeks.' : `${n} bpm ${change < 0 ? 'lower' : 'higher'} than before the last three weeks${change < 0 ? ', a sign of better endurance' : ''}.`;
    return `<section class="card"><h2>${k === 'bike' ? `Ride heart rate at ${ref} W` : `Run heart rate at ${pace(ref)} per ${distUnit()}`}</h2><p class="ends"><b class="num">${Math.round(last.hr)}<small> bpm</small></b><span class="${n >= 2 && change < 0 ? 'ok' : 'dim'} say">${say}</span></p><canvas data-t="${k}" aria-label="Heart rate at the same effort for each session, last 12 weeks"></canvas></section>`;
  };
  $('#view').innerHTML = `<h1>Fitness</h1><div class="duo even trend">${card('bike')}${card('run')}</div>
    <section class="card"><div class="ends"><h2>Time per week</h2><p class="small"><span class="bk">Bike</span> <span class="rn">Run</span></p></div><div class="bars wks">${weeks.map((w, i) => `<div>${w.bike + w.run ? `<span>${hm(w.bike + w.run)}</span>` : ''}<i class="r" style="height:${(w.run / top) * 96}px"></i><i class="b" style="height:${(w.bike / top) * 96}px"></i>${w.run + w.bike ? '' : '<i></i>'}<span>${i % 2 ? new Date(w.start).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '&nbsp;'}</span></div>`).join('')}</div></section>
    <p class="dim small">Uses sessions recorded in this app over the last 12 weeks. Heat, tiredness and caffeine can move heart rate by a few beats, so look at the direction over several weeks and not at one dot.</p>`;
  document.querySelectorAll('[data-t]').forEach(el => drawTrend(el, T[el.dataset.t].points, el.dataset.t === 'bike' ? ZONES[1] : '#FF8A66'));
}
function drawTrend(el, pts, color) {
  const [g, w, h] = canvas(el), t1 = Date.now(), t0 = t1 - 84 * 864e5, hrs = pts.map(p => p.hr), L = 40, B = 24;
  const lo = Math.floor((Math.min(...hrs) - 4) / 5) * 5, hi = Math.ceil((Math.max(...hrs) + 4) / 5) * 5, X = t => L + ((t - t0) / (t1 - t0)) * (w - L - 10), Y = v => 8 + ((hi - v) / (hi - lo)) * (h - B - 8);
  g.font = '14px Archivo, sans-serif'; g.fillStyle = '#A9B0B5'; g.textBaseline = 'middle';
  const every = hi - lo > 20 ? 10 : 5;
  for (let v = Math.ceil(lo / every) * every; v <= hi; v += every) { g.fillText(v, 0, Y(v)); g.fillRect(L, Y(v), w - L, 0.5); }
  g.textBaseline = 'alphabetic';
  for (const k of [84, 56, 28]) g.fillText(`${k / 7} weeks ago`, X(t1 - k * 864e5), h - 3);
  line(g, pts.map(p => [X(p.at), Y(p.hr)]), color, 2);
  g.fillStyle = color; for (const p of pts) { g.beginPath(); g.arc(X(p.at), Y(p.hr), 5, 0, 7); g.fill(); }
}
let shown = null; // the session on screen, so that turning the iPad can redraw it
async function showSession(id) {
  const s = await store.get(id);
  if (!s) return render();
  setTab('history');
  const x = s.sum, bike = s.sport === 'bike';
  const st = [['Time', C.clock(x.timer)], [settings.miles ? 'Miles' : 'Kilometres', dst(x.dist)], ...(bike ? [['Avg watts', x.avgPower], ['Normalized', x.np], ['TSS', x.tss && Math.round(x.tss)]] : [[`Pace per ${distUnit()}`, pace(x.avgSpeed * 3.6)]]), ['Avg heart rate', x.avgHr], ['Max heart rate', x.maxHr], ...(bike ? [['Best 5 min', C.bestPower(s, 300)], ['Avg cadence', x.avgCad]] : []), ['Calories', x.kcal]].filter(a => a[1] !== null && a[1] !== 0);
  const title = `<div><p class="dim">${new Date(s.start).toLocaleString([], { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p><h1>${esc(s.workoutName || s.name)}</h1></div>`, done = '<button class="go" id="done">Done</button>', sv = `<section id="sv" data-id="${esc(s.id)}"></section>`;
  const stats = `<div class="card stats">${st.map(a => `<div><p class="dim small">${a[0]}</p><b>${a[1]}</b></div>`).join('')}</div>`, graph = `<section class="card graph"><p><b>${bike ? 'Power' : 'Speed'}</b>${x.avgHr ? ' <b class="rn">Heart rate</b>' : ''}</p><canvas id="hc"></canvas></section>`;
  const laps = `<section class="card laps"><table><thead><tr><th>Lap</th><th>Time</th><th>${bike ? 'Power' : 'Pace'}</th><th>${wide() ? 'HR' : 'Heart rate'}</th></tr></thead><tbody>${C.lapRanges(s).map(r => { const l = C.summarize(s, r.from, r.to); return `<tr><td>${esc(r.name || 'Lap')}</td><td>${C.clock(l.timer)}</td><td>${bike ? (l.avgPower === null ? '--' : l.avgPower + ' W') : pace(l.avgSpeed * 3.6)}</td><td>${l.avgHr ?? '--'}</td></tr>`; }).join('')}</tbody></table></section>`;
  const foot = '<div class="acts foot"><button id="share">Save the .fit file</button><button id="dl">Plain download</button><button id="del">Delete session</button></div>';
  $('#view').innerHTML = wide() ? `<div class="after"><div class="left">${title}${stats}${graph}</div><div class="right">${sv}${laps}${done}</div></div>${foot}`
    : `${sv}<div class="ends">${title}${done}</div>${stats}<div class="duo even">${graph}${laps}</div>${foot}`;
  $('#view').scrollTop = 0;
  paintStrava($('#sv'), s, !!uploading && s.strava?.state === 'waiting');
  const [g, w, h] = canvas($('#hc'));
  history(g, w, h, s.samples, s.samples.length);
  shown = s.id;
  $('#done').onclick = () => { tab = 'train'; render(); $('#view').scrollTop = 0; }; $('#share').onclick = () => shareFit(s); $('#dl').onclick = () => download(C.exportFit(s), C.fitName(s));
  $('#del').onclick = async e => { if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = 'Tap again to delete'; return; } await store.del(id); tab = 'history'; render(); };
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
  const num = (id, label, v, unit, extra = '') => `<label class="card num-in">${label}<span><input id="${id}" inputmode="decimal" value="${esc(v)}" ${extra}>${unit}</span></label>`;
  const check = (id, on, t, sub) => `<label class="opt"><span><b>${t}</b>${sub}</span><input type="checkbox" id="${id}" ${on ? 'checked' : ''}></label>`;
  $('#view').innerHTML = `<h1>Settings</h1>
    <div class="four">${num('ftp', 'Bike FTP', s.ftp, 'watts')}${num('thr', 'Threshold pace', pace(s.thrKmh), `per ${distUnit()}`, 'inputmode="text"')}${num('wt', 'Weight', s.miles ? Math.round(s.weightKg * lb) : s.weightKg, s.miles ? 'lb' : 'kg')}${num('mhr', 'Max heart rate', s.maxHr, 'bpm')}</div>
    <p class="bad" id="serr" role="alert"></p>
    <div class="duo even"><section class="card"><div class="ends"><h2>intervals.icu</h2>${icu ? `<span class="ok">${TICK}Connected</span>` : ''}</div><p class="dim">${icu ? `Planned rides and runs for the next seven days arrive by themselves.${plan.at ? ` Last checked ${new Date(plan.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : ''}` : 'Fetches your planned rides and runs. You connect once.'}</p>${icu && plan.error ? `<p class="bad">${esc(plan.error)}</p>` : ''}
        <div class="acts">${icu ? '<button id="inum">Compare FTP and pace</button><button id="ioff">Disconnect</button>' : '<button class="go" id="ion">Connect intervals.icu</button>'}</div></section>
      <section class="card"><div class="ends"><h2>Strava</h2>${strava ? `<span class="ok">${TICK}Connected</span>` : ''}</div><p class="dim">${strava ? 'Sessions of two minutes or more go to Strava when you save them. If you are offline, they go the next time you open the app.' : 'Uploads each session when you save it. You connect once.'}</p>
        ${strava ? check('au', s.autoUpload, 'Upload automatically', 'Every ride and run') : ''}<div class="acts">${strava ? '<button id="soff">Disconnect</button>' : '<button class="go" id="son">Connect Strava</button>'}</div></section>
      <section class="card"><h2>During a session</h2>${check('ap', s.autoPause, 'Pause when I stop', 'Pedals or belt')}${check('snd', s.sound, 'Beeps before intervals', 'Last three seconds')}
        <label class="opt"><span><b>Heart rate guard, rides</b>Zone 2 limit, bpm</span><input class="mini" id="gb" inputmode="numeric" value="${guardLimit('bike')}"></label><label class="opt"><span><b>Heart rate guard, runs</b>Switch it on during a workout</span><input class="mini" id="gr" inputmode="numeric" value="${guardLimit('run')}"></label><label class="opt"><b>Watts per tap</b><select id="step">${[1, 5, 10, 20].map(n => `<option value="${n}" ${n === s.step ? 'selected' : ''}>${n} W</option>`).join('')}</select></label><label class="opt"><b>Units</b><select id="mi"><option value="1" ${s.miles ? 'selected' : ''}>Miles</option><option value="" ${s.miles ? '' : 'selected'}>Kilometres</option></select></label></section>
      <section class="card"><h2>This iPad</h2><p class="dim">The screen stays on from the start of a workout until you end it. If it still turns off, switch on the backup, which plays a silent video in a corner.</p>${check('av', s.awakeVideo, 'Backup to keep the screen on', 'Only if you need it')}<p class="dim">History is stored only in this browser, so keep a backup. Sign-ins are left out of it.</p>
        <div class="acts"><button id="bk">Save a backup</button><button id="rs">Restore</button><button id="log">Connection log</button><button id="demo">${sim ? 'Turn demo off' : 'Demo mode'}</button><input type="file" id="rf" hidden></div></section></div>`;
  // Every change is saved at once; a number out of range is explained and not saved.
  const apply = () => {
    const v = id => +$('#' + id).value.replace(',', '.'), thr = C.kmhFromPace($('#thr').value, s.miles), kg = s.miles ? v('wt') / lb : v('wt');
    const err = !(v('ftp') >= 50 && v('ftp') <= 600) ? 'FTP must be between 50 and 600 watts.' : !thr || thr < 4 || thr > 25 ? 'Enter threshold pace like 7:45.' : !(kg >= 30 && kg <= 200) ? 'Check the weight.' : !(v('mhr') >= 100 && v('mhr') <= 230) ? 'Maximum heart rate must be between 100 and 230.' : ![v('gb'), v('gr')].every(x => x >= 80 && x <= 210) ? 'The heart rate guard must be between 80 and 210.' : '';
    $('#serr').textContent = err;
    if (err) return;
    if (Math.round(v('gb')) !== guardLimit('bike')) s.guardBike = Math.round(v('gb')); // untouched limits keep following the maximum
    if (Math.round(v('gr')) !== guardLimit('run')) s.guardRun = Math.round(v('gr'));
    const miles = !!$('#mi').value, units = miles !== s.miles;
    if ($('#thr').value !== pace(s.thrKmh)) s.thrKmh = thr; // untouched values keep their full precision
    if (Math.round(v('wt')) !== Math.round(s.miles ? s.weightKg * lb : s.weightKg) || !s.miles) s.weightKg = Math.round(kg * 10) / 10;
    Object.assign(s, { ftp: Math.round(v('ftp')), maxHr: Math.round(v('mhr')), step: +$('#step').value, miles, autoPause: $('#ap').checked, sound: $('#snd').checked, awakeVideo: $('#av').checked, autoUpload: $('#au') ? $('#au').checked : s.autoUpload, saved: true });
    toast(local.set('settings', s) ? 'Saved' : 'This browser refused to store settings.');
    if (units) viewSettings(); else { $('#gb').value = guardLimit('bike'); $('#gr').value = guardLimit('run'); }
  };
  $('#view').querySelectorAll('input:not([type=file]),select').forEach(e => { e.onchange = apply; });
  const on = (q, f) => { const e = $(q); if (e) e.onclick = f; };
  const twice = (q, f) => on(q, e => { if (e.target.dataset.sure) f(); else { e.target.dataset.sure = 1; e.target.textContent = 'Tap again to disconnect'; } });
  on('#ion', connectIcu); on('#son', connectStrava);
  on('#inum', offerNumbers);
  twice('#ioff', () => { icu = null; plan = { at: 0, list: [] }; local.set('icu', null); local.set('plan', plan); render(); });
  twice('#soff', () => { strava = null; local.set('strava', null); render(); });
  $('#bk').onclick = async () => share(new TextEncoder().encode(JSON.stringify({ app: 'indoor-trainer', version: 1, settings, workouts, sessions: await store.all() })), `indoor-trainer-backup-${today()}.json`);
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
  $('#log').onclick = () => dialog(`<h2>Connection log</h2><textarea readonly class="log">${esc([navigator.userAgent, ...logs].join('\n'))}</textarea><div class="acts"><button class="go" id="cp">Copy</button><button data-close>Close</button></div>`, d => {
    $('#cp', d).onclick = async () => { const t = $('textarea', d); t.select(); try { await navigator.clipboard.writeText(t.value); } catch { document.execCommand('copy'); } toast('Copied'); };
  });
}

// ---------- Start ----------
let resizeTimer;
window.addEventListener('resize', () => { if (live) { if (live.wide !== wide()) buildLive(); return paintLive(); } clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (!live && !$('#dlg').open && shown) showSession(shown); else if (!live && !$('#dlg').open && ['train', 'workouts', 'fitness'].includes(tab)) render(); }, 200); });
window.addEventListener('beforeunload', e => { if (live) e.preventDefault(); });
window.addEventListener('error', e => logs.push(`Error: ${e.message}`));
window.addEventListener('unhandledrejection', e => logs.push(`Error: ${e.reason?.message || e.reason}`));
const refresh = () => { if (live || document.hidden) return; if (Date.now() - plan.at > 600000 || plan.error) syncPlan(); syncStrava(); };
window.addEventListener('online', refresh);
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, 300000);
(async () => {
  render();
  navigator.storage?.persist?.().catch(() => {});
  await finishStrava();
  try { // a session cut off by a crash or a closed tab is kept
    for (const s of (await store.all()).filter(x => x.active)) {
      delete s.active; s.sum = C.summarize(s);
      if (shouldUpload(s)) s.strava = { state: 'waiting' };
      await store.put(s);
      toast('Your last session was interrupted. It is saved in History.');
    }
  } catch (e) { logs.push(`Recovery failed: ${e?.message}`); }
  restore();
  syncPlan(); syncStrava();
})();
