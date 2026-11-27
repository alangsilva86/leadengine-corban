/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiPostMock = vi.fn();
const apiGetMock = vi.fn();

vi.mock('@/lib/api.js', () => ({
  apiPost: (...args) => apiPostMock(...args),
  apiGet: (...args) => apiGetMock(...args),
}));

const createContactConsentMock = vi.fn();
const updateContactInssMock = vi.fn();

vi.mock('@/features/outreach/api.js', () => ({
  createContactConsent: (...args) => createContactConsentMock(...args),
  updateContactInss: (...args) => updateContactInssMock(...args),
}));

const invalidateQueriesMock = vi.fn();

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useQueryClient: () => ({
      invalidateQueries: invalidateQueriesMock,
    }),
  };
});

let useManualConversationLauncher;
let validateManualPayload;
let MANUAL_PAYLOAD_ERRORS;
let MANUAL_PAYLOAD_LIMITS;

beforeEach(async () => {
  ({
    useManualConversationLauncher,
    validateManualPayload,
    MANUAL_PAYLOAD_ERRORS,
    MANUAL_PAYLOAD_LIMITS,
  } = await import('../useManualConversationLauncher.js'));
});

describe('useManualConversationLauncher', () => {
  const createWrapper = () => {
    const client = new QueryClient();
    return ({ children }) => createElement(QueryClientProvider, { client }, children);
  };

  afterEach(() => {
    apiPostMock.mockReset();
    apiGetMock.mockReset();
    invalidateQueriesMock.mockReset();
    createContactConsentMock.mockReset();
    updateContactInssMock.mockReset();
  });

  it('envia o payload formatado e retorna o ticket criado', async () => {
    apiGetMock.mockResolvedValue({
      data: {
        items: [{ id: 'contact-123', phone: '+5511988887766' }],
      },
    });
    apiPostMock.mockResolvedValue({
      queued: true,
      ticketId: 'ticket-123',
      messageId: 'message-abc',
      status: 'PENDING',
      externalId: null,
      error: null,
    });

    const { result } = renderHook(() => useManualConversationLauncher(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.launch({
        phone: '+55 (11) 98888-7766',
        message: '  Olá ',
        instanceId: 'instance-001',
      });
    });

    expect(apiGetMock).toHaveBeenCalledWith(expect.stringContaining('/api/contacts?'));
    expect(apiPostMock).toHaveBeenCalledWith(
      '/api/contacts/contact-123/messages',
      expect.objectContaining({
        payload: { type: 'text', text: 'Olá' },
        instanceId: 'instance-001',
        to: '+5511988887766',
        idempotencyKey: expect.any(String),
      }),
      expect.objectContaining({
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      })
    );

    await waitFor(() => {
      expect(result.current.data?.ticketId).toBe('ticket-123');
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['chat', 'messages', 'ticket-123'],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: ['chat', 'tickets'] });
  });

  it('cria o contato quando necessário antes de enviar', async () => {
    apiGetMock.mockResolvedValue({ data: { items: [] } });
    apiPostMock
      .mockResolvedValueOnce({
        data: { id: 'contact-new', phone: '+5531988887777' },
      })
      .mockResolvedValueOnce({
        queued: true,
        ticketId: 'ticket-999',
        messageId: 'message-new',
        status: 'PENDING',
        externalId: null,
        error: null,
      });

    const { result } = renderHook(() => useManualConversationLauncher(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.launch({
        phone: '+55 (31) 98888-7777',
        message: 'Iniciando',
        instanceId: 'instance-123',
      });
    });

    expect(apiPostMock).toHaveBeenNthCalledWith(
      1,
      '/api/contacts',
      { name: '+5531988887777', phone: '+5531988887777' }
    );
    expect(apiPostMock).toHaveBeenNthCalledWith(
      2,
      '/api/contacts/contact-new/messages',
      expect.objectContaining({
        payload: { type: 'text', text: 'Iniciando' },
        instanceId: 'instance-123',
        to: '+5531988887777',
        idempotencyKey: expect.any(String),
      }),
      expect.any(Object)
    );
  });

  it('normaliza JIDs do WhatsApp antes de enviar', async () => {
    apiGetMock.mockResolvedValue({
      data: { items: [{ id: 'contact-123', phone: '+5511999998888' }] },
    });
    apiPostMock.mockResolvedValue({ queued: true, ticketId: 'ticket-555' });

    const { result } = renderHook(() => useManualConversationLauncher(), { wrapper: createWrapper() });

    await act(async () => {
      await result.current.launch({
        phone: '5511999998888@s.whatsapp.net',
        message: ' Olá ',
        instanceId: 'instance-jid',
      });
    });

    expect(apiGetMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/contacts?limit=5&search=5511999998888')
    );
    expect(apiPostMock).toHaveBeenCalledWith(
      '/api/contacts/contact-123/messages',
      expect.objectContaining({ to: '+5511999998888', instanceId: 'instance-jid' }),
      expect.any(Object)
    );
  });

  it('falha ao enviar quando faltam dados obrigatórios', async () => {
    const { result } = renderHook(() => useManualConversationLauncher(), {
      wrapper: createWrapper(),
    });

    await expect(
      result.current.launch({ phone: '', message: 'hi', instanceId: 'abc' })
    ).rejects.toThrow('Informe um telefone válido com DDD e país.');

    await expect(
      result.current.launch({ phone: '12345', message: 'hi', instanceId: 'abc' })
    ).rejects.toThrow('Informe um telefone válido com DDD e país.');

    await expect(
      result.current.launch({ phone: '(11) 90000-0000', message: '   ', instanceId: 'abc' })
    ).rejects.toThrow('Digite a mensagem inicial.');

    await expect(
      result.current.launch({ phone: '(11) 90000-0000', message: 'olá', instanceId: '' })
    ).rejects.toThrow('Selecione uma instância conectada.');
  });

  it('valida e normaliza o payload em um único ponto', () => {
    const valid = validateManualPayload({
      phone: '+55 (11) 98888-1234',
      message: '  Olá  ',
      instanceId: ' instance-001 ',
    });

    expect(valid.errors).toBeNull();
    expect(valid.payload).toEqual({
      phone: '+5511988881234',
      digits: '5511988881234',
      message: 'Olá',
      instanceId: 'instance-001',
    });

    const invalid = validateManualPayload({
      phone: '1234',
      message: '',
      instanceId: '',
    });

    expect(invalid.payload).toBeNull();
    expect(invalid.errors).toEqual({
      phone: MANUAL_PAYLOAD_ERRORS.phone,
      message: MANUAL_PAYLOAD_ERRORS.message,
      instanceId: MANUAL_PAYLOAD_ERRORS.instance,
    });

    const tooLong = validateManualPayload({
      phone: `+55${'9'.repeat(MANUAL_PAYLOAD_LIMITS.maxPhoneDigits + 2)}`,
      message: 'ok',
      instanceId: 'abc',
    });

    expect(tooLong.payload).toBeNull();
    expect(tooLong.errors?.phone).toBe(MANUAL_PAYLOAD_ERRORS.phone);
  });
  const consent = {
    legalBasis: 'CONSENT',
    sourceType: 'DIRECT',
    source: 'Formulário do site',
    collectedAt: '2026-11-20T15:00:00.000Z',
    consentText: 'Aceito receber contato pelo WhatsApp.',
  };
  const inss = { isInssBeneficiary: true, inssBenefitGrantedAt: '2026-01-10T15:00:00.000Z' };

  it('registra o consentimento e o INSS antes da primeira mensagem', async () => {
    const calls = [];
    apiGetMock.mockResolvedValue({ data: { items: [{ id: 'contact-123', phone: '+5511988887766' }] } });
    createContactConsentMock.mockImplementation(async () => calls.push('consent'));
    updateContactInssMock.mockImplementation(async () => calls.push('inss'));
    apiPostMock.mockImplementation(async (path) => {
      calls.push(path);
      return { queued: true, ticketId: 'ticket-1' };
    });

    const { result } = renderHook(() => useManualConversationLauncher(), { wrapper: createWrapper() });
    await act(async () => {
      await result.current.launch({ phone: '+55 11 98888-7766', message: 'Olá', instanceId: 'i-1', consent, inss });
    });

    expect(createContactConsentMock).toHaveBeenCalledWith('contact-123', consent);
    expect(updateContactInssMock).toHaveBeenCalledWith('contact-123', inss);
    expect(calls).toEqual(['consent', 'inss', '/api/contacts/contact-123/messages']);
  });

  it('não duplica o consentimento quando o envio é recusado e o atendente tenta de novo', async () => {
    apiGetMock.mockResolvedValue({ data: { items: [{ id: 'contact-123', phone: '+5511988887766' }] } });
    const blocked = Object.assign(new Error('Fora do horário'), {
      status: 409,
      payload: { success: false, error: { code: 'OUTSIDE_CONTACT_HOURS', details: { nextWindowAt: '2026-11-30T12:00:00Z' } } },
    });
    apiPostMock.mockRejectedValueOnce(blocked).mockResolvedValueOnce({ queued: true, ticketId: 'ticket-1' });

    const { result } = renderHook(() => useManualConversationLauncher(), { wrapper: createWrapper() });
    const payload = { phone: '+55 11 98888-7766', message: 'Olá', instanceId: 'i-1', consent, inss };
    await act(async () => {
      await expect(result.current.launch(payload)).rejects.toMatchObject({ payload: { error: { code: 'OUTSIDE_CONTACT_HOURS' } } });
    });
    await act(async () => {
      await result.current.launch(payload);
    });

    expect(createContactConsentMock).toHaveBeenCalledTimes(1);
    expect(apiPostMock).toHaveBeenCalledTimes(2);
  });

  it('reconhece a mesma autorização de hoje mesmo com o horário "agora" diferente a cada tentativa', async () => {
    apiGetMock.mockResolvedValue({ data: { items: [{ id: 'contact-123', phone: '+5511988887766' }] } });
    const blocked = Object.assign(new Error('Aguarde'), {
      status: 429,
      payload: { success: false, error: { code: 'OUTREACH_PACING', details: { retryAt: '2026-11-25T13:01:30Z' } } },
    });
    apiPostMock.mockRejectedValueOnce(blocked).mockResolvedValueOnce({ queued: true, ticketId: 'ticket-1' });

    const { result } = renderHook(() => useManualConversationLauncher(), { wrapper: createWrapper() });
    const first = new Date(2026, 10, 25, 10, 0, 0);
    const second = new Date(2026, 10, 25, 10, 2, 0);
    await act(async () => {
      await expect(
        result.current.launch({ phone: '+55 11 98888-7766', message: 'Olá', instanceId: 'i-1', consent: { ...consent, collectedAt: first.toISOString() } }),
      ).rejects.toBe(blocked);
    });
    await act(async () => {
      await result.current.launch({ phone: '+55 11 98888-7766', message: 'Olá', instanceId: 'i-1', consent: { ...consent, collectedAt: second.toISOString() } });
    });

    expect(createContactConsentMock).toHaveBeenCalledTimes(1);
    // Nenhum bloqueio de política é repetido automaticamente: 1 tentativa recusada + 1 nova, feita pelo atendente.
    expect(apiPostMock).toHaveBeenCalledTimes(2);
  });
});

