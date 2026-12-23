/**
 * A direct advisor-to-advisor transfer must never be silently converted into
 * an unassigned "Pendientes" item by the 24-hour review timer.
 *
 * Other human-owned conversations retain their existing 24-hour policy.
 * This is a pure, fail-closed predicate; it never modifies or sends messages.
 */
export function isProtectedAdvisorTransfer(context: unknown): boolean {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
  const transfer = (context as Record<string, unknown>).advisor_transfer;
  if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer)) return false;
  const record = transfer as Record<string, unknown>;
  return record.protected_from_24h_requeue === true &&
    typeof record.transferred_at === 'string' &&
    Number.isFinite(Date.parse(record.transferred_at)) &&
    typeof record.to_user_id === 'string' &&
    record.to_user_id.trim().length > 0;
}

export function markAdvisorToAdvisorTransfer(
  context: unknown,
  fromUserId: string,
  toUserId: string,
  transferredAt: string,
): Record<string, unknown> {
  const clean = context && typeof context === 'object' && !Array.isArray(context)
    ? { ...(context as Record<string, unknown>) } : {};
  if (!fromUserId.trim() || !toUserId.trim() || fromUserId === toUserId ||
      !Number.isFinite(Date.parse(transferredAt))) {
    throw new Error('La transferencia entre asesores requiere usuarios diferentes y fecha válida.');
  }
  return {
    ...clean,
    advisor_transfer: {
      protected_from_24h_requeue: true,
      transferred_at: transferredAt,
      from_user_id: fromUserId.trim(),
      to_user_id: toUserId.trim(),
    },
  };
}
