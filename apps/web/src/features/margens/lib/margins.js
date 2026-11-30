import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';

import { toDate } from '@/lib/relative-time';

import { formatCentsBRL } from './money.js';

/**
 * Leitura dos vínculos e margens que o Margens encaminha (GET /api/contacts/:contactId/vinculos).
 * Tipos de produto e de disponibilidade: `apps/api/src/services/integrations/margens/contract.ts`.
 */

export const MARGENS_SOURCE = 'margens';

/** Depois disso a margem pode ter mudado no portal: a tela avisa. */
export const MARGIN_STALE_AFTER_DAYS = 30;

/** Um novo pedido de leitura só é aceito pela API 24 h depois do anterior. */
export const REFRESH_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Ordem de exibição: o produto que mais decide a conversa primeiro. */
export const MARGIN_PRODUCTS = Object.freeze([
  { id: 'PAYROLL_LOAN', label: 'Empréstimo consignado' },
  { id: 'CREDIT_CARD', label: 'Cartão consignado' },
  { id: 'BENEFIT', label: 'Cartão benefício' },
  { id: 'BENEFIT_PURCHASE', label: 'Cartão benefício (compras)' },
  { id: 'BENEFIT_WITHDRAWAL', label: 'Cartão benefício (saque)' },
  { id: 'EVENTUAL', label: 'Margem eventual' },
]);

const PRODUCT_INDEX = new Map(MARGIN_PRODUCTS.map((product, index) => [product.id, { ...product, index }]));

export const getMarginProductLabel = (product) => PRODUCT_INDEX.get(String(product ?? '').toUpperCase())?.label ?? 'Outro produto';

export const isFatorcardBenefitMargin = (vinculo, margin) => {
  if (vinculo?.source !== MARGENS_SOURCE) return false;
  const convenioId = vinculo.convenio?.id;
  if (convenioId !== 'maringa-prefeitura' && convenioId !== 'goiania-prefeitura') return false;
  if (margin?.product === 'BENEFIT_WITHDRAWAL') return true;
  const org = String(vinculo.orgSeen ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return convenioId === 'maringa-prefeitura' && org === 'pref maringa pr'
    && margin?.product === 'CREDIT_CARD' && margin.sourceOrigin === 'https://www.www1.consignet.com.br'
    && !vinculo.margins?.some((entry) => entry.product === 'BENEFIT_WITHDRAWAL');
};

/**
 * Estado da margem quando não há valor livre para trabalhar.
 * `tone` segue os tons do design system (`lib/tones.ts`).
 */
const AVAILABILITY = Object.freeze({
  ZERO: { label: 'Zerada', hint: 'Não há margem livre neste produto.', tone: 'neutral' },
  NEGATIVE: { label: 'Negativa', hint: 'Os descontos passam do limite deste produto.', tone: 'danger' },
  BLOCKED: { label: 'Bloqueada', hint: 'A margem está bloqueada no portal para novas averbações.', tone: 'danger' },
  NOT_OFFERED: { label: 'Não oferecida', hint: 'O convênio não oferece este produto para este vínculo.', tone: 'neutral' },
  ABSENT: { label: 'Não exibida', hint: 'O portal não mostrou esta margem na leitura.', tone: 'neutral' },
});

const isCents = (value) => typeof value === 'number' && Number.isSafeInteger(value);

/** Dias inteiros desde a leitura (nunca negativo), ou `null` sem data válida. */
export const daysSince = (value, now = Date.now()) => {
  const date = toDate(value);
  if (!date) return null;
  return Math.max(0, Math.floor((now - date.getTime()) / DAY_MS));
};

export const formatReadAge = (days) => {
  if (days === null || days === undefined) return null;
  if (days === 0) return 'Lida hoje';
  return days === 1 ? 'Lida há 1 dia' : `Lida há ${days} dias`;
};

/** "2027-03" → "03/2027". */
export const formatReferencePeriod = (value) => {
  const match = /^(\d{4})-(\d{2})$/.exec(String(value ?? '').trim());
  return match ? `${match[2]}/${match[1]}` : null;
};

/** "2010-03-12" → "12/03/2010" (data civil: sem passar por fuso). */
export const formatCivilDate = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
  return match ? `${match[3]}/${match[2]}/${match[1]}` : null;
};

export const formatDay = (value) => {
  const date = toDate(value);
  return date ? format(date, 'dd/MM/yyyy', { locale: ptBR }) : null;
};

export const formatDayTime = (value) => {
  const date = toDate(value);
  return date ? format(date, "dd/MM 'às' HH:mm", { locale: ptBR }) : null;
};

/**
 * Margem de um produto pronta para a tela.
 * `headline` é o que vai em destaque: a margem livre em reais ou, sem valor para trabalhar, o estado.
 */
export const describeMargin = (margin, now = Date.now()) => {
  const availability = String(margin?.availability ?? '').toUpperCase();
  const state = AVAILABILITY[availability] ?? null;
  const available = isCents(margin?.availableCents) ? formatCentsBRL(margin.availableCents) : null;
  const usable = availability === 'AVAILABLE' && available !== null;
  const fallback = state ?? AVAILABILITY.ABSENT;
  const ageDays = daysSince(margin?.observedAt, now);

  return {
    product: margin?.product ?? null,
    productLabel: getMarginProductLabel(margin?.product),
    usable,
    headline: usable ? available : fallback.label,
    tone: usable ? 'success' : fallback.tone,
    hint: usable ? null : fallback.hint,
    // Margem negativa: o valor ajuda a dizer quanto falta liberar.
    availableDetail: !usable && availability === 'NEGATIVE' ? available : null,
    total: isCents(margin?.totalCents) ? formatCentsBRL(margin.totalCents) : null,
    reserved: isCents(margin?.reservedCents) ? formatCentsBRL(margin.reservedCents) : null,
    referencePeriod: formatReferencePeriod(margin?.referencePeriod),
    observedAt: margin?.observedAt ?? null,
    ageDays,
    ageLabel: formatReadAge(ageDays),
    stale: ageDays !== null && ageDays > MARGIN_STALE_AFTER_DAYS,
  };
};

export const sortMargins = (margins) =>
  [...(Array.isArray(margins) ? margins : [])].sort((a, b) => {
    const left = PRODUCT_INDEX.get(String(a?.product ?? '').toUpperCase())?.index ?? MARGIN_PRODUCTS.length;
    const right = PRODUCT_INDEX.get(String(b?.product ?? '').toUpperCase())?.index ?? MARGIN_PRODUCTS.length;
    return left - right || String(a?.product ?? '').localeCompare(String(b?.product ?? ''));
  });

/* ------------------------------------------------------------------------------------------------
 * Pedido de nova leitura
 * ---------------------------------------------------------------------------------------------- */

/**
 * Situação do pedido de nova leitura de um vínculo, a partir de `refreshRequestedAt`:
 *   none       nunca pedido, ou a leitura pedida já chegou (há margem lida depois do pedido)
 *   pending    pedido nas últimas 24 h: a API recusa outro (409)
 *   overdue    pedido há mais de 24 h e ainda sem leitura nova: dá para pedir de novo
 */
export const resolveRefreshRequest = (vinculo, now = Date.now()) => {
  const requestedAt = toDate(vinculo?.refreshRequestedAt);
  if (!requestedAt) return { status: 'none', requestedAt: null };
  const observedAt = toDate(vinculo?.observedAt);
  if (observedAt && observedAt.getTime() > requestedAt.getTime()) return { status: 'none', requestedAt: null };
  const pending = now - requestedAt.getTime() < REFRESH_REQUEST_WINDOW_MS;
  return { status: pending ? 'pending' : 'overdue', requestedAt: requestedAt.toISOString() };
};

/* ------------------------------------------------------------------------------------------------
 * Supressão e óbito
 * ---------------------------------------------------------------------------------------------- */

const upper = (value) => String(value ?? '').trim().toUpperCase();

const SUPPRESSION_LIST_LABELS = {
  NAO_ME_PERTURBE: 'lista Não Me Perturbe',
  STATE_LIST: 'lista estadual de bloqueio',
  MANUAL: 'lista de bloqueio da empresa',
  INVALID_NUMBER: 'número marcado como inválido',
  COMPLAINT: 'registro após uma reclamação',
};

/**
 * O que impede o contato, do mais grave para o menos grave, ou `null` quando nada impede.
 *
 * `blocksReplies`: a API recusa QUALQUER envio (óbito e contato bloqueado), inclusive resposta dentro da janela
 * de 24 h. Nos demais casos ela recusa mensagens que iniciam conversa; a resposta a quem escreveu depois do
 * pedido continua valendo.
 */
export const resolveContactRestriction = (data) => {
  if (!data) return null;
  const contact = data.contact ?? {};
  const items = Array.isArray(data.items) ? data.items : [];
  const suppressions = Array.isArray(contact.suppressions) ? contact.suppressions : [];
  const marks = items.filter((item) => item?.suppression?.suppressed);

  const deceasedMark = marks.find((item) => upper(item.suppression.reason) === 'DECEASED');
  const deceasedEntry = suppressions.find((entry) => upper(entry?.reason) === 'DECEASED');
  if (contact.deceasedAt || deceasedMark || deceasedEntry) {
    return {
      kind: 'deceased',
      blocksReplies: true,
      title: 'Óbito informado',
      description: 'Não entre em contato. Mensagens e ligações para este contato ficam bloqueadas e o bloqueio não pode ser desfeito.',
      at: contact.deceasedAt ?? deceasedMark?.suppression?.at ?? deceasedEntry?.createdAt ?? null,
    };
  }

  if (contact.isBlocked) {
    return {
      kind: 'blocked',
      blocksReplies: true,
      title: 'Contato bloqueado',
      description: 'O cadastro está marcado como bloqueado: nenhuma mensagem é enviada para ele.',
      at: null,
    };
  }

  const optOut = suppressions.find((entry) => upper(entry?.reason) === 'OPT_OUT');
  const doNotContact = marks.find((item) => upper(item.suppression.reason) === 'DO_NOT_CONTACT') ?? marks[0] ?? null;
  if (optOut || doNotContact) {
    return {
      kind: 'do_not_contact',
      blocksReplies: false,
      title: 'Pediu para não ser contatado',
      description: 'Não inicie conversas nem ligue. Se a pessoa voltar a escrever, você pode responder.',
      at: optOut?.createdAt ?? doNotContact?.suppression?.at ?? null,
    };
  }

  const listed = suppressions[0] ?? null;
  if (listed || data.suppressed) {
    const list = SUPPRESSION_LIST_LABELS[upper(listed?.reason)] ?? null;
    return {
      kind: 'suppressed',
      blocksReplies: false,
      title: 'Número na lista de não contato',
      description: list
        ? `Não inicie conversas nem ligue (${list}).`
        : 'Não inicie conversas nem ligue: este número não pode receber mensagens da empresa.',
      at: listed?.createdAt ?? null,
    };
  }

  return null;
};

/** Marca de supressão do próprio vínculo (vinda do Margens), para o selo no cartão. */
export const describeVinculoSuppression = (vinculo) => {
  if (!vinculo?.suppression?.suppressed) return null;
  return upper(vinculo.suppression.reason) === 'DECEASED'
    ? { kind: 'deceased', label: 'Óbito informado' }
    : { kind: 'do_not_contact', label: 'Não contatar' };
};

/* ------------------------------------------------------------------------------------------------
 * Origem (Margens) e proveniência do contato
 * ---------------------------------------------------------------------------------------------- */

/** Vínculo encaminhado pelo Margens mais antigo: é ele que marca desde quando o lead "veio do Margens". */
export const resolveMargensOrigin = (data) => {
  const items = (Array.isArray(data?.items) ? data.items : []).filter(
    (item) => String(item?.source ?? '').toLowerCase() === MARGENS_SOURCE,
  );
  if (items.length === 0) return null;
  const dates = items
    .map((item) => toDate(item.handedOffAt ?? item.createdAt))
    .filter(Boolean)
    .sort((a, b) => a.getTime() - b.getTime());
  return { source: MARGENS_SOURCE, label: 'Margens', at: dates[0] ? dates[0].toISOString() : null };
};

/**
 * De onde vieram telefone e e-mail do contato (fonte de dados cadastrais informada pelo Margens) e quando.
 * Um registro por fonte, com a data mais recente.
 */
export const resolveContactProvenance = (data) => {
  const bySource = new Map();
  for (const item of Array.isArray(data?.items) ? data.items : []) {
    const contacts = item?.contacts;
    const source = typeof contacts?.source === 'string' ? contacts.source.trim() : '';
    if (!source) continue;
    const current = bySource.get(source);
    const enrichedAt = toDate(contacts.enrichedAt);
    const currentAt = toDate(current?.enrichedAt);
    if (!current || (enrichedAt && (!currentAt || enrichedAt.getTime() > currentAt.getTime()))) {
      bySource.set(source, {
        source,
        enrichedAt: contacts.enrichedAt ?? null,
        expiresAt: contacts.expiresAt ?? null,
        expired: Boolean(contacts.expired),
      });
    }
  }
  return [...bySource.values()];
};

/** "Fonte X · obtido em 12/03/2027 · vale até 12/06/2027" (ou "· vencido"). */
export const describeProvenance = (entry) => {
  if (!entry?.source) return null;
  const obtained = formatDay(entry.enrichedAt);
  const expires = formatDay(entry.expiresAt);
  return [entry.source, obtained ? `obtido em ${obtained}` : null, entry.expired ? 'vencido' : expires ? `vale até ${expires}` : null]
    .filter(Boolean)
    .join(' · ');
};
