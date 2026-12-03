'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { transport, check, numericId } = require('./social-platforms/common');
const { createMetaToken } = require('./social-platforms/tokens');
const { createThreadsPublisher } = require('./social-platforms/meta');

const platforms = {
  instagram: { label: 'Instagram', origin: 'https://graph.instagram.com', version: 'v27.0', fields: 'user_id,username', limit: 'content_publishing_limit' },
  threads: { label: 'Threads', origin: 'https://graph.threads.com', version: 'v1.0', fields: 'id,username', limit: 'threads_publishing_limit' }
};

function createMetaSettings(config, platform, { request = transport, now = () => new Date(), graphOrigin = null } = {}) {
  const spec = platforms[platform];
  const file = path.join(path.dirname(config.leadsLog), platform + '.json');
  const unifiedOrigin = () => {
    const custom = typeof graphOrigin === 'function' ? graphOrigin() : config.instagramGraphApiBase;
    return String(custom || '').trim().replace(/\/+$/, '') || 'https://graph.facebook.com';
  };
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function status() {
    const state = read();
    return state ? { connected: true, username: state[platform + 'Username'], accountId: state[platform + 'UserId'],
      expiresAt: state[platform + 'TokenExpiresAt'], checkedAt: state.checkedAt } : { connected: false };
  }
  function publisherConfig() {
    const state = read();
    if (!state) return null;
    const base = { ...config, ...state, [platform + 'ApiVersion']: spec.version };
    if (platform === 'instagram' && state.instagramUnifiedLogin) base.instagramGraphApiBase = unifiedOrigin();
    return base;
  }
  async function get(origin, token, endpoint, fields, stage) {
    const url = new URL(origin + '/' + spec.version + '/' + endpoint);
    url.searchParams.set('fields', fields);
    try {
      return check(await request({ url: url.href, timeoutMs: 10000, headers: { Authorization: 'Bearer ' + token } }), spec.label, stage).body;
    } catch (error) {
      if (platform === 'instagram') error.oauthStage = (endpoint === 'me/assigned_instagram_accounts') ? 'accountLookup' :
        (stage === 'проверка права публикации' ? 'publishing' : 'profile');
      throw error;
    }
  }
  async function verifyPublishing(origin, token, id) {
    const quota = await get(origin, token, id + '/' + spec.limit, 'quota_usage', 'проверка права публикации');
    if (!Array.isArray(quota?.data) || !quota.data.length) throw new Error(spec.label + ' не подтвердил доступ к публикациям.');
  }
  async function diagnose() {
    const settings = publisherConfig();
    if (!settings) throw new Error('Сначала подключите ' + spec.label + '.');
    const token = await createMetaToken(settings, platform, { transport: request, now }).get();
    const origin = settings.instagramUnifiedLogin && platform === 'instagram' ? unifiedOrigin() : spec.origin;
    await verifyPublishing(origin, token, numericId(settings[platform + 'UserId'], spec.label));
    return status();
  }
  async function publishTestText() {
    const settings = publisherConfig();
    if (platform !== 'threads' || !settings) throw new Error('Сначала подключите Threads.');
    const publisher = createThreadsPublisher(settings, { transport: request, now });
    const payload = publisher.prepare({ text: 'ANDO AUTO. Проверка публикации через API Threads.' });
    const receipt = await publisher.post(payload, { approved: true });
    return { ...receipt, username: settings.threadsUsername };
  }
  async function attach(raw, expiry, loginMode, { expectedUsername, canSave } = {}) {
    const accessToken = String(raw || '').trim();
    if (!/^[\w.-]{16,4096}$/.test(accessToken)) throw new Error('Вставьте ' + spec.label + ' User Access Token.');
    let expiresAt = '';
    if (expiry) {
      const date = Date.parse(expiry);
      if (!Number.isFinite(date) || date <= now().getTime()) throw new Error('Укажите будущую дату истечения токена.');
      expiresAt = new Date(date).toISOString();
    }
    if (loginMode !== undefined && (platform !== 'instagram' || !['unified', 'instagram'].includes(loginMode))) {
      throw new Error('Неверный тип подключения Instagram.');
    }
    let origin = spec.origin;
    let profile;
    if (loginMode !== 'unified') {
      try {
        profile = await get(origin, accessToken, 'me', spec.fields, 'проверка профиля');
      } catch (error) {
        if (loginMode || platform !== 'instagram' || ![100, 190].includes(error.code)) throw error;
      }
    }
    if (!profile && platform === 'instagram') {
      origin = unifiedOrigin();
      const accounts = await get(origin, accessToken, 'me/assigned_instagram_accounts', 'id,username', 'проверка единого входа');
      if (accounts?.data?.length !== 1 || accounts.paging?.next) {
        throw new Error('В Meta предоставьте приложению доступ ровно к одному аккаунту Instagram.');
      }
      [profile] = accounts.data;
    }
    const id = numericId(profile?.user_id || profile?.id, spec.label);
    if (!/^[\w.]{1,30}$/.test(profile?.username || '')) throw new Error(spec.label + ' не вернул имя профиля.');
    if (expectedUsername && profile.username.toLowerCase() !== expectedUsername.toLowerCase()) {
      throw new Error('Выберите только нужный Instagram-аккаунт в Meta: @' + expectedUsername);
    }
    await verifyPublishing(origin, accessToken, id);
    if (canSave && !canSave()) throw new Error('Начато другое подключение Instagram. Завершите последний вход из CRM.');
    const state = { [platform + 'UserId']: id, [platform + 'Username']: profile.username,
      [platform + 'AccessToken']: accessToken, [platform + 'TokenExpiresAt']: expiresAt, checkedAt: now().toISOString() };
    if (platform === 'instagram') state.instagramUnifiedLogin = origin !== spec.origin;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    return status();
  }
  return { status, attach, diagnose, publishTestText, publisherConfig };
}

module.exports = { createMetaSettings };
