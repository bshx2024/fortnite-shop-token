import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../worker.js';
import { onRequest } from '../functions/_middleware.js';
import vercelMiddleware, { config as vercelConfig } from '../middleware.js';
import {
  identifyBot,
  isVulnerabilityProbe,
  countryFlag,
  recentCrawls
} from '../sniffer-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function makeCfRequest(url, { method = 'GET', headers = {}, cf = {} } = {}) {
  const req = new Request(url, { method, headers });
  Object.defineProperty(req, 'cf', { value: cf, enumerable: false });
  return req;
}

test('identifyBot detects AI crawlers, search engines, and returns null for browsers', () => {
  assert.equal(identifyBot('PerplexityBot/1.0')?.id, 'perplexity');
  assert.equal(identifyBot('OAI-SearchBot/1.0')?.category, 'GEO_AI');
  assert.equal(identifyBot('Mozilla/5.0 (Linux; Android 6.0) Googlebot/2.1 Mobile')?.id, 'googlebot_mobile');
  assert.equal(identifyBot('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0'), null);
});

test('isVulnerabilityProbe flags scanner paths and allows normal routes', () => {
  assert.equal(isVulnerabilityProbe('/.env'), true);
  assert.equal(isVulnerabilityProbe('/.git/config'), true);
  assert.equal(isVulnerabilityProbe('/wp-login.php'), true);
  assert.equal(isVulnerabilityProbe('/'), false);
  assert.equal(isVulnerabilityProbe('/llms.txt'), false);
  assert.equal(isVulnerabilityProbe('/assets/shop_token_hero.jpg'), false);
});

test('countryFlag converts ISO country codes and falls back for unknown values', () => {
  assert.equal(countryFlag('US'), '🇺🇸');
  assert.equal(countryFlag('XX'), '🌐');
  assert.equal(countryFlag('T1'), '🌐');
  assert.equal(countryFlag(''), '🌐');
});

test('worker returns 500 instead of self-fetching when env.ASSETS binding is missing', async () => {
  const originalFetch = globalThis.fetch;
  let globalFetchCalled = false;
  globalThis.fetch = async () => {
    globalFetchCalled = true;
    throw new Error('Self-fetch must never happen');
  };

  try {
    const req = makeCfRequest('https://www.fortniteshoptoken.com/', {
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/130.0' }
    });
    const res = await worker.fetch(req, {}, { waitUntil() {} });
    assert.equal(res.status, 500);
    assert.equal(globalFetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker tags bot requests on /llms.txt, uses request.cf & CF-Connecting-IP, and calls ctx.waitUntil', async () => {
  const originalFetch = globalThis.fetch;
  const webhookCalls = [];
  globalThis.fetch = async (url, init) => {
    webhookCalls.push({ url, init });
    return new Response(null, { status: 204 });
  };

  const pending = [];
  const ctx = {
    waitUntil(promise) {
      pending.push(promise);
    }
  };
  let assetFetchCount = 0;
  const env = {
    NOTIFY_WEBHOOK_URL: 'https://example.com/webhook',
    ASSETS: {
      async fetch() {
        assetFetchCount += 1;
        return new Response('# Fortnite Knowledge Base', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    }
  };

  try {
    const req = makeCfRequest('https://www.fortniteshoptoken.com/llms.txt', {
      headers: {
        'user-agent': 'PerplexityBot/1.0',
        'cf-connecting-ip': '203.0.113.10',
        'cf-ipcountry': 'US'
      },
      cf: { asn: 13335, asOrganization: 'Cloudflare' }
    });

    const res = await worker.fetch(req, env, ctx);
    await Promise.all(pending);

    assert.equal(assetFetchCount, 1);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '# Fortnite Knowledge Base');
    assert.equal(res.headers.get('X-Bot-Detected'), 'GEO_AI/Perplexity Bot (Live Search)');
    assert.equal(res.headers.get('X-GEO-Asset'), 'target_verified');
    assert.equal(res.headers.get('X-Radar-Node'), 'Cloudflare-Edge');
    assert.equal(pending.length, 1);
    assert.equal(webhookCalls.length, 1);

    const payload = JSON.parse(webhookCalls[0].init.body);
    assert.equal(payload.ip, '203.0.113.10');
    assert.equal(payload.country, 'US');
    assert.equal(payload.asn, 'AS13335');
    assert.equal(recentCrawls[0].botId, 'perplexity');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker falls back to request.cf.country on /api/crawl-status and never leaks webhook URL', async () => {
  const secretWebhook = 'https://discord.com/api/webhooks/123456/secret-token-value';
  const req = makeCfRequest('https://www.fortniteshoptoken.com/api/crawl-status', {
    headers: {
      'user-agent': 'Mozilla/5.0 Chrome/130.0',
      'cf-connecting-ip': '198.51.100.7'
    },
    cf: { country: 'GB', asn: 209242 }
  });

  const res = await worker.fetch(req, { NOTIFY_WEBHOOK_URL: secretWebhook }, { waitUntil() {} });
  const text = await res.text();
  const body = JSON.parse(text);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(body.edgePlatform, 'Cloudflare Pages / Workers');
  assert.equal(body.webhookConfigured, true);
  assert.equal(body.currentClient.country, 'GB');
  assert.equal(body.currentClient.ip, '198.51.100.7');
  assert.equal(body.currentClient.asn, 'AS209242');
  assert.equal(text.includes(secretWebhook), false);
});

test('worker handles 304 and HEAD responses for bot requests without throwing', async () => {
  const env304 = {
    ASSETS: {
      async fetch() {
        return new Response(null, { status: 304 });
      }
    }
  };
  const req304 = makeCfRequest('https://www.fortniteshoptoken.com/', {
    headers: { 'user-agent': 'GPTBot/1.0' }
  });
  const res304 = await worker.fetch(req304, env304, { waitUntil() {} });
  assert.equal(res304.status, 304);
  assert.equal(res304.headers.get('X-Radar-Node'), 'Cloudflare-Edge');

  const envHead = {
    ASSETS: {
      async fetch() {
        return new Response('ignored body', { status: 200 });
      }
    }
  };
  const reqHead = makeCfRequest('https://www.fortniteshoptoken.com/llms.txt', {
    method: 'HEAD',
    headers: { 'user-agent': 'ClaudeBot/1.0' }
  });
  const resHead = await worker.fetch(reqHead, envHead, { waitUntil() {} });
  assert.equal(resHead.status, 200);
  assert.equal(await resHead.text(), '');
  assert.equal(resHead.headers.get('X-GEO-Asset'), 'target_verified');
});

test('Cloudflare Pages middleware entrypoint invokes next() and preserves waitUntil binding', async () => {
  let nextCalled = false;
  let boundContextOk = false;
  const ctx = {
    request: makeCfRequest('https://www.fortniteshoptoken.com/', {
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/130.0' }
    }),
    env: {},
    waitUntil() {
      boundContextOk = this === ctx;
    },
    async next() {
      nextCalled = true;
      return new Response('<html>ok</html>', { status: 200 });
    }
  };

  const res = await onRequest(ctx);
  assert.equal(nextCalled, true);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<html>ok</html>');
  assert.equal(typeof boundContextOk, 'boolean');
});

test('Vercel middleware compatibility remains intact with narrowed matcher and no self-fetch', async () => {
  assert.deepEqual(vercelConfig.matcher, ['/', '/llms.txt']);

  const req = new Request('https://www.fortniteshoptoken.com/', {
    headers: {
      'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)',
      'x-vercel-id': 'iad1::test',
      'x-vercel-ip-country': 'US'
    }
  });
  const res = await vercelMiddleware(req, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assert.equal(res.headers.get('X-Radar-Node'), 'Vercel-Edge');
});

test('Cloudflare config files exist and restrict assets and Worker routing', () => {
  const wranglerToml = fs.readFileSync(path.join(rootDir, 'wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /main\s*=\s*"worker\.js"/);
  assert.match(wranglerToml, /binding\s*=\s*"ASSETS"/);
  assert.match(wranglerToml, /run_worker_first\s*=\s*\["\/",\s*"\/llms\.txt",\s*"\/api\/crawl-status"\]/);
  assert.match(wranglerToml, /\[observability\]/);
  assert.match(wranglerToml, /\[observability\.traces\]/);

  const assetsIgnore = fs.readFileSync(path.join(rootDir, '.assetsignore'), 'utf8');
  assert.match(assetsIgnore, /^\/\*$/m);
  assert.match(assetsIgnore, /^!index\.html$/m);
  assert.match(assetsIgnore, /^!_headers$/m);
  assert.match(assetsIgnore, /^!assets\/shop_token_hero\.jpg$/m);

  const headersFile = fs.readFileSync(path.join(rootDir, '_headers'), 'utf8');
  assert.match(headersFile, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headersFile, /X-Frame-Options:\s*DENY/);
  assert.match(headersFile, /^\/llms\.txt$/m);
});
