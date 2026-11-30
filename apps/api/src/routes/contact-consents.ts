import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';

import { asyncHandler } from '../middleware/error-handler';
import { requireTenant } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { respondWithValidationError } from '../utils/http-validation';
import { fingerprintPhone } from '../services/outreach/phone-hash';
import {
  CreateConsentSchema,
  listConsents,
  pickFirstContactConsent,
  pickFirstContactLegitimateInterest,
  recordConsent,
  serializeConsent,
} from '../services/outreach/consent';
import { loadOutreachSettings } from '../services/outreach/settings';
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
    const [consents, suppressions, settings] = await Promise.all([
      listConsents(tenantId, contact.id),
      findActiveSuppressionsForPhone(tenantId, contact.primaryPhone, new Date()),
      loadOutreachSettings(tenantId),
    ]);
    // O aceite vale para um telefone: só conta o consentimento dado para o telefone principal atual (ou sem telefone
    // registrado, anterior a essa regra).
    const picked = pickFirstContactConsent(
      consents.filter((consent) => !consent.revokedAt && consent.legalBasis === 'CONSENT'),
      contact.primaryPhone
    );
    const active = picked.consent;
    // Legítimo interesse (lead do Margens): vale como na checagem 3 — configuração ligada e registro da integração
    // preso ao telefone principal atual — e só quando não há consentimento.
    const legitimateInterestEnabled = settings.legalBasis.legitimateInterest.enabled;
    const legitimate = pickFirstContactLegitimateInterest(consents, contact.primaryPhone);
    res.json({
      success: true,
      data: {
        items: consents.map((consent) => serializeConsent(consent, contact.primaryPhone)),
        activeConsentId: active?.id ?? null,
        firstContactAllowedByConsent: active !== null,
        /** Há um aceite válido, mas dado para outro número: o telefone principal mudou depois dele. */
        consentForAnotherPhone: active === null && picked.otherPhone !== null,
        /** Configuração do tenant: a abordagem por legítimo interesse dos leads do Margens está ligada. */
        legitimateInterestEnabled,
        /** Registro de legítimo interesse da integração para o telefone principal atual (ligado ou não). */
        activeLegitimateInterestId: legitimate.record?.id ?? null,
        firstContactAllowedByLegitimateInterest: active === null && legitimateInterestEnabled && legitimate.record !== null,
        primaryPhoneLast4: fingerprintPhone(contact.primaryPhone)?.last4 ?? null,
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
