import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import {
  contactCaptureSchema,
  contactLookupQuerySchema,
  contactUpdateSchema,
  idParamSchema,
  noteSchema
} from '../validators/schemas.js';
import {
  addContactNote,
  captureContact,
  getContactById,
  lookupContactByPhone,
  updateContact
} from '../services/contact.service.js';

const router = Router();

router.use(requireAuth);

router.post(
  '/capture',
  validate({ body: contactCaptureSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ contact: await captureContact(req.body, req.user) });
  })
);

router.get(
  '/lookup',
  validate({ query: contactLookupQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await lookupContactByPhone(req.validatedQuery.phone, req.user));
  })
);

router.get(
  '/:id',
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json({ contact: await getContactById(req.validatedParams.id, req.user) });
  })
);

router.patch(
  '/:id',
  validate({ params: idParamSchema, body: contactUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ contact: await updateContact(req.validatedParams.id, req.body, req.user) });
  })
);

router.post(
  '/:id/notes',
  validate({ params: idParamSchema, body: noteSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ contact: await addContactNote(req.validatedParams.id, req.body, req.user) });
  })
);

export default router;
