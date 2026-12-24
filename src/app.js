import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { apiLimiter } from './middleware/rateLimit.js';
import authRoutes from './routes/auth.routes.js';
import userRoutes from './routes/users.routes.js';
import contactRoutes from './routes/contacts.routes.js';
import leadRoutes from './routes/leads.routes.js';
import followUpRoutes from './routes/followups.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import aiRoutes from './routes/ai.routes.js';
import extractionRoutes from './routes/extractions.routes.js';
import crmRoutes from './routes/crm.routes.js';
import settingsRoutes from './routes/settings.routes.js';
import productRoutes from './routes/product.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import metaRoutes from './routes/meta.routes.js';

function originAllowed(origin) {
  if (!origin) return true;
  if (origin.startsWith('chrome-extension://')) {
    if (config.isProduction && config.allowedExtensionIds.length) {
      const extId = origin.slice('chrome-extension://'.length).split('/')[0];
      return config.allowedExtensionIds.includes(extId);
    }
    return true;
  }
  if (config.corsOrigins.includes(origin)) return true;
  if (!config.isProduction) {
    try {
      const { hostname } = new URL(origin);
      return hostname === 'localhost' || hostname === '127.0.0.1';
    } catch {
      return false;
    }
  }
  return false;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'no-referrer' },
      frameguard: { action: 'deny' }
    })
  );
  app.use(
    cors({
      origin: (origin, callback) => callback(null, originAllowed(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 600
    })
  );
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  if (config.nodeEnv !== 'test') {
    app.use(morgan(':method :status :response-time ms', {
      skip: (req) => req.path === '/api/crm/oauth/zoho/callback'
    }));
  }

  app.get('/', (_req, res) => {
    res.json({ name: 'EasyConnect API', docs: '/api/meta/info', health: '/api/meta/health' });
  });

  app.use('/api/meta', metaRoutes);
  app.use('/api', apiLimiter);
  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/contacts', contactRoutes);
  app.use('/api/leads', leadRoutes);
  app.use('/api/follow-ups', followUpRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api/extractions', extractionRoutes);
  app.use('/api/crm', crmRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/product', productRoutes);
  app.use('/api/analytics', analyticsRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
