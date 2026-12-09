// /api/call/77011234567 – opens the phone dialer. Used by the «позвонить» button
// in lead notifications: Telegram inline buttons don't accept tel: links.
export const runtime = 'nodejs';

export async function GET(_req: Request, { params }: { params: Promise<{ phone: string }> }) {
  const digits = (await params).phone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return new Response('not found', { status: 404 });
  const tel = `tel:+${digits}`;
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>позвонить +${digits}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#141414;font-family:Montserrat,system-ui,sans-serif}
a{color:#fff;background:#CC0000;padding:18px 28px;border-radius:14px;font-size:20px;font-weight:700;text-decoration:none}</style>
</head><body><a href="${tel}">позвонить +${digits}</a>
<script>location.href=${JSON.stringify(tel)}</script></body></html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}
