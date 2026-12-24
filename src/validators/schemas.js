import { z } from 'zod';

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'proposal', 'negotiation', 'converted', 'lost'];
export const LEAD_PRIORITIES = ['low', 'medium', 'high', 'urgent'];
export const SYNC_STATUSES = ['not_synced', 'pending', 'synced', 'failed'];
export const MESSAGE_DIRECTIONS = ['customer', 'business', 'system'];
export const USER_ROLES = ['admin', 'manager', 'sales_rep'];

const emptyToNull = (value) => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
};

export const nullableString = (max = 500) =>
  z
    .union([z.string().max(max), z.null()])
    .optional()
    .transform((value) => (value === undefined ? null : emptyToNull(value)));

export const optionalNumber = (min = 0, max = 100) =>
  z
    .union([z.coerce.number(), z.null(), z.literal('')])
    .optional()
    .transform((value) => {
      if (value === undefined || value === null || value === '') return null;
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      return Math.min(max, Math.max(min, n));
    });

const dateOnly = z
  .union([z.string(), z.null(), z.literal('')])
  .optional()
  .transform((value) => {
    if (!value) return null;
    const text = String(value).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
  });

const dateTime = z
  .union([z.string(), z.null(), z.literal('')])
  .optional()
  .transform((value) => {
    if (!value) return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
  });

export const idParamSchema = z.object({ id: z.coerce.number().int().positive() });
export const contactIdParamSchema = z.object({ contactId: z.coerce.number().int().positive() });

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(190),
  password: z.string().min(8).max(128),
  teamName: z.string().trim().min(2).max(120).optional(),
  inviteCode: z.string().trim().min(6).max(120).optional()
});

export const createInviteSchema = z.object({
  role: z.enum(['sales_rep', 'manager']).default('sales_rep'),
  managerId: z.number().int().positive().nullable().optional(),
  email: z.string().trim().toLowerCase().email().max(190).optional().or(z.literal('')),
  label: z.string().trim().max(80).optional(),
  maxUses: z.number().int().min(0).max(500).optional(),
  expiresInDays: z.number().int().min(1).max(365).optional()
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(190),
  password: z.string().min(1).max(128)
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(10)
});

export const createUserSchema = z.object({
  managerId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(190),
  password: z.string().min(8).max(128),
  role: z.enum(USER_ROLES).default('sales_rep')
});

export const updateUserSchema = z.object({
  managerId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(120).optional(),
  role: z.enum(USER_ROLES).optional(),
  isActive: z.boolean().optional()
});

export const teamUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120)
});

export const contactCaptureSchema = z.object({
  waName: nullableString(190),
  phoneNumber: z.string().trim().min(6).max(40),
  profilePicUrl: nullableString(1000)
});

export const contactLookupQuerySchema = z.object({
  phone: z.string().trim().min(3).max(40)
});

export const contactUpdateSchema = z.object({
  waName: nullableString(190),
  profilePicUrl: nullableString(1000),
  assignedUserId: z.coerce.number().int().positive().nullable().optional(),
  isImportant: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional()
});

export const noteSchema = z.object({
  body: z.string().trim().min(1).max(8000),
  source: z.enum(['user', 'ai']).default('user')
});

const productSchema = z.object({
  productName: nullableString(255),
  serviceName: nullableString(255),
  category: nullableString(120),
  quantity: nullableString(120),
  budget: nullableString(120),
  requirements: nullableString(4000),
  deliveryDate: dateOnly
});

export const leadCreateSchema = z.object({
  contactId: z.coerce.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1).max(190),
  phone: nullableString(40),
  email: z.union([z.string().trim().email().max(190), z.null(), z.literal('')]).optional().transform(emptyToNull),
  company: nullableString(190),
  location: nullableString(190),
  city: nullableString(120),
  country: nullableString(120),
  productService: nullableString(255),
  category: nullableString(120),
  quantity: nullableString(120),
  budget: nullableString(120),
  requirements: nullableString(8000),
  deliveryDate: dateOnly,
  timeline: nullableString(120),
  status: z.enum(LEAD_STATUSES).default('new'),
  priority: z.enum(LEAD_PRIORITIES).default('medium'),
  score: optionalNumber(0, 100),
  intent: nullableString(120),
  source: nullableString(120),
  leadType: nullableString(80),
  dealValue: optionalNumber(0, 1_000_000_000),
  nextAction: nullableString(2000),
  followUpAt: dateTime,
  assignedUserId: z.coerce.number().int().positive().nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  products: z.array(productSchema).max(30).optional(),
  conversation: z
    .object({
      messages: z.array(z.any()).max(300),
      summary: nullableString(4000),
      sentiment: nullableString(20),
      purchaseReadiness: nullableString(20)
    })
    .optional(),
  extractionId: z.coerce.number().int().positive().nullable().optional()
});

export const leadUpdateSchema = leadCreateSchema.partial().extend({
  crmSyncStatus: z.enum(SYNC_STATUSES).optional()
});

export const leadListQuerySchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  priority: z.enum(LEAD_PRIORITIES).optional(),
  assigned: z.union([z.enum(['me', 'unassigned']), z.coerce.number().int().positive()]).optional(),
  search: z.string().trim().max(190).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  syncFailed: z.enum(['1', 'true']).optional(),
  followUpPending: z.enum(['1', 'true']).optional()
});

export const followUpCreateSchema = z.object({
  leadId: z.coerce.number().int().positive(),
  title: z.string().trim().min(1).max(190),
  dueAt: z.string().refine((value) => !Number.isNaN(new Date(value).getTime()), 'Invalid date'),
  notes: nullableString(4000),
  userId: z.coerce.number().int().positive().nullable().optional()
});

export const followUpUpdateSchema = z.object({
  title: z.string().trim().min(1).max(190).optional(),
  dueAt: z
    .string()
    .refine((value) => !Number.isNaN(new Date(value).getTime()), 'Invalid date')
    .optional(),
  notes: nullableString(4000),
  status: z.enum(['pending', 'done', 'cancelled']).optional()
});

export const followUpListQuerySchema = z.object({
  status: z.enum(['pending', 'done', 'cancelled', 'all']).default('pending'),
  leadId: z.coerce.number().int().positive().optional()
});

export const dashboardQuerySchema = z.object({
  range: z.enum(['today', 'yesterday', '7d', '30d', 'custom', 'all']).default('7d'),
  from: z.string().optional(),
  to: z.string().optional()
});

export const aiMessageSchema = z.object({
  id: z.string().max(80).optional(),
  from: z.enum(MESSAGE_DIRECTIONS).default('customer'),
  text: z.string().trim().min(1).max(8000),
  timestamp: z.string().max(80).optional()
});

export const aiExtractSchema = z
  .object({
    messages: z.array(aiMessageSchema).max(200).optional(),
    transcript: z.string().max(60000).optional(),
    contact: z
      .object({
        name: nullableString(190),
        phoneNumber: nullableString(40)
      })
      .optional(),
    model: z.string().trim().regex(/^[a-zA-Z0-9._-]+$/).max(80).optional()
  })
  .refine((data) => (data.messages?.length ?? 0) > 0 || (data.transcript?.trim().length ?? 0) > 0, {
    message: 'Provide selected messages or a transcript',
    path: ['messages']
  });

export const extractionCreateSchema = z.object({
  contactId: z.coerce.number().int().positive().nullable().optional(),
  leadId: z.coerce.number().int().positive().nullable().optional(),
  conversationId: z.coerce.number().int().positive().nullable().optional(),
  data: z.record(z.unknown()),
  model: nullableString(80)
});

export const extractionUpdateSchema = z.object({
  data: z.record(z.unknown()).optional(),
  status: z.enum(['draft', 'applied', 'discarded']).optional(),
  leadId: z.coerce.number().int().positive().nullable().optional()
});

export const crmSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(190),
  type: z.enum(['leads', 'contacts', 'both']).default('both')
});

export const aiSettingsSchema = z.object({
  provider: z.enum(['gemini', 'openai', 'openrouter', 'anthropic', 'custom']).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  apiKey: z.string().trim().min(4).max(1000).optional(),
  baseUrl: z.string().trim().url().max(500).optional(),
  setActive: z.boolean().optional()
});

export const fieldMappingUpdateSchema = z.object({
  mappings: z
    .array(
      z.object({
        crmModule: z.enum(['Leads', 'Contacts']),
        localField: z.string().trim().min(1).max(80),
        crmField: z.string().trim().min(1).max(120),
        transform: z.string().trim().max(40).nullable().optional(),
        isRequired: z.boolean().optional()
      })
    )
    .max(60)
});

export const crmImportSchema = z.object({
  record: z.object({
    id: z.string().trim().min(1).max(80),
    module: z.enum(['leads', 'contacts']),
    name: z.string().trim().min(1).max(190),
    phone: nullableString(40),
    email: z.union([z.string().trim().email().max(190), z.null(), z.literal('')]).optional().transform(emptyToNull),
    company: nullableString(190),
    url: nullableString(1000)
  })
});
