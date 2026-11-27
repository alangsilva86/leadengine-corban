import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { errorHandler } from '../error-handler';
import { OUTREACH_ERROR_CODES, OUTREACH_ERROR_STATUS, OutreachPolicyError } from '../../services/outreach/errors';
import { normalizeSendError, respondWithSendFailure } from '../../routes/messages/send-errors';

const buildApp = (error: Error) => {
  const app = express();
  // Mesmo caminho das rotas de envio: a fronteira de envio tenta normalizar e relança o que não é do broker.
  app.post('/send', (req, res, next) => {
    if (respondWithSendFailure(req, res, error)) return;
    next(error);
  });
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  return app;
};

describe('erros de política de outreach', () => {
  it('passam intactos pela fronteira de envio e pelo errorHandler (status, código, details)', async () => {
    const error = new OutreachPolicyError('NUMBER_RESTRICTED', { reason: 'REACHOUT_TIMELOCK', until: '2026-11-25T00:00:00.000Z' });
    expect(normalizeSendError(error)).toBeNull();
    const response = await request(buildApp(error)).post('/send');
    expect(response.status).toBe(423);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: 'NUMBER_RESTRICTED',
        message: error.message,
        details: { reason: 'REACHOUT_TIMELOCK', until: '2026-11-25T00:00:00.000Z' },
        requestId: null,
      },
    });
  });

  it.each(OUTREACH_ERROR_CODES)('%s usa o status da tabela e não parece erro de conexão', async (code) => {
    const response = await request(buildApp(new OutreachPolicyError(code))).post('/send');
    expect(response.status).toBe(OUTREACH_ERROR_STATUS[code]);
    expect(response.body.error.code).toBe(code);
    expect(code).not.toMatch(/^(INSTANCE_|BROKER_)/);
    expect(typeof response.body.error.message).toBe('string');
  });
});
