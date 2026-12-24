import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter } from '../middleware/rateLimit.js';
import { loginSchema, refreshSchema, registerSchema } from '../validators/schemas.js';
import {
  changeUserPassword,
  getUserProfile,
  loginUser,
  logoutSession,
  refreshSession,
  registerUser,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  updateUserProfile
} from '../services/auth.service.js';
import { lookupInviteByCode } from '../services/user.service.js';

const router = Router();

router.get(
  '/invite/:code',
  authLimiter,
  asyncHandler(async (req, res) => {
    res.json({ invite: await lookupInviteByCode(req.params.code) });
  })
);

router.post(
  '/register',
  authLimiter,
  validate({ body: registerSchema }),
  asyncHandler(async (req, res) => {
    const session = await registerUser(req.body);
    res.status(201).json(session);
  })
);

router.post(
  '/login',
  authLimiter,
  validate({ body: loginSchema }),
  asyncHandler(async (req, res) => {
    const session = await loginUser(req.body);
    res.json(session);
  })
);

router.post(
  '/refresh',
  validate({ body: refreshSchema }),
  asyncHandler(async (req, res) => {
    const session = await refreshSession(req.body.refreshToken);
    res.json(session);
  })
);

router.post(
  '/logout',
  validate({ body: refreshSchema.partial() }),
  asyncHandler(async (req, res) => {
    await logoutSession(req.body.refreshToken);
    res.status(204).end();
  })
);

router.post(
  '/forgot-password',
  authLimiter,
  asyncHandler(async (req, res) => {
    res.json(await requestPasswordResetOtp(req.body?.email));
  })
);

router.post(
  '/reset-password',
  authLimiter,
  asyncHandler(async (req, res) => {
    res.json(
      await resetPasswordWithOtp({
        email: req.body?.email,
        otp: req.body?.otp,
        newPassword: req.body?.newPassword
      })
    );
  })
);

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ user: await getUserProfile(req.user.id) });
  })
);

router.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ user: await updateUserProfile(req.user.id, req.body || {}) });
  })
);

router.post(
  '/change-password',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await changeUserPassword(req.user.id, req.body || {}));
  })
);

router.get(
  '/avatar/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: { code: 'INVALID_ID', message: 'Invalid user ID' } });
      return;
    }
    const profile = await getUserProfile(targetId);
    if (req.user.team_id != null && profile?.teamId != null && profile.teamId !== req.user.team_id) {
      res.status(404).end();
      return;
    }
    const avatarUrl = profile?.avatarUrl;
    if (!avatarUrl) {
      res.status(404).end();
      return;
    }
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(avatarUrl)) {
      const match = avatarUrl.match(/^data:(image\/[a-z]+);base64,(.+)$/i);
      const mime = match[1];
      const buf = Buffer.from(match[2], 'base64');
      res.set('Content-Type', mime);
      res.set('Cache-Control', 'private, max-age=3600');
      res.send(buf);
      return;
    }
    if (String(avatarUrl).startsWith('https://')) {
      res.redirect(avatarUrl);
      return;
    }
    res.status(404).end();
  })
);

export default router;
