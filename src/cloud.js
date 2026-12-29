// Connections to intervals.icu (planned workouts in) and Strava (finished sessions out).
// Keys live only in this browser's storage. They are never logged, backed up or sent anywhere else.
import { parseIcuEvent, icuSport } from './core.js';

const ICU = 'https://intervals.icu/api/v1', STRAVA = 'https://www.strava.com';
export class CloudError extends Error { constructor(message, kind) { super(message); this.kind = kind; } }
/** kind: 'offline' (retry later), 'auth' (reconnect), 'server' (retry later) or 'rejected' (will not work as it is). */
async function call(who, url, options = {}) {
  let r;
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 30000);
  try { r = await fetch(url, { ...options, signal: stop.signal }); } catch { throw new CloudError(`${who} could not be reached.`, 'offline'); } finally { clearTimeout(t); }
  let body = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  if (r.ok) return body;
  if (r.status === 401) throw new CloudError(`${who} did not accept the sign-in.`, 'auth');
  const why = typeof body?.error === 'string' ? body.error : body?.message || '';
  if (r.status === 429 || r.status >= 500) throw new CloudError(`${who} is busy (${r.status}).`, 'server');
  throw new CloudError(`${who} said no (${r.status})${why ? ': ' + why : ''}.`, r.status === 403 ? 'auth' : 'rejected');
}
const day = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const today = (plus = 0) => { const d = new Date(); return day(new Date(d.getFullYear(), d.getMonth(), d.getDate() + plus)); };

// ---------- intervals.icu ----------
const icuHeaders = key => ({ Authorization: 'Basic ' + btoa('API_KEY:' + key) });
/** Planned rides and runs for the next week, in calendar order. Athlete 0 means "whoever owns this key". */
export async function fetchPlan(key) {
  const q = new URLSearchParams({ oldest: today(), newest: today(7), category: 'WORKOUT', ext: 'zwo', resolve: 'true' });
  const list = await call('intervals.icu', `${ICU}/athlete/0/events?${q}`, { headers: icuHeaders(key) });
  if (!Array.isArray(list)) throw new CloudError('intervals.icu sent an answer this app does not understand.', 'server');
  const out = [];
  for (const ev of [...list].sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)))) {
    try { const w = parseIcuEvent(ev); if (w) out.push(w); } catch { /* one odd workout must not hide the rest */ }
  }
  return out;
}
/** FTP, threshold pace, maximum heart rate and weight as set on intervals.icu. Missing ones are left out. */
export async function fetchNumbers(key) {
  const a = await call('intervals.icu', `${ICU}/athlete/0`, { headers: icuHeaders(key) }), o = {};
  const sports = Array.isArray(a?.sportSettings) ? a.sportSettings : [];
  const of = s => sports.find(x => (x.types || []).some(t => icuSport(t) === s)) || {};
  const bike = of('bike'), run = of('run'), ok = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  if (ok(bike.ftp, 50, 600)) o.ftp = Math.round(bike.ftp);
  if (ok(run.threshold_pace * 3.6, 4, 25)) o.thrKmh = run.threshold_pace * 3.6; // stored as metres per second
  const hr = Math.max(bike.max_hr || 0, run.max_hr || 0);
  if (ok(hr, 100, 230)) o.maxHr = hr;
  // The top of zone 2, for the heart rate guard
  if (ok(bike.hr_zones?.[1], 90, 200)) o.guardBike = Math.round(bike.hr_zones[1]);
  if (ok(run.hr_zones?.[1], 90, 200)) o.guardRun = Math.round(run.hr_zones[1]);
  if (ok(a?.icu_weight, 30, 200)) o.weightKg = a.icu_weight;
  return o;
}

// ---------- Strava ----------
const form = o => ({ method: 'POST', body: new URLSearchParams(o) });
export function stravaAuthUrl(id, redirect, state) {
  return `${STRAVA}/oauth/authorize?${new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', approval_prompt: 'auto', scope: 'read,activity:write', state })}`;
}
const keep = (c, r) => ({ ...c, access: r.access_token, refresh: r.refresh_token || c.refresh, expires: r.expires_at });
export async function stravaExchange(c, code) {
  const r = await call('Strava', `${STRAVA}/api/v3/oauth/token`, form({ client_id: c.id, client_secret: c.secret, code, grant_type: 'authorization_code' }));
  if (!r?.access_token) throw new CloudError('Strava sent no sign-in.', 'rejected');
  return { ...keep(c, r), athlete: r.athlete?.firstname || '' };
}
async function fresh(c, save, force = false) {
  if (!force && c.access && c.expires * 1000 - Date.now() > 300000) return c;
  const r = await call('Strava', `${STRAVA}/api/v3/oauth/token`, form({ client_id: c.id, client_secret: c.secret, refresh_token: c.refresh, grant_type: 'refresh_token' }));
  c = keep(c, r); save(c);
  return c;
}
const activityIn = s => String(s || '').match(/activities\/(\d+)/)?.[1] || null;
/**
 * Uploads one .fit file and waits for Strava to process it. onUpload(id) is called as soon as Strava has the
 * file, so that an interrupted wait resumes with that id and never sends the file twice.
 */
export async function stravaUpload(c, save, { bytes, filename, name, externalId, uploadId }, onUpload, pause = 2000) {
  c = await fresh(c, save);
  const auth = () => ({ headers: { Authorization: `Bearer ${c.access}` } });
  const send = async (url, options) => {
    try { return await call('Strava', url, { ...options?.(), ...auth() }); } catch (e) {
      if (e.kind !== 'auth') throw e;
      c = await fresh(c, save, true);
      return call('Strava', url, { ...options?.(), ...auth() });
    }
  };
  let st = null;
  if (!uploadId) {
    st = await send(`${STRAVA}/api/v3/uploads`, () => {
      const b = new FormData();
      b.append('data_type', 'fit'); b.append('name', name); b.append('trainer', '1'); b.append('external_id', externalId);
      b.append('file', new Blob([bytes], { type: 'application/octet-stream' }), filename);
      return { method: 'POST', body: b };
    });
    uploadId = st?.id_str || st?.id;
    if (!uploadId) throw new CloudError('Strava did not confirm the upload.', 'server');
    await onUpload(String(uploadId));
  }
  for (let i = 0; i < 30; i++) {
    if (st?.activity_id) return String(st.activity_id_str || st.activity_id);
    if (st?.error) {
      if (/duplicate/i.test(st.error)) return activityIn(st.error) || ''; // already there
      throw new CloudError(`Strava could not use the file: ${String(st.error).replace(/<[^>]*>/g, '')}`, 'rejected');
    }
    await new Promise(r => setTimeout(r, pause));
    st = await send(`${STRAVA}/api/v3/uploads/${uploadId}`);
  }
  throw new CloudError('Strava is still working on the file.', 'server');
}
