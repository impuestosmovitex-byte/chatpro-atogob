import { ChatAgentService } from './chat-agent.service';

const baseSession = {
  id: 'session-sales-test',
  companyId: 'tenant-a',
  attentionStatus: 'ai',
  context: {
    conversation_category: 'sales',
    cart: [{ variantId: 'variant-1', quantity: 1 }],
    sale_context: {
      city: 'Bogotá',
      shipping_resolution_status: 'ambiguous',
      shipping_resolution_reason: 'La regla no se pudo validar',
    },
  },
} as any;

const toolArgs = JSON.stringify({
  reason: 'Validación de envío ambiguous tras seleccionar PSE',
  summary: 'Cliente eligió PSE y el costo de envío está ambiguo',
  customer_message: 'Te paso con un asesor',
});

function harness(customerMessage = 'Pago por pse', session = baseSession) {
  const agent = Object.create(ChatAgentService.prototype) as any;
  const requestHumanAttention = jest.fn(async () => ({
    ...session,
    attentionStatus: 'human',
    assignedToName: 'Asesor',
    context: { ...session.context, handoff: { status: 'assigned' } },
  }));
  const updateSession = jest.fn(async (_id: string, patch: any) => ({
    ...session,
    context: patch.context,
  }));
  agent.agentSessionRuntimeService = {
    getSessionById: jest.fn(async () => session),
    getRecentMessages: jest.fn(async () => [{ sender: 'customer', message: customerMessage }]),
    updateSession,
    requestHumanAttention,
  };
  agent.humanAttentionMessage = jest.fn(() => 'Ya te transfiero');
  agent.resolveShippingQuoteForSession = jest.fn(async (updated: any) => updated);
  return { agent, requestHumanAttention, updateSession };
}

describe('Sales: payment and shipping errors must not auto-transfer', () => {
  it('blocks the real PSE + ambiguous-shipping handoff, keeping the cart unchanged', async () => {
    const { agent, requestHumanAttention, updateSession } = harness();
    const result = await agent.executeTool('request_human_attention', toolArgs, baseSession);
    expect(result).toEqual(expect.objectContaining({
      ok: false,
      blocked: true,
      next_action: 'resolve_missing_purchase_detail',
    }));
    expect(requestHumanAttention).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('uses the customer message, not the model-generated reason, to confirm human request', async () => {
    const { agent, requestHumanAttention } = harness(
      'Quiero hablar con un asesor por favor',
    );
    const result = await agent.executeTool('request_human_attention', toolArgs, baseSession);
    expect(result).toEqual(expect.objectContaining({ assigned: true }));
    expect(requestHumanAttention).toHaveBeenCalledTimes(1);
  });

  it('stores customer-chosen PSE as PSE, not model-guessed bank transfer', async () => {
    const { agent, updateSession } = harness();
    const result = await agent.rememberSaleContext(baseSession, {
      city: '',
      payment_interest: '',
      payment_method: 'Transferencia bancaria',
      delivery_method: '',
      cart_confirmation_requested: false,
      cart_confirmed: false,
      payment_instructions_sent: false,
      checkout_instructions_sent: false,
    });
    expect(result.sale_context.payment_method).toBe('PSE');
    expect(updateSession).toHaveBeenCalledWith(
      baseSession.id,
      expect.objectContaining({
        context: expect.objectContaining({
          sale_context: expect.objectContaining({ payment_method: 'PSE' }),
        }),
      }),
    );
  });

  it('refuses checkout for PSE if that tenant did not configure it', async () => {
    const session = {
      ...baseSession,
      context: {
        ...baseSession.context,
        sale_context: { payment_method: 'PSE', city: 'Bogotá' },
      },
    };
    const { agent } = harness('Pago por pse', session);
    agent.conversationMemoryService = {
      getCompanyProfileById: jest.fn(async () => ({
        settings: {
          commercial_flow: {
            payment_instructions: 'Aceptamos transferencia bancaria, tarjeta y crédito',
          },
        },
      })),
    };
    const result = await agent.executeTool('create_checkout_link', '{}', session);
    expect(result).toEqual(expect.objectContaining({
      ok: false,
      blocked: true,
      next_action: 'offer_company_configured_payment_methods',
    }));
  });
});
