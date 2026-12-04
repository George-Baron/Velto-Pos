import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'fs';
import { join } from 'path';
import { AppModule } from './app.module';

async function main() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET (>=32 chars) required');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const express = app.getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  if (process.env.TRUST_PROXY) express.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);   // behind a reverse proxy: so rate limits and login history see the real client IP
  // Security headers. The web app uses only same-origin files (no inline scripts or styles), so this strict policy holds.
  app.use((_req: any, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });
  // Brute-force brake: 20 sign-in/registration attempts per minute per IP (in memory: use a shared store if you run several servers).
  const hits = new Map<string, number[]>();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 60000)) hits.delete(k); }, 60000).unref();
  app.use('/auth', (req: any, res: any, next: () => void) => {
    if (req.method !== 'POST') return next();
    const now = Date.now(), arr = (hits.get(req.ip) ?? []).filter(t => now - t < 60000);
    if (arr.length >= 20) { res.status(429).json({ statusCode: 429, message: 'Too many attempts. Wait a minute and try again.' }); return; }
    arr.push(now); hits.set(req.ip, arr); next();
  });
  app.useStaticAssets([join(__dirname, '..', 'public'), join(__dirname, '..', '..', 'public')].find(existsSync)!);   // the web app: backend/public
  await app.listen(process.env.PORT ?? 3000);
}
main();
