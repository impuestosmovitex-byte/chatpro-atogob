import {
  bindingEventForAutomation,
  configuredButtonReply,
} from './automation-button-context';
import { WhatsappWebhookController } from './whatsapp-webhook.controller';
import { WhatsappTemplateExecutionService } from './whatsapp-template-execution.service';

describe('WhatsApp template replies: exact automation origin', () => {
  it('maps unique order execution id to the business template event', () => {
    expect(bindingEventForAutomation({
      automationKey: 'order_created',
      eventKey: 'shopify-order:12345',
      payload: { order_number: 100 },
    })).toBe('order_created');
    expect(bindingEventForAutomation({
      automationKey: 'payment_pending',
      eventKey: 'shopify-order:12345:payment',
    })).toBe('payment_pending');
  });

  it('maps abandoned cart steps only from a known execution', () => {
    expect(bindingEventForAutomation({
      automationKey: 'abandoned_cart',
      eventKey: 'cart:123:step:1',
      payload: { recoveryStep: 1 },
    })).toBe('abandoned_cart_step_1');
    expect(bindingEventForAutomation({
      automationKey: 'abandoned_cart',
      eventKey: 'cart:123:step:3',
      payload: { recoveryStep: 3 },
    })).toBe('abandoned_cart_step_3');
    expect(bindingEventForAutomation({
      automationKey: 'abandoned_cart',
      eventKey: 'cart:123:step:99',
    })).toBeNull();
    expect(bindingEventForAutomation({
      automationKey: 'unknown', eventKey: 'shopify-order:123',
    })).toBeNull();
  });

  it('respects per-binding messages and never guesses order identifiers', () => {
    const configured = { 'reply:Sí, recibir actualizaciones':
      'Perfecto. Enviaremos novedades de {pedido} por aquí.' };
    expect(configuredButtonReply(
      configured, 'Sí, recibir actualizaciones', 'Default',
      '#46962',
    )).toContain('#46962');
    expect(configuredButtonReply(
      configured, 'Sí, recibir actualizaciones', 'Default',
    )).toContain('tu pedido');
    expect(configuredButtonReply(
      {}, 'Sí, recibir actualizaciones', 'Default',
    )).toBe('Default');
  });
});

function makeWebhookHarness(input?: {
  slug?: string;
  automationKey?: string;
  eventKey?: string;
  buttonText?: string;
  action?: string;
}) {
  const companyId = 'tenant-one';
  const controller = Object.create(WhatsappWebhookController.prototype) as any;
  let session: any = {
    id: 'session-1',
    companyId,
    attentionStatus: 'ai',
    stage: 'main',
    context: {},
  };
  const mockedAutomation = {
    automationKey: input?.automationKey ?? 'order_created',
    eventKey: input?.eventKey ?? 'shopify-order:123',
    payload: { order_number: 46962, recoveryStep: 1 },
  };
  controller.companyIntegrationService = {
    findActiveIntegrationByExternalId: jest.fn(async () => ({ companyId })),
  };
  controller.conversationMemoryService = {
    getCompanyProfileById: jest.fn(async () => ({ id: companyId, slug: input?.slug ?? 'tenant-one', settings: {} })),
    getSessionById: jest.fn(async () => session),
    finalizeExplicitAiClosure: jest.fn(async () => true),
    getOrCreateSessionByCompanyId: jest.fn(async () => session),
    saveMessage: jest.fn(async () => 'saved'),
    touchSession: jest.fn(async () => undefined),
    updateSession: jest.fn(async (_id: string, patch: any) => {
      session = { ...session, ...patch };
      return session;
    }),
  };
  controller.automationRuntimeService = {
    findByProviderMessageId: jest.fn(async () => mockedAutomation),
  };
  controller.whatsappTemplateExecutionService = {
    resolveButtonAction: jest.fn(async (_companyId: string, text: string, event: string) =>
      event === (input?.automationKey === 'abandoned_cart'
        ? 'abandoned_cart_step_1' : 'order_created') &&
      text === (input?.buttonText ?? 'Sí, recibir actualizaciones')
        ? { action: input?.action ?? 'accept_order_updates',
            buttonText: text, eventKey: event, config: {} }
        : null,
    ),
  };
  controller.whatsappMessagingService = {
    sendText: jest.fn(async () => ({ messageId: 'out-1' })),
  };
  controller.executeTemplateButtonAction = jest.fn(async () => 'Respuesta contextual');
  controller.waitForInboundQuietWindow = jest.fn(async () => true);
  controller.isCurrentInboundMessage = jest.fn(() => true);
  controller.attachRecoveryContext = jest.fn(async (value: unknown) => value);
  controller.resolveReply = jest.fn(async () => 'Respuesta de IA contextual');
  controller.shouldSuppressExternalAutomationReply = jest.fn(() => false);
  return { controller, getSession: () => session };
}

const inbound = {
  incomingPhoneNumberId: 'phone-id',
  phone: 'test-customer',
  incomingMessageId: 'inbound-id',
  replyToProviderMessageId: 'original-template-msg-id',
  suppressReply: false,
  templateButton: false,
};

describe('WhatsApp quoted automated templates', () => {
  it('handles a plain text reply to order confirmation without showing the area menu', async () => {
    const { controller } = makeWebhookHarness();
    await controller.processIncomingText({
      ...inbound, text: 'Sí, recibir actualizaciones',
    });
    expect(controller.automationRuntimeService.findByProviderMessageId)
      .toHaveBeenCalledWith('tenant-one', 'original-template-msg-id');
    expect(controller.whatsappTemplateExecutionService.resolveButtonAction)
      .toHaveBeenCalledWith('tenant-one', 'Sí, recibir actualizaciones', 'order_created');
    expect(controller.executeTemplateButtonAction)
      .toHaveBeenCalledWith(expect.objectContaining({
        action: 'accept_order_updates', automationKey: 'order_created',
      }));
    expect(controller.resolveReply).not.toHaveBeenCalled();
    expect(controller.whatsappMessagingService.sendText)
      .toHaveBeenCalledWith('tenant-one', 'test-customer', 'Respuesta contextual');
  });

  it('routes a quoted cart button only to its own template action', async () => {
    const { controller } = makeWebhookHarness({
      automationKey: 'abandoned_cart', eventKey: 'cart:123:step:1',
      buttonText: 'Hablar con un asesor',
      action: 'cart_recovery_assistance',
    });
    await controller.processIncomingText({
      ...inbound, text: 'Hablar con un asesor', templateButton: true,
    });
    expect(controller.whatsappTemplateExecutionService.resolveButtonAction)
      .toHaveBeenCalledWith('tenant-one', 'Hablar con un asesor',
        'abandoned_cart_step_1');
    expect(controller.executeTemplateButtonAction)
      .toHaveBeenCalledWith(expect.objectContaining({
        action: 'cart_recovery_assistance', automationKey: 'abandoned_cart',
      }));
    expect(controller.resolveReply).not.toHaveBeenCalled();
  });

  it('preserves the source context when a client freely replies to the template', async () => {
    const { controller, getSession } = makeWebhookHarness();
    await controller.processIncomingText({
      ...inbound, text: '¿Qué pasó con mi pedido?',
    });
    expect(getSession().stage).toBe('active');
    expect(getSession().context.last_template_interaction.automation_key)
      .toBe('order_created');
    expect(controller.resolveReply).toHaveBeenCalled();
    expect(controller.whatsappMessagingService.sendText)
      .toHaveBeenCalledWith('tenant-one', 'test-customer',
        'Respuesta de IA contextual');
  });
});

describe('Configured automatic template actions', () => {
  it('accepts order updates and stores consent with the configured message', async () => {
    const webhook = Object.create(WhatsappWebhookController.prototype) as any;
    const updateSession = jest.fn(async () => ({ id: 'session1' }));
    webhook.conversationMemoryService = { updateSession };
    const session = {
      id: 'session1', stage: 'main', context: { order: { preserved: true } },
    } as any;
    const reply = await webhook.executeTemplateButtonAction({
      profile: { id: 'tenant-one' },
      session,
      phone: 'test-customer',
      action: 'accept_order_updates',
      buttonText: 'Sí, recibir actualizaciones',
      config: {
        'reply:Sí, recibir actualizaciones':
          'Perfecto. Cuando tengamos novedades de {pedido}, las enviaremos aquí.',
      },
      automationKey: 'order_created',
      automationPayload: { order_number: '#46962' },
    });
    expect(reply).toContain('#46962');
    expect(updateSession).toHaveBeenCalledWith('session1',
      expect.objectContaining({
        context: expect.objectContaining({
          order: { preserved: true },
          order_updates_consent: expect.objectContaining({
            accepted: true,
          }),
        }),
      }),
    );
  });

  it('asks why the cart was abandoned without handing off or deleting a cart', async () => {
    const webhook = Object.create(WhatsappWebhookController.prototype) as any;
    const updateSession = jest.fn(async () => ({ id: 'session2' }));
    webhook.conversationMemoryService = { updateSession };
    webhook.requestCustomerServiceHuman = jest.fn();
    const session = {
      id: 'session2', stage: 'main', context: {
        cart: [{ product: 'real-product', quantity: 1 }],
      },
    } as any;
    const reply = await webhook.executeTemplateButtonAction({
      profile: { id: 'tenant-two' },
      session,
      phone: 'test-customer',
      action: 'cart_recovery_assistance',
      buttonText: 'Hablar con un asesor',
      config: {},
      automationKey: 'abandoned_cart',
      automationPayload: { cartId: 'cart-1', recoveryStep: 1 },
    });
    expect(reply).toMatch(/finalizar tu compra/);
    expect(updateSession).toHaveBeenCalledWith('session2',
      expect.objectContaining({
        stage: 'sales',
        context: expect.objectContaining({
          cart: [{ product: 'real-product', quantity: 1 }],
          conversation_category: 'sales',
          cart_recovery_assistance: expect.objectContaining({
            status: 'waiting_for_issue', cart_id: 'cart-1',
          }),
        }),
      }),
    );
    expect(webhook.requestCustomerServiceHuman).not.toHaveBeenCalled();
  });
});

describe('Template button resolver uses the tenant and exact binding', () => {
  function fixture() {
    const rows = [
      { company_id: 'tenant-one', event_key: 'abandoned_cart_step_1',
        enabled: true, button_actions: { 'Hablar con un asesor': 'cart_recovery_assistance' },
        config: { 'reply:Hablar con un asesor': 'Cuéntame qué pasó.' } },
      { company_id: 'tenant-one', event_key: 'payment_pending',
        enabled: true, button_actions: { 'Hablar con un asesor': 'request_human_agent' },
        config: {} },
      { company_id: 'tenant-two', event_key: 'abandoned_cart_step_1',
        enabled: true, button_actions: { 'Hablar con un asesor': 'request_human_agent' },
        config: {} },
    ];
    const filter = { company_id: '', event_key: '', enabled: false };
    const q: any = {
      select: () => q,
      eq: (key: string, value: unknown) => {
        (filter as any)[key] = value;
        return q;
      },
      then: (resolve: any, reject: any) => Promise.resolve({
        data: rows.filter((row) =>
          row.company_id === filter.company_id &&
          row.enabled === filter.enabled &&
          (!filter.event_key || row.event_key === filter.event_key),
        ),
        error: null,
      }).then(resolve, reject),
    };
    const svc = new WhatsappTemplateExecutionService(
      { getClient: () => ({ from: () => q }) } as any,
      {} as any,
    );
    return { svc, filter };
  }

  it('returns only the cart action from the matching company and event', async () => {
    const { svc } = fixture();
    expect(await svc.resolveButtonAction(
      'tenant-one', 'Hablar con un asesor', 'abandoned_cart_step_1',
    )).toEqual(expect.objectContaining({
      action: 'cart_recovery_assistance',
      eventKey: 'abandoned_cart_step_1',
    }));
  });

  it('does not guess when one company has two identical button labels', async () => {
    const { svc } = fixture();
    expect(await svc.resolveButtonAction(
      'tenant-one', 'Hablar con un asesor',
    )).toBeNull();
  });

  it('does not use another company\'s button action', async () => {
    const { svc } = fixture();
    expect(await svc.resolveButtonAction(
      'tenant-two', 'Hablar con un asesor', 'abandoned_cart_step_1',
    )).toEqual(expect.objectContaining({
      action: 'request_human_agent',
    }));
  });
});

describe('Explicit decline before the menu',()=>{
  it('sends one farewell and closes the reported typo after saving the provider ID',async()=>{
    const {controller}=makeWebhookHarness({slug:'atogob'});
    await controller.processIncomingText({...inbound,replyToProviderMessageId:null,text:'No muchas gracias no es toy interesado'});
    expect(controller.resolveReply).not.toHaveBeenCalled();
    expect(controller.whatsappMessagingService.sendText).toHaveBeenCalledTimes(1);
    expect(controller.whatsappMessagingService.sendText).toHaveBeenCalledWith('tenant-one','test-customer',expect.stringContaining('excelente día'));
    expect(controller.conversationMemoryService.finalizeExplicitAiClosure).toHaveBeenCalledWith(expect.objectContaining({inboundProviderId:'inbound-id',farewellProviderId:'out-1'}));
    expect(controller.conversationMemoryService.saveMessage.mock.invocationCallOrder[1]).toBeLessThan(controller.conversationMemoryService.finalizeExplicitAiClosure.mock.invocationCallOrder[0]);
  });
  it('does not claim a closure when the customer asks a different question',async()=>{
    const {controller}=makeWebhookHarness({slug:'atogob'});
    await controller.processIncomingText({...inbound,replyToProviderMessageId:null,text:'No me interesa ese vestido, quiero una falda'});
    expect(controller.resolveReply).toHaveBeenCalled();
    expect(controller.conversationMemoryService.finalizeExplicitAiClosure).not.toHaveBeenCalled();
  });
});
