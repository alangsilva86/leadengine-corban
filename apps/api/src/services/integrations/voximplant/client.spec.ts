import { describe, expect, it, vi } from 'vitest';
import { credentialsSchema, VoximplantClient } from './client';

const credentials = { apiHost: 'kitapi-br.voximplant.com', accountName: 'vox-example', token: 'test-token' };
const ok = (result: unknown, meta?: unknown) => Response.json({ success: true, result, _meta: meta });
const callsRange = { from: '2026-12-11T00:00:00-03:00', to: '2026-12-11T23:59:59-03:00' };

describe('Voximplant Kit API', () => {
  it('only accepts Kit hosts and sends the secret in the form body', async () => {
    expect(credentialsSchema.parse({ ...credentials, apiHost: 'https://KITAPI-BR.voximplant.com/' })).toEqual(credentials);
    // O que as pessoas costumam colar da tela da Kit.
    expect(credentialsSchema.parse({
      apiHost: ' https://kit-im-br.voximplant.com/api/v3 ', accountName: 'https://fator.kit.voximplant.com/campaigns', token: ' Bearer abc123 ',
    })).toEqual({ apiHost: 'kitapi-br.voximplant.com', accountName: 'fator', token: 'abc123' });
    expect(credentialsSchema.parse({ ...credentials, apiHost: 'kit-cti-br.voximplant.com' }).apiHost).toBe('kitapi-br.voximplant.com');
    const invalid = credentialsSchema.safeParse({ apiHost: 'kit.voximplant.com', accountName: 'Fator Card', token: 'a b' });
    expect(invalid.success ? [] : invalid.error.issues.map((issue) => [issue.path.join('.'), issue.message.split(' ')[0]])).toEqual([
      ['apiHost', 'Use'], ['accountName', 'Use'], ['token', 'O'],
    ]);
    for (const apiHost of ['kitapi-br.voximplant.com.attacker.example', 'kit-im-br.voximplant.com.attacker.example', 'kitapi-br.voximplant.com:80', 'https://127.0.0.1', 'https://kitapi-br.voximplant.com@attacker.example']) {
      expect(credentialsSchema.safeParse({ ...credentials, apiHost }).success).toBe(false);
    }
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok({ domain: { currency: 'USD', balance: 9.74, max_lines_count: 5, available_lines_count: 2 } }));
    await expect(new VoximplantClient(credentials, send).getAccount())
      .resolves.toEqual({ currency: 'USD', balance: 9.74, lines: { max: 5, available: 2 } });
    const [url, options] = send.mock.calls[0]!;
    expect(String(url)).toBe('https://kitapi-br.voximplant.com/api/v3/account/getAccountInfo?domain=vox-example');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    expect((options?.body as URLSearchParams).get('access_token')).toBe(credentials.token);
  });

  it('includes automated campaigns and refreshes status before pausing', async () => {
    const campaign = { id: 21, title: 'Campanha de teste', type: 'automated', status: 'ongoing' };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok([campaign])).mockResolvedValueOnce(ok({ ...campaign, status: 'paused' }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.changeCampaign('dialer', 21, 'pause', 'ongoing')).resolves.toEqual({ status: 'paused' });
    const [search, pause] = send.mock.calls;
    expect((search?.[1]?.body as URLSearchParams).get('type')).toBe('["automated","operator"]');
    expect((search?.[1]?.body as URLSearchParams).get('ids')).toBe('[21]');
    expect(String(pause?.[0])).toContain('/api/v3/campaigns/pause?');
    expect((pause?.[1]?.body as URLSearchParams).get('id')).toBe('21');

    send.mockClear().mockResolvedValueOnce(ok([{ ...campaign, status: 'paused' }]));
    await expect(client.changeCampaign('dialer', 21, 'pause', 'ongoing')).rejects.toMatchObject({ code: 'VOX_STATE_CHANGED' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('maps the legacy campaigns to their own action endpoints', async () => {
    const campaign = { id: 20, title: 'Campanha de teste', status: 'paused' };
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ok([campaign])).mockResolvedValueOnce(ok(true))
      .mockResolvedValueOnce(ok([campaign])).mockResolvedValueOnce(ok(true));
    const client = new VoximplantClient(credentials, send);
    await expect(client.changeCampaign('automated', 20, 'resume', 'paused')).resolves.toEqual({ status: null });
    await expect(client.changeCampaign('agent', 20, 'resume', 'paused')).resolves.toEqual({ status: null });
    expect(String(send.mock.calls[1]?.[0])).toContain('/api/v2/outbound/resumeCampaign?');
    expect(String(send.mock.calls[3]?.[0])).toContain('/api/v3/agentCampaigns/setCampaignStatus?');
    expect((send.mock.calls[3]?.[1]?.body as URLSearchParams).get('status')).toBe('ongoing');
  });

  it('normalizes dates, masks destinations and preserves pending and confirmed-zero costs', async () => {
    const base = { datetime_start: '2026-12-11 15:11:36', phone_b: '5544999987000', duration: 10, completion_code: 'Call_Answered' };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok([
      { ...base, id: 1, call_cost: '0.046101' },
      { ...base, id: 2, call_cost: '[{"cost":0.01},{"cost":"0.002"}]' },
      { ...base, id: 3, call_cost: '0', processing: true },
      { ...base, id: 4, call_cost: 0, processing: false },
    ], { cursor: 'next' }));
    const client = new VoximplantClient(credentials, send);
    const { items, nextCursor } = await client.calls({ ...callsRange, family: 'dialer', campaignId: 21, cursor: 'previous' });
    expect(nextCursor).toBe('next');
    expect(items[0]).toMatchObject({ startedAt: '2026-12-11T15:11:36.000Z', destination: '•••• 7000', result: 'Call_Answered' });
    expect(items.map((item) => item.costMicros)).toEqual([46_101, 12_000, null, 0]);
    const form = send.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(form.get('from')).toBe('2026-12-11 03:00:00');
    expect(form.get('to')).toBe('2026-12-12 02:59:59');
    expect(form.get('dialer_campaign_ids')).toBe('[21]');
    expect(form.get('cursor')).toBe('previous');
  });

  it('reads the full history record for storage, with campaign, scenario variables and resource costs', async () => {
    // Formato real de /api/v4/history/searchCalls numa campanha automatizada legada (dados fictícios).
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok([
      {
        id: 51069799, attempt_num: 1, datetime_start: '2026-12-11 18:30:13', phone_b: '5585900000000', duration: 0,
        call_cost: '0.0020000000949949026', call_status: false, campaign_id: 3902, dialer_campaign_id: null,
        processing: false, dialing_time: 38, completion_code: 'AMD', hangup_initiator: 'system',
        call_data: '{"first_name": "ANA", "caixa_postal": "Sim"}',
      },
      {
        id: 51069800, datetime_start: '2026-12-11 18:31:00', phone_b: null, duration: 42.4, call_cost: '0.05',
        call_status: true, campaign_id: null, dialer_campaign_id: 77, completion_code: 'Call_Answered', call_data: 'not json',
      },
    ], { cursor: 'next' }));
    const client = new VoximplantClient(credentials, send);
    const { items, nextCursor } = await client.historyPage({
      from: new Date('2026-12-11T00:00:00Z'), to: new Date('2026-12-12T00:00:00Z'),
    });
    expect(nextCursor).toBe('next');
    expect(items).toEqual([
      {
        voxCallId: 51069799, startedAt: new Date('2026-12-11T18:30:13Z'), campaign: { family: 'automated', id: 3902 },
        phone: '5585900000000', attempt: 1, durationSeconds: 0, dialingSeconds: 38, completionCode: 'AMD',
        scenarioSuccess: false, hangupInitiator: 'system', costMicros: 2_000, processing: false,
        variables: { first_name: 'ANA', caixa_postal: 'Sim' },
      },
      {
        voxCallId: 51069800, startedAt: new Date('2026-12-11T18:31:00Z'), campaign: { family: 'dialer', id: 77 },
        phone: null, attempt: null, durationSeconds: 42, dialingSeconds: null, completionCode: 'Call_Answered',
        scenarioSuccess: true, hangupInitiator: null, costMicros: 50_000, processing: false, variables: null,
      },
    ]);
    const form = send.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(form.get('from')).toBe('2026-12-11 00:00:00');
    expect(form.get('call_direction')).toBe('outgoing');
    expect(form.has('campaign_ids')).toBe(false);
  });

  it('explains business rejections that arrive as HTTP 422', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(
      { success: false, result: { error: 'Exceeded the maximum number of lines', code: 614 } }, { status: 422 },
    ));
    await expect(new VoximplantClient(credentials, send).createLegacyCampaign({ title: 'x' }))
      .rejects.toMatchObject({ status: 409, code: 'VOX_NO_LINES', details: { voxCode: 614 } });
  });

  it('modelo antigo: envia a planilha como .xlsx e espera a Vox terminar de ler o arquivo (453)', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ok({ id: 929921, campaign_id: 3903, type: 1, properties: '[]' }))
      .mockResolvedValueOnce(Response.json({ success: false, result: { error: 'processing', code: 453 } }))
      .mockResolvedValueOnce(ok({ data: [['phone', 'first_name'], ['5500000000001', 'Teste']], json: ['phone', 'first_name', 'UTC'] }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.uploadLegacyCallList(3903, new Uint8Array([80, 75]))).resolves.toEqual({ listId: 929921 });
    const [url, options] = send.mock.calls[0]!;
    expect(String(url)).toContain('/api/v2/outbound/uploadCallList?domain=vox-example');
    const form = options?.body as FormData;
    expect(form.get('campaign_id')).toBe('3903');
    expect(form.get('type')).toBe('1');
    expect((form.get('file') as File).name).toBe('contatos.xlsx');

    const wait = vi.fn(async () => undefined);
    await expect(client.legacyMatchData(929921, wait)).resolves.toEqual({ headers: ['phone', 'first_name'], keys: ['phone', 'first_name', 'UTC'] });
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it('modelo antigo: só oferece iniciar para rascunho', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ok([{ id: 30, title: 'Nova', status: 'draft' }, { id: 31, title: 'Antiga', status: 'completed' }]));
    const client = new VoximplantClient(credentials, send);
    const { items } = await client.campaigns({ family: 'automated' });
    expect(items.map((item) => [item.id, item.actions])).toEqual([[30, ['start']], [31, []]]);
    // Como o painel: acha a lista, prepara (liga a lista à campanha), inicia e lê o estado.
    send.mockResolvedValueOnce(ok([{ id: 30, title: 'Nova', status: 'draft' }]))
      .mockResolvedValueOnce(ok({ id: 555, properties: '[]' }))
      .mockResolvedValueOnce(ok({ campaign: { id: 30, status: 'draft', call_list_id: 555 }, status_data: { status: 'ok', errors: [] } }))
      .mockResolvedValueOnce(ok(true))
      .mockResolvedValueOnce(ok({ id: 30, status: 'started' }));
    await expect(client.changeCampaign('automated', 30, 'start', 'draft')).resolves.toEqual({ status: 'started' });
    const paths = send.mock.calls.slice(-4).map(([url]) => new URL(String(url)).pathname);
    expect(paths).toEqual(['/api/v2/outbound/getMainList', '/api/v2/outbound/initPreparationProcess', '/api/v2/outbound/startCampaign', '/api/v2/outbound/getCampaign']);
  });

  it('modelo antigo: não inicia quando o preparo aponta número sem transferência (781)', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok({
      campaign: { id: 30, status: 'draft', call_list_id: null },
      status_data: { status: 'error', errors: [{ message: 'Phone number without redirection', code: 781, level: 'ERROR' }] },
    }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.startLegacyCampaign(30, 555)).rejects.toMatchObject({
      code: 'VOX_CAMPAIGN_NOT_READY', message: expect.stringContaining('transferência'),
      details: { voxCode: 781, voxMessage: 'Phone number without redirection' },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]![0])).toContain('/api/v2/outbound/initPreparationProcess');
  });

  it('roteiro: explica o conflito com a versão publicada (1930), publica por cima com force e atualiza o rascunho', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: false, result: { error: 'Public scenario version differs from parent of this version.', code: 1930 } }))
      .mockResolvedValueOnce(ok({ new_draft_id: 31, published_date: '2026-12-12 00:10:00' }))
      .mockResolvedValueOnce(ok({ id: 32, json_full: '{"cells":[]}' }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.publishScenario(2427, 30)).rejects.toMatchObject({ status: 409, code: 'VOX_SCENARIO_PUBLIC_CHANGED', details: { voxCode: 1930 } });
    await client.publishScenario(2427, 30, true);
    await client.revertScenarioDraft(30);
    const [plain, forced, revert] = send.mock.calls.map(([url, options]) => [String(url), Object.fromEntries(options?.body as URLSearchParams)] as const);
    expect(plain![1]).not.toHaveProperty('force');
    expect(forced![1]).toMatchObject({ scenario_id: '2427', version_id: '30', force: '1' });
    expect(revert![0]).toContain('/api/v3/scenario/revertDraft?');
    expect(revert![1]).toMatchObject({ version_id: '30' });
    expect(revert![1]).not.toHaveProperty('scenario_id');
  });

  it('recusa sem tradução mostra o motivo da Vox', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ success: false, result: { error: 'Campaign has no call list', code: 999 } }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.deleteLegacyCampaign(30)).rejects.toMatchObject({
      code: 'VOX_REJECTED', message: 'A Vox não aceitou a operação: Campaign has no call list (código 999).',
    });
  });

  it('rejects ambiguous provider results and avoids leaking provider details', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(credentials.token, { status: 401 }));
    const client = new VoximplantClient(credentials, send);
    await expect(client.getAccount()).rejects.toMatchObject({ status: 403, code: 'VOX_ACCESS_DENIED' });
    send.mockResolvedValueOnce(ok([{ id: 20, title: 'Campanha de teste', status: 'paused' }])).mockResolvedValueOnce(ok(false));
    await expect(client.changeCampaign('automated', 20, 'resume', 'paused')).rejects.toMatchObject({ code: 'VOX_INVALID_RESPONSE' });
  });
});
