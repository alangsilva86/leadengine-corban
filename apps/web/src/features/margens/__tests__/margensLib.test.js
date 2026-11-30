import { describe, expect, it } from 'vitest';

import { normalizeVinculos } from '../api.js';
import {
  describeMargin,
  describeProvenance,
  formatCivilDate,
  formatReferencePeriod,
  resolveContactProvenance,
  resolveContactRestriction,
  resolveMargensOrigin,
  resolveRefreshRequest,
  sortMargins,
} from '../lib/margins.js';
import { formatCentsBRL, parseBRLToCents } from '../lib/money.js';
import {
  FIXTURE_NOW,
  buildMargin,
  buildVinculo,
  buildVinculos,
  daysAgo,
  deceasedVinculo,
  doNotContactVinculo,
  singleVinculo,
} from '../stories/fixtures.js';

const NBSP = String.fromCharCode(160);

describe('formatCentsBRL', () => {
  it('formata centavos inteiros em reais, com milhar e duas casas', () => {
    expect(formatCentsBRL(123505)).toBe(`R$${NBSP}1.235,05`);
    expect(formatCentsBRL(0)).toBe(`R$${NBSP}0,00`);
    expect(formatCentsBRL(5)).toBe(`R$${NBSP}0,05`);
    expect(formatCentsBRL(100)).toBe(`R$${NBSP}1,00`);
    expect(formatCentsBRL(123456789)).toBe(`R$${NBSP}1.234.567,89`);
    expect(formatCentsBRL(-3510)).toBe(`-R$${NBSP}35,10`);
  });

  it('não erra nos valores em que a conta em ponto flutuante erraria', () => {
    // 1.005 * 100, 0.1 + 0.2 e 4.35 * 100 dão frações em binário; em centavos inteiros o texto sai exato.
    expect(formatCentsBRL(100500)).toBe(`R$${NBSP}1.005,00`);
    expect(formatCentsBRL(30)).toBe(`R$${NBSP}0,30`);
    expect(formatCentsBRL(435)).toBe(`R$${NBSP}4,35`);
    expect(formatCentsBRL(9007199254740991)).toBe(`R$${NBSP}90.071.992.547.409,91`);
  });

  it('devolve null para o que não é um inteiro de centavos', () => {
    expect(formatCentsBRL(null)).toBeNull();
    expect(formatCentsBRL(undefined)).toBeNull();
    expect(formatCentsBRL('1200')).toBeNull();
    expect(formatCentsBRL(12.5)).toBeNull();
    expect(formatCentsBRL(Number.NaN)).toBeNull();
  });
});

describe('parseBRLToCents', () => {
  it('lê o que o atendente digita em reais e devolve centavos inteiros', () => {
    expect(parseBRLToCents('350')).toBe(35000);
    expect(parseBRLToCents('350,5')).toBe(35050);
    expect(parseBRLToCents('1.234,56')).toBe(123456);
    expect(parseBRLToCents('R$ 12.500,00')).toBe(1250000);
    expect(parseBRLToCents('1234.56')).toBe(123456);
    expect(parseBRLToCents('1.234')).toBe(123400);
    expect(parseBRLToCents('0,07')).toBe(7);
    expect(parseBRLToCents('4,35')).toBe(435);
    expect(parseBRLToCents('1,005'.replace('1,005', '1005'))).toBe(100500);
  });

  it('vazio é null e texto que não é valor em reais é undefined', () => {
    expect(parseBRLToCents('')).toBeNull();
    expect(parseBRLToCents('   ')).toBeNull();
    expect(parseBRLToCents(null)).toBeNull();
    expect(parseBRLToCents('abc')).toBeUndefined();
    expect(parseBRLToCents('12,345')).toBeUndefined();
    expect(parseBRLToCents('1,2,3')).toBeUndefined();
    expect(parseBRLToCents('12.34.56')).toBeUndefined();
    expect(parseBRLToCents('-50')).toBeUndefined();
    expect(parseBRLToCents('1e3')).toBeUndefined();
  });
});

describe('describeMargin', () => {
  it('margem disponível: valor livre em destaque, total, reservada, competência e idade', () => {
    const view = describeMargin(buildMargin(), FIXTURE_NOW);
    expect(view).toMatchObject({
      productLabel: 'Empréstimo consignado',
      usable: true,
      headline: `R$${NBSP}1.235,05`,
      total: `R$${NBSP}1.850,40`,
      reserved: `R$${NBSP}615,35`,
      referencePeriod: '03/2027',
      ageDays: 3,
      ageLabel: 'Lida há 3 dias',
      stale: false,
    });
  });

  it.each([
    ['ZERO', 'Zerada'],
    ['NEGATIVE', 'Negativa'],
    ['BLOCKED', 'Bloqueada'],
    ['NOT_OFFERED', 'Não oferecida'],
    ['ABSENT', 'Não exibida'],
  ])('sem valor para trabalhar (%s) mostra o estado "%s"', (availability, label) => {
    const view = describeMargin(buildMargin({ availability, availableCents: null, totalCents: null, reservedCents: null }), FIXTURE_NOW);
    expect(view.usable).toBe(false);
    expect(view.headline).toBe(label);
    expect(view.hint).toBeTruthy();
    expect(view.total).toBeNull();
    expect(view.reserved).toBeNull();
  });

  it('margem negativa mantém o valor como detalhe', () => {
    const view = describeMargin(buildMargin({ availability: 'NEGATIVE', availableCents: -3510 }), FIXTURE_NOW);
    expect(view.headline).toBe('Negativa');
    expect(view.availableDetail).toBe(`-R$${NBSP}35,10`);
  });

  it('disponível sem valor informado cai em "Não exibida"', () => {
    expect(describeMargin(buildMargin({ availableCents: null }), FIXTURE_NOW).headline).toBe('Não exibida');
  });

  it('avisa só depois de 30 dias da leitura', () => {
    expect(describeMargin(buildMargin({ observedAt: daysAgo(30) }), FIXTURE_NOW).stale).toBe(false);
    expect(describeMargin(buildMargin({ observedAt: daysAgo(31) }), FIXTURE_NOW)).toMatchObject({ stale: true, ageLabel: 'Lida há 31 dias' });
    expect(describeMargin(buildMargin({ observedAt: daysAgo(0) }), FIXTURE_NOW).ageLabel).toBe('Lida hoje');
    expect(describeMargin(buildMargin({ observedAt: daysAgo(1) }), FIXTURE_NOW).ageLabel).toBe('Lida há 1 dia');
  });

  it('ordena pelos produtos que mais decidem a conversa e formata datas civis', () => {
    const sorted = sortMargins([{ product: 'EVENTUAL' }, { product: 'CREDIT_CARD' }, { product: 'PAYROLL_LOAN' }]);
    expect(sorted.map((margin) => margin.product)).toEqual(['PAYROLL_LOAN', 'CREDIT_CARD', 'EVENTUAL']);
    expect(formatCivilDate('2010-03-12')).toBe('12/03/2010');
    expect(formatReferencePeriod('2027-03')).toBe('03/2027');
    expect(formatReferencePeriod('março')).toBeNull();
  });
});

describe('resolveRefreshRequest', () => {
  const HOUR = 60 * 60 * 1000;

  it('sem pedido, ou com leitura posterior ao pedido, não há nada pendente', () => {
    expect(resolveRefreshRequest(buildVinculo(), FIXTURE_NOW).status).toBe('none');
    const fulfilled = buildVinculo({ refreshRequestedAt: daysAgo(5), observedAt: daysAgo(3) });
    expect(resolveRefreshRequest(fulfilled, FIXTURE_NOW).status).toBe('none');
  });

  it('pedido nas últimas 24 h fica pendente; depois disso pode ser refeito', () => {
    const recent = buildVinculo({ refreshRequestedAt: new Date(FIXTURE_NOW - 2 * HOUR).toISOString() });
    expect(resolveRefreshRequest(recent, FIXTURE_NOW).status).toBe('pending');
    const old = buildVinculo({ refreshRequestedAt: new Date(FIXTURE_NOW - 30 * HOUR).toISOString() });
    expect(resolveRefreshRequest(old, FIXTURE_NOW).status).toBe('overdue');
  });
});

describe('resolveContactRestriction', () => {
  it('nada impede o contato sem supressão', () => {
    expect(resolveContactRestriction(singleVinculo)).toBeNull();
    expect(resolveContactRestriction(null)).toBeNull();
  });

  it('óbito bloqueia qualquer envio, inclusive resposta', () => {
    expect(resolveContactRestriction(deceasedVinculo)).toMatchObject({ kind: 'deceased', blocksReplies: true });
    // Só a marca do vínculo já basta.
    const onlyMark = buildVinculos([buildVinculo({ suppression: { suppressed: true, reason: 'DECEASED', at: daysAgo(1) } })]);
    expect(resolveContactRestriction(onlyMark)).toMatchObject({ kind: 'deceased', blocksReplies: true });
  });

  it('pedido de não contato impede iniciar conversa, não responder', () => {
    expect(resolveContactRestriction(doNotContactVinculo)).toMatchObject({ kind: 'do_not_contact', blocksReplies: false });
  });

  it('contato bloqueado e número em lista de bloqueio', () => {
    const blocked = buildVinculos([buildVinculo()], { contact: { isBlocked: true, deceasedAt: null, suppressions: [] } });
    expect(resolveContactRestriction(blocked)).toMatchObject({ kind: 'blocked', blocksReplies: true });
    const listed = buildVinculos([], {
      suppressed: true,
      contact: { isBlocked: false, deceasedAt: null, suppressions: [{ id: 's', reason: 'NAO_ME_PERTURBE', createdAt: daysAgo(9) }] },
    });
    const restriction = resolveContactRestriction(listed);
    expect(restriction).toMatchObject({ kind: 'suppressed', blocksReplies: false });
    expect(restriction.description).toContain('Não Me Perturbe');
  });
});

describe('origem e proveniência', () => {
  it('identifica o lead vindo do Margens pela data do primeiro encaminhamento', () => {
    const data = buildVinculos([
      buildVinculo({ handedOffAt: daysAgo(2) }),
      buildVinculo({ id: 'vinc-2', handedOffAt: daysAgo(20) }),
    ]);
    expect(resolveMargensOrigin(data)).toEqual({ source: 'margens', label: 'Margens', at: daysAgo(20) });
    expect(resolveMargensOrigin(buildVinculos([]))).toBeNull();
    expect(resolveMargensOrigin(buildVinculos([buildVinculo({ source: 'outro' })]))).toBeNull();
  });

  it('lista a fonte dos dados de contato com a data', () => {
    const [entry] = resolveContactProvenance(singleVinculo);
    expect(entry).toMatchObject({ source: 'Base cadastral Exemplo', expired: false });
    expect(describeProvenance(entry)).toMatch(/^Base cadastral Exemplo · obtido em \d{2}\/\d{2}\/2027 · vale até \d{2}\/\d{2}\/2027$/);
    expect(describeProvenance({ ...entry, expired: true })).toMatch(/· vencido$/);
    const none = buildVinculos([buildVinculo({ contacts: { source: null, enrichedAt: null, expiresAt: null, expiredAt: null, expired: false } })]);
    expect(resolveContactProvenance(none)).toEqual([]);
  });
});

describe('normalizeVinculos', () => {
  it('aceita o envelope da API e completa o que faltar', () => {
    expect(normalizeVinculos({ success: true, data: singleVinculo }).items).toHaveLength(1);
    expect(normalizeVinculos(undefined)).toMatchObject({ suppressed: false, items: [] });
    expect(normalizeVinculos({ data: { items: [null, { id: 'a' }] } })).toMatchObject({
      contact: { isBlocked: false, deceasedAt: null, suppressions: [] },
      items: [{ id: 'a' }],
    });
  });
});
