export const FOLLOWUP_TEXT = '¡Hola! Queremos asegurarnos de que tu solicitud quedó resuelta. ¿Ya recibiste una solución o todavía necesitas nuestra ayuda? Puedes respondernos «YA RESUELTO» o «NECESITO AYUDA» y retomaremos tu caso.';
export type FollowupDecision = 'return_to_ai' | 'preserve_waiting' | null;
type Input = {
  status: string; lastInboundAt: string | null; lastAdvisorAt: string | null;
  takenAt?: string | null; now: number; alreadyAttempted?: boolean;
  latestAuthor?: string | null; latestSource?: string | null;
  pendingHandoff?: boolean; assigned?: boolean;
};
const H = 3600000;
const time = (v?: string | null): number => v ? Date.parse(v) : NaN;
export function preventiveFollowup(input: Input): FollowupDecision {
  const inbound = time(input.lastInboundAt), advisor = time(input.lastAdvisorAt), taken = time(input.takenAt);
  if (!Number.isFinite(inbound) || input.alreadyAttempted) return null;
  const age = input.now - inbound;
  // One minute safety margin; never extend the window based on an outbound message.
  if (age < 0 || age >= 24 * H - 60_000) return null;
  if (Number.isFinite(advisor) && advisor >= inbound) return null;
  if (input.latestSource === 'preventive_followup') return null;
  if (input.status === 'human' && (input.latestAuthor === 'customer' || input.pendingHandoff)) {
    const activity = Math.max(inbound, Number.isFinite(taken) ? taken : inbound, Number.isFinite(advisor) ? advisor : inbound);
    return input.now - activity >= 15 * H ? 'return_to_ai' : null;
  }
  if (input.status === 'waiting' && !input.assigned && (input.latestAuthor === 'customer' || input.pendingHandoff) && age >= 22 * H) {
    return 'preserve_waiting';
  }
  return null;
}

export const FOLLOWUP_BUTTON_BODY = '¡Hola! ¿Tu solicitud ya quedó resuelta o aún necesitas ayuda?';
export const FOLLOWUP_RESOLVED_ID = 'mw1_followup_resolved_v1';
export const FOLLOWUP_HELP_ID = 'mw1_followup_help_v1';
export const FOLLOWUP_BUTTON_HISTORY = FOLLOWUP_BUTTON_BODY + '\nOpciones: Ya resuelto · Necesito ayuda';
export type FollowupReply = 'resolved' | 'help';
export function followupInteractivePayload() {
  return {
    type: 'button', body: { text: FOLLOWUP_BUTTON_BODY },
    action: { buttons: [
      { type: 'reply', reply: { id: FOLLOWUP_RESOLVED_ID, title: 'Ya resuelto' } },
      { type: 'reply', reply: { id: FOLLOWUP_HELP_ID, title: 'Necesito ayuda' } },
    ] },
  };
}
export function isFollowupButtonId(id: string | null | undefined): boolean {
  return id === FOLLOWUP_RESOLVED_ID || id === FOLLOWUP_HELP_ID;
}
export function isFollowupText(text: string): boolean {
  return text === FOLLOWUP_TEXT || text === FOLLOWUP_BUTTON_HISTORY;
}
// Exact replies only. The caller must also prove the prior followup and
// confirm the current session has not been claimed by a human.
export function parseFollowupReply(text: string, buttonId?: string | null): FollowupReply | null {
  if (buttonId) return buttonId === FOLLOWUP_RESOLVED_ID ? 'resolved' : buttonId === FOLLOWUP_HELP_ID ? 'help' : null;
  if (/[¿?]/.test(text)) return null;
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[.!¡,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(?:si )?ya (?:esta |quedo )?resuelt[oa](?: (?:muchas )?gracias)?$/.test(normalized)) return 'resolved';
  if (/^(?:si )?(?:aun |todavia )?necesito ayuda(?: (?:por favor|aun|todavia))?$/.test(normalized)) return 'help';
  return null;
}
export function isCurrentFollowupReply(input: {
  current: { author_type?: string | null; provider_message_id?: string | null; message?: string | null } | undefined;
  previous: { author_type?: string | null; provider_message_id?: string | null; message_source?: string | null; message?: string | null } | undefined;
  inboundId: string;
  quotedId?: string | null;
  attemptProviderId?: string | null;
  status: string;
  assigned: boolean;
}): boolean {
  const { current, previous } = input;
  return ['ai','waiting'].includes(input.status) && !input.assigned &&
    current?.author_type === 'customer' && current.provider_message_id === input.inboundId &&
    !!previous?.provider_message_id && previous.author_type === 'ai' &&
    previous.message_source === 'preventive_followup' && isFollowupText(previous.message || '') &&
    previous.provider_message_id === input.attemptProviderId &&
    (!input.quotedId || input.quotedId === previous.provider_message_id);
}
