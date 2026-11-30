import type { Tone } from '@/lib/tones';

import type { InstagramAvailability, MetaAuthorizationPage, PageAvailability } from '../types';

export type AvailabilityCopy = { label: string; tone: Tone; explanation: string | null; selectable: boolean };

export const PAGE_AVAILABILITY: Record<PageAvailability, AvailabilityCopy> = {
  AVAILABLE: { label: 'Pronta', tone: 'success', explanation: null, selectable: true },
  CONNECTED_HERE: {
    label: 'Já conectada aqui',
    tone: 'info',
    explanation: 'Marque para atualizar o acesso. Filas e formulários continuam como estão.',
    selectable: true,
  },
  CONNECTED_ELSEWHERE: {
    label: 'Já conectada em outra conta do LeadEngine',
    tone: 'neutral',
    explanation: 'Para conectar aqui, desconecte primeiro na outra conta do LeadEngine. Assim nenhuma conversa se perde.',
    selectable: false,
  },
  INSUFFICIENT_ROLE: {
    label: 'Sua função na Página não permite conectar',
    tone: 'warning',
    explanation: 'Peça acesso total à Página a quem a administra, ou peça para essa pessoa conectar.',
    selectable: false,
  },
};

export const INSTAGRAM_AVAILABILITY: Record<InstagramAvailability, AvailabilityCopy> = {
  AVAILABLE: { label: 'Pronta', tone: 'success', explanation: null, selectable: true },
  CONNECTED_HERE: { label: 'Já conectada aqui', tone: 'info', explanation: null, selectable: true },
  CONNECTED_ELSEWHERE: {
    label: 'Já conectada em outra conta do LeadEngine',
    tone: 'neutral',
    explanation: 'Desconecte na outra conta do LeadEngine para conectar aqui.',
    selectable: false,
  },
};

export const describePageAvailability = (page: Pick<MetaAuthorizationPage, 'availability' | 'canConnect'>): AvailabilityCopy => {
  // A API pode marcar AVAILABLE com canConnect=false (função insuficiente para o propósito).
  if (!page.canConnect && page.availability !== 'CONNECTED_ELSEWHERE') return PAGE_AVAILABILITY.INSUFFICIENT_ROLE;
  return PAGE_AVAILABILITY[page.availability] ?? PAGE_AVAILABILITY.INSUFFICIENT_ROLE;
};

export const describeInstagramAvailability = (availability: InstagramAvailability) =>
  INSTAGRAM_AVAILABILITY[availability] ?? INSTAGRAM_AVAILABILITY.CONNECTED_ELSEWHERE;

/** Seleção inicial: Páginas prontas já vêm marcadas (o cliente acabou de escolhê-las na Meta). */
export const defaultPageSelection = (page: MetaAuthorizationPage) => {
  const pageCopy = describePageAvailability(page);
  const fresh = pageCopy.selectable && page.availability === 'AVAILABLE';
  const igCopy = page.instagram ? describeInstagramAvailability(page.instagram.availability) : null;
  return {
    messenger: fresh,
    instagram: fresh && Boolean(igCopy?.selectable) && page.instagram?.availability === 'AVAILABLE',
    leads: fresh,
  };
};
