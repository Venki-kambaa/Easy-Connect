import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { createInviteSchema, createUserSchema, idParamSchema, teamUpdateSchema, updateUserSchema } from '../validators/schemas.js';
import { createTeam, inspectTeamDetails, organizationInsights, createInvite, createUser, deleteUser, getTeam, listInvites, listUsers, revokeInvite, switchTeam, updateTeam, updateUser } from '../services/user.service.js';
import { getUserProfile } from '../services/auth.service.js';

const router = Router();

router.use(requireAuth);

router.get('/organization/teams', requirePermission('employees.manage'), asyncHandler(async (_req, res) => {
  res.json({ teams: await organizationInsights() });
}));

router.post('/organization/teams', requirePermission('employees.manage'),
  validate({ body: teamUpdateSchema }), asyncHandler(async (req, res) => {
    res.status(201).json({ team: await createTeam(req.body.name, req.user) });
  }));

router.patch('/organization/teams/:id', requirePermission('employees.manage'),
  validate({ params: idParamSchema, body: teamUpdateSchema }), asyncHandler(async (req, res) => {
    res.json({ team: await updateTeam(req.validatedParams.id, req.body.name, req.user) });
  }));

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json(await listUsers(req.user));
  })
);

router.post(
  '/',
  requirePermission('employees.manage'),
  validate({ body: createUserSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ user: await createUser(req.body, req.user) });
  })
);

router.get(
  '/invites',
  requirePermission('employees.supervise'),
  asyncHandler(async (req, res) => {
    res.json({ invites: await listInvites(req.user) });
  })
);

router.post(
  '/invites',
  requirePermission('employees.supervise'),
  validate({ body: createInviteSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ invite: await createInvite(req.body, req.user) });
  })
);

router.delete(
  '/invites/:inviteId',
  requirePermission('employees.supervise'),
  asyncHandler(async (req, res) => {
    res.json({ invite: await revokeInvite(req.params.inviteId, req.user) });
  })
);

router.patch(
  '/:id',
  requirePermission('employees.supervise'),
  validate({ params: idParamSchema, body: updateUserSchema }),
  asyncHandler(async (req, res) => {
    res.json({ user: await updateUser(req.validatedParams.id, req.body, req.user) });
  })
);

router.delete(
  '/:id',
  requirePermission('employees.manage'),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json(await deleteUser(req.validatedParams.id, req.user));
  })
);

router.get(
  '/teams',
  requirePermission('employees.manage'),
  asyncHandler(async (req, res) => {
    res.json({ teams: await organizationInsights(), currentTeamId: req.user.team_id });
  })
);

router.post(
  '/teams',
  requirePermission('employees.manage'),
  validate({ body: teamUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ team: await createTeam(req.body.name, req.user) });
  })
);

router.get(
  '/teams/:id/inspect',
  requirePermission('employees.manage'),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json(await inspectTeamDetails(req.validatedParams.id, req.user));
  })
);

router.post(
  '/teams/:id/switch',
  requirePermission('employees.manage'),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    const team = await switchTeam(req.validatedParams.id, req.user);
    const user = await getUserProfile(req.user.id);
    res.json({ team, user });
  })
);

router.get(
  '/team/current',
  asyncHandler(async (req, res) => {
    res.json({ team: await getTeam(req.user.team_id) });
  })
);

router.patch(
  '/team/current',
  requirePermission('employees.manage'),
  validate({ body: teamUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ team: await updateTeam(req.user.team_id, req.body.name, req.user) });
  })
);

export default router;
