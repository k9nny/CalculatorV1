'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp, readConfig } = require('../server/server');
const { createInstagramFunnel, matchKeyword, verifySignature } = require('../server/instagram-funnel');

function makeTempConfig(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ando-ig-funnel-'));
  const carsFile = path.join(dir, 'cars.json');
  fs.writeFileSync(carsFile, JSON.stringify({ cars: [] }));
  return {
    dir,
    config: {
      ...readConfig({}),
      carsFile,
      photosDir: path.join(dir, 'photos'),
      leadsLog: path.join(dir, 'leads.jsonl'),
      siteUrl: 'https://andoauto.ru',
      postTelegramChannel: '@andoavtomsk',
      instagramUserId: '17841400000000001',
      instagramAccessToken: 'IG_TEST_LONG_LIVED_TOKEN',
      instagramTokenExpiresAt: '2027-01-01T00:00:00Z',
      instagramAppSecret: 'test-meta-app-secret',
      instagramWebhookVerifyToken: 'verify-ando-123',
      ...extra
    }
  };
}

function sign(body, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

async function startServer(config, deps = {}) {
  const server = createApp(config, deps);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('instagram funnel: matchKeyword handles case, punctuation, yo/e and rejects partial words', () => {
  assert.equal(matchKeyword('Хочу КАТАЛОГ!!', ['каталог', 'цена']), 'каталог');
  assert.equal(matchKeyword('Можно цену, пожалуйста?', ['каталог', 'цену']), 'цену');
  assert.equal(matchKeyword('Ещё хочу посмотреть', ['еще']), 'еще');
  assert.equal(matchKeyword('каталогизация не должна срабатывать', ['каталог']), null);
  assert.equal(matchKeyword('Классная тачка!', ['каталог', 'цена']), null);
});

test('instagram funnel: GET webhook verifies hub.verify_token and rejects wrong token', async () => {
  const { dir, config } = makeTempConfig();
  const srv = await startServer(config);
  try {
    const ok = await fetch(`${srv.base}/api/instagram/webhook?hub.mode=subscribe&hub.verify_token=verify-ando-123&hub.challenge=987654321`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '987654321');

    const bad = await fetch(`${srv.base}/api/instagram/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=987654321`);
    assert.equal(bad.status, 403);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('instagram funnel: POST webhook enforces signature, sends Private Reply DM with site+TG+car link, deduplicates retries and ignores own comments', async () => {
  const { dir, config } = makeTempConfig();
  const calls = [];
  const mockTransport = async (req) => {
    calls.push(req);
    if (req.url.endsWith('/messages')) {
      return { status: 200, body: JSON.stringify({ recipient_id: '999', message_id: 'm_1001' }) };
    }
    if (req.url.endsWith('/replies')) {
      return { status: 200, body: JSON.stringify({ id: 'r_2001' }) };
    }
    return { status: 404, body: '{}' };
  };

  fs.writeFileSync(path.join(dir, 'instagram.json'), JSON.stringify({
    instagramUserId: config.instagramUserId, instagramUsername: 'ando.auto', instagramAccessToken: config.instagramAccessToken,
    instagramUnifiedLogin: true
  }));
  // Pre-seed funnel enabled + public reply enabled
  fs.writeFileSync(path.join(dir, 'instagram-funnel.json'), JSON.stringify({
    settings: {
      enabled: true,
      keywords: ['каталог', 'цена'],
      telegramUrl: 'https://t.me/andoavtomsk',
      publicReplyEnabled: true,
      publicReplyText: 'Отправили ссылку в директ!'
    },
    processed: [],
    events: []
  }));

  // Mock social batch linking media id 5550001 to car 107
  fs.writeFileSync(path.join(dir, 'social.json'), JSON.stringify({
    batches: [{
      id: 'abcdef0123456789',
      carId: '107',
      revision: 'rev1',
      assetKey: 'video:sha',
      approved: true,
      jobs: [{
        key: 'instagram:17841400000000001',
        name: 'Instagram',
        status: 'posted',
        receipt: { id: '5550001', url: 'https://www.instagram.com/reel/abc/' }
      }]
    }]
  }));

  const srv = await startServer(config, { instagramTransport: mockTransport });
  try {
    const payload = JSON.stringify({
      object: 'instagram',
      entry: [{
        id: config.instagramUserId,
        changes: [
          // Own comment -> must be ignored
          {
            field: 'comments',
            value: { id: 'c_self', text: 'каталог', from: { id: config.instagramUserId, username: 'andoauto' }, media: { id: '5550001' } }
          },
          // Non-matching comment -> must be ignored
          {
            field: 'comments',
            value: { id: 'c_other', text: 'Отличный ролик!', from: { id: '777', username: 'viewer1' }, media: { id: '5550001' } }
          },
          // Matching comment -> must send DM + public reply
          {
            field: 'comments',
            value: { comment_id: 'c_match_1', text: 'Хочу каталог!', from: { id: '888', username: 'buyer_ivan' }, media: { id: '5550001', media_product_type: 'REELS' } }
          }
        ]
      }]
    });

    // Missing/invalid signature -> 403
    const badSig = await fetch(`${srv.base}/api/instagram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) },
      body: payload
    });
    assert.equal(badSig.status, 403);
    assert.equal(calls.length, 0);

    // Valid signature -> sends DM and public reply
    const ok = await fetch(`${srv.base}/api/instagram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(payload, config.instagramAppSecret) },
      body: payload
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.sent, 1);
    assert.equal(calls.length, 2);

    const dmCall = calls[0];
    assert.equal(dmCall.url, 'https://graph.facebook.com/v27.0/17841400000000001/messages');
    const dmBody = JSON.parse(dmCall.body);
    assert.deepEqual(dmBody.recipient, { comment_id: 'c_match_1' });
    assert.match(dmBody.message.text, /https:\/\/andoauto\.ru\/app\//);
    assert.ok(dmBody.message.text.includes(config.phoneLabel));
    assert.match(dmBody.message.text, /https:\/\/t\.me\/andoavtomsk/);
    assert.match(dmBody.message.text, /https:\/\/andoauto\.ru\/cars\/107\//);

    const replyCall = calls[1];
    assert.equal(replyCall.url, 'https://graph.facebook.com/v27.0/c_match_1/replies');

    // Duplicate webhook delivery -> deduplicated, no new API calls
    const dup = await fetch(`${srv.base}/api/instagram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(payload, config.instagramAppSecret) },
      body: payload
    });
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).sent, 0);
    assert.equal(calls.length, 2);
    const restarted = await startServer({ ...config, leadsLog: path.join(dir, '.', 'leads.jsonl') + '.restart' }, { instagramTransport: mockTransport });
    try {
      const afterRestart = await fetch(restarted.base + '/api/instagram/webhook', {
        method: 'POST', headers: { 'X-Hub-Signature-256': sign(payload, config.instagramAppSecret) }, body: payload
      });
      assert.equal((await afterRestart.json()).sent, 0);
      assert.equal(calls.length, 2);
    } finally { await restarted.close(); }
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('instagram funnel: verifySignature validates HMAC-SHA256', () => {
  const raw = Buffer.from('{"hello":"world"}');
  const sig = sign(raw, 'my-secret');
  assert.equal(verifySignature(raw, sig, 'my-secret'), true);
  assert.equal(verifySignature(raw, sig, 'other-secret'), false);
  assert.equal(verifySignature(raw, 'bad', 'my-secret'), false);
});


test('Instagram: Unified Login подписывает comments, разрешает только Reels и не отвечает публично без ID Директа', async () => {
  const { dir, config } = makeTempConfig();
  const account = { ...config, instagramUnifiedLogin: true, instagramApiVersion: 'v27.0' };
  const instagram = { publisherConfig: () => account, status: () => ({ connected: true }) };
  const calls = [];
  const funnel = createInstagramFunnel({ config, instagram, log: () => {}, transport: async req => {
    calls.push(req);
    if (req.url.endsWith('/subscribed_apps')) return { status: 200, body: { success: true } };
    if (req.url.endsWith('/1234?fields=media_product_type')) return { status: 200, body: { media_product_type: 'REELS' } };
    if (req.url.endsWith('/messages')) return { status: 200, body: {} };
    throw new Error('Unexpected request');
  } });
  try {
    const status = funnel.updateSettings({ enabled: true });
    assert.equal(status.settings.hasVerifyToken, true);
    assert.equal('verifyToken' in status.settings, false);
    assert.equal(JSON.stringify(status).includes(config.instagramAppSecret), false);
    assert.deepEqual(await funnel.subscribeComments(), { subscribed: true, field: 'comments' });
    assert.equal(calls[0].url, 'https://graph.facebook.com/v27.0/' + account.instagramUserId + '/subscribed_apps');
    assert.equal(calls[0].body, 'subscribed_fields=comments');
    assert.equal(calls[0].headers.Authorization, 'Bearer ' + account.instagramAccessToken);
    const value = { comment_id: '12345', text: 'КАТАЛОГ', media: { id: '1234' } };
    const delivery = (id, comment) => ({ object: 'instagram', entry: [{ id, changes: [{ field: 'comments', value: comment }] }] });
    await funnel.processWebhookPayload(delivery('99',value));
    await funnel.processWebhookPayload(delivery(account.instagramUserId, { ...value, media: { id: '1234', media_product_type: 'FEED' } }));
    assert.equal(calls.length, 1);
    assert.equal((await funnel.processWebhookPayload(delivery(account.instagramUserId,value))).sent, 0);
    assert.equal(calls.length, 3);
    await funnel.processWebhookPayload(delivery(account.instagramUserId,value));
    assert.equal(calls.length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('Instagram OAuth: code exchange only after correct state; credentials never returned to browser', async () => {
  const { dir, config } = makeTempConfig();
  let attached;
  let callCount = 0;
  const instagram = { attach: async (...args) => { attached = args; } };
  const funnel = createInstagramFunnel({ config, instagram, transport: async req => {
    callCount++;
    const url = new URL(req.url);
    assert.equal(url.origin + url.pathname, 'https://graph.facebook.com/v27.0/oauth/access_token');
    assert.equal(url.searchParams.get('code'), 'meta-test-code');
    assert.equal(url.searchParams.get('client_secret'), config.instagramAppSecret);
    return { status: 200, body: { access_token: 'META_TEST_TOKEN' } };
  } });
  try {
    const start = funnel.startLogin({ appId: '1234567', configId: '987654321' }, '/app/example/#settings');
    const auth = new URL(start.url);
    assert.equal(auth.origin, 'https://www.facebook.com');
    assert.equal(auth.searchParams.get('redirect_uri'), 'https://andoauto.ru/api/instagram/callback');
    assert.ok(!start.url.includes(config.instagramAppSecret));
    await assert.rejects(() => funnel.finishLogin(new URLSearchParams({ state: 'wrong', code: 'meta-test-code' })), /устарела/);
    assert.equal(callCount, 0);
    const callback = new URLSearchParams({ state: auth.searchParams.get('state'), code: 'meta-test-code' });
    assert.equal(await funnel.finishLogin(callback), '/app/example/#settings');
    assert.deepEqual(attached.slice(0, 3), ['META_TEST_TOKEN', '', 'unified']);
    assert.equal(attached[3].expectedUsername, 'ando.auto');
    await assert.rejects(() => funnel.finishLogin(callback), /устарела/);
    assert.equal(callCount, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Instagram Graph API relay: routes probe, OAuth, account lookup, publishing check, subscribe, DM and reply via configured HTTPS relay', async () => {
  const { dir, config } = makeTempConfig();
  const seenUrls = [];
  const relay = 'https://ando-meta.example.workers.dev';
  const mockTransport = async (req) => {
    seenUrls.push(`${req.method || 'GET'} ${req.url}`);
    const u = new URL(req.url);
    assert.equal(u.origin, relay);
    if (u.pathname === '/v27.0/oauth/access_token') {
      if (!u.searchParams.get('code')) return { status: 400, body: { error: { code: 101 } } };
      return { status: 200, body: { access_token: 'RELAY_META_TOKEN_1234567890', expires_in: 3600 } };
    }
    if (u.pathname === '/v27.0/me/assigned_instagram_accounts') {
      return { status: 200, body: { data: [{ id: '17841400000000001', username: 'ando.auto' }] } };
    }
    if (u.pathname === '/v27.0/17841400000000001/content_publishing_limit') {
      return { status: 200, body: { data: [{ quota_usage: 0 }] } };
    }
    if (u.pathname === '/v27.0/17841400000000001/subscribed_apps') {
      return { status: 200, body: { success: true } };
    }
    if (u.pathname === '/v27.0/17841400000000001/messages') {
      return { status: 200, body: { message_id: 'm_relay_1' } };
    }
    if (u.pathname === '/v27.0/c_relay_1/replies') {
      return { status: 200, body: { id: 'r_relay_1' } };
    }
    throw new Error('Unexpected URL: ' + req.url);
  };

  const { createMetaSettings } = require('../server/meta-settings');
  let funnel;
  const instagram = createMetaSettings(config, 'instagram', {
    request: mockTransport,
    graphOrigin: () => funnel.graphOrigin()
  });
  funnel = createInstagramFunnel({ config, instagram, transport: mockTransport, log: () => {} });
  try {
    assert.throws(() => funnel.updateSettings({ graphApiBase: 'http://insecure.example' }), /Адрес посредника Meta/);
    assert.throws(() => funnel.updateSettings({ graphApiBase: 'https://ando-meta.example.workers.dev/path' }), /Адрес посредника Meta/);

    const st = funnel.updateSettings({ graphApiBase: relay + '/' });
    assert.equal(st.settings.graphApiBase, relay);

    const probe = await funnel.probeLoginNetwork();
    assert.deepEqual(probe, { graphResponded: true, httpStatus: 400, viaRelay: true });

    const start = funnel.startLogin({ appId: '1733413504885262', configId: '1662636628666486' }, '/app/example/#settings');
    const state = new URL(start.url).searchParams.get('state');
    await funnel.finishLogin(new URLSearchParams({ state, code: 'code-ok' }));
    assert.equal(instagram.status().connected, true);
    assert.equal(instagram.status().username, 'ando.auto');

    funnel.updateSettings({ enabled: true });
    assert.deepEqual(await funnel.subscribeComments(), { subscribed: true, field: 'comments' });

    for (const variant of ['каталог', 'Каталог', 'КАТАЛОГ']) {
      assert.equal(matchKeyword(variant, ['каталог']), 'каталог');
    }
    const res = await funnel.processWebhookPayload({
      object: 'instagram',
      entry: [{ id: '17841400000000001', changes: [{ field: 'comments', value: {
        comment_id: 'c_relay_1', text: 'Каталог', from: { id: '555', username: 'client1' },
        media: { id: '999', media_product_type: 'REELS' }
      } }] }]
    });
    assert.equal(res.sent, 1);
    assert.ok(seenUrls.every(u => u.includes(relay)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
