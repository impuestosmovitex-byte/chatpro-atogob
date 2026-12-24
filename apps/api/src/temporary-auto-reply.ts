// A temporary company-level notice takes precedence over conversational AI.
// An explicit expiration is mandatory, to prevent accidentally leaving a notice active.
export function activeTemporaryAutoReply(
  settings: Record<string, unknown>,
  now = Date.now(),
): string | null {
  const value = settings.temporary_auto_reply;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rule = value as Record<string, unknown>;
  if (rule.enabled !== true || typeof rule.message !== 'string' ||
      typeof rule.ends_at !== 'string') return null;
  const endsAt = Date.parse(rule.ends_at);
  const startsAt = typeof rule.starts_at === 'string' ? Date.parse(rule.starts_at) : -Infinity;
  if (!Number.isFinite(endsAt) || Number.isNaN(startsAt) ||
      now < startsAt || now >= endsAt) return null;
  const message = rule.message.trim();
  // The social channels limit the size of an individual text.
  return message && message.length <= 1000 ? message : null;
}
