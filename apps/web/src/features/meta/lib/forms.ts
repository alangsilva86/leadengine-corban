import type { Tone } from '@/lib/tones';

const FORM_STATUS: Record<string, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Ativo na Meta', tone: 'success' },
  ARCHIVED: { label: 'Arquivado na Meta', tone: 'neutral' },
  DELETED: { label: 'Excluído na Meta', tone: 'neutral' },
  DRAFT: { label: 'Rascunho na Meta', tone: 'neutral' },
};

export const describeFormStatus = (status: string | null | undefined) =>
  FORM_STATUS[(status ?? '').toUpperCase()] ?? { label: 'Status desconhecido', tone: 'neutral' as Tone };

const INTAKE_STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: 'Na fila', tone: 'info' },
  PROCESSING: { label: 'Processando', tone: 'info' },
  PROCESSED: { label: 'Recebido', tone: 'success' },
  DONE: { label: 'Recebido', tone: 'success' },
  SUCCEEDED: { label: 'Recebido', tone: 'success' },
  DUPLICATE: { label: 'Já recebido', tone: 'neutral' },
  WAITING_FORM: { label: 'Aguardando o formulário ser ligado', tone: 'warning' },
  ON_HOLD: { label: 'Aguardando o formulário ser ligado', tone: 'warning' },
  HELD: { label: 'Aguardando o formulário ser ligado', tone: 'warning' },
  FAILED: { label: 'Falhou', tone: 'danger' },
  ERROR: { label: 'Falhou', tone: 'danger' },
};

export const describeIntakeStatus = (status: string | null | undefined) =>
  INTAKE_STATUS[(status ?? '').toUpperCase()] ?? { label: 'Em andamento', tone: 'neutral' as Tone };

export const formatCount = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? new Intl.NumberFormat('pt-BR').format(value) : '—';

/** Mostra um texto de exemplo sem expor demais (a API já mascara; aqui só encurtamos). */
export const formatSample = (value: string | null | undefined) => {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed;
};
