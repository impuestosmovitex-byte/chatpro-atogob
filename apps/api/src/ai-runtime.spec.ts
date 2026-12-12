import { PushNotificationService } from './push-notification.service';
import OpenAI from 'openai';
import { responseModel, responseOptions } from './ai-runtime';
import { ChatAgentService } from './chat-agent.service';

test('obsolete overrides cannot reactivate the retired model', () => {
  const env = process.env;
  try {
    process.env = { ...env, OPENAI_MODEL: ' gpt-5-mini ', OPENAI_VISION_MODEL: 'gpt-5-mini-2025-08-07' };
    expect(responseModel()).toBe('gpt-5.4-mini');
    expect(responseModel(true)).toBe(responseModel());
    process.env.OPENAI_MODEL = 'custom';
    expect(responseModel(true)).toBe('custom');
  } finally { process.env = env; }
});

test.each([404, 429, 503])('SDK bounded retry and function call after HTTP %i', async status => {
  const fetch = jest.fn().mockResolvedValueOnce(Response.json({ error: { message: 'test' } },
    { status, headers: { 'retry-after-ms': '1' } }))
    .mockResolvedValue(Response.json({ output: [{ type: 'function_call', name: 'lookup_order', arguments: '{}' }] }));
  const client = new OpenAI({ apiKey: 'test', fetch, ...responseOptions });
  const response = client.responses.create({ model: responseModel(), input: 'Estado de mi pedido',
    tools: [{ type: 'function', name: 'lookup_order', parameters: { type: 'object' }, strict: false }] });
  if (status === 404) await expect(response).rejects.toMatchObject({ status });
  else expect((await response).output[0]).toMatchObject({ name: 'lookup_order' });
  expect(fetch).toHaveBeenCalledTimes(status === 404 ? 1 : 2);
});

test('second technical fault preserves context and alerts without handoff', async () => {
  const agent = Object.create(ChatAgentService.prototype);
  const reportAiIncident = jest.fn();
  agent.conversationMemoryService = { reportAiIncident };
  const updateSession = jest.fn();
  agent.agentSessionRuntimeService = { updateSession, getSessionById: async () => ({
    id: 's', companyId: 'a', context: { cart: [1], technical_failure_state: { count: 1 } },
  }) };
  expect(await agent.handleTechnicalFailure('s', 'test')).not.toMatch(/asesor/);
  expect(updateSession.mock.calls[0][1].context).toMatchObject({ cart: [1], technical_failure_state: { count: 2 } });
  expect(reportAiIncident).toHaveBeenCalledTimes(1);
});

test('technical push is scoped to active administrators of the affected company', async () => {
  const push = Object.create(PushNotificationService.prototype);
  const filters: unknown[][] = [];
  const from = (table: string) => ({
    select() { return this; },
    eq(...args: unknown[]) { filters.push(args); return this; },
    in(...args: unknown[]) {
      filters.push(args);
      return { data: table === 'app_roles' ? [{ id: 'admin-id' }] : [{ user_id: 'owner-a' }] };
    },
  });
  push.supabaseService = { getClient: () => ({ from }) };
  push.sendToUser = jest.fn();
  await push.notifyAiIncident('tenant-a');
  expect(filters).toEqual([['key', ['admin', 'owner']], ['company_id', 'tenant-a'],
    ['active', true], ['role_id', ['admin-id']]]);
  expect(push.sendToUser).toHaveBeenCalledWith('tenant-a', 'owner-a', expect.any(Object));
});
