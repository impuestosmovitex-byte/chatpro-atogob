/**
 * MW1 | Preflight of one historic inbound message.
 * READ-ONLY: this helper NEVER dispatches to Meta, generates AI text,
 * modifies sessions, or replays old webhook payloads.
 */
export type RecoverySnapshot = {
  companySlug: string;
  sessionId: string;
  lastMessageId: string;
  lastMessageAt: string;
  lastMessageSender: string;
  channel: string;
  attentionStatus: string;
  assignedAdvisorId: string | null;
  handoffReason: string;
  providerOutboundAfterLastInbound: boolean;
};
export type RecoveryDecision = {
  allowed: boolean;
  reasons: string[];
  expiresAt: string | null;
};
const INCIDENT_MODEL_CUTOFF = Date.parse('2026-12-22T22:47:25.000Z');
const REASON = 'Fallo técnico durante la respuesta automática.';

export function checkAtogobRecoveryEligibility(
  snapshot: RecoverySnapshot,
  expectedSessionId: string,
  expectedLastMessageId: string,
  nowMs: number = Date.now(),
): RecoveryDecision {
  const reasons: string[] = [];
  const lastAt = Date.parse(snapshot.lastMessageAt);
  if (snapshot.companySlug !== 'atogob') reasons.push('wrong_company');
  if (!expectedSessionId || snapshot.sessionId !== expectedSessionId)
    reasons.push('session_changed');
  if (!expectedLastMessageId || snapshot.lastMessageId !== expectedLastMessageId)
    reasons.push('newer_message_or_stale_snapshot');
  if (snapshot.lastMessageSender !== 'customer') reasons.push('already_answered');
  if (snapshot.channel !== 'whatsapp') reasons.push('wrong_channel');
  if (snapshot.attentionStatus !== 'waiting') reasons.push('no_longer_waiting');
  if (snapshot.assignedAdvisorId) reasons.push('advisor_assigned');
  if (snapshot.handoffReason !== REASON) reasons.push('different_handoff_reason');
  if (snapshot.providerOutboundAfterLastInbound) reasons.push('outbound_already_accepted');
  if (!Number.isFinite(nowMs) || !Number.isFinite(lastAt))
    reasons.push('invalid_clock');
  else {
    if (lastAt >= INCIDENT_MODEL_CUTOFF) reasons.push('not_in_incident_window');
    if (nowMs < lastAt) reasons.push('future_message');
    if (nowMs >= lastAt + 24 * 60 * 60 * 1000)
      reasons.push('whatsapp_window_expired');
  }
  return {
    allowed: reasons.length === 0,
    reasons,
    expiresAt: Number.isFinite(lastAt)
      ? new Date(lastAt + 24 * 60 * 60 * 1000).toISOString()
      : null,
  };
}
