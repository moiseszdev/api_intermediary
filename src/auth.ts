import type express from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Config } from './config.ts';

type RefreshStore = {
  createRefreshSession(tokenHash: string, subject: string, expiresAt: number): void;
  rotateRefreshSession(oldHash: string, newHash: string, expiresAt: number): string | undefined;
};

const loginSchema = z.object({ username: z.string().min(1).max(200), password: z.string().min(1).max(1000) }).strict();
const refreshSchema = z.object({ refreshToken: z.string().min(1).max(1000) }).strict();
const unauthorized = (res: express.Response) => res.status(401).json({ erros: [{ mensagem: 'Não autorizado' }], listaObjetos: [] });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const sameText = (left: string, right: string) => timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());

export function createAuth(config: Config, store: RefreshStore) {
  const secret = new TextEncoder().encode(config.API_JWT_SECRET);
  const issueAccessToken = (subject: string) => new SignJWT({ token_type: 'access' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(subject)
    .setIssuer(config.API_JWT_ISSUER)
    .setAudience(config.API_JWT_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${config.API_ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(secret);
  const issueRefreshToken = (subject: string) => new SignJWT({ token_type: 'refresh' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(subject)
    .setIssuer(config.API_JWT_ISSUER)
    .setAudience(config.API_JWT_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${config.API_REFRESH_TOKEN_TTL_SECONDS}s`)
    .sign(secret);
  const issueTokens = async (subject: string) => {
    const refreshToken = await issueRefreshToken(subject);
    store.createRefreshSession(sha256(refreshToken), subject, Math.floor(Date.now() / 1000) + config.API_REFRESH_TOKEN_TTL_SECONDS);
    return { accessToken: await issueAccessToken(subject), refreshToken, tokenType: 'Bearer', expiresIn: config.API_ACCESS_TOKEN_TTL_SECONDS };
  };

  const login: express.RequestHandler = async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) { unauthorized(res); return; }
      const passwordValid = await argon2.verify(config.API_AUTH_PASSWORD_HASH, parsed.data.password).catch(() => false);
      if (!sameText(parsed.data.username, config.API_AUTH_USERNAME) || !passwordValid) { unauthorized(res); return; }
      res.json(await issueTokens(config.API_AUTH_USERNAME));
    } catch (error) { next(error); }
  };

  const refresh: express.RequestHandler = async (req, res, next) => {
    try {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) { unauthorized(res); return; }
      const verified = await jwtVerify(parsed.data.refreshToken, secret, { algorithms: ['HS256'], issuer: config.API_JWT_ISSUER, audience: config.API_JWT_AUDIENCE });
      if (verified.payload.token_type !== 'refresh' || !verified.payload.sub || !verified.payload.jti) { unauthorized(res); return; }
      const nextRefreshToken = await issueRefreshToken(verified.payload.sub);
      const subject = store.rotateRefreshSession(sha256(parsed.data.refreshToken), sha256(nextRefreshToken), Math.floor(Date.now() / 1000) + config.API_REFRESH_TOKEN_TTL_SECONDS);
      if (!subject) { unauthorized(res); return; }
      res.json({ accessToken: await issueAccessToken(subject), refreshToken: nextRefreshToken, tokenType: 'Bearer', expiresIn: config.API_ACCESS_TOKEN_TTL_SECONDS });
    } catch { unauthorized(res); }
  };

  const bearer: express.RequestHandler = async (req, res, next) => {
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(req.header('authorization') ?? '');
    if (!match) { unauthorized(res); return; }
    try {
      const verified = await jwtVerify(match[1]!, secret, { algorithms: ['HS256'], issuer: config.API_JWT_ISSUER, audience: config.API_JWT_AUDIENCE });
      if (verified.payload.token_type !== 'access') { unauthorized(res); return; }
      next();
    } catch { unauthorized(res); }
  };
  return { login, refresh, bearer };
}
