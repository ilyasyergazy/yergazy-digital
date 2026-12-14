import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

const SITE = process.env.NEXT_PUBLIC_SITE_URL || 'https://yergazy.digital';

type Lead = {
  form?: string;
  name?: string;
  phone?: string;
  needs?: string[];
  company?: string; // honeypot
  t?: number; // ms the visitor spent on the page before sending
  utm?: Record<string, string>;
  referrer?: string;
  page?: string;
};

const FORMS: Record<string, string> = {
  task: 'обсудить задачу',
  final: 'форма внизу страницы',
  checklist: 'чек-лист · 10 бесплатных способов',
  quiz: 'квиз · прогноз заявок (статья для клиник)',
};

const clean = (v: unknown, max = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function source(utm: Record<string, string>, referrer: string) {
  if (utm.utm_source) return [utm.utm_source, utm.utm_medium, utm.utm_campaign].filter(Boolean).join(' · ');
  if (!referrer) return 'прямой заход';
  try {
    const h = new URL(referrer).hostname.replace(/^www\./, '');
    if (h.includes('google')) return 'google · поиск';
    if (h.includes('yandex')) return 'яндекс · поиск';
    if (h.includes('instagram')) return 'instagram';
    if (h.includes('facebook')) return 'facebook';
    if (h.includes('tiktok')) return 'tiktok';
    return h;
  } catch {
    return 'прямой заход';
  }
}

/* ---------- repeat & bot guard ----------
 * same phone within REPEAT_DAYS → no new notification, the site says «вы уже оставляли заявку».
 * memory is Upstash Redis (Vercel Marketplace, free tier) when its env vars are set –
 * it survives restarts and works across devices. without it we fall back to the
 * instance memory (works for hours, not days) plus the visitor's own browser.
 */
const REPEAT_DAYS = 30;
const MIN_FILL_MS = 2500; // a human can't open the page and send a form faster
const IP_LIMIT = 5; // leads per IP …
const IP_WINDOW = 60 * 60; // … per hour (seconds)

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const mem = new Map<string, { n: number; until: number }>();

async function kv(cmd: (string | number)[]): Promise<unknown> {
  const r = await fetch(KV_URL!, {
    method: 'POST',
    headers: { authorization: `Bearer ${KV_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
    cache: 'no-store',
  });
  if (!r.ok) throw new Error('kv ' + r.status);
  return ((await r.json()) as { result: unknown }).result;
}

/** true if the key was free (first time), false if it was already taken */
async function claim(key: string, ttl: number): Promise<boolean> {
  if (KV_URL && KV_TOKEN) {
    try { return (await kv(['SET', key, Date.now(), 'NX', 'EX', ttl])) === 'OK'; } catch (e) { console.error('kv failed', e); }
  }
  const now = Date.now();
  const hit = mem.get(key);
  if (hit && hit.until > now) return false;
  mem.set(key, { n: 1, until: now + ttl * 1000 });
  return true;
}
async function release(key: string) {
  mem.delete(key);
  if (KV_URL && KV_TOKEN) await kv(['DEL', key]).catch(() => {});
}
/** counts hits per window, returns the count after this hit */
async function bump(key: string, ttl: number): Promise<number> {
  if (KV_URL && KV_TOKEN) {
    try {
      const n = Number(await kv(['INCR', key]));
      if (n === 1) await kv(['EXPIRE', key, ttl]);
      return n;
    } catch (e) { console.error('kv failed', e); }
  }
  const now = Date.now();
  const hit = mem.get(key);
  if (!hit || hit.until <= now) { mem.set(key, { n: 1, until: now + ttl * 1000 }); return 1; }
  hit.n += 1;
  return hit.n;
}

/** Kazakhstan numbers are +7 6xx / +7 7xx; Russia is +7 3xx/4xx/8xx/9xx */
const isKz = (d: string) => d.length === 11 && d[0] === '7' && (d[1] === '7' || d[1] === '6');

export async function POST(req: Request) {
  let body: Lead;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  // bots fill the hidden field or send instantly – pretend success, notify nobody
  if (body.company) return NextResponse.json({ ok: true });
  if (typeof body.t === 'number' && body.t < MIN_FILL_MS) return NextResponse.json({ ok: true });

  const ip = (req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '').split(',')[0].trim();
  if (ip && (await bump(`lead:ip:${ip}`, IP_WINDOW)) > IP_LIMIT) {
    console.warn('lead rate limited', ip);
    return NextResponse.json({ ok: false, error: 'rate' }, { status: 429 });
  }

  let phoneDigits = clean(body.phone, 40).replace(/\D/g, '');
  if (phoneDigits.length < 10) return NextResponse.json({ ok: false, error: 'phone' }, { status: 422 });
  // 8 777 … → 7 777 … (KZ/RU), otherwise wa.me / t.me can't find the number
  if (phoneDigits.length === 11 && phoneDigits.startsWith('8')) phoneDigits = '7' + phoneDigits.slice(1);

  // one lead per phone per REPEAT_DAYS: a repeat gets «вы уже оставляли заявку» and no notification
  const repeatKey = `lead:phone:${phoneDigits}`;
  if (!(await claim(repeatKey, REPEAT_DAYS * 86400))) {
    console.info('repeat lead skipped', phoneDigits.slice(-4));
    return NextResponse.json({ ok: true, repeat: true });
  }

  // only Kazakhstan numbers (+7 6xx / +7 7xx): fake leads come with Russian +7 9xx numbers.
  // the site shows such visitors whatsapp / telegram buttons instead of sending, so this only stops scripts
  if (!isKz(phoneDigits)) {
    console.info('non-KZ lead skipped', phoneDigits.slice(0, 4));
    return NextResponse.json({ ok: false, error: 'foreign' }, { status: 422 });
  }

  const form = FORMS[clean(body.form, 20)] || 'заявка';
  const name = clean(body.name, 80) || 'без имени';
  const phone = clean(body.phone, 40);
  const needs = Array.isArray(body.needs) ? body.needs.map((n) => clean(n, 30)).filter(Boolean).slice(0, 8) : [];
  const utm: Record<string, string> = {};
  if (body.utm && typeof body.utm === 'object') {
    for (const [k, v] of Object.entries(body.utm)) if (k.startsWith('utm_')) utm[k] = clean(v, 120);
  }
  const from = source(utm, clean(body.referrer, 300));
  const page = clean(body.page, 120) || '/';
  const site = page.startsWith('/medical') ? 'медицина' : 'бизнес';
  const time = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date());

  const jobs: Promise<unknown>[] = [];
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (token && chat) {
    const text = [
      `<b>${site === 'медицина' ? '🩺 ' : ''}новая заявка · ${site}</b>`,
      `форма: ${esc(form)}`,
      '',
      `имя: ${esc(name)}`,
      `телефон: ${esc(phone)}`,
      needs.length ? `нужно: ${esc(needs.join(', '))}` : '',
      '',
      `откуда: ${esc(from)}`,
      `страница: ${esc(page)}`,
      time,
    ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
    jobs.push(
      fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chat,
          text,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: 'написать в whatsapp', url: `https://wa.me/${phoneDigits}` }],
              [
                // t.me/+номер opens the chat if the person allows search by phone
                { text: 'написать в телеграм', url: `https://t.me/+${phoneDigits}` },
                // Telegram buttons only take http(s) links, so the call goes through a page that opens tel:
                { text: 'позвонить', url: `${SITE}/api/call/${phoneDigits}` },
              ],
            ],
          },
        }),
      }).then((r) => { if (!r.ok) throw new Error('telegram ' + r.status); }),
    );
  }
  const sheet = process.env.SHEETS_WEBHOOK_URL;
  if (sheet) {
    jobs.push(
      fetch(sheet, {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ time, site, form, name, phone, needs: needs.join(', '), source: from, page, ...utm }),
        redirect: 'follow',
      }).then((r) => { if (!r.ok) throw new Error('sheets ' + r.status); }),
    );
  }

  if (!jobs.length) {
    console.error('lead received but TELEGRAM_* / SHEETS_WEBHOOK_URL are not set', { form, name, phone });
    await release(repeatKey);
    return NextResponse.json({ ok: false, error: 'not_configured' }, { status: 503 });
  }
  const results = await Promise.allSettled(jobs);
  const delivered = results.filter((r) => r.status === 'fulfilled').length;
  results.forEach((r) => { if (r.status === 'rejected') console.error('lead delivery failed', r.reason); });
  // nothing delivered → let the visitor try again
  if (!delivered) { await release(repeatKey); return NextResponse.json({ ok: false }, { status: 502 }); }
  return NextResponse.json({ ok: true, delivered });
}
