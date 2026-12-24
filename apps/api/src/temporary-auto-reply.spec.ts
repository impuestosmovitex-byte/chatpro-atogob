import { activeTemporaryAutoReply } from './temporary-auto-reply';

describe('temporary automatic company reply', () => {
  const now = Date.parse('2026-12-24T15:00:00Z');
  const rule = { enabled: true, message: 'Feliz Navidad',
    starts_at: '2026-12-24T00:00:00-05:00',
    ends_at: '2026-12-26T00:00:00-05:00' };
  it('returns the exact configured message during the interval', () => {
    expect(activeTemporaryAutoReply({temporary_auto_reply: rule}, now)).toBe(rule.message);
  });
  it('expires exactly at local midnight', () => {
    expect(activeTemporaryAutoReply({temporary_auto_reply: rule}, Date.parse(rule.ends_at))).toBeNull();
  });
  it('does not affect companies without an enabled rule or before its start', () => {
    expect(activeTemporaryAutoReply({}, now)).toBeNull();
    expect(activeTemporaryAutoReply({temporary_auto_reply: {...rule, enabled: false}}, now)).toBeNull();
    expect(activeTemporaryAutoReply({temporary_auto_reply: rule}, Date.parse(rule.starts_at)-1)).toBeNull();
    expect(activeTemporaryAutoReply({temporary_auto_reply: {...rule, ends_at: 'invalid'}}, now)).toBeNull();
  });
});
