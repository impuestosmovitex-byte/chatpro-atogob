import {
  checkAtogobRecoveryEligibility,
  RecoverySnapshot,
} from './atogob-recovery-eligibility';

const beforeCorrection = '2026-12-22T17:03:53.520Z';
const now = Date.parse('2026-12-23T13:50:00.000Z');

const candidate: RecoverySnapshot = {
  companySlug: 'atogob',
  sessionId: 'synthetic-session',
  lastMessageId: 'synthetic-last-message',
  lastMessageAt: beforeCorrection,
  lastMessageSender: 'customer',
  channel: 'whatsapp',
  attentionStatus: 'waiting',
  assignedAdvisorId: null,
  handoffReason: 'Fallo técnico durante la respuesta automática.',
  providerOutboundAfterLastInbound: false,
};
function decide(
  delta: Partial<RecoverySnapshot> = {},
  nowMs = now,
  expectedSessionId = candidate.sessionId,
  expectedMessageId = candidate.lastMessageId,
) {
  return checkAtogobRecoveryEligibility(
    { ...candidate, ...delta }, expectedSessionId, expectedMessageId, nowMs,
  );
}
describe('ATOGOB incident recovery: fail closed', () => {
  it('recognizes a synthetic unanswered, in-window customer message', () => {
    const result = decide();
    expect(result.allowed).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.expiresAt).toBe('2026-12-23T17:03:53.520Z');
  });

  it.each([
    [{companySlug:'emprende-con-maogo'}, 'wrong_company'],
    [{lastMessageId:'newer-message'}, 'newer_message_or_stale_snapshot'],
    [{sessionId:'another-session'}, 'session_changed'],
    [{lastMessageSender:'assistant'}, 'already_answered'],
    [{channel:'instagram'}, 'wrong_channel'],
    [{attentionStatus:'closed'}, 'no_longer_waiting'],
    [{attentionStatus:'human'}, 'no_longer_waiting'],
    [{assignedAdvisorId:'advisor-1'}, 'advisor_assigned'],
    [{handoffReason:'Cliente solicitó asesor'}, 'different_handoff_reason'],
    [{providerOutboundAfterLastInbound:true}, 'outbound_already_accepted'],
    [{lastMessageAt:'2026-12-22T22:47:26Z'}, 'not_in_incident_window'],
    [{lastMessageAt:'invalid-date'}, 'invalid_clock'],
  ] as Array<[Partial<RecoverySnapshot>, string]>)(
    'denies unsafe change %j as %s',
    (delta, reason) => {
      const result = decide(delta);
      expect(result.allowed).toBe(false);
      expect(result.reasons).toContain(reason);
    },
  );

  it('rejects expired 24h window (exact boundary)', () => {
    const result = decide({}, Date.parse('2026-12-23T17:03:53.520Z'));
    expect(result.allowed).toBe(false);
    expect(result.reasons).toContain('whatsapp_window_expired');
  });

  it('rejects an out-of-order or unexpected session/message snapshot', () => {
    expect(decide({}, now, 'old-session').allowed).toBe(false);
    expect(decide({}, now, candidate.sessionId, 'different-message').allowed).toBe(false);
  });
});
