// Сервер сайту natalyakovalenko.com.ua (Cloudflare Worker).
// Статичні сторінки віддає Cloudflare сам (папка репозиторію), а цей код обробляє:
//   /pay/uah, /pay/eur      — створення замовлення і перехід на оплату WayForPay
//   /pay/return             — повернення клієнтки з WayForPay
//   /api/wfp                — підтвердження оплати від WayForPay (serviceUrl)
//   /api/order              — статус замовлення для сторінки «Дякуємо»
//   /api/pay-methods        — які способи оплати підключені
//   /api/promo              — ціни консультацій і перевірка промокоду (для сторінки /konsultatsiia/)
//   /pay/consult            — оплата консультації або пакета (з промокодом учасниці курсу чи без);
//                             plan=client&qty=N — сторінка /forclients/: 1850 грн × N (1…10)
//   /api/consult/contact    — телефон і email клієнтки після оплати без промокоду
//   /promo/                 — старе посилання з бота → /konsultatsiia/ (зберігає ?code=)
//   /api/tg                 — повідомлення від Telegram (webhook бота)
//   /api/setup              — одноразове підключення бота до сайту
//   /admin, /api/admin/*    — адмінка
//   /api/hit                — власний лічильник відвідувань лендингу (агреговані числа, без cookie)
//   cron (кожні 10 хв)      — розсилка лекцій за розкладом; о 21:00 у день лекції 3 — пропозиція консультації
//                             з промокодом (діє 14 днів), у день лекції 5 — нагадування, якщо ще не оплачено
//
// Секрети (Cloudflare → Worker → Settings → Variables and Secrets, тип Secret):
//   BOT_TOKEN          токен Telegram-бота від @BotFather
//   APP_SECRET         довільний довгий рядок (30+ символів), з нього виводяться службові ключі
//   ADMIN_CODE         код, яким адміністратор підключається в боті: /admin КОД
//   WFP_UAH_ACCOUNT, WFP_UAH_SECRET   мерчант WayForPay для гривні
//   WFP_EUR_ACCOUNT, WFP_EUR_SECRET   мерчант WayForPay для євро
//   PAY_EUR            "1" — показати кнопку оплати в євро (за замовчуванням вимкнено)
//   EUR_RATE           (необов'язково) фіксований курс EUR→UAH для оплати консультацій; без нього — курс НБУ на сьогодні
//   WFP_TEST           "1" — оплати через тестовий мерчант WayForPay (гроші не списуються)
//   RESEND_API_KEY     (необов'язково) ключ Resend для листа з посиланням на курс
//   MAIL_FROM          (необов'язково) адреса відправника, напр. "Наталя Коваленко <kurs@natalyakovalenko.com.ua>"

import COURSE from './course.json';
import ADMIN_HTML from './admin.html';
import { hmacMd5 } from './md5.js';
import { qrSvg } from './qr.js';

const WFP_TEST_ACCOUNT = 'test_merch_n1';
const WFP_TEST_SECRET = 'flk3409refn54t54t*FNJRET'; // публічні тестові дані з документації WayForPay
const LESSONS = COURSE.lessons.length;
const enc = new TextEncoder();

// ───────────────────────── утиліти ─────────────────────────

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const html = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => Date.now();

function randomToken(len = 24) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(len));
  return [...b].map((x) => abc[x % abc.length]).join('');
}

async function hmacSha256(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function fill(text, vars) {
  return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
}

const siteUrl = (env) => (env.SITE_URL || 'https://natalyakovalenko.com.ua').replace(/\/$/, '');
const botUser = (env) => env.BOT_USERNAME || 'natalyakovalenko_bot';
const botLink = (env, token) => `https://t.me/${botUser(env)}?start=${token}`;
const timeLabel = () => `${COURSE.schedule.hour}:${String(COURSE.schedule.minute).padStart(2, '0')}`;

// ───────────────────────── час за Києвом ─────────────────────────

function zoneParts(ms, tz = COURSE.schedule.timezone) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}

function zonedToUtc(y, m, d, h, mi, tz = COURSE.schedule.timezone) {
  let guess = Date.UTC(y, m - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const p = zoneParts(guess, tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
    guess -= asUtc - Date.UTC(y, m - 1, d, h, mi);
  }
  return guess;
}

// наступний слот розсилки: завжди НАСТУПНИЙ календарний день (за Києвом) о 11:00
function nextSlot(fromMs, days = 1) {
  const p = zoneParts(fromMs);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return zonedToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), COURSE.schedule.hour, COURSE.schedule.minute);
}

function fmtKyiv(ms) {
  if (!ms) return '';
  return new Intl.DateTimeFormat('uk-UA', { timeZone: COURSE.schedule.timezone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}

// ───────────────────────── база даних ─────────────────────────

let schemaReady = false;
async function db(env) {
  if (!schemaReady) {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS orders (
        ref TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, method TEXT, amount REAL, currency TEXT,
        status TEXT NOT NULL DEFAULT 'created', test INTEGER DEFAULT 0,
        created_at INTEGER, paid_at INTEGER, email TEXT, phone TEXT, name TEXT, card TEXT, wfp_status TEXT,
        chat_id INTEGER, tg_username TEXT, tg_name TEXT, activated_at INTEGER,
        next_step INTEGER DEFAULT 1, next_at INTEGER, done_at INTEGER, paused INTEGER DEFAULT 0,
        note TEXT, source TEXT)`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS orders_chat ON orders(chat_id)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS lessons (n INTEGER PRIMARY KEY, file_id TEXT, file_type TEXT, doc_id TEXT, doc_name TEXT, updated_at INTEGER)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS admins (chat_id INTEGER PRIMARY KEY, name TEXT, added_at INTEGER)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS fwd (admin_chat INTEGER, admin_msg INTEGER, user_chat INTEGER, at INTEGER, PRIMARY KEY (admin_chat, admin_msg))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT, kind TEXT, text TEXT, at INTEGER)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)'),
      // персональні промокоди на консультацію: один код — одна оплата, діє consult.promo_days днів
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS promos (code TEXT PRIMARY KEY, ref TEXT, chat_id INTEGER, name TEXT, username TEXT,
        created_at INTEGER, expires_at INTEGER, used_at INTEGER, used_ref TEXT, test INTEGER DEFAULT 0)`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS promos_chat ON promos(chat_id)'),
      // власний лічильник відвідувань лендингу: лише агреговані числа за день, без cookie й персональних даних
      env.DB.prepare('CREATE TABLE IF NOT EXISTS hits (day TEXT, src TEXT, app TEXT, ev TEXT, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, src, app, ev))'),
    ]);
    // нові колонки замовлень: kind = 'course' | 'consult', plan, promo, eur — сума в євро для консультацій
    // offer_at / remind_at — коли надіслати пропозицію консультації та нагадування (о 21:00 у день лекції 3 і 5)
    for (const col of ['kind TEXT', 'plan TEXT', 'promo TEXT', 'eur REAL', 'qty INTEGER', 'offer_at INTEGER', 'remind_at INTEGER']) {
      await env.DB.prepare(`ALTER TABLE orders ADD COLUMN ${col}`).run().catch(() => {});
    }
    schemaReady = true;
  }
  return env.DB;
}

const one = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).first();
const all = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results || [];
const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).run();
const logEvent = (env, ref, kind, text) => run(env, 'INSERT INTO log (ref, kind, text, at) VALUES (?, ?, ?, ?)', ref || null, kind, String(text).slice(0, 1000), now());
async function getMeta(env, k) { const r = await one(env, 'SELECT v FROM meta WHERE k = ?', k); return r ? r.v : null; }
const setMeta = (env, k, v) => run(env, 'INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));

// ───────────────────────── Telegram ─────────────────────────

async function tg(env, method, payload) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN not set' };
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  return r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
}

const say = (env, chat_id, text, extra = {}) => tg(env, 'sendMessage', { chat_id, text, disable_web_page_preview: true, ...extra });

async function notifyAdmins(env, text) {
  const admins = await all(env, 'SELECT chat_id FROM admins');
  await Promise.all(admins.map((a) => say(env, a.chat_id, text)));
  return admins.length;
}

const webhookSecret = async (env) => (await hmacSha256(env.APP_SECRET || 'x', 'tg-webhook')).slice(0, 48);

// ───────────────────────── WayForPay ─────────────────────────

// Оплата в євро вмикається змінною PAY_EUR = "1" (і мерчантом WFP_EUR_*). Поки вимкнено — кнопки на сайті немає.
const eurEnabled = (env) => env.PAY_EUR === '1';

function merchant(env, method) {
  if (method === 'eur' && !eurEnabled(env)) return null;
  if (env.WFP_TEST === '1') return { account: WFP_TEST_ACCOUNT, secret: WFP_TEST_SECRET, test: true };
  if (method === 'uah' && env.WFP_UAH_ACCOUNT && env.WFP_UAH_SECRET) return { account: env.WFP_UAH_ACCOUNT, secret: env.WFP_UAH_SECRET };
  if (method === 'eur' && env.WFP_EUR_ACCOUNT && env.WFP_EUR_SECRET) return { account: env.WFP_EUR_ACCOUNT, secret: env.WFP_EUR_SECRET };
  return null;
}

const payMethods = (env) => ({ uah: !!merchant(env, 'uah'), eur: !!merchant(env, 'eur'), test: env.WFP_TEST === '1' });

async function startPayment(env, method, url) {
  const m = merchant(env, method);
  const price = COURSE.prices[method];
  if (!m || !price) return html(page('Оплата недоступна', '<p>Цей спосіб оплати ще не підключено. Спробуйте інший або напишіть нам.</p>'), 404);
  await db(env);
  const ref = `NK-${method.toUpperCase()}-${Date.now().toString(36)}-${randomToken(4)}`;
  const token = randomToken(24);
  const t = Math.floor(now() / 1000);
  const source = (url.searchParams.get('src') || '').slice(0, 120);
  await run(env, 'INSERT INTO orders (ref, token, method, amount, currency, status, test, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ref, token, method, price.amount, price.currency, 'created', m.test ? 1 : 0, now(), source);
  const site = siteUrl(env);
  const domain = new URL(site).hostname;
  const f = {
    merchantAccount: m.account,
    merchantAuthType: 'SimpleSignature',
    merchantDomainName: domain,
    merchantTransactionSecureType: 'AUTO',
    orderReference: ref,
    orderDate: String(t),
    amount: String(price.amount),
    currency: price.currency,
    'productName[]': COURSE.payment_purpose || COURSE.product, // призначення платежу в квитанції WayForPay
    'productPrice[]': String(price.amount),
    'productCount[]': '1',
    returnUrl: `${site}/pay/return?ref=${encodeURIComponent(ref)}`,
    serviceUrl: `${site}/api/wfp`,
    language: 'UA',
  };
  f.merchantSignature = hmacMd5(m.secret, [f.merchantAccount, f.merchantDomainName, f.orderReference, f.orderDate, f.amount, f.currency, f['productName[]'], f['productCount[]'], f['productPrice[]']].join(';'));
  const inputs = Object.entries(f).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return html(page('Перехід до оплати', `<p>Переходимо до захищеної сторінки оплати WayForPay…</p>
<form id="f" method="post" action="https://secure.wayforpay.com/pay" accept-charset="utf-8">${inputs}<button class="btn" type="submit">Перейти до оплати</button></form>
<script>document.getElementById('f').submit()</script>`));
}

async function wfpCallback(env, request) {
  await db(env);
  const raw = await request.text();
  let d;
  try { d = JSON.parse(raw); } catch {
    try { const p = new URLSearchParams(raw); const k = [...p.keys()][0]; d = JSON.parse(k); } catch { d = null; }
  }
  if (!d || !d.orderReference) return json({ error: 'bad request' }, 400);
  const order = await one(env, 'SELECT * FROM orders WHERE ref = ?', d.orderReference);
  if (!order) { await logEvent(env, d.orderReference, 'wfp', 'unknown order'); return json({ error: 'unknown order' }, 404); }
  const m = merchant(env, order.method) || (order.test ? { secret: WFP_TEST_SECRET } : null);
  if (!m) return json({ error: 'merchant not configured' }, 500);
  const expected = hmacMd5(m.secret, [d.merchantAccount, d.orderReference, d.amount, d.currency, d.authCode, d.cardPan, d.transactionStatus, d.reasonCode].join(';'));
  if (!safeEqual(expected, d.merchantSignature)) {
    await logEvent(env, order.ref, 'wfp', 'bad signature');
    return json({ error: 'bad signature' }, 403);
  }
  const status = d.transactionStatus;
  if (status === 'Approved' && order.status !== 'paid') {
    if (Number(d.amount) !== Number(order.amount) || d.currency !== order.currency) {
      await logEvent(env, order.ref, 'wfp', `amount mismatch ${d.amount} ${d.currency}`);
    } else {
      await run(env, `UPDATE orders SET status = 'paid', paid_at = ?, email = ?, phone = ?, card = ?, wfp_status = ?,
        name = COALESCE(name, ?) WHERE ref = ?`,
      now(), d.email || null, d.phone || null, d.cardPan || null, status, [d.clientFirstName, d.clientLastName].filter(Boolean).join(' ') || null, order.ref);
      await logEvent(env, order.ref, 'paid', `${d.amount} ${d.currency}`);
      if (order.kind === 'consult') {
        await consultPaid(env, order, d).catch((e) => logEvent(env, order.ref, 'consult', `error ${e.message}`));
      } else {
        const fresh = await one(env, 'SELECT * FROM orders WHERE ref = ?', order.ref);
        await notifyAdmins(env, `💳 Нова оплата${order.test ? ' (ТЕСТ)' : ''}: ${d.amount} ${d.currency}\n${d.email || ''} ${d.phone || ''}\nЗамовлення ${order.ref}`);
        await sendAccessEmail(env, fresh).catch((e) => logEvent(env, order.ref, 'email', `error ${e.message}`));
      }
    }
  } else if (['Refunded', 'Voided'].includes(status)) {
    await run(env, "UPDATE orders SET status = 'refunded', paused = 1, wfp_status = ? WHERE ref = ?", status, order.ref);
    await logEvent(env, order.ref, 'refund', status);
    await notifyAdmins(env, order.kind === 'consult' ? `↩️ Повернення коштів за консультацію: ${order.ref} (${status}).` : `↩️ Повернення коштів: ${order.ref} (${status}). Розсилку зупинено.`);
  } else if (['Declined', 'Expired'].includes(status) && order.status === 'created') {
    await run(env, "UPDATE orders SET status = 'declined', wfp_status = ? WHERE ref = ?", status, order.ref);
  } else {
    await run(env, 'UPDATE orders SET wfp_status = ? WHERE ref = ?', status || null, order.ref);
  }
  const time = Math.floor(now() / 1000);
  return json({ orderReference: d.orderReference, status: 'accept', time, signature: hmacMd5(m.secret, `${d.orderReference};accept;${time}`) });
}

async function sendAccessEmail(env, order) {
  if (!env.RESEND_API_KEY || !order.email) return false;
  const vars = { bot: botLink(env, order.token), time: timeLabel(), site: siteUrl(env) };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'Наталя Коваленко <kurs@natalyakovalenko.com.ua>', to: [order.email], subject: COURSE.texts.email_subject, text: fill(COURSE.texts.email_body, vars) }),
  });
  await logEvent(env, order.ref, 'email', r.ok ? 'sent' : `error ${r.status}`);
  return r.ok;
}

// ───────────────────────── консультації: промокоди та оплата ─────────────────────────
// Одна консультація: повна ціна для всіх або promo_eur за дійсним промокодом учасниці курсу.
// Пакет: однакова ціна для всіх, промокод не діє. Після оплати без промокоду клієнтка залишає телефон і email,
// а потім відкриває бот (посилання з токеном) — бот надсилає підтвердження та посилання на календар.

const CONSULT = COURSE.consult;
const COURSE_ONLY = "COALESCE(kind, 'course') = 'course'";

function promoCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  return 'NK-' + [...b].map((x) => abc[x % abc.length]).join('');
}

// кінець терміну дії промокоду: promo_days календарних днів від дати видачі, до кінця останнього дня (за Києвом).
// Видано 10 березня → діє до 24 березня включно → expires_at = 25 березня 00:00.
function promoExpiry(fromMs, days = CONSULT.promo_days) {
  const p = zoneParts(fromMs);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days + 1));
  return zonedToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), 0, 0);
}

// сьогодні о offer_hour:offer_minute за Києвом; якщо цей час уже минув — одразу (найближчий запуск розкладу)
function eveningSlot(fromMs) {
  const p = zoneParts(fromMs);
  const t = zonedToUtc(p.y, p.m, p.d, CONSULT.offer_hour ?? 21, CONSULT.offer_minute ?? 0);
  return Math.max(t, fromMs);
}

// видати (або повернути вже виданий і ще дійсний) персональний промокод учасниці
async function issuePromo(env, { ref = null, chat_id, name = null, username = null, test = 0 }) {
  const existing = await one(env, 'SELECT * FROM promos WHERE chat_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1', chat_id, now());
  if (existing) return existing;
  const row = { code: promoCode(), ref, chat_id, name, username, created_at: now(), expires_at: promoExpiry(now()), test };
  await run(env, 'INSERT INTO promos (code, ref, chat_id, name, username, created_at, expires_at, test) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    row.code, ref, chat_id, name, username, row.created_at, row.expires_at, test);
  return row;
}

const fmtDate = (ms) => new Intl.DateTimeFormat('uk-UA', { timeZone: COURSE.schedule.timezone, day: 'numeric', month: 'long' }).format(new Date(ms));
// останній день дії промокоду: «24 березня 2027 року» (expires_at — це початок наступного дня)
const fmtUntil = (expiresAt) => `${fmtDate(expiresAt - 1)} ${zoneParts(expiresAt - 1).y} року`;
const consultPage = (env, code) => `${siteUrl(env)}${CONSULT.page}${code ? '?code=' + encodeURIComponent(code) : ''}`;

// пропозиція консультації з промокодом (remind = нагадування з тим самим кодом)
async function sendPromoOffer(env, o, { remind = false, promo = null } = {}) {
  const p = promo || await issuePromo(env, { ref: o.ref, chat_id: o.chat_id, name: o.tg_name || o.name, username: o.tg_username, test: o.test ? 1 : 0 });
  const r = await say(env, o.chat_id, fill(remind ? CONSULT.texts.remind : CONSULT.texts.offer, { code: p.code, until: fmtUntil(p.expires_at) }), {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: CONSULT.texts.offer_button, url: consultPage(env, p.code) }]] },
  });
  await logEvent(env, o.ref, 'promo', `${remind ? 'reminder ' : ''}${p.code} ${r.ok ? 'sent' : 'error ' + r.description}`);
  return { ok: !!r.ok, code: p.code, error: r.description };
}

// чи учасниця вже оплатила консультацію (з промокодом або без)
async function consultBought(env, chat_id) {
  const a = await one(env, 'SELECT 1 AS x FROM promos WHERE chat_id = ? AND used_at IS NOT NULL LIMIT 1', chat_id);
  if (a) return true;
  return !!(await one(env, "SELECT 1 AS x FROM orders WHERE chat_id = ? AND kind = 'consult' AND status = 'paid' LIMIT 1", chat_id));
}

// розклад пропозицій: перше повідомлення (offer_at) і нагадування (remind_at)
async function runOffers(env) {
  const t = now();
  const due = await all(env, `SELECT * FROM orders WHERE ((offer_at IS NOT NULL AND offer_at <= ?) OR (remind_at IS NOT NULL AND remind_at <= ?))
    AND paused = 0 AND chat_id IS NOT NULL AND status IN ('paid', 'manual') AND ${COURSE_ONLY} LIMIT 40`, t, t);
  let sent = 0;
  for (const o of due) {
    const who = o.tg_name || o.email || o.ref;
    if (o.offer_at && o.offer_at <= t) {
      await run(env, 'UPDATE orders SET offer_at = NULL WHERE ref = ?', o.ref);
      if (!CONSULT?.enabled) continue;
      if (await consultBought(env, o.chat_id)) { await logEvent(env, o.ref, 'promo', 'offer skipped: consultation already paid'); continue; }
      const r = await sendPromoOffer(env, o);
      if (r.ok) sent++;
      else await notifyAdmins(env, `❗ Не вдалося надіслати пропозицію консультації учасниці ${who}: ${r.error}\nМожна надіслати вручну з адмінки (кнопка промокоду).`);
    }
    if (o.remind_at && o.remind_at <= t) {
      await run(env, 'UPDATE orders SET remind_at = NULL WHERE ref = ?', o.ref);
      if (!CONSULT?.enabled) continue;
      // той самий промокод, що й у першому повідомленні; новий не створюємо
      const p = await one(env, 'SELECT * FROM promos WHERE chat_id = ? AND test = ? ORDER BY created_at DESC LIMIT 1', o.chat_id, o.test ? 1 : 0);
      let skip = null;
      if (!p) skip = 'no promo code was issued';
      else if (p.used_at) skip = 'promo already used';
      else if (p.expires_at <= now()) skip = 'promo expired';
      else if (now() - p.created_at < 12 * 3600e3) skip = 'offer was sent less than 12 hours ago';
      else if (await consultBought(env, o.chat_id)) skip = 'consultation already paid';
      if (skip) { await logEvent(env, o.ref, 'promo', `reminder skipped: ${skip}`); continue; }
      const r = await sendPromoOffer(env, o, { remind: true, promo: p });
      if (r.ok) sent++;
      else await notifyAdmins(env, `❗ Не вдалося надіслати нагадування про консультацію учасниці ${who}: ${r.error}`);
    }
  }
  return sent;
}

function normCode(c) { return String(c || '').trim().toUpperCase().replace(/\s+/g, ''); }

async function checkPromo(env, code) {
  code = normCode(code);
  if (!/^NK-[A-Z0-9]{6}$/.test(code)) return { ok: false, reason: 'format' };
  const p = await one(env, 'SELECT * FROM promos WHERE code = ?', code);
  if (!p) return { ok: false, reason: 'unknown' };
  if (p.used_at) return { ok: false, reason: 'used' };
  if (p.expires_at <= now()) return { ok: false, reason: 'expired' };
  return { ok: true, promo: p };
}

// курс EUR→UAH: EUR_RATE із налаштувань або офіційний курс НБУ (кешується на 6 годин)
async function eurRate(env) {
  if (env.EUR_RATE && +env.EUR_RATE > 0) return { rate: +env.EUR_RATE, source: 'fixed' };
  const cached = JSON.parse((await getMeta(env, 'eur_rate')) || 'null');
  if (cached && now() - cached.at < 6 * 3600e3) return { rate: cached.rate, source: 'nbu', date: cached.date };
  try {
    const r = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=EUR&json', { cf: { cacheTtl: 3600 } });
    const d = await r.json();
    const rate = +d?.[0]?.rate;
    if (rate > 0) {
      await setMeta(env, 'eur_rate', JSON.stringify({ rate, date: d[0].exchangedate, at: now() }));
      return { rate, source: 'nbu', date: d[0].exchangedate };
    }
  } catch (e) { await logEvent(env, null, 'rate', `NBU error ${e.message}`); }
  if (cached) return { rate: cached.rate, source: 'nbu', date: cached.date };
  return null;
}

const uahFor = (eur, rate) => Math.ceil(eur * rate);

async function consultInfo(env) {
  const r = await eurRate(env);
  const plans = Object.fromEntries(Object.entries(CONSULT.plans).map(([k, v]) => [k, {
    ...v, uah: v.uah || (r && v.eur ? uahFor(v.eur, r.rate) : null), promo_uah: r && v.promo_eur ? uahFor(v.promo_eur, r.rate) : null,
  }]));
  return { plans, rate: r?.rate || null, rate_date: r?.date || null };
}

const backBtn = (code, pg) => `<a class="btn" href="${esc(pg || CONSULT.page)}${code ? '?code=' + encodeURIComponent(code) : ''}">Повернутися</a>`;

async function startConsultPayment(env, url) {
  await db(env);
  const plan = url.searchParams.get('plan');
  const P = CONSULT.plans[plan];
  if (!P) return html(page('Оберіть варіант', `<p>Оберіть одну консультацію або пакет.</p>${backBtn()}`), 400);
  // промокод діє лише на тариф із promo_eur (одна консультація); для пакета його ігноруємо
  const rawCode = P.promo_eur ? normCode(url.searchParams.get('code')) : '';
  let promo = null;
  if (rawCode) {
    const chk = await checkPromo(env, rawCode);
    if (!chk.ok) return html(page('Промокод недійсний', `<p>${esc(CONSULT.texts['promo_' + chk.reason] || 'Перевірте промокод.')}</p><p>Ви можете повернутися й оплатити консультацію за повною ціною без промокоду.</p>${backBtn()}`), 400);
    promo = chk.promo;
  }
  const m = merchant(env, 'uah');
  // тариф із фіксованою ціною в гривнях (сторінка /forclients/): кількість 1…max_qty, без промокоду й курсу євро
  const fixed = !!P.uah;
  const qty = fixed ? Math.min(Math.max(parseInt(url.searchParams.get('qty'), 10) || 1, 1), P.max_qty || 1) : 1;
  const r = fixed ? null : await eurRate(env);
  if (!m || (!fixed && !r)) return html(page('Оплата тимчасово недоступна', `<p>Спробуйте трохи пізніше або напишіть боту <a href="https://t.me/${esc(botUser(env))}">@${esc(botUser(env))}</a>.</p>`), 503);
  const eur = fixed ? null : (promo ? P.promo_eur : P.eur);
  const amount = fixed ? P.uah * qty : uahFor(eur, r.rate);
  const ref = `${fixed ? 'NK-CLI' : 'NK-CON'}-${Date.now().toString(36)}-${randomToken(4)}`;
  const token = randomToken(24);
  await run(env, `INSERT INTO orders (ref, token, method, amount, currency, status, test, created_at, source, kind, plan, promo, eur, name, tg_username, qty)
    VALUES (?, ?, 'uah', ?, 'UAH', 'created', ?, ?, ?, 'consult', ?, ?, ?, ?, ?, ?)`,
  ref, token, amount, m.test || promo?.test ? 1 : 0, now(), promo ? 'promo' : (fixed ? 'forclients' : 'consult-page'), plan, promo?.code || null, eur, promo?.name || null, promo?.username || null, qty);
  await logEvent(env, ref, 'consult', fixed ? `${plan} ${qty} × ${P.uah} = ${amount} UAH` : `${plan} ${eur} EUR = ${amount} UAH (rate ${r.rate})${promo ? ', promo ' + promo.code : ''}`);
  const site = siteUrl(env);
  const t = Math.floor(now() / 1000);
  const f = {
    merchantAccount: m.account,
    merchantAuthType: 'SimpleSignature',
    merchantDomainName: new URL(site).hostname,
    merchantTransactionSecureType: 'AUTO',
    orderReference: ref,
    orderDate: String(t),
    amount: String(amount),
    currency: 'UAH',
    'productName[]': CONSULT.payment_purpose,
    'productPrice[]': String(fixed ? P.uah : amount),
    'productCount[]': String(qty),
    returnUrl: `${site}/pay/return?ref=${encodeURIComponent(ref)}`,
    serviceUrl: `${site}/api/wfp`,
    language: 'UA',
  };
  f.merchantSignature = hmacMd5(m.secret, [f.merchantAccount, f.merchantDomainName, f.orderReference, f.orderDate, f.amount, f.currency, f['productName[]'], f['productCount[]'], f['productPrice[]']].join(';'));
  const inputs = Object.entries(f).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return html(page('Перехід до оплати', `<p>Переходимо до захищеної сторінки оплати WayForPay…</p>
<form id="f" method="post" action="https://secure.wayforpay.com/pay" accept-charset="utf-8">${inputs}<button class="btn" type="submit">Перейти до оплати</button></form>
<script>document.getElementById('f').submit()</script>`));
}

const consultBotLink = (env, order) => botLink(env, 'c_' + order.token);
const planTitle = (order) => (CONSULT.plans[order.plan]?.title || order.plan || 'консультація') + (order.qty > 1 ? ` × ${order.qty}` : '');
const sumText = (order) => order.eur ? `${order.eur} € (${order.amount} грн)` : `${order.amount} грн`;
const scheduleText = () => (CONSULT.calendar_url ? fill(CONSULT.texts.schedule_link, { calendar: CONSULT.calendar_url }) : CONSULT.texts.schedule_manual);

// повідомлення клієнтці: підтвердження оплати + посилання на календар
async function sendConsultConfirmation(env, order, chat_id) {
  // оплата з промокодом учасниці курсу — окремий текст (Наталя звʼязується протягом 24 годин)
  const text = order.promo && CONSULT.texts.paid_promo ? CONSULT.texts.paid_promo : fill(CONSULT.texts.paid, { plan: planTitle(order), schedule: scheduleText() });
  const r = await say(env, chat_id, text,
    CONSULT.calendar_url ? { reply_markup: { inline_keyboard: [[{ text: '🗓 Обрати час консультації', url: CONSULT.calendar_url }]] } } : {});
  await logEvent(env, order.ref, 'consult', `confirmation to chat ${chat_id}: ${r.ok ? 'ok' : r.description}`);
  return r.ok;
}

async function sendConsultEmail(env, order) {
  if (!env.RESEND_API_KEY || !order.email) return false;
  const vars = { plan: planTitle(order), schedule: scheduleText(), bot: consultBotLink(env, order), site: siteUrl(env) };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'Наталя Коваленко <kurs@natalyakovalenko.com.ua>', to: [order.email], subject: CONSULT.texts.email_subject, text: fill(CONSULT.texts.email_body, vars) }),
  });
  await logEvent(env, order.ref, 'email', r.ok ? 'consult sent' : `consult error ${r.status}`);
  return r.ok;
}

// після підтвердженої оплати консультації
async function consultPaid(env, order, d) {
  const head = `💼 Оплачено: ${planTitle(order)}${order.test ? ' (ТЕСТ)' : ''}\nСума: ${order.eur ? `${order.eur} € (${d.amount} ${d.currency})` : `${d.amount} ${d.currency}`}`;
  if (order.promo) {
    // оплата з промокодом: клієнтка відома з курсу, контакти не запитуємо, підтвердження — одразу в бот
    const used = await run(env, 'UPDATE promos SET used_at = ?, used_ref = ? WHERE code = ? AND used_at IS NULL', now(), order.ref, order.promo);
    if (!used.meta?.changes) await logEvent(env, order.ref, 'promo', `code ${order.promo} was already used — paid anyway, check manually`);
    const p = await one(env, 'SELECT * FROM promos WHERE code = ?', order.promo);
    const course = p?.ref ? await one(env, 'SELECT * FROM orders WHERE ref = ?', p.ref) : null;
    await run(env, 'UPDATE orders SET chat_id = ?, tg_username = COALESCE(tg_username, ?), tg_name = ?, email = COALESCE(email, ?), phone = COALESCE(phone, ?), activated_at = ? WHERE ref = ?',
      p?.chat_id || null, p?.username || null, p?.name || null, course?.email || null, course?.phone || null, now(), order.ref);
    const who = [p?.name, p?.username ? '@' + p.username : '', course?.email, course?.phone].filter(Boolean).join(' · ');
    await notifyAdmins(env, `${head}, промокод ${order.promo} (знижка учасниці курсу)\n` +
      `Учасниця курсу: ${who || 'невідомо'}\n` +
      `Telegram: ${p?.username ? 'https://t.me/' + p.username : 'є чат у боті — напишіть через адмінку'}\n` +
      `Замовлення ${order.ref}\n\nЇй надіслано підтвердження: «Я звʼяжуся з вами протягом найближчих 24 годин». Напишіть їй, щоб узгодити дату й час.`);
    if (p?.chat_id) await sendConsultConfirmation(env, order, p.chat_id);
  } else {
    // оплата без промокоду: на сторінці «Дякуємо» клієнтка залишить телефон і email, потім відкриє бот
    await notifyAdmins(env, `${head}, без промокоду\nКартка: ${d.cardPan || '—'}\nЗамовлення ${order.ref}\n\nКлієнтка зараз заповнює контакти на сторінці після оплати — надішлю їх окремо.`);
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normPhone = (s) => String(s || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');

// контакти після оплати без промокоду: телефон і email (обовʼязкові)
async function consultContact(env, request) {
  await db(env);
  const b = await request.json().catch(() => ({}));
  const o = await one(env, "SELECT * FROM orders WHERE ref = ? AND kind = 'consult'", String(b.ref || ''));
  if (!o) return json({ ok: false, error: 'Замовлення не знайдено' }, 404);
  if (o.status !== 'paid') return json({ ok: false, error: 'Оплату ще не підтверджено' }, 409);
  if (o.promo) return json({ ok: true, bot: consultBotLink(env, o) });
  const phone = normPhone(b.phone), email = String(b.email || '').trim().toLowerCase();
  if (phone.replace(/\D/g, '').length < 9) return json({ ok: false, field: 'phone', error: 'Вкажіть номер телефону з кодом країни' }, 400);
  if (!EMAIL_RE.test(email) || email.length > 120) return json({ ok: false, field: 'email', error: 'Вкажіть правильну адресу email' }, 400);
  const first = !o.email;
  await run(env, 'UPDATE orders SET phone = ?, email = ? WHERE ref = ?', phone, email, o.ref);
  if (first) {
    await logEvent(env, o.ref, 'consult', 'contacts received');
    await notifyAdmins(env, `📇 Контакти клієнтки (${planTitle(o)}, ${sumText(o)}):\nТелефон: ${phone}\nEmail: ${email}\nЗамовлення ${o.ref}`);
    await sendConsultEmail(env, { ...o, phone, email }).catch((e) => logEvent(env, o.ref, 'email', `error ${e.message}`));
  }
  return json({ ok: true, bot: consultBotLink(env, o) });
}

// /start c_<токен> — клієнтка відкрила бот зі сторінки після оплати консультації
async function consultStart(env, chat, from, name, token) {
  const o = await one(env, "SELECT * FROM orders WHERE token = ? AND kind = 'consult' AND status = 'paid'", token);
  if (!o) { await say(env, chat, CONSULT.texts.bad_consult_token); return; }
  const firstTime = !o.chat_id;
  await run(env, 'UPDATE orders SET chat_id = ?, tg_username = ?, tg_name = ?, activated_at = COALESCE(activated_at, ?) WHERE ref = ?',
    chat, from.username || o.tg_username || null, name, now(), o.ref);
  await sendConsultConfirmation(env, o, chat);
  if (firstTime && !o.promo) {
    await notifyAdmins(env, `💬 Клієнтка відкрила бот: ${name}${from.username ? ' (@' + from.username + ', https://t.me/' + from.username + ')' : ''}\n${planTitle(o)} · ${[o.phone, o.email].filter(Boolean).join(' · ')}\nЗамовлення ${o.ref}`);
  }
}

// ───────────────────────── курс: розсилка ─────────────────────────

async function lessonFiles(env) {
  const rows = await all(env, 'SELECT * FROM lessons');
  return Object.fromEntries(rows.map((r) => [r.n, r]));
}

// надіслати лекцію n у чат (без зміни прогресу)
async function sendLesson(env, chat_id, n, files) {
  const L = n === 0 ? COURSE.intro : COURSE.lessons[n - 1];
  const f = files[n] || {};
  const caption = L.text ? `${L.title}\n\n${L.text}` : L.title;
  let res;
  if (f.file_id) {
    const method = f.file_type === 'document' ? 'sendDocument' : 'sendVideo';
    const field = f.file_type === 'document' ? 'document' : 'video';
    res = await tg(env, method, { chat_id, [field]: f.file_id, caption: caption.slice(0, 1024), supports_streaming: true, protect_content: COURSE.protect_videos !== false });
    if (res.ok && caption.length > 1024) await say(env, chat_id, caption.slice(1024));
  } else {
    res = await say(env, chat_id, caption);
  }
  if (res.ok && f.doc_id) await tg(env, 'sendDocument', { chat_id, document: f.doc_id });
  return { ok: !!res.ok, error: res.description, missingVideo: !f.file_id };
}

// вітальна серія одразу після /start: привітання → вступне відео → про авторку (+ Instagram) → як проходить навчання
async function sendOnboarding(env, chat_id, files) {
  const T = COURSE.texts;
  await say(env, chat_id, fill(T.welcome, { time: timeLabel() }));
  const hasVideo = !!files[0]?.file_id;
  if (hasVideo) await sendLesson(env, chat_id, 0, files);
  const ig = COURSE.instagram;
  await say(env, chat_id, fill(T.about, { video_note: hasVideo ? T.about_video : '\n' }), {
    parse_mode: 'HTML',
    ...(ig?.url ? { reply_markup: { inline_keyboard: [[{ text: ig.label, url: ig.url }]] } } : {}),
  });
  await say(env, chat_id, fill(T.how, { time: timeLabel() }), { parse_mode: 'HTML' });
}

async function deliverStep(env, o, files) {
  const step = o.next_step || 1;
  if (step <= LESSONS) {
    const r = await sendLesson(env, o.chat_id, step, files);
    if (!r.ok) return deliveryFailed(env, o, r.error);
    if (r.missingVideo) await notifyAdmins(env, `⚠️ Лекцію ${step} надіслано БЕЗ відео (відео не привʼязане). Учасниця: ${o.tg_name || o.email || o.ref}`);
    const nextStep = step + 1;
    const nextAt = nextStep <= LESSONS ? nextSlot(now()) : nextSlot(now(), COURSE.schedule.final_after_days);
    await run(env, 'UPDATE orders SET next_step = ?, next_at = ? WHERE ref = ?', nextStep, nextAt, o.ref);
    await logEvent(env, o.ref, 'lesson', `lesson ${step} sent`);
    // у день лекції 3 о 21:00 — пропозиція консультації з промокодом, у день лекції 5 о 21:00 — нагадування (див. runOffers)
    if (CONSULT?.enabled && step === CONSULT.offer_after_lesson) await run(env, 'UPDATE orders SET offer_at = ? WHERE ref = ?', eveningSlot(now()), o.ref);
    if (CONSULT?.enabled && step === CONSULT.remind_after_lesson) await run(env, 'UPDATE orders SET remind_at = ? WHERE ref = ?', eveningSlot(now()), o.ref);
  } else {
    const r = await say(env, o.chat_id, await finalText(env, o.chat_id));
    if (!r.ok) return deliveryFailed(env, o, r.description);
    await run(env, 'UPDATE orders SET next_at = NULL, done_at = ? WHERE ref = ?', now(), o.ref);
    await logEvent(env, o.ref, 'done', 'final message sent');
  }
  return true;
}

// фінальне повідомлення: запрошення на консультацію — лише тим, хто її ще не оплатив
async function finalText(env, chat_id) {
  const T = COURSE.texts;
  return T.final + (T.final_consult && !(chat_id && await consultBought(env, chat_id)) ? T.final_consult : '');
}

async function deliveryFailed(env, o, error) {
  const blocked = /blocked|deactivated|chat not found/i.test(error || '');
  if (blocked) await run(env, 'UPDATE orders SET paused = 1 WHERE ref = ?', o.ref);
  else await run(env, 'UPDATE orders SET next_at = ? WHERE ref = ?', now() + 30 * 60 * 1000, o.ref); // повтор через 30 хв
  await logEvent(env, o.ref, 'error', error);
  await notifyAdmins(env, `❗ Не вдалося надіслати учасниці ${o.tg_name || o.email || o.ref}: ${error}${blocked ? '\nСхоже, вона заблокувала бота. Розсилку поставлено на паузу.' : '\nСпробую ще раз за 30 хвилин.'}`);
  return false;
}

async function runSchedule(env) {
  await db(env);
  await setMeta(env, 'cron_last', now());
  const due = await all(env, `SELECT * FROM orders WHERE next_at IS NOT NULL AND next_at <= ? AND paused = 0 AND done_at IS NULL
    AND chat_id IS NOT NULL AND status IN ('paid', 'manual') AND ${COURSE_ONLY} ORDER BY next_at LIMIT 40`, now());
  let sent = 0;
  if (due.length) {
    const files = await lessonFiles(env);
    for (const o of due) if (await deliverStep(env, o, files)) sent++;
  }
  sent += await runOffers(env).catch(async (e) => { await logEvent(env, null, 'promo', `runOffers error ${e.message}`); return 0; });
  return sent;
}

// ───────────────────────── бот ─────────────────────────

async function handleUpdate(env, u) {
  await db(env);
  const msg = u.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const chat = msg.chat.id;
  const from = msg.from || {};
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || 'друже';
  const text = (msg.text || '').trim();
  const isAdmin = !!(await one(env, 'SELECT 1 AS x FROM admins WHERE chat_id = ?', chat));

  // підключення адміністратора: /admin КОД
  if (text.startsWith('/admin')) {
    const code = text.split(/\s+/)[1] || '';
    if (env.ADMIN_CODE && safeEqual(code, env.ADMIN_CODE)) {
      await run(env, 'INSERT OR REPLACE INTO admins (chat_id, name, added_at) VALUES (?, ?, ?)', chat, name, now());
      await say(env, chat, `✅ ${name}, вас додано як адміністратора.\n\nВи отримуватимете сповіщення про оплати й повідомлення від учасниць, а також коди входу в адмінку.\n\nЯк привʼязати відео: надішліть сюди відео з підписом Вступ (приходить одразу після привітання), L1 (для лекції 1), L2 … L${LESSONS}. Файл-додаток (PDF) — з підписом L1 файл.\n\nКоманди:\n/lessons — стан відео\n/preview 0 — надіслати собі вітальні повідомлення з вступним відео\n/preview 1 — надіслати собі лекцію 1\n/promo — пропозиція консультації з тестовим промокодом (як після лекції 3)\n/promo 2 — нагадування (як після лекції 5)\n/promo 3 — повідомлення після оплати\n/visits — відвідування лендингу з Facebook/Instagram за 7 днів`);
    } else {
      await say(env, chat, 'Невірний код.');
    }
    return;
  }

  if (isAdmin) {
    // привʼязка відео / файлів: підпис L1 … L5 (+ «файл»)
    const cap = (msg.caption || '').trim();
    // «Вступ» (або L0) — вступне відео, приходить одразу після привітання
    const mm = cap.match(/^(?:L(\d+)|(вступ|відеознайомство|intro))\s*(файл|file|doc)?/i);
    if (mm && (msg.video || msg.document || msg.animation)) {
      const n = mm[2] ? 0 : +mm[1];
      if (n < 0 || n > LESSONS) { await say(env, chat, `Номер лекції має бути від 1 до ${LESSONS} (або підпис «Вступ»).`); return; }
      const label = n === 0 ? 'вступу' : `лекції ${n}`;
      const isAttachment = !!mm[3];
      if (isAttachment) {
        if (!msg.document) { await say(env, chat, 'Для підпису «файл» надішліть документ (PDF тощо).'); return; }
        await run(env, `INSERT INTO lessons (n, doc_id, doc_name, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(n) DO UPDATE SET doc_id = excluded.doc_id, doc_name = excluded.doc_name, updated_at = excluded.updated_at`, n, msg.document.file_id, msg.document.file_name || 'файл', now());
        await say(env, chat, `📎 Файл «${msg.document.file_name || 'файл'}» привʼязано до ${label}.`);
      } else {
        const v = msg.video || msg.animation;
        const fileId = v ? v.file_id : msg.document.file_id;
        const type = v ? 'video' : 'document';
        await run(env, `INSERT INTO lessons (n, file_id, file_type, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(n) DO UPDATE SET file_id = excluded.file_id, file_type = excluded.file_type, updated_at = excluded.updated_at`, n, fileId, type, now());
        const dur = v && v.duration ? ` (${Math.round(v.duration / 60)} хв)` : '';
        await say(env, chat, n === 0
          ? `🎬 Відеознайомство${dur} привʼязано. Воно надходитиме одразу після привітання.`
          : `🎬 Відео${dur} привʼязано до лекції ${n}: ${COURSE.lessons[n - 1].title}`);
      }
      await logEvent(env, null, 'lesson-file', `${n === 0 ? 'intro' : 'L' + n} ${isAttachment ? 'doc' : 'video'} by ${name}`);
      return;
    }
    if (text === '/visits') {
      await say(env, chat, visitsText(await visitStats(env, 7)), { parse_mode: 'HTML' });
      return;
    }
    if (text === '/lessons') {
      const f = await lessonFiles(env);
      const lines = [`${f[0]?.file_id ? '✅' : '❌'} ${COURSE.intro.title} (одразу після привітання)${f[0]?.doc_id ? ' 📎' : ''}`,
        ...COURSE.lessons.map((L, i) => `${f[i + 1]?.file_id ? '✅' : '❌'} L${i + 1} ${L.title}${f[i + 1]?.doc_id ? ' 📎' : ''}`)];
      await say(env, chat, lines.join('\n'));
      return;
    }
    const pm = text.match(/^\/promo(?:\s+(\d))?$/);
    if (pm) {
      // перегляд повідомлень про консультацію собі (тестовий промокод, у звіти не потрапляє):
      // /promo — пропозиція після лекції 3, /promo 2 — нагадування після лекції 5, /promo 3 — повідомлення після оплати
      const me = { ref: null, chat_id: chat, tg_name: name, tg_username: from.username, test: 1 };
      if (pm[1] === '3') await say(env, chat, CONSULT.texts.paid_promo);
      else if (pm[1] === '2') await sendPromoOffer(env, me, { remind: true, promo: await issuePromo(env, { chat_id: chat, name, username: from.username, test: 1 }) });
      else await sendPromoOffer(env, me);
      return;
    }
    const pv = text.match(/^\/preview\s+(\d+)/);
    if (pv) {
      const n = +pv[1];
      if (n === 0) await sendOnboarding(env, chat, await lessonFiles(env));
      else if (n >= 1 && n <= LESSONS) await sendLesson(env, chat, n, await lessonFiles(env));
      else if (n === LESSONS + 1) await say(env, chat, await finalText(env, null));
      else await say(env, chat, `Вкажіть номер від 0 до ${LESSONS + 1} (0 — вітальні повідомлення з вступом, ${LESSONS + 1} — фінальне повідомлення).`);
      return;
    }
    // відповідь адміністратора на переслане повідомлення учасниці
    if (msg.reply_to_message) {
      const link = await one(env, 'SELECT user_chat FROM fwd WHERE admin_chat = ? AND admin_msg = ?', chat, msg.reply_to_message.message_id);
      if (link) {
        const r = msg.text ? await say(env, link.user_chat, msg.text)
          : await tg(env, 'copyMessage', { chat_id: link.user_chat, from_chat_id: chat, message_id: msg.message_id });
        await say(env, chat, r.ok ? '✉️ Відповідь надіслано.' : `Не вдалося надіслати: ${r.description}`);
        return;
      }
    }
  }

  // /start з токеном покупки
  if (text.startsWith('/start')) {
    const token = text.split(/\s+/)[1];
    if (token && token.startsWith('c_')) { await consultStart(env, chat, from, name, token.slice(2)); return; }
    if (!token) {
      const mine = await one(env, `SELECT * FROM orders WHERE chat_id = ? AND ${COURSE_ONLY} ORDER BY created_at DESC LIMIT 1`, chat);
      if (mine && mine.done_at) await say(env, chat, COURSE.texts.course_done);
      else if (mine) await say(env, chat, fill(COURSE.texts.already_active, { next: fmtKyiv(mine.next_at) }));
      else await say(env, chat, fill(COURSE.texts.no_token, { site: siteUrl(env) + COURSE.landing }));
      return;
    }
    const o = await one(env, `SELECT * FROM orders WHERE token = ? AND status IN ('paid', 'manual') AND ${COURSE_ONLY}`, token);
    if (!o) { await say(env, chat, COURSE.texts.bad_token); await logEvent(env, null, 'start', `bad token from ${chat}`); return; }
    if (o.chat_id && o.chat_id !== chat) { await say(env, chat, COURSE.texts.token_used); await logEvent(env, o.ref, 'start', `token reuse attempt from ${chat}`); return; }
    if (o.activated_at) {
      await say(env, chat, o.done_at ? COURSE.texts.course_done : fill(COURSE.texts.already_active, { next: fmtKyiv(o.next_at) }));
      return;
    }
    const first = nextSlot(now());
    await run(env, 'UPDATE orders SET chat_id = ?, tg_username = ?, tg_name = ?, activated_at = ?, next_step = 1, next_at = ?, paused = 0 WHERE ref = ?',
      chat, from.username || null, name, now(), first, o.ref);
    await sendOnboarding(env, chat, await lessonFiles(env));
    await logEvent(env, o.ref, 'activated', `chat ${chat}`);
    await notifyAdmins(env, `🌱 ${name}${from.username ? ' (@' + from.username + ')' : ''} запустила бота. Перша лекція: ${fmtKyiv(first)}.`);
    return;
  }

  if (text === '/help') { await say(env, chat, fill(COURSE.texts.help, { time: timeLabel() })); return; }
  if (isAdmin) { await say(env, chat, 'Команди адміністратора: /lessons, /preview N, /promo, /promo 2, /promo 3, /visits (відвідування лендингу з реклами). Щоб привʼязати відео, надішліть його з підписом Вступ або L1…L5.'); return; }

  // будь-яке інше повідомлення учасниці → адміністраторам
  const o = await one(env, 'SELECT * FROM orders WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1', chat);
  const who = `${name}${from.username ? ' (@' + from.username + ')' : ''}${o ? `, ${o.email || o.ref}, урок ${Math.min((o.next_step || 1) - 1, LESSONS)}/${LESSONS}` : ', без покупки'}`;
  const admins = await all(env, 'SELECT chat_id FROM admins');
  for (const a of admins) {
    const h = await say(env, a.chat_id, `💬 Повідомлення від ${who}.\nЩоб відповісти, зробіть «Відповісти» на повідомленні нижче.`);
    const c = await tg(env, 'copyMessage', { chat_id: a.chat_id, from_chat_id: chat, message_id: msg.message_id });
    for (const r of [h, c]) {
      const mid = r?.result?.message_id;
      if (r.ok && mid) await run(env, 'INSERT OR REPLACE INTO fwd (admin_chat, admin_msg, user_chat, at) VALUES (?, ?, ?, ?)', a.chat_id, mid, chat, now());
    }
  }
  await say(env, chat, COURSE.texts.message_received);
}

async function setupBot(env, origin) {
  const url = `${origin}/api/tg`;
  const a = await tg(env, 'setWebhook', { url, secret_token: await webhookSecret(env), allowed_updates: ['message'], drop_pending_updates: false });
  const b = await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Почати / мій курс' }, { command: 'help', description: 'Допомога' }] });
  const me = await tg(env, 'getMe', {});
  return { webhook: a.ok ? 'ok' : a.description, commands: b.ok ? 'ok' : b.description, bot: me.ok ? '@' + me.result.username : me.description };
}

// ───────────────────────── адмінка ─────────────────────────

const SESSION_DAYS = 14;

async function makeSession(env) {
  const exp = now() + SESSION_DAYS * 864e5;
  return `${exp}.${await hmacSha256(env.APP_SECRET, `adm.${exp}`)}`;
}

async function isAuthed(env, request) {
  if (!env.APP_SECRET) return false;
  const c = (request.headers.get('cookie') || '').match(/(?:^|;\s*)nk_adm=([^;]+)/);
  if (!c) return false;
  const [exp, sig] = c[1].split('.');
  if (!exp || +exp < now()) return false;
  return safeEqual(sig, await hmacSha256(env.APP_SECRET, `adm.${exp}`));
}

async function adminApi(env, request, path) {
  await db(env);
  const method = request.method;

  if (path === 'login/request' && method === 'POST') {
    const last = +(await getMeta(env, 'login_sent') || 0);
    if (now() - last < 60_000) return json({ ok: false, error: 'Код уже надіслано. Зачекайте хвилину.' }, 429);
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    await setMeta(env, 'login_code', JSON.stringify({ hash: await hmacSha256(env.APP_SECRET, code), exp: now() + 10 * 60_000, tries: 0 }));
    await setMeta(env, 'login_sent', now());
    const n = await notifyAdmins(env, `🔐 Код входу в адмінку: ${code}\nДіє 10 хвилин. Якщо ви не входили — просто ігноруйте.`);
    if (!n) return json({ ok: false, error: 'Немає жодного адміністратора в боті. Спершу надішліть боту /admin КОД.' }, 400);
    return json({ ok: true });
  }

  if (path === 'login' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const st = JSON.parse((await getMeta(env, 'login_code')) || 'null');
    if (!st || st.exp < now() || st.tries >= 5) return json({ ok: false, error: 'Код недійсний або застарів. Запросіть новий.' }, 401);
    st.tries++;
    await setMeta(env, 'login_code', JSON.stringify(st));
    if (!safeEqual(st.hash, await hmacSha256(env.APP_SECRET, String(body.code || '').trim()))) return json({ ok: false, error: 'Невірний код.' }, 401);
    await setMeta(env, 'login_code', 'null');
    return json({ ok: true }, 200, { 'set-cookie': `nk_adm=${await makeSession(env)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}` });
  }

  if (!(await isAuthed(env, request))) return json({ ok: false, error: 'auth' }, 401);
  if (method === 'POST' && !(request.headers.get('content-type') || '').includes('application/json')) return json({ error: 'bad content type' }, 415);

  if (path === 'logout') return json({ ok: true }, 200, { 'set-cookie': 'nk_adm=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });

  if (path === 'summary') {
    const paid = `status IN ('paid','manual') AND test = 0 AND ${COURSE_ONLY}`;
    const s = await one(env, `SELECT
      COUNT(*) FILTER (WHERE ${paid}) AS buyers,
      COUNT(*) FILTER (WHERE status = 'paid' AND test = 0 AND ${COURSE_ONLY} AND currency = 'UAH') AS uah_n,
      COALESCE(SUM(amount) FILTER (WHERE status = 'paid' AND test = 0 AND ${COURSE_ONLY} AND currency = 'UAH'), 0) AS uah_sum,
      COUNT(*) FILTER (WHERE status = 'paid' AND test = 0 AND currency = 'EUR') AS eur_n,
      COALESCE(SUM(amount) FILTER (WHERE status = 'paid' AND test = 0 AND currency = 'EUR'), 0) AS eur_sum,
      COUNT(*) FILTER (WHERE ${paid} AND activated_at IS NULL) AS not_started,
      COUNT(*) FILTER (WHERE ${paid} AND activated_at IS NOT NULL AND done_at IS NULL AND paused = 0) AS in_progress,
      COUNT(*) FILTER (WHERE ${paid} AND done_at IS NOT NULL) AS finished,
      COUNT(*) FILTER (WHERE ${paid} AND paused = 1) AS paused,
      COUNT(*) FILTER (WHERE status = 'refunded' AND ${COURSE_ONLY}) AS refunded,
      COUNT(*) FILTER (WHERE status IN ('created','declined') AND test = 0 AND ${COURSE_ONLY}) AS abandoned,
      COUNT(*) FILTER (WHERE status = 'paid' AND test = 0 AND kind = 'consult') AS consult_n,
      COALESCE(SUM(amount) FILTER (WHERE status = 'paid' AND test = 0 AND kind = 'consult'), 0) AS consult_uah,
      COUNT(*) FILTER (WHERE ${paid} AND paid_at >= ?) AS week
      FROM orders`, now() - 7 * 864e5);
    const days = await all(env, `SELECT strftime('%Y-%m-%d', paid_at / 1000, 'unixepoch') AS day, COUNT(*) AS n,
      SUM(CASE WHEN currency = 'UAH' THEN amount ELSE 0 END) AS uah, SUM(CASE WHEN currency = 'EUR' THEN amount ELSE 0 END) AS eur
      FROM orders WHERE status = 'paid' AND test = 0 AND ${COURSE_ONLY} AND paid_at >= ? GROUP BY day ORDER BY day DESC`, now() - 30 * 864e5);
    const files = await lessonFiles(env);
    const lessons = [{ title: COURSE.intro.title + ' (одразу після привітання)' }, ...COURSE.lessons].map((L, n) => ({ n, title: L.title, video: !!files[n]?.file_id, doc: files[n]?.doc_name || null, updated: files[n]?.updated_at || null }));
    const admins = await all(env, 'SELECT name, added_at FROM admins');
    const cron = +(await getMeta(env, 'cron_last') || 0);
    const visits = await visitStats(env, 14);
    return json({ stats: s, days, visits, lessons, admins, cron, pay: payMethods(env), email: !!env.RESEND_API_KEY, bot: botUser(env), prices: COURSE.prices, schedule: COURSE.schedule });
  }

  if (path === 'orders') {
    const url = new URL(request.url);
    const showTest = url.searchParams.get('test') === '1';
    const rows = await all(env, `SELECT * FROM orders WHERE status != 'created' ${showTest ? '' : 'AND test = 0'} ORDER BY COALESCE(paid_at, created_at) DESC LIMIT 500`);
    const promos = Object.fromEntries((await all(env, 'SELECT ref, code, expires_at, used_at FROM promos WHERE ref IS NOT NULL')).map((p) => [p.ref, p]));
    return json({ orders: rows.map((o) => ({ ...o, link: ['paid', 'manual'].includes(o.status) && o.kind !== 'consult' ? botLink(env, o.token) : null, token: undefined, next_label: fmtKyiv(o.next_at),
      promo_info: promos[o.ref] ? { code: promos[o.ref].code, until: fmtUntil(promos[o.ref].expires_at), used: !!promos[o.ref].used_at } : null,
      plan_title: o.kind === 'consult' ? planTitle(o) : null })) });
  }

  if (path === 'log') {
    const ref = new URL(request.url).searchParams.get('ref');
    return json({ log: ref ? await all(env, 'SELECT * FROM log WHERE ref = ? ORDER BY id DESC LIMIT 100', ref) : await all(env, 'SELECT * FROM log ORDER BY id DESC LIMIT 100') });
  }

  if (path === 'manual' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const ref = `NK-MAN-${Date.now().toString(36)}-${randomToken(4)}`;
    const token = randomToken(24);
    const amount = b.amount ? Number(b.amount) : null;
    await run(env, `INSERT INTO orders (ref, token, method, amount, currency, status, test, created_at, paid_at, name, email, phone, note)
      VALUES (?, ?, 'manual', ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?)`,
    ref, token, amount, b.currency || null, b.test ? 1 : 0, now(), now(), b.name || null, b.email || null, b.phone || null, b.note || null);
    await logEvent(env, ref, 'manual', 'added from admin');
    return json({ ok: true, ref, link: botLink(env, token) });
  }

  if (path === 'action' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const o = await one(env, 'SELECT * FROM orders WHERE ref = ?', b.ref);
    if (!o) return json({ ok: false, error: 'Замовлення не знайдено' }, 404);
    const a = b.action;
    if (a === 'note') { await run(env, 'UPDATE orders SET note = ? WHERE ref = ?', String(b.note || '').slice(0, 1000), o.ref); return json({ ok: true }); }
    if (a === 'pause') { await run(env, 'UPDATE orders SET paused = 1 WHERE ref = ?', o.ref); await logEvent(env, o.ref, 'admin', 'paused'); return json({ ok: true }); }
    if (a === 'resume') {
      // найближчий слот 11:00 (сьогодні, якщо ще не минув, інакше завтра), але не раніше запланованого
      const today = nextSlot(now(), 0);
      const slot = today > now() ? today : nextSlot(now());
      const next = o.done_at || !o.activated_at ? null : Math.max(o.next_at || 0, slot);
      await run(env, 'UPDATE orders SET paused = 0, next_at = ? WHERE ref = ?', next, o.ref);
      await logEvent(env, o.ref, 'admin', 'resumed'); return json({ ok: true });
    }
    if (a === 'new_link') {
      const token = randomToken(24);
      await run(env, 'UPDATE orders SET token = ?, chat_id = NULL, activated_at = NULL WHERE ref = ?', token, o.ref);
      await logEvent(env, o.ref, 'admin', 'new link issued');
      return json({ ok: true, link: botLink(env, token) });
    }
    if (a === 'send_next') {
      if (!o.chat_id) return json({ ok: false, error: 'Учасниця ще не запустила бота' }, 400);
      if (o.done_at) return json({ ok: false, error: 'Курс уже завершено' }, 400);
      const ok = await deliverStep(env, o, await lessonFiles(env));
      return json({ ok });
    }
    if (a === 'send_lesson') {
      if (!o.chat_id) return json({ ok: false, error: 'Учасниця ще не запустила бота' }, 400);
      const n = +b.n;
      if (!(n >= 1 && n <= LESSONS)) return json({ ok: false, error: 'Невірний номер лекції' }, 400);
      const r = await sendLesson(env, o.chat_id, n, await lessonFiles(env));
      await logEvent(env, o.ref, 'admin', `lesson ${n} re-sent: ${r.ok ? 'ok' : r.error}`);
      return json({ ok: r.ok, error: r.error });
    }
    if (a === 'message') {
      if (!o.chat_id) return json({ ok: false, error: 'Учасниця ще не запустила бота' }, 400);
      const r = await say(env, o.chat_id, String(b.text || '').slice(0, 4000));
      await logEvent(env, o.ref, 'admin', `message: ${r.ok ? 'ok' : r.description}`);
      return json({ ok: !!r.ok, error: r.description });
    }
    if (a === 'send_promo') {
      if (!o.chat_id) return json({ ok: false, error: 'Учасниця ще не запустила бота' }, 400);
      const r = await sendPromoOffer(env, o);
      return json({ ok: r.ok, error: r.error, code: r.code });
    }
    if (a === 'resend_email') {
      const ok = await sendAccessEmail(env, o).catch(() => false);
      return json({ ok, error: ok ? null : 'Лист не надіслано (немає email або не налаштовано пошту)' });
    }
    return json({ ok: false, error: 'Невідома дія' }, 400);
  }

  if (path === 'setup-bot' && method === 'POST') return json(await setupBot(env, new URL(request.url).origin));

  if (path === 'export.csv') {
    const rows = await all(env, "SELECT * FROM orders WHERE status != 'created' ORDER BY created_at DESC");
    const cols = ['ref', 'status', 'test', 'method', 'amount', 'currency', 'created_at', 'paid_at', 'name', 'email', 'phone', 'tg_name', 'tg_username', 'activated_at', 'next_step', 'done_at', 'paused', 'note', 'source'];
    const iso = (v) => (v ? new Date(v).toISOString() : '');
    const cell = (k, v) => `"${String(['created_at', 'paid_at', 'activated_at', 'done_at'].includes(k) ? iso(v) : v ?? '').replace(/"/g, '""')}"`;
    const csv = '﻿' + [cols.join(','), ...rows.map((r) => cols.map((k) => cell(k, r[k])).join(','))].join('\n');
    return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="uchasnytsi.csv"' } });
  }

  return json({ error: 'not found' }, 404);
}

// ───────────────────────── маленькі сторінки ─────────────────────────

function page(title, body) {
  return `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><link rel="icon" href="/favicon.svg"><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#2B2D20;color:#F4EFE7;font:16px/1.6 Montserrat,system-ui,sans-serif;padding:24px;box-sizing:border-box}
main{max-width:520px;text-align:center}h1{font-size:1.4rem}.btn{display:inline-block;margin-top:16px;background:#F4EFE7;color:#1B1C14;border:0;border-radius:999px;padding:14px 28px;font:700 .9rem Montserrat,system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;text-decoration:none;cursor:pointer}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

// ───────────────────────── лічильник відвідувань лендингу ─────────────────────────
// Сторінка /perezavantazhennya/ надсилає короткий сигнал (navigator.sendBeacon) на /api/hit.
// Зберігається лише: день (за Києвом), джерело (meta = Facebook/Instagram, other), застосунок (ig, fb, web) і подія.
// Ні IP, ні User-Agent, ні ідентифікаторів не зберігаємо — лише лічильник n. Візити адміністраторів (з входом в адмінку) не рахуються.
const HIT_EVENTS = ['open', 'banner', 'yes', 'no', 'mid', 'price', 'buy'];
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|facebot|meta-externalagent|headless|lighthouse|inspectiontool|preview/i;
const kyivDay = (ms) => { const p = zoneParts(ms); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };

async function handleHit(env, request) {
  const done = () => new Response(null, { status: 204 });
  if (request.method !== 'POST') return done();
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return done();
  if (BOT_UA.test(request.headers.get('user-agent') || '')) return done();
  const b = await request.text().then((t) => JSON.parse(t.slice(0, 300))).catch(() => null);
  if (!b || !HIT_EVENTS.includes(b.ev)) return done();
  const src = b.src === 'meta' ? 'meta' : 'other';
  const app = ['ig', 'fb'].includes(b.app) ? b.app : 'web';
  if (await isAuthed(env, request)) return done();
  await db(env);
  await run(env, 'INSERT INTO hits (day, src, app, ev, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT (day, src, app, ev) DO UPDATE SET n = n + 1', kyivDay(now()), src, app, b.ev);
  return done();
}

// зведення за останні days днів: по днях, для Facebook/Instagram і для інших джерел, + оплати з реклами (orders.source = meta-…)
async function visitStats(env, days = 14) {
  const from = kyivDay(now() - (days - 1) * 864e5);
  const rows = await all(env, 'SELECT day, src, app, ev, n FROM hits WHERE day >= ?', from);
  const orders = await all(env, `SELECT created_at, status FROM orders WHERE source LIKE 'meta%' AND test = 0 AND ${COURSE_ONLY} AND created_at >= ?`, now() - (days + 1) * 864e5);
  const byDay = {};
  const d0 = () => ({ open: 0, ig: 0, fb: 0, web: 0, banner: 0, yes: 0, no: 0, mid: 0, price: 0, buy: 0, started: 0, paid: 0, other_open: 0 });
  for (const r of rows) {
    if (r.day < from) continue;
    const d = byDay[r.day] ||= d0();
    if (r.src === 'meta') { d[r.ev] += r.n; if (r.ev === 'open') d[r.app] += r.n; }
    else if (r.ev === 'open') d.other_open += r.n;
  }
  for (const o of orders) {
    const day = kyivDay(o.created_at);
    if (day < from) continue;
    const d = byDay[day] ||= d0();
    d.started++;
    if (['paid', 'manual'].includes(o.status)) d.paid++;
  }
  const list = Object.entries(byDay).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([day, v]) => ({ day, ...v }));
  const total = list.reduce((t, d) => { for (const k in t) t[k] += d[k]; return t; }, d0());
  return { days: list, total };
}

function visitsText(v) {
  const t = v.total;
  const pct = (a, b) => (b ? ` (${Math.round((a / b) * 100)}%)` : '');
  const line = (d) => `${d.day.slice(8)}.${d.day.slice(5, 7)}: відкрили ${d.open} · банер ${d.banner} → прийняли ${d.yes}, відхилили ${d.no} · до програми ${d.mid} · до ціни ${d.price} · «Купити» ${d.buy} · оплат ${d.paid}`;
  return `📊 <b>Лендинг курсу: відвідування з Facebook/Instagram</b> (останні 7 днів)\n\n`
    + (v.days.length ? v.days.map(line).join('\n') : 'Поки немає даних.')
    + `\n\n<b>Разом:</b> відкрили ${t.open} (Instagram ${t.ig}, Facebook ${t.fb}, браузер ${t.web})`
    + `\nБанер cookie побачили ${t.banner}: прийняли ${t.yes}${pct(t.yes, t.banner)}, відхилили ${t.no}${pct(t.no, t.banner)}, проігнорували ${Math.max(0, t.banner - t.yes - t.no)}`
    + `\nДогорнули до програми курсу: ${t.mid}${pct(t.mid, t.open)} · до блоку з ціною: ${t.price}${pct(t.price, t.open)}`
    + `\nНатиснули «Купити курс»: ${t.buy} · почали оплату: ${t.started} · оплатили: ${t.paid}`
    + `\nЗ інших джерел відкрили: ${t.other_open}`;
}

// ───────────────────────── маршрутизація ─────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    try {
      if (p === '/api/pay-methods') return json(payMethods(env));
      if (p === '/api/hit') return handleHit(env, request);

      // сторінка консультації: перевірка промокоду + ціни в гривнях за курсом
      if (p === '/api/promo') {
        await db(env);
        const info = await consultInfo(env);
        const code = url.searchParams.get('code');
        if (!code) return json({ ok: false, reason: 'empty', ...info });
        const c = await checkPromo(env, code);
        return json({ ok: c.ok, reason: c.reason || null, until: c.promo ? fmtUntil(c.promo.expires_at) : null, ...info });
      }
      if (p === '/pay/consult' || p === '/pay/consult/') return startConsultPayment(env, url);
      if (p === '/api/consult/contact' && request.method === 'POST') return consultContact(env, request);
      // перші промокоди розсилались із посиланням /promo/ — переадресація на нову сторінку
      if (p === '/promo' || p.startsWith('/promo/')) return Response.redirect(`${url.origin}${CONSULT.page}${p.endsWith('dyakuyu.html') ? 'dyakuyu.html' : ''}${url.search}`, 301);

      const pay = p.match(/^\/pay\/(uah|eur)\/?$/);
      if (pay) return startPayment(env, pay[1], url);

      if (p === '/pay/return') {
        let ref = url.searchParams.get('ref') || '';
        if (!ref && request.method === 'POST') { const f = await request.formData().catch(() => null); ref = f?.get('orderReference') || ''; }
        if (ref.startsWith('NK-CLI-')) return Response.redirect(`${url.origin}${CONSULT.plans.client?.page || '/forclients/'}dyakuyu.html?ref=${encodeURIComponent(ref)}`, 303);
        if (ref.startsWith('NK-CON-')) return Response.redirect(`${url.origin}${CONSULT.page}dyakuyu.html?ref=${encodeURIComponent(ref)}`, 303);
        return Response.redirect(`${url.origin}/perezavantazhennya/dyakuyu.html?ref=${encodeURIComponent(ref)}`, 303);
      }

      if (p === '/api/wfp' && request.method === 'POST') return wfpCallback(env, request);

      if (p === '/api/order') {
        await db(env);
        const o = await one(env, 'SELECT * FROM orders WHERE ref = ?', url.searchParams.get('ref') || '');
        if (!o) return json({ status: 'unknown' }, 404);
        if (o.kind === 'consult') {
          const paidOk = o.status === 'paid';
          const contactsDone = !!o.promo || !!o.email;
          return json({ status: o.status, test: !!o.test, kind: 'consult', plan: planTitle(o), eur: o.eur, uah: o.amount, promo: !!o.promo,
            need_contacts: paidOk && !contactsDone, telegram_sent: paidOk && !!o.promo && !!o.chat_id,
            bot: paidOk && contactsDone ? consultBotLink(env, o) : null, calendar: !!CONSULT.calendar_url });
        }
        const ok = ['paid', 'manual'].includes(o.status);
        return json({ status: o.status, test: !!o.test, bot: ok ? botLink(env, o.token) : null });
      }

      // QR-код із посиланням на бота (для сторінки «Дякуємо»: оплатили з компʼютера — сканують телефоном)
      if (p === '/api/qr') {
        await db(env);
        const o = await one(env, `SELECT token FROM orders WHERE ref = ? AND status IN ('paid', 'manual') AND ${COURSE_ONLY}`, url.searchParams.get('ref') || '');
        if (!o) return new Response('not found', { status: 404 });
        return new Response(qrSvg(botLink(env, o.token)), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=3600' } });
      }

      if (p === '/api/tg' && request.method === 'POST') {
        if (!safeEqual(request.headers.get('x-telegram-bot-api-secret-token'), await webhookSecret(env))) return new Response('forbidden', { status: 403 });
        const update = await request.json().catch(() => null);
        if (update) ctx.waitUntil(handleUpdate(env, update).catch((e) => logEvent(env, null, 'bot-error', e.stack || e.message)));
        return new Response('ok');
      }

      if (p === '/api/setup') {
        if (!env.ADMIN_CODE || !safeEqual(url.searchParams.get('code'), env.ADMIN_CODE)) return html(page('Немає доступу', '<p>Невірний код.</p>'), 403);
        await db(env);
        const r = await setupBot(env, url.origin);
        return html(page('Підключення бота', `<p>Webhook: <b>${esc(r.webhook)}</b><br>Команди: <b>${esc(r.commands)}</b><br>Бот: <b>${esc(r.bot)}</b></p>
          <p>Тепер відкрийте бота в Telegram і надішліть йому:<br><code>/admin ВАШ_КОД</code></p><a class="btn" href="/admin">Відкрити адмінку</a>`));
      }

      if (p === '/admin' || p === '/admin/') return html(ADMIN_HTML, 200, { 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
      if (p.startsWith('/api/admin/')) return adminApi(env, request, p.slice('/api/admin/'.length));

      if (p.startsWith('/api/') || p.startsWith('/pay/')) return json({ error: 'not found' }, 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e);
      return json({ error: 'server error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSchedule(env).catch((e) => console.error(e)));
  },
};

// для тестів
export { visitStats, handleHit, nextSlot, zoneParts, handleUpdate, runSchedule, wfpCallback, checkPromo, issuePromo, startConsultPayment, promoExpiry, eveningSlot, fmtUntil, deliverStep, consultPaid };
