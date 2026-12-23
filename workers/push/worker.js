// Worker «rozklad-push»: нагадування про уроки (Web Push) для сайту розкладу 7-Б.
// Потрібно: KV-сховище з назвою змінної PUSH і Cron Trigger «* * * * *».
// Ключі VAPID створюються автоматично при першому запуску і зберігаються в KV.

const SHEET_ID = "1dVUnen_Qt0XFKnbkipBq4E7_MbO9ww5WzDzrP6c8Dl4";
const SITE_URL = "https://rozklad-7b.school15.workers.dev/";
const TZ = "Europe/Kyiv";
const MAX_SUBS = 300;

/* ---------------- HTTP ---------------- */
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
               "Access-Control-Allow-Headers": "Content-Type" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/vapid") return json({ key: (await vapid(env)).publicKey });

      if (url.pathname === "/subscribe" && request.method === "POST") {
        const { endpoint, group } = JSON.parse(await request.text());
        if (!/^https:\/\/\S{10,600}$/.test(endpoint || "")) return json({ error: "bad endpoint" }, 400);
        const subs = await getSubs(env);
        const g = group === 1 || group === "1" ? 1 : 2;
        const i = subs.findIndex(s => s.endpoint === endpoint);
        if (i >= 0) { if (subs[i].group === g) return json({ ok: true }); subs[i].group = g; }
        else { if (subs.length >= MAX_SUBS) return json({ error: "too many" }, 429); subs.push({ endpoint, group: g, at: Date.now() }); }
        await env.PUSH.put("subs", JSON.stringify(subs));
        return json({ ok: true });
      }

      if (url.pathname === "/unsubscribe" && request.method === "POST") {
        const { endpoint } = JSON.parse(await request.text());
        const subs = await getSubs(env);
        const left = subs.filter(s => s.endpoint !== endpoint);
        if (left.length !== subs.length) await env.PUSH.put("subs", JSON.stringify(left));
        return json({ ok: true });
      }

      if (url.pathname === "/test" && request.method === "POST") {
        const body = JSON.parse(await request.text()), endpoint = body.endpoint;
        const sub = (await getSubs(env)).find(s => s.endpoint === endpoint);
        if (!sub) return json({ error: "not subscribed" }, 404);
        const delay = Math.min(25, Math.max(0, parseInt(body.delay) || 0));
        if (delay) { // пробне із затримкою: встигнути закрити застосунок і заблокувати екран
          ctx.waitUntil(new Promise(r => setTimeout(r, delay * 1000)).then(() => sendPush(env, endpoint)));
          return json({ ok: true, delayed: delay });
        }
        const status = await sendPush(env, endpoint);
        return json({ ok: status < 300, status });
      }

      if (url.pathname === "/message") {
        // сервіс-воркер на телефоні питає: що показати в сповіщенні
        const endpoint = url.searchParams.get("endpoint") || "";
        const sub = (await getSubs(env)).find(s => s.endpoint === endpoint);
        return json(await message(env, sub ? sub.group : 2));
      }

      if (url.pathname === "/debug") {
        // що Worker бачить зараз: час, розклад на сьогодні і коли піде нагадування для кожної групи
        const subs = await getSubs(env);
        const data = await schedule(env);
        const t = kyivNow();
        const fmt = m => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
        const day = g => lessonsFor(data, t.wd, g).map(l => `${l.n}. ${l.name} ${l.start} → нагадування о ${fmt(toMin(l.start) - data.openEarly)}`);
        return json({ now: t.label, weekday: t.wd, openEarly: data.openEarly,
          subscribers: { group1: subs.filter(s => s.group === 1).length, group2: subs.filter(s => s.group === 2).length },
          today: { group1: day(1), group2: day(2) } });
      }

      if (url.pathname === "/") {
        const subs = await getSubs(env);
        return json({ ok: true, subscribers: subs.length, now: kyivNow().label });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) { ctx.waitUntil(tick(env)); },
};

/* ---------------- щохвилинна перевірка ---------------- */
async function tick(env) {
  const subs = await getSubs(env);
  if (!subs.length) return;
  const data = await schedule(env);
  const t = kyivNow();
  const groups = [1, 2].filter(g => lessonsFor(data, t.wd, g).some(l => toMin(l.start) - data.openEarly === t.min));
  if (!groups.length) return;

  const dead = [];
  await Promise.all(subs.filter(s => groups.includes(s.group)).map(async s => {
    const status = await sendPush(env, s.endpoint).catch(() => 0);
    if (status === 404 || status === 410) dead.push(s.endpoint); // підписку видалено на телефоні
  }));
  if (dead.length) await env.PUSH.put("subs", JSON.stringify(subs.filter(s => !dead.includes(s.endpoint))));
}

/* Що написати в сповіщенні для групи: урок, що скоро почнеться або вже йде */
async function message(env, group) {
  const data = await schedule(env);
  const t = kyivNow();
  const L = lessonsFor(data, t.wd, group);
  const l = L.find(x => t.min >= toMin(x.start) - data.openEarly - 1 && t.min < toMin(x.end));
  if (!l) return { title: "Розклад " + data.className, body: "Нагадування працюють ✓ Зараз уроку немає.", url: SITE_URL };
  const left = toMin(l.start) - t.min;
  return {
    title: `${l.name} о ${l.start}`,
    body: left > 0 ? `Через ${left} хв. Натисни, щоб зайти на урок` : "Урок уже йде. Натисни, щоб зайти",
    url: l.link || SITE_URL,
  };
}

/* ---------------- Web Push (без вмісту, лише «сигнал») ---------------- */
async function sendPush(env, endpoint) {
  const v = await vapid(env);
  const aud = new URL(endpoint).origin;
  const jwt = await signJWT(v.privateJwk, { aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE_URL });
  const r = await fetch(endpoint, {
    method: "POST",
    headers: { TTL: "600", Urgency: "high", Authorization: `vapid t=${jwt}, k=${v.publicKey}`, "Content-Length": "0" },
    body: "",
  });
  return r.status;
}

async function vapid(env) {
  const saved = await env.PUSH.get("vapid", "json");
  if (saved) return saved;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const v = { privateJwk: jwk, publicKey: b64u(raw) };
  await env.PUSH.put("vapid", JSON.stringify(v));
  return v;
}

async function signJWT(jwk, claims) {
  const enc = s => b64u(new TextEncoder().encode(JSON.stringify(s)));
  const input = `${enc({ typ: "JWT", alg: "ES256" })}.${enc(claims)}`;
  const key = await crypto.subtle.importKey("jwk", { ...jwk, key_ops: ["sign"] }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

function b64u(bytes) {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function getSubs(env) { return (await env.PUSH.get("subs", "json")) || []; }

/* ---------------- розклад з Google Таблиці (кеш у KV на 15 хв) ---------------- */
async function schedule(env) {
  const c = await env.PUSH.get("sched", "json");
  if (c && Date.now() - c.at < 15 * 60 * 1000) return c.data;
  try {
    const data = await loadSheet();
    await env.PUSH.put("sched", JSON.stringify({ at: Date.now(), data }));
    return data;
  } catch (e) {
    if (c) return c.data; // таблиця тимчасово недоступна — працюємо зі старою копією
    throw e;
  }
}

const norm = s => String(s ?? "").trim().replace(/[’'`]/g, "ʼ").toLowerCase();
const toMin = s => { const m = String(s).match(/(\d{1,2}):(\d{2})/); return m ? +m[1] * 60 + +m[2] : NaN; };
const hm = s => { const m = String(s).match(/(\d{1,2}):(\d{2})/); return m ? m[1].padStart(2, "0") + ":" + m[2] : ""; };
const safeUrl = u => /^https:\/\//i.test((u || "").trim()) ? u.trim() : "";
const DAYNUM = { "пн": 1, "вт": 2, "ср": 3, "чт": 4, "пт": 5 };

function parseCSV(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; } else if (c !== "\r") f += c; }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function objects(rows) { const h = rows[0].map(norm); return rows.slice(1).map(r => Object.fromEntries(h.map((k, i) => [k, (r[i] ?? "").trim()]))); }
async function sheet(name) {
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error(name + ": " + r.status);
  const t = await r.text(); if (t.trim().startsWith("<")) throw new Error(name + ": немає доступу");
  return objects(parseCSV(t));
}
async function loadSheet() {
  const [subj, sched, bells, cfg] = await Promise.all(["Предмети", "Розклад", "Дзвінки", "Налаштування"].map(sheet));
  const set = Object.fromEntries(cfg.map(r => [norm(r["параметр"]), r["значення"]]));
  const week = {};
  for (const r of sched) {
    const d = DAYNUM[norm(r["день"]).slice(0, 2)], n = parseInt(r["урок"]); if (!d || !n) continue;
    const v = Object.values(r), g1 = r["група 1"] ?? v[2] ?? "", g2 = r["група 2"] ?? v[3] ?? "";
    (week[d] ??= [])[n - 1] = { g1: g1 || g2, g2: g2 || g1, g1b: r["група 1 (тиждень б)"] ?? v[4] ?? "", g2b: r["група 2 (тиждень б)"] ?? v[5] ?? "" };
  }
  return {
    className: set["клас"] || "7-Б",
    anchor: String(set["тиждень а з"] || "2026-10-19").slice(0, 10),
    openEarly: parseInt(set["кнопка за, хв"]) || 5,
    bells: bells.filter(r => hm(r["початок"])).map(r => [hm(r["початок"]), hm(r["кінець"])]),
    subjects: subj.filter(r => r["назва"]).map(r => ({ name: r["назва"], group: String(r["група"] || "").trim(), link: safeUrl(r["посилання"]) })),
    week,
  };
}

/* ---------------- логіка розкладу (як на сайті) ---------------- */
function kyivNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { wd: { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday], min: +p.hour * 60 + +p.minute, label: p.hour + ":" + p.minute };
}
function isWeekB(anchor) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  const days = Math.round((Date.parse(today) - Date.parse(anchor)) / 864e5);
  return ((Math.floor(days / 7)) % 2 + 2) % 2 === 1;
}
function lessonsFor(data, wd, group) {
  const wb = isWeekB(data.anchor);
  return (data.week[wd] || []).map((e, i) => {
    if (!e || !e.g1) return null;
    const a = group === 1 ? e.g1 : e.g2, b = group === 1 ? e.g1b : e.g2b;
    const name = (wb && b) ? b : a, n = norm(name);
    const list = data.subjects.filter(s => norm(s.name) === n);
    const variants = list.filter(s => s.group && !/^[12]$/.test(s.group));
    const s = variants.length > 1 ? { name: list[0].name, link: "" } // дівчата/хлопці — вибір на сайті
      : list.find(s => s.group === String(group)) || list.find(s => !s.group) || list[0] || { name, link: "" };
    const bell = data.bells[i] || ["", ""];
    return { n: i + 1, name: s.name || name, link: s.link, start: bell[0], end: bell[1] };
  }).filter(l => l && l.start);
}
