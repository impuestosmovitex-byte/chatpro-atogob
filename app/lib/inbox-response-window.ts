/**
 * Standard Meta messaging window reminder. Starts with the last CUSTOMER
 * inbound message. Outgoing advisor, bot or template activity does not reset it.
 * Some Meta entry points/tags have different permitted windows; this visual
 * reminder MUST NOT be treated as definitive provider permission to send.
 */
export type InboxChannel = "whatsapp" | "instagram" | "messenger" | "manual";
export type ResponseWindowStatus = {
  kind: "unknown" | "open" | "soon" | "expired";
  remainingMs: number | null;
};
const WINDOW_MS = 24 * 60 * 60 * 1000;
const WARNING_MS = 3 * 60 * 60 * 1000;
export function getResponseWindowStatus(
  lastCustomerMessageAt: string | null | undefined,
  channel: InboxChannel,
  nowMs: number = Date.now(),
): ResponseWindowStatus {
  if (channel === "manual" || !lastCustomerMessageAt)
    return {kind:"unknown",remainingMs:null};
  const at = Date.parse(lastCustomerMessageAt);
  if (!Number.isFinite(at) || at > nowMs + 60_000)
    return {kind:"unknown",remainingMs:null};
  const remainingMs = at + WINDOW_MS - nowMs;
  return {
    kind: remainingMs <= 0 ? "expired" :
      remainingMs <= WARNING_MS ? "soon" : "open",
    remainingMs: Math.max(0,remainingMs),
  };
}
export function formatResponseWindowRemaining(remainingMs: number | null): string {
  if(remainingMs===null || !Number.isFinite(remainingMs))return "";
  const minutes=Math.max(0,Math.ceil(remainingMs/60_000));
  const hours=Math.floor(minutes/60);
  const rest=minutes%60;
  if(hours>0)return rest>0 ? `${hours} h ${rest} min` : `${hours} h`;
  return `${minutes} min`;
}
