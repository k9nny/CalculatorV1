'use strict';
// Админка: добавить машину (фото + текст объявления), менять статус и цену, удалять, смотреть заявки.
// Работает без Telegram.
// Защита: админка живёт только по секретному адресу /<slug>/ — slug случайный, создаётся на сервере
// (server/admin-cli.js) и в репозитории его нет; по любому другому адресу — обычный 404.
// Пароль задаётся только на сервере, в браузере его создать нельзя. Подбор пароля ограничен.
const { buildCrm, manualEntry, readManual, publicationUrl, legacyVideoBatches, legacyVideoChannels } = require('./crm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseListing, toCar, missing, autotekaUrl } = require('./listing-parser');
const { readCatalog, writeCatalog, nextId } = require('./catalog');
const { listingText } = require('./listing-text');
const { LEAD_STAGES } = require('./leads');
const { listLeadPhotos, photoPath: leadPhotoPath } = require('./lead-photos');
const llm = require('./llm');
const telegramSettings = require('./telegram-settings');
const SAMPLE = 'Продаю мерс ешку 2017г, 2.0 бенз 184 лс, полный привод, пробег 98т.км, 2 хозяина, цена 2 млн 650, торг';
// Проверка зрения — на фото машины (обложка для соцсетей), а не на логотипе.
const SAMPLE_PHOTO = path.join(__dirname, '..', '..', 'ando-site', 'assets', 'og.jpg');

const COOKIE = 'ando_admin';
const SESSION_DAYS = 30;
const MAX_PHOTO = 15 * 1024 * 1024;
const MAX_PHOTOS = 15;
const STATUSES = ['available', 'reserved', 'sold'];
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const UI_DIR = path.join(__dirname, 'admin-ui');
const UI_FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/admin.js': ['admin.js', 'text/javascript; charset=utf-8'], '/admin.css': ['admin.css', 'text/css; charset=utf-8'], '/crm.js': ['crm.js', 'text/javascript; charset=utf-8'], '/crm.css': ['crm.css', 'text/css; charset=utf-8'] };
// Заголовки страниц админки: не индексировать, не встраивать в чужие сайты, не передавать адрес наружу.
const PRIVATE = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self'; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

// Картинка ли это на самом деле — по первым байтам, а не по заявленному типу.
function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return '.jpg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return '.png';
  if (buf.length > 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

// Видео: MP4 и MOV (iPhone) — контейнер ISO с «ftyp» в начале, WebM — EBML. Хранится как .mp4 / .webm.
const MAX_VIDEO = 300 * 1024 * 1024;
const MAX_VIDEOS = 3;
const VIDEO_RE = /^tmp-[0-9a-f]{16}\.(mp4|webm)$/;
function sniffVideo(head) {
  if (head.length >= 12 && head.slice(4, 8).toString('latin1') === 'ftyp') return '.mp4';
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1A45DFA3) return '.webm';
  return null;
}
// Большой файл пишется на диск по частям, а не в память.
function saveStream(req, file, limit) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file, { mode: 0o644 });
    let size = 0;
    let head = Buffer.alloc(0);
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      req.unpipe(out); out.destroy(); req.resume();
      fs.unlink(file, () => {});
      reject(err);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (head.length < 16) head = Buffer.concat([head, chunk.slice(0, 16 - head.length)]);
      if (size > limit) fail(Object.assign(new Error('too large'), { status: 413 }));
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => { if (!failed) resolve({ size, head }); });
    req.pipe(out);
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 64 * 1024) {
  const raw = await readRaw(req, limit);
  try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const hashPassword = (password, salt) => crypto.scryptSync(String(password), salt, 32).toString('hex');

function createAdmin(config, opts = {}) {
  const { now = () => new Date(), parser = null, llmStore = null } = opts;
  const discover = opts.discover || llm.discover;
  const makeParser = opts.makeParser || ((c) => llm.createSmartParser(c, { log: () => {} }));
  const telegram = opts.telegram || telegramSettings;
  const vk = opts.vk || null;
  const afterPublish = opts.afterPublish || null;
  const social = opts.social || null;
  const connectedAccounts = { instagram: opts.instagram, threads: opts.threads };
  const specs = opts.specs || null;
  const siteBase = (req) => {
    if (config.siteUrl) return String(config.siteUrl).replace(/\/?$/, '/');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().replace(/^(app|www)\./, '');
    return `${req.headers['x-forwarded-proto'] === 'https' || config.trustProxy ? 'https' : 'http'}://${host}/`;
  };
  // После сохранения настроек Telegram сервер перезапускается (systemd поднимает его за 3 секунды) — бот стартует с ними.
  const restart = opts.restart || (() => setTimeout(() => process.exit(0), 800));
  const smart = parser || { parse: async (t) => parseListing(t), fillFromPhoto: null, enabled: false };
  const parseDetailed = smart.parseDetailed || (async (t) => ({ fields: await smart.parse(t), via: 'rules', error: '' }));
  const photoSeen = new Map(); // имя временного фото → что нейросеть увидела (чтобы не спрашивать дважды)
  const dir = path.dirname(config.leadsLog);
  const stateFile = path.join(dir, 'admin.json');
  const leadsStateFile = path.join(dir, 'leads-state.json');
  const manualFile = path.join(dir, 'crm-publications.jsonl');
  const attempts = new Map(); // ip → [время неудачных входов]

  // Состояние читается с диска (его меняет и admin-cli.js), но не чаще, чем файл меняется.
  let cache = { mtime: -1, st: null };
  function readState() {
    let mtime = 0;
    try { mtime = fs.statSync(stateFile).mtimeMs; } catch { cache = { mtime: -1, st: null }; return null; }
    if (mtime !== cache.mtime) {
      try { cache = { mtime, st: JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { cache = { mtime: -1, st: null }; }
    }
    return cache.st;
  }
  function writeState(st) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(st), { mode: 0o600 });
    fs.renameSync(stateFile + '.tmp', stateFile);
  }

  // Подпись сессии: срок + HMAC. Смена пароля меняет секрет — старые входы перестают работать.
  function sign(st, exp) { return exp + '.' + crypto.createHmac('sha256', st.secret).update(String(exp)).digest('hex'); }
  function session(req) {
    const st = readState();
    if (!st || !st.hash || !st.secret) return false;
    const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)').exec(req.headers.cookie || '');
    if (!m) return false;
    const exp = parseInt(m[1], 10);
    return exp > Date.now() && safeEqual(m[1], sign(st, exp));
  }
  function cookie(req, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' || config.trustProxy ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  }
  function slug() { const st = readState(); return st && /^[a-z0-9]{20,64}$/.test(st.slug || '') ? st.slug : ''; }

  // 8 неверных попыток с одного адреса — пауза 15 минут; 30 со всех адресов за час — вход закрыт на час.
  let globalFails = [];
  function limited(ip) {
    const t = Date.now();
    const list = (attempts.get(ip) || []).filter((x) => t - x < 15 * 60 * 1000);
    attempts.set(ip, list);
    globalFails = globalFails.filter((x) => t - x < 60 * 60 * 1000);
    return list.length >= 8 || globalFails.length >= 30;
  }
  function failed(ip) {
    (attempts.get(ip) || attempts.set(ip, []).get(ip)).push(Date.now());
    globalFails.push(Date.now());
    if (attempts.size > 5000) attempts.clear();
  }

  function json(res, status, payload, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...PRIVATE, ...headers });
    res.end(JSON.stringify(payload));
  }

  function photoPath(name) { return path.join(config.photosDir, path.basename(name)); }
  // Фото, загруженные, но так и не опубликованные, удаляются через сутки.
  function cleanTmp() {
    let names = [];
    try { names = fs.readdirSync(config.photosDir); } catch { return; }
    for (const n of names) {
      if (!n.startsWith('tmp-')) continue;
      try { if (Date.now() - fs.statSync(photoPath(n)).mtimeMs > 864e5) fs.unlinkSync(photoPath(n)); } catch { /* уже нет */ }
    }
  }
  const PREFIX = 'img/cars/';

  // Поля из текста; чего нет в тексте (марка, модель, кузов, цвет) — по первому фото.
  async function fieldsFor(text, photos) {
    const parsed = await parseDetailed(String(text || ''));
    const fields = parsed.fields;
    const info = { via: smart.enabled ? parsed.via : 'off', llmError: parsed.error || '' };
    const first = (Array.isArray(photos) ? photos : []).map((n) => path.basename(String(n)))
      .find((n) => /^tmp-[0-9a-f]{16}\.(jpg|png|webp)$/.test(n));
    if (!first || !smart.enabled || !smart.fillFromPhoto) return { fields, fromPhoto: [], ...info };
    if (['make', 'model', 'body', 'color'].every((k) => fields[k] != null && fields[k] !== '')) return { fields, fromPhoto: [], ...info };
    let seen = photoSeen.get(first);
    if (!seen) {
      let buf;
      try { buf = fs.readFileSync(photoPath(first)); } catch { return { fields, fromPhoto: [], ...info }; }
      const mime = first.endsWith('.png') ? 'image/png' : first.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      seen = await smart.fillFromPhoto({}, buf, mime);
      if (photoSeen.size > 100) photoSeen.delete(photoSeen.keys().next().value);
      photoSeen.set(first, seen);
    }
    const out = { ...fields };
    const sameMake = !fields.make || (seen.make && String(seen.make).toLowerCase() === String(fields.make).toLowerCase());
    const fromPhoto = [];
    for (const k of ['make', 'model', 'generation', 'body', 'color']) {
      if (out[k] != null && out[k] !== '') continue;
      if ((k === 'model' || k === 'generation') && !sameMake) continue;
      if (seen[k] != null) { out[k] = seen[k]; fromPhoto.push(k); }
    }
    return { fields: out, fromPhoto, ...info };
  }

  function leadsList(limit = 300, { includePhotos = false } = {}) {
    let lines = [];
    try { lines = fs.readFileSync(config.leadsLog, 'utf8').split('\n'); } catch { /* заявок ещё нет */ }
    let state = {};
    try { state = JSON.parse(fs.readFileSync(leadsStateFile, 'utf8')); } catch { /* нет отметок */ }
    const out = [];
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      try {
        const progress = state.progress?.[i] || { stage: state.done?.[i] ? 'handled' : 'new' };
        const { photoKey, ...record } = JSON.parse(line);
        const photos = includePhotos ? listLeadPhotos(config.leadsLog, photoKey) : [];
        out.push({ ...record, ...progress, id: String(i), done: ['won', 'lost', 'handled'].includes(progress.stage),
          ...(photos.length ? { photos } : {}) });
      } catch { /* битая строка */ }
    });
    return out.reverse().slice(0, limit);
  }

  async function route(req, res, pathname) {
    const ip = (config.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';
    const m = req.method;
    // Запросы с изменениями — только со своей страницы (защита от подделки запросов с чужих сайтов).
    if (m !== 'GET') {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      let ok = false;
      try { ok = new URL(req.headers.origin).host === host; } catch { ok = false; }
      if (!ok) return json(res, 403, { error: 'Чужой сайт' });
    }

    if (pathname === '/api/admin/status' && m === 'GET') return json(res, 200, { authed: session(req) });

    if (pathname === '/api/admin/login' && m === 'POST') {
      const st = readState();
      if (!st || !st.hash) return json(res, 409, { error: 'Пароль ещё не задан. Задайте его на сервере.' });
      if (limited(ip)) return json(res, 429, { error: 'Слишком много попыток. Подождите 15 минут.' });
      const body = await readJson(req);
      if (!safeEqual(hashPassword(body.password || '', st.salt), st.hash)) { failed(ip); return json(res, 403, { error: 'Неверный пароль' }); }
      const exp = Date.now() + SESSION_DAYS * 864e5;
      return json(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, sign(st, exp), SESSION_DAYS * 86400) });
    }

    if (pathname === '/api/admin/logout' && m === 'POST') {
      return json(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
    }

    if (!session(req)) return json(res, 401, { error: 'Войдите заново' });

    if (pathname === '/api/admin/crm' && m === 'GET') {
      const inventory = readCatalog(config.carsFile).cars;
      const time = now();
      const batches = [...(social?.list(inventory) || []), ...legacyVideoBatches(config, time)];
      const channels = [...(social?.channels() || []), ...legacyVideoChannels(config)];
      return json(res, 200, buildCrm(inventory, batches, channels, leadsList(Infinity), time, readManual(manualFile)));
    }

    if (pathname === '/api/admin/crm/publications' && m === 'POST') {
      const entry = manualEntry(await readJson(req), now());
      if (!entry) return json(res, 400, { error: 'Выберите площадку и формат. Если указали ссылку или дату, проверьте их.' });
      const car = readCatalog(config.carsFile).cars.find((item) => !item.demo && String(item.id) === entry.carId);
      if (!car) return json(res, 404, { error: 'Машина не найдена в каталоге.' });
      const existing = readManual(manualFile).find((item) => entry.url
        ? publicationUrl(item.url) === publicationUrl(entry.url)
        : !item.url && item.carId === entry.carId && item.destination === entry.destination && item.kind === entry.kind);
      if (existing && (existing.carId !== entry.carId || existing.kind !== entry.kind)) {
        return json(res, 409, { error: 'Эта ссылка уже сохранена для другой машины или формата.' });
      }
      if (!existing) {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(manualFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
      }
      return json(res, existing ? 200 : 201, { ok: true });
    }

    // Нейросеть: ключ вставляется здесь (на телефоне удобнее, чем в консоли сервера).
    if (pathname === '/api/admin/llm' && m === 'GET') {
      const c = (llmStore && llmStore.get()) || {};
      return json(res, 200, { enabled: !!(c.apiKey && c.model && c.baseUrl), model: c.model || '', vision: c.vision !== false && !!c.apiKey,
        keyEnd: c.apiKey ? '…' + String(c.apiKey).slice(-4) : '' });
    }
    if (pathname === '/api/admin/llm' && m === 'POST') {
      if (!llmStore) return json(res, 500, { error: 'Настройка недоступна' });
      const body = await readJson(req);
      const key = String(body.key || '').replace(/\s+/g, '');
      if (!/^[\x21-\x7e]{16,300}$/.test(key)) return json(res, 400, { error: 'Это не похоже на ключ. Скопируйте его целиком из кабинета Kimi.' });
      const base = String(body.base || '').trim();
      if (base && !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w.\/-]*)?$/i.test(base)) return json(res, 400, { error: 'Адрес API должен начинаться с https://' });
      const wanted = String(body.model || '').trim().slice(0, 100);
      const found = await discover(key, { base, model: wanted });
      if (!found.ok) return json(res, 400, { error: found.error, details: found.details || [] });
      const settings = { baseUrl: found.baseUrl, apiKey: key, model: wanted || found.model };
      if (found.models.length && !found.models.includes(settings.model)) settings.model = found.model;
      const test = makeParser(settings);
      let sample;
      try { sample = llm.clean(await test.ask(SAMPLE), SAMPLE); } catch (e) {
        return json(res, 400, { error: `Модель ${settings.model} не ответила: ${String(e.message).slice(0, 120)}` });
      }
      let vision = false;
      let visionError = '';
      try {
        const probe = makeParser({ ...settings, vision: true });
        const seen = await probe.photo(fs.readFileSync(SAMPLE_PHOTO), 'image/jpeg');
        visionError = probe.lastPhotoError || '';
        vision = !!seen && typeof seen === 'object' && !visionError;
      } catch (e) { vision = false; visionError = e.message; }
      llmStore.save({ ...settings, vision });
      return json(res, 200, { enabled: true, model: settings.model, models: found.models, vision, visionError: String(visionError).slice(0, 160), keyEnd: '…' + key.slice(-4),
        sample: { make: sample.make, model: sample.model, year: sample.year, price: sample.price, mileage: sample.mileage } });
    }
    if (pathname === '/api/admin/llm' && m === 'DELETE') {
      if (llmStore) llmStore.off();
      return json(res, 200, { enabled: false });
    }

    // Telegram: адрес посредника (Cloudflare), токен бота, id администраторов — вставляются с телефона.
    if (pathname === '/api/admin/telegram' && m === 'GET') {
      const t = telegram.read(config) || {};
      const token = t.token || config.telegramToken || '';
      return json(res, 200, {
        apiBase: t.apiBase || process.env.TELEGRAM_API_BASE || '',
        ids: (t.adminIds && t.adminIds.length ? t.adminIds : config.adminIds || []).join(', '),
        tokenEnd: token ? '…' + token.slice(-4) : '',
        bot: t.bot || '',
        postTelegramChannel: t.postTelegramChannel === undefined ? config.postTelegramChannel || '' : t.postTelegramChannel,
        saved: !!t.token
      });
    }
    if (pathname === '/api/admin/telegram' && m === 'POST') {
      const body = await readJson(req);
      const t = telegram.read(config) || {};
      const apiBase = String(body.apiBase || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(apiBase)) return json(res, 400, { error: 'Адрес посредника — вида https://ando-tg.имя.workers.dev (без пути в конце).' });
      const token = String(body.token || '').replace(/\s+/g, '') || t.token || config.telegramToken || '';
      if (!/^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(token)) return json(res, 400, { error: 'Нужен токен бота из @BotFather → /mybots → бот → API Token.' });
      const ids = String(body.ids || '').split(/[\s,;]+/).filter(Boolean);
      if (!ids.length || !ids.every((x) => /^\d{5,15}$/.test(x))) return json(res, 400, { error: 'Telegram id — число из @userinfobot. Несколько — через запятую.' });
      const postTelegramChannel = String(body.postTelegramChannel === undefined ? t.postTelegramChannel || config.postTelegramChannel || '' : body.postTelegramChannel).trim();
      if (postTelegramChannel && !/^(@[a-z][a-z0-9_]{4,31}|-100\d{5,15})$/i.test(postTelegramChannel)) return json(res, 400, { error: 'Канал — @имя_канала или числовой ID -100…' });
      const me = await telegram.getMe(apiBase, token);
      if (!me.ok) return json(res, 400, { error: me.error });
      telegram.save(config, { apiBase, token, adminIds: ids, managerChatIds: ids, bot: me.username, postTelegramChannel,
        appLink: config.appLink || (me.username ? `https://t.me/${me.username}/cars` : '') });
      json(res, 200, { ok: true, bot: me.username, tokenEnd: '…' + token.slice(-4) });
      restart();
      return undefined;
    }

    if (pathname === '/api/admin/parse' && m === 'POST') {
      const body = await readJson(req);
      const { fields, fromPhoto, via, llmError } = await fieldsFor(body.text, body.photos);
      return json(res, 200, { car: toCar(fields), missing: missing(fields), fromPhoto, via, llmError });
    }

    // Фото загружается до публикации: временное имя, при публикации переименуется в «номер-n».
    if (pathname === '/api/admin/photo' && m === 'POST') {
      if (!IMAGE_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim()]) return json(res, 415, { error: 'Нужна картинка JPEG, PNG или WebP' });
      const buf = await readRaw(req, MAX_PHOTO);
      const ext = sniffImage(buf);
      if (!ext) return json(res, 415, { error: 'Это не картинка JPEG, PNG или WebP' });
      fs.mkdirSync(config.photosDir, { recursive: true });
      cleanTmp();
      const name = 'tmp-' + crypto.randomBytes(8).toString('hex') + ext;
      fs.writeFileSync(photoPath(name), buf);
      return json(res, 200, { name });
    }

    // Видео загружается до публикации, как фото: временное имя, при публикации — «номер-v1.mp4».
    if (pathname === '/api/admin/video' && m === 'POST') {
      if (!/^video\//.test(String(req.headers['content-type'] || ''))) return json(res, 415, { error: 'Нужно видео MP4, MOV или WebM' });
      fs.mkdirSync(config.photosDir, { recursive: true });
      cleanTmp();
      const id = crypto.randomBytes(8).toString('hex');
      const part = photoPath(`tmp-${id}.part`);
      const { head, size } = await saveStream(req, part, MAX_VIDEO);
      const ext = sniffVideo(head);
      if (!ext || !size) { fs.unlink(part, () => {}); return json(res, 415, { error: 'Это не видео MP4, MOV или WebM' }); }
      const name = `tmp-${id}${ext}`;
      fs.renameSync(part, photoPath(name));
      return json(res, 200, { name, size });
    }

    if (pathname === '/api/admin/cars' && m === 'GET') {
      return json(res, 200, { cars: readCatalog(config.carsFile).cars });
    }

    if (pathname === '/api/admin/cars' && m === 'POST') {
      const body = await readJson(req);
      const { fields } = await fieldsFor(body.text, body.photos);
      const lack = missing(fields);
      if (lack.length) return json(res, 400, { error: 'Не хватает: ' + lack.join(', ') });
      const catalog = readCatalog(config.carsFile);
      const id = nextId(catalog.cars);
      const photos = [];
      (Array.isArray(body.photos) ? body.photos : []).slice(0, MAX_PHOTOS).forEach((tmp, i) => {
        const base = path.basename(String(tmp));
        if (!/^tmp-[0-9a-f]{16}\.(jpg|png|webp)$/.test(base) || !fs.existsSync(photoPath(base))) return;
        const name = `${id}-${i + 1}${path.extname(base)}`;
        fs.renameSync(photoPath(base), photoPath(name));
        photos.push(PREFIX + name);
      });
      const videos = [];
      (Array.isArray(body.videos) ? body.videos : []).slice(0, MAX_VIDEOS).forEach((tmp) => {
        const base = path.basename(String(tmp));
        if (!VIDEO_RE.test(base) || !fs.existsSync(photoPath(base))) return;
        const name = `${id}-v${videos.length + 1}${path.extname(base)}`;
        fs.renameSync(photoPath(base), photoPath(name));
        videos.push(PREFIX + name);
      });
      const car = { id, status: 'available', publishedAt: now().toISOString().slice(0, 10), ...toCar(fields), photos };
      if (videos.length) car.videos = videos;
      if (!STATUSES.includes(car.status)) car.status = 'available';
      catalog.cars.unshift(car);
      writeCatalog(config.carsFile, catalog, now());
      // Справка о модели и пост в ВК — в фоне, публикация в каталоге уже прошла.
      if (afterPublish) afterPublish.publish(car);
      return json(res, 200, { car });
    }

    // Готовый текст объявления по общему шаблону — для канала, Авито и других площадок.
    const txt = /^\/api\/admin\/cars\/([^/]+)\/text$/.exec(pathname);
    if (txt && m === 'GET') {
      const car = readCatalog(config.carsFile).cars.find((c) => String(c.id) === decodeURIComponent(txt[1]));
      if (!car) return json(res, 404, { error: 'Такой машины уже нет' });
      const link = config.siteUrl ? `${config.siteUrl.replace(/\/?$/, '/')}cars/${encodeURIComponent(car.id)}/` : '';
      const mode = new URL(req.url, 'http://x').searchParams.get('mode') === 'market' ? 'market' : 'channel';
      return json(res, 200, { text: listingText(car, { link, mode }) });
    }

    if (pathname === '/api/admin/render/worker' && m === 'POST' && opts.configureWorker) {
      return json(res, 200, { token: opts.configureWorker() });
    }
    if (pathname === '/api/admin/render' && m === 'GET' && opts.renderJobs) {
      return json(res, 200, { jobs: opts.renderJobs.list(), configured: Boolean(opts.workerToken()) });
    }
    const renderCar = /^\/api\/admin\/cars\/([^/]+)\/render$/.exec(pathname);
    const renderAction = /^\/api\/admin\/render\/([a-f0-9]{32})\/(retry|social)$/.exec(pathname);
    if (m === 'POST' && opts.renderJobs && (renderCar || renderAction)) {
      try {
        if (renderCar) {
          if (!opts.workerToken()) throw new Error('Сначала подключите компьютер с DaVinci в настройках.');
          const car = readCatalog(config.carsFile).cars.find(item => String(item.id) === decodeURIComponent(renderCar[1]));
          if (!car || car.demo || (car.status && car.status !== 'available')) throw new Error('Выберите машину в продаже.');
          const link = new URL('/cars/' + encodeURIComponent(car.id) + '/', config.siteUrl).href;
          return json(res, 200, { job: opts.renderJobs.enqueue(car, opts.buildStoryboard(car, { link })) });
        }
        if (renderAction[2] === 'retry') return json(res, 200, { job: opts.renderJobs.retry(renderAction[1]) });
        const { platform } = await readJson(req);
        if (!['youtube', 'instagram', 'reels-shorts'].includes(platform)) throw new Error('Выберите YouTube Shorts или Instagram Reels.');
        const job = opts.renderJobs.get(renderAction[1]);
        if (!job) throw new Error('Ролик не найден');
        return json(res, 200, { batch: await social.preview(job.carId, { platform, renderId: job.id }) });
      } catch (error) { return json(res, 409, { error: error.message }); }
    }
    if (pathname === '/api/admin/youtube/diagnose' && m === 'POST' && opts.youtube) {
      return json(res, 200, { checks: await opts.youtube.diagnose() });
    }
    if (pathname === '/api/admin/youtube/reauthorize' && m === 'POST' && opts.youtube) {
      try { return json(res, 200, { url: opts.youtube.reauthorize('/app/' + slug() + '/#settings') }); }
      catch (error) { return json(res, 400, { error: error.message }); }
    }
    if (pathname === '/api/admin/youtube' && opts.youtube) {
      if (m === 'GET') return json(res, 200, opts.youtube.status());
      if (m === 'POST') {
        const body = await readJson(req);
        try { return json(res, 200, { url: opts.youtube.start(body, '/app/' + slug() + '/#settings') }); }
        catch (error) { return json(res, 400, { error: error.message }); }
      }
    }

    if (pathname === '/api/admin/threads/test-post' && m === 'POST' && connectedAccounts.threads) {
      try { return json(res, 200, await connectedAccounts.threads.publishTestText()); }
      catch (error) {
        if (error.retryable) return json(res, 202, { retryAfter: error.retryAfter || 30, message: error.message });
        return json(res, 400, { error: error.message });
      }
    }

    const funnel = opts.instagramFunnel;
    if (funnel && pathname === '/api/admin/instagram/funnel') {
      if (m === 'GET') return json(res, 200, { ...funnel.status(siteBase(req)), loginRedirect: funnel.loginRedirect() });
      if (m === 'POST') {
        try { return json(res, 200, funnel.updateSettings(await readJson(req))); }
        catch (error) { return json(res, 400, { error: error.message }); }
      }
    }
    if (funnel && pathname === '/api/admin/instagram/funnel/connectivity' && m === 'GET') {
      return json(res, 200, await funnel.probeLoginNetwork());
    }
    if (funnel && pathname === '/api/admin/instagram/funnel/login' && m === 'POST') {
      try { return json(res, 200, funnel.startLogin(await readJson(req), '/app/' + slug() + '/#settings')); }
      catch (error) { return json(res, 400, { error: error.message }); }
    }
    if (funnel && pathname === '/api/admin/instagram/funnel/subscribe' && m === 'POST') {
      try { return json(res, 200, await funnel.subscribeComments()); }
      catch (error) { return json(res, 400, { error: error.message }); }
    }

    const connection = /^\/api\/admin\/(instagram|threads)(\/diagnose)?$/.exec(pathname);
    if (connection && connectedAccounts[connection[1]]) {
      const account = connectedAccounts[connection[1]];
      if (connection[2] && m === 'POST') {
        try { return json(res, 200, await account.diagnose()); }
        catch (error) { return json(res, 400, { error: error.message }); }
      }
      if (!connection[2] && m === 'GET') return json(res, 200, account.status());
      if (!connection[2] && m === 'POST') {
        const body = await readJson(req);
        try { return json(res, 200, await account.attach(body.accessToken, body.expiresAt, body.loginMode)); }
        catch (error) { return json(res, 400, { error: error.message }); }
      }
    }

    if (pathname === '/api/admin/social' && m === 'GET') {
      if (!social) return json(res, 503, { error: 'Автопостинг не настроен' });
      return json(res, 200, { batches: social.list(), channels: social.channels() });
    }
    const socialPreview = /^\/api\/admin\/cars\/([^/]+)\/social$/.exec(pathname);
    const socialAction = /^\/api\/admin\/social\/([a-f0-9]{16})(?:\/(approve|retry|cancel-schedule))?$/.exec(pathname);
    if ((socialPreview && m === 'POST') || (socialAction && ['GET', 'POST'].includes(m))) {
      if (!social) return json(res, 503, { error: 'Автопостинг не настроен' });
      try {
        let batch;
        if (socialPreview) {
          const body = await readJson(req);
          const platform = ['instagram', 'threads', 'youtube', 'reels-shorts'].includes(body?.platform) ? body.platform : undefined;
          const reelIndex = body?.reelIndex;
          if ((['youtube', 'reels-shorts'].includes(platform) && reelIndex === undefined) ||
            (reelIndex !== undefined && (!['instagram', 'youtube', 'reels-shorts'].includes(platform) || !Number.isInteger(reelIndex) || reelIndex < 0 || reelIndex >= MAX_VIDEOS))) {
            return json(res, 400, { error: 'Выберите MP4 для публикации видео.' });
          }
          batch = await social.preview(decodeURIComponent(socialPreview[1]), { enhance: true, platform, reelIndex });
        }
        else if (m === 'POST' && socialAction[2] === 'approve') {
          const options = await readJson(req);
          batch = social.approve(socialAction[1], options?.scheduledAt);
        }
        else if (m === 'POST' && socialAction[2] === 'cancel-schedule') batch = social.cancelSchedule(socialAction[1]);
        else if (m === 'POST' && socialAction[2] === 'retry') batch = social.retry(socialAction[1]);
        else if (m === 'GET' && !socialAction[2]) batch = social.get(socialAction[1]);
        if (!batch) return json(res, 404, { error: 'Предпросмотр не найден' });
        return json(res, 200, { batch });
      } catch (error) { return json(res, 409, { error: error.message }); }
    }

    // ВКонтакте: подключение через VK ID, ключ вручную, автопостинг вкл/выкл, отключение.
    if (pathname === '/api/admin/vk' && m === 'GET') {
      if (!vk) return json(res, 200, { available: false });
      return json(res, 200, { available: true, ...vk.status(), redirectUri: siteBase(req) + 'api/vk/callback' });
    }
    if (pathname === '/api/admin/vk/connect' && m === 'POST') {
      const body = await readJson(req);
      const clientId = String(body.clientId || '').trim();
      if (!/^\d{5,12}$/.test(clientId)) return json(res, 400, { error: 'ID приложения — число из кабинета id.vk.com' });
      if (!String(body.group || '').trim()) return json(res, 400, { error: 'Укажите группу: ссылку вида https://vk.ru/andoauto' });
      return json(res, 200, { url: vk.authorizeUrl({ clientId, group: body.group, redirectUri: siteBase(req) + 'api/vk/callback' }) });
    }
    if (pathname === '/api/admin/vk/token' && m === 'POST') {
      const body = await readJson(req);
      const token = String(body.token || '').replace(/\s+/g, '');
      if (!/^[\w.-]{20,400}$/.test(token)) return json(res, 400, { error: 'Это не похоже на ключ доступа ВК' });
      try { return json(res, 200, await vk.setToken({ token, group: body.group }).then(() => vk.status())); } catch (e) {
        return json(res, 400, { error: 'ВК не принял ключ: ' + String(e.message).slice(0, 140) + '. Нужен ключ администратора группы с правами wall и photos.' });
      }
    }
    if (pathname === '/api/admin/vk/auto' && m === 'POST') { const body = await readJson(req); return json(res, 200, vk.setAuto(!!body.on)); }
    if (pathname === '/api/admin/vk' && m === 'DELETE') return json(res, 200, vk.disconnect());

    // Опубликовать машину в ВК сейчас или обновить справку о модели.
    // Оценка рынка: для всех машин (в фоне) или для одной (сразу).
    if (pathname === '/api/admin/market/all' && m === 'POST') {
      if (!afterPublish || !afterPublish.estimateAll) return json(res, 400, { error: 'Оценка рынка недоступна' });
      if (!smart.enabled) return json(res, 400, { error: 'Сначала подключите нейросеть в настройках' });
      const cars = readCatalog(config.carsFile).cars.filter((c) => c.status !== 'sold' && !c.demo);
      afterPublish.estimateAll(cars);
      return json(res, 200, { queued: cars.length });
    }
    const mk = /^\/api\/admin\/cars\/([^/]+)\/market$/.exec(pathname);
    if (mk && m === 'POST') {
      if (!smart.enabled) return json(res, 400, { error: 'Сначала подключите нейросеть в настройках' });
      const car = readCatalog(config.carsFile).cars.find((c) => String(c.id) === decodeURIComponent(mk[1]));
      if (!car) return json(res, 404, { error: 'Такой машины уже нет' });
      let updated;
      try { updated = await afterPublish.estimate(car); } catch (e) { return json(res, 400, { error: 'Нейросеть не ответила: ' + String(e.message).slice(0, 140) }); }
      if (!updated) return json(res, 400, { error: 'Не получилось надёжно оценить рынок по этой машине. Проверьте марку, модель, год и пробег.' });
      return json(res, 200, { car: updated });
    }

    const carAct = /^\/api\/admin\/cars\/([^/]+)\/(vk|specs)$/.exec(pathname);
    if (carAct && m === 'POST') {
      const id = decodeURIComponent(carAct[1]);
      const car = readCatalog(config.carsFile).cars.find((c) => String(c.id) === id);
      if (!car) return json(res, 404, { error: 'Такой машины уже нет' });
      let patch;
      if (carAct[2] === 'vk') {
        if (config.socialPreview) return json(res, 409, { error: `Публикации ждут предпросмотра. Откройте бота и отправьте /social ${car.id}, затем подтвердите отправку.` });
        if (!vk || !vk.status().connected) return json(res, 400, { error: 'Сначала подключите ВК в настройках' });
        try { patch = { vk: await vk.postCar(car, `${siteBase(req)}cars/${encodeURIComponent(car.id)}/`) }; } catch (e) {
          return json(res, 400, { error: 'ВК: ' + String(e.message).slice(0, 160) });
        }
      } else {
        if (!specs) return json(res, 400, { error: 'Справка недоступна' });
        try { patch = await specs.lookup(car); } catch (e) { return json(res, 400, { error: 'Нейросеть не ответила: ' + String(e.message).slice(0, 140) }); }
        if (!patch) return json(res, 400, { error: 'Нейросеть не нашла надёжных данных по этой модели. Проверьте марку, модель и год.' });
      }
      const catalog = readCatalog(config.carsFile);
      const target = catalog.cars.find((c) => String(c.id) === id);
      if (target) { Object.assign(target, patch); writeCatalog(config.carsFile, catalog, now()); }
      return json(res, 200, { car: target || car });
    }

    // Видео к уже опубликованной машине: добавить (POST { name }) или убрать все (DELETE).
    const vids = /^\/api\/admin\/cars\/([^/]+)\/videos$/.exec(pathname);
    if (vids && (m === 'POST' || m === 'DELETE')) {
      const catalog = readCatalog(config.carsFile);
      const car = catalog.cars.find((c) => String(c.id) === decodeURIComponent(vids[1]));
      if (!car) return json(res, 404, { error: 'Такой машины уже нет' });
      if (m === 'DELETE') {
        for (const src of car.videos || []) if (src.startsWith(PREFIX)) { try { fs.unlinkSync(photoPath(src)); } catch { /* уже нет */ } }
        delete car.videos;
      } else {
        const body = await readJson(req);
        const base = path.basename(String(body.name || ''));
        if (!VIDEO_RE.test(base) || !fs.existsSync(photoPath(base))) return json(res, 400, { error: 'Видео не загрузилось, попробуйте ещё раз' });
        const list = car.videos || [];
        if (list.length >= MAX_VIDEOS) return json(res, 400, { error: `Не больше ${MAX_VIDEOS} видео на машину` });
        let n = list.length + 1;
        while (list.some((v) => path.basename(v).startsWith(`${car.id}-v${n}.`))) n++;
        const name = `${car.id}-v${n}${path.extname(base)}`;
        fs.renameSync(photoPath(base), photoPath(name));
        car.videos = [...list, PREFIX + name];
      }
      writeCatalog(config.carsFile, catalog, now());
      return json(res, 200, { car });
    }

    const one = /^\/api\/admin\/cars\/([^/]+)$/.exec(pathname);
    if (one && (m === 'PATCH' || m === 'DELETE')) {
      const id = decodeURIComponent(one[1]);
      const catalog = readCatalog(config.carsFile);
      const car = catalog.cars.find((c) => String(c.id) === id);
      if (!car) return json(res, 404, { error: 'Такой машины уже нет' });
      if (m === 'DELETE') {
        catalog.cars = catalog.cars.filter((c) => c !== car);
        writeCatalog(config.carsFile, catalog, now());
        for (const src of [...(car.photos || []), ...(car.videos || [])]) {
          if (src.startsWith(PREFIX)) { try { fs.unlinkSync(photoPath(src)); } catch { /* уже нет */ } }
        }
        return json(res, 200, { ok: true });
      }
      const body = await readJson(req);
      if (Object.hasOwn(body, 'autotekaUrl')) {
        const raw = String(body.autotekaUrl ?? '').trim();
        const report = autotekaUrl(raw);
        if (raw && !report) return json(res, 400, { error: 'Вставьте прямую HTTPS-ссылку на отчёт Автотеки.' });
        if (report) car.autotekaUrl = report; else delete car.autotekaUrl;
      }
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status)) return json(res, 400, { error: 'Неизвестный статус' });
        car.status = body.status;
      }
      if (body.price !== undefined) {
        const price = Math.round(Number(String(body.price).replace(/\s/g, '')));
        if (!(price > 0 && price < 1e9)) return json(res, 400, { error: 'Проверьте цену' });
        car.price = price;
        // Цена поменялась — отметка «ниже рынка» пересчитывается по уже сделанной оценке.
        if (car.marketEstimate && car.marketEstimate.price) {
          if (price < car.marketEstimate.price) car.marketPrice = car.marketEstimate.price; else delete car.marketPrice;
        }
      }
      // Рыночная цена: по ней на сайте и в приложении стоит отметка «Отличная / Хорошая цена». 0 — убрать.
      if (body.marketPrice !== undefined) {
        const mp = Math.round(Number(String(body.marketPrice).replace(/\s/g, '')));
        if (!mp) delete car.marketPrice;
        else if (mp > 0 && mp < 1e9) car.marketPrice = mp;
        else return json(res, 400, { error: 'Проверьте рыночную цену' });
      }
      writeCatalog(config.carsFile, catalog, now());
      return json(res, 200, { car });
    }

    if (pathname === '/api/admin/cleardemo' && m === 'POST') {
      const catalog = readCatalog(config.carsFile);
      const before = catalog.cars.length;
      catalog.cars = catalog.cars.filter((c) => !c.demo);
      writeCatalog(config.carsFile, catalog, now());
      return json(res, 200, { removed: before - catalog.cars.length });
    }

    if (pathname === '/api/admin/leads' && m === 'GET') return json(res, 200, { leads: leadsList(300, { includePhotos: true }), stages: LEAD_STAGES });

    const leadPhoto = /^\/api\/admin\/leads\/(\d+)\/photos\/([1-3]\.jpg)$/.exec(pathname);
    if (leadPhoto && m === 'GET') {
      try {
        const row = fs.readFileSync(config.leadsLog, 'utf8').split('\n')[Number(leadPhoto[1])];
        const file = leadPhotoPath(config.leadsLog, JSON.parse(row).photoKey, leadPhoto[2]);
        const photo = file && fs.readFileSync(file);
        if (photo) {
          res.writeHead(200, { ...PRIVATE, 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff' });
          res.end(photo);
          return;
        }
      } catch { /* Фото или заявка удалены. */ }
      return json(res, 404, { error: 'Фото не найдено.' });
    }

    const lead = /^\/api\/admin\/leads\/(\d+)$/.exec(pathname);
    if (lead && m === 'PATCH') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'Укажите этап заявки.' });
      const id = lead[1];
      const current = leadsList(Infinity).find(item => item.id === id);
      if (!current) return json(res, 404, { error: 'Заявка не найдена.' });
      const stage = body.stage ?? (body.done === true ? 'handled' : body.done === false ? 'new' : null);
      if (!Object.hasOwn(LEAD_STAGES, stage)) return json(res, 400, { error: 'Неизвестный этап заявки.' });
      const offer = body.offer ?? null;
      const margin = body.margin ?? null;
      if (offer !== null && (current.type !== 'sell' || !Number.isSafeInteger(offer) || offer < 0 || offer > 1e9)) {
        return json(res, 400, { error: 'Проверьте предварительную оценку выкупа.' });
      }
      if (margin !== null && (!['buy', 'sell'].includes(current.type) || !Number.isSafeInteger(margin) || Math.abs(margin) > 1e9)) {
        return json(res, 400, { error: 'Проверьте сумму маржи.' });
      }
      let st = { done: {} };
      try { st = JSON.parse(fs.readFileSync(leadsStateFile, 'utf8')); } catch { /* первая отметка */ }
      st.done = st.done || {};
      st.progress = st.progress || {};
      st.progress[id] = { stage, offer: Object.hasOwn(body, 'offer') ? offer : current.offer ?? null,
        margin: Object.hasOwn(body, 'margin') ? margin : current.margin ?? null, stageUpdatedAt: now().toISOString() };
      delete st.done[id];
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(leadsStateFile + '.tmp', JSON.stringify(st), { mode: 0o600 });
      fs.renameSync(leadsStateFile + '.tmp', leadsStateFile);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'Нет такого действия' });
  }

  function serveUi(res, file, type) {
    fs.readFile(path.join(UI_DIR, file), (err, data) => {
      if (err) { res.writeHead(404, PRIVATE); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': type, ...PRIVATE });
      res.end(data);
    });
  }

  return {
    // true — запрос обработан админкой; false — это не админка, дальше обычная раздача файлов (и 404).
    handle(req, res, pathname) {
      const key = slug();
      if (!key) return false;
      const base = '/' + key;
      if (pathname === base) { res.writeHead(308, { Location: base + '/', ...PRIVATE }); res.end(); return true; }
      if (!pathname.startsWith(base + '/')) return false;
      const sub = pathname.slice(base.length);
      if (sub.startsWith('/api/')) {
        route(req, res, '/api/admin/' + sub.slice(5)).catch((err) => json(res, err.status || 500, { error: err.status === 413 ? 'Файл слишком большой' : 'Ошибка сервера' }));
        return true;
      }
      const ui = UI_FILES[sub];
      if (ui && req.method === 'GET') { serveUi(res, ui[0], ui[1]); return true; }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...PRIVATE });
      res.end('Not found');
      return true;
    }
  };
}

module.exports = { createAdmin };
