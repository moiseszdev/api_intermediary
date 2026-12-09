import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import argon2 from 'argon2';
import { SignJWT } from 'jose';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

const apiKey = 'test-key';
const password = 'test-password';
const jwtSecret = 'a-test-secret-with-at-least-48-bytes-0123456789abcdef';
const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
const baseEnv = { BIMER_BASE_URL: 'https://bimer.test', BIMER_USERNAME: 'bimer-user', BIMER_PASSWORD: 'bimer-password', ERP_SQL_CONNECTION_STRING: 'Server=test;Database=test;User Id=test;Password=test', PARTNER_COMPANY_CODE: '1', API_AUTH_USERNAME: 'usuario', API_AUTH_PASSWORD_HASH: passwordHash, API_JWT_SECRET: jwtSecret, API_JWT_ISSUER: 'bimer-api', API_JWT_AUDIENCE: 'api-consumers' };

class FakeStore {
  sessions = new Map<string, { subject: string; expiresAt: number; used: boolean }>();
  status() { return { cursor: null, lastSync: null }; }
  createRefreshSession(hash: string, subject: string, expiresAt: number) { this.sessions.set(hash, { subject, expiresAt, used: false }); }
  rotateRefreshSession(oldHash: string, newHash: string, expiresAt: number) { const session = this.sessions.get(oldHash); if (!session || session.used || session.expiresAt <= Math.floor(Date.now() / 1000)) return undefined; session.used = true; this.sessions.set(newHash, { subject: session.subject, expiresAt, used: false }); return session.subject; }
}

async function withServer(run: (baseUrl: string, store: FakeStore) => Promise<void>, overrides: Record<string, string> = {}, bimer: object = {}) {
  const config = loadConfig({ ...baseEnv, ...overrides }); const store = new FakeStore(); const relations = { getMany: async () => new Map() }; const sync = { runOnce: async () => ({ skipped: true }) };
  const server = createApp(config, bimer as any, relations as any, store as any, sync as any).listen(0); await once(server, 'listening'); const address = server.address();
  try { await run(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, store); } finally { server.close(); await once(server, 'close'); }
}
const post = (url: string, body: object) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const login = async (baseUrl: string) => { const response = await post(`${baseUrl}/auth/login`, { username: 'usuario', password }); assert.equal(response.status, 200); return response.json() as Promise<{ accessToken: string; refreshToken: string; tokenType: string; expiresIn: number }>; };
const protectedStatus = (baseUrl: string, token?: string) => fetch(`${baseUrl}/status`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
const sign = (claims: { issuer?: string; audience?: string; expiration?: string } = {}) => new SignJWT({ token_type: 'access' }).setProtectedHeader({ alg: 'HS256' }).setSubject('usuario').setIssuer(claims.issuer ?? 'bimer-api').setAudience(claims.audience ?? 'api-consumers').setIssuedAt().setExpirationTime(claims.expiration ?? '15m').sign(new TextEncoder().encode(jwtSecret));

test('login válido retorna os dois tokens', async () => withServer(async baseUrl => { const tokens = await login(baseUrl); assert.equal(tokens.tokenType, 'Bearer'); assert.equal(tokens.expiresIn, 900); assert.ok(tokens.accessToken); assert.ok(tokens.refreshToken); }));
for (const [name, credentials] of [['senha inválida', { username: 'usuario', password: 'errada' }], ['usuário inválido', { username: 'outro', password }]] as const) test(`login com ${name} retorna erro genérico`, async () => withServer(async baseUrl => { const response = await post(`${baseUrl}/auth/login`, credentials); assert.equal(response.status, 401); assert.deepEqual(await response.json(), { erros: [{ mensagem: 'Não autorizado' }], listaObjetos: [] }); }));
test('Bearer válido autoriza e ausência de Authorization rejeita', async () => withServer(async baseUrl => { assert.equal((await protectedStatus(baseUrl, (await login(baseUrl)).accessToken)).status, 200); assert.equal((await protectedStatus(baseUrl)).status, 401); }));
test('tokens expirado, com assinatura, issuer ou audience inválidos são rejeitados', async () => withServer(async baseUrl => {
  const invalidSignature = await new SignJWT({ token_type: 'access' }).setProtectedHeader({ alg: 'HS256' }).setSubject('usuario').setIssuer('bimer-api').setAudience('api-consumers').setExpirationTime('15m').sign(new TextEncoder().encode('another-secret-with-at-least-48-bytes-0123456789'));
  for (const token of [await sign({ expiration: '0s' }), invalidSignature, await sign({ issuer: 'wrong' }), await sign({ audience: 'wrong' })]) assert.equal((await protectedStatus(baseUrl, token)).status, 401);
}));
test('refresh válido rotaciona e impede reutilização', async () => withServer(async baseUrl => { const first = await login(baseUrl); const refreshed = await post(`${baseUrl}/auth/refresh`, { refreshToken: first.refreshToken }); assert.equal(refreshed.status, 200); const second = await refreshed.json() as any; assert.notEqual(second.refreshToken, first.refreshToken); assert.equal((await protectedStatus(baseUrl, second.accessToken)).status, 200); assert.equal((await post(`${baseUrl}/auth/refresh`, { refreshToken: first.refreshToken })).status, 401); }));
test('refresh expirado é rejeitado', async () => withServer(async (baseUrl, store) => { const tokens = await login(baseUrl); const hash = createHash('sha256').update(tokens.refreshToken).digest('hex'); store.sessions.get(hash)!.expiresAt = 0; assert.equal((await post(`${baseUrl}/auth/refresh`, { refreshToken: tokens.refreshToken })).status, 401); }));
test('x-api-key é desabilitado por padrão e pode ser habilitado explicitamente', async () => { await withServer(async baseUrl => assert.equal((await fetch(`${baseUrl}/status`, { headers: { 'x-api-key': apiKey } })).status, 401)); await withServer(async baseUrl => assert.equal((await fetch(`${baseUrl}/status`, { headers: { 'x-api-key': apiKey } })).status, 200), { API_LEGACY_API_KEY_ENABLED: 'true', API_KEYS_SHA256: createHash('sha256').update(apiKey).digest('hex') }); });
test('healthcheck permanece público', async () => withServer(async baseUrl => assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200)));
test('rota de negócio continua usando o BimerClient fornecido sem alterar sua autenticação', async () => withServer(async baseUrl => { const token = (await login(baseUrl)).accessToken; const response = await fetch(`${baseUrl}/api/produtos/00A00080BZ/preco`, { headers: { authorization: `Bearer ${token}` } }); assert.equal(response.status, 200); }, {}, { getProductPrice: async () => ({ erros: [], listaObjetos: [{ Valor: 4970 }] }) }));
