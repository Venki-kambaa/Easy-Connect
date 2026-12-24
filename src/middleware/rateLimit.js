import { rateStore } from '../redis.js';
import rateLimit from 'express-rate-limit';
import { config } from '../config/env.js';

const skip = () => config.nodeEnv === 'test';

export const authLimiter = rateLimit({
  ...rateStore('auth'),
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, try again later' } }
});

export const aiLimiter = rateLimit({
  ...rateStore('ai'),
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { error: { code: 'RATE_LIMITED', message: 'AI request limit reached, try again shortly' } }
});

export const apiLimiter = rateLimit({
  ...rateStore('api'),
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip
});
