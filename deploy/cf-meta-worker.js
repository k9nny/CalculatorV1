// Посредник для Meta Graph API (Instagram Unified Login, Reels, автоответы и обложки для Threads) на Cloudflare Workers —
// когда сервер в России не видит graph.facebook.com напрямую (ENOTFOUND / таймаут)
// или краулер Meta не может скачать JPEG-обложку напрямую с российского VPS (подкод 2207052).
// Развернуть отдельным Worker (не трогать Telegram Worker) и указать его URL в CRM → Настройки → Instagram.
// Пропускает только узкий список маршрутов Instagram Graph API и публичные фото машин; секреты и токены здесь не хранятся.
const GET_ALLOWED = /^\/v\d+\.\d+\/(?:oauth\/access_token|me\/assigned_instagram_accounts|\d+(?:\/(?:content_publishing_limit|subscribed_apps))?)$/;
const POST_ALLOWED = /^\/v\d+\.\d+\/\d+\/(?:subscribed_apps|messages|replies|media|media_publish)$/;
const MEDIA_CAR_ALLOWED = /^\/media\/(img\/cars\/[A-Za-z0-9._-]+\.(?:jpe?g|png|webp))$/i;
const MEDIA_RENDITION_ALLOWED = /^\/media\/(api\/social\/photo\/[A-Za-z0-9._-]+\.jpe?g)$/i;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;

    // Прокси публичной политики конфиденциальности для краулера Meta (проверка при публикации приложения).
    if ((method === 'GET' || method === 'HEAD') && url.pathname === '/privacy.html') {
      const upstream = await fetch('https://andoauto.ru/privacy.html', {
        method,
        cf: { cacheTtl: 3600, cacheEverything: true }
      });
      if (!upstream.ok) return new Response('Not found', { status: upstream.status });
      return new Response(method === 'HEAD' ? null : upstream.body, {
        status: 200,
        headers: {
          'content-type': upstream.headers.get('content-type') || 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=3600'
        }
      });
    }

    // Прокси публичных обложек авто для краулера Meta (Threads / Instagram) через глобальный edge Cloudflare.
    if (method === 'GET' || method === 'HEAD') {
      const carMatch = MEDIA_CAR_ALLOWED.exec(url.pathname);
      const rendMatch = MEDIA_RENDITION_ALLOWED.exec(url.pathname);
      if (carMatch || rendMatch) {
        const originUrl = carMatch
          ? 'https://andoauto.ru/app/' + carMatch[1]
          : 'https://andoauto.ru/' + rendMatch[1];
        const upstream = await fetch(originUrl, {
          method,
          cf: { cacheTtl: 3600, cacheEverything: true }
        });
        const contentType = upstream.headers.get('content-type') || '';
        if (!upstream.ok || !/^image\//i.test(contentType)) {
          return new Response('Not found', { status: upstream.ok ? 415 : upstream.status });
        }
        const outHeaders = new Headers({ 'content-type': contentType, 'cache-control': 'public, max-age=3600' });
        const len = upstream.headers.get('content-length');
        if (len) outHeaders.set('content-length', len);
        return new Response(method === 'HEAD' ? null : upstream.body, { status: 200, headers: outHeaders });
      }
    }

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
