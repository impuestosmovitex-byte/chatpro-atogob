export type HandoffNoticeKind = 'assigned' | 'busy' | 'outsideHours' | 'noArea';

export type HandoffNoticeTemplates = Record<HandoffNoticeKind, string>;

/**
 * Generic defaults only. Every business can replace these in its own
 * settings. No company name, support hours or payment policy is hardcoded.
 */
export const DEFAULT_HANDOFF_NOTICES: HandoffNoticeTemplates = {
  assigned: '¡Claro! 😊 Ya te transfiero con {asesor}.',
  busy: 'En este momento estamos buscando un asesor disponible para atenderte. Tu solicitud quedó pendiente.',
  outsideHours: 'Nuestro equipo está fuera del horario de atención. Nuestro horario es {horario}. Tu solicitud quedó pendiente.',
  noArea: 'Tu solicitud quedó pendiente para que nuestro equipo la revise y continúe la atención.',
};

export function readHandoffNotices(value: unknown): HandoffNoticeTemplates {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return {
    assigned: typeof source.assigned === 'string' && source.assigned.trim()
      ? source.assigned.trim().slice(0, 700) : DEFAULT_HANDOFF_NOTICES.assigned,
    busy: typeof source.busy === 'string' && source.busy.trim()
      ? source.busy.trim().slice(0, 700) : DEFAULT_HANDOFF_NOTICES.busy,
    outsideHours: typeof source.outsideHours === 'string' && source.outsideHours.trim()
      ? source.outsideHours.trim().slice(0, 700) : DEFAULT_HANDOFF_NOTICES.outsideHours,
    noArea: typeof source.noArea === 'string' && source.noArea.trim()
      ? source.noArea.trim().slice(0, 700) : DEFAULT_HANDOFF_NOTICES.noArea,
  };
}

export function formatHandoffNotice(input: {
  kind: HandoffNoticeKind;
  templates?: unknown;
  advisorName?: string | null;
  hours?: string | null;
}): string {
  const templates = readHandoffNotices(input.templates);
  const text = templates[input.kind];
  // Never present a stale or fabricated timetable. When a schedule is
  // unavailable, omit the configured time-specific phrase entirely.
  if (input.kind === 'outsideHours' &&
      text.includes('{horario}') && !input.hours?.trim()) {
    return 'Nuestro equipo no está disponible en este momento. Tu solicitud quedó pendiente para atención humana.';
  }
  return text
    .replaceAll('{asesor}', input.advisorName?.trim() || 'uno de nuestros asesores')
    .replaceAll('{horario}', input.hours?.trim() || '')
    .replace(/\s+/g, ' ')
    .replace(/\.\./g, '.')
    .trim();
}
