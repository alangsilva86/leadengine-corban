import { z } from 'zod';

import { prisma } from '../../lib/prisma';

/** Campos do INSS aceitos em PATCH /api/contacts/:contactId (checagem 4 da política de outreach). */
export const ContactInssPatchSchema = z
  .object({
    isInssBeneficiary: z.boolean().optional(),
    inssBenefitGrantedAt: z.union([z.coerce.date(), z.null()]).optional(),
  })
  .refine((value) => !(value.inssBenefitGrantedAt instanceof Date) || value.inssBenefitGrantedAt.getTime() <= Date.now() + 86_400_000, {
    message: 'A data de concessão do benefício (DDB) não pode estar no futuro.',
    path: ['inssBenefitGrantedAt'],
  });

export type ContactInssPatch = z.infer<typeof ContactInssPatchSchema>;

export const hasInssPatch = (patch: ContactInssPatch): boolean =>
  patch.isInssBeneficiary !== undefined || patch.inssBenefitGrantedAt !== undefined;

export const applyContactInssPatch = async (
  tenantId: string,
  contactId: string,
  patch: ContactInssPatch
): Promise<{ isInssBeneficiary: boolean; inssBenefitGrantedAt: string | null }> => {
  await prisma.contact.updateMany({
    where: { id: contactId, tenantId },
    data: {
      ...(patch.isInssBeneficiary !== undefined ? { isInssBeneficiary: patch.isInssBeneficiary } : {}),
      ...(patch.inssBenefitGrantedAt !== undefined ? { inssBenefitGrantedAt: patch.inssBenefitGrantedAt } : {}),
    },
  });
  const updated = await prisma.contact.findFirst({
    where: { id: contactId, tenantId },
    select: { isInssBeneficiary: true, inssBenefitGrantedAt: true },
  });
  return {
    isInssBeneficiary: updated?.isInssBeneficiary ?? false,
    inssBenefitGrantedAt: updated?.inssBenefitGrantedAt ? updated.inssBenefitGrantedAt.toISOString() : null,
  };
};
