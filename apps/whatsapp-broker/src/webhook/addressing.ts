import { isLidJid, normalizeUserJid } from '../messages/jid.js';

type MutableKey = Record<string, unknown>;

const FIELDS = [
  { field: 'remoteJid', alt: 'remoteJidAlt', original: 'remoteJidLid' },
  { field: 'participant', alt: 'participantAlt', original: 'participantLid' },
] as const;

/**
 * Baileys 7 pode endereçar conversas por LID (`123@lid`), que a API não entende (ela extrai o telefone do JID).
 * Troca `remoteJid`/`participant` pelo JID de telefone — usando `remoteJidAlt`/`participantAlt` do próprio
 * evento ou o mapeamento LID→PN da sessão — e guarda o LID original em `remoteJidLid`/`participantLid`.
 * Devolve os LIDs que não puderam ser resolvidos (a mensagem segue mesmo assim).
 */
export const rewriteLidAddressing = async (
  key: MutableKey | null | undefined,
  resolvePn: (lid: string) => Promise<string | null>,
): Promise<string[]> => {
  if (!key) return [];
  const unresolved: string[] = [];

  for (const { field, alt, original } of FIELDS) {
    const value = key[field];
    if (typeof value !== 'string' || !isLidJid(value)) continue;

    const altValue = key[alt];
    let pn = typeof altValue === 'string' && altValue.includes('@') && !isLidJid(altValue) ? altValue : null;
    if (!pn) {
      const resolved = await resolvePn(value);
      pn = resolved && !isLidJid(resolved) ? resolved : null;
    }

    if (pn) {
      key[original] = value;
      key[field] = normalizeUserJid(pn);
    } else {
      unresolved.push(value);
    }
  }

  return unresolved;
};
