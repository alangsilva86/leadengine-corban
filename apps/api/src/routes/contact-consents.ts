import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';

import { asyncHandler } from '../middleware/error-handler';
import { requireTenant } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { respondWithValidationError } from '../utils/http-validation';
import {
  CreateConsentSchema,
  isValidFirstContactConsent,
  listConsents,
  recordConsent,
  serializeConsent,
} from '../services/outreach/consent';
import { findActiveSuppressionsForPhone, serializeSuppression } from '../services/outreach/suppression';
import { ContactIdParamSchema, parseOrRespond } from './contacts/schemas';

/** /api/contacts/:contactId/consents — base legal/consentimento (LGPD arts. 7º e 8º). */
const router: Router = Router();

router.get(
  '/:contactId/consents',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(ContactIdParamSchema, req.params, res);
    if (!params) return;
    const tenantId = req.user!.tenantId;
    const contact = await prisma.contact.findFirst({
      where: { id: params.contactId, tenantId },
      select: { id: true, primaryPhone: true, isInssBeneficiary: true, inssBenefitGrantedAt: true },
    });
    if (!contact) throw new NotFoundError('Contact', params.contactId);
    const [consents, suppressions] = await Promise.all([
      listConsents(tenantId, contact.id),
      findActiveSuppressionsForPhone(tenantId, contact.primaryPhone, new Date()),
    ]);
    const active = consents.find((consent) => !consent.revokedAt && consent.legalBasis === 'CONSENT') ?? null;
    res.json({
      success: true,
      data: {
        items: consents.map(serializeConsent),
        activeConsentId: active?.id ?? null,
        firstContactAllowedByConsent: isValidFirstContactConsent(active),
        isInssBeneficiary: contact.isInssBeneficiary,
        inssBenefitGrantedAt: contact.inssBenefitGrantedAt ? contact.inssBenefitGrantedAt.toISOString() : null,
        suppressions: suppressions.map(serializeSuppression),
      },
    });
  })
);

router.post(
  '/:contactId/consents',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(ContactIdParamSchema, req.params, res);
    if (!params) return;
    const parsed = CreateConsentSchema.safeParse(req.body);
    if (!parsed.success) {
      respondWithValidationError(res, parsed.error.issues);
      return;
    }
    const { consent, optOutCleared } = await recordConsent({
      tenantId: req.user!.tenantId,
      contactId: params.contactId,
      input: parsed.data,
      recordedById: req.user!.id,
    });
    res.status(201).json({ success: true, data: { ...serializeConsent(consent), optOutCleared: optOutCleared > 0 } });
  })
);

export { router as contactConsentsRouter };
