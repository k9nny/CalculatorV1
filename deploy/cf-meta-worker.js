// Посредник для Meta Graph API (Instagram Unified Login, Reels и автоответы) на Cloudflare Workers —
// когда сервер в России не видит graph.facebook.com напрямую (ENOTFOUND / таймаут).
// Развернуть отдельным Worker (не трогать Telegram Worker) и указать его URL в CRM → Настройки → Instagram.
// Пропускает только узкий список маршрутов Instagram Graph API; секреты и токены здесь не хранятся.
const GET_ALLOWED = /^\/v\d+\.\d+\/(?:oauth\/access_token|me\/assigned_instagram_accounts|\d+(?:\/(?:content_publishing_limit|subscribed_apps))?)$/;
const POST_ALLOWED = /^\/v\d+\.\d+\/\d+\/(?:subscribed_apps|messages|replies|media|media_publish)$/;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;
    if (method !== 'GET' && method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
    }
    const allowed = method === 'GET' ? GET_ALLOWED.test(url.pathname) : POST_ALLOWED.test(url.pathname);
    if (!allowed) {
      return new Response('Not found', { status: 404 });
    }
    const target = 'https://graph.facebook.com' + url.pathname + url.search;
    const headers = new Headers();
    for (const name of ['authorization', 'content-type']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const upstream = await fetch(target, {
      method,
      headers,
      body: method === 'GET' ? undefined : request.body
    });
    const outHeaders = new Headers();
    for (const name of ['content-type', 'retry-after']) {
      const value = upstream.headers.get(name);
      if (value) outHeaders.set(name, value);
    }
    outHeaders.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  }
};
