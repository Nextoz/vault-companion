// ADR-0073: the AI caps hold across Worker isolates. Synthetic data only.
import { exportJWK, exportPKCS8, generateKeyPair, createLocalJWKSet, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDailyCap } from './daily-cap.ts';
import { createProductionApp, type Env } from './index.ts';

function fakeKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    get: async (key: string) => { const v = data.get(key); return v === undefined ? null : JSON.parse(v) as unknown; },
    put: async (key: string, value: string) => { data.set(key, value); },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('createDailyCap', () => {
  it('shares one count between isolates and starts again the next UTC day', async () => {
    let now = Date.parse('2026-12-28T10:00:00Z');
    const kv = fakeKv();
    const isolate = () => createDailyCap({ name: 'x', limit: 3, now: () => now, kv });
    const [a, b] = [isolate(), isolate()];
    expect([await a.allow(), await b.allow(), await a.allow(), await b.allow(), await isolate().allow()]).toEqual([true, true, true, false, false]);
    expect(JSON.parse(kv.data.get('ai-daily-cap:x')!)).toEqual({ day: '2026-12-28', used: 3 });
    now += 86_400_000;
    expect(await b.allow()).toBe(true);
    expect(JSON.parse(kv.data.get('ai-daily-cap:x')!)).toEqual({ day: '2026-12-29', used: 1 });
  });

  it('keeps separate counts per feature', async () => {
    const kv = fakeKv();
    expect(await createDailyCap({ name: 'x', limit: 1, kv }).allow()).toBe(true);
    expect(await createDailyCap({ name: 'y', limit: 1, kv }).allow()).toBe(true);
  });

  it.each([
    ['no KV', undefined],
    ['failing KV', { get: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } }],
    ['unreadable count', { get: async () => ({ day: 1, used: 'many' }), put: async () => {} }],
  ])('still caps this isolate with %s, also for parallel calls', async (_name, kv) => {
    const cap = createDailyCap({ name: 'x', limit: 2, kv });
    const results = await Promise.all([cap.allow(), cap.allow(), cap.allow()]);
    expect(results.filter(Boolean)).toHaveLength(2);
  });
});

it('production refuses Ask Jev when another isolate has spent the day, before any paid call', async () => {
  const kp = await generateKeyPair('RS256', { extractable: true });
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.publicKey)), kid: 'k', alg: 'RS256' }] });
  const origin = 'https://vc.example.com';
  const env: Env = {
    AUTH_MODE: 'access', ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', ACCESS_AUD: 'aud-1', ALLOWED_EMAILS: 'owner@example.com',
    APP_ORIGIN: origin, GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: await exportPKCS8(kp.privateKey), GITHUB_INSTALLATION_ID: '2',
    VAULT_OWNER: 'o', VAULT_REPO: 'r', TYPESAFE_API_KEY: 'synthetic',
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.endsWith('/access_tokens')) return json({ token: 't', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    if (path.includes('/git/ref')) return json({ object: { sha: '1'.repeat(40) } });
    if (path.includes('/contents/')) return json({ type: 'file', sha: '2'.repeat(40), size: 4, encoding: 'base64', content: btoa('# N\n') });
    if (path.includes('/git/trees/')) {
      const tree = path.endsWith(':Inbox')
        ? [{ path: 'Synthetic.md', mode: '100644', type: 'blob', sha: '2'.repeat(40), size: 4 }]
        : [{ path: 'Inbox', mode: '040000', type: 'tree', sha: '3'.repeat(40) }];
      return json({ sha: '4'.repeat(40), truncated: false, tree });
    }
    return json({ message: 'unexpected' }, 404);
  });
  const token = await new SignJWT({ email: 'owner@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'k' })
    .setIssuer('https://team.cloudflareaccess.com').setAudience('aud-1').setSubject('u').setIssuedAt().setExpirationTime('1h').sign(kp.privateKey);
  const day = new Date().toISOString().slice(0, 10);
  const ask = async (used: number) => {
    const paid = vi.fn(async () => json({}, 500));
    const app = createProductionApp({ ...env, LEADERBOARD_KV: fakeKv({ 'ai-daily-cap:jev': JSON.stringify({ day, used }) }) }, keys, paid as unknown as typeof fetch);
    const auth = { 'Cf-Access-Jwt-Assertion': token };
    const { accountKey } = await (await app.fetch(new Request(`${origin}/api/session`, { headers: auth }))).json() as { accountKey: string };
    const res = await app.fetch(new Request(`${origin}/api/notes/ask-jev`, {
      method: 'POST',
      headers: { ...auth, Origin: origin, 'X-VC-Request': '1', 'X-VC-Account': accountKey, 'X-VC-Note': encodeURIComponent('Inbox/Synthetic.md'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ questions: [{ kind: 'yes-no', question: 'Synthetic?' }] }),
    }));
    return { code: (await res.json() as { code: string }).code, paidCalls: paid.mock.calls.length };
  };
  expect(await ask(50)).toEqual({ code: 'jev-rate-limited', paidCalls: 0 });
  expect(await ask(49)).toEqual({ code: 'jev-unavailable', paidCalls: 1 });
});
