export const EXPLICIT_FAREWELL = '¡Muchas gracias por escribirnos! Que tengas un excelente día. 😊';

type Session = {
  stage: string;
  attentionStatus: string;
  assignedToUserId?: string | null;
  assignedToName?: string | null;
  context?: Record<string, unknown> | null;
};

// Full-message matching only: never mistake a negative answer about a product,
// payment, order, or an additional question for a decision to end the chat.
export function shouldCloseExplicitly(slug: string, session: Session, raw: string): boolean {
  if (slug !== 'atogob' || session.attentionStatus !== 'ai' ||
      session.assignedToUserId || session.assignedToName || /[¿?]/.test(raw)) return false;
  const context = session.context || {};
  const handoff = context.handoff as { status?: string } | undefined;
  if (context.customer_service_flow || /^(?:pending|waiting)/.test(String(handoff?.status || ''))) return false;
  const text = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\bes\s+toy\b/g, 'estoy').replace(/[.,!¡;:]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const explicit = /^(?:(?:no\s+)?(?:muchas\s+)?gracias\s+|no\s+)?(?:no\s+(?:estoy\s+interesad[oa]|me\s+interesa(?:\s+nada)?|tengo\s+interes|necesito\s+(?:nada|ayuda|mas\s+ayuda)|quiero\s+(?:nada|mas\s+informacion))|ya\s+no\s+(?:estoy\s+interesad[oa]|me\s+interesa|necesito\s+ayuda))(?:\s+(?:muchas\s+)?gracias)?(?:\s+(?:feliz|buen)\s+dia)?$/.test(text);
  if (explicit) return true;
  // A bare "no gracias" only ends a welcome/menu; in an active sale it might
  // simply decline an extra product, and in service it may answer a question.
  return ['main','area_menu'].includes(session.stage) &&
    /^(?:no\s+(?:muchas\s+)?gracias|(?:muchas\s+)?gracias\s+no|no\s+por\s+ahora\s+gracias)$/.test(text);
}
