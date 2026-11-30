import { prisma } from '../../../../lib/prisma';
import type { FieldMapping } from './mapping';

/**
 * Amostra MASCARADA da última resposta recebida (real ou de teste), mostrada ao lado de cada pergunta na tela de
 * mapeamento. Mostra o formato, nunca o dado inteiro: telefone/CPF só com os últimos dígitos, e-mail com a
 * primeira letra, nome com o primeiro nome.
 */

const maskDigitsRun = (value: string): string => value.replace(/\d{5,}/g, (run) => `${'•'.repeat(run.length - 2)}${run.slice(-2)}`);

export const maskSampleValue = (value: string, target: string | undefined): string => {
  const text = value.trim();
  if (!text) return '';
  switch (target) {
    case 'contact.phone': {
      const digits = text.replace(/\D+/g, '');
      return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : '••••';
    }
    case 'contact.document': {
      const digits = text.replace(/\D+/g, '');
      return digits.length >= 2 ? `•••.•••.•••-${digits.slice(-2)}` : '•••';
    }
    case 'contact.email': {
      const [user = '', domain = ''] = text.split('@');
      return domain ? `${user.charAt(0)}•••@${domain}` : `${text.charAt(0)}•••`;
    }
    case 'contact.fullName':
    case 'contact.lastName': {
      const [first = '', ...rest] = text.split(/\s+/);
      return [first, ...rest.map((part) => `${part.charAt(0)}.`)].join(' ');
    }
    case 'contact.birthDate':
      return text.replace(/\d/g, '•').slice(0, 10);
    default: {
      // E-mail ou sequência longa de dígitos numa pergunta personalizada também saem mascarados.
      const masked = maskDigitsRun(text).replace(/([^\s@])[^\s@]*@/g, '$1•••@');
      return masked.length > 80 ? `${masked.slice(0, 77)}…` : masked;
    }
  }
};

export const loadMaskedSample = async (
  tenantId: string,
  formId: string,
  mapping: FieldMapping
): Promise<Record<string, string> | null> => {
  const recent = await prisma.metaLeadIntake.findMany({
    where: { tenantId, formId },
    orderBy: { submittedAt: 'desc' },
    select: { answers: true },
    take: 10,
  });
  const intake = recent.find((item) => item.answers !== null && item.answers !== undefined);
  const fieldData = (intake?.answers as { field_data?: Array<{ name?: unknown; values?: unknown[] }> } | null)?.field_data;
  if (!Array.isArray(fieldData)) return null;
  const sample: Record<string, string> = {};
  for (const field of fieldData) {
    if (typeof field?.name !== 'string') continue;
    const value = (field.values ?? []).map((item) => String(item ?? '')).join(', ');
    sample[field.name] = maskSampleValue(value, mapping[field.name]?.target);
  }
  return sample;
};
