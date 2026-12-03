'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createMetaToken } = require('./social-platforms/tokens');
const DEFAULT_GRAPH_ORIGIN = 'https://graph.facebook.com';
const { transport, check, numericId, failure } = require('./social-platforms/common');

function normalizeGraphApiBase(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(raw)) {
    throw new Error('Адрес посредника Meta — вида https://ando-meta.имя.workers.dev (без пути в конце)');
  }
  const url = new URL(raw);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Адрес посредника Meta — вида https://ando-meta.имя.workers.dev (без пути в конце)');
  }
  return url.origin;
}

const DEFAULT_KEYWORDS = ['каталог'];
const DEFAULT_PUBLIC_REPLY = 'Отправили в директ! Если сообщения нет, загляните в “Запросы”';
const MAX_PROCESSED_IDS = 5000;
const MAX_EVENTS = 50;
const MAX_WEBHOOK_BODY = 256 * 1024;
const OAUTH_CALLBACK = '/api/instagram/callback';

function defaultTelegramUrl(config) {
  const ch = String(config.postTelegramChannel || '').trim();
  if (/^@[A-Za-z0-9_]{4,}$/.test(ch)) return `https://t.me/${ch.slice(1)}`;
  if (/^https:\/\/t\.me\//i.test(config.appLink || '')) return config.appLink;
  return 'https://t.me/andoauto';
}

function defaultSiteUrl(config) {
  const site = String(config.siteUrl || '').trim().replace(/\/+$/, '');
  return /^https:\/\//i.test(site) ? site + '/' : 'https://andoauto.ru/';
}

function defaultDmText() {
  return [
    'Здравствуйте! Это ANDO AUTO — выкуп и продажа проверенных автомобилей с пробегом.',
    '',
    'Все машины в наличии с фото, ценами и описанием:',
    '• Сайт: {site}',
    '• Telegram-канал (свежие поступления и закрытые предложения): {telegram}',
    '',
    'Если удобнее позвонить или написать напрямую: {phone}'
  ].join('\n');
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchKeyword(commentText, keywords) {
  const text = normalizeText(commentText);
  if (!text) return null;
  for (const raw of keywords || []) {
    const kw = normalizeText(raw);
    if (!kw) continue;
    const re = new RegExp(`(?:^|[^a-zа-я0-9])${escapeRegExp(kw)}(?=$|[^a-zа-я0-9])`, 'i');
    if (re.test(text)) return raw;
  }
  return null;
}

function parseKeywords(input) {
  const items = Array.isArray(input) ? input : String(input || '').split(/[,\n;]+/);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item || '').trim().slice(0, 60);
    const key = normalizeText(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

function verifySignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || typeof signatureHeader !== 'string') return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const actual = Buffer.from(match[1], 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readRawBody(req, limit = MAX_WEBHOOK_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createInstagramFunnel({ config, instagram, social = null, transport: customTransport, now = () => new Date(), log = console.error }) {
  const request = customTransport || transport;
  const accountConfig = () => instagram.publisherConfig();
  let pendingLogin;
  let latestLogin;
  const file = path.join(path.dirname(config.leadsLog), 'instagram-funnel.json');

  function readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
        processed: Array.isArray(parsed.processed) ? parsed.processed : [],
        events: Array.isArray(parsed.events) ? parsed.events : []
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { settings: {}, processed: [], events: [] };
      throw error;
    }
  }

  let state = readState();
  const processedSet = new Set(state.processed);

  function saveState() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.tmp';
    state.processed = Array.from(processedSet).slice(-MAX_PROCESSED_IDS);
    state.events = state.events.slice(-MAX_EVENTS);
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function effectiveSettings() {
    const s = state.settings || {};
    let graphApiBase = '';
    try { graphApiBase = normalizeGraphApiBase(s.graphApiBase || config.instagramGraphApiBase || ''); } catch { graphApiBase = ''; }
    return {
      enabled: Boolean(s.enabled),
      verifyToken: s.verifyToken || config.instagramWebhookVerifyToken || '',
      appSecret: s.appSecret || config.instagramAppSecret || '',
      graphApiBase,
      keywords: Array.isArray(s.keywords) && s.keywords.length ? s.keywords : DEFAULT_KEYWORDS,
      dmText: typeof s.dmText === 'string' && s.dmText.trim() ? s.dmText : defaultDmText(),
      telegramUrl: typeof s.telegramUrl === 'string' && s.telegramUrl.trim() ? s.telegramUrl.trim() : defaultTelegramUrl(config),
      publicReplyEnabled: s.publicReplyEnabled !== false,
      publicReplyText: typeof s.publicReplyText === 'string' && s.publicReplyText.trim() ? s.publicReplyText : DEFAULT_PUBLIC_REPLY
    };
  }

  function graphOrigin() {
    return effectiveSettings().graphApiBase || DEFAULT_GRAPH_ORIGIN;
  }

  function instagramApiOrigin(account) {
    return account.instagramUnifiedLogin ? (String(account.instagramGraphApiBase || '').trim().replace(/\/+$/, '') || graphOrigin()) : 'https://graph.instagram.com';
  }

  function status(webhookBase) {
    const s = effectiveSettings();
    const base = String(webhookBase || config.siteUrl || '').replace(/\/+$/, '');
    return {
      connected: Boolean(instagram.status().connected),
      webhookUrl: /^https?:\/\//i.test(base) ? `${base}/api/instagram/webhook` : '/api/instagram/webhook',
      settings: {
        enabled: s.enabled,
        hasVerifyToken: Boolean(s.verifyToken),
        hasAppSecret: Boolean(s.appSecret),
        graphApiBase: s.graphApiBase,
        keywords: s.keywords,
        dmText: s.dmText,
        telegramUrl: s.telegramUrl,
        publicReplyEnabled: s.publicReplyEnabled,
        publicReplyText: s.publicReplyText
      },
      events: state.events.slice().reverse()
    };
  }

  function updateSettings(input) {
    if (!input || typeof input !== 'object') throw new Error('Пустые настройки воронки');
    const prev = state.settings || {};
    const next = { ...prev };

    if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
    if (input.verifyToken !== undefined) {
      const vt = String(input.verifyToken).trim();
      if (vt.length > 256 || /[\r\n]/.test(vt)) throw new Error('Некорректный Verify Token');
      if (vt) next.verifyToken = vt;
    }
    if (input.appSecret !== undefined) {
      const secret = String(input.appSecret).trim();
      if (secret) {
        if (secret.length > 256 || /[\r\n]/.test(secret)) throw new Error('Некорректный App Secret');
        next.appSecret = secret;
      }
    }
    if (input.graphApiBase !== undefined) {
      next.graphApiBase = normalizeGraphApiBase(input.graphApiBase);
    }
    if (input.keywords !== undefined) {
      const kw = parseKeywords(input.keywords);
      if (!kw.length) throw new Error('Укажите хотя бы одно кодовое слово');
      next.keywords = kw;
    }
    if (input.dmText !== undefined) {
      const text = String(input.dmText).trim();
      if (!text || text.length > 1000) throw new Error('Текст сообщения в Директ должен быть от 1 до 1000 символов');
      next.dmText = text;
    }
    if (input.telegramUrl !== undefined) {
      const tg = String(input.telegramUrl).trim();
      if (tg && !/^https:\/\/t\.me\/[A-Za-z0-9_/+?-]+$/i.test(tg)) {
        throw new Error('Ссылка на Telegram должна начинаться с https://t.me/');
      }
      next.telegramUrl = tg;
    }
    if (input.publicReplyEnabled !== undefined) next.publicReplyEnabled = Boolean(input.publicReplyEnabled);
    if (input.publicReplyText !== undefined) {
      const reply = String(input.publicReplyText).trim();
      if (reply.length > 300) throw new Error('Публичный ответ на комментарий не должен превышать 300 символов');
      next.publicReplyText = reply;
    }

    if (next.enabled) {
      if (!instagram.status().connected) throw new Error('Сначала подключите Instagram в CRM');
      if (!(next.verifyToken || config.instagramWebhookVerifyToken)) {
        throw new Error('Введите Verify Token, совпадающий с настройкой webhook в Meta');
      }
      if (!(next.appSecret || config.instagramAppSecret)) {
        throw new Error('Для включения воронки укажите App Secret из кабинета Meta');
      }
    }

    state.settings = next;
    saveState();
    return status();
  }

  function findCarLinkForMedia(mediaId) {
    if (!mediaId || !social?.list) return '';
    try {
      const batches = social.list();
      for (const batch of batches) {
        const hit = (batch.jobs || []).find((job) =>
          String(job.key || '').startsWith('instagram:') && String(job.receiptId || '') === String(mediaId)
        );
        if (hit && batch.carId) {
          const site = defaultSiteUrl(config).replace(/\/+$/, '');
          return `${site}/cars/${encodeURIComponent(batch.carId)}/`;
        }
      }
    } catch { /* ignore lookup errors */ }
    return '';
  }

  function renderDmText(settings, mediaId) {
    const site = new URL('/app/', defaultSiteUrl(config)).href;
    const telegram = settings.telegramUrl || defaultTelegramUrl(config);
    const phone = String(config.phoneLabel || '').trim();
    const carLink = findCarLinkForMedia(mediaId);
    let text = settings.dmText
      .replace(/\{site\}/gi, site)
      .replace(/\{telegram\}/gi, telegram)
      .replace(/\{phone\}/gi, phone);
    if (/\{car_link\}/i.test(text)) {
      text = text.replace(/\{car_link\}/gi, carLink || site);
    } else if (carLink) {
      text += `\n\nКарточка автомобиля из ролика: ${carLink}`;
    }
    // A long custom template must not cut off the car URL or omit required contacts.
    const required = [[site, 'Каталог'], [telegram, 'Telegram'], [phone, 'Телефон'], [carLink, 'Карточка автомобиля']];
    const missing = required.filter(([value]) => value && !text.includes(value));
    if (text.length <= 1000 && !missing.length) return text;
    const contacts = required.filter(([value]) => value).map(([value, name]) => name + ': ' + value).join('\n');
    return text.slice(0, Math.max(0, 998 - contacts.length)).trimEnd() + '\n\n' + contacts;
  }

  function dryRun(commentText, mediaId = '') {
    const s = effectiveSettings();
    const matched = matchKeyword(commentText, s.keywords);
    return {
      matched: Boolean(matched),
      keyword: matched,
      dmText: matched ? renderDmText(s, mediaId) : '',
      publicReplyText: matched && s.publicReplyEnabled ? s.publicReplyText : ''
    };
  }

  async function sendPrivateReply(account, commentId, text) {
    const userId = numericId(account.instagramUserId, 'instagram');
    const version = account.instagramApiVersion || 'v27.0';
    const token = createMetaToken(account, 'instagram', { transport: request, now });
    const accessToken = await token.get();
    const url = new URL(`/${version}/${userId}/messages`, instagramApiOrigin(account));
    const res = await request({
      url: url.href,
      method: 'POST', timeoutMs: 10000,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        recipient: { comment_id: String(commentId) },
        message: { text }
      })
    });
    const body = check(res, 'Instagram DM').body;
    const result = typeof body === 'string' ? JSON.parse(body) : body;
    if (!result?.message_id) throw failure('Instagram DM: Meta не вернула подтверждение отправки', { uncertain: true });
    return result;
  }

  async function sendPublicReply(account, commentId, message) {
    const version = account.instagramApiVersion || 'v27.0';
    const token = createMetaToken(account, 'instagram', { transport: request, now });
    const accessToken = await token.get();
    const url = new URL(`/${version}/${encodeURIComponent(String(commentId))}/replies`, instagramApiOrigin(account));
    const params = new URLSearchParams({ message });
    const res = await request({
      url: url.href,
      method: 'POST', timeoutMs: 10000,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    const body = check(res, 'Instagram Comment Reply').body;
    const result = typeof body === 'string' ? JSON.parse(body) : body;
    if (!result?.id) throw failure('Instagram: Meta не вернула ID публичного ответа', { uncertain: true });
    return result;
  }

  async function mediaIsReel(account, mediaId, product) {
    if (product) return ['REELS', 'REEL'].includes(product);
    if (!/^\d+$/.test(mediaId)) return false;
    const token = createMetaToken(account, 'instagram', { transport: request, now });
    const url = new URL('/' + account.instagramApiVersion + '/' + mediaId, instagramApiOrigin(account));
    url.searchParams.set('fields', 'media_product_type');
    const res = check(await request({ url: url.href, timeoutMs: 10000,
      headers: { Authorization: 'Bearer ' + await token.get() } }), 'Instagram', 'проверка типа медиа');
    return ['REELS', 'REEL'].includes(String(res.body?.media_product_type || '').toUpperCase());
  }

  async function processWebhookPayload(payload) {
    const s = effectiveSettings();
    if (!s.enabled) return { processed: 0, sent: 0, skipped: 'disabled' };
    const account = accountConfig();
    if (!account?.instagramUserId || !account.instagramAccessToken) {
      return { processed: 0, sent: 0, skipped: 'not_configured' };
    }
    if (!payload || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
      return { processed: 0, sent: 0 };
    }

    let processed = 0;
    let sent = 0;

    for (const entry of payload.entry) {
      if (String(entry?.id || '') !== String(account.instagramUserId)) continue;
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        if (change?.field !== 'comments' || !change.value) continue;
        const val = change.value;
        const commentId = String(val.comment_id || val.id || '').trim();
        const text = String(val.text || '');
        const fromId = String(val.from?.id || '').trim();
        const username = String(val.from?.username || '').trim();
        const mediaId = String(val.media?.original_media_id || val.media?.id || '').trim();
        const product = String(val.media?.media_product_type || '').toUpperCase();

        if (!commentId) continue;
        if ((fromId && fromId === String(account.instagramUserId)) ||
            (username && username.toLowerCase() === String(account.instagramUsername || '').toLowerCase())) continue;
        if (processedSet.has(commentId)) continue;

        processed++;
        const keyword = matchKeyword(text, s.keywords);
        if (!keyword) continue;
        if (!await mediaIsReel(account, mediaId, product) || processedSet.has(commentId)) continue;

        // Persist the claim before any write to Meta, including across restart.
        // An unknown write result is never replayed blindly.
        processedSet.add(commentId);
        saveState();
        const dmText = renderDmText(s, mediaId);
        const event = {
          at: now().toISOString(),
          commentId,
          mediaId,
          username: username || fromId || 'unknown',
          keyword,
          status: 'sent'
        };

        try {
          const dmResult = await sendPrivateReply(account, commentId, dmText);
          event.messageId = dmResult.message_id;
          sent++;
          // Log the confirmed DM before the separate public write.
          state.events.push(event);
          saveState();
          if (s.publicReplyEnabled && s.publicReplyText) {
            try {
              await sendPublicReply(account, commentId, s.publicReplyText);
              event.publicReply = 'sent';
            } catch (replyErr) {
              event.publicReply = 'error: ' + String(replyErr.message || '').slice(0, 140);
            }
          }
        } catch (err) {
          event.status = 'error';
          event.error = String(err.message || 'Ошибка отправки').slice(0, 200);
          log('Instagram funnel error:', event.error);
        }

        if (!event.messageId) state.events.push(event);
        saveState();
      }
    }

    return { processed, sent };
  }

  function handle(req, res, pathname) {
    if (pathname !== '/api/instagram/webhook') return false;

    if (req.method === 'GET') {
      const q = new URL(req.url, 'http://localhost').searchParams;
      const mode = q.get('hub.mode');
      const token = q.get('hub.verify_token');
      const challenge = q.get('hub.challenge') || '';
      const expected = effectiveSettings().verifyToken;
      if (mode === 'subscribe' && expected && safeEqual(token, expected)) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(challenge);
      } else {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Forbidden');
      }
      return true;
    }

    if (req.method === 'POST') {
      const secret = effectiveSettings().appSecret;
      if (!secret) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Instagram webhook secret is not configured' }));
        return true;
      }
      readRawBody(req)
        .then(async (raw) => {
          const sig = req.headers['x-hub-signature-256'];
          if (!verifySignature(raw, sig, secret)) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Invalid signature' }));
            return;
          }
          let payload;
          try { payload = JSON.parse(raw.toString('utf8')); }
          catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
            return;
          }
          const result = await processWebhookPayload(payload);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...result }));
        })
        .catch((err) => {
          res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Ошибка обработки события' }));
        });
      return true;
    }

    res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return true;
  }

  function loginRedirect() {
    return new URL(OAUTH_CALLBACK, defaultSiteUrl(config)).href;
  }

  function startLogin({ appId, configId }, returnPath) {
    if (!/^\d{6,32}$/.test(String(appId || '')) || !/^\d{6,32}$/.test(String(configId || ''))) {
      throw failure('Укажите App ID и ID конфигурации Unified Login из Meta');
    }
    const appSecret = effectiveSettings().appSecret;
    if (!appSecret) throw failure('Сначала сохраните Meta App Secret в закрытых настройках воронки');
    const state = crypto.randomBytes(32).toString('base64url');
    const redirectUri = loginRedirect();
    latestLogin = state;
    pendingLogin = { appId: String(appId), appSecret, state, redirectUri, returnPath, expires: now().getTime() + 15 * 60 * 1000 };
    const url = new URL('https://www.facebook.com/dialog/oauth');
    url.search = new URLSearchParams({ client_id: appId, config_id: configId, redirect_uri: redirectUri,
      response_type: 'code', state }).toString();
    return { url: url.href };
  }

  async function finishLogin(query) {
    const attempt = pendingLogin;
    if (!attempt || attempt.expires < now().getTime() || !safeEqual(attempt.state, query.get('state'))) {
      throw failure('Ссылка подключения Instagram устарела. Начните заново из CRM.');
    }
    pendingLogin = null;
    const code = query.get('code');
    if (!code || query.has('error')) throw failure('Вход Meta отменён. Начните подключение заново из CRM.');
    const url = new URL('/v27.0/oauth/access_token', graphOrigin());
    url.search = new URLSearchParams({ client_id: attempt.appId, client_secret: attempt.appSecret,
      redirect_uri: attempt.redirectUri, code }).toString();
    let result;
    try {
      result = check(await request({ url: url.href, timeoutMs: 15000 }), 'Instagram OAuth', 'обмен кода').body;
    } catch (error) {
      error.oauthStage = 'exchange';
      throw error;
    }
    if (!result?.access_token) throw failure('Meta не выдала токен Unified Login');
    const seconds = Number(result.expires_in) || 0;
    const expiration = seconds > 0 ? new Date(now().getTime() + seconds * 1000).toISOString() : '';
    await instagram.attach(result.access_token, expiration, 'unified', {
      expectedUsername: /^https:\/\/(?:www\.)?andoauto\.ru\//.test(defaultSiteUrl(config)) ? 'ando.auto' : '',
      canSave: () => latestLogin === attempt.state
    });
    return attempt.returnPath;
  }

  async function probeLoginNetwork() {
    const origin = graphOrigin();
    const viaRelay = origin !== DEFAULT_GRAPH_ORIGIN;
    try {
      const result = await request({ url: new URL('/v27.0/oauth/access_token', origin).href, timeoutMs: 6000 });
      const code = result?.body?.error?.code;
      return { graphResponded: Number.isSafeInteger(code) || (result?.status === 200 && result?.body != null),
        httpStatus: Number.isSafeInteger(result?.status) ? result.status : null, viaRelay };
    } catch (error) {
      const code = error?.networkCode;
      return { graphResponded: false, viaRelay, networkCode: /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/.test(code || '') ? code : null };
    }
  }

  async function subscribeComments() {
    const account = accountConfig();
    if (!account) throw failure('Сначала подключите Instagram в CRM');
    const configStatus = effectiveSettings();
    if (!configStatus.verifyToken || !configStatus.appSecret) throw failure('Сначала сохраните закрытые настройки вебхука');
    const userId = numericId(account.instagramUserId, 'instagram');
    const version = account.instagramApiVersion || 'v27.0';
    if (!/^v\d+\.\d+$/.test(version)) throw failure('Instagram: неверная версия API');
    const token = createMetaToken(account, 'instagram', { transport: request, now });
    const url = new URL('/' + version + '/' + userId + '/subscribed_apps', instagramApiOrigin(account));
    const res = await request({
      url: url.href,
      method: 'POST', timeoutMs: 10000,
      headers: { Authorization: 'Bearer ' + await token.get(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ subscribed_fields: 'comments' }).toString()
    });
    const body = check(res, 'Instagram Webhooks').body;
    if (body?.success !== true) throw failure('Meta не подтвердила подписку на комментарии');
    return { subscribed: true, field: 'comments' };
  }

  return { handle, status, updateSettings, dryRun, processWebhookPayload, subscribeComments, startLogin, finishLogin, loginRedirect, probeLoginNetwork, graphOrigin };
}

module.exports = { createInstagramFunnel, matchKeyword, parseKeywords, verifySignature, OAUTH_CALLBACK };
