export type SentAutomationReference = {
  automationKey: string;
  eventKey: string;
  payload?: Record<string, unknown>;
};

/**
 * An automation execution has a unique event id (e.g. shopify-order:123),
 * while template binding actions are stored under the reusable event type
 * (e.g. order_created). These are different identifiers.
 *
 * This resolver is business-neutral: callers must have already obtained the
 * execution by company_id and Meta's exact quoted provider_message_id.
 */
export function bindingEventForAutomation(
  execution: SentAutomationReference | null,
): string | null {
  if (!execution) return null;
  const key = execution.automationKey.trim();
  // Legacy pending-payment executions used a different automation key.
  // Accept only this known alias; never let an unrelated automation select
  // another workflow's template using a coincidental event id.
  if (key === 'pending_payment' &&
      execution.eventKey.trim() === 'payment_pending') {
    return 'payment_pending';
  }
  if (key === 'abandoned_cart') {
    const suffix = /:step:([1-3])$/.exec(execution.eventKey.trim())?.[1];
    const step = Number(execution.payload?.recoveryStep);
    const n = suffix ? Number(suffix) : step;
    return Number.isInteger(n) && n >= 1 && n <= 3
      ? `abandoned_cart_step_${n}` : null;
  }

  return [
    'order_created', 'fulfillment_created',
    'cod_order_created', 'payment_pending', 'payment_confirmed',
    'order_cancelled', 'post_purchase_bonus', 'interest_product',
  ].includes(key) ? key : null;
}

export function configuredButtonReply(
  config: Record<string, unknown> | null,
  buttonText: string,
  fallback: string,
  orderNumber?: string,
): string {
  const key = `reply:${buttonText}`;
  const raw = config?.[key];
  const configured = typeof raw === 'string' ? raw.trim() : '';
  if (!configured) return fallback;
  // Do not expose a raw placeholder or guess an order number.
  return configured
    .replaceAll('{pedido}', orderNumber?.trim() || 'tu pedido')
    .slice(0, 500);
}
