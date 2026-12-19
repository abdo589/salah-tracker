// salah-push: Cloudflare Worker that sends prayer, adhkar and dua notifications (Web Push).
// - fetch:  /key (VAPID public key), /subscribe, /unsubscribe
// - cron:   every minute, works out which reminders are due for each subscriber (in their own time zone)
import { DUA, MORNING, EVENING } from "./content.js";

const PRAYERS = [["fajr", "الفجر"], ["dhuhr", "الظهر"], ["asr", "العصر"], ["maghrib", "المغرب"], ["isha", "العشاء"]];
const PUSH_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const SUBJECT = "https://abdo589.github.io/salah-tracker/";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "content-type" };
const te = new TextEncoder();

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/key") return json({ key: (await vapid(env)).pub });

      if (url.pathname === "/subscribe" && req.method === "POST") {
        const b = await req.json();
        const s = b.subscription || {};
        const endpoint = String(s.endpoint || "");
        let host;
        try { host = new URL(endpoint); } catch { return json({ error: "bad endpoint" }, 400); }
        if (host.protocol !== "https:" || !PUSH_HOSTS.some(r => r.test(host.hostname))) return json({ error: "unsupported push service" }, 400);
        const keys = s.keys || {};
        if (!keys.p256dh || !keys.auth) return json({ error: "missing keys" }, 400);
        const lat = +b.lat, lng = +b.lng;
        if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return json({ error: "bad location" }, 400);
        const prefs = cleanPrefs(b.prefs);
        await env.DB.prepare(
          `INSERT INTO subs (id, endpoint, p256dh, auth, lat, lng, city, prefs, created) VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, lat=excluded.lat, lng=excluded.lng, city=excluded.city, prefs=excluded.prefs`
        ).bind(await sha(endpoint), endpoint, keys.p256dh, keys.auth, lat, lng, String(b.city || "").slice(0, 40), JSON.stringify(prefs), Date.now()).run();
        if (b.test) {
          const status = await send(env, { endpoint, p256dh: keys.p256dh, auth: keys.auth }, { title: "تم تفعيل التنبيهات 🤍", body: "هيوصلك تنبيه مع كل صلاة بإذن الله", tag: "test" });
          return json({ ok: true, test: status });
        }
        return json({ ok: true });
      }

      if (url.pathname === "/unsubscribe" && req.method === "POST") {
        const b = await req.json();
        await env.DB.prepare("DELETE FROM subs WHERE id = ?").bind(await sha(String(b.endpoint || ""))).run();
        return json({ ok: true });
      }

      return json({ ok: true, service: "salah-push" });
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, event.scheduledTime));
  },
};

export const METHODS = { mwl: [18, 17], egypt: [19.5, 17.5], makkah: [18.5, 0, 90], isna: [15, 15], karachi: [18, 18], dubai: [18.2, 18.2], kuwait: [18, 17.5], qatar: [18, 0, 90], singapore: [20, 18], turkey: [18, 17], france: [12, 12], russia: [16, 15], morocco: [19, 17], tehran: [17.7, 14, 0, 4.5], r18: [18, 18] };
const validTZ = tz => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };

export function cleanPrefs(p = {}) {
  const before = +p.before, hour = +p.duaHour;
  const tz = typeof p.tz === "string" && p.tz.length < 64 && validTZ(p.tz) ? p.tz : "Africa/Cairo";
  return {
    tz,
    method: METHODS[p.method] ? p.method : "egypt",
    asr: +p.asr === 2 ? 2 : 1,
    prayer: !!p.prayer,
    before: [0, 5, 10, 15, 20, 30].includes(before) ? before : 0,
    after: !!p.after,
    morning: !!p.morning,
    dua: !!p.dua,
    duaHour: Number.isInteger(hour) && hour >= 5 && hour <= 23 ? hour : 9,
    friday: !!p.friday,
  };
}

// ---------- scheduling ----------

export async function tick(env, t) {
  const { results = [] } = await env.DB.prepare("SELECT * FROM subs").all();
  if (!results.length) return 0;
  const cache = {};
  const jobs = [];
  for (const s of results) {
    let p;
    try { p = cleanPrefs(JSON.parse(s.prefs || "{}")); } catch { continue; }
    const c = cache[p.tz] || (cache[p.tz] = localTime(t, p.tz));
    const k = [s.lat, s.lng, p.tz, p.method, p.asr].join();
    const tt = cache[k] || (cache[k] = prayerTimes(c.y, c.m, c.d, s.lat, s.lng, p.method, p.asr));
    for (const msg of due(p, tt, t, c, s.city)) jobs.push(send(env, s, msg).catch(() => 0));
  }
  await Promise.all(jobs);
  return jobs.length;
}

const arNum = n => String(n).replace(/\d/g, d => "٠١٢٣٤٥٦٧٨٩"[d]);

export function due(p, tt, t, c, city) {
  const minute = Math.floor(t / 6e4);
  const at = ms => Math.floor(ms / 6e4) === minute;
  const out = [];
  const day = Date.UTC(c.y, c.m - 1, c.d) / 864e5; // same index the app uses for "دعاء اليوم"
  for (const [id, name] of PRAYERS) {
    if (p.prayer && at(tt[id])) out.push({ title: `حان الآن وقت صلاة ${name}`, body: `حيّ على الصلاة 🤍${city ? " · " + city : ""}`, tag: "pr-" + id });
    if (p.before && at(tt[id] - p.before * 6e4)) out.push({ title: `باقي ${arNum(p.before)} ${p.before <= 10 ? "دقائق" : "دقيقة"} على ${name}`, body: "استعد للصلاة واتوضأ 🤍", tag: "pre-" + id });
    if (p.after && at(tt[id] + 15 * 6e4)) out.push({ title: `صليت ${name}؟`, body: "علّم عليها في التطبيق، وما تنساش أذكار بعد الصلاة", tag: "aft-" + id, url: "./#adhkar" });
  }
  if (p.morning && at(tt.fajr + 30 * 6e4)) {
    const [txt, src] = MORNING[day % MORNING.length];
    out.push({ title: "أذكار الصباح ☀️", body: `${txt}\n— ${src}`, tag: "morning", url: "./#adhkar" });
  }
  if (p.morning && at(tt.asr + 30 * 6e4)) {
    const [txt, src] = EVENING[day % EVENING.length];
    out.push({ title: "أذكار المساء 🌙", body: `${txt}\n— ${src}`, tag: "evening", url: "./#adhkar" });
  }
  if (p.dua && c.h === p.duaHour && c.mi === 0) {
    const [txt, src] = DUA[day % DUA.length];
    out.push({ title: "دعاء اليوم 🤲", body: `${txt}\n— ${src}`, tag: "dua" });
  }
  if (p.friday && c.wd === 5 && c.h === 10 && c.mi === 30) {
    out.push({ title: "جمعة مباركة 🤍", body: "لا تنس سورة الكهف، والإكثار من الصلاة على النبي ﷺ", tag: "friday" });
  }
  return out;
}

export function localTime(t, tz = "Africa/Cairo") {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short", hourCycle: "h23" });
  const o = {};
  for (const x of f.formatToParts(new Date(t))) o[x.type] = x.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(o.weekday) };
}

// Same calculation as the app (index.html): METHODS = [fajr angle, isha angle, isha minutes after maghrib, maghrib angle].
const R = Math.PI / 180, sin = x => Math.sin(x * R), cos = x => Math.cos(x * R), tan = x => Math.tan(x * R);
const asin = x => Math.asin(x) / R, atan2 = (y, x) => Math.atan2(y, x) / R, fix = (a, b) => ((a % b) + b) % b;
const ramadan = ms => { try { return new Intl.DateTimeFormat("en-u-ca-islamic-umalqura", { month: "numeric", timeZone: "UTC" }).format(new Date(ms)) === "9"; } catch { return false; } };
export function prayerTimes(y, m, d, lat, lng, mid = "egypt", af = 1) {
  const M = METHODS[mid] || METHODS.mwl;
  const base = Date.UTC(y, m - 1, d);
  const D = base / 864e5 + 2440587.5 + 0.5 - lng / 360 - 2451545;
  const g = fix(357.529 + 0.98560028 * D, 360), q = fix(280.459 + 0.98564736 * D, 360);
  const L = fix(q + 1.915 * sin(g) + 0.02 * sin(2 * g), 360), e = 23.439 - 3.6e-7 * D;
  const ra = fix(atan2(cos(e) * sin(L), cos(L)) / 15, 24), dec = asin(sin(e) * sin(L));
  let eq = q / 15 - ra; eq -= 24 * Math.round(eq / 24);
  const noon = 12 - lng / 15 - eq;
  const T = a => { const x = (-sin(a) - sin(dec) * sin(lat)) / (cos(dec) * cos(lat)); return Math.abs(x) > 1 ? NaN : Math.acos(x) / R / 15; };
  const rise = noon - T(0.833), set = noon + T(0.833), night = 24 - (set - rise);
  let fajr = noon - T(M[0]); const fp = night * M[0] / 60; if (!(rise - fajr <= fp)) fajr = rise - fp;
  const mag = M[3] ? noon + T(M[3]) : set + 1 / 60;
  let isha;
  if (M[2]) isha = mag + (M[2] + (mid === "makkah" && ramadan(base + 432e5) ? 30 : 0)) / 60;
  else { isha = noon + T(M[1]); const ip = night * M[1] / 60; if (!(isha - set <= ip)) isha = set + ip; }
  const asrA = -Math.atan(1 / ((af || 1) + tan(Math.abs(lat - dec)))) / R;
  const h = { fajr, sunrise: rise, dhuhr: noon + 2 / 60, asr: noon + T(asrA), maghrib: mag, isha };
  const o = {};
  for (const k in h) o[k] = base + Math.round(h[k] * 60) * 6e4;
  return o;
}

// ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) ----------

let VAPID = null;
async function vapid(env) {
  if (VAPID) return VAPID;
  let row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = b64e(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
    await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
    row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  }
  const { jwk, pub } = JSON.parse(row.v);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  VAPID = { key, pub, jwt: {} };
  return VAPID;
}

async function vapidJwt(v, aud) {
  const now = Math.floor(Date.now() / 1000);
  const c = v.jwt[aud];
  if (c && c.exp - now > 3600) return c.t;
  const exp = now + 12 * 3600;
  const enc = o => b64e(te.encode(JSON.stringify(o)));
  const data = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud, exp, sub: SUBJECT });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, te.encode(data)));
  const t = data + "." + b64e(sig);
  v.jwt[aud] = { t, exp };
  return t;
}

export async function send(env, s, msg) {
  const v = await vapid(env);
  const jwt = await vapidJwt(v, new URL(s.endpoint).origin);
  const body = await encrypt(te.encode(JSON.stringify(msg)), b64d(s.p256dh), b64d(s.auth));
  const r = await fetch(s.endpoint, {
    method: "POST",
    headers: { TTL: "900", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: `vapid t=${jwt}, k=${v.pub}` },
    body,
  });
  if (r.status === 404 || r.status === 410) await env.DB.prepare("DELETE FROM subs WHERE endpoint = ?").bind(s.endpoint).run();
  return r.status;
}

export async function encrypt(plain, uaPub, auth, salt = crypto.getRandomValues(new Uint8Array(16)), asKeys = null) {
  const as = asKeys || (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const ua = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(plain, new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return cat(head, asPub, ct);
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
export const b64e = u => { let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
export const b64d = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), c => c.charCodeAt(0));
async function sha(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s)))].map(b => b.toString(16).padStart(2, "0")).join(""); }
