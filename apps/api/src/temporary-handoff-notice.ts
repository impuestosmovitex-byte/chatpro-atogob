/**
 * Generic tenant-scoped customer-facing handoff notice.
 * The local date is evaluated in the tenant's configured timezone.
 * A value configured for one company must never affect any other company.
 */
export function temporaryHandoffActive(
  endsOn: unknown,
  timezone: unknown,
  now: Date = new Date(),
): boolean {
  if (typeof endsOn !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endsOn)) return false;
  const parsed = new Date(endsOn + 'T12:00:00Z');
  if (Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== endsOn) return false;
  const zone = typeof timezone === 'string' && timezone.trim()
    ? timezone.trim() : 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const part = (key: string) => parts.find((item) => item.type === key)?.value ?? '';
    const today = `${part('year')}-${part('month')}-${part('day')}`;
    return today <= endsOn;
  } catch {
    return false;
  }
}
