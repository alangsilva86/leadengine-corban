import { checkFirstMessageContent } from '../../outreach/content';
import { extensoName } from './extenso';
import {
  applyScenarioChanges,
  blockType, type Cell, isLeadEngineWebhook, LIMITS, model, parseCells, readWhatsAppBody, type ScenarioChange, str, whatsAppPriority,
} from './scenario';

/**
 * Diagnóstico do roteiro: o que, em cada etapa da ligação, faz a URA perder contato, tempo de linha ou mensagem.
 *
 * As regras vêm do que as ligações reais mostraram (docs/voximplant.md, seção 5): mensagem de WhatsApp recusada por
 * corpo quebrado ou por não cumprir a regra do primeiro contato, duas mensagens seguidas para o mesmo cliente, quem
 * não atende marcado como sucesso (e nunca mais chamado), valor em dinheiro lido como número. As regras de conteúdo
 * do WhatsApp são as mesmas da política de outreach (checkFirstMessageContent): o que passa aqui passa lá.
 *
 * Só leitura: cada problema pode trazer uma sugestão (`fix`) no formato das alterações do editor, que o usuário
 * aplica, revê e salva.
 */

export type IssueSeverity = 'error' | 'warning' | 'tip';

export type ScenarioIssue = {
  code: string;
  severity: IssueSeverity;
  /** Passo a que o problema se refere (null = o roteiro todo). */
  stepId: string | null;
  title: string;
  detail: string;
  fix?: { label: string; changes: ScenarioChange[] };
};

export type ReviewContext = {
  /** Nome da empresa exigido no primeiro contato (configuração de outreach). */
  companyName: string | null;
  /** Intervalo mínimo entre primeiros contatos do mesmo número, em segundos. */
  pacingSeconds: number;
  /** Teto diário de primeiros contatos do tenant. */
  dailyCap: number;
};

const SAIR_LINE = 'Para deixar de receber mensagens, responda SAIR.';
/** Acima disto o toque quase sempre termina na caixa postal da operadora, com a linha ocupada o tempo todo. */
const MAX_RING_SECONDS = 40;
const SUGGESTED_RING_SECONDS = 30;
const MONEY_VARIABLES = ['saque', 'margem'];

const normalize = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Como o cliente chegou a um passo: a última decisão da ligação no caminho até ele. */
type Route = 'start' | 'answered' | 'noAnswer' | 'voicemail' | 'accepted' | 'refused' | 'noResponse';

const NEGATIVE = /^(nao|no|negativo|recus\w*|sem interesse)\b/;

type Port = { id: string; label: string; key: string; phrases: string[] };
const portsOf = (cell: Cell): Port[] => (Array.isArray(model(cell).ports) ? model(cell).ports as Array<Record<string, unknown>> : []).map((port) => ({
  id: str(port.id),
  label: str(port.displayString) || str(port.id),
  key: str(port.buttonString),
  phrases: Array.isArray(port.asr_text) ? port.asr_text.filter((item): item is string => typeof item === 'string') : [],
}));

const isNegativeAnswer = (port: Port) => NEGATIVE.test(normalize(port.label));

function routeAfter(cell: Cell, port: string | undefined, current: Route): Route {
  const type = blockType(cell);
  if (type === 'CallPSTN') return port === 'SUCCESS' ? 'answered' : port === 'voiceMailDetection' ? 'voicemail' : 'noAnswer';
  if (type === 'IVRASR' || type === 'IVR') {
    if (port === 'ERROR') return 'noResponse';
    const answer = portsOf(cell).find((item) => item.id === port);
    return answer && isNegativeAnswer(answer) ? 'refused' : 'accepted';
  }
  return current;
}

type WhatsAppStep = { cell: Cell; text: string; valid: boolean; values: Record<string, unknown>; enabled: boolean };

function whatsAppStep(cell: Cell): WhatsAppStep | null {
  if (blockType(cell) !== 'HTTPRequest') return null;
  const request = (model(cell).json ?? {}) as { destination?: { url?: unknown }; body?: unknown };
  if (!isLeadEngineWebhook(str(request.destination?.url))) return null;
  const body = readWhatsAppBody(str(request.body));
  return body ? { cell, text: body.text, valid: body.valid, values: body.values, enabled: body.values.enabled !== false } : null;
}

const labelOf = (cell: Cell, fallback: string) => str(model(cell).blockLabel).trim() || fallback;
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

export function reviewScenario(json: string, context: ReviewContext): ScenarioIssue[] {
  const cells = parseCells(json);
  const blocks = new Map(cells.filter((cell) => cell.type !== 'standard.Link').map((cell) => [cell.id, cell]));
  const links = cells.filter((cell) => cell.type === 'standard.Link' && cell.source?.id && cell.target?.id && blocks.has(cell.target.id));
  const outgoing = (id: string) => links.filter((link) => link.source?.id === id);

  // Por onde o cliente chega a cada passo, e quais mensagens de WhatsApp (ligadas) já passaram no caminho.
  const routes = new Map<string, Set<Route>>();
  const earlier = new Map<string, Set<string>>();
  const messages = new Map<string, WhatsAppStep>();
  for (const cell of blocks.values()) {
    const step = whatsAppStep(cell);
    if (step) messages.set(cell.id, step);
  }
  const start = [...blocks.values()].find((cell) => blockType(cell) === 'ScenarioStart');
  const visited = new Set<string>();
  const queue: Array<{ id: string; route: Route; sent: string[] }> = start ? [{ id: start.id, route: 'start', sent: [] }] : [];
  while (queue.length) {
    const { id, route, sent } = queue.shift()!;
    const key = `${id}|${route}|${sent.join(',')}`;
    if (visited.has(key) || visited.size > 5_000) continue;
    visited.add(key);
    (routes.get(id) ?? routes.set(id, new Set()).get(id)!).add(route);
    const before = earlier.get(id) ?? earlier.set(id, new Set()).get(id)!;
    for (const item of sent) before.add(item);
    const cell = blocks.get(id)!;
    const message = messages.get(id);
    // Conta também a mensagem com o corpo quebrado: quando for corrigida, ela passa a sair.
    const nextSent = message?.enabled && !sent.includes(id) ? [...sent, id] : sent;
    for (const link of outgoing(id)) queue.push({ id: link.target!.id!, route: routeAfter(cell, link.source?.port, route), sent: nextSent });
  }
  const routesOf = (id: string) => routes.get(id) ?? new Set<Route>();

  const issues: ScenarioIssue[] = [];
  const add = (issue: ScenarioIssue) => issues.push(issue);

  /* ------------------------------------------------------------------ Ligação */
  for (const cell of blocks.values()) {
    if (blockType(cell) !== 'CallPSTN') continue;
    const m = model(cell);
    const ring = Number(m.dialingTime) || 0;
    if (ring > MAX_RING_SECONDS) {
      add({
        code: 'CALL_RING_TOO_LONG', severity: 'warning', stepId: cell.id,
        title: `A ligação toca por ${ring} segundos`,
        detail: `Quem vai atender costuma atender nos primeiros 20 a 30 segundos; depois disso, em geral, quem atende é a caixa postal da operadora. Cada ligação não atendida segura uma linha da campanha pelo tempo todo: com ${SUGGESTED_RING_SECONDS} segundos, as mesmas linhas fazem mais tentativas por hora.`,
        fix: { label: `Tocar por ${SUGGESTED_RING_SECONDS} segundos`, changes: [{ stepId: cell.id, field: 'dialSeconds', value: SUGGESTED_RING_SECONDS }] },
      });
    }
    if (m.vmd !== true) {
      add({
        code: 'CALL_NO_VOICEMAIL_DETECTION', severity: 'warning', stepId: cell.id,
        title: 'A detecção de caixa postal está desligada',
        detail: 'Sem ela a URA fala a oferta inteira para a caixa postal: a ligação é cobrada, conta como atendida e o cliente não ouviu nada.',
        fix: { label: 'Ligar a detecção de caixa postal', changes: [{ stepId: cell.id, field: 'voicemailDetection', value: true }] },
      });
    }
  }

  // Quem não atendeu e mesmo assim tem a tentativa marcada como sucesso: a campanha não liga de novo.
  const successOnNoAnswer = [...blocks.values()].find((cell) => blockType(cell) === 'SuccessAttempt' && routesOf(cell.id).has('noAnswer'));
  if (successOnNoAnswer) {
    add({
      code: 'NO_ANSWER_MARKED_SUCCESS', severity: 'warning', stepId: successOnNoAnswer.id,
      title: 'Quem não atende é marcado como sucesso e não é chamado de novo',
      detail: 'O caminho de "Não atendeu" termina em "Marca a ligação como sucesso". Para a Vox, a tentativa deu certo: as novas tentativas configuradas na campanha nunca acontecem para esse contato, e o número "Sucesso no roteiro" passa a contar ligações que ninguém atendeu. Para a campanha tentar de novo em outro horário, tire esse passo do caminho de quem não atendeu, no editor da Vox. A mensagem de WhatsApp não se repete: o LeadEngine envia um único lembrete por contato.',
    });
  }

  /* ------------------------------------------------------------------ Pergunta (fala e reconhecimento) */
  for (const cell of blocks.values()) {
    const type = blockType(cell);
    const m = model(cell);
    const speaks = type === 'IVRASR' || type === 'IVR' || type === 'TTSPlayer';
    if (!speaks || (m.playerType && m.playerType !== 'tts')) continue;

    const texts: Array<{ field: 'text' | 'retryText'; value: string }> = [{ field: 'text', value: str(m.ttsText) }];
    if (type !== 'TTSPlayer' && m.error_flag !== false) texts.push({ field: 'retryText', value: str(m.error_ttsText) });

    for (const { field, value } of texts) {
      // Dinheiro em número: cada voz lê "R$ 3.317,30" de um jeito. A variável por extenso existe para isso.
      const money = MONEY_VARIABLES.filter((name) => new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(value));
      if (money.length) {
        const fixed = money.reduce((text, name) => text.replace(new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'g'), `{{${extensoName(name)}}}`), value);
        add({
          code: 'SPEECH_MONEY_AS_NUMBER', severity: 'warning', stepId: cell.id,
          title: `A fala usa ${money.map((name) => `{{${name}}}`).join(' e ')}, que chega à voz como "R$ 3.317,30"`,
          detail: 'A voz sintética lê valores em número de formas diferentes ("três ponto três um sete", "reais" fora do lugar). Use a variável por extenso, que o LeadEngine já envia na lista: o cliente ouve "três mil trezentos e dezessete reais e trinta centavos".',
          ...(fixed.length <= LIMITS.speech ? {
            fix: { label: `Trocar por ${money.map((name) => `{{${extensoName(name)}}}`).join(' e ')}`, changes: [{ stepId: cell.id, field, value: fixed }] },
          } : {}),
        });
      }
      // Sem pontuação a voz não faz pausa: a frase sai num fôlego só e o cliente perde a instrução.
      if (value.trim().length > 60 && !/[.!?;:,\n]/.test(value)) {
        add({
          code: 'SPEECH_WITHOUT_PAUSES', severity: 'tip', stepId: cell.id,
          title: field === 'retryText' ? 'A fala de repetição não tem pontuação' : 'A fala não tem pontuação',
          detail: 'A voz sintética usa pontos e vírgulas para respirar. Sem eles o texto sai emendado. Separe as frases: "Não entendi. Digite 1 para sim, ou 2 para não."',
        });
      }
    }

    if (type === 'TTSPlayer') continue;
    const ports = portsOf(cell);
    const keys = new Set(ports.map((port) => port.key).filter(Boolean));
    const spoken = texts.map((item) => item.value).join(' ');
    const mentioned = [...spoken.matchAll(/(?:digite|tecle|aperte|pressione|disque)\s+(?:o\s+|a\s+tecla\s+)?(\d)|\b(\d)\s+para\b/gi)].map((match) => match[1] ?? match[2]!);
    const unknownKeys = [...new Set(mentioned)].filter((digit) => !keys.has(digit));
    if (mentioned.length && m.ivrDTMF === false) {
      add({
        code: 'QUESTION_KEYS_DISABLED', severity: 'warning', stepId: cell.id,
        title: 'A fala pede para digitar, mas a pergunta não aceita teclas',
        detail: 'A resposta por tecla está desligada neste passo. Ligue-a no editor da Vox ou tire a instrução da fala.',
      });
    } else if (unknownKeys.length) {
      add({
        code: 'QUESTION_KEY_WITHOUT_ANSWER', severity: 'warning', stepId: cell.id,
        title: `A fala cita a tecla ${unknownKeys.join(', ')}, que não leva a nenhuma resposta`,
        detail: `As teclas configuradas são: ${ports.filter((port) => port.key).map((port) => `${port.key} = ${port.label}`).join('; ') || 'nenhuma'}. Quem digitar outra tecla cai em "não entendi".`,
      });
    }

    // A mesma frase em duas respostas: o reconhecimento não tem como escolher.
    const owners = new Map<string, string[]>();
    for (const port of ports) {
      for (const phrase of new Set(port.phrases.map(normalize))) owners.set(phrase, [...(owners.get(phrase) ?? []), port.label]);
    }
    const shared = [...owners].filter(([, labels]) => labels.length > 1);
    if (shared.length) {
      add({
        code: 'QUESTION_PHRASE_IN_TWO_ANSWERS', severity: 'error', stepId: cell.id,
        title: `${plural(shared.length, 'Uma frase vale', 'Há frases que valem')} para duas respostas ao mesmo tempo`,
        detail: `${shared.map(([phrase, labels]) => `"${phrase}" está em ${labels.map((label) => `“${label}”`).join(' e ')}`).join('; ')}. Deixe cada frase em uma resposta só.`,
      });
    }
  }

  /* ------------------------------------------------------------------ WhatsApp */
  const active = [...messages.values()].filter((message) => message.enabled);
  for (const message of active) {
    const { cell } = message;
    const name = labelOf(cell, 'Mensagem de WhatsApp');
    const reach = routesOf(cell.id);

    if (!message.valid) {
      add({
        code: 'WHATSAPP_BODY_BROKEN', severity: 'error', stepId: cell.id,
        title: `"${name}" não é enviada: o corpo da requisição está quebrado`,
        detail: 'O corpo não é um JSON válido (falta fechar o texto), então o LeadEngine recusa a requisição em todas as ligações que passam por aqui (erro 400). O texto que deu para recuperar está no campo da mensagem: confira se está completo e salve para o corpo ser reescrito corretamente.',
        fix: { label: 'Reescrever o corpo com o texto recuperado', changes: [{ stepId: cell.id, field: 'text', value: message.text }] },
      });
    }
    if (typeof message.values.eventId !== 'string' || !message.values.eventId.trim()) {
      add({
        code: 'WHATSAPP_WITHOUT_EVENT_ID', severity: 'error', stepId: cell.id,
        title: `"${name}" não tem eventId`,
        detail: 'O LeadEngine exige um eventId por disparo (é o que impede a mesma mensagem de sair duas vezes). No editor da Vox, acrescente ao corpo, por exemplo: "eventId": "{{phone}}-{{inicio_chamada}}-nome-do-passo".',
      });
    }

    // Regra do primeiro contato (a mesma da política de outreach): empresa, SAIR e nada de link.
    const content = checkFirstMessageContent({ content: { text: message.text, hasMedia: false }, companyName: context.companyName });
    const missing = content.missing.filter((item) => item !== 'NO_MEDIA');
    if (missing.length) {
      const reasons = [
        missing.includes('COMPANY_NAME') && (context.companyName
          ? `não traz o nome da empresa exatamente como está na configuração ("${context.companyName}")`
          : 'o nome da empresa ainda não foi preenchido em Configurações → Primeiro contato'),
        missing.includes('SAIR_INSTRUCTION') && 'não orienta a responder SAIR',
        missing.includes('NO_URL') && 'tem link (primeira mensagem com link é o padrão mais denunciado como spam)',
      ].filter(Boolean);
      const withSair = `${message.text.trimEnd()}\n\n${SAIR_LINE}`;
      add({
        code: 'WHATSAPP_FIRST_MESSAGE_RULES', severity: 'error', stepId: cell.id,
        title: `"${name}" é recusada como primeiro contato`,
        detail: `A mensagem ${reasons.join(', ')}. Para quem nunca conversou com este número, o LeadEngine recusa o envio (erro 422) e o cliente não recebe nada.`,
        ...(missing.includes('SAIR_INSTRUCTION') && withSair.length <= LIMITS.whatsapp
          ? { fix: { label: 'Acrescentar a instrução de SAIR', changes: [{ stepId: cell.id, field: 'text', value: withSair }] } }
          : {}),
      });
    }

    // Segunda mensagem para o mesmo cliente na mesma ligação: só a primeira sai.
    const previous = [...(earlier.get(cell.id) ?? [])].map((id) => messages.get(id)!).filter((item) => item.cell.id !== cell.id);
    if (previous.length) {
      const first = previous[0]!;
      const merged = `${first.text.trimEnd()}\n\n${message.text.trim()}`;
      const alreadyMerged = normalize(first.text).includes(normalize(message.text));
      add({
        code: 'WHATSAPP_SECOND_MESSAGE', severity: 'error', stepId: cell.id,
        title: `"${name}" é a segunda mensagem da mesma ligação e nunca chega`,
        detail: `Antes dela o cliente já recebeu "${labelOf(first.cell, 'Mensagem de WhatsApp')}". O LeadEngine envia um único primeiro contato; o seguinte só é liberado se o cliente responder (ou 72 horas depois). ${alreadyMerged ? 'O texto já está na primeira mensagem: desligue esta.' : 'Junte os dois textos na primeira mensagem e desligue esta.'}`,
        fix: {
          label: alreadyMerged ? 'Desligar esta mensagem' : 'Juntar na primeira mensagem e desligar esta',
          changes: [
            ...(alreadyMerged || merged.length > LIMITS.whatsapp ? [] : [{ stepId: first.cell.id, field: 'text', value: merged }]),
            { stepId: cell.id, field: 'enabled', value: false },
          ],
        },
      });
    }

    const priority = whatsAppPriority(message.values);
    const onlyRefused = reach.size > 0 && [...reach].every((route) => route === 'refused');
    const onlyAccepted = reach.size > 0 && [...reach].every((route) => route === 'accepted');
    if (onlyRefused) {
      add({
        code: 'WHATSAPP_AFTER_REFUSAL', severity: 'warning', stepId: cell.id,
        title: `"${name}" vai para quem acabou de dizer não`,
        detail: `Cada primeiro contato gasta 1 dos ${context.dailyCap} do dia e segura o número por ${context.pacingSeconds} segundos. Uma mensagem para quem recusou a oferta pode atrasar, ou tirar a vez, da mensagem de quem aceitou; e quem disse não é quem mais denuncia. O mais seguro é não enviar.`,
        fix: { label: 'Não enviar esta mensagem', changes: [{ stepId: cell.id, field: 'enabled', value: false }] },
      });
    } else if (onlyAccepted && priority !== 'high') {
      add({
        code: 'WHATSAPP_ACCEPTED_NOT_PRIORITY', severity: 'warning', stepId: cell.id,
        title: `"${name}" é de quem aceitou a oferta, mas espera na mesma fila das outras`,
        detail: `O número envia um primeiro contato a cada ${context.pacingSeconds} segundos. Com prioridade alta, a mensagem de quem disse sim passa na frente das de quem não atendeu e pode esperar até 24 horas; sem ela, vale 4 horas e sai por ordem de chegada.`,
        fix: { label: 'Dar prioridade alta', changes: [{ stepId: cell.id, field: 'priority', value: 'high' }] },
      });
    }
    if (!previous.length && !onlyRefused && reach.size > 0 && !reach.has('accepted') && priority !== 'low') {
      add({
        code: 'WHATSAPP_NO_ANSWER_NOT_LOW', severity: 'tip', stepId: cell.id,
        title: `"${name}" vale por 4 horas e disputa a vez com as outras`,
        detail: `Esta mensagem vai para quem não atendeu ou não respondeu, que é a maioria das ligações. Com prioridade baixa ela só sai quando não há mensagem mais importante esperando e deixa de valer depois de 2 horas: um "tentei falar com você" que chega muito tempo depois perde o sentido e ainda gasta 1 dos ${context.dailyCap} primeiros contatos do dia.`,
        fix: { label: 'Dar prioridade baixa', changes: [{ stepId: cell.id, field: 'priority', value: 'low' }] },
      });
    }
    // (Para a segunda mensagem da ligação o aviso acima já basta.)
    if (!previous.length && reach.has('noAnswer') && reach.has('noResponse')) {
      add({
        code: 'WHATSAPP_SAME_FOR_ANSWERED_AND_NOT', severity: 'tip', stepId: cell.id,
        title: `"${name}" serve a dois públicos diferentes`,
        detail: 'Recebem esta mensagem quem não atendeu e também quem atendeu, ouviu a oferta e não respondeu. Um texto como "tentei falar com você" soa errado para o segundo grupo. No editor da Vox, dá para separar os dois caminhos com mensagens próprias.',
      });
    }
  }

  const order: Record<IssueSeverity, number> = { error: 0, warning: 1, tip: 2 };
  return issues.sort((a, b) => order[a.severity] - order[b.severity]);
}

/**
 * Aplica todas as sugestões do diagnóstico, uma por vez: cada uma parte do roteiro que a anterior deixou, porque
 * várias mexem no mesmo texto (reescrever o corpo, juntar duas mensagens, acrescentar o SAIR).
 */
export function applySuggestions(json: string, context: ReviewContext): { json: string; applied: ScenarioIssue[] } {
  const applied: ScenarioIssue[] = [];
  const done = new Set<string>();
  let current = json;
  for (let round = 0; round < 30; round += 1) {
    const next = reviewScenario(current, context).find((issue) => issue.fix && !done.has(`${issue.code}@${issue.stepId}`));
    if (!next?.fix) break;
    done.add(`${next.code}@${next.stepId}`);
    current = applyScenarioChanges(current, next.fix.changes);
    applied.push(next);
  }
  return { json: current, applied };
}
