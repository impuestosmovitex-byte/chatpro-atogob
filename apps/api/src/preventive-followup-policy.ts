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
  if (input.status === 'waiting' && !input.assigned && (input.latestAuthor === 'customer' || input.pendingHandoff) && age >= 23 * H) {
    return 'preserve_waiting';
  }
  return null;
}
