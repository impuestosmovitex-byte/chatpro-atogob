// The inbox is an operational queue; this classifier never mutates chat state.
type Message = {
  authorType?: string | null;
  message?: string | null;
  messageType?: string | null;
  deliveryStatus?: string | null;
  providerError?: string | null;
  createdAt?: string | null;
  messageSource?: string | null;
};
type Session = {
  attentionStatus: string;
  pendingCount: number;
  context?: Record<string, unknown> | null;
  lastMessage?: Message | null;
  closedAt?: string | null;
  lastCustomerMessageAt?: string | null;
  restricted?: boolean;
  assignedToUserId?: string | null;
  assignedToName?: string | null;
  stage?: string | null;
};
type Result = 'needs-attention' | 'awaiting-customer' | 'resolved' | 'unknown';
function stamp(value?: string | null) {
  return value ? Date.parse(value) : NaN;
}
function delivered(message?: Message | null) {
  return !!message && ['ai', 'assistant', 'advisor'].includes(message.authorType || '') &&
    ['delivered', 'read'].includes((message.deliveryStatus || '').toLowerCase()) &&
    !message.providerError && (!message.messageSource || message.messageSource === 'message');
}
function hasHandoff(context?: Record<string, unknown> | null) {
  // Unknown or legacy handoff objects are protected as well.
  return !!context?.handoff;
}
function explicitAcknowledgement(message: Message) {
  if (message.messageType !== 'text') return false;
  const normalized = (message.message || '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().trim().replace(/[.!]+$/u, '').trim();
  return /^(muchas gracias|mil gracias|gracias por la informacion|gracias por tu ayuda|gracias|perfecto gracias|listo gracias|ok gracias|👍|😊|🙏|❤️|❤)$/u.test(normalized);
}
export function classifyAttention(session: Session, previousMessage?: Message | null): Result {
  const last = session.lastMessage;
  if (!last || session.restricted || session.context?.read_only_automation || session.context?.internal_test) return 'unknown';
  const lastAt = stamp(last.createdAt);
  const inboundAt = stamp(session.lastCustomerMessageAt);
  if (last.providerError || ['failed','error','undelivered'].includes((last.deliveryStatus || '').toLowerCase())) return 'needs-attention';
  // Explicitly finalized chats are safe only if no newer inbound exists.
  if (session.attentionStatus === 'closed') {
    const closeAt = stamp(session.closedAt);
    return Number.isFinite(closeAt) && Number.isFinite(lastAt) && lastAt <= closeAt &&
      (!Number.isFinite(inboundAt) || inboundAt <= closeAt) ? 'resolved' : 'needs-attention';
  }
  if (hasHandoff(session.context)) return 'needs-attention';
  // Any active purchase or service state is ambiguous: never auto-resolve.
  const activePurchase = ['checkout','variant','product','sales'].includes(session.stage || '') ||
    (Array.isArray(session.context?.cart) && session.context.cart.length > 0);
  if (delivered(last) && Number.isFinite(lastAt) && (!Number.isFinite(inboundAt) || inboundAt < lastAt)) {
    return 'awaiting-customer';
  }
  // Only classify an acknowledgement if a preceding delivered reply is
  // actually available, no open handoff/cart, and the reply asks no question.
  if (last.authorType === 'customer' && !activePurchase && session.attentionStatus !== 'waiting' &&
      explicitAcknowledgement(last) && delivered(previousMessage) &&
      Number.isFinite(lastAt) && stamp(previousMessage?.createdAt) < lastAt &&
      !!previousMessage?.message && !/[?¿]/u.test(previousMessage.message) &&
      !/\b(pendiente|asesor|transfer|confirm|envia|enví|indica|comparte|espera|revis|necesit|problema|solicitud)\w*/iu.test(previousMessage.message)) {
    return 'resolved';
  }
  if (last.authorType === 'customer' || session.attentionStatus === 'waiting') return 'needs-attention';
  return 'unknown';
}
export function effectivePendingCount(session: Session, previousMessage?: Message | null) {
  const status = classifyAttention(session, previousMessage);
  return status === 'resolved' || status === 'awaiting-customer' ? 0 : session.pendingCount;
}
export function needsAdvisorQueue(session: Session) {
  if (session.attentionStatus !== 'waiting' || session.assignedToUserId || session.assignedToName?.trim()) return false;
  return classifyAttention(session) !== 'awaiting-customer';
}
