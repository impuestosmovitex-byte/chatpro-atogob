import {
  isProtectedAdvisorTransfer,
  markAdvisorToAdvisorTransfer,
} from './advisor-transfer-preservation';

describe('MW1 explicit advisor transfers', () => {
  it('preserves other context while marking ownership to another advisor', () => {
    const context = markAdvisorToAdvisorTransfer(
      { handoff: { status: 'assigned' }, business_context: 'keep-me' },
      'advisor-a', 'advisor-b', '2026-12-23T14:00:00Z',
    );
    expect(context.business_context).toBe('keep-me');
    expect(context.handoff).toEqual({ status: 'assigned' });
    expect(isProtectedAdvisorTransfer(context)).toBe(true);
    expect(context.advisor_transfer).toMatchObject({
      protected_from_24h_requeue: true,
      from_user_id: 'advisor-a',
      to_user_id: 'advisor-b',
    });
  });
  it('does not protect untransferred chats without marker', () => {
    expect(isProtectedAdvisorTransfer({ handoff: { status: 'assigned' } })).toBe(false);
    expect(isProtectedAdvisorTransfer({})).toBe(false);
    expect(isProtectedAdvisorTransfer(null)).toBe(false);
    expect(isProtectedAdvisorTransfer('invalid')).toBe(false);
  });
  it('rejects invalid or forged markers', () => {
    expect(isProtectedAdvisorTransfer({ advisor_transfer: { protected_from_24h_requeue: true } })).toBe(false);
    expect(isProtectedAdvisorTransfer({ advisor_transfer: { protected_from_24h_requeue: false, transferred_at: '2026-12-23T14:00:00Z', to_user_id: 'user' } })).toBe(false);
    expect(isProtectedAdvisorTransfer({ advisor_transfer: { protected_from_24h_requeue: true, transferred_at: 'invalid', to_user_id: 'user' } })).toBe(false);
  });
  it('forbids a transfer to the same advisor or an empty sender', () => {
    expect(() => markAdvisorToAdvisorTransfer({}, 'advisor-a', 'advisor-a', '2026-12-23T14:00:00Z')).toThrow();
    expect(() => markAdvisorToAdvisorTransfer({}, '', 'advisor-b', '2026-12-23T14:00:00Z')).toThrow();
    expect(() => markAdvisorToAdvisorTransfer({}, 'advisor-a', 'advisor-b', 'invalid')).toThrow();
  });
});
