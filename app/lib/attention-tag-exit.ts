export type AttentionVisit = { sessionId: string; engaged: boolean };
export function requiresAttentionTagOnExit(input: {
  sessionId: string;
  visit: AttentionVisit | null;
  required: boolean;
  ownHumanChat: boolean;
  restricted: boolean;
  exempt: boolean;
  attentionTag: string;
  contactTags: readonly string[];
}): boolean {
  return input.required && input.ownHumanChat && !input.restricted && !input.exempt
    && input.visit?.sessionId === input.sessionId && input.visit.engaged
    && !input.attentionTag.trim() && !input.contactTags.some(tag => tag.trim().length > 0);
}
